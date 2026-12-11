#!/usr/bin/env node
// Mock agent CLI used by the test suites. Behaviour keys off the invoked
// basename (the tests symlink this file to codex/kimi/opencode/agy/dsh/claude), so
// the adapters under test see realistic output shapes without running a real
// model.
//
// Two personalities:
//   exec — the classic one-shot headless output (JSONL / stream-json / result
//          object), used by codex and by the ACP agents' fallback path.
//   acp  — when launched with `acp` (or `--profile acp` for dsh), speaks a
//          minimal Agent Client Protocol server over stdio: initialize,
//          session/new|load, session/prompt with session/update notifications
//          and one session/request_permission round-trip.

import fs from 'node:fs';
import http from 'node:http';

const name = process.argv[1].split('/').pop();
const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log(name === 'claude' ? '2.1.337 (Claude Code)' : `${name} 9.9.9-mock`);
  process.exit(0);
}

// Help text covering every flag the adapters rely on, so doctor's flag check can
// be exercised end to end. MOCK_HELP_MISSING=--sandbox simulates upstream drift.
if (args.includes('--help') || args.includes('-h')) {
  const flags = name === 'claude'
    ? ['-p', '--output-format', '--resume', '--continue', '--dangerously-skip-permissions', '--model', '--agent']
    : ['--sandbox', '--json', '-o', '-p', '--output-format', '-S', '-m', '--auto', '--format', '--session', '--continue', '--profile', 'resume', '--conversation', '--dangerously-skip-permissions', '--process-per-session', '--model', '--effort', '--agent', 'Agent Client Protocol'];
  const missing = (process.env.MOCK_HELP_MISSING ?? '').split(',').filter(Boolean);
  console.log(`Usage: ${name} [options]`);
  for (const flag of flags) {
    if (!missing.includes(flag)) console.log(`  ${flag}   (mock flag)`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
// ACP server personality
// ---------------------------------------------------------------------------

const isAcp = name !== 'claude' && (args.includes('acp') || (args[0] === '--profile' && args[1] === 'acp'));

async function readStdinText() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

if (isAcp) {
  const sessionId = `acp_${name}_mock_1`;
  let loaded = false;
  let promptRequestId = null;
  let permissionWaiter = null;
  let buf = '';

  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
  const configOptions = [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: 'mock/default',
      options: [
        { value: 'mock/default', name: 'Mock Default' },
        { value: 'mock-large', name: 'Mock Large' },
      ],
    },
  ];
  const modes = {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'yolo', name: 'YOLO' },
      ...(args.includes('--no-plan') ? [] : [{ id: 'plan', name: 'Plan (read-only)' }]),
    ],
  };

  function handlePrompt(msg) {
    const blocks = msg.params?.prompt ?? [];
    const text = blocks.map((b) => b.text ?? '').join('');
    const imageCount = blocks.filter((b) => b.type === 'image').length;
    promptRequestId = msg.id;

    const finishTurn = (perm) => {
      if (text.includes('__SLEEP__')) {
        // Never answer: the test cancels the task instead.
        setTimeout(() => {}, 30000);
        return;
      }
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking…' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `MOCK-${name.toUpperCase()}-ACP-${loaded ? 'FOLLOWUP' : 'FRESH'} [perm:${perm}] ` } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `answer for: ${text} [img:${imageCount}]` } });
      // camelCase on purpose: usage_report must normalize across vendors.
      update({ sessionUpdate: 'usage_update', inputTokens: 100, outputTokens: 20 });
      let stopReason = 'end_turn';
      if (text.includes('__STOP_MAX_TOKENS__')) stopReason = 'max_tokens';
      else if (text.includes('__STOP_REFUSAL__')) stopReason = 'refusal';
      else if (text.includes('__STOP_CANCELLED__')) stopReason = 'cancelled';
      else if (text.includes('__STOP_UNKNOWN__')) stopReason = 'something_else';
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason } });
      // dsh reports usage only AFTER the turn response (real kimi behaves this
      // way), pinning the runner's late-usage fallback. Context-window shape.
      if (name === 'dsh') {
        setTimeout(() => update({ sessionUpdate: 'usage_update', used: 34006, size: 1048576 }), 20);
      }
      promptRequestId = null;
    };

    update({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'mock tool', kind: 'execute', status: 'in_progress' });

    if (text.includes('__NOPERMISSION__')) {
      finishTurn('skipped');
      return;
    }
    // Ask the client for permission and finish the turn once it answers.
    permissionWaiter = finishTurn;
    send({
      jsonrpc: '2.0',
      id: 'srv-perm-1',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: { toolCallId: 'tc1', title: 'mock tool' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    // Safety net: never hang the test if the client ignores the request.
    setTimeout(() => {
      if (permissionWaiter) {
        const finish = permissionWaiter;
        permissionWaiter = null;
        finish('timeout');
      }
    }, 5000).unref?.();
  }

  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }

      // Response to our permission request.
      if (msg.id === 'srv-perm-1' && msg.method === undefined) {
        const chosen = msg.result?.outcome?.optionId ?? 'none';
        process.stderr.write(`permission answered: ${chosen}\n`);
        if (permissionWaiter) {
          const finish = permissionWaiter;
          permissionWaiter = null;
          finish(chosen);
        }
        continue;
      }

      switch (msg.method) {
        case 'initialize':
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                // --resume-only exercises the session/resume branch; the default
                // mock prefers session/load.
                ...(args.includes('--resume-only') ? {} : { loadSession: true }),
                sessionCapabilities: { resume: {}, close: {}, list: {} },
                promptCapabilities: {
                  image: !args.includes('--no-image'),
                  audio: false,
                  embeddedContext: true,
                },
              },
              agentInfo: { name: `${name}-mock-acp`, version: '9.9.9-mock' },
            },
          });
          break;
        case 'initialized':
          break;
        case 'session/new': {
          if (args.includes('--handshake-fail') || String(msg.params?.cwd ?? '').endsWith('acp-fail')) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'simulated ACP failure' } });
            break;
          }
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId, configOptions, modes },
          });
          break;
        }
        case 'session/load':
          if (args.includes('--handshake-fail')) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'simulated ACP load failure' } });
            break;
          }
          loaded = true;
          // History replay arrives BEFORE the load response; the client must
          // not fold it into the next answer.
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HISTORY-REPLAY-MARKER ' } });
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions, modes } });
          break;
        case 'session/resume':
          if (args.includes('--handshake-fail')) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'simulated resume failure' } });
            break;
          }
          loaded = true;
          process.stderr.write('session/resumed\n');
          send({ jsonrpc: '2.0', id: msg.id, result: { configOptions, modes } });
          break;
        case 'session/set_mode':
          process.stderr.write(`set_mode:${msg.params?.modeId}\n`);
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          break;
        case 'session/set_config_option':
          process.stderr.write(`set_config:${msg.params?.configId}=${msg.params?.value}\n`);
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          break;
        case 'session/prompt':
          handlePrompt(msg);
          break;
        case 'session/cancel':
          if (promptRequestId !== null) {
            send({ jsonrpc: '2.0', id: promptRequestId, result: { stopReason: 'cancelled' } });
            promptRequestId = null;
          }
          break;
        default:
          if (msg.id !== undefined) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
          }
      }
    }
  });
  process.stdin.on('end', () => setTimeout(() => process.exit(0), 120));
} else {
// ---------------------------------------------------------------------------
// exec personality (one-shot headless output)
// ---------------------------------------------------------------------------

function flagValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

// Prompt position differs per CLI's real grammar.
function resolvePrompt() {
  switch (name) {
    case 'kimi':
    case 'claude':
    case 'agy': return flagValue('-p') ?? '';
    case 'opencode': return args[1] ?? '';
    case 'dsh': return args[0] === 'headless' ? args[args.length - 1] : '';
    case 'codex':
    default: return args[args.length - 1] ?? '';
  }
}

// claude -p with no positional prompt and `codex exec -` both read stdin.
const claudePromptIndex = args.indexOf('-p');
const claudeReadsStdin =
  name === 'claude' &&
  claudePromptIndex >= 0 &&
  (!args[claudePromptIndex + 1] || String(args[claudePromptIndex + 1]).startsWith('-'));
const codexReadsStdin = name === 'codex' && args[args.length - 1] === '-';
const stdinPrompt = claudeReadsStdin || codexReadsStdin;
const prompt = stdinPrompt ? (await readStdinText()).trim() : resolvePrompt();
const isResume =
  args.includes('resume') || args.includes('--resume') || args.includes('-S') || args.includes('--session') || args.includes('--continue') || args.includes('--conversation');

function log(line) { process.stderr.write(line + '\n'); }

// Exercises the proxy env the bridge handed us: fetch an absolute URL through
// $HTTPS_PROXY/$HTTP_PROXY and report what came back.
function proxyCheck() {
  const target = (prompt.match(/__PROXY_CHECK__\s+(\S+)/) || [])[1];
  const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY;
  if (!proxyUrl || !target) {
    console.log(`PROXY_MISSING proxy=${proxyUrl ?? 'none'} target=${target ?? 'none'}`);
    process.exit(0);
  }
  let proxy;
  let parsedTarget;
  try {
    proxy = new URL(proxyUrl);
    parsedTarget = new URL(target);
  } catch (error) {
    console.log(`PROXY_BADURL:${error.message}`);
    process.exit(0);
  }
  const req = http.request(
    {
      host: proxy.hostname,
      port: proxy.port || 80,
      method: 'GET',
      path: target,
      headers: { Host: parsedTarget.host },
    },
    (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        console.log(`PROXY_RESULT:${body.trim()} via=${proxyUrl} no_proxy=${process.env.NO_PROXY ?? 'unset'}`);
        process.exit(0);
      });
    },
  );
  req.on('error', (error) => {
    console.log(`PROXY_ERROR:${error.message}`);
    process.exit(0);
  });
  req.end();
}

if (prompt.includes('__PROXY_CHECK__')) {
  proxyCheck();
} else if (prompt.includes('__FAIL__')) {
  log('fatal: simulated provider authentication failure');
  console.error('auth error: no credentials');
  process.exit(3);
} else if (prompt.includes('__NAP__')) {
  log('napping 2.5s');
  setTimeout(() => { console.log('MOCK-CODEX-FRESH napped then finished'); process.exit(0); }, 2500);
} else if (prompt.includes('__SLEEP__')) {
  log('sleeping for 30s');
  setTimeout(() => { console.log('woke up'); process.exit(0); }, 30000);
} else {
  const tag = isResume ? 'FOLLOWUP' : 'FRESH';
  switch (name) {
    case 'codex': {
      const out = flagValue('-o');
      const text = `MOCK-CODEX-${tag} answer for: ${prompt}`;
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th_mock_abc' }));
      console.log(JSON.stringify({ type: 'turn.started' }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'ls', status: 'completed' } }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
      if (out) fs.writeFileSync(out, text + '\n');
      log('codex progress noise on stderr');
      break;
    }
    case 'kimi': {
      console.log(JSON.stringify({ type: 'session.resume_hint', session_id: 'sess_kimi_xyz' }));
      console.log(JSON.stringify({ role: 'assistant', tool_calls: [{ id: 't1' }], content: null }));
      console.log(JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: `MOCK-KIMI-${tag} answer for: ${prompt}` }] }));
      log('kimi thinking trace');
      break;
    }
    case 'opencode': {
      console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses_mock_123' }));
      console.log(JSON.stringify({ type: 'text', sessionID: 'ses_mock_123', part: { type: 'text', text: `MOCK-OPENCODE-${tag} answer for: ${prompt}` } }));
      console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_mock_123' }));
      log('opencode progress');
      break;
    }
    case 'agy': {
      if (prompt.includes('TRIGGER_AGY_ERROR')) {
        console.log(JSON.stringify({ type: 'result', status: 'ERROR', error_message: 'quota exhausted' }));
        break;
      }
      // Mirrors `agy -p ... --output-format json`: an init event, then one
      // terminal result object carrying the answer, conversation id and usage.
      console.log(JSON.stringify({ type: 'init', conversation_id: 'conv_mock_agy', model: 'mock-model', tools: ['read_file'] }));
      console.log(JSON.stringify({
        type: 'result',
        status: 'SUCCESS',
        response: `MOCK-AGY-${tag} answer for: ${prompt}`,
        conversation_id: 'conv_mock_agy',
        usage: { input_tokens: 11, output_tokens: 7, cache_read_tokens: 0 },
        permission_mode: 'dangerously-skip-permissions',
      }));
      log('agy progress noise on stderr');
      break;
    }
    case 'claude': {
      if (prompt.includes('TRIGGER_CLAUDE_JSON_ERROR')) {
        console.log(JSON.stringify({
          type: 'result',
          is_error: true,
          api_error: 'no_credential',
          result: 'Not logged in · Please run /login',
          session_id: 'claude-err-1',
          usage: { input_tokens: 0, output_tokens: 0 },
        }));
        break;
      }

      const sessionId = flagValue('--resume') ?? 'claude-sess-001';
      const answer = `MOCK-CLAUDE-${tag} answer for: ${prompt}`;
      const outputFormatIndex = args.lastIndexOf('--output-format');
      if (outputFormatIndex >= 0 && args[outputFormatIndex + 1] === 'stream-json') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }));
        // Keep interim text distinct so tests can assert the terminal answer is used.
        console.log(JSON.stringify({
          type: 'assistant',
          session_id: sessionId,
          message: { role: 'assistant', content: [{ type: 'text', text: 'CLAUDE-INTERIM-CHUNK' }] },
        }));
      }
      console.log(JSON.stringify({
        type: 'result',
        subtype: 'success',
        session_id: sessionId,
        is_error: false,
        result: answer,
        usage: { input_tokens: 120, output_tokens: 45 },
      }));
      break;
    }
    case 'dsh': {
      console.log(`MOCK-DSH-${tag} answer for: ${prompt}`);
      log('dsh progress');
      break;
    }
    default:
      console.error('unknown mock', name);
      process.exit(2);
  }
  process.exit(0);
}
}
