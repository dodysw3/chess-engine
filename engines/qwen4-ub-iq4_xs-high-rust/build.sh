#!/bin/sh
# Build the engine binary into this directory (sandbox sees only /engine).
set -e
cd "$(dirname "$0")"
rustc -O -C target-feature=+crt-static -C panic=abort -o engine main.rs
echo "built: $(pwd)/engine"