#!/bin/sh
# Build the engine binary used by external.json (cmd ["./engine"]).
set -e
cd "$(dirname "$0")"
g++ -std=c++17 -O2 -Wall -Wextra -Wshadow -march=x86-64-v2 -static -o engine engine.cpp
echo "built ./engine"
