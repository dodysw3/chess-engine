#!/usr/bin/env python3
"""Plays sandboxed games of this engine through the repo's own runner (engines.sandboxed).

  python3 tools/sandbox_game.py [games] [opponent]

The opponent is a random legal mover, so every game is won unless the engine
misbehaves; the point is to exercise bwrap + rlimits + the JSON-lines protocol
and to catch timeouts, crashes or illegal replies.  No external.json entry is
needed (the engine class is built directly from SandboxedEngine).
"""
import os
import random
import sys
import time
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE_DIR = Path(HERE).parent
ROOT = ENGINE_DIR.parent.parent
sys.path.insert(0, str(ROOT))

from chess.verifier import IllegalMove, START_FEN, board_to_fen, legal_moves, parse_fen, status_of, to_san, verify_move  # noqa: E402
from engines.sandboxed import SandboxedEngine  # noqa: E402


def make_cls(budget_ms=None):
    cmd = ["./engine"] + (["--ms", str(budget_ms)] if budget_ms else [])
    return type("SandboxedGlmMaxC", (SandboxedEngine,), {
        "name": "glm-5.4-max-c", "_cmd": cmd, "_dir": ENGINE_DIR, "_timeout": 1.0, "_sandbox": True})


def play(engine, rng, max_ply=400):
    board = parse_fen(START_FEN)
    turn, cas, ep, hm = "white", "KQkq", None, 0
    reps = {board_to_fen(board, turn, cas, ep): 1}
    worst = 0.0
    sans = []
    engine_white = True
    for ply in range(max_ply):
        legal = legal_moves(board, turn, cas, ep)
        sans_list = [to_san(board, turn, m, cas, ep, legal) for m in legal]
        if (turn == "white") == engine_white:
            t0 = time.time()
            mv = engine.choose(board_to_fen(board, turn, cas, ep), turn, sans_list, ply, None)
            worst = max(worst, time.time() - t0)
        else:
            mv = {"san": rng.choice(sans_list)}
        try:
            (board, turn, cas, ep), san = verify_move(board, turn, mv, cas, ep)
        except IllegalMove as e:
            return "illegal", f"ply {ply}: {e} (move {mv})", worst, sans
        sans.append(san)
        hm = 0 if (san[0].islower() or "x" in san or "=" in san) else hm + 1
        f = board_to_fen(board, turn, cas, ep)
        reps[f] = reps.get(f, 0) + 1
        st = status_of(board, turn, cas, ep, hm)
        if st == "checkmate":
            return ("win" if turn == "black") == engine_white and "win" or "loss", "checkmate", worst, sans
        if st in ("stalemate", "draw") or reps[f] >= 3:
            return "draw", st if st != "active" and st != "check" else "threefold repetition", worst, sans
    return "draw", "move cap", worst, sans


def main():
    games = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    budget = int(sys.argv[2]) if len(sys.argv) > 2 else None
    rng = random.Random(42)
    cls = make_cls(budget)
    results = {"win": 0, "draw": 0, "loss": 0, "illegal": 0}
    worst_all = 0.0
    for g in range(games):
        engine = cls()
        try:
            res, why, worst, sans = play(engine, rng)
        except Exception as e:  # TimeoutError / RuntimeError from the runner
            res, why, worst, sans = "error", f"{type(e).__name__}: {e}", 0.0, []
        finally:
            engine.close()
        results[res if res in results else "error"] = results.get(res if res in results else "error", 0) + 1
        worst_all = max(worst_all, worst)
        print(f"game {g + 1}: {res:8s} ({why}) plies {len(sans)} worst reply {worst * 1000:.0f} ms", flush=True)
    print("results:", results, f"worst reply overall {worst_all * 1000:.0f} ms")
    sys.exit(0 if results.get("error", 0) == 0 and results.get("illegal", 0) == 0 else 1)


if __name__ == "__main__":
    main()
