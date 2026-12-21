#!/bin/sh
# Rebuild the engine binary from source (Go toolchain required).
set -eu
cd "$(dirname "$0")"
CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o engine .
