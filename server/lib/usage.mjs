// Task-history aggregation for usage_report and the list_agents quota hints.
//
// Token usage shapes differ per vendor and per wire protocol — codex exec
// reports `turn.completed {input_tokens, cached_input_tokens, output_tokens}`,
// ACP agents send `usage_update` notifications whose field naming varies
// (snake_case or camelCase, some with only a total), exec fallbacks may embed
// usage in their terminal JSON event. The normalizer is deliberately lenient:
// it picks input/output/total from the common aliases and derives total as
// input + output when the vendor doesn't send one. task.json always stores the
// raw vendor shape; normalization happens here, at report time.

import { listTaskIds, readTask } from './store.mjs';

// Reliability accounting: these terminal statuses count as failures. `canceled`
// is user-initiated and `succeeded` is success; both are excluded.
const FAILURE_STATUSES = new Set(['failed', 'timeout', 'interrupted']);

function pickNumber(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

/** Leniently normalize any vendor usage shape into {input, output, total}. */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = pickNumber(raw, [
    'input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens', 'input', 'input_token_count',
  ]);
  const output = pickNumber(raw, [
    'output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens',
    'output', 'output_token_count', 'generated_tokens',
  ]);
  const total = pickNumber(raw, ['total_tokens', 'totalTokens', 'total', 'tokens_total']);
  // Last resort: ACP vendors (kimi among them) send a usage_update carrying only
  // the context-window occupancy — {used, size}. It is not a billing figure, but
  // it is the only token-ish magnitude those vendors report, so it becomes the
  // total when nothing better exists.
  const contextUsed = pickNumber(raw, ['used', 'tokens_used', 'context_used']);
  const usage = {};
  if (input !== null) usage.input = input;
  if (output !== null) usage.output = output;
  if (total !== null) usage.total = total;
  else if (input !== null || output !== null) usage.total = (input ?? 0) + (output ?? 0);
  else if (contextUsed !== null) usage.total = contextUsed;
  return Object.keys(usage).length ? usage : null;
}

// Task ids created by newTaskId() embed a UTC creation stamp:
//   t_YYYYMMDDHHMMSS_<hex>
// Seeded/legacy ids (t_usagefix_mid, t_legacy_no_ts, ...) do not, and must
// always be read: their task.json is the only source of truth for their age.
const TASK_ID_STAMP = /^t_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})_/;

/** UTC creation time encoded in a task id, or null for seeded/legacy ids. */
export function taskIdTimestamp(id) {
  const match = TASK_ID_STAMP.exec(String(id ?? ''));
  if (!match) return null;
  const [y, mo, d, h, mi, s] = match.slice(1).map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  // Reject overflowed fields (month 13, day 32, ...) instead of silently
  // normalizing an id that was never produced by newTaskId().
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== mo - 1 ||
    parsed.getUTCDate() !== d ||
    parsed.getUTCHours() !== h ||
    parsed.getUTCMinutes() !== mi ||
    parsed.getUTCSeconds() !== s
  ) {
    return null;
  }
  return ms;
}

/**
 * True when a stamped task id is older than `cutoffMs`. Ids without a stamp
 * return false so seeded/legacy tasks are never skipped by the fast path.
 */
export function taskIdTooOld(id, cutoffMs) {
  const stamp = taskIdTimestamp(id);
  return stamp !== null && stamp < cutoffMs;
}

function startOfLocalDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function localDayKey(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** ISO-8601 week label (e.g. "2026-W48"), computed from the local date. */
function isoWeekKey(ms) {
  const d = new Date(ms);
  // Thursday of this week determines the ISO week number and year.
  const thursday = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  thursday.setUTCDate(thursday.getUTCDate() - ((thursday.getUTCDay() + 6) % 7) + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);
  const week = 1 + Math.round((thursday - firstThursday) / (7 * 24 * 3600 * 1000));
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function addUsage(target, usage) {
  for (const key of ['input', 'output', 'total']) {
    const value = usage?.[key];
    if (typeof value === 'number') target[key] = (target[key] ?? 0) + value;
  }
}

function emptyBucket(key) {
  return { bucket: key, tasks: 0, succeeded: 0, failed: 0, duration_ms: 0, usage: {} };
}

function newAgentEntry(agent) {
  return {
    agent,
    tasks: 0,
    by_status: {},
    succeeded: 0,
    failed: 0,
    terminal: 0,
    failure_rate: null,
    duration_ms: 0,
    duration_tasks: 0,
    avg_duration_ms: null,
    usage: {},
    usage_tasks: 0,
    tasks_missing_usage: 0,
    buckets: new Map(),
  };
}

function finalizeAgent(entry) {
  if (entry.terminal > 0) {
    entry.failure_rate = Math.round((entry.failed / entry.terminal) * 1000) / 1000;
  }
  if (entry.duration_tasks > 0) {
    entry.avg_duration_ms = Math.round(entry.duration_ms / entry.duration_tasks);
  }
  const buckets = [...entry.buckets.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
  return { ...entry, buckets };
}

/**
 * Aggregate the task history under AGENT_BRIDGE_HOME.
 *
 * Returns { window, totals, agents[], notes[] } — `agents` sorted by task
 * count descending, each with per-bucket breakdowns (day = local date,
 * week = ISO week).
 */
export function aggregateUsage({ days = 7, granularity = 'day', agent = null, now = Date.now() } = {}) {
  const dayMs = 24 * 3600 * 1000;
  const from = startOfLocalDay(now - (days - 1) * dayMs);
  const bucketKey = granularity === 'week' ? isoWeekKey : localDayKey;

  const byAgent = new Map();
  let totalTasks = 0;
  const totalByStatus = {};

  // The id encodes the UTC creation time, so tasks older than the window can be
  // skipped without reading task.json (which carries the full prompt). Keep a
  // one-day margin: the window start is local-midnight based, while the id stamp
  // is UTC, and no task older than this margin can still fall inside the window.
  const idCutoff = from - dayMs;

  for (const id of listTaskIds()) {
    if (taskIdTooOld(id, idCutoff)) continue;
    const task = readTask(id);
    const created = Date.parse(task?.createdAt ?? '');
    if (!task || !Number.isFinite(created) || created < from) continue;
    if (agent && task.agent !== agent) continue;

    let entry = byAgent.get(task.agent);
    if (!entry) {
      entry = newAgentEntry(task.agent);
      byAgent.set(task.agent, entry);
    }
    const status = task.status ?? 'unknown';

    entry.tasks += 1;
    entry.by_status[status] = (entry.by_status[status] ?? 0) + 1;
    if (status === 'succeeded') entry.succeeded += 1;
    if (FAILURE_STATUSES.has(status)) entry.failed += 1;
    if (status !== 'running' && status !== 'starting') entry.terminal += 1;
    if (typeof task.durationMs === 'number' && Number.isFinite(task.durationMs)) {
      entry.duration_ms += task.durationMs;
      entry.duration_tasks += 1;
    }

    const usage = normalizeUsage(task.usage);
    if (usage) {
      addUsage(entry.usage, usage);
      entry.usage_tasks += 1;
    } else {
      entry.tasks_missing_usage += 1;
    }

    const key = bucketKey(created);
    let bucket = entry.buckets.get(key);
    if (!bucket) {
      bucket = emptyBucket(key);
      entry.buckets.set(key, bucket);
    }
    bucket.tasks += 1;
    if (status === 'succeeded') bucket.succeeded += 1;
    if (FAILURE_STATUSES.has(status)) bucket.failed += 1;
    if (typeof task.durationMs === 'number' && Number.isFinite(task.durationMs)) {
      bucket.duration_ms += task.durationMs;
    }
    if (usage) addUsage(bucket.usage, usage);

    totalTasks += 1;
    totalByStatus[status] = (totalByStatus[status] ?? 0) + 1;
  }

  const agents = [...byAgent.values()].map(finalizeAgent)
    .sort((a, b) => b.tasks - a.tasks || a.agent.localeCompare(b.agent));

  const totals = agents.reduce(
    (acc, entry) => {
      acc.tasks += entry.tasks;
      acc.succeeded += entry.succeeded;
      acc.failed += entry.failed;
      acc.duration_ms += entry.duration_ms;
      addUsage(acc.usage, entry.usage);
      for (const [status, count] of Object.entries(entry.by_status)) {
        acc.by_status[status] = (acc.by_status[status] ?? 0) + count;
      }
      return acc;
    },
    { tasks: 0, succeeded: 0, failed: 0, duration_ms: 0, usage: {}, by_status: {} },
  );

  const notes = [];
  const missing = agents.reduce((sum, entry) => sum + entry.tasks_missing_usage, 0);
  if (missing > 0) {
    notes.push(
      `${missing} task(s) in the window carry no usage data (runs before usage capture, ` +
        'vendors that did not report tokens, or tasks killed mid-run); usage sums cover only the rest.',
    );
  }
  if (agent) notes.push(`Filtered to agent "${agent}".`);

  return {
    window: {
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      days,
      granularity,
      agent: agent ?? 'all',
    },
    totals,
    agents,
    notes,
  };
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** One short human-readable line per agent; always present when it has tasks. */
function hintLine({ tasks, terminal, failed, failure_rate, usage }) {
  if (!tasks) return 'no tasks in the last 7 days';
  const parts = [`${tasks} task${tasks === 1 ? '' : 's'} in 7d`];
  if (terminal > 0) parts.push(`${Math.round((failure_rate ?? 0) * 100)}% failed`);
  const total = usage?.total ?? 0;
  if (total > 0) parts.push(`${fmtTokens(total)} tokens`);
  let line = parts.join(', ');
  if (terminal >= 2 && (failure_rate ?? 0) >= 0.34) line += ' — high failure rate, prefer another lane';
  else if (total >= 2_000_000) line += ' — heavy usage, spread load';
  return line;
}

/**
 * Per-agent quota hints over the recent window, for list_agents.
 * Returns { <agentId>: { tasks, succeeded, failed, failure_rate, usage, hint } }.
 */
export function quotaHints({ days = 7, now = Date.now() } = {}) {
  const { agents } = aggregateUsage({ days, now });
  const hints = {};
  for (const entry of agents) {
    hints[entry.agent] = {
      tasks: entry.tasks,
      succeeded: entry.succeeded,
      failed: entry.failed,
      failure_rate: entry.failure_rate,
      usage: Object.keys(entry.usage).length ? entry.usage : null,
      hint: hintLine({
        tasks: entry.tasks,
        terminal: entry.terminal,
        failed: entry.failed,
        failure_rate: entry.failure_rate ?? 0,
        usage: entry.usage,
      }),
    };
  }
  return hints;
}
