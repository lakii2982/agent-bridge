#!/bin/sh
# agent-bridge installer — registers this repository as a local Claude plugin
# marketplace and installs the plugin from it.
#
#   ./install.sh                 # install, clean legacy artifacts, self-check
#   ./install.sh --no-doctor     # skip the self-check
#   ./install.sh --keep-legacy   # keep artifacts of the pre-marketplace installer
#
# What it does, each step idempotent:
#   1. marketplace  -> `claude plugin marketplace add <this repo>`
#   2. plugin       -> `claude plugin install <plugin>@<marketplace>` (user scope)
#   3. legacy clean -> removes what older versions of this script installed:
#                      the user-scope MCP server, the file copy in
#                      <claude>/plugins/agent-bridge/, and the skill copy in
#                      <claude>/skills/agent-bridge/ — the installed plugin
#                      provides all of these now, and duplicates confuse.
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

while [ $# -gt 0 ]; do
  case "$1" in
    --no-doctor) RUN_DOCTOR=0; shift ;;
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
for required in .claude-plugin/plugin.json .claude-plugin/marketplace.json .mcp.json server/bridge.mjs bin/launch.sh; do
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
cat <<EOF

Sessions that are already running keep the bridge process they started with,
so open a new Claude session to pick up this install — and restart the Claude
desktop app to see the plugin in its interface.
Then ask for a health check:  list_agents {probe: true}
Task history and logs live in ~/.agent-bridge/tasks/
EOF
