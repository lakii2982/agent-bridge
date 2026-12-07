#!/usr/bin/env node
// Host-side self check: `node server/doctor.mjs [--json] [--smoke <agent>]`
//
// Written because the adapters encode CLI flags taken from vendor docs, and docs
// drift. The doctor re-reads each CLI's own --help and reports any flag the
// adapter relies on that no longer exists, plus auth, PATH and proxy health.
//
// Exits 0 when everything it can check is healthy, 1 otherwise.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENTS, AGENT_IDS, buildAcpLaunch } from './adapters.mjs';
import { childEnv, hostPath, which } from './lib/paths.mjs';
import { canReach, primeProxy, proxyInfo } from './lib/proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, 'bridge.mjs');

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const smokeIndex = argv.indexOf('--smoke');
const smokeAgent = smokeIndex >= 0 ? argv[smokeIndex + 1] : null;
const skipNetwork = argv.includes('--offline');

const VENDOR_HOSTS = [
  ['api.openai.com', 443, 'codex'],
  ['api.anthropic.com', 443, 'claude'],
  ['api.kimi.com', 443, 'kimi'],
  ['opencode.ai', 443, 'opencode'],
  ['generativelanguage.googleapis.com', 443, 'antigravity'],
  ['api.deepseek.com', 443, 'dsh'],
];

const results = [];
const notes = [];

function record(status, area, message, detail) {
  results.push({ status, area, message, detail });
  if (!asJson) {
    const icon = status === 'ok' ? '✔' : status === 'warn' ? '⚠' : '✖';
    console.log(`${icon} [${area}] ${message}`);
    if (detail) {
      for (const line of String(detail).split('\n')) console.log(`    ${line}`);
    }
  }
}

function capture(bin, args, timeout = 15000) {
  // spawnSync, not execFileSync: some CLIs (agy among them) print their usage
  // text to stderr and exit 0, which execFileSync drops on the success path.
  const out = spawnSync(bin, args, {
    timeout,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv(),
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: out.status === 0 && !out.error,
    output: `${out.stdout ?? ''}${out.stderr ?? ''}`,
    error: out.error?.message ?? (out.status ? `exit code ${out.status}` : null),
  };
}

function parseVersion(text) {
  const line = String(text).trim().split('\n').find((l) => l.trim());
  return line ? line.trim().slice(0, 120) : null;
}

async function checkRuntime() {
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
    record('warn', 'proxy', 'no proxy detected — connections go direct', info.detail);
  } else if (info.source === 'disabled') {
    record('warn', 'proxy', 'proxying disabled via AGENT_BRIDGE_PROXY', info.detail);
  } else {
    record('ok', 'proxy', `${info.source}: ${info.url ?? info.socks}`, info.detail);
    record('ok', 'proxy', `NO_PROXY excludes loopback`, info.env?.NO_PROXY);
    const endpoint = info.url ?? info.socks;
    if (endpoint) {
      try {
        const url = new URL(endpoint);
        const reachable = await canReach(url.hostname, Number(url.port || 80), 2500);
        record(
          reachable ? 'ok' : 'fail',
          'proxy',
          reachable ? `proxy port accepts connections (${url.host})` : `proxy port is NOT reachable (${url.host})`,
          reachable ? null : 'Start the proxy client (QuickQ/Clash), or set AGENT_BRIDGE_PROXY explicitly.',
        );
      } catch {
        record('warn', 'proxy', 'proxy URL could not be parsed', endpoint);
      }
    }
    if (!info.url && info.socks) {
      record('warn', 'proxy', 'system exposes SOCKS only — HTTP-CONNECT-only CLIs will bypass it', info.socks);
    }
  }

  if (skipNetwork) return;

  const direct = [];
  for (const [host, port, agent] of VENDOR_HOSTS) {
    const ok = await canReach(host, port, 3500);
    direct.push(`${host}:${port} ${ok ? 'reachable' : 'unreachable'} (${agent})`);
  }
  const anyDirect = direct.some((line) => line.includes('reachable'));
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
    const timer = setTimeout(() => resolve({ ok: false, reason: 'timeout after 8s' }), 8000);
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

function checkAgents() {
  const available = [];
  for (const id of AGENT_IDS) {
    const agent = AGENTS[id];
    const binPath = which(agent.bin);
    if (!binPath) {
      record('warn', id, `${agent.bin} not found on PATH — skipped`, 'Install it, or symlink it into /usr/local/bin.');
      continue;
    }
    available.push(id);

    const version = parseVersion(capture(binPath, ['--version']).output ?? '');
    record('ok', id, `${binPath}${version ? ` — ${version}` : ''}`);

    const auth = agent.authHint();
    record(
      auth.state === 'unknown' ? 'warn' : 'ok',
      id,
      `auth ${auth.state}: ${auth.detail}`,
      auth.state === 'unknown' ? `Run the vendor's login command before delegating.` : null,
    );

    for (const probe of agent.helpProbes ?? []) {
      const out = capture(binPath, probe.args, 20000);
      const haystack = out.output ?? '';
      if (!haystack.trim()) {
        record('warn', id, `\`${agent.bin} ${probe.args.join(' ')}\` printed nothing — cannot verify flags`);
        continue;
      }
      const missing = probe.expect.filter((flag) => !haystack.includes(flag));
      if (missing.length === 0) {
        record('ok', id, `flags verified in \`${agent.bin} ${probe.args.join(' ')}\``, probe.expect.join(' '));
      } else {
        record(
          'fail',
          id,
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
// prompt, so it costs no tokens. Catches broken ACP entry points and expired
// logins (servers answer AUTH_REQUIRED) before a real task does.
async function checkAcpHandshake(agentId) {
  const agent = AGENTS[agentId];
  const binPath = which(agent.bin);
  if (!binPath || agent.protocol !== 'acp') return;

  const child = spawn(binPath, buildAcpLaunch(agent, {}), {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let stderrBuf = '';
  const waiters = new Map();
  child.stderr.on('data', (d) => { stderrBuf += String(d); });
  child.stdout.on('data', (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const waiter = waiters.get(msg.id);
        if (waiter) { waiters.delete(msg.id); waiter(msg); }
      } catch {
        // banner noise
      }
    }
  });

  const request = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out after 20s`)), 20000);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
        else resolve(msg.result ?? {});
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await request(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
    const info = init.agentInfo ?? {};
    const session = await request(2, 'session/new', { cwd: os.tmpdir(), mcpServers: [] });
    const caps = init.agentCapabilities ?? {};
    const resume = caps.loadSession ? 'session/load ✓' : caps.sessionCapabilities?.resume ? 'session/resume ✓' : 'no resume';
    record(
      'ok',
      agentId,
      `ACP handshake ok — ${info.name ?? 'unknown'} ${info.version ?? ''}`.trim(),
      `session ${session.sessionId ?? '?'} · ${resume}`,
    );
  } catch (error) {
    const tail = stderrBuf.trim().split('\n').slice(-3).join('\n');
    record('fail', agentId, 'ACP handshake failed', `${error.message}${tail ? `\nstderr: ${tail}` : ''}`);
  } finally {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 1500).unref?.();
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
  const ctx = {
    prompt: 'Reply with exactly the single word PONG and nothing else. Do not use any tools.',
    model: null,
    cwd: os.tmpdir(),
    resultFile,
    extraArgs: [],
    agentName: null,
    inGitRepo: false,
    sessionId: null,
  };
  const built = agent.buildRun(ctx);

  if (!asJson) console.log(`\n▶ smoke: delegating a one-word task to ${agent.bin} (this costs a token or two)\n`);

  const started = Date.now();
  const child = spawn(binPath, built.args, {
    cwd: ctx.cwd,
    env: childEnv(built.env ?? {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += String(d); });
  child.stderr.on('data', (d) => { stderr += String(d); });

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 180000);
    child.on('close', (c) => { clearTimeout(timer); resolve(c); });
  });

  const resultFileText = fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : '';
  const parsed = agent.parse({ stdout, resultFile: resultFileText });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  if (code === 0 && !parsed.isError && parsed.text.trim()) {
    record('ok', 'smoke', `${agent.bin} answered in ${seconds}s`, parsed.text.trim().slice(0, 300));
  } else {
    record(
      'fail',
      'smoke',
      `${agent.bin} did not return an answer (code ${code})`,
      String(parsed.error || parsed.text.trim() || stderr.trim() || stdout.trim()).slice(-600),
    );
  }
  try { fs.unlinkSync(resultFile); } catch {}
}

async function main() {
  if (!asJson) {
    console.log('\nagent-bridge doctor\n===================');
  }
  await checkRuntime();
  await checkProxy();
  await checkBridgeBoots();
  const available = checkAgents();
  for (const id of available) {
    await checkAcpHandshake(id);
  }
  if (smokeAgent) await runSmoke(smokeAgent);

  const failures = results.filter((r) => r.status === 'fail');
  const warnings = results.filter((r) => r.status === 'warn');

  if (asJson) {
    console.log(JSON.stringify({ ok: failures.length === 0, results, notes }, null, 2));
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
