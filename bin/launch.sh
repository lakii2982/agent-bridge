#!/bin/sh
# agent-bridge launcher.
#
# Desktop apps on macOS often start child processes with a minimal PATH
# (/usr/bin:/bin:/usr/sbin:/sbin), so `node` from Homebrew/nvm/volta may not be
# resolvable. Find a usable interpreter explicitly, then hand off to the server.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)

. "$HERE/find-node.sh"

NODE_BIN=$(find_node) || {
  echo "agent-bridge: could not locate a node binary. Install Node.js 18+ or set PATH." >&2
  exit 127
}

exec "$NODE_BIN" "$ROOT/server/bridge.mjs"
