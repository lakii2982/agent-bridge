import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = process.env.AB_TEST_ROOT || '/tmp/agent-bridge-test';
const MOCK_BIN = path.join(ROOT, 'bin');
const PROJ = path.join(ROOT, 'proj');
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const BRIDGE = path.join(PLUGIN, 'server', 'bridge.mjs');

const env = {
  ...process.env,
  PATH: `${MOCK_BIN}:${process.env.PATH}`,
  AGENT_BRIDGE_HOME: path.join(ROOT, 'state'),
  AGENT_BRIDGE_WORK: path.join(ROOT, 'work'),
};

const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let nextId = 1;
const stderrChunks = [];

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

async function tool(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args });
  if (res.error) throw new Error(`rpc error: ${JSON.stringify(res.error)}`);
  const text = res.result.content?.[0]?.text ?? '';
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
  return { isError: Boolean(res.result.isError), payload, text };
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

try {
  console.log('\n[1] MCP handshake');
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  check(init.result?.serverInfo?.name === 'agent-bridge', 'initialize returns serverInfo', init.result);
  check(init.result?.protocolVersion === '2024-11-05', 'protocolVersion echoed');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((t) => t.name).sort();
  check(names.length === 7, `tools/list exposes 7 tools (got ${names.length})`, names);
  check(names.includes('delegate_task') && names.includes('resume_task'), 'expected tool names present');

  const ping = await rpc('ping', {});
  check(Boolean(ping.result), 'ping responds');

  console.log('\n[2] list_agents (probe)');
  const agents = await tool('list_agents', { probe: true });
  check(agents.payload.availability.ready.length === 4, 'all four agents discovered', agents.payload.availability);
  const codexEntry = agents.payload.agents.find((a) => a.agent === 'codex');
  check(codexEntry.version === 'codex 9.9.9-mock', 'version probe works', codexEntry);
  check(codexEntry.binary === path.join(MOCK_BIN, 'codex'), 'binary resolved via PATH', codexEntry.binary);

  console.log('\n[3] codex: delegate -> result -> resume');
  const codexTask = await tool('delegate_task', { agent: 'codex', prompt: 'refactor the parser', cwd: PROJ, title: 'codex job' });
  check(!codexTask.isError, 'delegate_task succeeds', codexTask.payload);
  const codexId = codexTask.payload.task_id;
  check(Boolean(codexId), 'returns a task id');
  const codexDone = await waitDone(codexId);
  check(codexDone.status === 'succeeded', `codex task succeeded (${codexDone.status})`, codexDone);
  check(codexDone.session_id === 'th_mock_abc', 'codex thread id captured', codexDone.session_id);

  const codexResult = await tool('task_result', { task_id: codexId });
  check(codexResult.payload.result.includes('MOCK-CODEX-FRESH'), 'codex answer parsed', codexResult.payload.result);
  check(codexResult.payload.result.includes('refactor the parser'), 'prompt reached the CLI');
  check(!codexResult.payload.result.includes('turn.completed'), 'only agent message kept, not raw JSON');

  const codexResume = await tool('resume_task', { task_id: codexId, prompt: 'now add tests' });
  check(!codexResume.isError, 'resume_task accepted', codexResume.payload);
  const resumed = await waitDone(codexResume.payload.task_id);
  const resumedResult = await tool('task_result', { task_id: codexResume.payload.task_id });
  check(resumed.status === 'succeeded', 'resumed task succeeded', resumed);
  check(resumedResult.payload.result.includes('MOCK-CODEX-FOLLOWUP'), 'follow-up used resume path', resumedResult.payload.result);
  check(resumedResult.payload.session_id === 'th_mock_abc', 'session id carried across resume');

  console.log('\n[4] kimi + opencode in parallel');
  const [kimiTask, openTask] = await Promise.all([
    tool('delegate_task', { agent: 'kimi', prompt: 'analyse the repo', cwd: PROJ }),
    tool('delegate_task', { agent: 'opencode', prompt: 'fix the failing test', cwd: PROJ }),
  ]);
  const [kDone, oDone] = await Promise.all([
    waitDone(kimiTask.payload.task_id),
    waitDone(openTask.payload.task_id),
  ]);
  check(kDone.status === 'succeeded', 'kimi succeeded', kDone);
  check(oDone.status === 'succeeded', 'opencode succeeded', oDone);

  const kimiResult = await tool('task_result', { task_id: kimiTask.payload.task_id });
  check(kimiResult.payload.result.includes('MOCK-KIMI-FRESH'), 'kimi stream-json parsed', kimiResult.payload.result);
  check(kimiResult.payload.session_id === 'sess_kimi_xyz', 'kimi session id captured', kimiResult.payload.session_id);

  const openResult = await tool('task_result', { task_id: openTask.payload.task_id });
  check(openResult.payload.result.includes('MOCK-OPENCODE-FRESH'), 'opencode parts parsed', openResult.payload.result);
  check(openResult.payload.session_id === 'ses_mock_123', 'opencode session id captured', openResult.payload.session_id);

  console.log('\n[5] antigravity (agy): result object -> conversation -> resume');
  const agyTask = await tool('delegate_task', {
    agent: 'antigravity',
    prompt: 'summarise the repo',
    cwd: PROJ,
    model: 'mock-large',
    extra_args: ['--effort', 'high'],
  });
  check(!agyTask.isError, 'antigravity delegation accepted', agyTask.payload);
  const agyDone = await waitDone(agyTask.payload.task_id);
  check(agyDone.status === 'succeeded', `agy task succeeded (${agyDone.status})`, agyDone);
  check(agyDone.session_id === 'conv_mock_agy', 'agy conversation id captured', agyDone.session_id);

  const agyResult = await tool('task_result', { task_id: agyTask.payload.task_id });
  check(agyResult.payload.result.includes('MOCK-AGY-FRESH'), 'agy result.response parsed', agyResult.payload.result);
  check(!agyResult.payload.result.includes('"usage"'), 'agy raw JSON envelope not returned as the answer', agyResult.payload.result);

  const agyArgs = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/tasks', agyTask.payload.task_id, 'task.json'), 'utf8')).args;
  check(agyArgs.includes('--dangerously-skip-permissions'), 'agy runs pre-approved', agyArgs);
  check(agyArgs.includes('--output-format') && agyArgs[agyArgs.indexOf('--output-format') + 1] === 'json', 'agy asks for json output', agyArgs);
  check(agyArgs.includes('--model') && agyArgs.includes('mock-large'), 'agy model override forwarded', agyArgs);
  check(agyArgs.includes('--effort') && agyArgs.includes('high'), 'agy extra_args forwarded verbatim', agyArgs);

  const agyResume = await tool('resume_task', { task_id: agyTask.payload.task_id, prompt: 'now add tests' });
  check(!agyResume.isError, 'agy resume_task accepted', agyResume.payload);
  const agyResumed = await waitDone(agyResume.payload.task_id);
  const agyResumedResult = await tool('task_result', { task_id: agyResume.payload.task_id });
  check(agyResumed.status === 'succeeded', 'agy resumed task succeeded', agyResumed);
  check(agyResumedResult.payload.result.includes('MOCK-AGY-FOLLOWUP'), 'agy resume reached the CLI as a follow-up', agyResumedResult.payload.result);
  const agyResumeArgs = JSON.parse(fs.readFileSync(path.join(ROOT, 'state/tasks', agyResume.payload.task_id, 'task.json'), 'utf8')).args;
  check(
    agyResumeArgs.includes('--conversation') && agyResumeArgs[agyResumeArgs.indexOf('--conversation') + 1] === 'conv_mock_agy',
    'agy resume continues the recorded conversation',
    agyResumeArgs,
  );

  console.log('\n[6] cancel a running task');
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
  check(slowDone?.status === 'canceled', `cancel ended the task (${slowDone?.status})`, slowDone);

  console.log('\n[7] error paths');
  const badAgent = await tool('delegate_task', { agent: 'nope', prompt: 'x' });
  check(badAgent.isError === true, 'unknown agent rejected', badAgent.text);
  const badCwd = await tool('delegate_task', { agent: 'codex', prompt: 'x', cwd: path.join(ROOT, 'definitely-missing-dir') });
  check(badCwd.isError === true && /cwd does not exist/.test(badCwd.text), 'missing cwd rejected', badCwd.text);
  const noPrompt = await tool('delegate_task', { agent: 'codex', prompt: '' });
  check(noPrompt.isError === true, 'empty prompt rejected', noPrompt.text);
  const missingTask = await tool('task_status', { task_id: 't_nope' });
  check(missingTask.isError === true, 'unknown task rejected', missingTask.text);
  const unknownMethod = await rpc('resources/list', {});
  check(unknownMethod.error?.code === -32601, 'unknown method -> -32601', unknownMethod.error);

  console.log('\n[8] listing and logs');
  const statuses = await tool('task_status', {});
  check(statuses.payload.count >= 5, `task list populated (${statuses.payload.count})`);
  const log = await tool('task_log', { task_id: codexId, stream: 'stderr', tail_lines: 10 });
  check(log.payload.text.includes('codex progress noise'), 'stderr log readable', log.payload.text);
  const artifacts = fs.readdirSync(path.join(ROOT, 'state/tasks', codexId));
  check(artifacts.includes('result.md') && artifacts.includes('stdout.log') && artifacts.includes('done'), 'task dir has artifacts', artifacts);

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
