#!/usr/bin/env python3
"""Smoke-test registered engines: one choose() call per engine on the start
position, with a hard wall-clock alarm. Reports ms/move and legality.

Usage: python3 -m engines.smoke_engines [name ...]   (default: all registered)
"""
import signal
import sys
import time

from chess.verifier import START_FEN, parse_fen, legal_moves, to_san
from engines.base import discover, _REGISTRY

discover()

_board = parse_fen(START_FEN)
_mv = legal_moves(_board, "white", "KQkq", None)
LEGAL = [to_san(_board, "white", m, "KQkq", None, _mv) for m in _mv]
def _sq(i):
    return chr(ord('a') + i % 8) + str(8 - i // 8)


LEGAL_FT = {(_sq(m[0]), _sq(m[1])) for m in _mv}


def _timeout(*_):
    raise TimeoutError("smoke: choose() exceeded 30 s")


def smoke(name):
    cls = _REGISTRY[name]
    try:
        inst = cls()
    except TypeError:
        inst = cls(seed=1)
    signal.signal(signal.SIGALRM, _timeout)
    signal.setitimer(signal.ITIMER_REAL, 30)
    t0 = time.time()
    try:
        mv = inst.choose(START_FEN, "white", LEGAL, 0)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    ms = (time.time() - t0) * 1000
    if isinstance(mv, dict) and "san" in mv:
        ok, san = mv["san"] in LEGAL, mv["san"]
    elif isinstance(mv, dict) and "from" in mv:
        ok = (mv["from"], mv["to"]) in LEGAL_FT
        san = f"{mv['from']}-{mv['to']}"
    else:
        ok, san = mv in LEGAL, mv
    return ok, ms, san


def main():
    names = sys.argv[1:] or sorted(_REGISTRY)
    bad = []
    for n in names:
        try:
            ok, ms, san = smoke(n)
        except Exception as exc:  # noqa: BLE001
            ok, ms, san = False, -1, repr(exc)
        print(f"{'OK ' if ok else 'FAIL'} {n:<28} {ms:8.1f} ms  first={san}")
        if not ok:
            bad.append(n)
    print(f"\n{len(names) - len(bad)}/{len(names)} operational")
    if bad:
        print("failed:", bad)
        sys.exit(1)


if __name__ == "__main__":
    main()
