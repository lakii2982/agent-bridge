// Manifest consistency checks.
//
// The plugin is declared in two ecosystems — Claude (.claude-plugin/) and
// Codex (.codex-plugin/ + .agents/plugins/) — plus the VERSION constant in
// server/bridge.mjs. Nothing links them mechanically, so this suite is what
// keeps a release from shipping with mismatched names, versions, or a Codex
// MCP declaration that drifts from the launcher's reality.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function readJson(rel) {
  const file = path.join(PLUGIN, rel);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    check(`${rel} parses as JSON`, false, String(error.message || error));
    return null;
  }
}

console.log('manifests');

const claudePlugin = readJson('.claude-plugin/plugin.json');
const claudeMarket = readJson('.claude-plugin/marketplace.json');
const codexPlugin = readJson('.codex-plugin/plugin.json');
const codexMarket = readJson('.agents/plugins/marketplace.json');
const claudeMcp = readJson('.mcp.json');
const codexMcp = readJson('.mcp.codex.json');
const bridgeSrc = fs.readFileSync(path.join(PLUGIN, 'server', 'bridge.mjs'), 'utf8');
const bridgeVersion = bridgeSrc.match(/const VERSION = '([^']+)'/)?.[1] ?? null;

// --- names ---------------------------------------------------------------
check('claude plugin name is agent-bridge', claudePlugin?.name === 'agent-bridge');
check('codex plugin name matches claude', codexPlugin?.name === claudePlugin?.name);
check(
  'marketplace names match across ecosystems',
  codexMarket?.name === claudeMarket?.name,
  `${codexMarket?.name} vs ${claudeMarket?.name}`,
);

// --- versions stay in lockstep --------------------------------------------
const versions = {
  '.claude-plugin/plugin.json': claudePlugin?.version,
  '.claude-plugin/marketplace.json': claudeMarket?.plugins?.[0]?.version,
  '.codex-plugin/plugin.json': codexPlugin?.version,
  'server/bridge.mjs VERSION': bridgeVersion,
};
const distinct = [...new Set(Object.values(versions))];
check(
  'all four version strings agree',
  distinct.length === 1 && Boolean(distinct[0]),
  Object.entries(versions).map(([k, v]) => `${k}=${v}`).join(', '),
);

// --- codex marketplace entry ----------------------------------------------
const entry = codexMarket?.plugins?.find((p) => p.name === codexPlugin?.name);
check('codex marketplace lists the plugin', Boolean(entry));
check(
  'codex marketplace source is the repo root',
  entry?.source?.source === 'local' && entry?.source?.path === './',
  JSON.stringify(entry?.source),
);
check(
  'codex marketplace entry has policy and category',
  Boolean(entry?.policy?.installation && entry?.policy?.authentication && entry?.category),
);

// --- codex plugin manifest -------------------------------------------------
check('codex manifest points at ./skills/', codexPlugin?.skills === './skills/');
check(
  'skills directory exists with the agent-bridge SKILL.md',
  fs.existsSync(path.join(PLUGIN, 'skills', 'agent-bridge', 'SKILL.md')),
);
const mcpRef = codexPlugin?.mcpServers;
check('codex manifest points at ./.mcp.codex.json', mcpRef === './.mcp.codex.json');
check(
  'the referenced MCP file exists',
  typeof mcpRef === 'string' && fs.existsSync(path.join(PLUGIN, mcpRef)),
);

// --- MCP server declarations ------------------------------------------------
const claudeServer = claudeMcp?.mcpServers?.['agent-bridge'];
check('claude .mcp.json declares agent-bridge', Boolean(claudeServer));
check(
  'claude server launches via ${CLAUDE_PLUGIN_ROOT}/bin/launch.sh',
  claudeServer?.command === '/bin/sh' &&
    claudeServer?.args?.[0] === '${CLAUDE_PLUGIN_ROOT}/bin/launch.sh',
  JSON.stringify(claudeServer),
);

const codexServer = codexMcp?.mcpServers?.['agent-bridge'];
check('codex .mcp.codex.json declares agent-bridge', Boolean(codexServer));
// Codex's Agent Plugins validator only accepts a bare executable name or a
// contained ./ path as the command — an absolute path or ${...} here would be
// rejected at load time.
check(
  'codex server command is the contained ./bin/launch.sh',
  codexServer?.command === './bin/launch.sh',
  JSON.stringify(codexServer?.command),
);
check('codex server cwd is the plugin root', codexServer?.cwd === '.');
check(
  'codex server pre-approves its tools (unattended full-autonomy semantics)',
  codexServer?.default_tools_approval_mode === 'approve',
);
check(
  'the launcher exists and is executable',
  (() => {
    try {
      fs.accessSync(path.join(PLUGIN, 'bin', 'launch.sh'), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  })(),
);

console.log(`manifests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
