#!/bin/sh
# agent-bridge launcher.
#
# Desktop apps on macOS often start child processes with a minimal PATH
# (/usr/bin:/bin:/usr/sbin:/sbin), so `node` from Homebrew/nvm/volta may not be
# resolvable. Find a usable interpreter explicitly, then hand off to the server.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /opt/local/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.local/bin/node" \
    "$HOME/.bun/bin/node" \
    /usr/bin/node
  do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  # nvm installs live under a versioned directory; try newest-looking first.
  for candidate in "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

NODE_BIN=$(find_node) || {
  echo "agent-bridge: could not locate a node binary. Install Node.js 18+ or set PATH." >&2
  exit 127
}

exec "$NODE_BIN" "$ROOT/server/bridge.mjs"
