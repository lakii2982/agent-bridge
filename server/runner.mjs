#!/usr/bin/env node
// Per-task runner.
//
// Started detached by the bridge server, one process per delegated job, so a
// long CLI run survives the MCP server or app restarting. It spawns the agent
// CLI, streams its output to log files, and writes the final state back into
// task.json before exiting.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { getAgent } from './adapters.mjs';
import { childEnv } from './lib/paths.mjs';
import { primeProxy } from './lib/proxy.mjs';
import {
  readTask,
  readTextFile,
  taskPaths,
  updateTask,
  tailFile,
} from './lib/store.mjs';

// Resolve the proxy before the agent starts, so its environment carries it.
await primeProxy();

const id = path.basename(process.argv[2] || '');
const paths = (() => {
  try {
    return taskPaths(id);
  } catch {
    return null;
  }
})();

function die(message, code = 1) {
  process.stderr.write(`agent-bridge runner: ${message}\n`);
  process.exit(code);
}

if (!paths) die(`invalid task argument "${process.argv[2]}"`);

const task = readTask(id);
if (!task) die(`task ${id} not found`);

const agent = getAgent(task.agent);
const stdoutFd = fs.openSync(paths.stdout, 'a', 0o600);
const stderrFd = fs.openSync(paths.stderr, 'a', 0o600);

let child = null;
let timer = null;
let timedOut = false;
let canceled = false;
let settled = false;

function closeFds() {
  for (const fd of [stdoutFd, stderrFd]) {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
  }
}

function killChild(signal = 'SIGTERM') {
  if (!child?.pid) return;
  try {
    // The CLI is spawned into this runner's process group, so signalling the
    // group takes down any subprocesses the agent itself started.
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function finish({ code = null, signal = null, error = null } = {}) {
  if (settled) return;
  settled = true;
  if (timer) clearTimeout(timer);
  closeFds();

  const stdoutText = tailFile(paths.stdout, { maxBytes: 4000000 });
  const resultFileText = readTextFile(paths.result, { maxBytes: 400000 });

  let text = '';
  let sessionId = task.sessionId ?? null;
  try {
    const parsed = agent.parse({ stdout: stdoutText, resultFile: resultFileText });
    if (parsed.text) text = parsed.text;
    if (parsed.sessionId) sessionId = parsed.sessionId;
  } catch (parseError) {
    error = error ?? `failed to parse agent output: ${parseError.message}`;
  }

  // Raw stdout is the best available answer when JSON parsing found nothing.
  if (!text) {
    text = stdoutText.trim();
  }

  if (text) {
    try {
      fs.writeFileSync(paths.result, `${text}\n`, { mode: 0o600 });
    } catch {
      // non-fatal: the text is still returned from task.json below
    }
  }

  let status = 'failed';
  if (canceled) status = 'canceled';
  else if (timedOut) status = 'timeout';
  else if (error) status = 'failed';
  else if (code === 0) status = 'succeeded';

  const stderrTail = tailFile(paths.stderr, { maxBytes: 4000, maxLines: 40 });
  const failureNote =
    status === 'succeeded'
      ? null
      : error ??
        (timedOut
          ? `timed out after ${task.timeoutMs} ms`
          : `exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);

  updateTask(id, {
    status,
    exitCode: code,
    signal,
    sessionId,
    finishedAt: new Date().toISOString(),
    durationMs: task.startedAt ? Date.now() - Date.parse(task.startedAt) : null,
    resultChars: text.length,
    error: failureNote,
    stderrTail: stderrTail || null,
  });

  try {
    fs.writeFileSync(paths.done, `${status}\n`, { mode: 0o600 });
  } catch {
    // ignore
  }

  process.exit(0);
}

process.on('SIGTERM', () => {
  canceled = true;
  killChild('SIGTERM');
  setTimeout(() => killChild('SIGKILL'), 2000).unref?.();
  // finish() runs from the child's close event; if there is no child, do it now.
  if (!child) finish({ error: 'canceled before start' });
});

process.on('SIGINT', () => {
  canceled = true;
  killChild('SIGTERM');
});

updateTask(id, { runnerPid: process.pid, startedAt: new Date().toISOString() });

try {
  child = spawn(task.binPath, task.args, {
    cwd: task.cwd,
    env: childEnv(task.envExtra || {}),
    stdio: ['ignore', stdoutFd, stderrFd],
    // Own process group so cancellation can reach the agent's children.
    detached: true,
  });
} catch (spawnError) {
  finish({ error: `failed to start ${task.binPath}: ${spawnError.message}` });
}

if (child) {
  updateTask(id, { childPid: child.pid ?? null });

  child.on('error', (spawnError) => {
    finish({ error: `failed to start ${task.binPath}: ${spawnError.message}` });
  });

  child.on('close', (code, signal) => {
    finish({ code, signal });
  });

  if (Number(task.timeoutMs) > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killChild('SIGTERM');
      setTimeout(() => killChild('SIGKILL'), 5000).unref?.();
    }, Number(task.timeoutMs));
    timer.unref?.();
  }
}
