// Task persistence.
//
// Every delegated job is a directory under ~/.agent-bridge/tasks/<id>/
// holding task.json (state), stdout.log, stderr.log, and result.md. State
// writes go through a temp file + rename so a reader never sees a half-written
// task.json.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME_DIR =
  process.env.AGENT_BRIDGE_HOME || path.join(os.homedir(), '.agent-bridge');
export const TASKS_DIR = path.join(HOME_DIR, 'tasks');
export const WORK_DIR =
  process.env.AGENT_BRIDGE_WORK || path.join(os.homedir(), 'agent-bridge-work');

export function ensureDirs() {
  for (const dir of [HOME_DIR, TASKS_DIR, WORK_DIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function taskDir(id) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid task id: ${id}`);
  return path.join(TASKS_DIR, id);
}

export function taskPaths(id) {
  const dir = taskDir(id);
  return {
    dir,
    task: path.join(dir, 'task.json'),
    stdout: path.join(dir, 'stdout.log'),
    stderr: path.join(dir, 'stderr.log'),
    result: path.join(dir, 'result.md'),
  };
}

export function newTaskId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `t_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Corruption tracking
// ---------------------------------------------------------------------------

// Ids whose task.json failed to parse in this process. The bridge surfaces
// them in task_status/usage_report so a broken file does not silently vanish.
const corruptTaskIds = new Set();

export function listCorruptTaskIds() {
  return [...corruptTaskIds];
}

export function readTask(id) {
  const paths = taskPaths(id);
  if (!fs.existsSync(paths.task)) {
    corruptTaskIds.delete(id);
    return null;
  }
  try {
    const task = JSON.parse(fs.readFileSync(paths.task, 'utf8'));
    corruptTaskIds.delete(id);
    return task;
  } catch {
    if (!corruptTaskIds.has(id)) {
      // Log once per file; status polling must not flood stderr.
      process.stderr.write(`[agent-bridge] corrupt task.json: ${paths.task}\n`);
      corruptTaskIds.add(id);
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-task write lock
// ---------------------------------------------------------------------------

// The bridge (cancel_task, liveStatus) and the detached runner (session id,
// final state) write the same task.json from different processes. Without a
// lock their read-modify-write cycles clobber each other: a cancel can be
// overwritten by a finish, or a captured sessionId can be lost.
// Critical sections only read and replace task.json. Reclaim a crashed
// holder's lock after 2s and cap the bridge's synchronous wait at 3s.
const LOCK_STALE_MS = 2000;
const LOCK_RETRY_MS = 5;
const LOCK_WAIT_MS = 3000;

// Node permits Atomics.wait on the main thread, so updateTask() can stay sync.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` while holding the task's lock file (task.json.lock).
 * Re-entrant calls would deadlock — never call updateTask/withTaskLock from
 * inside the callback; write through writeJsonAtomic instead.
 */
export function withTaskLock(id, fn) {
  const lock = `${taskPaths(id).task}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for task lock: ${lock}`);
      }
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch {
        // Raced with the holder releasing it; retry (subject to the deadline).
      }
      if (stale) {
        try {
          fs.unlinkSync(lock);
        } catch {
          // The lock disappeared or could not be removed; keep retrying.
        }
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lock);
    } catch {
      // Someone broke a stale lock we still held; nothing to release.
    }
  }
}

export function updateTask(id, patch) {
  const paths = taskPaths(id);
  if (!fs.existsSync(paths.task)) return null;
  return withTaskLock(id, () => {
    // Merge onto the freshest on-disk copy, not the caller's stale read.
    const current = readTask(id);
    if (!current) return null;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    writeJsonAtomic(paths.task, next);
    return next;
  });
}

/**
 * Compare-and-set state transition. Only applies `patch` when the on-disk
 * status is one of `fromStatuses`; returns null otherwise.
 *
 * This is how terminal states stay terminal: a stale writer (for example the
 * bridge recording the runner pid right after spawn) must never turn a task
 * that already finished back into "running".
 */
export function transitionTask(id, fromStatuses, patch) {
  const paths = taskPaths(id);
  if (!fs.existsSync(paths.task)) return null;
  const allowed = new Set(Array.isArray(fromStatuses) ? fromStatuses : [fromStatuses]);
  return withTaskLock(id, () => {
    const current = readTask(id);
    if (!current || !allowed.has(current.status)) return null;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    writeJsonAtomic(paths.task, next);
    return next;
  });
}

export function listTaskIds() {
  try {
    return fs
      .readdirSync(TASKS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('t_'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function listTasks({ limit = 20, offset = 0 } = {}) {
  const tasks = [];
  for (const id of listTaskIds()) {
    const task = readTask(id);
    if (task) tasks.push(task);
  }
  tasks.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const end = limit === Infinity ? undefined : start + Math.max(0, Math.floor(Number(limit) || 0));
  return tasks.slice(start, end);
}

/** Read the tail of a text file without loading the whole thing. */
export function tailFile(file, { maxBytes = 20000, maxLines = 0 } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return '';
  }
  if (stat.size === 0) return '';
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(file, 'r');
  try {
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      // Drop a leading partial line, but only when a complete line follows it.
      // A single huge line (no newline in the window) must not become empty.
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0 && firstNewline < text.length - 1) {
        text = text.slice(firstNewline + 1);
      }
    }
    if (maxLines > 0) {
      const lines = text.split('\n');
      text = lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

export function readTextFile(file, { maxBytes = 200000 } = {}) {
  try {
    const stat = fs.statSync(file);
    if (stat.size <= maxBytes) return fs.readFileSync(file, 'utf8');
    return tailFile(file, { maxBytes });
  } catch {
    return '';
  }
}
