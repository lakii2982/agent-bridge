// Proxy resolution tests.
//
// Three layers: pure parsing of `scutil --proxy` output, the selection order in
// primeProxy(), and a real end-to-end run where a delegated task's CLI actually
// sends a request through a local HTTP proxy we started.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { childEnv } from '../server/lib/paths.mjs';
import { parseProxyDump, primeProxy, resetProxyCache } from '../server/lib/proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const ROOT = process.env.AB_TEST_ROOT || '/tmp/agent-bridge-test';
const MOCK_BIN = path.join(ROOT, 'bin');
const PROJ = path.join(ROOT, 'proj');
const BRIDGE = path.join(PLUGIN, 'server', 'bridge.mjs');

let pass = 0, fail = 0;
function check(cond, label, detail) {
  if (cond) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}`); if (detail !== undefined) console.log('        ' + JSON.stringify(detail).slice(0, 600)); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Isolate from whatever proxy this shell happens to export.
const HTTP_PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY'];
const PROXY_KEYS = [...HTTP_PROXY_KEYS, 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'AGENT_BRIDGE_PROXY', 'AGENT_BRIDGE_SCUTIL_FILE', 'AGENT_BRIDGE_SNIFF', 'AGENT_BRIDGE_LAUNCHD', 'AGENT_BRIDGE_VERIFY_PROXY'];
const savedEnv = Object.fromEntries(PROXY_KEYS.map((k) => [k, process.env[k]]));
for (const k of PROXY_KEYS) delete process.env[k];

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function socksOnly(env, url) {
  return env.ALL_PROXY === url && env.all_proxy === url && HTTP_PROXY_KEYS.every((key) => env[key] === undefined);
}

const fixtures = path.join(ROOT, 'fixtures');
fs.mkdirSync(fixtures, { recursive: true });

function writeFixture(name, body) {
  const p = path.join(fixtures, name);
  fs.writeFileSync(p, body);
  return p;
}

const SCUTIL_HTTPS = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 0
  HTTPSEnable : 1
  HTTPSPort : 1087
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
}
`;

const SCUTIL_HTTP_ONLY = `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  SOCKSEnable : 0
}
`;

const SCUTIL_SOCKS_ONLY = `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}
`;

const SCUTIL_OFF = `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 0
}
`;

// ---------------------------------------------------------------------------
function startTargetServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`TARGET_OK ${req.url}`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function startProxyServer() {
  const state = { count: 0, paths: [], connectTargets: [] };
  const server = http.createServer((req, res) => {
    state.count += 1;
    state.paths.push(req.url);
    let target;
    try {
      target = new URL(req.url); // proxy requests carry an absolute URL
    } catch {
      res.writeHead(400); res.end('absolute URL required'); return;
    }
    const upstream = http.request(
      { host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: { host: target.host } },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', (e) => { res.writeHead(502); res.end(`upstream error: ${e.message}`); });
    req.pipe(upstream);
  });
  server.on('connect', (req, socket) => {
    state.connectTargets.push(req.url);
    // The probe's target is deliberately unusable; a proxy can report that.
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })));
}

function makeBridge(env) {
  const child = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 1, buf = '';
  child.stdout.on('data', (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const w = pending.get(msg.id); if (w) { pending.delete(msg.id); w(msg); }
    }
  });
  child.stderr.on('data', () => {});
  const rpc = (method, params) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((res, rej) => {
      pending.set(id, res);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 40000);
    });
  };
  const tool = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? '';
    let payload; try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
    return { isError: Boolean(r.result?.isError), payload, text };
  };
  return { child, rpc, tool };
}

async function waitDone(tool, id, ms = 25000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const { payload } = await tool('task_status', { task_id: id });
    if (!['running', 'starting'].includes(payload.status)) return payload;
    await sleep(250);
  }
  throw new Error(`task ${id} did not finish`);
}

try {
  console.log('\n[P1] scutil parsing');
  const httpsDump = parseProxyDump(SCUTIL_HTTPS);
  check(httpsDump.https === 'http://127.0.0.1:1087', 'HTTPS proxy parsed', httpsDump);
  check(httpsDump.http === null, 'disabled HTTP not parsed');
  check(httpsDump.bypass.includes('*.local') && httpsDump.bypass.includes('169.254/16'), 'exceptions list captured', httpsDump.bypass);

  const httpDump = parseProxyDump(SCUTIL_HTTP_ONLY);
  check(httpDump.http === 'http://127.0.0.1:7890', 'HTTP-only proxy parsed', httpDump);
  check(httpDump.https === null, 'missing HTTPS left null');

  const socksDump = parseProxyDump(SCUTIL_SOCKS_ONLY);
  check(socksDump.socks === 'socks5://127.0.0.1:1080', 'SOCKS proxy parsed', socksDump);
  check(socksDump.http === null && socksDump.https === null, 'SOCKS not misreported as HTTP');

  const offDump = parseProxyDump(SCUTIL_OFF);
  check(!offDump.http && !offDump.https && !offDump.socks, 'all-disabled dump yields nothing', offDump);

  console.log('\n[P2] selection order');
  // These fixtures declare ports nothing is listening on; liveness checking is
  // exercised on its own in P2b below.
  process.env.AGENT_BRIDGE_VERIFY_PROXY = '0';
  process.env.AGENT_BRIDGE_SCUTIL_FILE = writeFixture('https.txt', SCUTIL_HTTPS);
  process.env.AGENT_BRIDGE_SNIFF = '0';
  resetProxyCache();
  let info = await primeProxy();
  check(info.source === 'system', 'system proxy used', info);
  check(info.env.HTTPS_PROXY === 'http://127.0.0.1:1087', 'HTTPS_PROXY exported', info.env.HTTPS_PROXY);
  check(info.env.https_proxy === 'http://127.0.0.1:1087', 'lowercase exported too', info.env.https_proxy);
  check(String(info.env.NO_PROXY).includes('127.0.0.1'), 'loopback excluded from proxying', info.env.NO_PROXY);
  check(String(info.env.NO_PROXY).includes('*.local'), 'system exceptions merged in', info.env.NO_PROXY);
  check(info.env.NODE_USE_ENV_PROXY === '1', 'NODE_USE_ENV_PROXY set for Node fetch');

  process.env.AGENT_BRIDGE_SCUTIL_FILE = writeFixture('socks.txt', SCUTIL_SOCKS_ONLY);
  resetProxyCache();
  info = await primeProxy();
  check(info.env.ALL_PROXY === 'socks5://127.0.0.1:1080', 'SOCKS exported as ALL_PROXY', info.env.ALL_PROXY);
  check(info.env.HTTPS_PROXY === undefined, 'no fake HTTPS proxy when only SOCKS exists', info.env.HTTPS_PROXY);

  process.env.AGENT_BRIDGE_PROXY = 'http://127.0.0.1:9999';
  resetProxyCache();
  info = await primeProxy();
  check(info.source === 'AGENT_BRIDGE_PROXY' && info.env.HTTPS_PROXY === 'http://127.0.0.1:9999', 'explicit override wins over system', info);

  process.env.HTTPS_PROXY = 'http://127.0.0.1:4444';
  process.env.http_proxy = process.env.HTTPS_PROXY;
  process.env.NODE_USE_ENV_PROXY = '1';
  for (const scheme of ['socks', 'socks4', 'socks5', 'socks5h']) {
    const url = `${scheme}://127.0.0.1:1080`;
    process.env.AGENT_BRIDGE_PROXY = url;
    resetProxyCache();
    info = await primeProxy();
    check(info.source === 'AGENT_BRIDGE_PROXY' && info.url === null && info.socks === url && socksOnly(info.env, url),
      `explicit ${scheme} uses only ALL_PROXY and all_proxy`, info);
  }
  check(socksOnly(childEnv(), process.env.AGENT_BRIDGE_PROXY), 'SOCKS override clears inherited HTTP proxy variables in child env');
  delete process.env.http_proxy;
  delete process.env.NODE_USE_ENV_PROXY;

  process.env.AGENT_BRIDGE_PROXY = 'none';
  resetProxyCache();
  info = await primeProxy();
  check(info.source === 'disabled' && info.env.HTTPS_PROXY === undefined, 'explicit disable works', info);

  delete process.env.AGENT_BRIDGE_PROXY;
  resetProxyCache();
  info = await primeProxy();
  check(info.source === 'env:HTTPS_PROXY' && info.env.HTTPS_PROXY === 'http://127.0.0.1:4444', 'inherited env respected', info);
  delete process.env.HTTPS_PROXY;

  const inheritedSocks = 'socks5://127.0.0.1:1080';
  process.env.ALL_PROXY = inheritedSocks;
  resetProxyCache();
  info = await primeProxy();
  check(info.source === 'env:ALL_PROXY' && info.url === null && info.socks === inheritedSocks && socksOnly(info.env, inheritedSocks),
    'inherited SOCKS uses only ALL_PROXY and all_proxy', info);
  delete process.env.ALL_PROXY;

  console.log('\n[P2b] stale declared proxy is skipped');
  delete process.env.AGENT_BRIDGE_VERIFY_PROXY;
  const live = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve));
  const livePort = live.address().port;
  const dumpFor = (port) => `HTTPSEnable : 1
HTTPSPort : ${port}
HTTPSProxy : 127.0.0.1
HTTPEnable : 0
SOCKSEnable : 0
`;

  process.env.AGENT_BRIDGE_SCUTIL_FILE = writeFixture('live.txt', dumpFor(livePort));
  resetProxyCache();
  info = await primeProxy();
  check(info.source === 'system' && info.env.HTTPS_PROXY === `http://127.0.0.1:${livePort}`, 'live system proxy used', info);

  await new Promise((resolve) => live.close(resolve));
  process.env.AGENT_BRIDGE_SCUTIL_FILE = writeFixture('dead.txt', dumpFor(livePort));
  process.env.HTTPS_PROXY = `http://127.0.0.1:${livePort}`;
  resetProxyCache();
  info = await primeProxy();
  check(info.source === 'direct', 'dead proxy not trusted', info);
  check(/not listening/.test(info.detail), 'stale value reported in detail', info.detail);
  check(info.env.HTTPS_PROXY === undefined, 'stale value not exported to children', info.env);
  delete process.env.HTTPS_PROXY;

  console.log('\n[P2c] sniffing verifies HTTP CONNECT');
  const target = await startTargetServer();
  const proxy = await startProxyServer();
  process.env.AGENT_BRIDGE_SCUTIL_FILE = writeFixture('off.txt', SCUTIL_OFF);
  delete process.env.AGENT_BRIDGE_SNIFF;

  resetProxyCache();
  info = await primeProxy({ sniffPorts: [target.port] });
  check(info.source === 'direct', 'plain HTTP server is rejected during sniffing', info);

  resetProxyCache();
  info = await primeProxy({ sniffPorts: [target.port, proxy.port] });
  check(info.source === 'sniffed' && info.env.HTTPS_PROXY === `http://127.0.0.1:${proxy.port}`,
    'CONNECT proxy is adopted during sniffing', info);
  check(proxy.state.connectTargets.includes('127.0.0.1:9'), 'sniffing sent a CONNECT request to the probe target');

  process.env.AGENT_BRIDGE_SNIFF = '0';
  resetProxyCache();
  info = await primeProxy({ sniffPorts: [proxy.port] });
  check(info.source === 'direct', 'sniffing can be disabled even when a CONNECT proxy is available', info);

  console.log('\n[P3] real request through a real proxy, via a delegated task');
  const bridge = makeBridge({
    ...process.env,
    PATH: `${MOCK_BIN}:${process.env.PATH}`,
    AGENT_BRIDGE_HOME: path.join(ROOT, 'state'),
    AGENT_BRIDGE_WORK: path.join(ROOT, 'work'),
    AGENT_BRIDGE_PROXY: `http://127.0.0.1:${proxy.port}`,
    AGENT_BRIDGE_SNIFF: '0',
  });
  await bridge.rpc('initialize', {});

  const targetUrl = `http://127.0.0.1:${target.port}/hello`;
  const task = await bridge.tool('delegate_task', { agent: 'codex', prompt: `proxy probe __PROXY_CHECK__ ${targetUrl}`, cwd: PROJ });
  check(!task.isError, 'task accepted', task.payload);
  const done = await waitDone(bridge.tool, task.payload.task_id);
  check(done.status === 'succeeded', `task succeeded (${done.status})`, done.error);
  const result = await bridge.tool('task_result', { task_id: task.payload.task_id });
  check(/PROXY_RESULT:TARGET_OK/.test(result.payload.result), 'request reached the target through the proxy', result.payload.result);
  check(proxy.state.count >= 1, `proxy handled ${proxy.state.count} request(s)`);
  check(proxy.state.paths.some((p) => p.includes('/hello')), 'proxy saw the absolute target URL', proxy.state.paths);
  check(/no_proxy=.*127\.0\.0\.1/.test(result.payload.result), 'child received NO_PROXY for loopback', result.payload.result.slice(0, 300));

  const hostInfo = await bridge.tool('list_agents', {});
  check(hostInfo.payload.host.proxy.source === 'AGENT_BRIDGE_PROXY', 'list_agents reports proxy source', hostInfo.payload.host.proxy);
  check(String(hostInfo.payload.host.proxy.no_proxy).includes('127.0.0.1'), 'list_agents reports no_proxy', hostInfo.payload.host.proxy);

  console.log('\n[P4] proxy can be disabled for a run');
  bridge.child.kill('SIGTERM');
  const direct = makeBridge({
    ...process.env,
    PATH: `${MOCK_BIN}:${process.env.PATH}`,
    AGENT_BRIDGE_HOME: path.join(ROOT, 'state'),
    AGENT_BRIDGE_WORK: path.join(ROOT, 'work'),
    AGENT_BRIDGE_PROXY: 'none',
    AGENT_BRIDGE_SNIFF: '0',
  });
  await direct.rpc('initialize', {});
  const off = await direct.tool('delegate_task', { agent: 'codex', prompt: `proxy probe __PROXY_CHECK__ ${targetUrl}`, cwd: PROJ });
  const offDone = await waitDone(direct.tool, off.payload.task_id);
  const offResult = await direct.tool('task_result', { task_id: off.payload.task_id });
  check(offDone.status === 'succeeded', 'task still runs without a proxy', offDone.error);
  check(/PROXY_MISSING/.test(offResult.payload.result), 'no proxy env leaked into the child when disabled', offResult.payload.result);
  direct.child.kill('SIGTERM');

  target.server.close();
  proxy.server.close();

  console.log(`\n=== ${pass} passed, ${fail} failed ===`);
} catch (error) {
  fail++;
  console.log('HARNESS ERROR:', error.stack);
} finally {
  restoreEnv();
  setTimeout(() => process.exit(fail === 0 ? 0 : 1), 300);
}
