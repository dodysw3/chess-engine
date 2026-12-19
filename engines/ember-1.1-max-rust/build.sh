#!/bin/sh
set -e
cd "$(dirname "$0")"
rustc -O -C opt-level=3 -C codegen-units=1 -C lto=fat -C panic=abort \
  -C target-feature=+crt-static -o engine main.rs
chmod +x engine
