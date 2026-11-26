#!/usr/bin/env node
// Minimal ACP (Agent Client Protocol) client probe.
//
//   node tools/acp-probe.mjs <binary> [args...]
//
// Spawns <binary> with [args...] and speaks just enough ACP to verify the
// wire: initialize -> initialized -> session/new. Prints every message the
// server sends, then kills the child. No prompt is ever sent, so no model is
// invoked and nothing costs tokens.
//
// Exit codes: 0 = initialize answered; 1 = timeout/error before initialize.

import { spawn } from 'node:child_process';

const [bin, ...args] = process.argv.slice(2);
if (!bin) {
  console.error('usage: node tools/acp-probe.mjs <binary> [args...]');
  process.exit(2);
}

const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
let nextId = 0;
let sawInitialize = false;

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(method, params) {
  const id = ++nextId;
  send({ jsonrpc: '2.0', id, method, params });
  return id;
}

const deadline = setTimeout(() => {
  console.log(`\n[probe] no initialize response within 20s (sawInitialize=${sawInitialize})`);
  child.kill('SIGKILL');
  process.exit(sawInitialize ? 0 : 1);
}, 20000);

child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.log('[non-json]', line.slice(0, 200));
      continue;
    }
    console.log('<<', JSON.stringify(msg).slice(0, 2000));
    if (msg.id === 1) {
      sawInitialize = true;
      send({ jsonrpc: '2.0', method: 'initialized', params: {} });
      // A session is cheap (no model call until prompt); ask for one to learn
      // what session ids look like and whether session/new is accepted.
      request('session/new', { cwd: process.cwd(), mcpServers: [] });
      setTimeout(() => {
        child.kill('SIGKILL');
        clearTimeout(deadline);
        process.exit(0);
      }, 3000);
    }
  }
});
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d}`));
child.on('exit', (code) => {
  console.log(`[probe] child exited ${code}`);
  clearTimeout(deadline);
  process.exit(sawInitialize ? 0 : 1);
});

request('initialize', {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
});
