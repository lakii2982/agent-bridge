import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = process.env.AB_TEST_ROOT || '/tmp/agent-bridge-test';
const MOCK_BIN = path.join(ROOT, 'bin');
const PROJ = path.join(ROOT, 'proj');
const ACP_FAIL = path.join(ROOT, 'acp-fail');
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

function readTaskJson(id) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'state/tasks', id, 'task.json'), 'utf8'));
}

try {
  console.log('\n[1] MCP handshake');
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  check(init.result?.serverInfo?.name === 'agent-bridge', 'initialize returns serverInfo', init.result);
  check(init.result?.protocolVersion === '2024-11-05', 'protocolVersion echoed');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((t) => t.name).sort();
  check(names.length === 8, `tools/list exposes 8 tools (got ${names.length})`, names);
  check(
    names.includes('delegate_task') && names.includes('resume_task') && names.includes('usage_report'),
    'expected tool names present',
  );

  const ping = await rpc('ping', {});
  check(Boolean(ping.result), 'ping responds');

  console.log('\n[2] list_agents (probe)');
  const agents = await tool('list_agents', { probe: true });
  check(agents.payload.availability.ready.length === 5, 'all five agents discovered', agents.payload.availability);
  const codexEntry = agents.payload.agents.find((a) => a.agent === 'codex');
  check(codexEntry.version === 'codex 9.9.9-mock', 'version probe works', codexEntry);
  check(codexEntry.binary === path.join(MOCK_BIN, 'codex'), 'binary resolved via PATH', codexEntry.binary);
  check(codexEntry.protocol === 'exec', 'codex stays on exec', codexEntry.protocol);
  const kimiEntry = agents.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiEntry.protocol === 'acp', 'kimi reports the ACP wire', kimiEntry.protocol);
  check(agents.payload.agents.some((a) => a.agent === 'dsh'), 'dsh is listed', agents.payload.agents.map((a) => a.agent));

  console.log('\n[3] codex (exec): delegate -> result -> resume');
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

  console.log('\n[4] kimi over ACP: prompt -> permission auto-approve -> resume via session/load');
  const kimiTask = await tool('delegate_task', { agent: 'kimi', prompt: 'analyse the repo', cwd: PROJ, model: 'mock-large' });
  check(!kimiTask.isError, 'kimi ACP delegation accepted', kimiTask.payload);
  const kimiId = kimiTask.payload.task_id;
  const kDone = await waitDone(kimiId);
  check(kDone.status === 'succeeded', `kimi ACP task succeeded (${kDone.status})`, kDone);
  check(kDone.protocol === 'acp', 'task reports the ACP protocol', kDone.protocol);
  check(kDone.session_id === 'acp_kimi_mock_1', 'ACP session id captured from session/new', kDone.session_id);
  check(kDone.stop_reason === 'end_turn', 'stop reason recorded', kDone.stop_reason);

  const kimiResult = await tool('task_result', { task_id: kimiId });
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

  console.log('\n[5] opencode + antigravity + dsh over ACP, in parallel');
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

  console.log('\n[6] ACP handshake failure falls back to exec');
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
  check(fbJson.protocol === 'exec' && fbJson.fallbackFrom === 'acp', 'task.json records the fallback', { protocol: fbJson.protocol, fallbackFrom: fbJson.fallbackFrom });

  console.log('\n[7] cancel running tasks (exec + ACP)');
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

  console.log('\n[8] error paths');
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

  console.log('\n[9] listing and logs');
  const statuses = await tool('task_status', {});
  check(statuses.payload.count >= 8, `task list populated (${statuses.payload.count})`);
  const log = await tool('task_log', { task_id: codexId, stream: 'stderr', tail_lines: 10 });
  check(log.payload.text.includes('codex progress noise'), 'stderr log readable', log.payload.text);
  const artifacts = fs.readdirSync(path.join(ROOT, 'state/tasks', codexId));
  check(artifacts.includes('result.md') && artifacts.includes('stdout.log') && artifacts.includes('done'), 'task dir has artifacts', artifacts);

  console.log('\n[10] usage_report aggregation over seeded history');
  // Seed deterministic history straight into the task store: one 3-day-old
  // codex task (OpenAI prompt/completion usage shape), one 10-day-old kimi
  // task (total-only shape, outside the default 7-day window) and one running
  // codex task. The mock runs from sections [3]-[7] provide the "today" data:
  // codex exec turn.completed (10/5 tokens each), ACP usage_update camelCase
  // (100/20), canceled/killed runs with no usage at all.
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

  const rep = await tool('usage_report', {});
  check(!rep.isError, 'usage_report responds', rep.text);
  check(rep.payload.window?.days === 7 && rep.payload.window?.granularity === 'day', 'default window is 7 days / day buckets', rep.payload.window);
  check(rep.payload.totals?.tasks >= 12, `totals cover mock + seeded tasks (${rep.payload.totals?.tasks})`);
  const codexRep = rep.payload.agents.find((a) => a.agent === 'codex');
  check(codexRep?.tasks === 5, `codex aggregates all 5 in-window tasks (${codexRep?.tasks})`, codexRep);
  check(codexRep?.usage?.input === 1420 && codexRep?.usage?.total === 2030, 'codex usage sums normalize snake_case turn.completed shapes', codexRep?.usage);
  const midBucket = codexRep?.buckets?.find((b) => b.bucket === dayKey(3));
  check(midBucket?.usage?.input === 1000, '3-day-old task lands in its own day bucket', codexRep?.buckets);
  const kimiRep = rep.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiRep?.tasks === 4, `kimi counts only its 4 in-window tasks (${kimiRep?.tasks})`, kimiRep);
  check(kimiRep?.usage?.input === 200 && kimiRep?.usage?.total === 240, 'kimi usage sums the camelCase ACP usage_update', kimiRep?.usage);
  check(kimiRep?.tasks_missing_usage === 2, 'tasks without usage are counted, not silently summed', kimiRep);
  const agyRep = rep.payload.agents.find((a) => a.agent === 'antigravity');
  check(agyRep?.usage?.total === 120 + 34006, 'context-window usage (used/size) falls back to total', agyRep?.usage);
  check(rep.payload.notes?.some((n) => n.includes('no usage data')), 'missing-usage note present', rep.payload.notes);

  const rep2 = await tool('usage_report', { days: 2 });
  check(!rep2.payload.agents.find((a) => a.agent === 'codex')?.buckets?.some((b) => b.bucket === dayKey(3)), 'days:2 excludes the 3-day-old task');

  const rep3 = await tool('usage_report', { days: 30, granularity: 'week' });
  const kimiWide = rep3.payload.agents.find((a) => a.agent === 'kimi');
  check(kimiWide?.tasks === 5, 'days:30 brings the old task back', kimiWide);
  check(kimiWide?.usage?.total === 940, 'total-only usage shape (totalTokens) normalized and summed', kimiWide?.usage);
  check(
    (rep3.payload.agents ?? []).every((a) => a.buckets.every((b) => /^\d{4}-W\d{2}$/.test(b.bucket))),
    'week granularity buckets use ISO week labels',
    rep3.payload.agents.map((a) => a.buckets.map((b) => b.bucket)),
  );

  const repDsh = await tool('usage_report', { agent: 'dsh' });
  check(repDsh.payload.agents?.length === 1, 'agent filter narrows the report', repDsh.payload.agents);
  check(
    repDsh.payload.agents[0]?.usage?.total === 34006,
    'usage_update sent after the turn response is still captured (late-usage fallback)',
    repDsh.payload.agents[0]?.usage,
  );
  const repBad = await tool('usage_report', { agent: 'nope' });
  check(repBad.isError === true, 'unknown agent rejected', repBad.text);

  const agentsQuota = await tool('list_agents', {});
  const codexQuota = agentsQuota.payload.agents.find((a) => a.agent === 'codex');
  check(codexQuota?.quota_hint?.tasks === 5 && codexQuota?.quota_hint?.usage?.total === 2030, 'list_agents carries the 7-day quota hint', codexQuota?.quota_hint);
  check(typeof codexQuota?.quota_hint?.failure_rate === 'number', 'quota hint exposes failure rate', codexQuota?.quota_hint);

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
