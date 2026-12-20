#!/usr/bin/env bash
# Runs the engine's test suite from the engine directory.
#   ./dev/run_tests.sh          quick pass (a few minutes)
#   ./dev/run_tests.sh --full   more crosscheck games and protocol games (slower)
# A type check runs too when a `tsc` is available (TSC env var or PATH).
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

FULL=0
[[ "${1:-}" == "--full" ]] && FULL=1
TSC_BIN="${TSC:-$(command -v tsc || true)}"
failures=0
run() {
  echo "== $*"
  if "$@"; then echo "   ok"; else echo "   FAILED"; failures=$((failures + 1)); fi
}

if [[ -n "$TSC_BIN" ]]; then
  # tsconfig names the node types; use the @types next to a local typescript install if present.
  TYPES_DIR="${TYPES_DIR:-$(dirname "$TSC_BIN")/../@types}"
  TYPE_ARGS=()
  [[ -d "$TYPES_DIR" ]] && TYPE_ARGS=(--typeRoots "$TYPES_DIR")
  run "$TSC_BIN" -p tsconfig.json "${TYPE_ARGS[@]}"
else
  echo "== type check skipped (no tsc on PATH; set TSC=/path/to/tsc to enable)"
fi
run bun dev/selftest.ts
run bun dev/eval_test.ts
if (( FULL )); then
  run python3 dev/crosscheck.py --games 40
  run python3 dev/mate_tests.py --mate1 60 --mate2 14
  run python3 dev/check_external.py --games 2
else
  run python3 dev/crosscheck.py --games 10
  run python3 dev/mate_tests.py --mate1 20 --mate2 8
  run python3 dev/check_external.py --games 1
fi

if (( failures )); then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"
