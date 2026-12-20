#!/usr/bin/env bash
# Compiles the engine into this directory (the sandbox runs `java -cp . Main` from here).
set -euo pipefail
cd "$(dirname "$0")"
javac -Xlint:all -d . Board.java Search.java Json.java Engine.java Main.java
