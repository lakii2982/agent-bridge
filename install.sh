#!/bin/sh
# agent-bridge installer.
#
#   ./install.sh                 # install to ~/.claude/plugins/agent-bridge, then self-check
#   ./install.sh --target DIR    # install somewhere else
#   ./install.sh --no-doctor     # skip the self-check
#
# Idempotent: re-running updates the installed copy in place. Never touches
# ~/.agent-bridge (task history) or the user's MCP config.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
TARGET="$HOME/.claude/plugins/agent-bridge"
RUN_DOCTOR=1

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --target=*) TARGET="${1#*=}"; shift ;;
    --no-doctor) RUN_DOCTOR=0; shift ;;
    -h|--help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

echo "agent-bridge installer"
echo "======================"
echo "source: $HERE"
echo "target: $TARGET"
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
# Copy contents, not the directory itself, so re-installs update in place.
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude '.git' --exclude '.DS_Store' \
    "$HERE"/ "$TARGET"/
else
  ( cd "$HERE" && tar cf - --exclude .git --exclude .DS_Store . ) | ( cd "$TARGET" && tar xf - )
fi
echo "✔ installed into $TARGET"

chmod +x "$TARGET/bin/launch.sh" "$TARGET/server/bridge.mjs" "$TARGET/server/runner.mjs" "$TARGET/server/doctor.mjs" 2>/dev/null || true
chmod +x "$TARGET/test/run.sh" 2>/dev/null || true
echo "✔ executable bits set"

# --- 4. self check ----------------------------------------------------------
if [ "$RUN_DOCTOR" = "1" ]; then
  echo
  PATH="$(dirname "$NODE_BIN"):$PATH" "$NODE_BIN" "$TARGET/server/doctor.mjs" || DOCTOR_STATUS=$?
  DOCTOR_STATUS=${DOCTOR_STATUS:-0}
  if [ "$DOCTOR_STATUS" -ne 0 ]; then
    echo
    echo "⚠ doctor reported failures (exit $DOCTOR_STATUS). Delegation may not work until they are fixed."
  fi
fi

# --- 5. wire-up instructions ------------------------------------------------
cat <<EOF

Next step — make your app load it
---------------------------------
A) Claude Code, plugin mode:
     claude --plugin-dir "$TARGET"

B) Claude Code, MCP only:
     claude mcp add agent-bridge -- /bin/sh "$TARGET/bin/launch.sh"

C) Desktop app / any MCP client — add this to the MCP config:
     {
       "mcpServers": {
         "agent-bridge": {
           "command": "/bin/sh",
           "args": ["$TARGET/bin/launch.sh"]
         }
       }
     }

Then ask for a health check:  list_agents {probe: true}
Task history and logs live in ~/.agent-bridge/tasks/
EOF
