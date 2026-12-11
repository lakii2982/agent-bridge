// Failure classification.
//
// The orchestration playbook ("fail over, don't retry") only works if the host
// can tell *why* a task failed. Vendor CLIs report failures as free text on
// stderr or as exit codes, so this module maps the common shapes onto a small,
// stable vocabulary stored in task.json as `failure_kind`.
//
// Kinds:
//   canceled | timeout | auth | rate_limit | quota | network | model |
//   capability | protocol | cli_missing | parse | interrupted | signal |
//   exit | unknown
//
// `quota` and `rate_limit` are kept apart on purpose: one usually means "wait
// for the window", the other "you are going too fast". Both suggest switching
// lanes, but the retry policy differs.

const RULES = [
  // A missing/unstartable binary is the most actionable failure.
  ['cli_missing', /(not found on PATH|failed to start .*|spawn .*ENOENT|ENOENT)/i],
  // Auth before quota: "no credentials" is not a quota problem.
  ['auth', /(not logged in|please run \/login|authenticat|credential|unauthori[sz]ed|\b401\b|\b403\b|api[ _-]?key|AUTH_REQUIRED|no_credential)/i],
  ['rate_limit', /(rate[ _-]?limit|\b429\b|too many requests|requests per (minute|second))/i],
  ['quota', /(insufficient[ _-]?quota|quota (exceeded|exhausted|limit)|usage limit|credit balance|out of credit|billing)/i],
  ['model', /((invalid|unknown|unsupported|not found|no such).{0,20}model|model.{0,30}(not found|invalid|unsupported|unknown|not offered|not available|does not offer))/i],
  ['capability', /(does not support|does not advertise|not offered|cannot enforce|no enforceable|no read-only|requires session mode)/i],
  ['network', /(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|connection (refused|reset)|network (error|unreachable)|proxy|TLS|certificate|timed? ?out)/i],
  ['protocol', /(ACP (handshake|server)|handshake failed|protocol error|invalid (json|response)|json.?rpc)/i],
  ['parse', /(failed to parse|could not parse|unexpected token|invalid json)/i],
];

/**
 * Classify a terminal (non-success) task failure.
 *
 * @param {object} input
 * @param {string} [input.status]   terminal status
 * @param {string} [input.error]    task error message
 * @param {string} [input.stderr]   stderr tail from the CLI
 * @param {number|null} [input.exitCode]
 * @param {string|null} [input.signal]
 * @returns {string|null} a kind, or null for succeeded/running tasks
 */
export function classifyFailure({ status, error = '', stderr = '', exitCode = null, signal = null } = {}) {
  if (status === 'succeeded' || status === 'running' || status === 'starting') return null;
  if (status === 'canceled') return 'canceled';
  if (status === 'timeout') return 'timeout';
  if (status === 'interrupted') return 'interrupted';

  const text = `${error ?? ''}\n${stderr ?? ''}`;
  for (const [kind, pattern] of RULES) {
    if (pattern.test(text)) return kind;
  }
  if (signal) return 'signal';
  if (exitCode !== null && exitCode !== 0) return 'exit';
  return 'unknown';
}
