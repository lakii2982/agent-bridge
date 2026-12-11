// Per-CLI adapters.
//
// One object per agent CLI. `protocol` picks the wire:
//
//   'acp'  — the CLI speaks the Agent Client Protocol natively; `acp.args`
//            launches its stdio server and server/lib/acp.mjs drives the
//            session. Fresh tasks fall back to the exec adapter on handshake
//            failure.
//   'exec' — one-shot headless invocation using the vendor's non-interactive
//            mode (Codex and Claude Code).
//
// Everything here was written against the vendors' published headless/ACP
// documentation — see `docs` — and re-verified live by doctor.
//
// Permission handling is deliberately "full autonomy": these are unattended
// runs. Over ACP the bridge auto-approves every session/request_permission;
// per-CLI extras (launch flags, session modes) are noted in `permissions`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { textOf } from './lib/acp.mjs';

function tryJson(line) {
  const trimmed = line.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function authFileExists(candidates) {
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

export const AGENTS = {
  codex: {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    bin: 'codex',
    docs: 'https://developers.openai.com/codex/non-interactive',
    resume: true,
    protocol: 'exec',
    readOnly: { exec: true, acpMode: null },
    imageSupport: 'exec-flag',
    imageArg: '--image',
    strengths:
      'Strongest at surgical code changes and repo-wide refactors; writes a clean final message and reports token usage.',
    permissions:
      '--sandbox danger-full-access for full runs; --sandbox read-only for permission:"read-only". Note --full-auto was removed upstream; the sandbox flag replaces it.',
    quirks:
      'No native ACP entry (only an experimental app-server); stays on the official `codex exec --json` headless protocol. Refuses to run outside a git repository unless --skip-git-repo-check is passed (added automatically when needed).',
    helpProbes: [
      { args: ['exec', '--help'], expect: ['--sandbox', '--json', '-o'] },
      { args: ['exec', 'resume', '--help'], expect: ['resume'] },
    ],

    buildRun(ctx) {
      const args = ['exec'];
      if (!ctx.inGitRepo) args.push('--skip-git-repo-check');
      const sandbox = ctx.permission === 'read-only' ? 'read-only' : 'danger-full-access';
      args.push('--json', '--sandbox', sandbox, '-o', ctx.resultFile);
      if (ctx.model) args.push('--model', ctx.model);
      for (const image of ctx.images ?? []) args.push('--image', image);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      // `codex exec -` reads the prompt from stdin: keeps long briefs off argv
      // and out of `ps` output.
      args.push('-');
      return { args, stdinPrompt: true };
    },

    buildResume(ctx) {
      const args = ['exec', 'resume', ctx.sessionId];
      if (!ctx.inGitRepo) args.push('--skip-git-repo-check');
      // The resume subcommand accepts sandbox_mode through --config.
      const sandbox = ctx.permission === 'read-only' ? 'read-only' : 'danger-full-access';
      args.push('--config', `sandbox_mode="${sandbox}"`, '--json', '-o', ctx.resultFile);
      if (ctx.model) args.push('--model', ctx.model);
      for (const image of ctx.images ?? []) args.push('--image', image);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      args.push('-');
      return { args, stdinPrompt: true };
    },

    parse({ stdout, resultFile }) {
      let sessionId = null;
      let lastText = null;
      let lastUsage = null;
      for (const line of String(stdout).split('\n')) {
        const event = tryJson(line);
        if (!event) continue;
        if (event.type === 'thread.started' && event.thread_id) sessionId = event.thread_id;
        if (
          event.type === 'item.completed' &&
          event.item?.type === 'agent_message' &&
          typeof event.item.text === 'string'
        ) {
          lastText = event.item.text;
        }
        // `codex exec --json` ends each turn with the token usage.
        if (event.type === 'turn.completed' && event.usage && typeof event.usage === 'object') {
          lastUsage = event.usage;
        }
      }
      const fromFile = resultFile?.trim();
      return { text: fromFile || lastText || '', sessionId, usage: lastUsage };
    },

    authHint() {
      if (process.env.CODEX_API_KEY) return { state: 'env-key', detail: 'CODEX_API_KEY is set' };
      if (process.env.OPENAI_API_KEY) {
        return { state: 'env-key', detail: 'OPENAI_API_KEY is set (codex may still need login)' };
      }
      const file = authFileExists([path.join(os.homedir(), '.codex', 'auth.json')]);
      if (file) return { state: 'saved-login', detail: file };
      return { state: 'unknown', detail: 'no ~/.codex/auth.json and no CODEX_API_KEY' };
    },
  },

  claude: {
    id: 'claude',
    label: 'Claude Code CLI',
    bin: 'claude',
    docs: 'https://docs.anthropic.com/en/docs/claude-code/cli-reference',
    resume: true,
    protocol: 'exec',
    readOnly: { exec: true, acpMode: null },
    // The headless `claude -p` text path has no image attachment flag. The
    // interactive/stream-json surface can carry images, but that is a different
    // protocol; do not pretend this adapter supports it.
    imageSupport: false,
    strengths:
      'Strong at architectural reasoning, code review, multi-file edits, and complex debugging. Reports token usage and cost in JSON output.',
    permissions:
      '--dangerously-skip-permissions for full runs; --permission-mode plan for permission:"read-only".',
    quirks:
      'Uses the official `claude -p --output-format json` headless mode in the absence of a native ACP entry. Follow-ups use `--resume <session_id>`. API or auth errors can exit with code 0 and set `is_error: true` in the JSON payload.',
    helpProbes: [
      { args: ['--help'], expect: ['-p', '--output-format', '--resume', '--dangerously-skip-permissions', '--model'] },
    ],

    buildRun(ctx) {
      const args = ['-p', '--output-format', 'json'];
      if (ctx.permission === 'read-only') args.push('--permission-mode', 'plan');
      else args.push('--dangerously-skip-permissions');
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      // `claude -p` with no positional prompt reads the prompt from stdin.
      return { args, stdinPrompt: true };
    },

    buildResume(ctx) {
      const args = ['--resume', ctx.sessionId, '-p', '--output-format', 'json'];
      if (ctx.permission === 'read-only') args.push('--permission-mode', 'plan');
      else args.push('--dangerously-skip-permissions');
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args, stdinPrompt: true };
    },

    parse({ stdout }) {
      const output = String(stdout);
      let event = tryJson(output);
      // Verbose JSON output can wrap the same events in an array.
      if (Array.isArray(event)) event = event.findLast((candidate) => candidate?.type === 'result');
      if (!event) {
        for (const line of output.split('\n')) {
          const candidate = tryJson(line);
          if (candidate?.type === 'result') event = candidate;
        }
      }
      event ??= {};
      const sessionId = event.session_id ?? event.sessionId ?? null;
      const usage = event.usage && typeof event.usage === 'object' ? event.usage : null;
      const text = typeof event.result === 'string' ? event.result : textOf(event.result ?? event.content ?? '');
      const isError = Boolean(event.is_error);
      const error = isError ? (text || event.api_error || event.terminal_reason || 'claude reported is_error: true') : null;
      return { text, sessionId, usage, isError, error };
    },

    authHint() {
      if (process.env.ANTHROPIC_API_KEY) return { state: 'env-key', detail: 'ANTHROPIC_API_KEY is set' };
      const configOverride = process.env.CLAUDE_CONFIG_DIR;
      const configDir = configOverride || path.join(os.homedir(), '.claude');
      const credentials = authFileExists([
        path.join(configDir, '.credentials.json'),
        path.join(configDir, 'credentials.json'),
      ]);
      if (credentials) return { state: 'saved-login', detail: credentials };
      // macOS OAuth credentials may be in Keychain. Config state is only a hint.
      const configFile = path.join(configOverride || os.homedir(), '.claude.json');
      const state = authFileExists([configFile, configDir]);
      if (state) return { state: 'likely', detail: `${state} exists (run \`claude\` and \`/login\` if prompts fail)` };
      return { state: 'unknown', detail: 'no Claude auth state found; run `claude` and `/login` or set ANTHROPIC_API_KEY' };
    },
  },

  kimi: {
    id: 'kimi',
    label: 'Kimi Code CLI',
    bin: 'kimi',
    docs: 'https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp.html',
    resume: true,
    protocol: 'acp',
    acp: {
      args: ['acp'],
      // Unattended: set the session mode to yolo (auto-approve everything) on
      // top of the bridge approving every permission request anyway.
      mode: 'yolo',
    },
    readOnly: {
      exec: false,
      acpMode: 'plan',
      note: 'kimi 2.10.0 advertises plan but rejects session/set_mode plan with an internal error; read-only tasks fail safely rather than running full-access.',
    },
    imageSupport: 'acp',
    strengths:
      'Very large context window (K-series up to 1M) and strong long-horizon agent behaviour; good for whole-repo analysis. ACP configOptions also offer GLM-5.3 models and a thinking level (low/high/max).',
    permissions:
      'ACP: the bridge auto-approves session/request_permission and sets the session mode to yolo (session/set_mode). read-only requires the server to offer the "plan" mode.',
    quirks:
      'ACP session/new exposes configOptions for model/thinking/mode; model values look like "kimi-code/k3". Exit code 4 (exec mode) means the session is held by another process.',
    helpProbes: [{ args: ['--help'], expect: ['-p', '--output-format', '-S', '-m'] }],

    // Exec fallback (used only if the ACP handshake fails).
    buildRun(ctx) {
      const args = ['-p', ctx.prompt, '--output-format', 'stream-json'];
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    buildResume(ctx) {
      const args = ['-S', ctx.sessionId, '-p', ctx.prompt, '--output-format', 'stream-json'];
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    parse({ stdout }) {
      let sessionId = null;
      let lastText = null;
      for (const line of String(stdout).split('\n')) {
        const event = tryJson(line);
        if (!event) continue;
        if (typeof event.session_id === 'string') sessionId = event.session_id;
        if (event.type === 'session.resume_hint' && event.session_id) sessionId = event.session_id;
        const isAssistant =
          event.role === 'assistant' ||
          event.message?.role === 'assistant' ||
          event.type === 'assistant';
        const hasToolCalls = Boolean(event.tool_calls?.length || event.message?.tool_calls?.length);
        if (isAssistant && !hasToolCalls) {
          const text = textOf(event.content ?? event.message?.content);
          if (text) lastText = text;
        }
      }
      return { text: lastText || '', sessionId };
    },

    authHint() {
      const token = authFileExists([
        path.join(os.homedir(), '.kimi-code', 'server.token'),
        path.join(os.homedir(), '.kimi-code', 'credentials.json'),
        path.join(os.homedir(), '.kimi-code', 'auth.json'),
      ]);
      if (token) return { state: 'saved-login', detail: token };
      const home = path.join(os.homedir(), '.kimi-code');
      if (fs.existsSync(home)) {
        return { state: 'likely', detail: `${home} exists (run \`kimi login\` if prompts fail)` };
      }
      return { state: 'unknown', detail: 'no ~/.kimi-code directory; run `kimi login`' };
    },
  },

  antigravity: {
    id: 'antigravity',
    label: 'Google Antigravity CLI (agy)',
    bin: 'agy',
    // No stable public URL for the headless reference; the binary's own
    // `agy help` / `agy changelog` is the source of truth, and doctor re-reads
    // --help on every run.
    docs: 'https://antigravity.google',
    resume: true,
    protocol: 'acp',
    acp: {
      // --process-per-session isolates each delegated session in its own
      // worker, which is what parallel delegation wants.
      args: ['acp', '--dangerously-skip-permissions', '--process-per-session'],
      readOnlyArgs: ['acp', '--process-per-session'],
      agentArg: '--agent',
    },
    readOnly: {
      exec: false,
      acpMode: 'plan',
      note: 'plan mode is verified on agy 1.5.28; the bridge also omits --dangerously-skip-permissions in read-only launches.',
    },
    imageSupport: 'acp',
    strengths:
      'Google Antigravity agent: Gemini/Claude models, built-in browser and computer tools, subagents and named agents; reasoning effort selectable per run.',
    permissions:
      'ACP launch flags: --dangerously-skip-permissions auto-approves tool requests inside the server; the bridge also auto-approves session/request_permission. Do not rely on --mode auto: --mode picks the agent execution mode, not the approval prompt.',
    quirks:
      'ACP server is `agy acp` (Gemini CLI codebase). The CLI keeps a long-lived background daemon that inherits the environment of its first launch, so after a proxy client restarts it can keep a dead proxy port until the daemon is restarted — a stable proxy endpoint avoids this.',
    helpProbes: [
      {
        args: ['acp', '--help'],
        expect: ['--dangerously-skip-permissions', '--process-per-session', '--agent'],
      },
    ],

    // Exec fallback (used only if the ACP handshake fails).
    buildRun(ctx) {
      const args = ['-p', ctx.prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    buildResume(ctx) {
      const args = ['--conversation', ctx.sessionId, '-p', ctx.prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    parse({ stdout }) {
      let sessionId = null;
      let finalText = null;
      let streamed = '';
      let errorText = null;
      let lastUsage = null;
      for (const line of String(stdout).split('\n')) {
        const event = tryJson(line);
        if (!event) continue;
        for (const key of ['conversation_id', 'conversationId', 'session_id', 'sessionId']) {
          const value = event[key];
          if (typeof value === 'string' && value) sessionId = sessionId ?? value;
        }
        if (event.conversation && typeof event.conversation.id === 'string') {
          sessionId = sessionId ?? event.conversation.id;
        }
        // The terminal result event carries the run's token usage.
        if (event.usage && typeof event.usage === 'object') lastUsage = event.usage;
        const isResult = event.type === 'result';
        const text = textOf(event.response) || textOf(event.result) || textOf(event.text) || textOf(event.output);
        if (isResult && text) {
          // The terminal result repeats the accumulated answer.
          finalText = text;
        } else if (text && event.type === 'step_update') {
          // A full prefix match signals a snapshot; other updates are deltas.
          streamed = text.startsWith(streamed) ? text : streamed + text;
        } else if (text && !event.type) {
          finalText = finalText ?? text;
        }
        if (isResult || !event.type || event.type === 'error') {
          const message = textOf(event.error_message) ||
            (typeof event.error === 'string' ? event.error : textOf(event.error?.message));
          if (message || event.error || event.status === 'ERROR' || event.type === 'error') {
            errorText = message || text || 'antigravity reported an error';
          }
        }
      }
      return {
        text: finalText ?? (streamed || errorText) ?? '',
        sessionId,
        usage: lastUsage,
        isError: errorText !== null,
        error: errorText,
      };
    },

    authHint() {
      // The CLI keeps its session under ~/.gemini/antigravity-cli (and its
      // shared MCP/config under ~/.gemini/config); tokens live in the OS
      // credential store, which we deliberately do not inspect.
      const state = path.join(os.homedir(), '.gemini', 'antigravity-cli');
      if (fs.existsSync(state)) {
        return { state: 'likely', detail: `${state} exists (run \`agy\` once if prompts fail)` };
      }
      return { state: 'unknown', detail: 'no ~/.gemini/antigravity-cli; run `agy` and sign in first' };
    },
  },

  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    bin: 'opencode',
    docs: 'https://opencode.ai/docs/cli/acp/',
    resume: true,
    protocol: 'acp',
    acp: {
      args: ['acp'],
      // ACP mode starts a private server process (not the shared background
      // service), so sessions are isolated per delegated task.
    },
    readOnly: {
      exec: false,
      acpMode: 'plan',
      note: 'plan is accepted via session/set_mode even though the ACP server does not advertise a mode list (verified on opencode 2.5.1).',
    },
    imageSupport: 'acp',
    strengths:
      'Provider-agnostic: any model from any configured provider via ACP model selection (or -m provider/model in exec mode), plus named agents. BYOK models bypass subscription quotas entirely.',
    permissions:
      'ACP: the bridge auto-approves session/request_permission (allow-once/always offered with diffs).',
    quirks:
      'ACP session/new returns a long provider/model configOption list; subagent sessions report through _meta "opencode/child-session-updates" and arrive as nested session/update notifications.',
    helpProbes: [{ args: ['run', '--help'], expect: ['--auto', '--format', '--session'] }],

    // Exec fallback (used only if the ACP handshake fails).
    buildRun(ctx) {
      const args = ['run', ctx.prompt, '--auto', '--format', 'json'];
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    buildResume(ctx) {
      const args = ['run', ctx.prompt, '--auto', '--format', 'json', '--session', ctx.sessionId];
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    parse({ stdout }) {
      let sessionId = null;
      const chunks = [];
      let sawJson = false;
      for (const line of String(stdout).split('\n')) {
        const event = tryJson(line);
        if (!event) continue;
        sawJson = true;
        const candidates = [event.sessionID, event.session_id, event.session?.id, event.id];
        for (const candidate of candidates) {
          if (typeof candidate === 'string' && candidate.startsWith('ses_')) {
            sessionId = sessionId ?? candidate;
          }
        }
        // Text parts arrive either flattened or nested under `part`.
        const part = event.part ?? event;
        const isText = part.type === 'text' || part.type == null;
        const text = isText && typeof part.text === 'string'
          ? part.text
          : event.type === 'text' ? event.text : null;
        if (typeof text === 'string') chunks.push(text);
      }
      const text = sawJson ? chunks.join('') : String(stdout).trim();
      return { text, sessionId };
    },

    authHint() {
      const file = authFileExists([
        path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json'),
        path.join(os.homedir(), '.config', 'opencode', 'auth.json'),
      ]);
      if (file) return { state: 'saved-login', detail: file };
      return { state: 'unknown', detail: 'no opencode auth file; run `opencode auth login`' };
    },
  },

  dsh: {
    id: 'dsh',
    label: 'DeepSeek Harness (dsh)',
    bin: 'dsh',
    docs: 'https://www.deepseek.com',
    resume: true,
    protocol: 'acp',
    acp: {
      // dsh boots an ordered profile stack; the `acp` profile serves ACP over
      // stdio until the client disconnects.
      args: ['--profile', 'acp'],
    },
    readOnly: {
      exec: false,
      acpMode: null,
      note: 'dsh 0.2.3 does not implement session/set_mode, so it has no enforceable read-only mode; read-only requests are rejected up front.',
    },
    imageSupport: false,
    strengths:
      'DeepSeek models over two billing channels (official API key or DeepSeek account balance): flash tiers are cheap and fast, v4-pro handles hard agentic coding; reasoning effort selectable per run (off/low/high/max). No 5-hour subscription window — good overflow lane.',
    permissions:
      'ACP: the bridge auto-approves session/request_permission.',
    quirks:
      'Launched as `dsh --profile acp`; profiles are patch-layer stacks under $DSH_HOME (~/.dsh). Model configOption values are JSON-array strings like ["deepseek-official","deepseek-v4-flash"] — pass a plain name ("deepseek-v4-pro") and the bridge matches it against the option list.',
    helpProbes: [{ args: ['--profile', 'acp', '--help'], expect: ['Agent Client Protocol'] }],

    // Exec fallback (used only if the ACP handshake fails): `dsh headless`
    // answers one task and exits.
    buildRun(ctx) {
      const args = ['headless'];
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      args.push(ctx.prompt);
      return { args };
    },

    parse({ stdout }) {
      return { text: String(stdout).trim(), sessionId: null };
    },

    authHint() {
      const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
      if (fs.existsSync(home)) {
        return { state: 'likely', detail: `${home} exists (DeepSeek API key or account configured at first boot)` };
      }
      return { state: 'unknown', detail: 'no ~/.dsh directory; boot dsh once to configure a DeepSeek credential' };
    },
  },
};

export const AGENT_IDS = Object.keys(AGENTS);

export function getAgent(id) {
  const agent = AGENTS[id];
  if (!agent) {
    throw new Error(
      `Unknown agent "${id}". Available: ${AGENT_IDS.join(', ')}.`,
    );
  }
  return agent;
}

/**
 * Launch args for an ACP session: the adapter's base args plus per-task
 * extras (named agent, extra_args escape hatch). Model and mode do NOT go
 * here — they are negotiated over the protocol (set_config_option/set_mode).
 */
export function buildAcpLaunch(agent, { agentName = null, extraArgs = [], permission = 'full' } = {}) {
  if (!agent.acp) throw new Error(`${agent.label} has no ACP launch configuration`);
  const args = [
    ...(permission === 'read-only' && agent.acp.readOnlyArgs ? agent.acp.readOnlyArgs : agent.acp.args),
  ];
  if (agent.acp.agentArg && agentName) args.push(agent.acp.agentArg, agentName);
  if (extraArgs?.length) args.push(...extraArgs);
  return args;
}
