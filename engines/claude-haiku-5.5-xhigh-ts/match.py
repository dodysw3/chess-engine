#!/usr/bin/env python3
"""Offline match driver for claude-haiku-5.5-xhigh-ts.

Plays N games against one opponent with colors alternated, using the rules
and move-time limits of engines/battle.py (play_game). Unlike
`python3 -m engines.battle`, it loads only the engines it needs, because
battle.py's discover() imports every engines/*/engine.py at startup.

usage: python3 match.py --opp random --games 4 [--seed 1]
       opponents: random, greedy, minimax (depth 2), or any external
       engine listed in external.json. Games are not recorded and do not
       touch records/games.json (no ELO impact).
"""
import argparse
import collections
import os
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, ROOT)

from engines import battle  # noqa: E402
from engines.base import _REGISTRY, load_engine_file  # noqa: E402
from engines.sandboxed import load_external  # noqa: E402

ME = "claude-haiku-5.5-xhigh-ts"
BUILTIN = {"random": "engines/random/engine.py",
           "greedy": "engines/greedy/engine.py",
           "minimax": "engines/minimax/engine.py"}


def make(name):
    if name == ME or name in _REGISTRY:
        cls = _REGISTRY[name]
    elif name in BUILTIN:
        load_engine_file(os.path.join(ROOT, BUILTIN[name]), f"opp_{name}")
        cls = _REGISTRY[name]
    else:
        raise SystemExit(f"unknown opponent {name!r}")
    if name == "minimax":
        return cls(depth=2)
    return cls(seed=None) if "seed" in cls.__init__.__code__.co_varnames else cls()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--opp", default="random")
    ap.add_argument("--games", type=int, default=4)
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args()

    load_external()  # registers external engines (incl. ME) without importing Python engines

    score = collections.Counter()
    for g in range(args.games):
        me_white = (g % 2 == 0)
        me = make(ME)
        opp = make(args.opp)
        white, black = (me, opp) if me_white else (opp, me)
        t0 = time.time()
        result, reason, sans = battle.play_game(white, black)
        dt = time.time() - t0
        for e in (me, opp):
            if hasattr(e, "close"):
                e.close()
        if result == "error":
            outcome = "error"
        elif result == "draw":
            outcome = "draw"
        else:
            won = (result == "white") == me_white
            outcome = "win" if won else "loss"
        score[outcome] += 1
        print(f"game {g + 1}: me={'white' if me_white else 'black'} vs {args.opp}: "
              f"{outcome} ({reason}, {len(sans)} plies, {dt:.0f}s)", flush=True)
        if outcome != "win":
            moves = " ".join(f"{i // 2 + 1}{'.' if i % 2 == 0 else '...'}{s}" for i, s in enumerate(sans))
            print("  moves: " + moves, flush=True)
    print(f"score vs {args.opp}: W {score['win']} D {score['draw']} L {score['loss']}"
          f" E {score['error']}", flush=True)


if __name__ == "__main__":
    main()
