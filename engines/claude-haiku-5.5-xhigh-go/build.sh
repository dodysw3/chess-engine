#!/usr/bin/env bash
# Build the static engine binary that external.json runs as ./engine.
# Usage: ./build.sh   (from this directory; runs the unit tests first)
set -euo pipefail
cd "$(dirname "$0")"
gofmt -l . | grep . && { echo "gofmt: fix formatting first" >&2; exit 1; } || true
go vet ./...
go test -count=1 -short ./...
CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o engine .
echo "built $(pwd)/engine"
