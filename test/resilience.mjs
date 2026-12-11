import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { AcpClient } from '../server/lib/acp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = process.env.AB_TEST_ROOT || '/tmp/agent-bridge-test';
const MOCK_BIN = path.join(ROOT, 'bin');
const PROJ = path.join(ROOT, 'proj');
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const BRIDGE = path.join(PLUGIN, 'server', 'bridge.mjs');
const baseEnv = {
  ...process.env,
  PATH: `${MOCK_BIN}:${process.env.PATH}`,
  AGENT_BRIDGE_HOME: path.join(ROOT, 'state'),
  AGENT_BRIDGE_WORK: path.join(ROOT, 'work'),
};

function makeClient(env) {
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 1, buf = '';
  child.stdout.on('data', (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const w = pending.get(msg.id); if (w) { pending.delete(msg.id); w(msg); }
    }
  });
  child.stderr.on('data', () => {});
  function rpc(method, params) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => {
      pending.set(id, res);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 40000);
    });
  }
  async function tool(name, args = {}) {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    let payload; try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    return { isError: Boolean(r.result?.isError), payload, text };
  }
  return { child, rpc, tool };
}

let pass = 0, fail = 0;
function check(c, label, detail) {
  if (c) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}`); if (detail !== undefined) console.log('        ' + JSON.stringify(detail).slice(0, 600)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let c = makeClient(baseEnv);
try {
  await c.rpc('initialize', {});

  console.log('\n[A] hard failure is reported, not swallowed');
  const failed = await c.tool('delegate_task', { agent: 'codex', prompt: 'do it __FAIL__', cwd: PROJ });
  const failedId = failed.payload.task_id;
  let failedDone;
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    const { payload } = await c.tool('task_status', { task_id: failedId });
    if (!['running','starting'].includes(payload.status)) { failedDone = payload; break; }
  }
  check(failedDone?.status === 'failed', `status is failed (${failedDone?.status})`, failedDone);
  check(failedDone?.exit_code === 3, 'exit code captured', failedDone?.exit_code);
  check(/exited with code 3/.test(failedDone?.error ?? ''), 'error explains exit code', failedDone?.error);
  check(/auth error/.test(failedDone?.stderr_tail ?? ''), 'stderr tail attached', failedDone?.stderr_tail);
  check(failedDone?.failure_kind === 'auth', 'failure is classified as auth', failedDone?.failure_kind);

  console.log('\n[B] timeout terminates the run');
  const slow = await c.tool('delegate_task', { agent: 'kimi', prompt: 'slow __SLEEP__', cwd: PROJ, timeout_ms: 1500 });
  let slowDone;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const { payload } = await c.tool('task_status', { task_id: slow.payload.task_id });
    if (!['running','starting'].includes(payload.status)) { slowDone = payload; break; }
  }
  check(slowDone?.status === 'timeout', `status is timeout (${slowDone?.status})`, slowDone);
  check(/timed out after 1500 ms/.test(slowDone?.error ?? ''), 'timeout message', slowDone?.error);
  check(slowDone?.failure_kind === 'timeout', 'timeout is classified', slowDone?.failure_kind);

  console.log('\n[C] orphaned task self-heals');
  const fakeId = 't_20260101000000_abcdef';
  const fakeDir = path.join(ROOT, 'state/tasks', fakeId);
  fs.mkdirSync(fakeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeDir, 'task.json'), JSON.stringify({
    id: fakeId, agent: 'codex', status: 'running', runnerPid: 999999, cwd: PROJ,
    createdAt: new Date().toISOString(), args: [], binPath: '/bin/true',
  }, null, 2));
  const healed = await c.tool('task_status', { task_id: fakeId });
  check(healed.payload.status === 'interrupted', `dead runner -> interrupted (${healed.payload.status})`, healed.payload);
  check(healed.payload.failure_kind === 'interrupted', 'interrupted is classified', healed.payload.failure_kind);
  const staleCancel = await c.tool('cancel_task', { task_id: fakeId });
  check(
    staleCancel.payload.canceled === false &&
      staleCancel.payload.signaled !== true &&
      staleCancel.payload.status === 'interrupted',
    'cancel of a stale running record reconciles first and signals nothing',
    staleCancel.payload,
  );

  // No timestamp in the id: the usage report's fast path must still read it.
  const staleUsageId = 't_stale_usage';
  const staleUsageDir = path.join(ROOT, 'state/tasks', staleUsageId);
  fs.mkdirSync(staleUsageDir, { recursive: true });
  fs.writeFileSync(path.join(staleUsageDir, 'task.json'), JSON.stringify({
    id: staleUsageId, agent: 'codex', status: 'running', runnerPid: 999998,
    createdAt: new Date().toISOString(),
  }, null, 2));
  const usageAfterReconcile = await c.tool('usage_report', { days: 1 });
  const codexUsage = usageAfterReconcile.payload.agents.find((agent) => agent.agent === 'codex');
  check(
    (codexUsage?.by_status?.interrupted ?? 0) >= 1 &&
      (codexUsage?.failure_kinds?.interrupted ?? 0) >= 1,
    'usage_report reconciles stale running tasks before aggregating',
    codexUsage,
  );

  const orphan = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const orphanId = 't_orphan_cleanup';
  const orphanDir = path.join(ROOT, 'state/tasks', orphanId);
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, 'task.json'), JSON.stringify({
    id: orphanId, agent: 'codex', status: 'running',
    runnerPid: 999997, runnerStartedAt: new Date().toISOString(),
    childPid: orphan.pid, childPgid: orphan.pid, childStartedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  }, null, 2));
  const orphanStatus = await c.tool('task_status', { task_id: orphanId });
  check(
    orphanStatus.payload.status === 'interrupted' && orphanStatus.payload.orphan_reaped === true,
    'a dead runner\'s live child group is reaped during reconciliation',
    orphanStatus.payload,
  );
  await sleep(600);
  let orphanAlive = true;
  try { process.kill(orphan.pid, 0); } catch { orphanAlive = false; }
  check(!orphanAlive, 'the orphaned child process is actually gone', { pid: orphan.pid });
  try { orphan.kill('SIGKILL'); } catch { /* already gone */ }

  console.log('\n[D] task survives a bridge restart');
  const nap = await c.tool('delegate_task', { agent: 'codex', prompt: 'nap __NAP__', cwd: PROJ });
  const napId = nap.payload.task_id;
  await sleep(400);
  c.child.kill('SIGTERM');           // simulate the app closing
  await sleep(300);
  const c2 = makeClient(baseEnv);     // new bridge process, same state dir
  await c2.rpc('initialize', {});
  const during = await c2.tool('task_status', { task_id: napId });
  check(during.payload.status === 'running', `still running after restart (${during.payload.status})`, during.payload);
  let napDone;
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const { payload } = await c2.tool('task_result', { task_id: napId, wait_ms: 2000 });
    if (!payload.still_running) { napDone = payload; break; }
  }
  check(napDone?.status === 'succeeded', `finished after restart (${napDone?.status})`, napDone?.error);
  check(/napped then finished/.test(napDone?.result ?? ''), 'result recovered from disk', napDone?.result);
  c2.child.kill('SIGTERM');

  console.log('\n[E] concurrent updateTask keeps both fields (cross-process lock)');
  const lockHome = path.join(ROOT, 'lockstate');
  const lockId = 't_20260101000000_lockaa';
  const lockDir = path.join(lockHome, 'tasks', lockId);
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'task.json'), JSON.stringify({
    id: lockId, agent: 'codex', status: 'running', createdAt: new Date().toISOString(),
  }, null, 2));
  const storeUrl = pathToFileURL(path.join(PLUGIN, 'server/lib/store.mjs')).href;
  const runWorker = (field) => new Promise((resolve, reject) => {
    const code = `
      import { updateTask } from ${JSON.stringify(storeUrl)};
      for (let i = 0; i < 100; i++) updateTask(${JSON.stringify(lockId)}, { ${field}: i });
    `;
    const worker = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, AGENT_BRIDGE_HOME: lockHome },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    worker.stderr.on('data', (d) => { stderr += String(d); });
    worker.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`worker ${field} exited ${code}: ${stderr.slice(0, 400)}`));
    });
  });
  try {
    await Promise.all([runWorker('a'), runWorker('b')]);
    const merged = JSON.parse(fs.readFileSync(path.join(lockDir, 'task.json'), 'utf8'));
    check(merged.a === 99 && merged.b === 99, 'both concurrent fields survived all updates', merged);
    check(!fs.existsSync(path.join(lockDir, 'task.json.lock')), 'lock file is released');
  } catch (error) {
    check(false, 'concurrent update workers ran', error.message);
  }

  console.log('\n[E2] terminal states are immutable (compare-and-set transition)');
  const transitionId = 't_transition_test';
  const transitionDir = path.join(lockHome, 'tasks', transitionId);
  fs.mkdirSync(transitionDir, { recursive: true });
  fs.writeFileSync(path.join(transitionDir, 'task.json'), JSON.stringify({
    id: transitionId, agent: 'codex', status: 'succeeded', createdAt: new Date().toISOString(),
  }, null, 2));
  const transitionCode = `
    import fs from 'node:fs';
    import { transitionTask, readTask } from ${JSON.stringify(storeUrl)};
    const id = ${JSON.stringify(transitionId)};
    const file = process.env.AGENT_BRIDGE_HOME + '/tasks/' + id + '/task.json';
    const blocked = transitionTask(id, ['starting'], { status: 'running' });
    const afterBlocked = readTask(id)?.status;
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...current, status: 'starting' }));
    const applied = transitionTask(id, ['starting'], { status: 'running', runnerPid: 1 });
    console.log(JSON.stringify({
      blocked, afterBlocked,
      applied: applied?.status,
      afterApplied: readTask(id)?.status,
    }));
  `;
  const transitionRun = spawnSync(process.execPath, ['--input-type=module', '-e', transitionCode], {
    env: { ...process.env, AGENT_BRIDGE_HOME: lockHome },
    encoding: 'utf8',
  });
  let transitionResult = null;
  try { transitionResult = JSON.parse(transitionRun.stdout.trim()); } catch { /* below */ }
  check(
    transitionRun.status === 0 &&
      transitionResult?.blocked === null &&
      transitionResult?.afterBlocked === 'succeeded' &&
      transitionResult?.applied === 'running' &&
      transitionResult?.afterApplied === 'running',
    'a stale starting→running patch cannot overwrite a terminal status',
    { status: transitionRun.status, stderr: transitionRun.stderr, result: transitionResult },
  );

  const lockPath = path.join(lockDir, 'task.json.lock');
  const updateWithLock = (id, timeout) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { updateTask } from ${JSON.stringify(storeUrl)};
    updateTask(${JSON.stringify(id)}, { recovered: true });
  `], {
    env: { ...process.env, AGENT_BRIDGE_HOME: lockHome },
    encoding: 'utf8',
    timeout,
  });
  fs.writeFileSync(lockPath, '');
  const staleTime = new Date(Date.now() - 2500);
  fs.utimesSync(lockPath, staleTime, staleTime);
  const recovered = updateWithLock(lockId, 1800);
  check(recovered.status === 0 && JSON.parse(fs.readFileSync(path.join(lockDir, 'task.json'), 'utf8')).recovered,
    'a lock older than two seconds is reclaimed', recovered.error?.message ?? recovered.stderr);

  // A directory at the lock path simulates a stale lock that cannot be removed.
  // Retrying it must still respect the synchronous wait deadline.
  const blockedId = 't_blocked_lock';
  const blockedDir = path.join(lockHome, 'tasks', blockedId);
  const blockedLock = path.join(blockedDir, 'task.json.lock');
  fs.mkdirSync(blockedLock, { recursive: true });
  fs.utimesSync(blockedLock, staleTime, staleTime);
  fs.writeFileSync(path.join(blockedDir, 'task.json'), '{}');
  const blocked = updateWithLock(blockedId, 5000);
  check(blocked.status === 1 && /timed out waiting for task lock/.test(blocked.stderr),
    'an unreclaimable lock times out within the shorter wait budget', blocked.error?.message ?? blocked.stderr);

  console.log('\n[F] corrupt task.json is reported, not silently dropped');
  const c3 = makeClient(baseEnv);
  await c3.rpc('initialize', {});
  const corruptId = 't_20260101000000_corrupt';
  const corruptDir = path.join(ROOT, 'state/tasks', corruptId);
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'task.json'), '{ this is not json');
  const listed = await c3.tool('task_status', {});
  check(/could not be parsed/.test(listed.payload.note ?? ''), 'task list notes the corrupt file', listed.payload.note);
  check((listed.payload.corrupt_task_ids ?? []).includes(corruptId), 'corrupt task id surfaced', listed.payload.corrupt_task_ids);
  const single = await c3.tool('task_status', { task_id: corruptId });
  check(single.isError === true && /corrupt/.test(single.text), 'single corrupt task reports a read failure', single.text);
  const report = await c3.tool('usage_report', {});
  check((report.payload.notes ?? []).some((n) => /could not be parsed/.test(n)), 'usage report notes the corrupt file', report.payload.notes);
  c3.child.kill('SIGTERM');

  console.log('\n[G] ACP shutdown grace is short');
  const idle = new AcpClient({
    binPath: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: ROOT,
    env: process.env,
    log: () => {},
  });
  idle.onSessionUpdate({
    update: { sessionUpdate: 'agent_message_chunk', content: [{ text: 'First ' }, { content: 'second' }] },
  });
  check(idle.answer === 'First second', 'ACP flattens text and content blocks', idle.answer);
  idle.start();
  await sleep(200);
  const closeStart = Date.now();
  await idle.close();
  const closeMs = Date.now() - closeStart;
  check(closeMs < 2500, `close escalates instead of waiting ~4.5s (${closeMs}ms)`);

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
} catch (e) {
  fail++;
  console.log('HARNESS ERROR:', e.stack);
} finally {
  try { c.child.kill('SIGTERM'); } catch {}
  setTimeout(() => process.exit(fail === 0 ? 0 : 1), 300);
}
