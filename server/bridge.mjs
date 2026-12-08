#!/usr/bin/env node
// agent-bridge — MCP server (stdio, newline-delimited JSON-RPC).
//
// Runs on the user's machine so any connected MCP host can delegate to locally
// installed agent CLIs. It hands each job to a detached runner and reports
// progress from the task store, so delegation survives host restarts.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { AGENTS, AGENT_IDS, buildAcpLaunch, getAgent } from './adapters.mjs';
import { childEnv, expandHome, hostPath, isGitRepo, which } from './lib/paths.mjs';
import { primeProxy, proxyInfo } from './lib/proxy.mjs';
import {
  WORK_DIR,
  ensureDirs,
  listCorruptTaskIds,
  listTasks,
  newTaskId,
  readTask,
  readTextFile,
  tailFile,
  taskPaths,
  updateTask,
  withTaskLock,
  writeJsonAtomic,
} from './lib/store.mjs';
import { aggregateUsage, quotaHints } from './lib/usage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'runner.mjs');
const VERSION = '0.7.0';
const MAX_RESULT_CHARS = 12000;
const PROBE_TIMEOUT_MS = 5000;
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

// Proxy URLs may embed credentials (`http://user:pass@host:port`). list_agents
// is shown to the model and copied into logs, so strip the userinfo while
// keeping the endpoint and the source that explains where it came from.
function redactProxyText(value) {
  if (value == null) return null;
  return String(value).replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1');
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
  if (task.runnerPid && isAlive(task.runnerPid)) return task;
  // Runner vanished without writing a terminal state (host reboot, app kill).
  // Compare-then-write under the task lock: the runner may have finished
  // between our read and this write, and a stale "running" read must not
  // clobber that terminal state.
  return withTaskLock(task.id, () => {
    const fresh = readTask(task.id);
    if (!fresh) return task;
    if (fresh.status !== 'running' && fresh.status !== 'starting') return fresh;
    if (fresh.runnerPid && isAlive(fresh.runnerPid)) return fresh;
    const reconciled = {
      ...fresh,
      status: 'interrupted',
      error:
        fresh.error ??
        'the runner process is gone and left no final state (host restart or forced kill)',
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
    status: task.status,
    exit_code: task.exitCode ?? null,
    session_id: task.sessionId ?? null,
    stop_reason: task.stopReason ?? null,
    usage: task.usage ?? null,
    cwd: task.cwd,
    created_at: task.createdAt,
    finished_at: task.finishedAt ?? null,
    duration_ms: task.durationMs ?? null,
    error: task.error ?? null,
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

// ---------------------------------------------------------------------------
// tool implementations
// ---------------------------------------------------------------------------

async function toolListAgents(args = {}) {
  const probe = args.probe === true;
  // Recent-history quota hints (last 7 days) straight from the task store.
  const hints = quotaHints({ days: 7 });
  const agents = AGENT_IDS.map((id) => {
    const agent = AGENTS[id];
    const binPath = which(agent.bin);
    const hint = hints[id] ?? null;
    return {
      agent: id,
      label: agent.label,
      available: Boolean(binPath),
      binary: binPath,
      protocol: agent.protocol ?? 'exec',
      resume_supported: agent.resume,
      permissions: agent.permissions,
      strengths: agent.strengths,
      quirks: agent.quirks,
      docs: agent.docs,
      quota_hint: {
        window_days: 7,
        tasks: hint?.tasks ?? 0,
        succeeded: hint?.succeeded ?? 0,
        failed: hint?.failed ?? 0,
        failure_rate: hint?.failure_rate ?? null,
        usage: hint?.usage ?? null,
        // Zero-task agents need no prose; the numbers above already say it.
        hint: hint?.tasks ? (hint.hint ?? null) : null,
      },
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
      ? 'Version and auth probes ran. Auth heuristics only inspect local credential files/env; run a small task to confirm. quota_hint summarizes the last 7 days of task history (usage_report for the full breakdown).'
      : 'Pass probe:true to also check --version and local auth files (slower). quota_hint summarizes the last 7 days of task history (usage_report for the full breakdown).',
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
  mode = 'run',
  sessionId = null,
}) {
  const agent = getAgent(agentId);
  if (!prompt || !String(prompt).trim()) throw new Error('prompt must be a non-empty string');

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

  const binPath = which(agent.bin);
  if (!binPath) {
    throw new Error(
      `"${agent.bin}" was not found on PATH. Install it, or make sure its directory is on the login shell PATH ` +
        `(checked ${hostPath().split(':').length} directories). Use list_agents to inspect discovery.`,
    );
  }

  const id = newTaskId();
  const paths = taskPaths(id);
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });

  let workCwd;
  if (cwd) {
    workCwd = path.resolve(expandHome(String(cwd)));
    let stat;
    try {
      stat = fs.statSync(workCwd);
    } catch {
      throw new Error(`cwd does not exist: ${workCwd}`);
    }
    if (!stat.isDirectory()) throw new Error(`cwd is not a directory: ${workCwd}`);
  } else {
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
    inGitRepo,
    sessionId,
  };

  // ACP resumes pass the session id separately. Only fresh ACP tasks can
  // fall back to the stored exec command.
  const built = mode === 'resume' && protocol === 'exec' ? agent.buildResume(ctx) : agent.buildRun(ctx);
  const acpArgs =
    protocol === 'acp' && agent.acp
      ? buildAcpLaunch(agent, { agentName: ctx.agentName, extraArgs: ctx.extraArgs })
      : null;

  const timeout = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 0;

  const task = {
    id,
    agent: agentId,
    title: title ? String(title).slice(0, 200) : null,
    prompt: ctx.prompt,
    mode,
    protocol,
    cwd: workCwd,
    model: ctx.model,
    binPath,
    args: built.args,
    acpArgs,
    envExtra: built.env ?? {},
    command: commandLine(binPath, acpArgs ?? built.args),
    timeoutMs: timeout,
    resultFile: paths.result,
    sessionId: mode === 'resume' ? sessionId : null,
    status: 'starting',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  writeJsonAtomic(paths.task, task);

  const runner = spawn(process.execPath, [RUNNER, paths.dir], {
    cwd: paths.dir,
    detached: true,
    stdio: 'ignore',
    // PATH is already resolved in this process; hand it to the detached runner
    // so it (and every task it starts) skips its own login-shell spawn.
    env: { ...childEnv(), AGENT_BRIDGE_HOST_PATH: hostPath() },
  });
  runner.unref();

  const updated = updateTask(id, { runnerPid: runner.pid ?? null, status: 'running' });

  log(`delegated ${id} -> ${agentId} (pid ${runner.pid}, cwd ${workCwd})`);

  return {
    task_id: id,
    agent: agentId,
    status: 'running',
    cwd: workCwd,
    mode,
    session_id: task.sessionId,
    command: task.command,
    poll: `task_status {task_id:"${id}"} then task_result {task_id:"${id}"}`,
    runner_pid: updated?.runnerPid ?? runner.pid ?? null,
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
    timeoutMs: args.timeout_ms,
    extraArgs: args.extra_args,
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
  const tasks = listTasks({ limit: 20 }).map((task) => summarize(liveStatus(task)));
  const corruptNote = corruptTaskNote();
  const note = [tasks.length ? null : 'No delegated tasks yet.', corruptNote]
    .filter(Boolean)
    .join(' ');
  return {
    count: tasks.length,
    tasks,
    note: note || undefined,
    corrupt_task_ids: corruptNote ? listCorruptTaskIds() : undefined,
  };
}

async function toolResult(args = {}) {
  if (!args.task_id) throw new Error('task_id is required');
  const waitMs = Math.min(Math.max(Number(args.wait_ms) || 0, 0), 120000);
  const deadline = Date.now() + waitMs;

  let task = liveStatus(readTaskOrThrow(args.task_id));
  let running;
  for (;;) {
    running = task.status === 'running' || task.status === 'starting';
    if (!running || waitMs === 0 || Date.now() >= deadline) break;
    await sleep(Math.min(1000, Math.max(250, deadline - Date.now())));
    const stored = readTask(args.task_id);
    if (!stored) throw new Error(`no such task: ${args.task_id}`);
    task = liveStatus(stored);
  }

  const paths = taskPaths(task.id);
  let text = '';
  if (!running) {
    text = readTextFile(paths.result, { maxBytes: 4_000_000 });
    if (!text) text = tailFile(paths.stdout, { maxBytes: 20000 });
  } else {
    text = tailFile(paths.stdout, { maxBytes: 4000, maxLines: 30 });
  }

  const full = args.full === true;
  const truncated = !full && text.length > MAX_RESULT_CHARS;
  const body = truncated ? text.slice(-MAX_RESULT_CHARS) : text;

  return {
    ...summarize(task),
    still_running: running,
    result: body,
    truncated,
    result_chars: text.length,
    hint: running
      ? 'Still running. Call task_result again (wait_ms up to 120000) or task_log for live output.'
      : truncated
        ? `Showing the last ${MAX_RESULT_CHARS} characters. Read ${paths.result} for the full text, or pass full:true.`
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

function toolCancel(args = {}) {
  if (!args.task_id) throw new Error('task_id is required');
  const task = readTaskOrThrow(args.task_id);
  if (task.status !== 'running' && task.status !== 'starting') {
    return { task_id: task.id, status: task.status, canceled: false, note: 'task already finished' };
  }

  let signaled = false;
  if (task.runnerPid) {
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

  return {
    task_id: task.id,
    status: signaled ? 'canceling' : 'canceled',
    signaled,
    note: signaled
      ? 'SIGTERM sent to the runner process group. Re-check with task_status in a moment.'
      : 'No live runner process; task marked canceled.',
  };
}

function toolUsageReport(args = {}) {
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
      'Get the status of one delegated task, or list the 20 most recent tasks when task_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
    },
  },
  {
    name: 'task_result',
    description:
      'Fetch a task\'s final answer. Waits up to wait_ms for a running task before returning. Long results are truncated to the last 12000 chars unless full:true.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        wait_ms: {
          type: 'number',
          description: 'Block up to this many ms for completion (max 120000). 0 returns immediately.',
        },
        full: { type: 'boolean', description: 'Return the entire result instead of the tail.' },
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
      'Aggregate delegated-task history by agent and day/week: task counts, success/failure, duration, and token usage leniently normalized across vendors (input/output/total; per-vendor shapes like codex turn.completed or ACP usage_update all map onto the same fields). Defaults to the last 7 days; adjust with days/granularity/agent. The same data backs the quota_hint on each list_agents entry.',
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
};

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
          protocolVersion: params?.protocolVersion ?? '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agent-bridge', version: VERSION },
          instructions:
            'Delegates work to local agent CLIs installed on this machine. Use list_agents first to see what is available. ' +
            'delegate_task returns immediately with a task id; poll task_result (wait_ms) rather than re-delegating. ' +
            'Every run is unattended and full-autonomy: agents can write files in the cwd you give them. ' +
            'usage_report aggregates task history per agent (tasks, success rate, duration, tokens) — check it before spreading a batch across vendors.',
        });

      case 'notifications/initialized':
      case 'initialized':
        return undefined;

      case 'ping':
        return reply(id, {});

      case 'tools/list':
        return reply(id, { tools: TOOLS });

      case 'tools/call': {
        const name = params?.name;
        if (!Object.hasOwn(HANDLERS, name)) {
          return replyError(id, -32602, `unknown tool: ${name}`);
        }
        try {
          const payload = await HANDLERS[name](params?.arguments ?? {});
          return reply(id, {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          });
        } catch (error) {
          // Tool-level failures are reported in-band so the model can react.
          return reply(id, {
            content: [{ type: 'text', text: `Error: ${error.message}` }],
            isError: true,
          });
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

log(`ready (v${VERSION}) work=${WORK_DIR} tools=${TOOLS.length}`);
