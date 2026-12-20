#!/usr/bin/env python3
"""Cross-checks the TypeScript move generator against verify.py, the authoritative rules.

Plays random games (from the start position and from tactical positions that
exercise castling, en passant and promotion), and at every ply compares the
engine's legal-move set (dev/dump_legal.ts) with verify.legal_moves().

Usage (from the engine directory):  python3 dev/crosscheck.py [--games N] [--seed S]
"""
import argparse
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
ENGINE_DIR = os.path.dirname(HERE)
sys.path.insert(0, ENGINE_DIR)

from verify import (START_FEN, board_to_fen, legal_moves, parse_fen,  # noqa: E402
                    sq_name, status_of, verify_move)

START_POINTS = [
    START_FEN,
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
    "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
    "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
    "r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1",
    "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
    "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
]


def uci(mv):
    frm, to, promo, _flag = mv
    return sq_name(frm) + sq_name(to) + (promo or "")


def ts_legal_batch(fens):
    proc = subprocess.run(
        ["bun", os.path.join(ENGINE_DIR, "dev", "dump_legal.ts")],
        input="\n".join(fens) + "\n", capture_output=True, text=True, check=True,
    )
    return proc.stdout.rstrip("\n").split("\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--games", type=int, default=40, help="random games per start point")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--plies", type=int, default=220)
    args = ap.parse_args()
    rng = random.Random(args.seed)

    checked = mismatches = positions_with_promos = en_passant = castles = 0
    for start in START_POINTS:
        fields = start.split()
        for _ in range(args.games):
            board = parse_fen(start)
            turn = "white" if fields[1] == "w" else "black"
            castling = fields[2]
            ep = None if fields[3] == "-" else fields[3]
            halfmove = 0
            batch = []  # (fen, sorted UCI moves according to the verifier)
            for _ply in range(args.plies):
                legal = legal_moves(board, turn, castling, ep)
                if not legal or status_of(board, turn, castling, ep, halfmove) == "draw":
                    break
                batch.append((board_to_fen(board, turn, castling, ep), sorted(uci(m) for m in legal)))
                if any(m[2] for m in legal):
                    positions_with_promos += 1
                # Random move, biased towards captures and pawn moves for variety.
                pool = legal
                if rng.random() < 0.4:
                    tactical = [m for m in legal if m[3] == "ep" or m[2] or board[m[1]] is not None
                                or (board[m[0]] or "").upper() == "P"]
                    if tactical:
                        pool = tactical
                mv = rng.choice(pool)
                en_passant += mv[3] == "ep"
                castles += mv[3] in ("castle-k", "castle-q")
                pawn_or_capture = board[mv[1]] is not None or (board[mv[0]] or "").upper() == "P"
                halfmove = 0 if pawn_or_capture else halfmove + 1
                (board, turn, castling, ep), _san = verify_move(
                    board, turn, {"from": sq_name(mv[0]), "to": sq_name(mv[1]), "promotion": mv[2]},
                    castling, ep)
            for (fen, want), got in zip(batch, ts_legal_batch([f for f, _ in batch])):
                checked += 1
                have = got.split()
                if have != want:
                    mismatches += 1
                    if mismatches <= 10:
                        print(f"MISMATCH at {fen}\n  verifier only: {sorted(set(want) - set(have))}\n"
                              f"  engine only:   {sorted(set(have) - set(want))}")
    print(f"positions checked: {checked}; mismatches: {mismatches}; positions with promotions: "
          f"{positions_with_promos}; en passant moves played: {en_passant}; castles played: {castles}")
    print("CROSSCHECK PASSED" if mismatches == 0 else "CROSSCHECK FAILED")
    sys.exit(0 if mismatches == 0 else 1)


if __name__ == "__main__":
    main()
