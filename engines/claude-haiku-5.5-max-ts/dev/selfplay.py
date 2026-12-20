#!/usr/bin/env python3
"""Self-play with the production engine over the JSON-lines protocol.

Each game is verified move by move with verify.py. Prints the result and
timing, and writes the moves as PGN-style SAN to a file in /tmp.

Usage (from the engine directory):  python3 dev/selfplay.py [--games 1] [--seed 1] [--cmd "bun engine.ts"]
"""
import argparse
import os
import random
import sys
import time

HERE = os.path.dirname(os.path.realpath(__file__))
ENGINE_DIR = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, ENGINE_DIR)

from verify import (START_FEN, IllegalMove, board_to_fen, legal_moves, parse_fen,  # noqa: E402
                    sq_name, status_of, to_san, verify_move)
from check_external import new_engine  # noqa: E402


def play(cmd, opening_plies, seed, out_path):
    rng = random.Random(seed)
    board = parse_fen(START_FEN)
    turn, castling, ep, halfmove = "white", "KQkq", None, 0
    eng = new_engine(cmd)
    sans, ms_list = [], []
    result = None
    try:
        for ply in range(400):
            legal = legal_moves(board, turn, castling, ep)
            if not legal:
                result = status_of(board, turn, castling, ep, halfmove)
                break
            if status_of(board, turn, castling, ep, halfmove) == "draw":
                result = "draw"
                break
            if ply < opening_plies:
                # Random opening moves give different games for a given seed.
                mv = rng.choice(legal)
                pick = {"from": sq_name(mv[0]), "to": sq_name(mv[1]), "promotion": mv[2]}
            else:
                sans_all = [to_san(board, turn, mv, castling, ep, legal) for mv in legal]
                fen = board_to_fen(board, turn, castling, ep) + f" {halfmove} {ply // 2 + 1}"
                t0 = time.perf_counter()
                pick = eng.choose(fen, turn, sans_all, ply)
                ms_list.append((time.perf_counter() - t0) * 1000)
            try:
                (board, turn, castling, ep), san = verify_move(board, turn, pick, castling, ep)
            except IllegalMove as e:
                result = f"ILLEGAL at ply {ply}: {e}"
                break
            pawn_or_cap = "x" in san or san[0].islower()
            halfmove = 0 if pawn_or_cap else halfmove + 1
            sans.append(san)
    finally:
        eng.close()
    if result is None:
        result = "max_ply"
    with open(out_path, "w") as f:
        for i in range(0, len(sans), 2):
            num = i // 2 + 1
            black = f" {sans[i + 1]}" if i + 1 < len(sans) else ""
            f.write(f"{num}. {sans[i]}{black}\n")
        f.write(f"\nResult: {result}\n")
    avg = sum(ms_list) / len(ms_list) if ms_list else 0
    worst = max(ms_list) if ms_list else 0
    return result, len(sans), avg, worst


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--games", type=int, default=1)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--opening", type=int, default=4, help="random plies at the start")
    ap.add_argument("--cmd", default="bun engine.ts")
    args = ap.parse_args()
    for g in range(args.games):
        out = f"/tmp/selfplay-{args.seed + g}.pgn"
        result, plies, avg, worst = play(args.cmd, args.opening, args.seed + g, out)
        print(f"game {g} (seed {args.seed + g}): {result} after {plies} plies; "
              f"avg {avg:.0f} ms, worst {worst:.0f} ms per move; moves in {out}")


if __name__ == "__main__":
    main()
