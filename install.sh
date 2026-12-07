#!/bin/sh
# agent-bridge installer — registers this repository as a native plugin for
# every supported host: Claude Code/Desktop, Codex CLI/Desktop, Antigravity
# CLI/Desktop, and DeepSeek Harness (DSH) CLI/Desktop.
#
#   ./install.sh                 # install into all detected hosts, clean legacy, self-check
#   ./install.sh --no-claude     # skip the Claude plugin
#   ./install.sh --no-codex      # skip the Codex plugin
#   ./install.sh --no-agy        # skip the Antigravity plugin (alias: --no-antigravity)
#   ./install.sh --no-dsh        # skip the DSH bundle and skill links
#   ./install.sh --no-doctor     # skip the self-check
#   ./install.sh --keep-legacy   # keep artifacts of the pre-marketplace installer
#   ./install.sh -h|--help       # show this help
#
# What it does, each step idempotent:
#   1. claude  -> local marketplace add + plugin install/enable (user scope).
#                 The plugin reads directly from this directory.
#   2. codex   -> codex plugin marketplace add + plugin add. Codex copies the
#                 plugin into ~/.codex/plugins/cache/, so this always reinstalls
#                 to refresh that copy.
#   3. agy     -> a native plugin under $AGY_CONFIG_DIR/plugins/agent-bridge:
#                 symlinks to plugin.json, skills/, assets/, README.md, plus a
#                 generated mcp_config.json pointing at this checkout's
#                 bin/launch.sh. The user's config.json is never edited.
#   4. dsh     -> links this checkout into each existing desktop/web profile's
#                 node_modules and updates its package.json dependencies +
#                 dsh.profile.bundles, then links the skill into $DSH_HOME/skills.
#   5. legacy  -> removes what older versions of this script installed: the
#                 user-scope Claude MCP server, Claude file/skill copies, the
#                 hand-made Codex registration + file copy, and the loose
#                 Antigravity skill the plugin now provides. Duplicates confuse.
#
# <claude> is $CLAUDE_CONFIG_DIR or ~/.claude.
# $AGY_CONFIG_DIR defaults to ~/.gemini/config; $DSH_HOME defaults to ~/.dsh.
#
# The Claude, Antigravity and DSH integrations read directly from this
# repository, so edits here take effect in the next session — re-running this
# script is only needed to repair the registration. Codex keeps a cached copy.
# Task history (~/.agent-bridge) is never touched.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
CLAUDE_DIR=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
AGY_CONFIG_DIR=${AGY_CONFIG_DIR:-"$HOME/.gemini/config"}
DSH_HOME=${DSH_HOME:-"$HOME/.dsh"}
RUN_DOCTOR=1
KEEP_LEGACY=0
WITH_CLAUDE=1
WITH_CODEX=1
WITH_AGY=1
WITH_DSH=1
CLAUDE_BIN=''
CODEX_BIN=''
AGY_BIN=''
DSH_BIN=''
AGY_DETECTED=0
DSH_DETECTED=0
DSH_PROFILE_COUNT=0
DSH_SKILL_LINKED=0

while [ $# -gt 0 ]; do
  case "$1" in
    --no-doctor) RUN_DOCTOR=0; shift ;;
    --no-claude) WITH_CLAUDE=0; shift ;;
    --no-codex) WITH_CODEX=0; shift ;;
    --no-agy|--no-antigravity) WITH_AGY=0; shift ;;
    --no-dsh) WITH_DSH=0; shift ;;
    --keep-legacy) KEEP_LEGACY=1; shift ;;
    --target|--target=*|--no-skill|--no-mcp|--re-register)
      echo "✖ $1 no longer exists: the plugin is installed from this repository" >&2
      echo "  via a local marketplace, so there is nothing to copy or re-register." >&2
      exit 2 ;;
    -h|--help)
      sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# --- 1. sanity: is this actually the plugin? ---------------------------------
# The root plugin.json / mcp_config.json are Antigravity's native manifests;
# package.json + cordis.patch.yml are DSH's bundle manifests; assets/logo.svg
# is the shared icon they all reference. `--help` exits above this check, and
# `sh -n install.sh` runs no code, so both work in a partial checkout.
for required in \
  .claude-plugin/plugin.json .claude-plugin/marketplace.json \
  .codex-plugin/plugin.json .agents/plugins/marketplace.json \
  .mcp.json .mcp.codex.json \
  plugin.json mcp_config.json package.json cordis.patch.yml assets/logo.svg \
  server/bridge.mjs bin/launch.sh
do
  if [ ! -e "$HERE/$required" ]; then
    echo "✖ $required is missing — run this script from inside the agent-bridge folder." >&2
    exit 1
  fi
done

json_name() { sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -1; }
PLUGIN=$(json_name "$HERE/.claude-plugin/plugin.json")
MARKETPLACE=$(json_name "$HERE/.claude-plugin/marketplace.json")
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$HERE/.claude-plugin/plugin.json" | head -1)
[ -n "$PLUGIN" ] && [ -n "$MARKETPLACE" ] || { echo "✖ could not read names from the manifests" >&2; exit 1; }

# Which commit is being installed, when this is a git checkout.
SOURCE_REV='(not a git checkout)'
if command -v git >/dev/null 2>&1 && git -C "$HERE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  SOURCE_REV=$(git -C "$HERE" describe --tags --always --dirty 2>/dev/null || git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo '(no commits yet)')
fi

echo "agent-bridge installer"
echo "======================"
echo "source: $HERE"
echo "        v${VERSION:-?} $SOURCE_REV"
echo "plugin: $PLUGIN@$MARKETPLACE"
case $SOURCE_REV in
  *-dirty) echo "        (uncommitted changes are part of this install)" ;;
esac
echo

# --- 2. node ----------------------------------------------------------------
find_node() {
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  for candidate in \
    /opt/homebrew/bin/node /usr/local/bin/node /opt/local/bin/node \
    "$HOME/.volta/bin/node" "$HOME/.local/bin/node" "$HOME/.bun/bin/node" /usr/bin/node
  do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  for candidate in "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

NODE_BIN=$(find_node) || {
  echo "✖ Node.js not found. Install Node 18+ (brew install node), then re-run." >&2
  exit 1
}
echo "✔ node: $NODE_BIN ($("$NODE_BIN" --version))"

# Replace a path with a symlink, idempotently. Existing symlinks are removed;
# an existing real file/directory is replaced too (these are package/skill
# slots owned by this install, not user content).
link_path() {
  _src=$1
  _dst=$2
  if [ -L "$_dst" ]; then
    rm -f "$_dst"
  elif [ -e "$_dst" ]; then
    rm -rf "$_dst"
  fi
  ln -s "$_src" "$_dst"
}

# --- 3. claude CLI -----------------------------------------------------------
find_claude() {
  if command -v claude >/dev/null 2>&1; then command -v claude; return 0; fi
  # The npm-installed CLI sits next to node.
  for candidate in \
    "$(dirname "$NODE_BIN")/claude" \
    /opt/homebrew/bin/claude /usr/local/bin/claude \
    "$HOME/.local/bin/claude" "$HOME/.claude/local/claude"
  do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

# `claude mcp get` resolves local/project scopes before user scope, which from
# the plugin's own folder means it may answer with this repo's .mcp.json instead
# of the user-scope registration. Run every claude CLI call from a neutral
# directory so only the user scope is in view.
claude_cli() {
  ( cd / && "$CLAUDE_BIN" "$@" ) </dev/null
}

# --- 4. host 1: Claude Code & Claude Desktop ---------------------------------
# Missing claude CLI is not fatal: the other three hosts must still install.
if [ "$WITH_CLAUDE" = 0 ]; then
  echo "• --no-claude: skipping the Claude plugin"
elif ! CLAUDE_BIN=$(find_claude); then
  echo "• claude CLI not found — skipping Claude plugin"
else
  if claude_cli plugin marketplace list 2>/dev/null | grep -q -F "$MARKETPLACE"; then
    claude_cli plugin marketplace update "$MARKETPLACE" >/dev/null 2>&1 || true
    echo "✔ claude marketplace $MARKETPLACE already added"
  elif claude_cli plugin marketplace add "$HERE"; then
    echo "✔ claude marketplace $MARKETPLACE added"
  else
    echo "⚠ could not add the Claude marketplace — run: claude plugin marketplace add $HERE"
  fi

  if claude_cli plugin list 2>/dev/null | grep -q -F "$PLUGIN@$MARKETPLACE"; then
    echo "✔ claude plugin $PLUGIN@$MARKETPLACE already installed"
  elif claude_cli plugin install "$PLUGIN@$MARKETPLACE"; then
    echo "✔ claude plugin $PLUGIN@$MARKETPLACE installed"
  else
    echo "⚠ could not install the Claude plugin — run: claude plugin install $PLUGIN@$MARKETPLACE"
  fi
  # Idempotent: enabling an enabled plugin is a no-op.
  claude_cli plugin enable "$PLUGIN@$MARKETPLACE" >/dev/null 2>&1 || true
fi

# --- 5. host 2: Codex CLI & Codex Desktop ------------------------------------
# Codex (the CLI) can host this plugin too: .agents/plugins/marketplace.json is
# its marketplace manifest, .codex-plugin/plugin.json its plugin manifest, and
# .mcp.codex.json declares the MCP server (relative ./bin/launch.sh with
# cwd "." — Codex resolves both against the plugin root, and its Agent Plugins
# validator rejects absolute command paths).
CODEX_DIR=${CODEX_HOME:-"$HOME/.codex"}
CODEX_MARKETPLACE=$(json_name "$HERE/.agents/plugins/marketplace.json")

find_codex() {
  if command -v codex >/dev/null 2>&1; then command -v codex; return 0; fi
  for candidate in \
    "$(dirname "$NODE_BIN")/codex" \
    /opt/homebrew/bin/codex /usr/local/bin/codex \
    "$HOME/.local/bin/codex"
  do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

# Codex plugin/marketplace state is user-global; run from a neutral directory
# for the same reason as claude_cli above.
codex_cli() {
  ( cd / && "$CODEX_BIN" "$@" ) </dev/null
}

if [ "$WITH_CODEX" = 0 ]; then
  echo "• --no-codex: skipping the Codex plugin"
elif ! CODEX_BIN=$(find_codex); then
  echo "• codex CLI not found — skipping Codex plugin (install Codex, then re-run to add it)"
else
  # Unlike the Claude plugin, Codex does not read from this directory: it copies
  # the plugin into ~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/ at
  # install time. So this step always reinstalls — that is how the cached copy
  # (and a moved marketplace source path) gets refreshed.
  codex_cli plugin remove "$PLUGIN@$CODEX_MARKETPLACE" >/dev/null 2>&1 || true
  codex_cli plugin marketplace remove "$CODEX_MARKETPLACE" >/dev/null 2>&1 || true
  if codex_cli plugin marketplace add "$HERE" >/dev/null 2>&1; then
    echo "✔ codex marketplace $CODEX_MARKETPLACE added"
  else
    echo "⚠ could not add the codex marketplace — run: codex plugin marketplace add $HERE"
  fi
  if codex_cli plugin add "$PLUGIN@$CODEX_MARKETPLACE" >/dev/null 2>&1; then
    echo "✔ codex plugin $PLUGIN@$CODEX_MARKETPLACE installed (cache refreshed)"
  else
    echo "⚠ could not install the codex plugin — run: codex plugin add $PLUGIN@$CODEX_MARKETPLACE"
  fi
fi

# --- 6. host 3: Antigravity CLI & Antigravity Desktop ------------------------
# Antigravity loads native plugins from $AGY_CONFIG_DIR/plugins/<name>/. We
# symlink the manifests/assets and generate its MCP declaration from absolute
# paths, so the Language Server finds bin/launch.sh regardless of its CWD.
# The user's own config.json is never written.
find_agy() {
  if command -v agy >/dev/null 2>&1; then command -v agy; return 0; fi
  for candidate in \
    "$(dirname "$NODE_BIN")/agy" \
    /opt/homebrew/bin/agy /usr/local/bin/agy \
    "$HOME/.local/bin/agy" "$HOME/.antigravity/bin/agy"
  do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

if [ "$WITH_AGY" = 0 ]; then
  echo "• --no-agy: skipping the Antigravity plugin"
else
  if AGY_BIN=$(find_agy); then
    AGY_DETECTED=1
  elif [ -d "$AGY_CONFIG_DIR" ]; then
    AGY_DETECTED=1
  fi

  if [ "$AGY_DETECTED" = 0 ]; then
    echo "• agy CLI and $AGY_CONFIG_DIR not found — skipping Antigravity plugin"
  else
    AGY_PLUGIN_DIR="$AGY_CONFIG_DIR/plugins/agent-bridge"
    mkdir -p "$AGY_PLUGIN_DIR"
    link_path "$HERE/plugin.json" "$AGY_PLUGIN_DIR/plugin.json"
    link_path "$HERE/skills" "$AGY_PLUGIN_DIR/skills"
    link_path "$HERE/assets" "$AGY_PLUGIN_DIR/assets"
    link_path "$HERE/README.md" "$AGY_PLUGIN_DIR/README.md"

    # Never write through a pre-existing symlink (an old install may have
    # linked this name at a shared template; following it could touch the
    # user's own config.json).
    if [ -L "$AGY_PLUGIN_DIR/mcp_config.json" ] || [ -f "$AGY_PLUGIN_DIR/mcp_config.json" ]; then
      rm -f "$AGY_PLUGIN_DIR/mcp_config.json"
    fi

    # JSON-encode through node so spaces, quotes, backslashes and CJK paths in
    # $HERE stay valid. Absolute args[0] guarantees the bridge starts from any
    # Language Server CWD.
    "$NODE_BIN" - "$HERE" "$AGY_PLUGIN_DIR/mcp_config.json" <<'NODE'
const fs = require('node:fs');
const [here, out] = process.argv.slice(2);
const config = {
  mcpServers: {
    'agent-bridge': {
      command: '/bin/sh',
      args: [here + '/bin/launch.sh'],
    },
  },
};
fs.writeFileSync(out, JSON.stringify(config, null, 2) + '\n');
NODE
    echo "✔ antigravity plugin $AGY_PLUGIN_DIR (symlinked, mcp_config.json generated)"

    if [ -n "$AGY_BIN" ]; then
      ( cd / && "$AGY_BIN" plugin enable agent-bridge ) >/dev/null 2>&1 || true
      echo "✔ antigravity plugin enabled (best effort)"
    fi

    # Older installs copied the skill as a loose file; the plugin now provides
    # it, and the duplicate would show up twice in Antigravity.
    if [ "$KEEP_LEGACY" = 0 ] && [ -e "$AGY_CONFIG_DIR/skills/agent-bridge" ]; then
      rm -rf "$AGY_CONFIG_DIR/skills/agent-bridge"
      echo "✔ removed legacy loose Antigravity skill $AGY_CONFIG_DIR/skills/agent-bridge"
    fi
  fi
fi

# --- 7. host 4: DeepSeek Harness (DSH) CLI & Desktop -------------------------
# DSH profiles are patch-layer stacks under $DSH_HOME/profiles/. A local bundle
# is installed exactly like dsh-sidebar-quota-widget: link it into the profile's
# node_modules and declare it in package.json. `dsh plugin --profile desktop add`
# is NOT used because the desktop profile rejects CLI mutation ("managed
# exclusively by the Electron application").
find_dsh() {
  if command -v dsh >/dev/null 2>&1; then command -v dsh; return 0; fi
  for candidate in \
    "$(dirname "$NODE_BIN")/dsh" \
    /opt/homebrew/bin/dsh /usr/local/bin/dsh \
    "$HOME/.local/bin/dsh" "$HOME/.dsh/bin/dsh"
  do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

update_dsh_package() {
  _pkg=$1
  _here=$2
  "$NODE_BIN" - "$_pkg" "$_here" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [pkgPath, here] = process.argv.slice(2);
const raw = fs.readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(raw);

if (!pkg.dependencies || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) {
  pkg.dependencies = {};
}
pkg.dependencies['agent-bridge'] = `link:${here}`;

if (!pkg.dsh || typeof pkg.dsh !== 'object' || Array.isArray(pkg.dsh)) pkg.dsh = {};
if (!pkg.dsh.profile || typeof pkg.dsh.profile !== 'object' || Array.isArray(pkg.dsh.profile)) {
  pkg.dsh.profile = {};
}
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
if (!bundles.includes('agent-bridge')) bundles.push('agent-bridge');
pkg.dsh.profile.bundles = bundles;

const out = JSON.stringify(pkg, null, 2) + '\n';
if (out !== raw) {
  const tmp = path.join(path.dirname(pkgPath), `.${path.basename(pkgPath)}.agent-bridge-${process.pid}.tmp`);
  fs.writeFileSync(tmp, out);
  try { fs.chmodSync(tmp, fs.statSync(pkgPath).mode); } catch {}
  fs.renameSync(tmp, pkgPath);
  process.stdout.write('updated');
} else {
  process.stdout.write('unchanged');
}
NODE
}

if [ "$WITH_DSH" = 0 ]; then
  echo "• --no-dsh: skipping the DSH bundle and skill links"
else
  if DSH_BIN=$(find_dsh); then
    DSH_DETECTED=1
  elif [ -d "$DSH_HOME/profiles" ]; then
    DSH_DETECTED=1
  fi

  if [ "$DSH_DETECTED" = 0 ]; then
    echo "• dsh CLI and $DSH_HOME/profiles not found — skipping DSH bundle"
  else
    for profile in desktop web; do
      profile_dir="$DSH_HOME/profiles/$profile"
      [ -f "$profile_dir/package.json" ] || continue

      mkdir -p "$profile_dir/node_modules"
      link_path "$HERE" "$profile_dir/node_modules/agent-bridge"

      if result=$(update_dsh_package "$profile_dir/package.json" "$HERE"); then
        DSH_PROFILE_COUNT=$((DSH_PROFILE_COUNT + 1))
        echo "✔ dsh profile $profile: agent-bridge -> $HERE (package.json $result)"
      else
        echo "⚠ dsh profile $profile: could not update $profile_dir/package.json"
      fi
    done

    # DSH's filesystem skill loader looks in $DSH_HOME/skills/<name>/SKILL.md.
    mkdir -p "$DSH_HOME/skills"
    link_path "$HERE/skills/agent-bridge" "$DSH_HOME/skills/agent-bridge"
    DSH_SKILL_LINKED=1
    echo "✔ dsh skill $DSH_HOME/skills/agent-bridge -> $HERE/skills/agent-bridge"
  fi
fi

# --- 8. legacy cleanup -------------------------------------------------------
# Older versions of this script copied files and registered the MCP server by
# hand. The installed plugins now provide all of that; the leftovers would
# show up as duplicates (two MCP servers, two skills).
if [ "$KEEP_LEGACY" = 1 ]; then
  echo "• --keep-legacy: leaving old installer artifacts in place"
else
  if [ "$WITH_CLAUDE" = 1 ]; then
    if [ -n "$CLAUDE_BIN" ]; then
      if claude_cli mcp get "$PLUGIN" >/dev/null 2>&1; then
        claude_cli mcp remove "$PLUGIN" -s user >/dev/null 2>&1 \
          && echo "✔ removed legacy user-scope MCP server $PLUGIN" \
          || echo "⚠ could not remove the legacy user-scope MCP server — run: claude mcp remove $PLUGIN -s user"
      fi
    fi
    for legacy in "$CLAUDE_DIR/skills/agent-bridge" "$CLAUDE_DIR/plugins/agent-bridge"; do
      if [ -e "$legacy" ]; then
        rm -rf "$legacy"
        echo "✔ removed legacy copy $legacy"
      fi
    done
  fi
  # The hand-made Codex registration from before the plugin existed: an
  # [mcp_servers.agent-bridge] entry in config.toml plus a file copy. The
  # config.toml entry shadows the plugin's server (same name), so it must go.
  if [ "$WITH_CODEX" = 1 ]; then
    if grep -q '^\[mcp_servers\.agent-bridge\]' "$CODEX_DIR/config.toml" 2>/dev/null; then
      if [ -n "$CODEX_BIN" ]; then
        codex_cli mcp remove agent-bridge >/dev/null 2>&1 \
          && echo "✔ removed legacy codex MCP server agent-bridge" \
          || echo "⚠ could not remove the legacy codex MCP server — run: codex mcp remove agent-bridge"
      else
        echo "⚠ legacy [mcp_servers.agent-bridge] found in $CODEX_DIR/config.toml but codex CLI is missing — remove that section by hand"
      fi
    fi
    if [ -d "$CODEX_DIR/agent-bridge" ]; then
      rm -rf "$CODEX_DIR/agent-bridge"
      echo "✔ removed legacy copy $CODEX_DIR/agent-bridge"
    fi
  fi
fi

# --- 9. self check ----------------------------------------------------------
if [ "$RUN_DOCTOR" = 1 ]; then
  echo
  PATH="$(dirname "$NODE_BIN"):$PATH" "$NODE_BIN" "$HERE/server/doctor.mjs" || DOCTOR_STATUS=$?
  DOCTOR_STATUS=${DOCTOR_STATUS:-0}
  if [ "$DOCTOR_STATUS" -ne 0 ]; then
    echo
    echo "⚠ doctor reported failures (exit $DOCTOR_STATUS). Delegation may not work until they are fixed."
  fi
fi

# --- 10. summary ------------------------------------------------------------
echo
echo "Installed"
echo "---------"
if [ "$WITH_CLAUDE" = 0 ]; then
  echo "  claude    skipped (--no-claude)"
elif [ -z "$CLAUDE_BIN" ]; then
  echo "  claude    skipped (claude CLI not found)"
else
  echo "  claude    $PLUGIN@$MARKETPLACE v${VERSION:-?} (user scope, reads from $HERE)"
fi
if [ "$WITH_CODEX" = 0 ]; then
  echo "  codex     skipped (--no-codex)"
elif [ -z "$CODEX_BIN" ]; then
  echo "  codex     skipped (codex CLI not found)"
else
  echo "  codex     $PLUGIN@$CODEX_MARKETPLACE v${VERSION:-?} (cached copy under $CODEX_DIR/plugins/cache/)"
fi
if [ "$WITH_AGY" = 0 ]; then
  echo "  agy       skipped (--no-agy)"
elif [ "$AGY_DETECTED" = 0 ]; then
  echo "  agy       skipped (agy CLI and $AGY_CONFIG_DIR not found)"
else
  echo "  agy       agent-bridge v${VERSION:-?} -> $AGY_CONFIG_DIR/plugins/agent-bridge"
fi
if [ "$WITH_DSH" = 0 ]; then
  echo "  dsh       skipped (--no-dsh)"
elif [ "$DSH_DETECTED" = 0 ]; then
  echo "  dsh       skipped (dsh CLI and $DSH_HOME/profiles not found)"
else
  echo "  dsh       agent-bridge v${VERSION:-?} linked into $DSH_PROFILE_COUNT profile(s) under $DSH_HOME/profiles/"
  if [ "$DSH_SKILL_LINKED" = 1 ]; then
    echo "            skill -> $DSH_HOME/skills/agent-bridge"
  fi
fi
cat <<EOF

Desktop visibility
------------------
  Claude Desktop            restart it; the plugin and MCP server appear in its plugin/connector settings.
  Codex Desktop             restart it; open /plugins to see agent-bridge.
  Antigravity Desktop       open Customizations/Plugins; agent-bridge is listed (restart if it was already open).
  DeepSeek Harness Desktop  restart the app; the agent-bridge bundle and skill load from $DSH_HOME.

Sessions that are already running keep the bridge process they started with,
so open a new session in each host to pick up this install. Claude,
Antigravity and DSH read directly from this directory; Codex keeps a cached
copy, so re-run this script after changing the plugin. Then ask for a health
check:  list_agents {probe: true}
Task history and logs live in ~/.agent-bridge/tasks/
EOF
