#!/bin/sh
# Build the standalone engine binary (bun runtime embedded; runs inside the sandbox).
cd "$(dirname "$0")" && bun build --compile --minify engine.ts --outfile engine
