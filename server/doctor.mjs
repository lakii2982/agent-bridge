#!/usr/bin/env node
// Host-side self check: `node server/doctor.mjs [--json] [--smoke <agent>]`
//
// Written because the adapters encode CLI flags taken from vendor docs, and docs
// drift. The doctor re-reads each CLI's own --help and reports any flag the
// adapter relies on that no longer exists, plus auth, PATH and proxy health.
//
// Independent checks run concurrently and every probe shares a global deadline,
// so a half-broken machine fails fast instead of looking hung.
//
// Exits 0 when everything it can check is healthy, 1 otherwise.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENTS, AGENT_IDS, buildAcpLaunch } from './adapters.mjs';
import { AcpClient, runAcpTask } from './lib/acp.mjs';
import { childEnv, hostPath, which } from './lib/paths.mjs';
import { canReach, primeProxy, proxyInfo, redactProxyText } from './lib/proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, 'bridge.mjs');

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const smokeIndex = argv.indexOf('--smoke');
const smokeAgent = smokeIndex >= 0 ? argv[smokeIndex + 1] : null;
const skipNetwork = argv.includes('--offline');

// Per-probe ceilings (was 15s/20s/20s/3.5s) and one wall-clock budget for all
// independent checks. --smoke is a real model run and stays outside the budget.
const VERSION_TIMEOUT_MS = 5000;
const HELP_TIMEOUT_MS = 10000;
const ACP_TIMEOUT_MS = 10000;
const NETWORK_TIMEOUT_MS = 2500;
const BRIDGE_BOOT_TIMEOUT_MS = 8000;
const GLOBAL_DEADLINE_MS = Date.now() + 60000;

const VENDOR_HOSTS = [
  ['api.openai.com', 443, 'codex'],
  ['api.anthropic.com', 443, 'claude'],
  ['api.kimi.com', 443, 'kimi'],
  ['opencode.ai', 443, 'opencode'],
  ['generativelanguage.googleapis.com', 443, 'antigravity'],
  ['api.deepseek.com', 443, 'dsh'],
];

const results = [];

/** Remaining time for a probe, clamped so a passed deadline fails fast. */
function probeTimeout(limit) {
  return Math.max(250, Math.min(limit, GLOBAL_DEADLINE_MS - Date.now()));
}

// Deterministic report order regardless of which concurrent check finished
// first: fixed areas, then messages/states within an area.
const AREA_ORDER = ['runtime', 'path', 'proxy', 'network', 'bridge', ...AGENT_IDS, 'agents', 'smoke'];
function areaRank(area) {
  const rank = AREA_ORDER.indexOf(area);
  return rank === -1 ? AREA_ORDER.length : rank;
}

function record(status, area, message, detail) {
  results.push({ status, area, message, detail });
}

function flushRecords() {
  results.sort(
    (a, b) =>
      areaRank(a.area) - areaRank(b.area) ||
      String(a.message).localeCompare(String(b.message)) ||
      String(a.status).localeCompare(String(b.status)),
  );
  if (asJson) return;
  for (const { status, area, message, detail } of results) {
    const icon = status === 'ok' ? '✔' : status === 'warn' ? '⚠' : '✖';
    console.log(`${icon} [${area}] ${message}`);
    if (detail) {
      for (const line of String(detail).split('\n')) console.log(`    ${line}`);
    }
  }
}

// Async spawn (not spawnSync): the checks must overlap. Some CLIs (agy among
// them) print their usage text to stderr and exit 0, so both streams are kept.
function capture(bin, args, timeout = VERSION_TIMEOUT_MS) {
  const capped = probeTimeout(timeout);
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.kill('SIGKILL');
      } catch {
        // already gone
      }
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, output: `${stdout}${stderr}`, error: `timed out after ${capped}ms` }),
      capped,
    );
    try {
      child = spawn(bin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv(),
      });
    } catch (error) {
      finish({ ok: false, output: '', error: error.message });
      return;
    }
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8 * 1024 * 1024) stderr += String(chunk);
    });
    child.on('error', (error) => finish({ ok: false, output: `${stdout}${stderr}`, error: error.message }));
    child.on('close', (code) =>
      finish({
        ok: code === 0,
        output: `${stdout}${stderr}`,
        error: code ? `exit code ${code}` : null,
      }),
    );
  });
}

function parseVersion(text) {
  const line = String(text).trim().split('\n').find((l) => l.trim());
  return line ? line.trim().slice(0, 120) : null;
}

function checkRuntime() {
  record('ok', 'runtime', `node ${process.version} on ${process.platform}/${process.arch}`, `home ${os.homedir()}`);
  const entries = hostPath().split(':').filter(Boolean);
  const hasHomebrew = entries.includes('/opt/homebrew/bin');
  record(
    'ok',
    'path',
    `${entries.length} PATH entries resolved (login shell${
      process.env.SHELL ? ` ${path.basename(process.env.SHELL)}` : ''
    })`,
    hasHomebrew ? 'includes /opt/homebrew/bin' : 'no /opt/homebrew/bin — Homebrew CLIs may be missing',
  );
}

async function checkProxy() {
  const info = await primeProxy();
  if (info.source === 'direct') {
    record('warn', 'proxy', 'no proxy detected — connections go direct', redactProxyText(info.detail));
  } else if (info.source === 'disabled') {
    record('warn', 'proxy', 'proxying disabled via AGENT_BRIDGE_PROXY', redactProxyText(info.detail));
  } else {
    const shown = redactProxyText(info.url ?? info.socks);
    record('ok', 'proxy', `${info.source}: ${shown}`, redactProxyText(info.detail));
    record('ok', 'proxy', `NO_PROXY excludes loopback`, info.env?.NO_PROXY);
    const endpoint = info.url ?? info.socks;
    if (endpoint) {
      try {
        const url = new URL(endpoint);
        const reachable = await canReach(url.hostname, Number(url.port || 80), probeTimeout(2500));
        record(
          reachable ? 'ok' : 'fail',
          'proxy',
          reachable ? `proxy port accepts connections (${url.host})` : `proxy port is NOT reachable (${url.host})`,
          reachable ? null : 'Start the proxy client (QuickQ/Clash), or set AGENT_BRIDGE_PROXY explicitly.',
        );
      } catch {
        record('warn', 'proxy', 'proxy URL could not be parsed', shown);
      }
    }
    if (!info.url && info.socks) {
      record('warn', 'proxy', 'system exposes SOCKS only — HTTP-CONNECT-only CLIs will bypass it', shown);
    }
  }

  if (skipNetwork) return;

  const reachable = await Promise.all(
    VENDOR_HOSTS.map(([host, port]) => canReach(host, port, probeTimeout(NETWORK_TIMEOUT_MS))),
  );
  const direct = VENDOR_HOSTS.map(
    ([host, port, agent], index) => `${host}:${port} ${reachable[index] ? 'reachable' : 'unreachable'} (${agent})`,
  );
  const anyDirect = reachable.some(Boolean);
  record(
    anyDirect ? 'ok' : 'warn',
    'network',
    anyDirect ? 'at least one vendor API is reachable directly' : 'no vendor API reachable directly — a proxy is required',
    direct.join('\n'),
  );
}

async function checkBridgeBoots() {
  const child = spawn(process.execPath, [BRIDGE], { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', () => {});

  const done = new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, reason: `timeout after ${probeTimeout(BRIDGE_BOOT_TIMEOUT_MS)}ms` }),
      probeTimeout(BRIDGE_BOOT_TIMEOUT_MS),
    );
    child.stdout.on('data', () => {
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            clearTimeout(timer);
            resolve({ ok: true, result: msg.result });
            return;
          }
        } catch {
          // partial line
        }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: `bridge exited with code ${code}` });
    });
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
  const outcome = await done;
  child.kill('SIGTERM');

  if (outcome.ok) {
    record('ok', 'bridge', `MCP server responds (v${outcome.result?.serverInfo?.version})`);
  } else {
    record('fail', 'bridge', 'MCP server did not answer initialize', outcome.reason);
  }
}

async function checkAgents() {
  const rows = await Promise.all(
    AGENT_IDS.map(async (id) => {
      const agent = AGENTS[id];
      const binPath = which(agent.bin);
      if (!binPath) return { id, binPath: null };
      // Version and every help probe for this agent can run together; the
      // per-agent results are recorded in a fixed order below.
      const [versionOut, ...helpOuts] = await Promise.all([
        capture(binPath, ['--version'], VERSION_TIMEOUT_MS),
        ...(agent.helpProbes ?? []).map((probe) => capture(binPath, probe.args, HELP_TIMEOUT_MS)),
      ]);
      return { id, binPath, versionOut, helpOuts };
    }),
  );

  const available = [];
  for (const row of rows) {
    const agent = AGENTS[row.id];
    if (!row.binPath) {
      record('warn', row.id, `${agent.bin} not found on PATH — skipped`, 'Install it, or symlink it into /usr/local/bin.');
      continue;
    }
    available.push(row.id);

    const version = parseVersion(row.versionOut?.output ?? '');
    record('ok', row.id, `${row.binPath}${version ? ` — ${version}` : ''}`);

    const auth = agent.authHint();
    record(
      auth.state === 'unknown' ? 'warn' : 'ok',
      row.id,
      `auth ${auth.state}: ${auth.detail}`,
      auth.state === 'unknown' ? `Run the vendor's login command before delegating.` : null,
    );

    for (const [index, probe] of (agent.helpProbes ?? []).entries()) {
      const out = row.helpOuts?.[index] ?? { output: '' };
      const haystack = out.output ?? '';
      if (!haystack.trim()) {
        record('warn', row.id, `\`${agent.bin} ${probe.args.join(' ')}\` printed nothing — cannot verify flags`);
        continue;
      }
      const missing = probe.expect.filter((flag) => !haystack.includes(flag));
      if (missing.length === 0) {
        record('ok', row.id, `flags verified in \`${agent.bin} ${probe.args.join(' ')}\``, probe.expect.join(' '));
      } else {
        record(
          'fail',
          row.id,
          `adapter uses flags this CLI no longer advertises: ${missing.join(', ')}`,
          `run \`${agent.bin} ${probe.args.join(' ')}\` and update server/adapters.mjs`,
        );
      }
    }
  }

  if (available.length === 0) {
    record('fail', 'agents', `none of the ${AGENT_IDS.length} supported CLIs were found`, `Looked for: ${AGENT_IDS.map((id) => AGENTS[id].bin).join(', ')}. Nothing can be delegated until at least one is installed.`);
  } else {
    record('ok', 'agents', `ready: ${available.join(', ')}`);
  }
  return available;
}

// Full ACP handshake per ACP-capable agent: initialize + session/new, never a
// prompt, so it costs no tokens. Uses the same AcpClient as the runner (one
// implementation, no drift) and reports the negotiated resume/config surface.
async function checkAcpHandshake(agentId) {
  const agent = AGENTS[agentId];
  const binPath = which(agent.bin);
  if (!binPath || agent.protocol !== 'acp') return;

  const stderrPath = path.join(os.tmpdir(), `agent-bridge-doctor-${process.pid}-${agentId}.log`);
  const stderrFd = fs.openSync(stderrPath, 'a', 0o600);
  const client = new AcpClient({
    binPath,
    args: buildAcpLaunch(agent, {}),
    cwd: os.tmpdir(),
    env: childEnv(),
    stderrFd,
    log: () => {},
  });
  let timer = null;
  try {
    client.start();
    // The ACP client has its own generous protocol timeouts; doctor needs a
    // bounded probe so one hung server cannot consume the whole run.
    const budget = probeTimeout(ACP_TIMEOUT_MS);
    const handshake = (async () => {
      const init = await client.initialize();
      const sessionId = await client.openSession({ cwd: os.tmpdir() });
      return { init, sessionId };
    })();
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`ACP handshake timed out after ${budget}ms`)), budget);
    });
    const { init, sessionId } = await Promise.race([handshake, timedOut]);
    const info = init.agentInfo ?? {};
    const caps = init.agentCapabilities ?? {};
    const resume = caps.loadSession
      ? 'session/load ✓'
      : caps.sessionCapabilities?.resume
        ? 'session/resume ✓'
        : 'no resume';
    const modes = Array.isArray(client.modes?.availableModes)
      ? client.modes.availableModes.map((m) => m.id).join('/')
      : 'no modes';
    record(
      'ok',
      agentId,
      `ACP handshake ok — ${info.name ?? 'unknown'} ${info.version ?? ''}`.trim(),
      `session ${sessionId ?? '?'} · ${resume} · modes ${modes} · ${client.configOptions.length} config option(s)`,
    );
  } catch (error) {
    let tail = '';
    try {
      tail = fs.readFileSync(stderrPath, 'utf8').trim().split('\n').slice(-3).join('\n');
    } catch {
      // no stderr
    }
    record('fail', agentId, 'ACP handshake failed', `${error.message}${tail ? `\nstderr: ${tail}` : ''}`);
  } finally {
    clearTimeout(timer);
    await client.close();
    try { fs.closeSync(stderrFd); } catch { /* closed */ }
    try { fs.unlinkSync(stderrPath); } catch { /* gone */ }
  }
}

async function runSmoke(agentId) {
  const agent = AGENTS[agentId];
  if (!agent) {
    record('fail', 'smoke', `unknown agent "${agentId}"`, `choose one of ${AGENT_IDS.join(', ')}`);
    return;
  }
  const binPath = which(agent.bin);
  if (!binPath) {
    record('fail', 'smoke', `${agent.bin} not installed`);
    return;
  }

  const resultFile = path.join(os.tmpdir(), `agent-bridge-smoke-${process.pid}.md`);
  const prompt = 'Reply with exactly the single word PONG and nothing else. Do not use any tools.';
  const ctx = {
    prompt,
    model: null,
    cwd: os.tmpdir(),
    resultFile,
    extraArgs: [],
    agentName: null,
    permission: 'full',
    inGitRepo: false,
    sessionId: null,
  };

  if (!asJson) console.log(`\n▶ smoke: delegating a one-word task to ${agent.bin} (this costs a token or two)\n`);

  const started = Date.now();
  let answer = '';
  let failure = '';
  let detail = '';

  if (agent.protocol === 'acp') {
    const stderrPath = path.join(os.tmpdir(), `agent-bridge-smoke-${process.pid}-${agentId}.log`);
    const stderrFd = fs.openSync(stderrPath, 'a', 0o600);
    try {
      const result = await runAcpTask({
        binPath,
        args: buildAcpLaunch(agent, {}),
        cwd: ctx.cwd,
        env: childEnv(),
        stderrFd,
        log: () => {},
        prompt,
      });
      answer = result.text ?? '';
      if (result.stopReason && result.stopReason !== 'end_turn') {
        failure = `stopReason ${result.stopReason}`;
      }
    } catch (error) {
      failure = error.message;
      try { detail = fs.readFileSync(stderrPath, 'utf8').trim().slice(-600); } catch { /* none */ }
    } finally {
      try { fs.closeSync(stderrFd); } catch { /* closed */ }
      try { fs.unlinkSync(stderrPath); } catch { /* gone */ }
    }
  } else {
    const built = agent.buildRun(ctx);
    const child = spawn(binPath, built.args, {
      cwd: ctx.cwd,
      env: childEnv(built.env ?? {}),
      stdio: [built.stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += String(d); });
    child.stderr.on('data', (d) => { stderr += String(d); });
    if (built.stdinPrompt) {
      try {
        child.stdin.end(`${prompt}\n`);
      } catch {
        // the close handler reports the outcome
      }
    }

    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 180000);
      child.on('close', (c) => { clearTimeout(timer); resolve(c); });
    });

    const resultFileText = fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : '';
    const parsed = agent.parse({ stdout, resultFile: resultFileText });
    answer = parsed.text ?? '';
    if (code !== 0 || parsed.isError || !answer.trim()) {
      failure = parsed.error || `exit ${code}`;
      detail = String(parsed.text.trim() || stderr.trim() || stdout.trim()).slice(-600);
    }
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (!failure && answer.trim()) {
    record('ok', 'smoke', `${agent.bin} answered in ${seconds}s`, answer.trim().slice(0, 300));
  } else {
    record(
      'fail',
      'smoke',
      `${agent.bin} did not return an answer${failure ? ` (${failure})` : ''}`,
      detail || answer.trim().slice(-600),
    );
  }
  try { fs.unlinkSync(resultFile); } catch {}
}

async function main() {
  if (!asJson) {
    console.log('\nagent-bridge doctor\n===================');
  }
  checkRuntime();
  // Independent areas overlap: agent/help probes, proxy health and the bridge
  // boot check do not depend on each other.
  const [available] = await Promise.all([checkAgents(), checkProxy(), checkBridgeBoots()]);
  // ACP handshakes are independent per agent too.
  await Promise.all(available.map((id) => checkAcpHandshake(id)));
  if (smokeAgent) await runSmoke(smokeAgent);

  flushRecords();

  const failures = results.filter((r) => r.status === 'fail');
  const warnings = results.filter((r) => r.status === 'warn');

  if (asJson) {
    console.log(JSON.stringify({ ok: failures.length === 0, results }, null, 2));
  } else {
    console.log(`\n${results.filter((r) => r.status === 'ok').length} ok, ${warnings.length} warning(s), ${failures.length} failure(s)`);
    if (failures.length) {
      console.log('\nFix the failures above before delegating — each line names the command to look at.');
    } else if (warnings.length) {
      console.log('\nWarnings are non-blocking; delegation should work.');
    }
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(`doctor crashed: ${error.stack ?? error.message}`);
  process.exit(1);
});
