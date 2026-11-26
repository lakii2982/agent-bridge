// Per-CLI adapters.
//
// One object per agent CLI, describing exactly how to (a) run a fresh job,
// (b) continue an earlier session, (c) recover the final answer and session id
// from its output, and (d) guess at authentication state. Everything here was
// written against the vendors' published headless documentation — see `docs`.
//
// Permission handling is deliberately "full autonomy": these are unattended
// runs, so anything that would block on an approval prompt is pre-approved.
// Details per tool are noted in `permissions`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Flatten an ACP/Kimi-style content value (string | block[]) into text. */
function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object') return block.text ?? block.content ?? '';
        return '';
      })
      .filter(Boolean)
      .join('');
  }
  if (typeof content === 'object') return content.text ?? '';
  return String(content);
}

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
    strengths:
      'Strongest at surgical code changes and repo-wide refactors; writes a clean final message and reports token usage.',
    permissions:
      '--sandbox danger-full-access. Note --full-auto was removed upstream; the sandbox flag replaces it.',
    quirks:
      'Refuses to run outside a git repository unless --skip-git-repo-check is passed (added automatically when needed).',
    helpProbes: [
      { args: ['exec', '--help'], expect: ['--sandbox', '--json', '-o'] },
      { args: ['exec', 'resume', '--help'], expect: ['resume'] },
    ],

    buildRun(ctx) {
      const args = ['exec'];
      if (!ctx.inGitRepo) args.push('--skip-git-repo-check');
      args.push('--json', '--sandbox', 'danger-full-access', '-o', ctx.resultFile);
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      args.push(ctx.prompt);
      return { args };
    },

    buildResume(ctx) {
      const args = ['exec', 'resume', ctx.sessionId];
      if (!ctx.inGitRepo) args.push('--skip-git-repo-check');
      // `codex exec resume` accepts no --sandbox flag (0.166 rejects it), so a
      // resumed turn inherits whatever sandbox the CLI is configured with.
      args.push('--json', '-o', ctx.resultFile);
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      args.push(ctx.prompt);
      return { args };
    },

    parse({ stdout, resultFile }) {
      let sessionId = null;
      let lastText = null;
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
      }
      const fromFile = resultFile?.trim();
      return { text: fromFile || lastText || '', sessionId };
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

  kimi: {
    id: 'kimi',
    label: 'Kimi Code CLI',
    bin: 'kimi',
    docs: 'https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html',
    resume: true,
    strengths:
      'Very large context window (K-series up to 1M) and strong long-horizon agent behaviour; good for whole-repo analysis.',
    permissions:
      '-p / --prompt is inherently non-interactive and uses auto approval. Do NOT pass --auto or --yolo: the CLI rejects them together with --prompt.',
    quirks:
      '--output-format stream-json emits one JSON object per line on stdout; reasoning stays on stderr. Exit code 4 means the session is held by another process.',
    helpProbes: [{ args: ['--help'], expect: ['-p', '--output-format', '-S', '-m'] }],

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
    strengths:
      'Google Antigravity agent: Gemini/Claude models, built-in browser and computer tools, subagents and named agents; reasoning effort selectable per run.',
    permissions:
      '--dangerously-skip-permissions pre-approves every tool permission request, which is what unattended runs need. Do not rely on --mode auto for that: --mode picks the agent execution mode (accept-edits/auto/plan), not the approval prompt.',
    quirks:
      'Print mode is -p/--print. --output-format json prints one result object (status, response, conversation_id, usage; finished_reason appears only when a turn ended early). The CLI keeps a long-lived background daemon that inherits the environment of its first launch, so after a proxy client restarts it can keep a dead proxy port until the daemon is restarted — a stable proxy endpoint avoids this.',
    helpProbes: [
      {
        args: ['--help'],
        expect: ['-p', '--output-format', '--conversation', '--dangerously-skip-permissions', '--model', '--effort'],
      },
    ],

    buildRun(ctx) {
      const args = ['-p', ctx.prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
      if (ctx.model) args.push('--model', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    buildResume(ctx) {
      if (ctx.sessionId) {
        const args = ['--conversation', ctx.sessionId, '-p', ctx.prompt, '--output-format', 'json'];
        args.push('--dangerously-skip-permissions');
        if (ctx.model) args.push('--model', ctx.model);
        if (ctx.agentName) args.push('--agent', ctx.agentName);
        if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
        return { args };
      }
      // No conversation id recorded (e.g. the previous run died before parsing):
      // `--continue` resumes the most recent conversation in this directory.
      const args = ['--continue', '-p', ctx.prompt, '--output-format', 'json', '--dangerously-skip-permissions'];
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
        const isResult = event.type === 'result';
        const text = textOf(event.response) || textOf(event.result) || textOf(event.text) || textOf(event.output);
        if (isResult && text) {
          // The terminal result repeats the accumulated answer.
          finalText = text;
        } else if (text && event.type === 'step_update') {
          streamed = text.length >= streamed.length ? text : streamed + text;
        } else if (text && !event.type) {
          finalText = finalText ?? text;
        }
        if (typeof event.error_message === 'string' && event.error_message) errorText = event.error_message;
        else if (typeof event.error === 'string' && event.error) errorText = event.error;
      }
      return { text: finalText ?? streamed ?? errorText ?? '', sessionId };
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
    docs: 'https://opencode.ai/docs/cli/commands/',
    resume: true,
    strengths:
      'Provider-agnostic: any model from any configured provider via -m provider/model, plus named agents via --agent.',
    permissions: '--auto approves every permission request that is not explicitly denied.',
    quirks:
      'Commands talk to a shared background server; --session <id> continues an exact session while --continue picks the most recent one in that directory.',
    helpProbes: [{ args: ['run', '--help'], expect: ['--auto', '--format', '--session', '--continue'] }],

    buildRun(ctx) {
      const args = ['run', ctx.prompt, '--auto', '--format', 'json'];
      if (ctx.model) args.push('-m', ctx.model);
      if (ctx.agentName) args.push('--agent', ctx.agentName);
      if (ctx.extraArgs?.length) args.push(...ctx.extraArgs);
      return { args };
    },

    buildResume(ctx) {
      const args = ['run', ctx.prompt, '--auto', '--format', 'json'];
      if (ctx.sessionId) args.push('--session', ctx.sessionId);
      else args.push('--continue');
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
        const isText = part.type === 'text' || (part.type == null && typeof part.text === 'string');
        if (isText && typeof part.text === 'string') chunks.push(part.text);
        else if (event.type === 'text' && typeof event.text === 'string') chunks.push(event.text);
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
