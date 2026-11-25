// Proxy resolution for child CLI processes.
//
// Why this file exists: the CLIs are Node/Rust/Go programs launched by us, not
// by the user's shell. A fully transparent system proxy (QuickQ and friends)
// does NOT reach them:
//   - Node's fetch/undici ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY is on.
//   - Several CLIs only read uppercase vars, others only lowercase.
//   - If we set a proxy without NO_PROXY, the CLI's own loopback calls (opencode's
//     local server on 127.0.0.1:4096, `kimi web` on 127.0.0.1:58627) get routed
//     into the proxy and fail.
//
// So: resolve a proxy once, export both cases, always exclude loopback, and make
// the whole thing overridable + measurable (see doctor.mjs).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

/** Local proxy ports worth trying when nothing else is declared. */
const CANDIDATE_PORTS = [1087, 7890, 7891, 1080, 10809, 10808, 6152, 8118, 8888];

const LOOPBACK_BYPASS = ['localhost', '127.0.0.1', '::1', '0.0.0.0', '*.local'];

let cached = null;

/** Parse `scutil --proxy` output (macOS) into a proxy description. */
export function parseProxyDump(text) {
  const field = (name) => {
    const match = text.match(new RegExp(`^\\s*${name}\\s*:\\s*(.+?)\\s*$`, 'm'));
    return match ? match[1].trim() : null;
  };
  const isOn = (name) => field(name) === '1';

  const result = { http: null, https: null, socks: null, bypass: [] };

  if (isOn('HTTPSEnable') && field('HTTPSProxy')) {
    result.https = `http://${field('HTTPSProxy')}:${field('HTTPSPort') ?? '80'}`;
  }
  if (isOn('HTTPEnable') && field('HTTPProxy')) {
    result.http = `http://${field('HTTPProxy')}:${field('HTTPPort') ?? '80'}`;
  }
  if (isOn('SOCKSEnable') && field('SOCKSProxy')) {
    result.socks = `socks5://${field('SOCKSProxy')}:${field('SOCKSPort') ?? '1080'}`;
  }

  // ExceptionsList is an scutil array block: values appear as "0 : *.local".
  const block = text.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/);
  if (block) {
    for (const line of block[1].split('\n')) {
      const entry = line.match(/^\s*\d+\s*:\s*(\S+)\s*$/);
      // `0 : on` is scutil's boolean marker, not an exception domain.
      if (entry && entry[1] !== 'on' && entry[1] !== 'off') result.bypass.push(entry[1]);
    }
  }
  return result;
}

function readScutilDump() {
  const fixture = process.env.AGENT_BRIDGE_SCUTIL_FILE;
  if (fixture) {
    try {
      return fs.readFileSync(fixture, 'utf8');
    } catch {
      return null;
    }
  }
  if (process.platform !== 'darwin') return null;
  try {
    return execFileSync('/usr/sbin/scutil', ['--proxy'], {
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

/**
 * macOS launchd environment. QuickQ and similar clients publish HTTP(S)_PROXY
 * there on every start, so it carries the *current* port even when this process
 * was launched earlier and still holds an older value in its own env.
 */
function launchdEnvProxy() {
  if (process.platform !== 'darwin') return null;
  // Hermetic test runs stub scutil with a fixture and must not see the host's
  // launchd environment; AGENT_BRIDGE_LAUNCHD=0 turns the layer off by hand.
  if (process.env.AGENT_BRIDGE_SCUTIL_FILE || process.env.AGENT_BRIDGE_LAUNCHD === '0') return null;
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    try {
      const value = execFileSync('/bin/launchctl', ['getenv', key], {
        timeout: 2000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (value) return { url: value, source: `launchd:${key}` };
    } catch {
      // key not set in the launchd environment
    }
  }
  return null;
}

/** Liveness checking can be turned off for hermetic tests. */
function verifyEnabled() {
  return !/^(0|off|false|no)$/i.test(process.env.AGENT_BRIDGE_VERIFY_PROXY ?? '');
}

/** Is the declared proxy actually listening? A stale value is worse than none. */
async function proxyIsAlive(url, timeoutMs = 400) {
  if (!verifyEnabled()) return true;
  try {
    const parsed = new URL(url.includes('://') ? url : `http://${url}`);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    const port = Number(parsed.port) || (parsed.protocol.startsWith('socks') ? 1080 : 80);
    return await portIsOpen(host, port, timeoutMs);
  } catch {
    return false;
  }
}

/** Proxy clients we can recognise by process name when sniffing. */
const PROXY_APP = /quickq|clash|mihomo|surge|stash|v2ray|xray|sing-?box|shadowsocks|ss-local|trojan|loon|quantumult|tunnelblick|hiddify|nekoray|clashx/i;

/**
 * Listening ports owned by a recognised proxy client. QuickQ picks a new port
 * on every launch, so a fixed candidate list cannot cover it.
 */
function proxyAppPorts() {
  if (process.platform !== 'darwin') return [];
  let out = '';
  try {
    out = execFileSync('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      timeout: 4000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
    out = typeof error?.stdout === 'string' ? error.stdout : '';
  }
  const ports = new Set();
  for (const line of out.split('\n')) {
    if (!PROXY_APP.test(line)) continue;
    const match = line.match(/:(\d+) \(LISTEN\)/);
    if (match) ports.add(Number(match[1]));
  }
  return [...ports];
}

function portIsOpen(host, port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

/** First open port from the candidate list, then any port a proxy client owns. */
async function sniffLocalProxy(host = '127.0.0.1') {
  for (const port of CANDIDATE_PORTS) {
    if (await portIsOpen(host, port)) return `http://${host}:${port}`;
  }
  for (const port of proxyAppPorts()) {
    if (CANDIDATE_PORTS.includes(port)) continue;
    if (await portIsOpen(host, port)) return `http://${host}:${port}`;
  }
  return null;
}

function existingEnvProxy() {
  const candidates = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
  ];
  for (const key of candidates) {
    const value = process.env[key];
    if (value && value.trim()) return { url: value.trim(), source: `env:${key}` };
  }
  return null;
}

function buildEnv({ url, socks, bypass }) {
  const env = {};
  const exhaust = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];

  if (url) {
    for (const key of exhaust) env[key] = url;
  }
  if (socks) {
    for (const key of ['ALL_PROXY', 'all_proxy']) env[key] = socks;
    // If SOCKS is all we have, do not pretend it is an HTTP proxy: CLIs that
    // only speak HTTP CONNECT fail confusingly otherwise.
    if (!url) {
      for (const key of exhaust) delete env[key];
    }
  } else if (url) {
    for (const key of ['ALL_PROXY', 'all_proxy']) env[key] = url;
  }

  const mergedBypass = [...new Set([...LOOPBACK_BYPASS, ...(bypass ?? []), ...splitList(process.env.NO_PROXY)])];
  const noProxy = mergedBypass.join(',');
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;

  // Node >= 24 honours env proxies for built-in fetch only with this flag set;
  // ignored by other runtimes, so it is safe to always provide.
  if (url || socks) env.NODE_USE_ENV_PROXY = '1';

  return env;
}

function splitList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Resolve the proxy configuration once per process.
 * Order: explicit override -> existing env -> macOS system proxy -> local port sniff.
 */
export async function primeProxy() {
  if (cached) return cached;

  const explicit = (process.env.AGENT_BRIDGE_PROXY ?? '').trim();
  if (/^(none|off|false|0)$/i.test(explicit)) {
    cached = { env: {}, source: 'disabled', url: null, socks: null, detail: 'AGENT_BRIDGE_PROXY disabled proxying' };
    return cached;
  }

  if (explicit) {
    const url = explicit;
    cached = {
      env: buildEnv({ url }),
      source: 'AGENT_BRIDGE_PROXY',
      url,
      socks: null,
      detail: `explicit override ${url}`,
    };
    return cached;
  }

  // Declared proxies are only trusted while they are actually listening. A
  // client that sets its env once and changes port on every restart (QuickQ)
  // leaves dead values behind in both launchd and our inherited environment.
  const declared = [launchdEnvProxy(), existingEnvProxy()].filter(Boolean);
  const stale = [];
  for (const candidate of declared) {
    if (await proxyIsAlive(candidate.url)) {
      cached = {
        env: buildEnv({ url: candidate.url }),
        source: candidate.source,
        url: candidate.url,
        socks: null,
        detail: `inherited from ${candidate.source}`,
      };
      return cached;
    }
    stale.push(`${candidate.source} (${candidate.url}) is not listening`);
  }

  const dump = readScutilDump();
  if (dump) {
    const parsed = parseProxyDump(dump);
    const url = parsed.https ?? parsed.http;
    if (url && (await proxyIsAlive(url))) {
      cached = {
        env: buildEnv({ url, socks: parsed.socks, bypass: parsed.bypass }),
        source: 'system',
        url,
        socks: parsed.socks,
        bypass: parsed.bypass,
        detail: `macOS system proxy ${url}${parsed.socks ? ` (+ socks ${parsed.socks})` : ''}`,
      };
      return cached;
    }
    if (url) stale.push(`system proxy ${url} is not listening`);
    if (parsed.socks) {
      const socksAlive = await proxyIsAlive(parsed.socks);
      if (socksAlive) {
        cached = {
          env: buildEnv({ socks: parsed.socks, bypass: parsed.bypass }),
          source: 'system',
          url: null,
          socks: parsed.socks,
          bypass: parsed.bypass,
          detail: `macOS system SOCKS proxy ${parsed.socks} (no HTTP proxy; HTTP-only CLIs will not use it)`,
        };
        return cached;
      }
      stale.push(`system SOCKS proxy ${parsed.socks} is not listening`);
    }
  }

  if (process.env.AGENT_BRIDGE_SNIFF !== '0') {
    const sniffed = await sniffLocalProxy();
    if (sniffed) {
      cached = {
        env: buildEnv({ url: sniffed }),
        source: 'sniffed',
        url: sniffed,
        socks: null,
        detail: `no usable declared proxy; found a listener on ${sniffed}`,
      };
      return cached;
    }
  }

  cached = {
    env: buildEnv({}),
    source: 'direct',
    url: null,
    socks: null,
    detail: stale.length
      ? `no usable proxy; connections go direct (ignored: ${stale.join('; ')})`
      : 'no proxy detected; connections go direct',
  };
  return cached;
}

export function proxyEnv() {
  return cached?.env ?? buildEnv({});
}

export function proxyInfo() {
  return (
    cached ?? {
      env: {},
      source: 'unprimed',
      url: null,
      socks: null,
      detail: 'proxy detection has not run yet',
    }
  );
}

/** Reachability probe used by doctor: can we reach host:port at all? */
export async function canReach(host, port, timeoutMs = 4000) {
  return portIsOpen(host, port, timeoutMs);
}

export function resetProxyCache() {
  cached = null;
}
