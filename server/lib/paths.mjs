// Host-side environment discovery.
//
// The MCP server is spawned by a desktop app, so `process.env.PATH` is often a
// shell-less minimum. Every binary lookup therefore goes through hostPath(),
// which asks the user's login shell once and caches the answer.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { proxyEnv } from './proxy.mjs';

const FALLBACK_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/opt/local/bin',
  path.join(os.homedir(), '.local/bin'),
  path.join(os.homedir(), '.bun/bin'),
  path.join(os.homedir(), '.npm-global/bin'),
  path.join(os.homedir(), '.volta/bin'),
  path.join(os.homedir(), '.deno/bin'),
  path.join(os.homedir(), 'Library/pnpm'),
  path.join(os.homedir(), '.yarn/bin'),
];

let cachedPath = null;

function mergePath(base, extra) {
  const seen = new Set();
  const out = [];
  for (const dir of [...base, ...extra]) {
    if (!dir) continue;
    if (!seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(':');
}

/** PATH with fallbacks applied, without asking a shell. */
export function basePath() {
  const current = (process.env.PATH || '').split(':').filter(Boolean);
  return mergePath(current, FALLBACK_DIRS);
}

/**
 * PATH resolved via the user's login shell, merged with fallbacks.
 * Falls back to basePath() when the shell is unavailable or slow.
 */
export function hostPath() {
  if (cachedPath) return cachedPath;
  // The bridge resolves PATH once (login shell + fallbacks) and hands the
  // result to every detached runner. A runner is a brand-new process, so
  // without this it would pay for its own login-shell spawn on every task.
  const inherited = process.env.AGENT_BRIDGE_HOST_PATH;
  if (inherited && inherited.includes('/')) {
    cachedPath = inherited;
    return cachedPath;
  }
  let resolved = basePath();
  const shell = process.env.SHELL || '/bin/zsh';
  try {
    // -l so login profiles apply; non-interactive so rc side effects (prompts,
    // aliases, slow plugins) do not run just to read PATH.
    const out = execFileSync(shell, ['-lc', 'printf "%s" "$PATH"'], {
      timeout: 6000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const cleaned = String(out)
      .trim()
      .split('\n')
      .filter(Boolean)
      .pop();
    if (cleaned && cleaned.includes('/')) {
      resolved = mergePath(cleaned.split(':'), basePath().split(':'));
    }
  } catch {
    // Shell unavailable, timed out, or printed nothing usable.
  }
  cachedPath = resolved;
  return resolved;
}

export function resetPathCache() {
  cachedPath = null;
}

/**
 * Resolve an executable the way `which` would, across the host PATH.
 * Returns an absolute path, or null.
 */
export function which(bin, pathString = hostPath()) {
  if (!bin) return null;
  if (bin.includes('/')) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  for (const dir of pathString.split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Proxy env for child processes. Delegated to lib/proxy.mjs, which resolves one
 * working proxy (system / explicit / sniffed), exports both env cases, and always
 * excludes loopback so a CLI's own local server keeps working.
 * primeProxy() must have run first — bridge.mjs and runner.mjs await it at boot.
 */
export function systemProxyEnv() {
  return proxyEnv();
}

/** Environment handed to child CLI processes. */
export function childEnv(extra = {}) {
  const env = {
    ...process.env,
    PATH: hostPath(),
    // Keep output free of interactive prompting and colour codes.
    NO_COLOR: process.env.NO_COLOR ?? '1',
    TERM: process.env.TERM ?? 'dumb',
    CI: process.env.CI ?? '1',
  };
  const proxy = systemProxyEnv();
  // Clear inherited proxy settings that are absent from the selected config.
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    if (!(key in proxy)) delete env[key];
  }
  if (proxy.ALL_PROXY && !proxy.HTTP_PROXY) delete env.NODE_USE_ENV_PROXY;
  return { ...env, ...proxy, ...extra };
}

export function expandHome(input) {
  if (!input) return input;
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function isGitRepo(dir) {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
      timeout: 4000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnv(),
    });
    return out.trim() === 'true';
  } catch {
    return false;
  }
}
