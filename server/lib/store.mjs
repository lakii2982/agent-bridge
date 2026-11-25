// Task persistence.
//
// Every delegated job is a directory under ~/.agent-bridge/tasks/<id>/
// holding task.json (state), stdout.log, stderr.log, result.md and — once
// finished — a `done` marker. Writes go through a temp file + rename so a
// reader never sees a half-written task.json.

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

export function taskDir(id) {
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
    done: path.join(dir, 'done'),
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

export function writeJsonAtomicSync(file, value) {
  writeJsonAtomic(file, value);
}

export function readTask(id) {
  const paths = taskPaths(id);
  if (!fs.existsSync(paths.task)) return null;
  try {
    return JSON.parse(fs.readFileSync(paths.task, 'utf8'));
  } catch {
    return null;
  }
}

export function updateTask(id, patch) {
  const current = readTask(id);
  if (!current) return null;
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(taskPaths(id).task, next);
  return next;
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

export function listTasks({ limit = 20 } = {}) {
  const tasks = [];
  for (const id of listTaskIds()) {
    const task = readTask(id);
    if (task) tasks.push(task);
  }
  tasks.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return tasks.slice(0, limit);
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
      // Drop a leading partial line.
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) text = text.slice(firstNewline + 1);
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

export function isRunning(task) {
  return task?.status === 'running';
}
