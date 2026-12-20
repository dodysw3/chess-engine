"""Wrapper so the TS engine can be driven by the Python battle/check harness.

The real engine lives in engine.ts (Node). This file registers a SandboxedEngine
subclass whose choose() spawns `node engine.ts` and speaks the JSON-lines
protocol. Kept intentionally thin — all chess logic is in engine.ts.
"""
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))  # repo root
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from engines import sandboxed  # noqa: E402


class Seed21TurboTs(sandboxed.SandboxedEngine):
    name = "seed-2.1-turbo-ts"
    _cmd = ["node", "engine.ts"]
    _dir = _HERE
    _timeout = 1.0
    _sandbox = False
    _as = 34359738368  # 32 GiB virtual address space (Node's amaro TS stripper)
    _nproc = 8192
