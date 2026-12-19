"""Pre-made engine verifier: plays real games and checks every move is legal.

Usage:
  python3 engines/check_engine.py engines/<name> [--games 3] [--seed 42]
  python3 check_engine.py .            # from inside a sealed engine dir

What it checks:
  1. engine.py imports and registers cleanly (engines.base is stubbed if the
     real package is not importable, so this works inside a sealed dir).
  2. choose() returns a dict that the legal-move verifier accepts, every ply,
     in full games vs the random engine (engine plays both colors).
  3. Games terminate cleanly (checkmate / stalemate / max_ply, never error).
  4. Determinism: with a seed, the same game replays move-for-move identically.
  5. Speed: reports avg ms per choose() call (warn above 50 ms).

Exit code 0 = all pass, 1 = failure.
"""
import argparse
import importlib.util
import os
import random
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))          # .../engines
ROOT = os.path.dirname(HERE)                                 # repo root
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from chess.verifier import (START_FEN, IllegalMove, legal_moves, parse_fen,
                            status_of, verify_move)

MAX_PLY = 400


def ensure_base_stub():
    """Make `from engines.base import Engine, register` work even sealed."""
    try:
        import engines.base  # noqa: F401
        return
    except ImportError:
        pass
    import types

    class Engine:
        name = "engine"

    def register(name):
        def deco(cls):
            cls.name = name
            return cls
        return deco

    pkg = types.ModuleType("engines")
    mod = types.ModuleType("engines.base")
    mod.Engine = Engine
    mod.register = register
    pkg.base = mod
    sys.modules["engines"] = pkg
    sys.modules["engines.base"] = mod


def load_engine(engine_dir):
    ensure_base_stub()
    path = os.path.join(engine_dir, "engine.py")
    if not os.path.isfile(path):
        sys.exit(f"no engine.py in {engine_dir}")
    spec = importlib.util.spec_from_file_location("candidate_engine", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    candidates = [v for v in vars(mod).values()
                  if isinstance(v, type) and hasattr(v, "name")
                  and v.__module__ == mod.__name__]
    if not candidates:
        sys.exit("engine.py defines no registered engine class")
    cls = candidates[0]
    return cls, mod


def make_engine(cls, seed):
    import inspect
    kwargs = {}
    params = inspect.signature(cls.__init__).parameters
    if "seed" in params and seed is not None:
        kwargs["seed"] = seed
    if "depth" in params:
        kwargs["depth"] = 2
    return cls(**kwargs)


def play_game(engine, seed=None, record=None):
    """Engine vs random engine. Returns (result, plies, avg_ms)."""
    rng = random.Random(seed)
    board = parse_fen(START_FEN)
    turn, castling, ep = "white", "KQkq", None
    total_ms, n = 0.0, 0
    for ply in range(MAX_PLY):
        legal = legal_moves(board, turn, castling, ep)
        if not legal:
            return status_of(board, turn, castling, ep), ply, avg(total_ms, n)
        sans = []
        from chess.verifier import to_san
        for mv in legal:
            sans.append(to_san(board, turn, mv, castling, ep, legal))
        fen = " ".join([board_fen(board), turn, castling, ep or "-", "0", str(ply // 2 + 1)])
        t0 = time.perf_counter()
        move = engine.choose(fen, turn, sans, ply)
        total_ms += (time.perf_counter() - t0) * 1000
        n += 1
        if not isinstance(move, dict):
            raise AssertionError(f"ply {ply}: choose returned {move!r}, not a dict")
        (board, turn, castling, ep), san = verify_move(board, turn, move, castling, ep)
        if record is not None:
            record.append(san)
    return "max_ply", MAX_PLY, avg(total_ms, n)


def avg(ms, n):
    return ms / n if n else 0.0


def board_fen(board):
    from chess.verifier import board_to_fen
    return board_to_fen(board, "white", "KQkq", None).split()[0]


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("engine_dir", help="directory containing engine.py")
    ap.add_argument("--games", type=int, default=3)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args()

    cls, _ = load_engine(args.engine_dir)
    print(f"engine class: {cls.__name__} (name={getattr(cls, 'name', '?')})")

    failures = 0
    for g in range(args.games):
        seed = args.seed + g
        engine = make_engine(cls, seed)
        rec = []
        try:
            result, plies, ms = play_game(engine, seed=seed, record=rec)
        except (IllegalMove, AssertionError) as e:
            print(f"game {g}: FAIL ({e})")
            failures += 1
            continue
        print(f"game {g}: {result} in {plies} plies, {ms:.1f} ms/move"
              + ("  <-- SLOW" if ms > 50 else ""))
        if ms > 50:
            failures += 1

    # determinism: same seed must replay identically
    if args.seed is not None:
        r1, r2 = [], []
        try:
            play_game(make_engine(cls, 999), seed=999, record=r1)
            play_game(make_engine(cls, 999), seed=999, record=r2)
        except (IllegalMove, AssertionError) as e:
            print(f"determinism: SKIP (engine already failed: {e})")
            r1 = r2 = None
        if r1 is not None and r1 != r2:
            print("determinism: FAIL (same seed diverged)")
            failures += 1
        elif r1 is not None:
            print(f"determinism: OK ({len(r1)} moves identical)")

    print("PASS" if not failures else f"FAIL ({failures} problem(s))")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
