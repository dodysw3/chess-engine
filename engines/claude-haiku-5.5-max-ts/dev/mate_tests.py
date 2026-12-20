#!/usr/bin/env python3
"""Mating-ability tests against the authoritative verifier.

Random K+Q vs K and K+R vs K positions (white to move) are generated; verify.py
finds every mate in one and, separately, mate-in-two positions by brute force.
The engine (over the real JSON-lines protocol) must find a mating move whenever
one exists.

Usage (from the engine directory):  python3 dev/mate_tests.py [--mate1 60] [--mate2 6]
"""
import argparse
import os
import random
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
ENGINE_DIR = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, ENGINE_DIR)

from verify import (board_to_fen, legal_moves, sq_name, status_of,  # noqa: E402
                    to_san, verify_move)
from check_external import new_engine  # noqa: E402


def after(board, turn, castling, ep, mv):
    """Position after the verifier-legal move mv = (frm, to, promo, flag)."""
    (nb, nt, nc, ne), _san = verify_move(
        board, turn, {"from": sq_name(mv[0]), "to": sq_name(mv[1]), "promotion": mv[2]}, castling, ep)
    return nb, nt, nc, ne


def random_position(rng, white_extra):
    """Two kings plus the given white pieces on random squares; black not in check."""
    while True:
        board = [None] * 64
        squares = rng.sample(range(64), 2 + len(white_extra))
        board[squares[0]] = "K"
        board[squares[1]] = "k"
        for piece, sq in zip(white_extra, squares[2:]):
            board[sq] = piece
        wk, bk = squares[0], squares[1]
        if max(abs(wk // 8 - bk // 8), abs(wk % 8 - bk % 8)) <= 1:
            continue
        if status_of(board, "black", "-", None) in ("check", "checkmate"):
            continue
        if not legal_moves(board, "white", "-", None):
            continue
        return board


def mate_in_one_moves(board, turn, castling="-", ep=None):
    out = []
    for mv in legal_moves(board, turn, castling, ep):
        nb, nt, nc, ne = after(board, turn, castling, ep, mv)
        if status_of(nb, nt, nc, ne) == "checkmate":
            out.append(mv)
    return out


def forced_mate_in_two(board, first):
    """True if white's move `first` is followed by a mate in one against every defence."""
    b1, _t1, c1, e1 = after(board, "white", "-", None, first)
    if status_of(b1, "black", c1, e1) in ("checkmate", "stalemate", "draw"):
        return False
    replies = legal_moves(b1, "black", c1, e1)
    if not replies:
        return False
    for rp in replies:
        b2, _t2, c2, e2 = after(b1, "black", c1, e1, rp)
        if not mate_in_one_moves(b2, "white", c2, e2):
            return False
    return True


def mate_in_two_exists(board):
    return any(forced_mate_in_two(board, mv) for mv in legal_moves(board, "white", "-", None))


def ask(eng, board):
    legal = legal_moves(board, "white", "-", None)
    sans = [to_san(board, "white", mv, "-", None, legal) for mv in legal]
    fen = board_to_fen(board, "white", "-", None) + " 0 1"
    return eng.choose(fen, "white", sans, 0)


def pick_to_move(pick, legal):
    return next((m for m in legal if sq_name(m[0]) == pick.get("from")
                 and sq_name(m[1]) == pick.get("to")
                 and (m[2] or "") == (pick.get("promotion") or "")), None)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mate1", type=int, default=60, help="positions with a mate in one")
    ap.add_argument("--mate2", type=int, default=6, help="positions with a forced mate in two")
    ap.add_argument("--seed", type=int, default=5)
    ap.add_argument("--cmd", default="bun engine.ts")
    args = ap.parse_args()
    rng = random.Random(args.seed)

    failures = 0
    tested1 = 0
    tried = 0
    while tested1 < args.mate1 and tried < 200000:
        tried += 1
        board = random_position(rng, rng.choice([["Q"], ["R"], ["Q", "R"]]))
        mates = mate_in_one_moves(board, "white")
        if not mates:
            continue
        tested1 += 1
        eng = new_engine(args.cmd)
        try:
            pick = ask(eng, board)
        finally:
            eng.close()
        mv = pick_to_move(pick, legal_moves(board, "white", "-", None))
        if mv is None or mv not in mates:
            failures += 1
            print(f"MISSED MATE-IN-1: {board_to_fen(board, 'white', '-', None)} engine chose {pick}")
    print(f"mate-in-one positions tested: {tested1}; engine found a mate: {tested1 - failures}")

    tested2 = found2 = 0
    tried = 0
    while tested2 < args.mate2 and tried < 400:
        tried += 1
        board = random_position(rng, ["Q"])
        if mate_in_one_moves(board, "white") or not mate_in_two_exists(board):
            continue
        tested2 += 1
        eng = new_engine(args.cmd)
        try:
            pick = ask(eng, board)
        finally:
            eng.close()
        mv = pick_to_move(pick, legal_moves(board, "white", "-", None))
        if mv is not None and forced_mate_in_two(board, mv):
            found2 += 1
        else:
            failures += 1
            print(f"MISSED MATE-IN-2: {board_to_fen(board, 'white', '-', None)} engine chose {pick}")
    print(f"mate-in-two positions tested: {tested2}; engine found a forced mate: {found2}")
    print("MATE TESTS PASSED" if failures == 0 else f"MATE TESTS: {failures} failure(s)")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
