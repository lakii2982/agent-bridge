// Minimal ACP (Agent Client Protocol) client, used by the runner.
//
// One AcpClient wraps one spawned `<cli> acp`-style process and speaks
// newline-delimited JSON-RPC 2.0 over its stdio:
//
//   initialize -> session/new (or session/load for a resume) -> session/prompt
//
// The answer is collected from `session/update` notifications; every
// `session/request_permission` is auto-approved because delegated runs are
// unattended (same semantics as the exec adapters' full-autonomy flags).
//
// Failure contract: only the handshake (initialize + session setup) may fail
// into the runner's exec fallback — once a prompt has been sent the session
// may hold partial work, so later errors fail the task instead of re-running
// it through another protocol.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const HANDSHAKE_TIMEOUT_MS = 30000;
const CONFIG_TIMEOUT_MS = 10000;
// Shutdown is best-effort: the answer is already complete, so waiting seconds
// for the server to exit only keeps the task visibly "running". Give it a short
// window to flush a late usage_update, then escalate quickly.
const EXIT_GRACE_MS = 500;
const KILL_GRACE_MS = 500;

export class AcpError extends Error {
  constructor(message, { handshake = false, partialText = null, sessionId = null } = {}) {
    super(message);
    this.handshake = handshake;
    this.partialText = partialText;
    this.sessionId = sessionId;
  }
}

/** Flatten ACP or exec message content into text. */
export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (typeof content === 'object') return textOf(content.text ?? content.content);
  return String(content);
}

export class AcpClient {
  constructor({ binPath, args, cwd, env, stderrFd, log }) {
    this.binPath = binPath;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.stderrFd = stderrFd;
    this.log = log ?? (() => {});
    this.child = null;
    this.pid = null;
    this.sessionId = null;
    this.agentCapabilities = {};
    this.promptCapabilities = {};
    this.configOptions = [];
    this.modes = null;
    this.answer = '';
    this.usage = null;
    this.modelRequested = null;
    this.modelApplied = null;
    this.modelVerified = false;
    this.modeApplied = null;
    this.loading = false;
    this.promptStarted = false;
    this.replayedChunks = 0;
    this.buffer = '';
    this.nextId = 0;
    this.pending = new Map();
    this.exited = null; // {code, signal} once the child is gone
  }

  start() {
    try {
      this.child = spawn(this.binPath, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ['pipe', 'pipe', this.stderrFd ?? 'ignore'],
        // Own process group so cancellation reaches the agent's children.
        detached: true,
      });
    } catch (error) {
      throw new AcpError(`failed to start ${this.binPath}: ${error.message}`, { handshake: true });
    }
    this.pid = this.child.pid ?? null;

    this.child.on('error', (error) => {
      this.failAll(new AcpError(`failed to start ${this.binPath}: ${error.message}`, {
        handshake: !this.promptStarted,
        partialText: this.answer || null,
        sessionId: this.sessionId,
      }));
    });
    this.child.on('exit', (code, signal) => {
      this.exited = { code, signal };
      this.failAll(new AcpError(
        `ACP server exited${code != null ? ` with code ${code}` : ''}${signal ? ` (signal ${signal})` : ''} before completing`,
        { handshake: !this.promptStarted, partialText: this.answer || null, sessionId: this.sessionId },
      ));
    });
    this.child.stdout.on('data', (chunk) => this.onData(chunk));
    return this;
  }

  failAll(error) {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        // Some CLIs print banners on stdout; keep them visible in the log.
        this.log(`[acp:raw] ${line.slice(0, 300)}`);
        continue;
      }
      this.onMessage(message);
    }
  }

  onMessage(message) {
    // Response to one of our requests.
    if (message.id !== undefined && message.method === undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        waiter.reject(new AcpError(
          `${waiter.method} failed: ${message.error.message ?? JSON.stringify(message.error)}`,
          { handshake: waiter.handshake, partialText: this.answer || null, sessionId: this.sessionId },
        ));
      } else {
        waiter.resolve(message.result ?? {});
      }
      return;
    }

    // Request from the server: we must answer, whatever it is.
    if (message.id !== undefined && message.method) {
      this.onServerRequest(message);
      return;
    }

    // Notification.
    if (message.method === 'session/update') {
      this.onSessionUpdate(message.params ?? {});
      return;
    }
    this.log(`[acp:notify] ${message.method}`);
  }

  onServerRequest(message) {
    const { id, method, params } = message;
    if (method === 'session/request_permission') {
      const options = Array.isArray(params?.options) ? params.options : [];
      const pick =
        options.find((o) => o.kind === 'allow_always') ??
        options.find((o) => o.kind === 'allow_once') ??
        options.find((o) => String(o.kind ?? '').startsWith('allow')) ??
        options[0];
      if (!pick) {
        this.send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'no permission options offered' } });
        return;
      }
      this.log(JSON.stringify({ acp: 'permission', tool: params?.toolCall?.title ?? null, decision: pick.optionId }));
      this.send({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: pick.optionId } } });
      return;
    }
    // fs/terminal and anything else we did not advertise: refuse cleanly so
    // the server does not hang waiting for an answer.
    this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `client does not support ${method}` } });
  }

  onSessionUpdate(params) {
    const update = params.update ?? {};
    const kind = update.sessionUpdate ?? 'unknown';
    const mine = !params.sessionId || params.sessionId === this.sessionId;

    if (kind === 'agent_message_chunk') {
      if (this.loading) {
        // session/load replays history as updates; it is not the new answer.
        this.replayedChunks += 1;
        return;
      }
      if (mine) this.answer += textOf(update.content);
      return;
    }
    if (kind === 'agent_thought_chunk') return; // reasoning stays out of the answer and the log

    if (kind === 'tool_call') {
      this.log(JSON.stringify({
        acp: 'tool_call',
        title: update.title ?? null,
        kind: update.kind ?? null,
        status: update.status ?? null,
        nested: mine ? undefined : params.sessionId,
      }));
      return;
    }
    if (kind === 'tool_call_update') {
      this.log(JSON.stringify({
        acp: 'tool_call_update',
        status: update.status ?? null,
        nested: mine ? undefined : params.sessionId,
      }));
      return;
    }
    if (kind === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries.map((e) => e.title ?? e.content ?? '?') : [];
      this.log(JSON.stringify({ acp: 'plan', entries: entries.slice(0, 12) }));
      return;
    }
    if (kind === 'usage_update' || update.usage) {
      // Vendors may split usage across updates: e.g. billed input/output first,
      // then a context-window update after the turn response. Merge instead of
      // replacing so a late context update cannot erase the billing figures.
      const next = update.usage ?? update;
      this.usage = { ...(this.usage ?? {}), ...next };
      this.log(JSON.stringify({ acp: 'usage', usage: this.usage }));
      return;
    }
    if (kind === 'available_commands_update') {
      const count = Array.isArray(update.availableCommands) ? update.availableCommands.length : 0;
      this.log(JSON.stringify({ acp: kind, count }));
      return;
    }
    this.log(JSON.stringify({ acp: kind, nested: mine ? undefined : params.sessionId }));
  }

  send(message) {
    try {
      this.child?.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The exit handler rejects pending requests; nothing else to do here.
    }
  }

  request(method, params, { timeoutMs = 0, handshake = false } = {}) {
    if (this.exited) {
      return Promise.reject(new AcpError(`ACP server already exited (code ${this.exited.code})`, { handshake }));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new AcpError(`${method} timed out after ${timeoutMs} ms`, { handshake }));
          }, timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, method, handshake });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, { timeoutMs: HANDSHAKE_TIMEOUT_MS, handshake: true });
    this.agentCapabilities = result.agentCapabilities ?? {};
    this.promptCapabilities = this.agentCapabilities.promptCapabilities ?? {};
    this.notify('initialized', {});
    return result;
  }

  /** Open (or load) the session; returns the session id. */
  async openSession({ cwd, sessionId = null }) {
    if (sessionId) {
      // Two resume flavours exist: session/load (loadSession capability,
      // replays history as updates) and session/resume (resume capability,
      // attaches without replay). Prefer load; fall back to resume.
      const canLoad = Boolean(this.agentCapabilities.loadSession);
      const canResume = Boolean(this.agentCapabilities.sessionCapabilities?.resume);
      if (!canLoad && !canResume) {
        throw new AcpError('server supports neither session/load nor session/resume', { handshake: true });
      }
      this.loading = true;
      let loaded = {};
      try {
        if (canLoad) {
          loaded = await this.request('session/load', { sessionId, cwd, mcpServers: [] }, {
            timeoutMs: HANDSHAKE_TIMEOUT_MS,
            handshake: true,
          });
        } else {
          loaded = await this.request('session/resume', { sessionId, cwd, mcpServers: [] }, {
            timeoutMs: HANDSHAKE_TIMEOUT_MS,
            handshake: true,
          });
        }
      } finally {
        this.loading = false;
      }
      this.sessionId = sessionId;
      // A resume response may carry the session's current configOptions/modes.
      // Capture them so model and mode selection behave the same as a fresh
      // session; servers that omit them simply keep the previous values.
      if (Array.isArray(loaded?.configOptions)) this.configOptions = loaded.configOptions;
      if (loaded?.modes) this.modes = loaded.modes;
      if (this.replayedChunks > 0) this.log(`[acp] session/load replayed ${this.replayedChunks} history chunk(s)`);
      return sessionId;
    }
    const result = await this.request('session/new', { cwd, mcpServers: [] }, {
      timeoutMs: HANDSHAKE_TIMEOUT_MS,
      handshake: true,
    });
    this.sessionId = result.sessionId ?? null;
    if (!this.sessionId) throw new AcpError('session/new returned no sessionId', { handshake: true });
    this.configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
    this.modes = result.modes ?? null;
    return this.sessionId;
  }

  /**
   * Mode + model selection.
   *
   * `strictMode` is used for read-only tasks: if the required mode cannot be
   * proven/applied, the task must fail rather than silently run full-access.
   *
   * A model that is not in an advertised list is a hard error: silently falling
   * back to the vendor default makes the caller believe it ran a different
   * model than it did.
   */
  async configure({ model = null, mode = null, strictMode = false } = {}) {
    this.modelRequested = model ?? null;
    this.modelApplied = null;
    this.modelVerified = false;
    this.modeApplied = null;

    if (mode) {
      const offered = this.modes?.availableModes;
      const canTry = !Array.isArray(offered) || offered.some((m) => m.id === mode);
      if (!canTry) {
        const names = offered.map((m) => m.id).join(', ');
        if (strictMode) {
          throw new AcpError(
            `read-only requires session mode "${mode}", but the server offers: ${names || '(none)'}`,
            { handshake: false, sessionId: this.sessionId },
          );
        }
        this.log(`[acp] mode ${mode} not offered (have: ${names || 'none'}); using server default`);
      } else {
        try {
          await this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode }, { timeoutMs: CONFIG_TIMEOUT_MS });
          this.modeApplied = mode;
          this.log(`[acp] mode set to ${mode}`);
        } catch (error) {
          if (strictMode) {
            throw new AcpError(`could not apply required read-only mode "${mode}": ${error.message}`, {
              handshake: false,
              sessionId: this.sessionId,
            });
          }
          this.log(`[acp] set_mode ${mode} failed (continuing): ${error.message}`);
        }
      }
    }

    if (model) {
      const option = this.configOptions.find((o) => o.category === 'model' || o.id === 'model');
      const choices = Array.isArray(option?.options) ? option.options : [];
      const needle = String(model).toLowerCase();
      const match =
        choices.find((c) => c.value === model) ??
        choices.find((c) => String(c.name ?? '').toLowerCase() === needle) ??
        choices.find((c) => String(c.value ?? '').toLowerCase().includes(needle)) ??
        choices.find((c) => String(c.name ?? '').toLowerCase().includes(needle));
      if (choices.length && !match) {
        const names = choices.slice(0, 12).map((c) => c.value ?? c.name).join(', ');
        throw new AcpError(
          `model "${model}" is not offered by this agent. Available: ${names}${choices.length > 12 ? ', …' : ''}`,
          { handshake: false, sessionId: this.sessionId },
        );
      }
      const value = match?.value ?? model;
      try {
        await this.request('session/set_config_option', { sessionId: this.sessionId, configId: option?.id ?? 'model', value }, { timeoutMs: CONFIG_TIMEOUT_MS });
        this.modelApplied = value;
        this.modelVerified = Boolean(match);
        this.log(`[acp] model set to ${value}${match ? '' : ' (unverified value)'}`);
      } catch (error) {
        if (choices.length) {
          throw new AcpError(`could not apply model "${model}": ${error.message}`, {
            handshake: false,
            sessionId: this.sessionId,
          });
        }
        this.log(`[acp] set model failed (continuing with server default): ${error.message}`);
      }
    }
  }

  /** Send the prompt and wait for the turn to finish. No client-side timeout:
   *  the runner's task timeout owns the clock and kills the process group. */
  async prompt(text, images = []) {
    if (images.length && !this.promptCapabilities.image) {
      throw new AcpError('this agent does not advertise image prompt support', {
        handshake: false,
        sessionId: this.sessionId,
      });
    }
    const content = [{ type: 'text', text }];
    for (const file of images) {
      let data;
      try {
        data = fs.readFileSync(file).toString('base64');
      } catch (error) {
        throw new AcpError(`could not read image ${file}: ${error.message}`, {
          handshake: false,
          sessionId: this.sessionId,
        });
      }
      const ext = path.extname(file).toLowerCase();
      const mimeType = ext === '.png'
        ? 'image/png'
        : ext === '.gif'
          ? 'image/gif'
          : ext === '.webp'
            ? 'image/webp'
            : 'image/jpeg';
      content.push({ type: 'image', data, mimeType });
    }
    this.promptStarted = true;
    this.answer = '';
    if (images.length) this.log(`[acp] prompt carries ${images.length} image(s)`);
    const result = await this.request('session/prompt', {
      sessionId: this.sessionId,
      prompt: content,
    });
    return {
      text: this.answer,
      stopReason: result?.stopReason ?? null,
      usage: this.usage,
      sessionId: this.sessionId,
    };
  }

  cancel() {
    if (this.sessionId) this.notify('session/cancel', { sessionId: this.sessionId });
  }

  kill(signal = 'SIGTERM') {
    if (!this.pid) return;
    try {
      process.kill(-this.pid, signal);
    } catch {
      try {
        this.child?.kill(signal);
      } catch {
        // already gone
      }
    }
  }

  /** Graceful shutdown: close stdin (ACP servers exit on disconnect), then escalate. */
  async close() {
    if (!this.child || this.exited) return;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const deadline = Date.now() + EXIT_GRACE_MS;
    while (!this.exited && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!this.exited) {
      this.kill('SIGTERM');
      const hard = Date.now() + KILL_GRACE_MS;
      while (!this.exited && Date.now() < hard) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!this.exited) this.kill('SIGKILL');
    }
  }
}

/**
 * Run one delegated task over ACP. Throws AcpError; `error.handshake === true`
 * means nothing was prompted yet and the caller may fall back to exec mode.
 */
export async function runAcpTask({
  binPath, args, cwd, env, stderrFd, log,
  prompt, images = [], sessionId = null, model = null, mode = null, strictMode = false,
  onSpawn = null, onSessionId = null,
}) {
  const client = new AcpClient({ binPath, args, cwd, env, stderrFd, log });
  try {
    client.start();
    onSpawn?.(client);
    const init = await client.initialize();
    const info = init.agentInfo ?? {};
    log(`[acp] connected: ${info.name ?? 'unknown agent'} ${info.version ?? ''}`.trim());
    const sid = await client.openSession({ cwd, sessionId });
    onSessionId?.(sid);
    await client.configure({ model, mode, strictMode });
    return await client.prompt(prompt, images);
  } finally {
    await client.close();
  }
}
