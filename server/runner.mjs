#!/usr/bin/env node
// Per-task runner.
//
// Started detached by the bridge server, one process per delegated job, so a
// long CLI run survives the MCP server or app restarting. Two wire protocols:
//
//   exec — spawn the CLI one-shot, stream output to log files, parse the
//          answer out of stdout when the process exits.
//   acp  — spawn the CLI's ACP stdio server and drive it with lib/acp.mjs
//          (initialize -> session/new|load -> session/prompt). The session id
//          is persisted the moment session/new answers, and progress arrives
//          as structured session/update lines in stdout.log. If the ACP
//          handshake fails the task falls back to the exec path.
//
// Either way the final state lands in task.json before this process exits.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { getAgent } from './adapters.mjs';
import { runAcpTask } from './lib/acp.mjs';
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
const protocol = task.protocol ?? agent.protocol ?? 'exec';
const stdoutFd = fs.openSync(paths.stdout, 'a', 0o600);
const stderrFd = fs.openSync(paths.stderr, 'a', 0o600);

let child = null;
let acpClient = null;
let timer = null;
let timedOut = false;
let canceled = false;
let settled = false;

function logLine(line) {
  try {
    fs.writeSync(stdoutFd, `${line}\n`);
  } catch {
    // fd already closed (finish ran) — nothing worth failing over
  }
}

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
  if (acpClient) {
    acpClient.kill(signal);
    return;
  }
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

function finish({ code = null, signal = null, error = null, result = null } = {}) {
  if (settled) return;
  settled = true;
  if (timer) clearTimeout(timer);
  closeFds();

  const stdoutText = tailFile(paths.stdout, { maxBytes: 4000000 });
  const resultFileText = readTextFile(paths.result, { maxBytes: 400000 });

  let text = result?.text ?? '';
  let sessionId = result?.sessionId ?? task.sessionId ?? null;
  const stopReason = result?.stopReason ?? null;
  // ACP vendors may send their usage_update after the session/prompt response
  // (kimi does); prompt() snapshotted usage too early in that case, so prefer
  // the client's own latest value — by finish() time the close grace has let
  // any late notification through.
  let usage = acpClient?.usage ?? result?.usage ?? null;

  if (!result) {
    // Exec path: recover the answer and session id from the CLI's own output.
    try {
      const parsed = agent.parse({ stdout: stdoutText, resultFile: resultFileText });
      if (parsed.text) text = parsed.text;
      if (parsed.sessionId) sessionId = parsed.sessionId;
      if (parsed.usage) usage = parsed.usage;
      if (parsed.isError) error ??= parsed.error || 'agent reported an error';
    } catch (parseError) {
      error = error ?? `failed to parse agent output: ${parseError.message}`;
    }
    // Raw stdout is the best available answer when JSON parsing found nothing.
    if (!text) text = stdoutText.trim();
  } else if (!text && !error && stopReason !== 'cancelled') {
    error = `agent finished (stopReason: ${stopReason ?? 'unknown'}) without any message text`;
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
  else if (result) status = stopReason === 'refused' ? 'failed' : 'succeeded';
  else if (code === 0) status = 'succeeded';

  const stderrTail = tailFile(paths.stderr, { maxBytes: 4000, maxLines: 40 });
  // Timeout/cancel own the narrative: a killed ACP server also rejects its
  // pending prompt, but "exited with signal SIGTERM" is a symptom, not the cause.
  const failureNote =
    status === 'succeeded'
      ? null
      : timedOut
        ? `timed out after ${task.timeoutMs} ms`
        : canceled
          ? error ?? 'canceled'
          : error ??
            (result
              ? `agent stopped with stopReason "${stopReason}"`
              : `exited with code ${code}${signal ? ` (signal ${signal})` : ''}`);

  updateTask(id, {
    status,
    exitCode: code,
    signal,
    sessionId,
    stopReason,
    usage,
    finishedAt: new Date().toISOString(),
    // task.startedAt is not visible here (the object was read before this
    // runner wrote it), so the clock start is captured in startedAtMs below.
    durationMs: Math.max(0, Date.now() - startedAtMs),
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
  acpClient?.cancel();
  killChild('SIGTERM');
  setTimeout(() => killChild('SIGKILL'), 2000).unref?.();
  // finish() runs from the child's close/exit path; if nothing started, do it now.
  if (!child && !acpClient) finish({ error: 'canceled before start' });
});

process.on('SIGINT', () => {
  canceled = true;
  acpClient?.cancel();
  killChild('SIGTERM');
});

const startedAtMs = Date.now();
updateTask(id, { runnerPid: process.pid, startedAt: new Date(startedAtMs).toISOString() });

if (Number(task.timeoutMs) > 0) {
  timer = setTimeout(() => {
    timedOut = true;
    killChild('SIGTERM');
    setTimeout(() => killChild('SIGKILL'), 5000).unref?.();
  }, Number(task.timeoutMs));
  timer.unref?.();
}

// ---------------------------------------------------------------------------
// ACP path
// ---------------------------------------------------------------------------

async function runAcp() {
  try {
    const result = await runAcpTask({
      binPath: task.binPath,
      args: task.acpArgs,
      cwd: task.cwd,
      env: childEnv(task.envExtra || {}),
      stderrFd,
      log: logLine,
      prompt: task.prompt,
      sessionId: task.mode === 'resume' ? task.sessionId : null,
      model: task.model,
      mode: agent.acp?.mode ?? null,
      onSpawn: (client) => {
        acpClient = client;
        updateTask(id, { childPid: client.pid ?? null });
      },
      // Persist the session id the moment the server assigns it: even if the
      // run is killed mid-prompt, resume_task can still continue the session.
      onSessionId: (sid) => updateTask(id, { sessionId: sid }),
    });
    finish({ code: 0, result });
  } catch (error) {
    if (error.handshake && !canceled && !timedOut) {
      if (task.mode === 'resume') {
        finish({
          error: `ACP handshake failed while resuming: ${error.message}; exec fallback refused to avoid losing session context`,
        });
        return;
      }
      // A fresh task has no session context to preserve.
      logLine(`[acp] ${error.message} — falling back to exec protocol`);
      updateTask(id, { protocol: 'exec', fallbackFrom: 'acp' });
      acpClient = null;
      runExec();
      return;
    }
    finish({
      error: error.message,
      result:
        error.partialText || error.sessionId
          ? { text: error.partialText ?? '', sessionId: error.sessionId, stopReason: null, usage: null }
          : null,
    });
  }
}

// ---------------------------------------------------------------------------
// exec path
// ---------------------------------------------------------------------------

function runExec() {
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
    return;
  }

  updateTask(id, { childPid: child.pid ?? null });

  child.on('error', (spawnError) => {
    finish({ error: `failed to start ${task.binPath}: ${spawnError.message}` });
  });

  child.on('close', (code, signal) => {
    finish({ code, signal });
  });
}

if (protocol === 'acp' && agent.acp && Array.isArray(task.acpArgs)) {
  runAcp().catch((error) => finish({ error: `acp runner crashed: ${error.message}` }));
} else {
  runExec();
}
