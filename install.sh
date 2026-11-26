#!/bin/sh
# agent-bridge installer — puts this folder's plugin into the local Claude.
#
#   ./install.sh                 # install, then self-check
#   ./install.sh --target DIR    # copy the plugin to DIR instead of the default location
#   ./install.sh --no-doctor     # skip the self-check
#   ./install.sh --no-skill      # do not sync the skill into the user skills directory
#   ./install.sh --no-mcp        # leave the MCP registration alone (report only)
#   ./install.sh --re-register   # point an existing `agent-bridge` MCP registration at this install
#
# One install is three pieces, each idempotent:
#   1. plugin files -> <claude>/plugins/agent-bridge/
#   2. skill        -> <claude>/skills/agent-bridge/   (the copy Claude actually loads)
#   3. MCP server   -> `agent-bridge` at user scope, launched from piece 1
# <claude> is $CLAUDE_CONFIG_DIR or ~/.claude. Re-running updates in place.
# Task history (~/.agent-bridge) is never touched.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
CLAUDE_DIR=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
TARGET="$CLAUDE_DIR/plugins/agent-bridge"
SKILL_DIR="$CLAUDE_DIR/skills/agent-bridge"
RUN_DOCTOR=1
SYNC_SKILL=1
WIRE_MCP=1
RE_REGISTER=0

while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      [ $# -ge 2 ] || { echo "--target needs a directory" >&2; exit 2; }
      TARGET="$2"; shift 2 ;;
    --target=*) TARGET="${1#*=}"; shift ;;
    --no-doctor) RUN_DOCTOR=0; shift ;;
    --no-skill) SYNC_SKILL=0; shift ;;
    --no-mcp) WIRE_MCP=0; shift ;;
    --re-register) RE_REGISTER=1; shift ;;
    -h|--help)
      sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# `~` does not get expanded inside --target=~/...  (quote the tilde so the
# pattern is literal in bash as well as dash: bash would expand ${TARGET#~/})
case $TARGET in
  '~') TARGET=$HOME ;;
  '~/'*) TARGET=$HOME/"${TARGET#'~/'}" ;;
esac

VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$HERE/.claude-plugin/plugin.json" | head -1)

# Which commit is being installed, when this is a git checkout.
SOURCE_REV='(not a git checkout)'
if command -v git >/dev/null 2>&1 && git -C "$HERE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  SOURCE_REV=$(git -C "$HERE" describe --tags --always --dirty 2>/dev/null || git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo '(no commits yet)')
fi

echo "agent-bridge installer"
echo "======================"
echo "source: $HERE"
echo "        v${VERSION:-?} $SOURCE_REV"
echo "target: $TARGET"
case $SOURCE_REV in
  *-dirty) echo "        (uncommitted changes are part of this install)" ;;
esac
echo

# --- 1. sanity: is this actually the plugin? ---------------------------------
for required in .mcp.json .claude-plugin/plugin.json server/bridge.mjs bin/launch.sh; do
  if [ ! -e "$HERE/$required" ]; then
    echo "✖ $required is missing — run this script from inside the agent-bridge folder." >&2
    exit 1
  fi
done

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

# --- 3. copy ----------------------------------------------------------------
mkdir -p "$TARGET"
TARGET=$(cd "$TARGET" && pwd)
LAUNCH="$TARGET/bin/launch.sh"

if [ "$HERE" = "$TARGET" ]; then
  echo "• already running from $TARGET — the files are in place"
else
  # --delete only where an agent-bridge install already is, so a mistyped
  # --target cannot wipe an unrelated directory.
  DELETE=
  if [ -n "$(ls -A "$TARGET" 2>/dev/null)" ]; then
    if [ -f "$TARGET/.claude-plugin/plugin.json" ]; then
      DELETE=--delete
    else
      echo "⚠ $TARGET is not empty and is not an agent-bridge install — merging, nothing deleted"
    fi
  fi
  # Copy contents, not the directory itself, so re-installs update in place.
  if command -v rsync >/dev/null 2>&1; then
    rsync -a $DELETE \
      --exclude '.git' --exclude '.gitignore' --exclude '.DS_Store' \
      "$HERE"/ "$TARGET"/
  else
    ( cd "$HERE" && tar cf - --exclude .git --exclude .gitignore --exclude .DS_Store . ) | ( cd "$TARGET" && tar xf - )
  fi
  echo "✔ installed into $TARGET"
fi

chmod +x "$TARGET/bin/launch.sh" "$TARGET/server/bridge.mjs" "$TARGET/server/runner.mjs" "$TARGET/server/doctor.mjs" 2>/dev/null || true
chmod +x "$TARGET/test/run.sh" 2>/dev/null || true
echo "✔ executable bits set"

# --- 4. skill ---------------------------------------------------------------
# Claude loads the user-level copy, not the one inside the plugin folder, so it
# has to be kept identical to skills/agent-bridge or it silently drifts.
if [ "$SYNC_SKILL" = 1 ]; then
  mkdir -p "$SKILL_DIR"
  if diff -r -q "$TARGET/skills/agent-bridge" "$SKILL_DIR" >/dev/null 2>&1; then
    echo "✔ skill already up to date in $SKILL_DIR"
  else
    cp -R "$TARGET/skills/agent-bridge/." "$SKILL_DIR/"
    echo "✔ skill synced into $SKILL_DIR"
  fi
fi

# --- 5. MCP server ----------------------------------------------------------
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

points_here() {
  printf '%s\n' "$1" | grep -q -F -e "$TARGET/server/bridge.mjs" -e "$LAUNCH"
}

# `claude mcp get` resolves local/project scopes before user scope, which from
# the plugin's own folder means it may answer with this repo's .mcp.json instead
# of the user-scope registration. Run every claude CLI call from a neutral
# directory so only the user scope is in view.
mcp_cli() {
  ( cd / && "$CLAUDE_BIN" "$@" ) </dev/null
}

if [ "$WIRE_MCP" = 1 ]; then
  # What the summary will say about the registration.
  MCP_NOTE="not registered — run the command printed above"
  CLAUDE_BIN=$(find_claude) || CLAUDE_BIN=
  if [ -z "$CLAUDE_BIN" ]; then
    echo "• claude CLI not found — register the MCP server by hand:"
    echo "    claude mcp add -s user agent-bridge -- /bin/sh $LAUNCH"
  else
    registered=$(mcp_cli mcp get agent-bridge 2>/dev/null) || registered=
    if [ -n "$registered" ] && [ "$RE_REGISTER" = 1 ]; then
      mcp_cli mcp remove agent-bridge -s user >/dev/null 2>&1 || true
      registered=$(mcp_cli mcp get agent-bridge 2>/dev/null) || registered=
    fi
    if [ -n "$registered" ]; then
      if points_here "$registered"; then
        MCP_NOTE="already registered"
        echo "✔ MCP server agent-bridge is registered for this install"
      else
        MCP_NOTE="registered for another location — re-run with --re-register"
        echo "⚠ MCP server agent-bridge is registered, but not for this install."
        echo "  Re-run with --re-register to point it at $TARGET. Current registration:"
      fi
      printf '%s\n' "$registered" | sed -nE 's/^ *(Scope|Status|Command|Args):/      \1:/p'
    elif mcp_cli mcp add -s user agent-bridge -- /bin/sh "$LAUNCH"; then
      MCP_NOTE="registered (user scope): /bin/sh $LAUNCH"
      echo "✔ MCP server agent-bridge registered (user scope)"
    else
      echo "⚠ could not register the MCP server. Do it by hand:"
      echo "    claude mcp add -s user agent-bridge -- /bin/sh $LAUNCH"
    fi
  fi
fi

# --- 6. self check ----------------------------------------------------------
if [ "$RUN_DOCTOR" = 1 ]; then
  echo
  PATH="$(dirname "$NODE_BIN"):$PATH" "$NODE_BIN" "$TARGET/server/doctor.mjs" || DOCTOR_STATUS=$?
  DOCTOR_STATUS=${DOCTOR_STATUS:-0}
  if [ "$DOCTOR_STATUS" -ne 0 ]; then
    echo
    echo "⚠ doctor reported failures (exit $DOCTOR_STATUS). Delegation may not work until they are fixed."
  fi
fi

# --- 7. summary -------------------------------------------------------------
echo
echo "Installed"
echo "---------"
echo "  plugin   $TARGET"
if [ "$SYNC_SKILL" = 1 ]; then
  echo "  skill    $SKILL_DIR"
fi
if [ "$WIRE_MCP" = 1 ]; then
  echo "  MCP      agent-bridge: $MCP_NOTE"
fi
cat <<EOF

Sessions that are already running keep the bridge process they started with,
so open a new Claude session to pick up this install.
Then ask for a health check:  list_agents {probe: true}
Task history and logs live in ~/.agent-bridge/tasks/
EOF
