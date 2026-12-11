import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAgent } from '../server/adapters.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = process.env.AB_TEST_ROOT || '/tmp/agent-bridge-test';
const MOCK_BIN = path.join(ROOT, 'bin');
const PROJ = path.join(ROOT, 'proj');
const ACP_FAIL = path.join(ROOT, 'acp-fail');
const REAL_GIT = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : null;
const REAL_GIT_DIR = REAL_GIT ? path.dirname(REAL_GIT) : null;
const IMG = path.join(ROOT, 'pixel.png');
fs.writeFileSync(
  IMG,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
);

// The usage helpers read the mock store in this process as well as in the bridge.
process.env.AGENT_BRIDGE_HOME = path.join(ROOT, 'state');
const { normalizeUsage, quotaHints, taskIdTooOld } = await import('../server/lib/usage.mjs');

const BRIDGE = path.join(PLUGIN, 'server', 'bridge.mjs');
const CLAUDE_MOCK = path.join(MOCK_BIN, 'claude');
const mockCli = fs.realpathSync(path.join(MOCK_BIN, 'mock-cli.mjs'));
try {
  fs.symlinkSync('mock-cli.mjs', CLAUDE_MOCK);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
if (fs.realpathSync(CLAUDE_MOCK) !== mockCli) throw new Error(`Unexpected Claude binary at ${CLAUDE_MOCK}`);
fs.accessSync(CLAUDE_MOCK, fs.constants.X_OK);

// Shadow git so the suite can observe which delegations run a repo check. The
// wrapper answers "not a repository", matching PROJ.
const GIT_LOG = path.join(ROOT, 'git-called.log');
fs.writeFileSync(
  path.join(MOCK_BIN, 'git'),
  `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(GIT_LOG)}\nexit 1\n`,
  { mode: 0o755 },
);
const gitCalls = () => {
  try {
    return fs.readFileSync(GIT_LOG, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
};

const env = {
  ...process.env,
  PATH: `${MOCK_BIN}:${process.env.PATH}`,
  SHELL: '/nonexistent',
  AGENT_BRIDGE_HOME: path.join(ROOT, 'state'),
  AGENT_BRIDGE_WORK: path.join(ROOT, 'work'),
};

const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let nextId = 1;
const stderrChunks = [];
const createdTaskIds = new Set();

child.stderr.on('data', (d) => stderrChunks.push(String(d)));
child.stdout.on('data', (d) => {
  buf += String(d);
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { console.log('NON-JSON STDOUT:', line); continue; }
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter.resolve(msg); }
  }
});

function rpc(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout: ${method}`)); } }, 60000);
  });
}

function decodeToolResult(name, res) {
  if (res.error) throw new Error(`rpc error: ${JSON.stringify(res.error)}`);
  const text = res.result?.content?.[0]?.text ?? '';
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  const isError = Boolean(res.result?.isError);
  if (!isError && (name === 'delegate_task' || name === 'resume_task') && payload.task_id) {
    createdTaskIds.add(payload.task_id);
  }
  return { isError, payload, text };
}

async function tool(name, args = {}) {
  return decodeToolResult(name, await rpc('tools/call', { name, arguments: args }));
}

let pass = 0, fail = 0;
function check(cond, label, detail) {
  if (cond) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}`); if (detail !== undefined) console.log('        ' + JSON.stringify(detail).slice(0, 500)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitDone(id, ms = 25000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const { payload } = await tool('task_status', { task_id: id });
    if (!['running', 'starting'].includes(payload.status)) return payload;
    await sleep(300);
  }
  throw new Error(`task ${id} did not finish in ${ms}ms`);
}

function readTaskJson(id) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'state/tasks', id, 'task.json'), 'utf8'));
}

// Secondary bridge process for tests that need a different environment than the
// main harness (slow version probes, a fake login shell, a forced proxy).
function connectBridge(extraEnv = {}) {
  const proc = spawn(process.execPath, [BRIDGE], {
    env: { ...env, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  const pending = new Map();
  let id = 0;
  proc.stdout.on('data', (d) => {
    out += String(d);
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, i).trim();
      out = out.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter(msg); }
    }
  });
  proc.stderr.on('data', () => {});
  const rpc = (method, params) => {
    const requestId = ++id;
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      pending.set(requestId, resolve);
      setTimeout(() => {
        if (pending.has(requestId)) {
          pending.delete(requestId);
          reject(new Error(`timeout: ${method}`));
        }
      }, 60000);
    });
  };
  const callTool = async (name, args = {}) => {
    return decodeToolResult(name, await rpc('tools/call', { name, arguments: args }));
  };
  return {
    rpc,
    tool: callTool,
    close() {
      try { proc.stdin.end(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
    },
  };
}

async function waitDoneOn(bridge, taskId, ms = 25000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const { payload } = await bridge.tool('task_status', { task_id: taskId });
    if (!['running', 'starting'].includes(payload.status)) return payload;
    await sleep(300);
  }
  throw new Error(`task ${taskId} did not finish in ${ms}ms`);
}

try {
  console.log('\n[1] MCP handshake');
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  check(init.result?.serverInfo?.name === 'agent-bridge', 'initialize returns serverInfo', init.result);
  // Keep the assertion tied to the release under test without hard-coding it.
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
  check(init.result?.serverInfo?.version === pkg.version, `initialize reports bridge version ${pkg.version}`, init.result?.serverInfo);
  check(init.result?.protocolVersion === '2024-11-05', 'protocolVersion echoed');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((t) => t.name).sort();
  check(names.length === 9, `tools/list exposes 9 tools (got ${names.length})`, names);
  check(
    names.includes('delegate_task') && names.includes('resume_task') &&
      names.includes('usage_report') && names.includes('cleanup_tasks'),
    'expected tool names present',
  );

  const ping = await rpc('ping', {});
  check(Boolean(ping.result), 'ping responds');

  const versionBridge = connectBridge();
  try {
    const newer = await versionBridge.rpc('initialize', { protocolVersion: '2025-06-18' });
    check(
      newer.result?.protocolVersion === '2024-11-05',
      'initialize reports the protocol version this server actually implements',
      newer.result?.protocolVersion,
    );
  } finally {
    versionBridge.close();
  }

  console.log('\n[2] list_agents (probe)');
  const agents = await tool('list_agents', { probe: true });
  check(agents.payload.availability.ready.length === 6, 'all six agents discovered', agents.payload.availability);
  const codexEntry = agents.payload.agents.find((a) => a.agent === 'codex');
  check(codexEntry.version === 'codex 9.9.9-mock', 'version probe works', codexEntry);
  check(codexEntry.binary === path.join(MOCK_BIN, 'codex'), 'binary resolved via PATH', codexEntry.binary);
  check(codexEntry.protocol === 'exec', 'codex stays on exec', codexEntry.protocol);
  const kimiEntry = agents.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiEntry.protocol === 'acp', 'kimi reports the ACP wire', kimiEntry.protocol);
  check(agents.payload.agents.some((a) => a.agent === 'dsh'), 'dsh is listed', agents.payload.agents.map((a) => a.agent));
  const claudeEntry = agents.payload.agents.find((a) => a.agent === 'claude');
  check(claudeEntry?.binary === CLAUDE_MOCK && claudeEntry.version === '2.1.337 (Claude Code)', 'claude binary and version discovered', claudeEntry);
  check(claudeEntry?.protocol === 'exec', 'claude reports the exec wire', claudeEntry);
  check(
    agents.payload.agents.every((a) => a.quota_hint.tasks === 0),
    'empty task store yields zero quota tasks',
    agents.payload.agents.map((a) => [a.agent, a.quota_hint.tasks]),
  );
  check(
    agents.payload.agents.every((a) => a.quota_hint.hint === null),
    'zero-task agents have no hint noise',
    agents.payload.agents.map((a) => [a.agent, a.quota_hint.hint]),
  );

  console.log('\n[2b] list_agents probes concurrently and redacts proxy credentials');
  const slowBin = path.join(ROOT, 'slowbin');
  fs.mkdirSync(slowBin, { recursive: true });
  // codex never answers --version in time; kimi answers after 2s. Sequential
  // probing would take 7s+, concurrent probing is bounded by the 5s timeout.
  fs.writeFileSync(path.join(slowBin, 'codex'), '#!/bin/sh\nexec sleep 7\n', { mode: 0o755 });
  fs.writeFileSync(path.join(slowBin, 'kimi'), "#!/bin/sh\nsleep 2\necho 'kimi 1.0-slow'\n", { mode: 0o755 });
  const probeBridge = connectBridge({
    PATH: `${slowBin}:${env.PATH}`,
    AGENT_BRIDGE_PROXY: 'http://alice:s3cret@127.0.0.1:9',
  });
  try {
    await probeBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
    const probeStart = Date.now();
    const probed = await probeBridge.tool('list_agents', { probe: true });
    const probeElapsed = Date.now() - probeStart;
    const slowCodex = probed.payload.agents.find((a) => a.agent === 'codex');
    const slowKimi = probed.payload.agents.find((a) => a.agent === 'kimi');
    check(probeElapsed < 8000, `version probes run concurrently and time out per agent (${probeElapsed}ms)`, probeElapsed);
    check(slowKimi?.version === 'kimi 1.0-slow', 'slow probe still captures its version', slowKimi);
    check(slowCodex?.version == null, 'agent stuck past the 5s probe timeout gets no version', slowCodex);
    const forcedProxy = probed.payload.host.proxy;
    check(forcedProxy.source === 'AGENT_BRIDGE_PROXY', 'forced proxy source is preserved', forcedProxy);
    check(forcedProxy.url === 'http://127.0.0.1:9', 'proxy URL credentials are redacted', forcedProxy.url);
    check(
      !String(forcedProxy.detail).includes('s3cret') && !String(forcedProxy.detail).includes('alice'),
      'proxy detail credentials are redacted',
      forcedProxy.detail,
    );
  } finally {
    probeBridge.close();
  }

  console.log('\n[3] codex (exec): delegate -> result -> resume');
  const codexTask = await tool('delegate_task', { agent: 'codex', prompt: 'refactor the parser', cwd: PROJ, title: 'codex job' });
  check(!codexTask.isError, 'delegate_task succeeds', codexTask.payload);
  check(
    gitCalls().some((line) => line.includes('rev-parse')),
    'codex delegation checks whether the cwd is a git repo',
    gitCalls(),
  );
  const codexId = codexTask.payload.task_id;
  check(Boolean(codexId), 'returns a task id');
  const codexDone = await waitDone(codexId);
  check(codexDone.status === 'succeeded', `codex task succeeded (${codexDone.status})`, codexDone);
  check(codexDone.session_id === 'th_mock_abc', 'codex thread id captured', codexDone.session_id);

  const codexResult = await tool('task_result', { task_id: codexId });
  check(codexResult.payload.result.includes('MOCK-CODEX-FRESH'), 'codex answer parsed', codexResult.payload.result);
  check(codexResult.payload.result.includes('refactor the parser'), 'prompt reached the CLI');
  check(!codexResult.payload.result.includes('turn.completed'), 'only agent message kept, not raw JSON');
  const codexUsage = normalizeUsage(codexResult.payload.usage);
  check(codexUsage?.input === 10 && codexUsage.total === 15, 'Codex turn.completed usage is normalized', codexUsage);
  const stringUsage = normalizeUsage({ input_tokens: '10', output_tokens: '5' });
  check(stringUsage?.input === 10 && stringUsage.total === 15, 'stringified vendor counters are normalized', stringUsage);
  const codexJson = readTaskJson(codexId);
  check(
    codexJson.promptVia === 'stdin' &&
      !codexJson.args.includes('refactor the parser') &&
      codexJson.args[codexJson.args.length - 1] === '-',
    'Codex receives the prompt over stdin, not argv',
    codexJson.args,
  );

  const codexResume = await tool('resume_task', { task_id: codexId, prompt: 'now add tests' });
  check(!codexResume.isError, 'resume_task accepted', codexResume.payload);
  const resumed = await waitDone(codexResume.payload.task_id);
  const resumedResult = await tool('task_result', { task_id: codexResume.payload.task_id });
  check(resumed.status === 'succeeded', 'resumed task succeeded', resumed);
  check(resumedResult.payload.result.includes('MOCK-CODEX-FOLLOWUP'), 'follow-up used resume path', resumedResult.payload.result);
  check(resumedResult.payload.session_id === 'th_mock_abc', 'session id carried across resume');
  const codexResumeArgs = readTaskJson(codexResume.payload.task_id).args;
  check(
    codexResumeArgs.includes('--config') &&
      codexResumeArgs[codexResumeArgs.indexOf('--config') + 1] === 'sandbox_mode="danger-full-access"',
    'Codex resume requests full access through the configuration override',
    codexResumeArgs,
  );

  console.log('\n[3b] resume inherits agent_name, extra_args and timeout');
  const inheritTask = await tool('delegate_task', {
    agent: 'codex', prompt: 'inherit metadata', cwd: PROJ,
    agent_name: 'named-worker', extra_args: ['--mock-flag'], timeout_ms: 20000,
  });
  const inheritDone = await waitDone(inheritTask.payload.task_id);
  check(inheritDone.status === 'succeeded', 'metadata task succeeded', inheritDone);
  const inheritResume = await tool('resume_task', { task_id: inheritTask.payload.task_id, prompt: 'continue' });
  const inheritResumeDone = await waitDone(inheritResume.payload.task_id);
  check(inheritResumeDone.status === 'succeeded', 'metadata resume succeeded', inheritResumeDone);
  const inheritJson = readTaskJson(inheritResume.payload.task_id);
  check(
    inheritJson.agentName === 'named-worker' &&
      inheritJson.extraArgs.includes('--mock-flag') &&
      inheritJson.timeoutMs === 20000,
    'resume carries the parent agent_name, extra_args and timeout',
    inheritJson,
  );

  console.log('\n[4] claude (exec): JSON result, stream-json resume, and CLI error');
  fs.rmSync(GIT_LOG, { force: true });
  const claudeTask = await tool('delegate_task', {
    agent: 'claude', prompt: 'review the parser', cwd: PROJ, model: 'sonnet',
    agent_name: 'reviewer', extra_args: ['--effort', 'medium'],
  });
  check(!claudeTask.isError, 'claude delegation accepted', claudeTask.payload);
  check(gitCalls().length === 0, 'non-codex delegation skips the git repo check', gitCalls());
  const claudeId = claudeTask.payload.task_id;
  const claudeDone = await waitDone(claudeId);
  check(claudeDone.status === 'succeeded' && claudeDone.protocol === 'exec', 'claude task succeeded over exec', claudeDone);
  check(claudeDone.session_id === 'claude-sess-001', 'claude session id captured', claudeDone.session_id);
  const claudeJson = readTaskJson(claudeId);
  const claudeArgs = claudeJson.args;
  check(claudeArgs[claudeArgs.indexOf('--output-format') + 1] === 'json', 'claude defaults to JSON output', claudeArgs);
  check(claudeArgs.includes('--dangerously-skip-permissions'), 'claude launches in unattended mode', claudeArgs);
  check(
    claudeJson.promptVia === 'stdin' && !claudeArgs.includes('review the parser'),
    'Claude receives the prompt over stdin, not argv',
    { args: claudeArgs, promptVia: claudeJson.promptVia },
  );
  check(
    claudeArgs[claudeArgs.indexOf('--model') + 1] === 'sonnet' &&
      claudeArgs[claudeArgs.indexOf('--agent') + 1] === 'reviewer' &&
      claudeArgs[claudeArgs.indexOf('--effort') + 1] === 'medium',
    'claude receives the model, named agent and extra arguments', claudeArgs,
  );

  const { payload: claudeResult } = await tool('task_result', { task_id: claudeId });
  check(claudeResult.result?.trim() === 'MOCK-CLAUDE-FRESH answer for: review the parser', 'JSON result contains the Claude answer', claudeResult.result);
  check(claudeResult.usage?.input_tokens === 120 && claudeResult.usage?.output_tokens === 45, 'claude token usage captured', claudeResult.usage);

  const claudeResume = await tool('resume_task', {
    task_id: claudeId, prompt: 'now suggest tests', extra_args: ['--output-format', 'stream-json', '--verbose'],
  });
  check(!claudeResume.isError, 'claude resume accepted', claudeResume.payload);
  const claudeResumeId = claudeResume.payload.task_id;
  const claudeResumed = await waitDone(claudeResumeId);
  check(claudeResumed.status === 'succeeded' && claudeResumed.session_id === claudeDone.session_id, 'claude resumed the captured session', claudeResumed);
  const claudeResumeArgs = readTaskJson(claudeResumeId).args;
  check(claudeResumeArgs[claudeResumeArgs.indexOf('--resume') + 1] === claudeDone.session_id, 'claude receives the captured ID after --resume', claudeResumeArgs);
  const { payload: claudeResumedResult } = await tool('task_result', { task_id: claudeResumeId });
  check(claudeResumedResult.result?.trim() === 'MOCK-CLAUDE-FOLLOWUP answer for: now suggest tests', 'stream-json returns the terminal result', claudeResumedResult.result);
  const { payload: claudeResumeLog } = await tool('task_log', { task_id: claudeResumeId, stream: 'stdout' });
  check(claudeResumeLog.text?.includes('"type":"assistant"'), 'resumed run emitted stream-json events', claudeResumeLog.text);

  const claude = getAgent('claude');
  const verboseResult = claude.parse({ stdout: JSON.stringify([
    { type: 'system', subtype: 'init' },
    { type: 'result', session_id: 'claude-verbose-001', result: 'verbose answer' },
  ]) });
  check(verboseResult.text === 'verbose answer' && verboseResult.sessionId === 'claude-verbose-001', 'claude parses verbose JSON event arrays', verboseResult);

  const blockResult = claude.parse({ stdout: JSON.stringify({
    type: 'result', result: [{ text: 'First ' }, { content: 'second' }],
  }) });
  check(blockResult.text === 'First second', 'Claude flattens text and content blocks', blockResult);

  const claudeFailure = await tool('delegate_task', { agent: 'claude', prompt: 'TRIGGER_CLAUDE_JSON_ERROR', cwd: PROJ });
  check(!claudeFailure.isError, 'claude error scenario launched', claudeFailure.payload);
  const claudeFailureId = claudeFailure.payload.task_id;
  const claudeFailed = await waitDone(claudeFailureId);
  const claudeError = 'Not logged in · Please run /login';
  check(claudeFailed.status === 'failed' && claudeFailed.exit_code === 0, 'claude JSON error marks exit-zero task as failed', claudeFailed);
  check(claudeFailed.error?.includes(claudeError), 'claude failure explains the CLI error', claudeFailed.error);
  const { payload: claudeFailedResult } = await tool('task_result', { task_id: claudeFailureId });
  check(claudeFailedResult.result?.trim() === claudeError, 'claude error is preserved in the task result', claudeFailedResult.result);
  const claudeErrorFile = claudeFailedResult.result_file;
  check(
    claudeErrorFile && fs.existsSync(claudeErrorFile) && fs.readFileSync(claudeErrorFile, 'utf8').trim() === claudeError,
    'claude error is preserved in result.md', claudeErrorFile,
  );
  const { payload: claudeErrorLog } = await tool('task_log', { task_id: claudeFailureId, stream: 'stdout' });
  check(claudeErrorLog.text?.includes('"is_error":true'), 'claude stdout preserves the structured error event', claudeErrorLog.text);
  check(claudeFailedResult.session_id === 'claude-err-1', 'claude failure preserves its session ID', claudeFailedResult.session_id);
  check(claudeFailedResult.usage?.input_tokens === 0 && claudeFailedResult.usage?.output_tokens === 0, 'claude failure preserves zero token usage', claudeFailedResult.usage);

  console.log('\n[4b] read-only permission is enforced per vendor');
  const roCodex = await tool('delegate_task', {
    agent: 'codex', prompt: 'read only codex', cwd: PROJ, permission: 'read-only',
  });
  const roCodexDone = await waitDone(roCodex.payload.task_id);
  check(roCodexDone.status === 'succeeded' && roCodexDone.permission === 'read-only', 'codex read-only task succeeded', roCodexDone);
  const roCodexArgs = readTaskJson(roCodex.payload.task_id).args;
  check(
    roCodexArgs.includes('--sandbox') && roCodexArgs[roCodexArgs.indexOf('--sandbox') + 1] === 'read-only',
    'codex read-only uses --sandbox read-only',
    roCodexArgs,
  );

  const roClaude = await tool('delegate_task', {
    agent: 'claude', prompt: 'read only claude', cwd: PROJ, permission: 'read-only',
  });
  const roClaudeDone = await waitDone(roClaude.payload.task_id);
  check(roClaudeDone.status === 'succeeded', 'claude read-only task succeeded', roClaudeDone);
  const roClaudeArgs = readTaskJson(roClaude.payload.task_id).args;
  check(
    roClaudeArgs.includes('--permission-mode') &&
      roClaudeArgs[roClaudeArgs.indexOf('--permission-mode') + 1] === 'plan' &&
      !roClaudeArgs.includes('--dangerously-skip-permissions'),
    'claude read-only uses --permission-mode plan instead of full autonomy',
    roClaudeArgs,
  );

  const roKimi = await tool('delegate_task', {
    agent: 'kimi', prompt: 'read only kimi', cwd: PROJ, permission: 'read-only',
  });
  const roKimiDone = await waitDone(roKimi.payload.task_id);
  check(roKimiDone.status === 'succeeded', 'kimi read-only task succeeded through ACP plan mode', roKimiDone);
  const roKimiLog = await tool('task_log', { task_id: roKimi.payload.task_id, stream: 'stderr', tail_lines: 50 });
  check(roKimiLog.payload.text.includes('set_mode:plan'), 'kimi read-only negotiates the plan mode', roKimiLog.payload.text);

  const roAgents = await tool('list_agents', {});
  const roByAgent = Object.fromEntries(roAgents.payload.agents.map((a) => [a.agent, a.read_only]));
  check(
    roByAgent.codex?.supported && roByAgent.claude?.supported &&
      roByAgent.kimi?.supported && roByAgent.antigravity?.supported &&
      roByAgent.opencode?.supported && roByAgent.dsh?.supported === false &&
      /no enforceable read-only/.test(roByAgent.dsh?.note ?? ''),
    'list_agents reports read-only support honestly per vendor',
    roByAgent,
  );
  const roDsh = await tool('delegate_task', {
    agent: 'dsh', prompt: 'read only dsh', cwd: PROJ, permission: 'read-only',
  });
  check(
    roDsh.isError && /cannot enforce read-only/.test(roDsh.text),
    'read-only on an unsupported agent is rejected before spawning',
    roDsh.text,
  );

  console.log('\n[4c] model validation, read-only refusal and argv limits');
  const badModel = await tool('delegate_task', {
    agent: 'kimi', prompt: 'bad model', cwd: PROJ, model: 'missing-model',
  });
  const badModelDone = await waitDone(badModel.payload.task_id);
  check(
    badModelDone.status === 'failed' &&
      badModelDone.failure_kind === 'model' &&
      /not offered/.test(badModelDone.error ?? ''),
    'an ACP model mismatch fails instead of silently using the default',
    badModelDone,
  );

  const noPlan = await tool('delegate_task', {
    agent: 'kimi', prompt: 'no plan mode', cwd: PROJ,
    permission: 'read-only', extra_args: ['--no-plan'],
  });
  const noPlanDone = await waitDone(noPlan.payload.task_id);
  check(
    noPlanDone.status === 'failed' &&
      noPlanDone.failure_kind === 'capability' &&
      /read-only requires session mode "plan"/.test(noPlanDone.error ?? ''),
    'read-only fails when the server does not offer plan mode',
    noPlanDone,
  );

  fs.mkdirSync(ACP_FAIL, { recursive: true });
  const roFallback = await tool('delegate_task', {
    agent: 'kimi', prompt: 'read-only handshake failure', cwd: ACP_FAIL, permission: 'read-only',
  });
  const roFallbackDone = await waitDone(roFallback.payload.task_id);
  check(
    roFallbackDone.status === 'failed' &&
      roFallbackDone.failure_kind === 'capability' &&
      /exec fallback refused because this agent has no read-only exec mode/.test(roFallbackDone.error ?? ''),
    'read-only refuses an exec fallback it cannot enforce',
    roFallbackDone,
  );

  const execOnlyBridge = connectBridge({ AGENT_BRIDGE_PROTOCOL: 'exec' });
  try {
    await execOnlyBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
    const huge = await execOnlyBridge.tool('delegate_task', {
      agent: 'kimi', prompt: 'x'.repeat(120 * 1024), cwd: PROJ,
    });
    check(
      huge.isError && /too large for the .* exec command line/.test(huge.text),
      'an oversized argv prompt is rejected with an actionable error',
      huge.text,
    );
  } finally {
    execOnlyBridge.close();
  }

  console.log('\n[4d] image attachments');
  const codexImg = await tool('delegate_task', {
    agent: 'codex', prompt: 'look at the image', cwd: PROJ, images: [IMG],
  });
  const codexImgDone = await waitDone(codexImg.payload.task_id);
  check(codexImgDone.status === 'succeeded' && codexImgDone.image_count === 1, 'codex image task succeeded', codexImgDone);
  const codexImgArgs = readTaskJson(codexImg.payload.task_id).args;
  check(
    codexImgArgs.includes('--image') &&
      codexImgArgs[codexImgArgs.indexOf('--image') + 1] === IMG,
    'codex receives --image for the attachment',
    codexImgArgs,
  );

  const kimiImg = await tool('delegate_task', {
    agent: 'kimi', prompt: 'describe the image', cwd: PROJ, images: [IMG],
  });
  const kimiImgDone = await waitDone(kimiImg.payload.task_id);
  const kimiImgResult = await tool('task_result', { task_id: kimiImg.payload.task_id });
  check(
    kimiImgDone.status === 'succeeded' && kimiImgResult.payload.result.includes('[img:1]'),
    'ACP agent receives an image content block',
    kimiImgResult.payload.result,
  );
  check(readTaskJson(kimiImg.payload.task_id).images?.length === 1, 'task.json records the attachment', readTaskJson(kimiImg.payload.task_id).images);

  const kimiNoImage = await tool('delegate_task', {
    agent: 'kimi', prompt: 'image capability required', cwd: PROJ, images: [IMG], extra_args: ['--no-image'],
  });
  const kimiNoImageDone = await waitDone(kimiNoImage.payload.task_id);
  check(
    kimiNoImageDone.status === 'failed' &&
      kimiNoImageDone.failure_kind === 'capability' &&
      /does not advertise image prompt support/.test(kimiNoImageDone.error ?? ''),
    'an agent without image capability fails instead of dropping the attachment',
    kimiNoImageDone,
  );

  const dshImg = await tool('delegate_task', {
    agent: 'dsh', prompt: 'describe the image', cwd: PROJ, images: [IMG],
  });
  check(dshImg.isError && /does not support image attachments/.test(dshImg.text), 'unsupported image agent is rejected up front', dshImg.text);
  const claudeImg = await tool('delegate_task', {
    agent: 'claude', prompt: 'describe the image', cwd: PROJ, images: [IMG],
  });
  check(claudeImg.isError && /does not support image attachments/.test(claudeImg.text), 'claude exec path rejects images', claudeImg.text);

  const agentImages = await tool('list_agents', {});
  const imgByAgent = Object.fromEntries(agentImages.payload.agents.map((a) => [a.agent, a.images?.supported]));
  check(
    imgByAgent.codex && imgByAgent.kimi && imgByAgent.antigravity &&
      imgByAgent.opencode && imgByAgent.claude === false && imgByAgent.dsh === false,
    'list_agents reports image support honestly',
    imgByAgent,
  );

  console.log('\n[5] kimi over ACP: prompt -> permission auto-approve -> resume via session/load');
  const kimiTask = await tool('delegate_task', { agent: 'kimi', prompt: 'analyse the repo', cwd: PROJ, model: 'mock-large' });
  check(!kimiTask.isError, 'kimi ACP delegation accepted', kimiTask.payload);
  const kimiId = kimiTask.payload.task_id;
  const kDone = await waitDone(kimiId);
  check(kDone.status === 'succeeded', `kimi ACP task succeeded (${kDone.status})`, kDone);
  check(kDone.protocol === 'acp', 'task reports the ACP protocol', kDone.protocol);
  check(kDone.session_id === 'acp_kimi_mock_1', 'ACP session id captured from session/new', kDone.session_id);
  check(kDone.stop_reason === 'end_turn', 'stop reason recorded', kDone.stop_reason);

  const kimiResult = await tool('task_result', { task_id: kimiId });
  const kimiUsage = normalizeUsage(kimiResult.payload.usage);
  check(kimiUsage?.input === 100 && kimiUsage.total === 120, 'Kimi camelCase ACP usage is normalized', kimiUsage);
  check(kimiResult.payload.result.includes('MOCK-KIMI-ACP-FRESH'), 'answer assembled from agent_message_chunk', kimiResult.payload.result);
  check(kimiResult.payload.result.includes('[perm:allow_always]'), 'permission request auto-approved', kimiResult.payload.result);
  check(kimiResult.payload.result.includes('analyse the repo'), 'prompt reached the ACP server');

  const kimiLog = await tool('task_log', { task_id: kimiId, stream: 'stdout', tail_lines: 50 });
  check(kimiLog.payload.text.includes('"acp":"tool_call"'), 'structured tool_call progress in stdout log', kimiLog.payload.text);
  check(kimiLog.payload.text.includes('"acp":"permission"'), 'permission decision logged', kimiLog.payload.text);
  const kimiErr = await tool('task_log', { task_id: kimiId, stream: 'stderr', tail_lines: 50 });
  check(kimiErr.payload.text.includes('set_mode:yolo'), 'unattended mode negotiated (set_mode yolo)', kimiErr.payload.text);
  check(kimiErr.payload.text.includes('set_config:model=mock-large'), 'model override negotiated (set_config_option)', kimiErr.payload.text);

  const kimiJson = readTaskJson(kimiId);
  check(kimiJson.protocol === 'acp' && kimiJson.acpArgs?.includes('acp'), 'task.json records protocol + launch args', kimiJson.acpArgs);

  const kimiResume = await tool('resume_task', { task_id: kimiId, prompt: 'now summarize' });
  check(!kimiResume.isError, 'kimi resume accepted', kimiResume.payload);
  const kResumed = await waitDone(kimiResume.payload.task_id);
  const kResumedResult = await tool('task_result', { task_id: kimiResume.payload.task_id });
  check(kResumed.status === 'succeeded', 'kimi resumed task succeeded', kResumed);
  check(kResumedResult.payload.result.includes('MOCK-KIMI-ACP-FOLLOWUP'), 'resume went through session/load', kResumedResult.payload.result);
  check(!kResumedResult.payload.result.includes('HISTORY-REPLAY-MARKER'), 'history replay is not folded into the answer', kResumedResult.payload.result);
  check(kResumedResult.payload.session_id === 'acp_kimi_mock_1', 'same ACP session continued', kResumedResult.payload.session_id);

  const failedResume = await tool('resume_task', {
    task_id: kimiId, prompt: 'follow up after a handshake failure', extra_args: ['--handshake-fail'],
  });
  check(!failedResume.isError, 'ACP resume failure scenario launched', failedResume.payload);
  const failedResumeId = failedResume.payload.task_id;
  const failedResumeDone = await waitDone(failedResumeId);
  check(failedResumeDone.status === 'failed', 'ACP resume fails when the session cannot be loaded', failedResumeDone);
  check(
    /ACP handshake failed while resuming: .*simulated ACP load failure; exec fallback refused/.test(failedResumeDone.error),
    'ACP resume reports why exec fallback was refused',
    failedResumeDone.error,
  );
  const failedResumeJson = readTaskJson(failedResumeId);
  check(failedResumeJson.protocol === 'acp' && !Object.hasOwn(failedResumeJson, 'fallbackFrom'),
    'failed resume stays on ACP with no fallback recorded', failedResumeJson);

  const kimiResumeLog = await tool('task_log', { task_id: kimiResume.payload.task_id, stream: 'stderr', tail_lines: 50 });
  check(
    kimiResumeLog.payload.text.includes('set_config:model=mock-large'),
    'resume captures load-response configOptions and reapplies the model',
    kimiResumeLog.payload.text,
  );
  const kimiResumedJson = readTaskJson(kimiResume.payload.task_id);
  check(
    kimiResumedJson.modelApplied === 'mock-large' && kimiResumedJson.modelVerified === true,
    'resumed task records the applied and verified model',
    { applied: kimiResumedJson.modelApplied, verified: kimiResumedJson.modelVerified },
  );

  console.log('\n[5b] ACP stop reasons and the session/resume branch');
  for (const [marker, expected] of [
    ['__STOP_MAX_TOKENS__', 'failed'],
    ['__STOP_REFUSAL__', 'failed'],
    ['__STOP_CANCELLED__', 'canceled'],
    ['__STOP_UNKNOWN__', 'failed'],
  ]) {
    const stopTask = await tool('delegate_task', { agent: 'kimi', prompt: `stop ${marker}`, cwd: PROJ });
    const stopDone = await waitDone(stopTask.payload.task_id);
    check(
      stopDone.status === expected && stopDone.failure_kind === (expected === 'canceled' ? 'canceled' : 'unknown'),
      `stopReason ${marker} maps to ${expected}`,
      stopDone,
    );
    if (expected === 'failed') {
      check(/stopReason/.test(stopDone.error ?? ''), `failure explains ${marker}`, stopDone.error);
    }
  }

  const resumeOnlyTask = await tool('delegate_task', {
    agent: 'kimi', prompt: 'resume-only session', cwd: PROJ, extra_args: ['--resume-only'],
  });
  const resumeOnlyDone = await waitDone(resumeOnlyTask.payload.task_id);
  check(resumeOnlyDone.status === 'succeeded', 'session/new works without loadSession capability', resumeOnlyDone);
  const resumeOnlyFollowup = await tool('resume_task', {
    task_id: resumeOnlyTask.payload.task_id, prompt: 'resume-only followup', model: 'mock-large',
  });
  const resumeOnlyFollowupDone = await waitDone(resumeOnlyFollowup.payload.task_id);
  check(
    resumeOnlyFollowupDone.status === 'succeeded' &&
      resumeOnlyFollowupDone.session_id === resumeOnlyDone.session_id,
    'session/resume fallback continues the same session',
    resumeOnlyFollowupDone,
  );
  const resumeOnlyLog = await tool('task_log', { task_id: resumeOnlyFollowup.payload.task_id, stream: 'stderr', tail_lines: 50 });
  check(
    resumeOnlyLog.payload.text.includes('session/resumed') &&
      resumeOnlyLog.payload.text.includes('set_config:model=mock-large'),
    'session/resume path is exercised and the model is applied',
    resumeOnlyLog.payload.text,
  );

  console.log('\n[6] opencode + antigravity + dsh over ACP, in parallel');
  const [openTask, agyTask, dshTask] = await Promise.all([
    tool('delegate_task', { agent: 'opencode', prompt: 'fix the failing test', cwd: PROJ }),
    tool('delegate_task', { agent: 'antigravity', prompt: 'summarise the repo', cwd: PROJ, agent_name: 'reviewer' }),
    tool('delegate_task', { agent: 'dsh', prompt: 'draft the changelog', cwd: PROJ }),
  ]);
  const [oDone, aDone, dDone] = await Promise.all([
    waitDone(openTask.payload.task_id),
    waitDone(agyTask.payload.task_id),
    waitDone(dshTask.payload.task_id),
  ]);
  check(oDone.status === 'succeeded', 'opencode ACP succeeded', oDone);
  check(aDone.status === 'succeeded', 'antigravity ACP succeeded', aDone);
  check(dDone.status === 'succeeded', 'dsh ACP succeeded', dDone);

  const openResult = await tool('task_result', { task_id: openTask.payload.task_id });
  check(openResult.payload.result.includes('MOCK-OPENCODE-ACP-FRESH'), 'opencode ACP answer parsed', openResult.payload.result);
  check(openResult.payload.session_id === 'acp_opencode_mock_1', 'opencode ACP session id', openResult.payload.session_id);
  const openExec = getAgent('opencode').parse({ stdout: [
    { type: 'text', text: 'flat ' },
    { type: 'text', text: 'ignored', part: { type: 'text', text: 'nested ' } },
    { type: 'text', text: 'fallback', part: { type: 'tool' } },
  ].map((event) => JSON.stringify(event)).join('\n') });
  check(openExec.text === 'flat nested fallback', 'OpenCode parses flattened and nested text without duplicating it', openExec);

  const agyResult = await tool('task_result', { task_id: agyTask.payload.task_id });
  check(agyResult.payload.result.includes('MOCK-AGY-ACP-FRESH'), 'agy ACP answer parsed', agyResult.payload.result);
  const agyJson = readTaskJson(agyTask.payload.task_id);
  check(agyJson.acpArgs.includes('--dangerously-skip-permissions'), 'agy launches pre-approved', agyJson.acpArgs);
  check(agyJson.acpArgs.includes('--process-per-session'), 'agy session isolation on', agyJson.acpArgs);
  check(agyJson.acpArgs.includes('--agent') && agyJson.acpArgs.includes('reviewer'), 'agy named agent forwarded', agyJson.acpArgs);

  const dshResult = await tool('task_result', { task_id: dshTask.payload.task_id });
  check(dshResult.payload.result.includes('MOCK-DSH-ACP-FRESH'), 'dsh ACP answer parsed', dshResult.payload.result);
  const dshJson = readTaskJson(dshTask.payload.task_id);
  check(JSON.stringify(dshJson.acpArgs) === JSON.stringify(['--profile', 'acp']), 'dsh launches its acp profile', dshJson.acpArgs);
  const dshUsage = normalizeUsage(dshResult.payload.usage);
  check(
    dshUsage?.context === 34006 && dshUsage?.total === 120,
    'DSH keeps billed tokens and late context occupancy as separate usage fields',
    dshUsage,
  );

  const dshResume = await tool('resume_task', { task_id: dshTask.payload.task_id, prompt: 'revisit the changelog' });
  check(!dshResume.isError, 'DSH ACP resume is accepted', dshResume.payload);
  const dshFollowup = await tool('task_result', { task_id: dshResume.payload.task_id, wait_ms: 10000 });
  check(
    dshFollowup.payload.status === 'succeeded' && dshFollowup.payload.protocol === 'acp' &&
      dshFollowup.payload.session_id === dDone.session_id && /MOCK-DSH-ACP-FOLLOWUP/i.test(dshFollowup.payload.result),
    'DSH resumes the captured ACP session', dshFollowup.payload,
  );
  const execBridge = connectBridge({ AGENT_BRIDGE_PROTOCOL: 'exec' });
  try {
    const rejected = await execBridge.tool('resume_task', { task_id: dshTask.payload.task_id, prompt: 'revisit the changelog' });
    check(rejected.isError && /requires ACP to resume/.test(rejected.text), 'DSH rejects a resume forced onto exec', rejected.payload);
  } finally {
    execBridge.close();
  }

  console.log('\n[6b] concurrency cap and worktree isolation');
  const capBridge = connectBridge({ AGENT_BRIDGE_MAX_CONCURRENCY: '1' });
  try {
    await capBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
    const holding = await capBridge.tool('delegate_task', { agent: 'codex', prompt: 'hold __SLEEP__', cwd: PROJ });
    check(!holding.isError, 'first task under the cap accepted', holding.payload);
    const rejected = await capBridge.tool('delegate_task', { agent: 'codex', prompt: 'second task', cwd: PROJ });
    check(rejected.isError && /limit/.test(rejected.text), 'per-agent concurrency cap rejects the second task', rejected.text);
    const canceledHold = await capBridge.tool('cancel_task', { task_id: holding.payload.task_id });
    check(canceledHold.payload.signaled === true, 'holding task can still be canceled', canceledHold.payload);
    await waitDoneOn(capBridge, holding.payload.task_id);
  } finally {
    capBridge.close();
  }

  if (REAL_GIT) {
    const repo = path.join(ROOT, 'worktree-repo');
    fs.rmSync(repo, { recursive: true, force: true });
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync(REAL_GIT, ['-C', repo, ...args], { encoding: 'utf8' });
    execFileSync(REAL_GIT, ['init', '-q', repo]);
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
    git('add', 'seed.txt');
    git('commit', '-qm', 'seed');

    const wtBridge = connectBridge({ PATH: `${REAL_GIT_DIR}:${env.PATH}` });
    try {
      await wtBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
      const wt = await wtBridge.tool('delegate_task', {
        agent: 'codex', prompt: 'worktree task', cwd: repo, worktree: true,
      });
      check(!wt.isError, 'worktree delegation accepted', wt.payload);
      const wtDone = await waitDoneOn(wtBridge, wt.payload.task_id);
      check(wtDone.status === 'succeeded', 'worktree task succeeded', wtDone);
      const wtJson = readTaskJson(wt.payload.task_id);
      check(
        wtJson.worktreePath &&
          wtJson.cwd === wtJson.worktreePath &&
          wtJson.repo === repo &&
          fs.existsSync(wtJson.worktreePath),
        'task runs in a dedicated git worktree',
        { cwd: wtJson.cwd, repo: wtJson.repo, worktree: wtJson.worktreePath },
      );
      check(git('status', '--porcelain').trim() === '', 'the source repo is untouched by the delegation', git('status', '--porcelain'));
      execFileSync(REAL_GIT, ['-C', repo, 'worktree', 'remove', '--force', wtJson.worktreePath], { encoding: 'utf8' });
    } finally {
      wtBridge.close();
    }
  }

  console.log('\n[7] ACP handshake failure falls back to exec');
  fs.mkdirSync(ACP_FAIL, { recursive: true });
  const fbTask = await tool('delegate_task', { agent: 'kimi', prompt: 'analyse anyway', cwd: ACP_FAIL });
  check(!fbTask.isError, 'fallback delegation accepted', fbTask.payload);
  const fbDone = await waitDone(fbTask.payload.task_id);
  check(fbDone.status === 'succeeded', `fallback task succeeded (${fbDone.status})`, fbDone);
  const fbResult = await tool('task_result', { task_id: fbTask.payload.task_id });
  check(fbResult.payload.result.includes('MOCK-KIMI-FRESH'), 'exec fallback produced the answer', fbResult.payload.result);
  const fbLog = await tool('task_log', { task_id: fbTask.payload.task_id, stream: 'stdout', tail_lines: 50 });
  check(fbLog.payload.text.includes('falling back to exec'), 'fallback is logged', fbLog.payload.text);
  const fbJson = readTaskJson(fbTask.payload.task_id);
  check(
    fbJson.protocol === 'exec' && fbJson.fallbackFrom === 'acp' && fbJson.command.includes('analyse anyway'),
    'task.json records the fallback and the command that actually ran',
    { protocol: fbJson.protocol, fallbackFrom: fbJson.fallbackFrom, command: fbJson.command },
  );

  const agy = getAgent('antigravity');
  const agyError = agy.parse({ stdout: '{"type":"result","status":"ERROR","error_message":"quota exhausted"}' });
  check(agyError.isError === true && agyError.error.includes('quota exhausted'), 'Antigravity parser flags terminal errors', agyError);
  check(agyError.text === 'quota exhausted', 'Antigravity parser uses the error text when no answer was streamed', agyError.text);
  const agyStatusError = agy.parse({ stdout: '{"type":"result","status":"ERROR"}' });
  check(agyStatusError.isError === true && agyStatusError.text && agyStatusError.error, 'Antigravity handles ERROR without a message', agyStatusError);
  const agyNestedError = agy.parse({ stdout: '{"type":"result","error":{"message":"provider unavailable"}}' });
  check(agyNestedError.isError === true && agyNestedError.error === 'provider unavailable', 'Antigravity extracts nested terminal error messages', agyNestedError);
  const agyStream = agy.parse({ stdout: ['A', ' longer delta', 'A longer delta, then a snapshot', '.']
    .map((text) => JSON.stringify({ type: 'step_update', text })).join('\n') });
  check(agyStream.text === 'A longer delta, then a snapshot.', 'Antigravity combines deltas and cumulative step updates', agyStream.text);

  const agyFailure = await tool('delegate_task', { agent: 'antigravity', prompt: 'TRIGGER_AGY_ERROR', cwd: ACP_FAIL });
  check(!agyFailure.isError, 'Antigravity exec error scenario launched', agyFailure.payload);
  const agyFailed = await waitDone(agyFailure.payload.task_id);
  check(agyFailed.status === 'failed' && agyFailed.exit_code === 0 && agyFailed.protocol === 'exec',
    'Antigravity terminal error fails an exit-zero exec fallback', agyFailed);
  check(agyFailed.error?.includes('quota exhausted'), 'Antigravity failure explains the CLI error', agyFailed.error);
  const { payload: agyFailedResult } = await tool('task_result', { task_id: agyFailure.payload.task_id });
  check(agyFailedResult.result?.trim() === 'quota exhausted', 'Antigravity result contains the quota message only', agyFailedResult.result);

  console.log('\n[7b] MCP notifications/cancelled aborts a task_result wait');
  const waitTask = await tool('delegate_task', { agent: 'codex', prompt: 'long wait __SLEEP__', cwd: PROJ });
  await sleep(800);
  const waitRequestId = nextId++;
  const waitResponse = new Promise((resolve, reject) => {
    pending.set(waitRequestId, { resolve, reject });
    setTimeout(() => {
      if (pending.has(waitRequestId)) {
        pending.delete(waitRequestId);
        reject(new Error('task_result wait was not cancelled'));
      }
    }, 15000);
  });
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: waitRequestId, method: 'tools/call',
    params: { name: 'task_result', arguments: { task_id: waitTask.payload.task_id, wait_ms: 10000 } },
  }) + '\n');
  await sleep(300);
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: waitRequestId },
  }) + '\n');
  const waitMessage = await waitResponse;
  const waitPayload = JSON.parse(waitMessage.result?.content?.[0]?.text ?? '{}');
  check(
    waitPayload.canceled_by_client === true && waitPayload.still_running === true,
    'notifications/cancelled ends the wait without cancelling the task',
    waitPayload,
  );
  await tool('cancel_task', { task_id: waitTask.payload.task_id });
  await waitDone(waitTask.payload.task_id);

  console.log('\n[8] cancel running tasks (exec + ACP)');
  const slow = await tool('delegate_task', { agent: 'codex', prompt: 'long job __SLEEP__', cwd: PROJ });
  await sleep(1200);
  const cancel = await tool('cancel_task', { task_id: slow.payload.task_id });
  check(cancel.payload.signaled === true, 'SIGTERM signalled the runner group', cancel.payload);
  let slowDone = null;
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    const { payload } = await tool('task_status', { task_id: slow.payload.task_id });
    if (!['running', 'starting'].includes(payload.status)) { slowDone = payload; break; }
  }
  check(slowDone?.status === 'canceled', `cancel ended the exec task (${slowDone?.status})`, slowDone);
  check(slowDone?.error === 'canceled by user', 'exec cancel records a neutral error', slowDone?.error);

  const slowAcp = await tool('delegate_task', { agent: 'kimi', prompt: 'long job __SLEEP__', cwd: PROJ });
  await sleep(1200);
  const cancelAcp = await tool('cancel_task', { task_id: slowAcp.payload.task_id });
  check(cancelAcp.payload.signaled === true, 'SIGTERM signalled the ACP runner group', cancelAcp.payload);
  let slowAcpDone = null;
  for (let i = 0; i < 20; i++) {
    await sleep(300);
    const { payload } = await tool('task_status', { task_id: slowAcp.payload.task_id });
    if (!['running', 'starting'].includes(payload.status)) { slowAcpDone = payload; break; }
  }
  check(slowAcpDone?.status === 'canceled', `cancel ended the ACP task (${slowAcpDone?.status})`, slowAcpDone);
  check(
    slowAcpDone?.stop_reason === 'cancelled',
    'ACP cancel was delivered over the protocol before SIGTERM',
    slowAcpDone?.stop_reason,
  );
  check(slowAcpDone?.error === 'canceled by user', 'ACP cancel records a neutral error', slowAcpDone?.error);
  check(
    !/ACP server exited|signal SIGTERM/.test(slowAcpDone?.error ?? ''),
    'ACP cancel does not surface the runner kill as the cause',
    slowAcpDone?.error,
  );

  console.log('\n[9] error paths');
  const badAgent = await tool('delegate_task', { agent: 'nope', prompt: 'x' });
  check(badAgent.isError === true, 'unknown agent rejected', badAgent.text);
  const badCwd = await tool('delegate_task', { agent: 'codex', prompt: 'x', cwd: path.join(ROOT, 'definitely-missing-dir') });
  check(badCwd.isError === true && /cwd does not exist/.test(badCwd.text), 'missing cwd rejected', badCwd.text);
  const relativeCwd = await tool('delegate_task', { agent: 'codex', prompt: 'x', cwd: 'relative/path' });
  check(relativeCwd.isError === true && /cwd must be an absolute path/.test(relativeCwd.text), 'relative cwd rejected', relativeCwd.text);
  const noPrompt = await tool('delegate_task', { agent: 'codex', prompt: '' });
  check(noPrompt.isError === true, 'empty prompt rejected', noPrompt.text);
  const missingTask = await tool('task_status', { task_id: 't_nope' });
  check(missingTask.isError === true, 'unknown task rejected', missingTask.text);
  const missingLog = await tool('task_log', { task_id: 't_nope' });
  check(missingLog.isError === true && /no such task: t_nope/.test(missingLog.text), 'task_log reports a missing task', missingLog.text);
  const unknownMethod = await rpc('resources/list', {});
  check(unknownMethod.error?.code === -32601, 'unknown method -> -32601', unknownMethod.error);
  for (const name of ['nope', 'toString']) {
    const unknownTool = await rpc('tools/call', { name });
    check(unknownTool.error?.code === -32602 && unknownTool.error.message === `unknown tool: ${name}`,
      `unknown tool ${name} -> -32602`, unknownTool.error);
  }

  console.log('\n[10] listing and logs');
  const statuses = await tool('task_status', {});
  const listedIds = new Set(statuses.payload.tasks.map((task) => task.task_id));
  check(
    statuses.payload.count === Math.min(createdTaskIds.size, 20) &&
      listedIds.size === statuses.payload.count && [...listedIds].every((id) => createdTaskIds.has(id)),
    'task list contains the delegated and resumed tasks up to its limit', statuses.payload,
  );
  const page = await tool('task_status', { limit: 5, offset: 2 });
  check(
    page.payload.count <= 5 && page.payload.limit === 5 && page.payload.offset === 2 &&
      JSON.stringify(page.payload.tasks.map((t) => t.task_id)) ===
        JSON.stringify(statuses.payload.tasks.slice(2, 7).map((t) => t.task_id)),
    'task_status supports pagination without changing the default listing',
    page.payload,
  );
  const log = await tool('task_log', { task_id: codexId, stream: 'stderr', tail_lines: 10 });
  check(log.payload.text.includes('codex progress noise'), 'stderr log readable', log.payload.text);
  const artifacts = fs.readdirSync(path.join(ROOT, 'state/tasks', codexId));
  check(artifacts.includes('result.md') && artifacts.includes('stdout.log'), 'task dir has result and stdout artifacts', artifacts);

  console.log('\n[11] usage_report aggregation over seeded history');
  // Seed deterministic history straight into the task store: one 3-day-old
  // codex task (OpenAI prompt/completion usage shape), one 10-day-old kimi
  // task (total-only shape, outside the default 7-day window) and one running
  // codex task, plus one antigravity context-window sample. The mock runs
  // supply the remaining Codex, Claude and ACP usage, with no usage for the
  // canceled tasks.
  const dayKey = (offsetDays) => {
    const d = new Date(Date.now() - offsetDays * 86400000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const seedTask = (id, patch) => {
    const dir = path.join(ROOT, 'state/tasks', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ id, createdAt: new Date().toISOString(), status: 'succeeded', ...patch }, null, 2));
  };
  seedTask('t_usagefix_mid', {
    agent: 'codex', createdAt: new Date(Date.now() - 3 * 86400000).toISOString(),
    durationMs: 45000, usage: { prompt_tokens: 1000, completion_tokens: 500 },
  });
  seedTask('t_usagefix_old', {
    agent: 'kimi', createdAt: new Date(Date.now() - 10 * 86400000).toISOString(),
    durationMs: 60000, usage: { totalTokens: 700 },
  });
  seedTask('t_usagefix_run', {
    agent: 'codex', status: 'running', usage: { input_tokens: 400, output_tokens: 100 },
  });
  // ACP context-window shape (kimi sends only this): used/size, no billing fields.
  seedTask('t_usagefix_ctx', {
    agent: 'antigravity', usage: { sessionUpdate: 'usage_update', used: 34006, size: 1048576 },
  });

  const mockTasks = [...createdTaskIds].map(readTaskJson);
  const tasksFor = (agent) => mockTasks.filter((task) => task.agent === agent);
  const usageFor = (agent) => tasksFor(agent).map((task) => normalizeUsage(task.usage)).filter(Boolean);
  const tokensFor = (agent, key) => usageFor(agent).reduce((sum, usage) => sum + (usage[key] ?? 0), 0);

  const rep = await tool('usage_report', {});
  check(!rep.isError, 'usage_report responds', rep.text);
  check(rep.payload.window?.days === 7 && rep.payload.window?.granularity === 'day', 'default window is 7 days / day buckets', rep.payload.window);
  check(rep.payload.totals?.tasks === mockTasks.length + 3, 'totals cover mock and in-window seeded tasks', rep.payload.totals);
  const codexRep = rep.payload.agents.find((a) => a.agent === 'codex');
  check(codexRep?.tasks === tasksFor('codex').length + 2, 'codex aggregates its in-window tasks', codexRep);
  check(
    codexRep?.usage?.input === tokensFor('codex', 'input') + 1400 &&
      codexRep.usage.total === tokensFor('codex', 'total') + 2000,
    'codex usage totals include both seeded token shapes', codexRep?.usage,
  );
  const midBucket = codexRep?.buckets?.find((b) => b.bucket === dayKey(3));
  check(midBucket?.usage?.input === 1000, '3-day-old task lands in its own day bucket', codexRep?.buckets);
  const kimiRep = rep.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiRep?.tasks === tasksFor('kimi').length, 'kimi counts only its in-window tasks', kimiRep);
  check(kimiRep?.usage?.input === tokensFor('kimi', 'input') && kimiRep?.usage?.total === tokensFor('kimi', 'total'),
    'kimi usage sums the camelCase ACP usage_update', kimiRep?.usage);
  check(kimiRep?.tasks_missing_usage === tasksFor('kimi').length - usageFor('kimi').length,
    'kimi counts tasks without usage separately', kimiRep);
  const agyRep = rep.payload.agents.find((a) => a.agent === 'antigravity');
  check(
    agyRep?.usage?.total === tokensFor('antigravity', 'total') &&
      agyRep?.context_usage?.context === 34006,
    'context-window usage (used/size) is reported separately, not as billing tokens',
    { usage: agyRep?.usage, context: agyRep?.context_usage },
  );
  const claudeRep = rep.payload.agents.find((a) => a.agent === 'claude');
  const claudeRuns = tasksFor('claude');
  check(
    claudeRep?.tasks === claudeRuns.length &&
      claudeRep.succeeded === claudeRuns.filter((task) => task.status === 'succeeded').length &&
      claudeRep.failed === claudeRuns.filter((task) => ['failed', 'timeout', 'interrupted'].includes(task.status)).length,
    'usage_report counts successes and failures for claude', claudeRep,
  );
  check(
    claudeRep?.usage?.input === tokensFor('claude', 'input') && claudeRep.usage.output === tokensFor('claude', 'output') &&
      claudeRep.usage.total === tokensFor('claude', 'total'),
    'claude usage sums the successful turns', claudeRep?.usage,
  );
  check(
    normalizeUsage(claudeFailedResult.usage)?.total === 0 &&
      claudeRep?.usage_tasks === usageFor('claude').length && claudeRep.tasks_missing_usage === claudeRuns.length - usageFor('claude').length,
    'zero token usage counts as reported usage', claudeRep,
  );
  check(
    (claudeRep?.failure_kinds?.auth ?? 0) >= 1 && claudeRep?.top_failure_kind === 'auth',
    'usage_report groups failures by kind and names the top one',
    { kinds: claudeRep?.failure_kinds, top: claudeRep?.top_failure_kind },
  );
  check(rep.payload.notes?.some((n) => n.includes('no usage data')), 'missing-usage note present', rep.payload.notes);

  const rep2 = await tool('usage_report', { days: 2 });
  check(!rep2.payload.agents.find((a) => a.agent === 'codex')?.buckets?.some((b) => b.bucket === dayKey(3)), 'days:2 excludes the 3-day-old task');

  const rep3 = await tool('usage_report', { days: 30, granularity: 'week' });
  const kimiWide = rep3.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiWide?.tasks === kimiRep?.tasks + 1, 'days:30 brings the old task back', kimiWide);
  check(kimiWide?.usage?.total === kimiRep?.usage?.total + 700, 'total-only usage shape (totalTokens) normalized and summed', kimiWide?.usage);
  check(
    (rep3.payload.agents ?? []).every((a) => a.buckets.every((b) => /^\d{4}-W\d{2}$/.test(b.bucket))),
    'week granularity buckets use ISO week labels',
    rep3.payload.agents.map((a) => a.buckets.map((b) => b.bucket)),
  );

  const repDsh = await tool('usage_report', { agent: 'dsh' });
  check(repDsh.payload.agents?.length === 1, 'agent filter narrows the report', repDsh.payload.agents);
  check(
    repDsh.payload.agents[0]?.usage?.total === tokensFor('dsh', 'total') &&
      repDsh.payload.agents[0]?.context_usage?.context === tokensFor('dsh', 'context'),
    'late usage_update is merged, keeping billing and context separately',
    { usage: repDsh.payload.agents[0]?.usage, context: repDsh.payload.agents[0]?.context_usage },
  );
  const repBad = await tool('usage_report', { agent: 'nope' });
  check(repBad.isError === true, 'unknown agent rejected', repBad.text);

  const agentsQuota = await tool('list_agents', {});
  const codexQuota = agentsQuota.payload.agents.find((a) => a.agent === 'codex');
  check(codexQuota?.quota_hint?.tasks === codexRep?.tasks && codexQuota?.quota_hint?.usage?.total === codexRep?.usage?.total,
    'list_agents carries the 7-day quota hint', codexQuota?.quota_hint);
  check(typeof codexQuota?.quota_hint?.failure_rate === 'number', 'quota hint exposes failure rate', codexQuota?.quota_hint);
  check(
    codexQuota?.recent_usage?.kind === 'task-history' &&
      codexQuota?.quota_hint?.deprecated_alias_of === 'recent_usage',
    'recent_usage is the honest name; quota_hint remains a documented alias',
    { recent: codexQuota?.recent_usage, quota: codexQuota?.quota_hint },
  );
  const claudeQuota = agentsQuota.payload.agents.find((a) => a.agent === 'claude');
  check(
    claudeQuota?.recent_usage?.top_failure_kind === 'auth',
    'recent_usage surfaces the top failure kind for routing',
    claudeQuota?.recent_usage,
  );
  const shortQuota = quotaHints({ days: 2 }).codex;
  check(shortQuota?.tasks === codexRep?.tasks - 1 && / in 2d\b/.test(shortQuota?.hint ?? ''),
    'quota hint displays the requested window', shortQuota);

  console.log('\n[12] task-store window filtering (timestamped ids) and result preview tail');
  const stampFor = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const oldCreated = Date.now() - 30 * 86400000;
  const oldStampId = `t_${stampFor(oldCreated)}_a1b2c3`;
  seedTask(oldStampId, {
    agent: 'dsh', createdAt: new Date(oldCreated).toISOString(), usage: { totalTokens: 999999 },
  });
  // Seeded/legacy ids have no timestamp: they must never be skipped by the
  // fast path even though their id does not match t_YYYYMMDDHHMMSS_hex.
  seedTask('t_legacy_no_ts', { agent: 'kimi', usage: { totalTokens: 11 } });
  check(taskIdTooOld(oldStampId, Date.now() - 86400000) === true, 'old timestamped id is outside the window');
  check(taskIdTooOld('t_legacy_no_ts', Date.now() - 86400000) === false, 'unparseable ids are never filtered');

  const repWindow = await tool('usage_report', {});
  const dshWindow = repWindow.payload.agents.find((a) => a.agent === 'dsh');
  check(dshWindow?.usage?.total === tokensFor('dsh', 'total'), '30-day-old stamped task is not read for the 7-day report', dshWindow?.usage);
  const kimiWindow = repWindow.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiWindow?.tasks === kimiRep?.tasks + 1 && kimiWindow?.usage?.total === kimiRep?.usage?.total + 11,
    'legacy id without a timestamp is still aggregated', kimiWindow);

  const repWide = await tool('usage_report', { days: 60 });
  const dshWide = repWide.payload.agents.find((a) => a.agent === 'dsh');
  check(dshWide?.usage?.total === dshWindow?.usage?.total + 999999, 'a 60-day window reads the old stamped task again', dshWide?.usage);

  const previewHead = 'HEAD-OF-ANSWER-MARKER';
  const previewTail = 'TAIL-OF-ANSWER-MARKER';
  const previewLines = [`${previewHead}-start`];
  for (let i = 0; i < 200; i++) previewLines.push(`answer line ${i} ${'x'.repeat(20)}`);
  previewLines.push(previewTail);
  seedTask('t_preview_tail', { agent: 'codex' });
  fs.writeFileSync(
    path.join(ROOT, 'state/tasks', 't_preview_tail', 'result.md'),
    `${previewLines.join('\n')}\n`,
  );
  const preview = await tool('task_status', { task_id: 't_preview_tail' });
  check(preview.payload.result_preview?.trimEnd().endsWith(previewTail), 'task_status preview shows the tail of the answer', preview.payload.result_preview);
  check(!preview.payload.result_preview?.includes(previewHead), 'task_status preview does not show the head', preview.payload.result_preview);
  check((preview.payload.result_preview?.length ?? 0) <= 800, 'task_status preview stays within 800 chars', preview.payload.result_preview?.length);

  seedTask('t_large_result', { agent: 'codex' });
  fs.writeFileSync(
    path.join(ROOT, 'state/tasks', 't_large_result', 'result.md'),
    `${'y'.repeat(4_500_000)}\n`,
  );
  const large = await tool('task_result', { task_id: 't_large_result', full: true });
  check(
    large.payload.truncated === true &&
      large.payload.result_bytes_on_disk > 4_000_000 &&
      large.payload.result.length <= 4_000_000,
    'a result over 4 MB reports truncation instead of silently tailing',
    { truncated: large.payload.truncated, bytes: large.payload.result_bytes_on_disk, chars: large.payload.result.length },
  );

  console.log('\n[12b] cleanup_tasks retention');
  const cleanHome = path.join(ROOT, 'cleanstate');
  const cleanWork = path.join(ROOT, 'cleanwork');
  const seedClean = (id, patch) => {
    const dir = path.join(cleanHome, 'tasks', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ id, agent: 'codex', ...patch }, null, 2));
  };
  const oldAt = new Date(Date.now() - 40 * 86400000).toISOString();
  const runningHolder = spawn('sleep', ['30'], { stdio: 'ignore' });
  seedClean('t_clean_old', { status: 'succeeded', createdAt: oldAt, updatedAt: oldAt });
  seedClean('t_clean_recent', { status: 'succeeded', createdAt: new Date().toISOString() });
  seedClean('t_clean_running', {
    status: 'running',
    createdAt: oldAt,
    runnerPid: runningHolder.pid,
    runnerStartedAt: new Date().toISOString(),
  });
  const cleanBridge = connectBridge({ AGENT_BRIDGE_HOME: cleanHome, AGENT_BRIDGE_WORK: cleanWork });
  try {
    await cleanBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
    const dry = await cleanBridge.tool('cleanup_tasks', { older_than_days: 30 });
    check(
      dry.payload.dry_run === true && dry.payload.matched === 1 &&
        dry.payload.skipped_running.includes('t_clean_running') &&
        fs.existsSync(path.join(cleanHome, 'tasks', 't_clean_old')),
      'cleanup defaults to a dry run and never touches running tasks',
      dry.payload,
    );
    const removed = await cleanBridge.tool('cleanup_tasks', { older_than_days: 30, dry_run: false });
    check(
      removed.payload.removed === 1 &&
        !fs.existsSync(path.join(cleanHome, 'tasks', 't_clean_old')) &&
        fs.existsSync(path.join(cleanHome, 'tasks', 't_clean_recent')) &&
        fs.existsSync(path.join(cleanHome, 'tasks', 't_clean_running')),
      'cleanup removes only old terminal tasks',
      removed.payload,
    );
  } finally {
    cleanBridge.close();
    try { runningHolder.kill('SIGKILL'); } catch { /* gone */ }
  }

  const retentionHome = path.join(ROOT, 'retentionstate');
  const seedRetention = (id, createdAt) => {
    const dir = path.join(retentionHome, 'tasks', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({
      id, agent: 'codex', status: 'succeeded', createdAt, updatedAt: createdAt,
    }, null, 2));
  };
  seedRetention('t_retention_old', oldAt);
  seedRetention('t_retention_new', new Date().toISOString());
  const retentionBridge = connectBridge({
    AGENT_BRIDGE_HOME: retentionHome,
    AGENT_BRIDGE_WORK: path.join(ROOT, 'retentionwork'),
    AGENT_BRIDGE_RETENTION_DAYS: '30',
  });
  try {
    await retentionBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
    await sleep(2200);
    check(
      !fs.existsSync(path.join(retentionHome, 'tasks', 't_retention_old')) &&
        fs.existsSync(path.join(retentionHome, 'tasks', 't_retention_new')),
      'AGENT_BRIDGE_RETENTION_DAYS applies cleanup at startup',
      fs.readdirSync(path.join(retentionHome, 'tasks')),
    );
  } finally {
    retentionBridge.close();
  }

  if (REAL_GIT) {
    const wtCleanRepo = path.join(ROOT, 'wt-clean-repo');
    const wtCleanTree = path.join(ROOT, 'wt-clean-tree');
    fs.rmSync(wtCleanRepo, { recursive: true, force: true });
    fs.rmSync(wtCleanTree, { recursive: true, force: true });
    fs.mkdirSync(wtCleanRepo, { recursive: true });
    const gitRepo = (...args) => execFileSync(REAL_GIT, ['-C', wtCleanRepo, ...args], { encoding: 'utf8' });
    execFileSync(REAL_GIT, ['init', '-q', wtCleanRepo]);
    gitRepo('config', 'user.email', 'test@example.com');
    gitRepo('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(wtCleanRepo, 'seed.txt'), 'seed\n');
    gitRepo('add', 'seed.txt');
    gitRepo('commit', '-qm', 'seed');
    execFileSync(REAL_GIT, ['-C', wtCleanRepo, 'worktree', 'add', '--detach', wtCleanTree, 'HEAD'], { encoding: 'utf8' });
    fs.writeFileSync(path.join(wtCleanTree, 'dirty.txt'), 'uncommitted work\n');

    const wtCleanState = path.join(ROOT, 'wt-clean-state');
    const wtTaskId = 't_wt_clean';
    const wtTaskDir = path.join(wtCleanState, 'tasks', wtTaskId);
    fs.mkdirSync(wtTaskDir, { recursive: true });
    fs.writeFileSync(path.join(wtTaskDir, 'task.json'), JSON.stringify({
      id: wtTaskId, agent: 'codex', status: 'succeeded', createdAt: oldAt,
      cwd: wtCleanTree, repo: wtCleanRepo, worktreePath: wtCleanTree,
    }, null, 2));

    const wtCleanBridge = connectBridge({ AGENT_BRIDGE_HOME: wtCleanState, AGENT_BRIDGE_WORK: path.join(ROOT, 'wt-clean-work') });
    try {
      await wtCleanBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
      const kept = await wtCleanBridge.tool('cleanup_tasks', { older_than_days: 1, dry_run: false });
      check(
        kept.payload.removed === 0 &&
          kept.payload.skipped_worktrees.some((entry) => entry.task_id === wtTaskId) &&
          fs.existsSync(path.join(wtTaskDir, 'task.json')) &&
          fs.existsSync(path.join(wtCleanTree, 'dirty.txt')),
        'cleanup keeps a dirty worktree and its task directory by default',
        kept.payload,
      );
      const forced = await wtCleanBridge.tool('cleanup_tasks', {
        older_than_days: 1, dry_run: false, force_worktrees: true,
      });
      check(
        forced.payload.removed === 1 &&
          !fs.existsSync(wtTaskDir) &&
          !fs.existsSync(wtCleanTree),
        'force_worktrees deletes the dirty worktree and task directory',
        forced.payload,
      );
    } finally {
      wtCleanBridge.close();
    }
  }

  console.log('\n[13] runner reuses the bridge-resolved PATH (one login shell per bridge)');
  const shellLog = path.join(ROOT, 'shell-called.log');
  const fakeShell = path.join(ROOT, 'fake-shell.sh');
  fs.writeFileSync(
    fakeShell,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(shellLog)}`,
      `printf '%s' ${JSON.stringify(`${MOCK_BIN}:${process.env.PATH}`)}`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  fs.rmSync(shellLog, { force: true });
  const pathBridge = connectBridge({ SHELL: fakeShell });
  try {
    await pathBridge.rpc('initialize', { protocolVersion: '2024-11-05' });
    const pathTask = await pathBridge.tool('delegate_task', { agent: 'codex', prompt: 'path probe', cwd: PROJ });
    check(!pathTask.isError, 'delegation works with a custom login shell', pathTask.payload);
    const pathDone = await waitDoneOn(pathBridge, pathTask.payload.task_id);
    check(pathDone.status === 'succeeded', `task succeeded with the inherited PATH (${pathDone.status})`, pathDone);
    const shellCalls = fs.readFileSync(shellLog, 'utf8').trim().split('\n').filter(Boolean);
    check(shellCalls.length === 1, `runner does not spawn its own login shell (${shellCalls.length} call(s))`, shellCalls);
    check(shellCalls[0]?.startsWith('-ilc '), 'PATH resolver reads interactive login-shell settings such as .zshrc', shellCalls[0]);
  } finally {
    pathBridge.close();
  }

  console.log('\n[14] doctor runs probes concurrently and reports deterministically');
  const doctorEnv = {
    ...env,
    AGENT_BRIDGE_PROXY: 'off',
    AGENT_BRIDGE_LAUNCHD: '0',
  };
  const runDoctor = () =>
    spawnSync(process.execPath, [path.join(PLUGIN, 'server', 'doctor.mjs'), '--offline', '--json'], {
      env: doctorEnv,
      encoding: 'utf8',
      timeout: 60000,
    });
  const docA = runDoctor();
  const docB = runDoctor();
  check(docA.status === 0, 'doctor exits 0 with the mock agents', { status: docA.status, stderr: docA.stderr?.slice(0, 400) });
  let parsedA = null;
  let parsedB = null;
  try { parsedA = JSON.parse(docA.stdout); } catch {}
  try { parsedB = JSON.parse(docB.stdout); } catch {}
  check(
    parsedA?.ok === true && Array.isArray(parsedA.results) && !Object.hasOwn(parsedA, 'notes'),
    'doctor --json returns its verdict and probe results without an empty notes field',
    docA.stdout?.slice(0, 400),
  );
  check(
    Boolean(parsedA) && JSON.stringify(parsedA.results) === JSON.stringify(parsedB?.results),
    'doctor output is deterministic across runs',
    { a: parsedA?.results?.length, b: parsedB?.results?.length },
  );
  check(
    parsedA?.results?.some((r) => r.area === 'agents' && r.status === 'ok'),
    'doctor reports the agent probe aggregate',
    parsedA?.results?.filter((r) => r.area === 'agents'),
  );

  const runSmokeDoctor = (agent) =>
    spawnSync(process.execPath, [path.join(PLUGIN, 'server', 'doctor.mjs'), '--offline', '--json', '--smoke', agent], {
      env: doctorEnv,
      encoding: 'utf8',
      timeout: 60000,
    });
  for (const agent of ['codex', 'kimi']) {
    const smoke = runSmokeDoctor(agent);
    let parsed = null;
    try { parsed = JSON.parse(smoke.stdout); } catch { /* below */ }
    check(
      smoke.status === 0 && parsed?.ok === true &&
        parsed.results.some((r) => r.area === 'smoke' && r.status === 'ok'),
      `doctor --smoke ${agent} exercises the primary ${agent === 'kimi' ? 'ACP' : 'exec'} path`,
      { status: smoke.status, stderr: smoke.stderr?.slice(0, 300), results: parsed?.results?.filter((r) => r.area === 'smoke') },
    );
  }

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
} catch (error) {
  fail++;
  console.log('HARNESS ERROR:', error.stack);
} finally {
  child.stdin.end();
  child.kill('SIGTERM');
  const noise = stderrChunks.join('');
  if (process.env.SHOW_LOG) console.log('\n--- bridge stderr ---\n' + noise);
  setTimeout(() => process.exit(fail === 0 ? 0 : 1), 300);
}
