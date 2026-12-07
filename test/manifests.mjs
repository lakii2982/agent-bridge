// Manifest consistency checks.
//
// Check the Claude Code, Codex, Antigravity, and DSH manifests against their
// shared release metadata and each host's launcher and asset requirements.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const DESCRIPTION = 'Delegate independent work to local agent CLIs (Codex, Claude Code, Kimi Code, OpenCode, Antigravity, DeepSeek Harness) as asynchronous external subagents over ACP or exec.';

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

function readText(rel) {
  try {
    return fs.readFileSync(path.join(PLUGIN, rel), 'utf8');
  } catch (error) {
    check(`${rel} is readable`, false, String(error.message || error));
    return '';
  }
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasThreePrompts(value) {
  return Array.isArray(value) && value.length === 3 && value.every(hasText);
}

console.log('manifests');

const claudePlugin = readJson('.claude-plugin/plugin.json');
const claudeMarket = readJson('.claude-plugin/marketplace.json');
const codexPlugin = readJson('.codex-plugin/plugin.json');
const codexMarket = readJson('.agents/plugins/marketplace.json');
const claudeMcp = readJson('.mcp.json');
const codexMcp = readJson('.mcp.codex.json');
const antigravityPlugin = readJson('plugin.json');
const antigravityMcp = readJson('mcp_config.json');
const dshPackage = readJson('package.json');
const bridgeSrc = readText('server/bridge.mjs');
const bridgeVersion = bridgeSrc.match(/const VERSION = '([^']+)'/)?.[1] ?? null;
const claudeEntry = claudeMarket?.plugins?.find((plugin) => plugin.name === 'agent-bridge');

// --- names ---------------------------------------------------------------
check('claude plugin name is agent-bridge', claudePlugin?.name === 'agent-bridge');
check('codex plugin name matches claude', codexPlugin?.name === claudePlugin?.name);
check('antigravity plugin name is agent-bridge', antigravityPlugin?.name === 'agent-bridge');
check('dsh package name is agent-bridge', dshPackage?.name === 'agent-bridge');
check(
  'marketplace names match across ecosystems',
  codexMarket?.name === claudeMarket?.name,
  `${codexMarket?.name} vs ${claudeMarket?.name}`,
);

// --- versions stay in lockstep --------------------------------------------
const versions = {
  '.claude-plugin/plugin.json': claudePlugin?.version,
  '.claude-plugin/marketplace.json': claudeEntry?.version,
  '.codex-plugin/plugin.json': codexPlugin?.version,
  'plugin.json': antigravityPlugin?.version,
  'package.json': dshPackage?.version,
  'server/bridge.mjs VERSION': bridgeVersion,
};
const distinct = new Set(Object.values(versions));
check(
  'all six version strings agree',
  distinct.size === 1 && hasText(bridgeVersion),
  Object.entries(versions).map(([k, v]) => `${k}=${v}`).join(', '),
);

// --- shared description and keywords -------------------------------------
const descriptions = {
  '.claude-plugin/plugin.json': claudePlugin?.description,
  '.claude-plugin/marketplace.json': claudeEntry?.description,
  '.codex-plugin/plugin.json': codexPlugin?.description,
  'plugin.json': antigravityPlugin?.description,
  'package.json': dshPackage?.description,
};
for (const [file, description] of Object.entries(descriptions)) {
  check(`${file} has the shared description`, description === DESCRIPTION);
}
for (const [label, manifest] of [
  ['claude plugin', claudePlugin],
  ['claude marketplace entry', claudeEntry],
  ['codex plugin', codexPlugin],
]) {
  check(
    `${label} keywords include claude`,
    Array.isArray(manifest?.keywords) && manifest.keywords.includes('claude'),
  );
}

// --- claude marketplace entry ---------------------------------------------
check('claude marketplace lists the plugin at the repo root', claudeEntry?.source === './');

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
const codexInterface = codexPlugin?.interface;
const shortDescription = 'Delegate tasks asynchronously to local Claude Code, Codex, Kimi, Antigravity, OpenCode, and DSH CLIs';
check(
  'codex interface has the display name, short description, developer and category',
  codexInterface?.displayName === 'Agent Bridge' &&
    codexInterface?.shortDescription === shortDescription &&
    codexInterface?.developerName === 'lakii2982' &&
    codexInterface?.category === 'Developer Tools',
);
const longDescription = codexInterface?.longDescription;
const sentences = hasText(longDescription)
  ? longDescription.trim().split(/[.!?]+(?:\s+|$)/).filter(Boolean)
  : [];
check(
  'codex interface long description contains one or two sentences',
  sentences.length >= 1 && sentences.length <= 2 && /[.!?]$/.test(longDescription.trim()),
);
check(
  'codex interface has the expected capabilities, prompts and brand color',
  isDeepStrictEqual(codexInterface?.capabilities, ['Interactive', 'Write']) &&
    hasThreePrompts(codexInterface?.defaultPrompt) &&
    codexInterface?.brandColor === '#2563EB',
);
check(
  'codex interface points both icons to the shared logo and has an empty screenshots array',
  codexInterface?.composerIcon === './assets/logo.svg' &&
    codexInterface?.logo === './assets/logo.svg' &&
    fs.existsSync(path.join(PLUGIN, 'assets', 'logo.svg')) &&
    isDeepStrictEqual(codexInterface?.screenshots, []),
);

// --- antigravity plugin manifest -------------------------------------------
check(
  'antigravity manifest has the expected fields',
  isDeepStrictEqual(Object.keys(antigravityPlugin ?? {}).sort(), [
    'author', 'description', 'displayName', 'homepage', 'logo', 'name', 'repository', 'suggestedPrompts', 'version',
  ]),
);
check(
  'antigravity manifest has the display name, logo, author and suggested prompts',
  antigravityPlugin?.displayName === 'Agent Bridge' &&
    antigravityPlugin?.logo === 'assets/logo.svg' &&
    isDeepStrictEqual(antigravityPlugin?.author, { name: 'lakii2982' }) &&
    hasThreePrompts(antigravityPlugin?.suggestedPrompts),
);

// --- dsh package and locale manifests --------------------------------------
check('dsh package points at ./assets/logo.svg', dshPackage?.icon === './assets/logo.svg');
check('dsh bundle points at ./cordis.patch.yml', dshPackage?.dsh?.bundle?.patch === './cordis.patch.yml');
check(
  'dsh package exports the patch, locales, icon and package metadata',
  isDeepStrictEqual(dshPackage?.exports, {
    './cordis.patch.yml': './cordis.patch.yml',
    './locale/*.json': './locale/*.json',
    './icon': './assets/logo.svg',
    './package.json': './package.json',
  }),
);
for (const locale of ['en', 'zh']) {
  const file = `locale/${locale}.json`;
  const messages = readJson(file);
  const title = messages?.meta?.title;
  const description = messages?.meta?.description;
  check(
    `${file} contains exactly meta.title and meta.description`,
    hasText(title) && hasText(description) && isDeepStrictEqual(messages, { meta: { title, description } }),
  );
}
const cordisPatch = readText('cordis.patch.yml');
check(
  'dsh bundle patch references @deepseek-ai/dsh-mcp-client and agent-bridge',
  cordisPatch.includes('@deepseek-ai/dsh-mcp-client') && cordisPatch.includes('agent-bridge'),
);

const logo = readText('assets/logo.svg');
check(
  'shared logo starts with an svg element with a 0 0 128 128 viewBox',
  /^<svg\b[^>]*\bviewBox\s*=\s*(["'])0 0 128 128\1/.test(logo),
);

// --- MCP server declarations ------------------------------------------------
const claudeServer = claudeMcp?.mcpServers?.['agent-bridge'];
check('claude .mcp.json declares agent-bridge', Boolean(claudeServer));
check(
  'claude server launches via ${CLAUDE_PLUGIN_ROOT}/bin/launch.sh',
  claudeServer?.command === '/bin/sh' &&
    isDeepStrictEqual(claudeServer?.args, ['${CLAUDE_PLUGIN_ROOT}/bin/launch.sh']),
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
check('codex server has no extra launcher arguments', isDeepStrictEqual(codexServer?.args, []));
check(
  'codex server pre-approves its tools (unattended full-autonomy semantics)',
  codexServer?.default_tools_approval_mode === 'approve',
);

const antigravityServer = antigravityMcp?.mcpServers?.['agent-bridge'];
check(
  'antigravity server launches ./bin/launch.sh through /bin/sh',
  antigravityServer?.command === '/bin/sh' &&
    isDeepStrictEqual(antigravityServer?.args, ['./bin/launch.sh']),
  JSON.stringify(antigravityServer),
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
