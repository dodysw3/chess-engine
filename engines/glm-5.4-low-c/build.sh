#!/bin/sh
# Builds the static engine binary used in external.json.
set -e
cd "$(dirname "$0")"
gcc -O3 -march=x86-64-v2 -mbmi2 -fno-plt -flto -s -std=gnu11 -Wall -Wextra -o engine engine.c -lm
strip engine 2>/dev/null || true
