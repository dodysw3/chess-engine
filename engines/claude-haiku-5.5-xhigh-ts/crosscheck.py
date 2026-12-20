#!/usr/bin/env python3
"""Cross-check claude-haiku-5.5-xhigh-ts against the reference verifier.

Plays random games with chess/verifier.py (via the verify.py symlink) and,
at every position, compares the verifier's legal SAN list (check suffixes
stripped) with what engine.ts generates. Also includes a few tricky
positions (castling, promotions, en passant) from the perft suite.

usage: python3 crosscheck.py [--games 40] [--seed 1]
"""
import argparse
import json
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)  # verify.py -> chess/verifier.py

from verify import START_FEN, legal_moves, parse_fen, to_san, verify_move, board_to_fen  # noqa: E402

EXTRA_FENS = [
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
    "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
    "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
    "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
]


def strip(s):
    return s.rstrip("+#!?")


def random_positions(n_games, seed):
    """Yield (fen, sorted verifier SAN list) for positions in random games."""
    rng = random.Random(seed)
    for _ in range(n_games):
        board = parse_fen(START_FEN)
        turn, castling, ep = "white", "KQkq", None
        half, full = 0, 1
        for _ply in range(300):
            legal = legal_moves(board, turn, castling, ep)
            if not legal:
                break
            sans = [to_san(board, turn, mv, castling, ep, legal) for mv in legal]
            bfen = board_to_fen(board, turn, castling, ep).split()
            fen = f"{bfen[0]} {'w' if turn == 'white' else 'b'} {bfen[2]} {bfen[3]} {half} {full}"
            yield fen, sorted(strip(s) for s in sans)
            san = rng.choice(sans)
            (board, turn, castling, ep), played = verify_move(board, turn, {"san": san}, castling, ep)
            if "x" in played or played[0].islower():
                half = 0
            else:
                half += 1
            if turn == "white":
                full += 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--games", type=int, default=40)
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args()

    cases = list(random_positions(args.games, args.seed))
    for fen in EXTRA_FENS:
        board = parse_fen(fen)
        f = fen.split()
        legal = legal_moves(board, f[1] == "w" and "white" or "black", f[2], None if f[3] == "-" else f[3])
        turn = "white" if f[1] == "w" else "black"
        sans = [to_san(board, turn, mv, f[2], None if f[3] == "-" else f[3], legal) for mv in legal]
        cases.append((fen, sorted(strip(s) for s in sans)))

    # Run the TypeScript side once over all FENs.
    fens = [c[0] for c in cases]
    proc = subprocess.run(
        ["bun", os.path.join(HERE, "dump_sans.ts")],
        input="\n".join(fens) + "\n", capture_output=True, text=True, check=True, cwd=HERE,
    )
    got_lines = proc.stdout.strip().split("\n")
    if len(got_lines) != len(cases):
        print(f"FAIL: expected {len(cases)} result lines, got {len(got_lines)}")
        sys.exit(1)

    bad = 0
    total_moves = 0
    for (fen, want), line in zip(cases, got_lines):
        got = json.loads(line)
        total_moves += len(want)
        if got != want:
            bad += 1
            if bad <= 5:
                only_want = sorted(set(want) - set(got))
                only_got = sorted(set(got) - set(want))
                print(f"MISMATCH {fen}\n  verifier-only: {only_want}\n  engine-only:   {only_got}")
    print(f"positions: {len(cases)}  legal moves compared: {total_moves}  mismatched positions: {bad}")
    print("PASS" if bad == 0 else "FAIL")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
