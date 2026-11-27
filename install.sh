#!/bin/sh
# agent-bridge installer — registers this repository as a local plugin
# marketplace and installs the plugin from it, for Claude and (when the
# codex CLI is present) for Codex.
#
#   ./install.sh                 # install, clean legacy artifacts, self-check
#   ./install.sh --no-doctor     # skip the self-check
#   ./install.sh --no-codex      # skip the Codex plugin integration
#   ./install.sh --keep-legacy   # keep artifacts of the pre-marketplace installer
#
# What it does, each step idempotent:
#   1. marketplace  -> `claude plugin marketplace add <this repo>`
#   2. plugin       -> `claude plugin install <plugin>@<marketplace>` (user scope)
#   3. codex        -> `codex plugin marketplace add <this repo>` +
#                      `codex plugin add <plugin>@<marketplace>`. Codex copies
#                      the plugin into ~/.codex/plugins/cache/, so this step
#                      always reinstalls to refresh that copy.
#   4. legacy clean -> removes what older versions of this script installed:
#                      the user-scope MCP server, the file copy in
#                      <claude>/plugins/agent-bridge/, the skill copy in
#                      <claude>/skills/agent-bridge/, and the hand-made Codex
#                      registration ([mcp_servers.agent-bridge] plus the file
#                      copy in ~/.codex/agent-bridge/) — the installed plugins
#                      provide all of these now, and duplicates confuse.
# <claude> is $CLAUDE_CONFIG_DIR or ~/.claude.
#
# The plugin reads directly from this repository, so edits here take effect in
# the next session — re-running this script is only needed to repair the
# registration. Task history (~/.agent-bridge) is never touched.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
CLAUDE_DIR=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
RUN_DOCTOR=1
KEEP_LEGACY=0
WITH_CODEX=1

while [ $# -gt 0 ]; do
  case "$1" in
    --no-doctor) RUN_DOCTOR=0; shift ;;
    --no-codex) WITH_CODEX=0; shift ;;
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
for required in .claude-plugin/plugin.json .claude-plugin/marketplace.json .codex-plugin/plugin.json .agents/plugins/marketplace.json .mcp.json .mcp.codex.json server/bridge.mjs bin/launch.sh; do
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

CLAUDE_BIN=$(find_claude) || {
  echo "✖ claude CLI not found — it is required to register the marketplace." >&2
  echo "  Install Claude Code, then either re-run this script or do it by hand:" >&2
  echo "    claude plugin marketplace add $HERE" >&2
  echo "    claude plugin install $PLUGIN@$MARKETPLACE" >&2
  exit 1
}

# `claude mcp get` resolves local/project scopes before user scope, which from
# the plugin's own folder means it may answer with this repo's .mcp.json instead
# of the user-scope registration. Run every claude CLI call from a neutral
# directory so only the user scope is in view.
claude_cli() {
  ( cd / && "$CLAUDE_BIN" "$@" ) </dev/null
}

# --- 4. marketplace ----------------------------------------------------------
if claude_cli plugin marketplace list 2>/dev/null | grep -q -F "$MARKETPLACE"; then
  claude_cli plugin marketplace update "$MARKETPLACE" >/dev/null 2>&1 || true
  echo "✔ marketplace $MARKETPLACE already added"
elif claude_cli plugin marketplace add "$HERE"; then
  echo "✔ marketplace $MARKETPLACE added"
else
  echo "✖ could not add the marketplace. Do it by hand:" >&2
  echo "    claude plugin marketplace add $HERE" >&2
  exit 1
fi

# --- 5. plugin ---------------------------------------------------------------
if claude_cli plugin list 2>/dev/null | grep -q -F "$PLUGIN@$MARKETPLACE"; then
  echo "✔ plugin $PLUGIN@$MARKETPLACE already installed"
else
  claude_cli plugin install "$PLUGIN@$MARKETPLACE"
fi
# Idempotent: enabling an enabled plugin is a no-op.
claude_cli plugin enable "$PLUGIN@$MARKETPLACE" >/dev/null 2>&1 || true

# --- 5b. codex plugin ---------------------------------------------------------
# Codex (the CLI) can host this plugin too: .agents/plugins/marketplace.json is
# its marketplace manifest, .codex-plugin/plugin.json its plugin manifest, and
# .mcp.codex.json declares the MCP server (relative ./bin/launch.sh with
# cwd "." — Codex resolves both against the plugin root, and its Agent Plugins
# validator rejects absolute command paths).
CODEX_DIR=${CODEX_HOME:-"$HOME/.codex"}
CODEX_MARKETPLACE=$(json_name "$HERE/.agents/plugins/marketplace.json")
CODEX_BIN=''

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

if [ "$WITH_CODEX" = 0 ]; then
  echo "• --no-codex: skipping the Codex plugin integration"
elif ! CODEX_BIN=$(find_codex); then
  echo "• codex CLI not found — skipping the Codex plugin (install Codex, then re-run to add it)"
else
  # Codex plugin/marketplace state is user-global; run from a neutral directory
  # for the same reason as claude_cli above.
  codex_cli() { ( cd / && "$CODEX_BIN" "$@" ) </dev/null; }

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

# --- 6. legacy cleanup -------------------------------------------------------
# Older versions of this script copied files and registered the MCP server by
# hand. The installed plugin now provides all of that; the leftovers would
# show up as duplicates (two MCP servers, two skills).
if [ "$KEEP_LEGACY" = 1 ]; then
  echo "• --keep-legacy: leaving old installer artifacts in place"
else
  if claude_cli mcp get "$PLUGIN" >/dev/null 2>&1; then
    claude_cli mcp remove "$PLUGIN" -s user >/dev/null 2>&1 \
      && echo "✔ removed legacy user-scope MCP server $PLUGIN" \
      || echo "⚠ could not remove the legacy user-scope MCP server — run: claude mcp remove $PLUGIN -s user"
  fi
  for legacy in "$CLAUDE_DIR/skills/agent-bridge" "$CLAUDE_DIR/plugins/agent-bridge"; do
    if [ -e "$legacy" ]; then
      rm -rf "$legacy"
      echo "✔ removed legacy copy $legacy"
    fi
  done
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

# --- 7. self check ----------------------------------------------------------
if [ "$RUN_DOCTOR" = 1 ]; then
  echo
  PATH="$(dirname "$NODE_BIN"):$PATH" "$NODE_BIN" "$HERE/server/doctor.mjs" || DOCTOR_STATUS=$?
  DOCTOR_STATUS=${DOCTOR_STATUS:-0}
  if [ "$DOCTOR_STATUS" -ne 0 ]; then
    echo
    echo "⚠ doctor reported failures (exit $DOCTOR_STATUS). Delegation may not work until they are fixed."
  fi
fi

# --- 8. summary -------------------------------------------------------------
echo
echo "Installed"
echo "---------"
echo "  plugin   $PLUGIN@$MARKETPLACE v${VERSION:-?} (user scope, reads from $HERE)"
if [ -n "$CODEX_BIN" ] && [ "$WITH_CODEX" = 1 ]; then
  echo "  codex    $PLUGIN@$CODEX_MARKETPLACE v${VERSION:-?} (cached copy under $CODEX_DIR/plugins/cache/)"
fi
cat <<EOF

Sessions that are already running keep the bridge process they started with,
so open a new Claude session to pick up this install — and restart the Claude
desktop app to see the plugin in its interface.
Codex loads its cached copy: re-run this script after changing the plugin, then
start a new codex session (the plugin, its skill and its MCP server show up in
/plugins).
Then ask for a health check:  list_agents {probe: true}
Task history and logs live in ~/.agent-bridge/tasks/
EOF
