#!/usr/bin/env python3
"""Cross-check the engine's move generation and SAN against the reference verifier.

Drives `./engine -walk N` (random playouts) and verifies every emitted
position with chess/verifier.py: the legal move set must match exactly and
every SAN the engine produces must be accepted by verify_move.

Usage: python3 selftest.py [games] [seed]   (run from the engine directory)
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(HERE)))  # repo root

from chess.verifier import (IllegalMove, legal_moves, parse_fen,  # noqa: E402
                            verify_move)


def main():
    games = int(sys.argv[1]) if len(sys.argv) > 1 else 50
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else 7
    proc = subprocess.Popen(["./engine", "-walk", str(games), "-seed", str(seed)],
                            cwd=HERE, stdout=subprocess.PIPE, text=True)
    positions = moves_checked = 0
    for line in proc.stdout:
        rec = json.loads(line)
        fen = rec["fen"]
        board = parse_fen(fen)
        turn = fen.split()[1]
        turn = "white" if turn == "w" else "black"
        castling, ep = _castling(fen), _ep(fen)
        ref = {(frm, to, promo or None) for frm, to, promo, _ in
               legal_moves(board, turn, castling, ep)}
        mine = set()
        for m in rec["moves"]:
            frm = (8 - int(m["from"][1])) * 8 + (ord(m["from"][0]) - ord("a"))
            to = (8 - int(m["to"][1])) * 8 + (ord(m["to"][0]) - ord("a"))
            mine.add((frm, to, m.get("promotion")))
            try:
                verify_move(board, turn, {"san": m["san"]}, castling, ep)
            except IllegalMove as e:
                print("SAN rejected:", m["san"], "in", fen, "->", e)
                proc.kill()
                return 1
            moves_checked += 1
        if mine != ref:
            print("move set mismatch in", fen)
            print("  only mine:", sorted(mine - ref))
            print("  only ref :", sorted(ref - mine))
            proc.kill()
            return 1
        positions += 1
    proc.wait()
    print(f"ok: {positions} positions, {moves_checked} SAN moves verified")
    return 0


def _castling(fen):
    c = fen.split()[2]
    return "" if c == "-" else c


def _ep(fen):
    e = fen.split()[3]
    return None if e == "-" else e


if __name__ == "__main__":
    sys.exit(main())
