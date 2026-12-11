#!/usr/bin/env node
// agent-bridge — MCP server (stdio, newline-delimited JSON-RPC).
//
// Runs on the user's machine so any connected MCP host can delegate to locally
// installed agent CLIs. It hands each job to a detached runner and reports
// progress from the task store, so delegation survives host restarts.

import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { AGENTS, AGENT_IDS, buildAcpLaunch, getAgent } from './adapters.mjs';
import { childEnv, expandHome, hostPath, isGitRepo, which } from './lib/paths.mjs';
import { primeProxy, proxyInfo, redactProxyText } from './lib/proxy.mjs';
import {
  WORK_DIR,
  ensureDirs,
  listCorruptTaskIds,
  listTaskIds,
  listTasks,
  newTaskId,
  readTask,
  readTextFile,
  tailFile,
  taskPaths,
  transitionTask,
  updateTask,
  withTaskLock,
  writeJsonAtomic,
} from './lib/store.mjs';
import { aggregateUsage, quotaHints } from './lib/usage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'runner.mjs');
const VERSION = '0.8.0';
const MAX_RESULT_CHARS = 12000;
const PROBE_TIMEOUT_MS = 5000;
// exec CLIs receive the prompt in argv. macOS/Linux cap the total argv size
// (~1 MB aggregate, much less per argument), so refuse a prompt that is close
// to the edge with an actionable error instead of letting spawn fail with
// E2BIG. Adapters that can read stdin (claude, codex) are exempt.
const MAX_EXEC_ARGV_BYTES = Number(process.env.AGENT_BRIDGE_MAX_ARGV_BYTES) || 96 * 1024;
const DEFAULT_MAX_CONCURRENCY = 4;
const execFileAsync = promisify(execFile);

ensureDirs();
// Resolve the outbound proxy before anything spawns a child.
await primeProxy();

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function log(message) {
  process.stderr.write(`[agent-bridge] ${message}\n`);
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// `process.kill(pid, 0)` only proves *some* process owns the pid. After a crash
// or reboot the number can be reused, which would make a dead task look alive
// (and, far worse, make cancel_task signal an unrelated process group). Cache
// `ps` start times briefly and compare them with the recorded spawn time.
const psStartCache = new Map();

function processStartedAt(pid) {
  const now = Date.now();
  const cached = psStartCache.get(pid);
  if (cached && now - cached.at < 5000) return cached.started;
  let started = null;
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      timeout: 1200,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const parsed = Date.parse(out);
    if (Number.isFinite(parsed)) started = parsed;
  } catch {
    // ps unavailable or process gone
  }
  psStartCache.set(pid, { at: now, started });
  return started;
}

/** Is the recorded pid still the process we started for this task? */
function identityMatches(pid, recordedAt, toleranceMs = 5 * 60 * 1000) {
  if (!pid || !isAlive(pid)) return false;
  const expected = Date.parse(recordedAt ?? '');
  if (!Number.isFinite(expected)) return true; // legacy task: trust liveness
  const actual = processStartedAt(pid);
  if (actual == null) return true; // ps unavailable: trust liveness
  return Math.abs(actual - expected) <= toleranceMs;
}

function runnerAlive(task) {
  return identityMatches(task.runnerPid, task.runnerStartedAt ?? task.createdAt);
}

function childAlive(task) {
  const pid = task.childPgid ?? task.childPid;
  return identityMatches(pid, task.childStartedAt ?? task.createdAt);
}

/**
 * A runner can disappear (SIGKILL, OOM, bug) while its detached child CLI is
 * still running. The child is in its own process group; the bridge owns the
 * cleanup now that the runner cannot do it.
 */
function reapOrphanGroup(task) {
  const pid = task.childPgid ?? task.childPid;
  if (!pid || !childAlive(task)) return false;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return false;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }, 2000);
  timer.unref?.();
  return true;
}

// Async so a slow vendor CLI (or a broken one that never exits) cannot block
// the stdio event loop: task_status/task_result/cancel_task keep answering
// while the probes run. Callers run these concurrently.
async function probeVersion(binPath) {
  try {
    const { stdout } = await execFileAsync(binPath, ['--version'], {
      timeout: PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(),
    });
    const first = String(stdout).trim().split('\n').filter(Boolean)[0];
    return first ? first.slice(0, 120) : null;
  } catch {
    return null;
  }
}

function quoteArg(arg) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function commandLine(binPath, args) {
  return [binPath, ...args].map(quoteArg).join(' ');
}

/** Reconcile a stored task with the live process table. */
function liveStatus(task) {
  if (!task) return null;
  if (task.status !== 'running' && task.status !== 'starting') return task;
  if (runnerAlive(task)) return task;
  // Runner vanished without writing a terminal state (host reboot, app kill).
  // Compare-then-write under the task lock: the runner may have finished
  // between our read and this write, and a stale "running" read must not
  // clobber that terminal state.
  return withTaskLock(task.id, () => {
    const fresh = readTask(task.id);
    if (!fresh) return task;
    if (fresh.status !== 'running' && fresh.status !== 'starting') return fresh;
    if (runnerAlive(fresh)) return fresh;
    // The runner is gone but its detached CLI may not be: stop it before
    // declaring the task finished, otherwise it keeps writing files after the
    // host has been told the task ended.
    const orphanReaped = reapOrphanGroup(fresh);
    const reconciled = {
      ...fresh,
      status: 'interrupted',
      failureKind: 'interrupted',
      error:
        fresh.error ??
        'the runner process is gone and left no final state (host restart or forced kill)',
      orphanReaped,
      finishedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    try {
      writeJsonAtomic(taskPaths(fresh.id).task, reconciled);
    } catch {
      // best effort
    }
    return reconciled;
  });
}

/** Read a task, distinguishing a missing id from an unparseable task.json. */
function readTaskOrThrow(id) {
  const task = readTask(id);
  if (task) return task;
  if (listCorruptTaskIds().includes(id)) {
    throw new Error(
      `task ${id} exists but its task.json is corrupt; the state could not be read (see bridge stderr)`,
    );
  }
  throw new Error(`no such task: ${id}`);
}

function corruptTaskNote() {
  const ids = listCorruptTaskIds();
  if (!ids.length) return null;
  return `${ids.length} task.json file(s) could not be parsed and are omitted: ${ids.join(', ')}`;
}

function summarize(task) {
  return {
    task_id: task.id,
    agent: task.agent,
    title: task.title ?? null,
    mode: task.mode ?? 'run',
    protocol: task.protocol ?? null,
    permission: task.permission ?? 'full',
    status: task.status,
    failure_kind: task.failureKind ?? null,
    exit_code: task.exitCode ?? null,
    session_id: task.sessionId ?? null,
    stop_reason: task.stopReason ?? null,
    model_requested: task.model ?? null,
    model_applied: task.modelApplied ?? null,
    model_verified: task.modelVerified ?? null,
    image_count: task.images?.length ?? 0,
    usage: task.usage ?? null,
    cwd: task.cwd,
    repo: task.repo ?? null,
    worktree_path: task.worktreePath ?? null,
    created_at: task.createdAt,
    finished_at: task.finishedAt ?? null,
    duration_ms: task.durationMs ?? null,
    error: task.error ?? null,
    orphan_reaped: task.orphanReaped ?? null,
    result_file: taskPaths(task.id).result,
    log_files: {
      stdout: taskPaths(task.id).stdout,
      stderr: taskPaths(task.id).stderr,
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maxConcurrency() {
  const raw = process.env.AGENT_BRIDGE_MAX_CONCURRENCY;
  const parsed = Number(raw);
  // 0 means unlimited; an invalid value falls back to the default.
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : DEFAULT_MAX_CONCURRENCY;
}

/**
 * Reconcile every task still marked running. Reports and quota hints should not
 * count a task whose runner died long ago as "still running" just because
 * nobody polled it.
 */
function reconcileRunningTasks() {
  for (const id of listTaskIds()) {
    const task = readTask(id);
    if (task && (task.status === 'running' || task.status === 'starting')) liveStatus(task);
  }
}

/** Running tasks for one agent, reconciled so a dead runner does not hold a slot. */
function runningTasksForAgent(agentId) {
  const running = [];
  for (const id of listTaskIds()) {
    const task = readTask(id);
    if (!task || task.agent !== agentId) continue;
    if (task.status !== 'running' && task.status !== 'starting') continue;
    const live = liveStatus(task);
    if (live.status === 'running' || live.status === 'starting') running.push(live.id);
  }
  return running;
}

function createWorktree(repoCwd, id) {
  const root = path.join(WORK_DIR, 'worktrees');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = path.join(root, id);
  try {
    execFileSync('git', ['-C', repoCwd, 'worktree', 'add', '--detach', dir, 'HEAD'], {
      timeout: 30000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(),
    });
  } catch (error) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
    const detail = String(error.stderr || error.message || error).trim().split('\n').slice(-2).join(' ');
    throw new Error(`could not create a git worktree from ${repoCwd}: ${detail}`);
  }
  return dir;
}

// ---------------------------------------------------------------------------
// tool implementations
// ---------------------------------------------------------------------------

async function toolListAgents(args = {}) {
  const probe = args.probe === true;
  reconcileRunningTasks();
  // Recent task history (last 7 days) straight from the store. This is *not*
  // vendor quota: no CLI exposes remaining subscription balance or reset time.
  const hints = quotaHints({ days: 7 });
  const agents = AGENT_IDS.map((id) => {
    const agent = AGENTS[id];
    const binPath = which(agent.bin);
    const hint = hints[id] ?? null;
    const readOnly = agent.readOnly ?? {};
    const recentUsage = {
      kind: 'task-history',
      window_days: 7,
      tasks: hint?.tasks ?? 0,
      succeeded: hint?.succeeded ?? 0,
      failed: hint?.failed ?? 0,
      failure_rate: hint?.failure_rate ?? null,
      top_failure_kind: hint?.top_failure_kind ?? null,
      usage: hint?.usage ?? null,
      context_usage: hint?.context_usage ?? null,
      hint: hint?.tasks ? (hint.hint ?? null) : null,
    };
    return {
      agent: id,
      label: agent.label,
      available: Boolean(binPath),
      binary: binPath,
      protocol: agent.protocol ?? 'exec',
      resume_supported: agent.resume,
      read_only: {
        supported: Boolean(readOnly.exec || readOnly.acpMode),
        mechanism: readOnly.exec
          ? 'vendor read-only sandbox flag'
          : readOnly.acpMode
            ? `ACP mode "${readOnly.acpMode}" (fails safely if the server rejects it)`
            : null,
        note: readOnly.note ?? null,
      },
      images: {
        supported: Boolean(agent.imageSupport),
        mechanism: agent.imageSupport === 'exec-flag'
          ? `exec flag ${agent.imageArg}`
          : agent.imageSupport === 'acp'
            ? 'ACP image content block (runtime promptCapabilities checked)'
            : null,
      },
      permissions: agent.permissions,
      strengths: agent.strengths,
      quirks: agent.quirks,
      docs: agent.docs,
      // `recent_usage` is the honest name; `quota_hint` stays as a
      // backwards-compatible alias for existing hosts.
      recent_usage: recentUsage,
      quota_hint: { ...recentUsage, deprecated_alias_of: 'recent_usage' },
    };
  });

  if (probe) {
    // One hung CLI must not serialize the other five: probe concurrently and
    // cap each probe at PROBE_TIMEOUT_MS.
    await Promise.all(
      agents
        .filter((entry) => entry.available)
        .map(async (entry) => {
          entry.version = await probeVersion(entry.binary);
          entry.auth = AGENTS[entry.agent].authHint();
        }),
    );
  }

  return {
    host: {
      platform: process.platform,
      node: process.version,
      work_dir: WORK_DIR,
      max_concurrency_per_agent: maxConcurrency(),
      path_entries: hostPath().split(':').length,
      proxy: (() => {
        const info = proxyInfo();
        return {
          source: info.source,
          url: redactProxyText(info.url),
          socks: redactProxyText(info.socks ?? null),
          detail: redactProxyText(info.detail),
          no_proxy: info.env.NO_PROXY ?? null,
        };
      })(),
    },
    agents,
    availability: {
      ready: agents.filter((a) => a.available).map((a) => a.agent),
      missing: agents.filter((a) => !a.available).map((a) => a.agent),
    },
    note: probe
      ? 'Version and auth probes ran. Auth heuristics only inspect local credential files/env; run a small task to confirm. recent_usage summarizes the last 7 days of task history, not vendor quota (usage_report for the full breakdown).'
      : 'Pass probe:true to also check --version and local auth files (slower). recent_usage summarizes the last 7 days of task history, not vendor quota (usage_report for the full breakdown).',
  };
}

function createTask({
  agentId,
  prompt,
  cwd,
  model,
  title,
  timeoutMs,
  agentName,
  extraArgs,
  permission = 'full',
  worktree = false,
  images = [],
  mode = 'run',
  sessionId = null,
}) {
  const agent = getAgent(agentId);
  if (!prompt || !String(prompt).trim()) throw new Error('prompt must be a non-empty string');
  if (permission !== 'full' && permission !== 'read-only') {
    throw new Error(`permission must be "full" or "read-only" (got "${permission}")`);
  }
  if (images != null && !Array.isArray(images)) {
    throw new Error('images must be an array of absolute image paths');
  }
  const imageList = (Array.isArray(images) ? images : []).map((image) => {
    const expanded = expandHome(String(image));
    if (!path.isAbsolute(expanded)) throw new Error(`image path must be absolute: ${image}`);
    const resolved = path.resolve(expanded);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`image does not exist: ${resolved}`);
    }
    if (!stat.isFile()) throw new Error(`image is not a file: ${resolved}`);
    if (stat.size > 20 * 1024 * 1024) {
      throw new Error(`image is larger than 20 MB: ${resolved}`);
    }
    if (!/\.(png|jpe?g|webp|gif)$/i.test(resolved)) {
      throw new Error(`unsupported image type (use png/jpg/webp/gif): ${resolved}`);
    }
    return resolved;
  });

  // AGENT_BRIDGE_PROTOCOL=exec forces the headless path for ACP regressions.
  const protocol =
    process.env.AGENT_BRIDGE_PROTOCOL === 'exec' ? 'exec' : agent.protocol ?? 'exec';
  if (mode === 'resume') {
    if (!agent.resume) throw new Error(`${agent.label} cannot resume a session. ${agent.quirks}`);
    if (!sessionId) throw new Error('resume requires a session id from a previous task');
    if (protocol === 'exec' && !agent.buildResume) {
      throw new Error(`${agent.label} requires ACP to resume a session`);
    }
  }
  if (permission === 'read-only') {
    const ro = agent.readOnly ?? {};
    const supported = protocol === 'exec' ? Boolean(ro.exec) : Boolean(ro.acpMode);
    if (!supported) {
      throw new Error(
        `${agent.label} cannot enforce read-only on the ${protocol} path; ` +
          'use a different agent or omit permission:"read-only".',
      );
    }
  }
  if (imageList.length) {
    const supported = protocol === 'exec'
      ? agent.imageSupport === 'exec-flag'
      : agent.imageSupport === 'acp';
    if (!supported) {
      throw new Error(
        `${agent.label} does not support image attachments on the ${protocol} path.`,
      );
    }
  }

  const binPath = which(agent.bin);
  if (!binPath) {
    throw new Error(
      `"${agent.bin}" was not found on PATH. Install it, or make sure its directory is on the login shell PATH ` +
        `(checked ${hostPath().split(':').length} directories). Use list_agents to inspect discovery.`,
    );
  }

  const limit = maxConcurrency();
  if (limit > 0) {
    const running = runningTasksForAgent(agentId);
    if (running.length >= limit) {
      throw new Error(
        `${agent.label} already has ${running.length} running task(s) (limit ${limit}). ` +
          'Wait for one to finish, use another agent, or set AGENT_BRIDGE_MAX_CONCURRENCY to raise the cap.',
      );
    }
  }

  const id = newTaskId();
  const paths = taskPaths(id);

  let repoCwd = null;
  let worktreePath = null;
  let workCwd;
  if (cwd) {
    const expanded = expandHome(String(cwd));
    if (!path.isAbsolute(expanded)) {
      throw new Error(`cwd must be an absolute path: ${cwd}`);
    }
    const resolved = path.resolve(expanded);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`cwd does not exist: ${resolved}`);
    }
    if (!stat.isDirectory()) throw new Error(`cwd is not a directory: ${resolved}`);
    if (worktree) {
      if (!isGitRepo(resolved)) {
        throw new Error(`worktree:true requires cwd to be inside a git repository: ${resolved}`);
      }
      repoCwd = resolved;
      worktreePath = createWorktree(repoCwd, id);
      workCwd = worktreePath;
    } else {
      workCwd = resolved;
    }
  } else {
    if (worktree) throw new Error('worktree:true requires an explicit cwd pointing at a git repository');
    workCwd = path.join(WORK_DIR, id);
    fs.mkdirSync(workCwd, { recursive: true, mode: 0o700 });
  }

  // Only the codex adapter consumes ctx.inGitRepo (to add
  // --skip-git-repo-check); probing git for every other agent is wasted work.
  const inGitRepo = agentId === 'codex' ? isGitRepo(workCwd) : false;

  const ctx = {
    prompt: String(prompt),
    model: model || null,
    cwd: workCwd,
    resultFile: paths.result,
    extraArgs: Array.isArray(extraArgs) ? extraArgs.map(String) : [],
    agentName: agentName || null,
    permission,
    images: imageList,
    inGitRepo,
    sessionId,
  };

  // ACP resumes pass the session id separately. Only fresh ACP tasks can
  // fall back to the stored exec command.
  const built = mode === 'resume' && protocol === 'exec' ? agent.buildResume(ctx) : agent.buildRun(ctx);
  const promptVia = built.stdinPrompt ? 'stdin' : 'argv';
  const execArgvBytes = built.args.reduce((sum, arg) => sum + Buffer.byteLength(String(arg)) + 1, 0);

  if (protocol === 'exec' && promptVia === 'argv' && execArgvBytes > MAX_EXEC_ARGV_BYTES) {
    throw new Error(
      `prompt is too large for the ${agent.label} exec command line (${execArgvBytes} bytes > ${MAX_EXEC_ARGV_BYTES}). ` +
        'Use an ACP agent, shorten the brief, or raise AGENT_BRIDGE_MAX_ARGV_BYTES if this CLI supports it.',
    );
  }

  const acpArgs =
    protocol === 'acp' && agent.acp
      ? buildAcpLaunch(agent, { agentName: ctx.agentName, extraArgs: ctx.extraArgs, permission })
      : null;

  const timeout = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 0;
  const now = new Date().toISOString();

  const task = {
    id,
    agent: agentId,
    title: title ? String(title).slice(0, 200) : null,
    prompt: ctx.prompt,
    mode,
    protocol,
    permission,
    cwd: workCwd,
    repo: repoCwd,
    worktreePath,
    model: ctx.model,
    agentName: ctx.agentName,
    extraArgs: ctx.extraArgs,
    images: imageList,
    binPath,
    args: built.args,
    acpArgs,
    envExtra: built.env ?? {},
    command:
      commandLine(binPath, acpArgs ?? built.args) + (promptVia === 'stdin' ? ' (prompt via stdin)' : ''),
    promptVia,
    execArgvBytes,
    timeoutMs: timeout,
    resultFile: paths.result,
    sessionId: mode === 'resume' ? sessionId : null,
    status: 'starting',
    createdAt: now,
    updatedAt: now,
    runnerStartedAt: now,
    childPid: null,
    childPgid: null,
    childStartedAt: null,
  };

  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(paths.task, task);

  let runner;
  try {
    runner = spawn(process.execPath, [RUNNER, paths.dir], {
      cwd: paths.dir,
      detached: true,
      stdio: 'ignore',
      // PATH is already resolved in this process; hand it to the detached runner
      // so it (and every task it starts) skips its own login-shell spawn.
      env: { ...childEnv(), AGENT_BRIDGE_HOST_PATH: hostPath() },
    });
    runner.unref();
  } catch (error) {
    const failed = transitionTask(id, ['starting'], {
      status: 'failed',
      failureKind: 'cli_missing',
      error: `could not start the task runner: ${error.message}`,
      finishedAt: new Date().toISOString(),
    });
    log(`failed to start runner for ${id}: ${error.message}`);
    return {
      task_id: id,
      agent: agentId,
      status: failed?.status ?? 'failed',
      cwd: workCwd,
      mode,
      session_id: task.sessionId,
      command: task.command,
      error: failed?.error ?? error.message,
    };
  }

  // Compare-and-set: if the runner already wrote a terminal state, that state
  // wins. A stale "running" patch must never resurrect a finished task.
  const updated = transitionTask(id, ['starting'], {
    runnerPid: runner.pid ?? null,
    runnerStartedAt: new Date().toISOString(),
    status: 'running',
  });
  const current = updated ?? readTask(id) ?? task;

  log(`delegated ${id} -> ${agentId} (pid ${runner.pid}, cwd ${workCwd})`);

  return {
    task_id: id,
    agent: agentId,
    status: current.status,
    permission,
    cwd: workCwd,
    repo: repoCwd,
    worktree_path: worktreePath,
    mode,
    session_id: current.sessionId ?? task.sessionId,
    command: task.command,
    poll: `task_status {task_id:"${id}"} then task_result {task_id:"${id}"}`,
    runner_pid: current.runnerPid ?? runner.pid ?? null,
    ...(current.error ? { error: current.error } : {}),
  };
}

function toolDelegate(args = {}) {
  return createTask({
    agentId: args.agent,
    prompt: args.prompt,
    cwd: args.cwd,
    model: args.model,
    title: args.title,
    timeoutMs: args.timeout_ms,
    agentName: args.agent_name,
    extraArgs: args.extra_args,
    permission: args.permission,
    worktree: args.worktree === true,
    images: args.images,
    mode: 'run',
  });
}

function toolResume(args = {}) {
  const parent = readTaskOrThrow(args.task_id);
  const live = liveStatus(parent);
  // Check capability before session id: "this agent cannot resume at all" is a
  // more useful answer than "this particular task has no session id".
  if (!AGENTS[live.agent]?.resume) {
    throw new Error(`${live.agent} cannot resume sessions. ${AGENTS[live.agent]?.quirks ?? ''}`);
  }
  if (!live.sessionId) {
    throw new Error(
      `task ${args.task_id} has no captured session id, so it cannot be continued. ` +
        'Use delegate_task with full context instead.',
    );
  }
  return createTask({
    agentId: live.agent,
    prompt: args.prompt,
    cwd: live.cwd,
    model: args.model ?? live.model,
    title: args.title ?? `${live.title ?? live.id} (follow-up)`,
    // Follow-ups should behave like the parent unless explicitly overridden:
    // named agent, extra flags, timeout and permission all carry over.
    timeoutMs: args.timeout_ms ?? live.timeoutMs,
    agentName: args.agent_name ?? live.agentName ?? null,
    extraArgs: Array.isArray(args.extra_args) ? args.extra_args : live.extraArgs ?? [],
    permission: args.permission ?? live.permission ?? 'full',
    // Images are per-turn attachments; do not re-send the parent's.
    images: Array.isArray(args.images) ? args.images : [],
    mode: 'resume',
    sessionId: live.sessionId,
  });
}

function toolStatus(args = {}) {
  if (args.task_id) {
    const task = readTaskOrThrow(args.task_id);
    const live = liveStatus(task);
    const extra = {
      result_preview: null,
      stderr_tail: live.stderrTail ?? null,
    };
    if (live.status !== 'running' && live.status !== 'starting') {
      // Show the same end of the answer that task_result returns; the first
      // 800 chars are usually setup chatter, not the conclusion.
      const result = tailFile(taskPaths(live.id).result, { maxBytes: 1600 });
      if (result) extra.result_preview = result.slice(-800);
    }
    return { ...summarize(live), ...extra };
  }
  const limit = Math.min(Math.max(Math.floor(Number(args.limit) || 20), 1), 200);
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const tasks = listTasks({ limit, offset }).map((task) => summarize(liveStatus(task)));
  const corruptNote = corruptTaskNote();
  const note = [tasks.length ? null : 'No delegated tasks yet.', corruptNote]
    .filter(Boolean)
    .join(' ');
  return {
    count: tasks.length,
    offset,
    limit,
    tasks,
    note: note || undefined,
    corrupt_task_ids: corruptNote ? listCorruptTaskIds() : undefined,
  };
}

async function toolResult(args = {}, ctx = {}) {
  if (!args.task_id) throw new Error('task_id is required');
  const waitMs = Math.min(Math.max(Number(args.wait_ms) || 0, 0), 120000);
  const deadline = Date.now() + waitMs;

  let task = liveStatus(readTaskOrThrow(args.task_id));
  let running;
  let canceledByClient = false;
  for (;;) {
    running = task.status === 'running' || task.status === 'starting';
    if (!running || waitMs === 0 || Date.now() >= deadline) break;
    if (ctx.isCancelled?.()) {
      canceledByClient = true;
      break;
    }
    await sleep(Math.min(1000, Math.max(250, deadline - Date.now())));
    const stored = readTask(args.task_id);
    if (!stored) throw new Error(`no such task: ${args.task_id}`);
    task = liveStatus(stored);
  }

  const paths = taskPaths(task.id);
  let text = '';
  let fileBytes = 0;
  if (!running) {
    try {
      fileBytes = fs.statSync(paths.result).size;
    } catch {
      fileBytes = 0;
    }
    text = readTextFile(paths.result, { maxBytes: 4_000_000 });
    if (!text) {
      fileBytes = 0;
      text = tailFile(paths.stdout, { maxBytes: 20000 });
    }
  } else {
    text = tailFile(paths.stdout, { maxBytes: 4000, maxLines: 30 });
  }

  const full = args.full === true;
  const sizeLimited = !running && fileBytes > 4_000_000;
  const truncated = (!full && text.length > MAX_RESULT_CHARS) || sizeLimited;
  const body = !full && text.length > MAX_RESULT_CHARS ? text.slice(-MAX_RESULT_CHARS) : text;

  return {
    ...summarize(task),
    still_running: running,
    canceled_by_client: canceledByClient || undefined,
    result: body,
    truncated,
    result_chars: text.length,
    result_bytes_on_disk: fileBytes || null,
    hint: canceledByClient
      ? 'The wait was cancelled by the client (notifications/cancelled); the task is still running.'
      : running
      ? 'Still running. Call task_result again (wait_ms up to 120000) or task_log for live output.'
      : sizeLimited
        ? `The result file is ${fileBytes} bytes; only its last 4 MB is returned. Read result_file on the host (if the host filesystem is reachable) or use task_log.`
        : truncated
          ? `Showing the last ${MAX_RESULT_CHARS} characters. Pass full:true for the rest (up to 4 MB), or read result_file on the host if accessible.`
          : undefined,
  };
}

function toolLog(args = {}) {
  if (!args.task_id) throw new Error('task_id is required');
  const task = liveStatus(readTaskOrThrow(args.task_id));
  const paths = taskPaths(task.id);
  const lines = Math.min(Math.max(Number(args.tail_lines) || 80, 1), 2000);
  const stream = args.stream === 'stderr' ? 'stderr' : 'stdout';
  const file = stream === 'stderr' ? paths.stderr : paths.stdout;
  return {
    task_id: task.id,
    status: task.status,
    stream,
    file,
    text: tailFile(file, { maxBytes: 200000, maxLines: lines }),
  };
}

/**
 * Last-resort cancel escalation. The runner normally handles SIGTERM, sends
 * session/cancel, and kills its own child within ~4s. If it is wedged (event
 * loop blocked, unhandled crash, handler removed), the bridge must still be able
 * to finish the cancel instead of leaving the task running forever.
 */
function scheduleCancelEscalation(task) {
  const timer = setTimeout(() => {
    const fresh = readTask(task.id);
    if (!fresh || (fresh.status !== 'running' && fresh.status !== 'starting')) return;
    if (!runnerAlive(fresh)) {
      liveStatus(fresh);
      return;
    }
    reapOrphanGroup(fresh);
    try {
      process.kill(-fresh.runnerPid, 'SIGKILL');
    } catch {
      try {
        process.kill(fresh.runnerPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    const now = new Date().toISOString();
    withTaskLock(fresh.id, () => {
      const current = readTask(fresh.id);
      if (!current || (current.status !== 'running' && current.status !== 'starting')) return;
      try {
        writeJsonAtomic(taskPaths(fresh.id).task, {
          ...current,
          status: 'canceled',
          failureKind: 'canceled',
          error: 'canceled by user (runner did not exit after SIGTERM)',
          finishedAt: now,
          updatedAt: now,
        });
      } catch {
        // best effort
      }
    });
  }, 6000);
  timer.unref?.();
}

function toolCancel(args = {}) {
  if (!args.task_id) throw new Error('task_id is required');
  const task = liveStatus(readTaskOrThrow(args.task_id));
  if (task.status !== 'running' && task.status !== 'starting') {
    return { task_id: task.id, status: task.status, canceled: false, note: 'task already finished' };
  }

  // Only signal a process group when the recorded pid is still the runner we
  // started. A stale running record plus a recycled pid could otherwise kill
  // an unrelated process group.
  let signaled = false;
  let identityVerified = false;
  if (task.runnerPid) {
    identityVerified = runnerAlive(task);
    if (identityVerified) {
      try {
        process.kill(-task.runnerPid, 'SIGTERM');
        signaled = true;
      } catch {
        try {
          process.kill(task.runnerPid, 'SIGTERM');
          signaled = true;
        } catch {
          signaled = false;
        }
      }
    }
  }

  // Compare-then-write under the task lock: the runner may have written a
  // terminal state while we were signalling, and that must win over ours.
  // A normal cancel only records intent — no error field — so the runner's
  // final "canceled by user" is the only outcome the caller sees.
  const now = new Date().toISOString();
  const outcome = withTaskLock(task.id, () => {
    const fresh = readTask(task.id);
    if (!fresh || (fresh.status !== 'running' && fresh.status !== 'starting')) {
      return { finished: true, status: fresh?.status ?? 'canceled' };
    }
    const next = signaled
      ? { ...fresh, cancelRequestedAt: now, updatedAt: now }
      : {
          ...fresh,
          status: 'canceled',
          failureKind: 'canceled',
          error: 'canceled by user',
          finishedAt: now,
          updatedAt: now,
        };
    try {
      writeJsonAtomic(taskPaths(task.id).task, next);
    } catch {
      // best effort: the signal (if any) still ends the run
    }
    return { finished: false, status: next.status };
  });

  if (outcome.finished) {
    return {
      task_id: task.id,
      status: outcome.status,
      canceled: false,
      note: 'task finished before the cancel was recorded',
    };
  }

  if (signaled) scheduleCancelEscalation(task);

  return {
    task_id: task.id,
    status: signaled ? 'canceling' : 'canceled',
    signaled,
    identity_verified: identityVerified,
    note: signaled
      ? 'SIGTERM sent to the verified runner process group. Re-check with task_status in a moment.'
      : identityVerified
        ? 'The runner was alive but the signal failed; task marked canceled.'
        : 'No verified live runner process; task marked canceled without signalling.',
  };
}

/**
 * Remove a task's git worktree. Without `force`, a worktree with uncommitted
 * changes is left alone and reported — deleting user work silently would be a
 * nasty default for a retention tool.
 */
function removeTaskWorktree(task, force = false) {
  if (!task.worktreePath) return { removed: false, reason: 'no worktree' };
  if (task.repo) {
    try {
      execFileSync('git', [
        '-C', task.repo, 'worktree', 'remove',
        ...(force ? ['--force'] : []),
        task.worktreePath,
      ], {
        timeout: 15000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv(),
      });
      return { removed: true };
    } catch (error) {
      if (!force) {
        return {
          removed: false,
          reason: 'worktree has uncommitted changes or could not be removed; pass force_worktrees:true to delete it',
        };
      }
    }
  }
  // A force removal or a repo that is gone: remove the directory and repair
  // git's worktree metadata afterwards.
  try {
    fs.rmSync(task.worktreePath, { recursive: true, force: true });
  } catch {
    return { removed: false, reason: 'could not remove the worktree directory' };
  }
  if (task.repo) {
    try {
      execFileSync('git', ['-C', task.repo, 'worktree', 'prune'], {
        timeout: 5000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: childEnv(),
      });
    } catch {
      // best effort
    }
  }
  return { removed: true };
}

/**
 * Delete old task directories (and their worktrees/scratch dirs). Defaults to
 * a dry run: destructive cleanup should always be asked for explicitly.
 */
function toolCleanup(args = {}) {
  const requested = Number(args.older_than_days ?? 30);
  const days = Number.isFinite(requested)
    ? Math.min(3650, Math.max(0, Math.round(requested)))
    : 30;
  const dryRun = args.dry_run !== false;
  const removeWorktrees = args.remove_worktrees !== false;
  const forceWorktrees = args.force_worktrees === true;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;

  const matched = [];
  const skippedRunning = [];
  const skippedCorrupt = [];
  const skippedMissing = [];
  const skippedWorktrees = [];
  let worktreesRemoved = 0;
  let removed = 0;

  for (const id of listTaskIds()) {
    const task = readTask(id);
    if (!task) {
      if (fs.existsSync(taskPaths(id).task)) skippedCorrupt.push(id);
      else skippedMissing.push(id);
      continue;
    }
    const live = liveStatus(task);
    if (live.status === 'running' || live.status === 'starting') {
      skippedRunning.push(id);
      continue;
    }
    const created = Date.parse(live.createdAt ?? '');
    if (!Number.isFinite(created) || created >= cutoff) continue;

    if (live.worktreePath && !removeWorktrees) {
      skippedWorktrees.push({
        task_id: id,
        reason: 'remove_worktrees:false — worktree and task directory kept',
      });
      continue;
    }

    matched.push(live);
    if (dryRun) continue;

    if (removeWorktrees && live.worktreePath) {
      const result = removeTaskWorktree(live, forceWorktrees);
      if (!result.removed) {
        // Keep the task directory so the worktree remains linked and visible.
        skippedWorktrees.push({ task_id: id, reason: result.reason });
        continue;
      }
      worktreesRemoved += 1;
    }
    // The default scratch cwd lives outside the task dir; remove it only when
    // it is exactly the per-task scratch path (never a user directory).
    const scratch = path.join(WORK_DIR, id);
    if (live.cwd === scratch) {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    try {
      fs.rmSync(taskPaths(id).dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // best effort; the report shows what was actually removed
    }
  }

  return {
    dry_run: dryRun,
    older_than_days: days,
    cutoff: new Date(cutoff).toISOString(),
    matched: matched.length,
    removed,
    skipped_running: skippedRunning,
    skipped_corrupt: skippedCorrupt,
    skipped_missing_task_json: skippedMissing,
    skipped_worktrees: skippedWorktrees,
    worktrees_removed: worktreesRemoved,
    tasks: matched.slice(0, 100).map((task) => ({
      task_id: task.id,
      agent: task.agent,
      status: task.status,
      created_at: task.createdAt,
      worktree_path: task.worktreePath ?? null,
    })),
    note: dryRun
      ? 'Dry run: pass dry_run:false to delete these task directories. Dirty worktrees are kept unless force_worktrees:true.'
      : 'Completed task directories were deleted. Running tasks and dirty worktrees are never removed.',
  };
}

function toolUsageReport(args = {}) {
  reconcileRunningTasks();
  // Number(...) || 7 also maps 0/NaN to the default; then clamp to sane bounds.
  const days = Math.min(730, Math.max(1, Math.round(Number(args.days) || 7)));
  const granularity = args.granularity === 'week' ? 'week' : 'day';
  let agent = null;
  if (args.agent) {
    if (!AGENT_IDS.includes(args.agent)) {
      throw new Error(`unknown agent "${args.agent}". Available: ${AGENT_IDS.join(', ')}.`);
    }
    agent = args.agent;
  }
  const report = aggregateUsage({ days, granularity, agent });
  // aggregateUsage just read every task, so listCorruptTaskIds reflects this
  // scan. Surface unparseable files instead of silently dropping them.
  const corruptNote = corruptTaskNote();
  if (corruptNote) report.notes.push(corruptNote);
  return report;
}

// ---------------------------------------------------------------------------
// MCP plumbing
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'list_agents',
    description:
      `List the local agent CLIs available for delegation (${AGENT_IDS.join(', ')}) with binary discovery, wire protocol (ACP or exec), resume support, permission flags and guidance. Pass probe:true to also run --version and inspect local credential files.`,
    inputSchema: {
      type: 'object',
      properties: {
        probe: {
          type: 'boolean',
          description: 'Also probe versions and local auth state (slower, one subprocess per agent).',
        },
      },
    },
  },
  {
    name: 'delegate_task',
    description:
      'Delegate an independent job to a local agent CLI and return immediately with a task id. Runs detached on the user\'s machine in full-autonomy mode; the agent may edit files in `cwd`. Poll with task_status/task_result. Use for work that is self-contained and would otherwise block the main thread.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: AGENT_IDS, description: 'Which CLI to delegate to.' },
        prompt: {
          type: 'string',
          description:
            'The full task. These CLIs take no conversation history from this chat, so include all context, the goal, constraints and the expected output.',
        },
        cwd: {
          type: 'string',
          description:
            'Absolute path the agent works in (it can read/write files there). Defaults to a per-task scratch dir under the work root.',
        },
        model: { type: 'string', description: 'Optional model override for this run.' },
        title: { type: 'string', description: 'Short label for listings.' },
        agent_name: {
          type: 'string',
          description: 'Named agent where supported: Claude Code (exec), Antigravity (ACP and exec), and OpenCode (exec fallback).',
        },
        permission: {
          type: 'string',
          enum: ['full', 'read-only'],
          description:
            'full (default) = unattended full autonomy. read-only asks the CLI for its read-only sandbox/mode; it fails rather than silently running full-access if the agent cannot enforce it.',
        },
        worktree: {
          type: 'boolean',
          description:
            'Create an isolated git worktree from cwd and run the agent there. Requires cwd inside a git repository; the worktree is left for you to inspect/integrate.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Absolute paths to png/jpg/webp/gif images to attach (max 20 MB each). Codex uses --image; ACP agents send image content blocks when their promptCapabilities allow it.',
        },
        timeout_ms: {
          type: 'number',
          description: 'Kill the run after this many ms. 0 or omitted means no limit.',
        },
        extra_args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Extra CLI flags appended verbatim (escape hatch; prefer the typed options).',
        },
      },
      required: ['agent', 'prompt'],
    },
  },
  {
    name: 'task_status',
    description:
      'Get the status of one delegated task, or list recent tasks (newest first) when task_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        limit: { type: 'number', description: 'Page size for the list (default 20, max 200).' },
        offset: { type: 'number', description: 'Skip this many tasks (default 0).' },
      },
    },
  },
  {
    name: 'task_result',
    description:
      'Fetch a task\'s final answer. Waits up to wait_ms for a running task before returning. Results over 12000 chars return the tail unless full:true; the on-disk result is capped at 4 MB per response.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        wait_ms: {
          type: 'number',
          description: 'Block up to this many ms for completion (max 120000). 0 returns immediately.',
        },
        full: { type: 'boolean', description: 'Return the entire result (up to 4 MB) instead of the tail.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'task_log',
    description: 'Tail the live stdout or stderr log of a task (progress, tool calls, errors).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        stream: { type: 'string', enum: ['stdout', 'stderr'], description: 'Defaults to stdout.' },
        tail_lines: { type: 'number', description: 'Number of trailing lines (default 80).' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'resume_task',
    description:
      `Continue a finished task in the same agent session with a follow-up prompt. Creates a NEW task id linked to the same CLI session. Supported by every bundled agent (${AGENT_IDS.join(', ')}): ACP agents resume over session/load|session/resume, codex over 'codex exec resume' (with a full-access sandbox override), claude over --resume. ACP handshake failures fall back to exec only for fresh tasks — resume tasks never fall back, and dsh requires ACP to resume a session.`,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The task whose session should be continued.' },
        prompt: { type: 'string', description: 'The follow-up instruction.' },
        model: { type: 'string' },
        title: { type: 'string' },
        agent_name: {
          type: 'string',
          description: 'Named agent override; defaults to the parent task\'s agent_name.',
        },
        permission: {
          type: 'string',
          enum: ['full', 'read-only'],
          description: 'Permission override; defaults to the parent task\'s permission.',
        },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute image paths for this follow-up turn (not inherited from the parent).',
        },
        timeout_ms: { type: 'number' },
        extra_args: { type: 'array', items: { type: 'string' } },
      },
      required: ['task_id', 'prompt'],
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a running task by signalling its runner process group.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
    },
  },
  {
    name: 'usage_report',
    description:
      'Aggregate delegated-task history by agent and day/week: task counts, success/failure by kind, duration, and token usage leniently normalized across vendors. Context-window occupancy is reported separately as `context` and is not billing tokens. This is local task history, not vendor quota. Defaults to the last 7 days; adjust with days/granularity/agent.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'number',
          description: 'Look back this many days (default 7, max 730).',
        },
        granularity: {
          type: 'string',
          enum: ['day', 'week'],
          description: 'Bucket size (default day; weeks are ISO weeks).',
        },
        agent: {
          type: 'string',
          enum: AGENT_IDS,
          description: 'Only include this agent.',
        },
      },
    },
  },
  {
    name: 'cleanup_tasks',
    description:
      'Delete finished task directories older than a cutoff, including their git worktrees and per-task scratch dirs. Dry-run by default. Running tasks and corrupt task.json files are never removed. This is the retention/GC path for ~/.agent-bridge.',
    inputSchema: {
      type: 'object',
      properties: {
        older_than_days: {
          type: 'number',
          description: 'Remove finished tasks older than this many days (default 30).',
        },
        dry_run: {
          type: 'boolean',
          description: 'Default true: only report what would be removed. Pass false to delete.',
        },
        remove_worktrees: {
          type: 'boolean',
          description:
            'Process tasks that have a worktree (default true). Tasks with worktrees are skipped when false.',
        },
        force_worktrees: {
          type: 'boolean',
          description:
            'Delete dirty worktrees with uncommitted changes. Default false: such tasks are kept and reported.',
        },
      },
    },
  },
];

const HANDLERS = {
  list_agents: toolListAgents,
  delegate_task: toolDelegate,
  task_status: toolStatus,
  task_result: toolResult,
  task_log: toolLog,
  resume_task: toolResume,
  cancel_task: toolCancel,
  usage_report: toolUsageReport,
  cleanup_tasks: toolCleanup,
};

// MCP clients use notifications/cancelled to abort a long tool call (most
// usefully task_result's wait_ms loop). Only track ids that are actually in
// flight so a stray notification cannot leak memory.
const activeRequests = new Set();
const canceledRequests = new Set();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(message) {
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          // This server implements the 2024-11-05 stdio/tool surface. Echoing
          // an arbitrary client version would claim support we do not have.
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agent-bridge', version: VERSION },
          instructions:
            'Delegates work to local agent CLIs installed on this machine. Use list_agents first to see what is available. ' +
            'delegate_task returns immediately with a task id; poll task_result (wait_ms) rather than re-delegating. ' +
            'Runs default to full autonomy; pass permission:"read-only" when the worker must not modify files, and worktree:true to isolate parallel edits. ' +
            'usage_report aggregates task history per agent (tasks, failure kinds, duration, tokens) — check it before spreading a batch across vendors. ' +
            'recent_usage on list_agents is local history, not vendor quota.',
        });

      case 'notifications/initialized':
      case 'initialized':
        return undefined;

      case 'notifications/cancelled':
      case 'notifications/canceled': {
        if (
          params?.requestId !== undefined &&
          params?.requestId !== null &&
          activeRequests.has(params.requestId)
        ) {
          canceledRequests.add(params.requestId);
        }
        return undefined;
      }

      case 'ping':
        return reply(id, {});

      case 'tools/list':
        return reply(id, { tools: TOOLS });

      case 'tools/call': {
        const name = params?.name;
        if (!Object.hasOwn(HANDLERS, name)) {
          return replyError(id, -32602, `unknown tool: ${name}`);
        }
        const ctx = {
          requestId: id,
          isCancelled: () => canceledRequests.has(id),
        };
        activeRequests.add(id);
        try {
          const payload = await HANDLERS[name](params?.arguments ?? {}, ctx);
          return reply(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          });
        } catch (error) {
          // Tool-level failures are reported in-band so the model can react.
          return reply(id, {
            content: [{ type: 'text', text: `Error: ${error.message}` }],
            isError: true,
          });
        } finally {
          activeRequests.delete(id);
          canceledRequests.delete(id);
        }
      }

      default:
        if (isNotification) return undefined;
        return replyError(id, -32601, `method not found: ${method}`);
    }
  } catch (error) {
    if (!isNotification) replyError(id, -32603, error.message);
    return undefined;
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      replyError(null, -32700, `parse error: ${error.message}`);
      continue;
    }
    handle(message).catch((error) => log(`handler failed: ${error.stack ?? error.message}`));
  }
});

process.stdin.on('end', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

// Optional automatic retention: only when explicitly configured. The default
// keeps history forever; cleanup_tasks is the explicit path.
const retentionDays = Number(process.env.AGENT_BRIDGE_RETENTION_DAYS);
if (Number.isFinite(retentionDays) && retentionDays > 0) {
  const timer = setTimeout(() => {
    try {
      // Automatic retention never touches worktree tasks; removing a dirty
      // worktree would be destructive without an explicit user action.
      const result = toolCleanup({
        older_than_days: retentionDays,
        dry_run: false,
        remove_worktrees: false,
      });
      if (result.removed) log(`retention: removed ${result.removed} task(s) older than ${retentionDays}d`);
    } catch (error) {
      log(`retention cleanup failed: ${error.message}`);
    }
  }, 1500);
  timer.unref?.();
}

log(`ready (v${VERSION}) work=${WORK_DIR} tools=${TOOLS.length}`);
