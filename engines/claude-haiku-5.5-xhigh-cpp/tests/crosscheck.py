"""Cross-check the C++ move generator against the repo's legal-move verifier.

Plays random legal games with verify.py (the shared rules reference), and at
every visited position compares the engine's legal-move set (batch mode of
./engine moves) with the verifier's set. Exit 0 = identical everywhere.

usage: python3 tests/crosscheck.py [--games N] [--seed S]
"""
import argparse
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENGDIR = os.path.dirname(HERE)
sys.path.insert(0, ENGDIR)
import verify  # noqa: E402  (symlink to chess/verifier.py)


def uci_of_verifier(mv):
    frm, to, promo, _flag = mv
    s = verify.sq_name(frm) + verify.sq_name(to)
    if promo:
        s += str(promo).lower()
    return s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--games", type=int, default=150)
    ap.add_argument("--max-plies", type=int, default=160)
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args()
    rng = random.Random(args.seed)

    fens = []          # (fen, verifier_uci_set)
    for _ in range(args.games):
        board = verify.parse_fen(verify.START_FEN)
        turn, castling, ep = "white", "KQkq", None
        for _ply in range(args.max_plies):
            moves = verify.legal_moves(board, turn, castling, ep)
            if not moves:
                break
            fen = verify.board_to_fen(board, turn, castling, ep)
            fens.append((fen, {uci_of_verifier(m) for m in moves}))
            frm, to, promo, _f = rng.choice(moves)
            mv = {"from": verify.sq_name(frm), "to": verify.sq_name(to)}
            if promo:
                mv["promotion"] = str(promo).lower()
            (board, turn, castling, ep), _san = verify.verify_move(board, turn, mv, castling, ep)

    engine = os.path.join(ENGDIR, "engine")
    proc = subprocess.run(
        [engine, "moves"],
        input="\n".join(f for f, _ in fens) + "\n",
        capture_output=True, text=True, check=True,
    )
    lines = proc.stdout.split("\n")
    bad = 0
    for i, (fen, want) in enumerate(fens):
        got = set(lines[i].split()) if lines[i] != "ERR" else None
        if got != want:
            bad += 1
            if bad <= 10:
                print("MISMATCH", fen)
                print("   engine-only:", sorted((got or set()) - want))
                print("   verifier-only:", sorted(want - (got or set())))
    print(f"positions={len(fens)} mismatches={bad}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
