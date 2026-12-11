#!/bin/sh
# agent-bridge uninstaller.
#
# Removes the plugin registrations and symlinks created by install.sh from each
# detected host. Task history (~/.agent-bridge/tasks) is intentionally left in
# place: delete it yourself if you also want to discard results and logs.
#
#   ./uninstall.sh
#   ./uninstall.sh --no-claude --no-codex --no-agy --no-dsh
#   ./uninstall.sh --keep-marketplaces   # leave local marketplace entries
#   ./uninstall.sh -h|--help
#
# Real files/directories occupying an install slot are backed up as
# <path>.bak.<timestamp>; symlinks are removed. Nothing under ~/.agent-bridge is
# touched.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
CLAUDE_DIR=${CLAUDE_CONFIG_DIR:-"$HOME/.claude"}
AGY_CONFIG_DIR=${AGY_CONFIG_DIR:-"$HOME/.gemini/config"}
DSH_HOME=${DSH_HOME:-"$HOME/.dsh"}
CODEX_DIR=${CODEX_HOME:-"$HOME/.codex"}
PLUGIN=agent-bridge
MARKETPLACE=agent-bridge-local
WITH_CLAUDE=1
WITH_CODEX=1
WITH_AGY=1
WITH_DSH=1
KEEP_MARKETPLACES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --no-claude) WITH_CLAUDE=0; shift ;;
    --no-codex) WITH_CODEX=0; shift ;;
    --no-agy|--no-antigravity) WITH_AGY=0; shift ;;
    --no-dsh) WITH_DSH=0; shift ;;
    --keep-marketplaces) KEEP_MARKETPLACES=1; shift ;;
    -h|--help) sed -n '2,/^set -eu/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

# Shared node discovery; failing to find node only limits the DSH package.json
# edit, not the rest of the uninstall.
. "$HERE/bin/find-node.sh"
NODE_BIN=$(find_node 2>/dev/null || true)

echo "agent-bridge uninstaller"
echo "========================"

find_cli() {
  _name=$1
  if command -v "$_name" >/dev/null 2>&1; then command -v "$_name"; return 0; fi
  for candidate in \
    "$(dirname "${NODE_BIN:-/nonexistent}")/$_name" \
    "/opt/homebrew/bin/$_name" "/usr/local/bin/$_name" \
    "$HOME/.local/bin/$_name"
  do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

remove_path() {
  _path=$1
  if [ -L "$_path" ]; then
    rm -f "$_path"
    echo "✔ removed $_path"
  elif [ -e "$_path" ]; then
    _bak="$_path.bak.$(date +%s)"
    mv "$_path" "$_bak"
    echo "⚠ $_path was a real file/directory — backed up to $_bak"
  fi
}

# --- Claude ----------------------------------------------------------------
if [ "$WITH_CLAUDE" = 1 ]; then
  if CLAUDE_BIN=$(find_cli claude); then
    ( cd / && "$CLAUDE_BIN" plugin uninstall "$PLUGIN@$MARKETPLACE" ) </dev/null >/dev/null 2>&1 \
      && echo "✔ claude plugin $PLUGIN@$MARKETPLACE removed" \
      || echo "• claude plugin $PLUGIN@$MARKETPLACE was not installed (or the CLI rejected it)"
    if [ "$KEEP_MARKETPLACES" = 0 ]; then
      ( cd / && "$CLAUDE_BIN" plugin marketplace remove "$MARKETPLACE" ) </dev/null >/dev/null 2>&1 \
        && echo "✔ claude marketplace $MARKETPLACE removed" \
        || true
    fi
  else
    echo "• claude CLI not found — skip plugin removal"
  fi
  for legacy in "$CLAUDE_DIR/skills/agent-bridge" "$CLAUDE_DIR/plugins/agent-bridge"; do
    remove_path "$legacy"
  done
fi

# --- Codex -----------------------------------------------------------------
if [ "$WITH_CODEX" = 1 ]; then
  if CODEX_BIN=$(find_cli codex); then
    ( cd / && "$CODEX_BIN" plugin remove "$PLUGIN@$MARKETPLACE" ) </dev/null >/dev/null 2>&1 \
      && echo "✔ codex plugin $PLUGIN@$MARKETPLACE removed" \
      || echo "• codex plugin $PLUGIN@$MARKETPLACE was not installed (or the CLI rejected it)"
    if [ "$KEEP_MARKETPLACES" = 0 ]; then
      ( cd / && "$CODEX_BIN" plugin marketplace remove "$MARKETPLACE" ) </dev/null >/dev/null 2>&1 \
        && echo "✔ codex marketplace $MARKETPLACE removed" \
        || true
    fi
  else
    echo "• codex CLI not found — skip plugin removal"
  fi
  remove_path "$CODEX_DIR/agent-bridge"
fi

# --- Antigravity ------------------------------------------------------------
if [ "$WITH_AGY" = 1 ]; then
  AGY_PLUGIN_DIR="$AGY_CONFIG_DIR/plugins/agent-bridge"
  if [ -d "$AGY_PLUGIN_DIR" ]; then
    for entry in plugin.json skills assets README.md mcp_config.json; do
      remove_path "$AGY_PLUGIN_DIR/$entry"
    done
    rmdir "$AGY_PLUGIN_DIR" 2>/dev/null || true
    if [ -e "$AGY_PLUGIN_DIR" ]; then
      echo "⚠ $AGY_PLUGIN_DIR still exists; remove it by hand"
    fi
  fi
  remove_path "$AGY_CONFIG_DIR/skills/agent-bridge"
fi

# --- DSH --------------------------------------------------------------------
if [ "$WITH_DSH" = 1 ]; then
  for profile in desktop web; do
    profile_dir="$DSH_HOME/profiles/$profile"
    [ -f "$profile_dir/package.json" ] || continue
    remove_path "$profile_dir/node_modules/agent-bridge"
    if [ -n "${NODE_BIN:-}" ]; then
      "$NODE_BIN" - "$profile_dir/package.json" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const pkgPath = process.argv[2];
const raw = fs.readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(raw);
let changed = false;
if (pkg.dependencies && typeof pkg.dependencies === 'object') {
  if (Object.hasOwn(pkg.dependencies, 'agent-bridge')) {
    delete pkg.dependencies['agent-bridge'];
    changed = true;
  }
}
if (pkg.dsh?.profile && Array.isArray(pkg.dsh.profile.bundles)) {
  const next = pkg.dsh.profile.bundles.filter((name) => name !== 'agent-bridge');
  if (next.length !== pkg.dsh.profile.bundles.length) {
    pkg.dsh.profile.bundles = next;
    changed = true;
  }
}
if (changed) {
  const out = JSON.stringify(pkg, null, 2) + '\n';
  const tmp = path.join(path.dirname(pkgPath), `.${path.basename(pkgPath)}.agent-bridge-${process.pid}.tmp`);
  fs.writeFileSync(tmp, out);
  try { fs.chmodSync(tmp, fs.statSync(pkgPath).mode); } catch {}
  fs.renameSync(tmp, pkgPath);
  process.stdout.write('updated');
} else {
  process.stdout.write('unchanged');
}
NODE
      echo "✔ dsh profile $profile package.json cleaned"
    else
      echo "⚠ node not found — remove \"agent-bridge\" from $profile_dir/package.json by hand"
    fi
  done
  remove_path "$DSH_HOME/skills/agent-bridge"
fi

echo
echo "Done."
echo "Task history under ~/.agent-bridge/tasks was left untouched; delete it manually if unwanted."
