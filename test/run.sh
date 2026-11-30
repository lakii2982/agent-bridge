#!/bin/sh
# End-to-end test for agent-bridge using mock CLIs (no real agent runs, no tokens).
#
#   ./test/run.sh            # all suites
#   ./test/run.sh e2e        # protocol / parsing / resume / cancel
#   ./test/run.sh resilience # failure / timeout / orphan / restart
#   ./test/run.sh proxy      # proxy parsing, selection and a real proxied request
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${AB_TEST_ROOT:-/tmp/agent-bridge-test}

rm -rf "$ROOT"
mkdir -p "$ROOT/bin" "$ROOT/state" "$ROOT/work" "$ROOT/proj"

cp "$HERE/mock-cli.mjs" "$ROOT/bin/mock-cli.mjs"
chmod +x "$ROOT/bin/mock-cli.mjs"
for name in codex kimi opencode agy dsh; do
  ln -sf "$ROOT/bin/mock-cli.mjs" "$ROOT/bin/$name"
done

export AB_TEST_ROOT="$ROOT"
# Keep the real CLIs out of the run. paths.mjs asks the login shell for PATH,
# which on a machine with the real codex/kimi/opencode/agy lists them ahead of
# the mock directory, so the tests would delegate to real agents. Pointing SHELL
# at nothing makes it fall back to our PATH, where the mocks come first.
export SHELL=/nonexistent
STATUS=0
case "${1:-all}" in
  e2e)        node "$HERE/e2e.mjs" || STATUS=$? ;;
  resilience) node "$HERE/resilience.mjs" || STATUS=$? ;;
  proxy)      node "$HERE/proxy.mjs" || STATUS=$? ;;
  manifests)  node "$HERE/manifests.mjs" || STATUS=$? ;;
  *)          node "$HERE/manifests.mjs" || STATUS=$?
              node "$HERE/e2e.mjs" || STATUS=$?
              node "$HERE/resilience.mjs" || STATUS=$?
              node "$HERE/proxy.mjs" || STATUS=$? ;;
esac
exit "$STATUS"
