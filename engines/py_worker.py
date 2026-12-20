#!/usr/bin/env python3
"""JSON-lines choose() worker for built-in Python engines.

Reads one request per line on stdin, answers one move per line on stdout:
  -> {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":N,"error":null}
  <- {"type":"move","san":...} | {"type":"move","from":...,"to":...[,promotion]}
Usage: python3 engines/py_worker.py <engine_name>
"""
import inspect
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from engines.base import load_engine_file, _REGISTRY  # noqa: E402

name = sys.argv[1]
load_engine_file(str(ROOT / "engines" / name / "engine.py"), f"engines.{name}.engine")
cls = _REGISTRY[name]
try:
    inst = cls()
except TypeError:
    inst = cls(seed=0)
has_err = "error" in inspect.signature(inst.choose).parameters

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    if req.get("type") != "choose":
        continue
    try:
        if has_err:
            mv = inst.choose(req["fen"], req["turn"], req["legal_moves"], req["ply"], req.get("error"))
        else:
            mv = inst.choose(req["fen"], req["turn"], req["legal_moves"], req["ply"])
    except Exception as exc:  # noqa: BLE001
        sys.stdout.write(json.dumps({"type": "error", "error": repr(exc)}) + "\n")
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({"type": "move", **mv}) + "\n")
    sys.stdout.flush()
