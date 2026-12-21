#!/bin/sh
# Builds the static ./engine binary used by external.json (cwd = this directory).
# Dev builds:   ./build.sh out/engine_test "-DOPT_LMR=0 -O3"
set -e
cd "$(dirname "$0")"
OUT="${1:-engine}"
EXTRA="${2:-}"
mkdir -p "$(dirname "$OUT")"
gcc -std=c11 -O3 -mpopcnt -mtune=skylake -fno-strict-aliasing -flto -static -s -DNDEBUG \
    -Wall -Wextra -o "$OUT" engine.c -lm $EXTRA
echo "built $OUT: $(wc -l < engine.c) lines source, $(stat -c %s "$OUT") bytes"
