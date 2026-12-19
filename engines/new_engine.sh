#!/usr/bin/env bash
# Prepare a sealed subdirectory for a new chess engine.
#
# Usage:  ./new_engine.sh <engine_name>
#
# Creates engines/<engine_name>/ containing:
#   AGENTS.md       -> symlink to ../../ENGINES.md (the full engine contract)
#   verify.py       -> symlink to ../../chess/verifier.py (legal-move checker)
#   check_engine.py -> symlink to ../check_engine.py (premade engine verifier)
# Then prints the docker command that spawns a pi agent confined to that dir.
set -euo pipefail

name="${1:?usage: ./new_engine.sh <engine_name>}"
if ! [[ "$name" =~ ^[a-z][a-z0-9_]*$ ]]; then
  echo "engine name must be lowercase letters/digits/underscore, got: $name" >&2
  exit 1
fi
cd "$(dirname "$0")"   # engines/
if [[ -e "$name" ]]; then
  echo "engines/$name already exists" >&2
  exit 1
fi

mkdir "$name"
ln -s ../../ENGINES.md        "$name/AGENTS.md"
ln -s ../../chess/verifier.py "$name/verify.py"
ln -s ../check_engine.py      "$name/check_engine.py"

echo "engines/$name ready: AGENTS.md, verify.py, check_engine.py"
echo
echo "Spawn a pi agent confined to engines/$name (image: pi-sandbox, see docs):"
echo
cat <<EOF
docker run --rm -it \\
  -e ANTHROPIC_API_KEY \\
  -v "\$PWD/$name:/workspace" \\
  -v "\$PWD/../ENGINES.md:/workspace/AGENTS.md:ro" \\
  -v "\$PWD/../chess/verifier.py:/workspace/verify.py:ro" \\
  -v "\$PWD/check_engine.py:/workspace/check_engine.py:ro" \\
  pi-sandbox
EOF
echo
echo "Inside the container /workspace is the only writable directory."
echo "Verify your engine with:  python3 check_engine.py ."
