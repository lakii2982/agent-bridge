#!/usr/bin/env node
// Mock agent CLI used by the test suites. Behaviour keys off the invoked
// basename (the tests symlink this file to codex/kimi/opencode), so the
// adapters under test see realistic output shapes without running a real model.

import fs from 'node:fs';
import http from 'node:http';

const name = process.argv[1].split('/').pop();
const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log(`${name} 9.9.9-mock`);
  process.exit(0);
}

// Help text covering every flag the adapters rely on, so doctor's flag check can
// be exercised end to end. MOCK_HELP_MISSING=--sandbox simulates upstream drift.
if (args.includes('--help') || args.includes('-h')) {
  const flags = ['--sandbox', '--json', '-o', '-p', '--output-format', '-S', '-m', '--auto', '--format', '--session', '--continue', '--profile', 'resume', '--conversation', '--dangerously-skip-permissions', '--model', '--effort', '--agent'];
  const missing = (process.env.MOCK_HELP_MISSING ?? '').split(',').filter(Boolean);
  console.log(`Usage: ${name} [options]`);
  for (const flag of flags) {
    if (!missing.includes(flag)) console.log(`  ${flag}   (mock flag)`);
  }
  process.exit(0);
}

function flagValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

// Prompt position differs per CLI's real grammar.
function resolvePrompt() {
  switch (name) {
    case 'kimi': return flagValue('-p') ?? '';
    case 'agy': return flagValue('-p') ?? '';
    case 'opencode': return args[1] ?? '';
    case 'codex':
    default: return args[args.length - 1] ?? '';
  }
}

const prompt = resolvePrompt();
const isResume =
  args.includes('resume') || args.includes('-S') || args.includes('--session') || args.includes('--continue') || args.includes('--conversation');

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
    default:
      console.error('unknown mock', name);
      process.exit(2);
  }
  process.exit(0);
}
