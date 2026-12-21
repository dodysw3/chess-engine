#!/usr/bin/env python3
"""Cross-checks the engine's move generation against the repo's rules (chess/verifier.py).

  python3 tools/crosscheck.py divide "<fen>" <depth>   # compare perft splits, drill into diffs
  python3 tools/crosscheck.py playouts <games> <seed>  # compare legal move lists on random playouts

Engine square names are converted to the verifier's index 0 = a8 ... 63 = h1.
"""
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "engine")
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, ROOT)

from chess.verifier import (IllegalMove, START_FEN, board_to_fen, legal_moves, parse_fen,  # noqa: E402
                            status_of, to_san, verify_move)


def sq_name(i):
    return chr(ord("a") + i % 8) + str(8 - i // 8)


def sq_index(name):
    return (8 - int(name[1])) * 8 + (ord(name[0]) - ord("a"))


def engine_fen(board, turn, cas, ep):
    return board_to_fen(board, turn, cas, ep)


def engine_moves(fen):
    out = subprocess.run([ENGINE, "moves", fen], capture_output=True, text=True, check=True).stdout
    return set(out.split())


def verifier_moves(board, turn, cas, ep):
    """Legal moves as from/to[/promo] strings."""
    res = set()
    for frm, to, promo, _flag in legal_moves(board, turn, cas, ep):
        s = sq_name(frm) + sq_name(to) + (promo or "")
        res.add(s)
    return res


def vperft(board, turn, cas, ep, depth):
    moves = legal_moves(board, turn, cas, ep)
    if depth == 0:
        return 1
    n = 0
    for mv in moves:
        (b2, t2, c2, e2), _ = verify_move(board, turn, {"from": sq_name(mv[0]), "to": sq_name(mv[1]),
                                                        "promotion": mv[2]} if mv[2] else
                                          {"from": sq_name(mv[0]), "to": sq_name(mv[1])}, cas, ep)
        n += vperft(b2, t2, c2, e2, depth - 1)
    return n


def divide(board, turn, cas, ep, depth):
    """Compare engine and verifier per move; recurses into the first mismatch."""
    fen = engine_fen(board, turn, cas, ep)
    out = subprocess.run([ENGINE, "divide", fen, str(depth)], capture_output=True, text=True, check=True).stdout
    eng = {}
    for line in out.splitlines():
        if ":" in line and not line.startswith("total"):
            k, v = line.split(":")
            eng[k] = int(v)
    bad = 0
    for mv in legal_moves(board, turn, cas, ep):
        name = sq_name(mv[0]) + sq_name(mv[1]) + (mv[2] or "")
        (b2, t2, c2, e2), _ = verify_move(board, turn, {"from": sq_name(mv[0]), "to": sq_name(mv[1]),
                                                        "promotion": mv[2]} if mv[2] else
                                          {"from": sq_name(mv[0]), "to": sq_name(mv[1])}, cas, ep)
        n = vperft(b2, t2, c2, e2, depth - 1)
        if eng.get(name) != n:
            print(f"MISMATCH after {name}: engine {eng.get(name)} verifier {n}")
            bad += 1
            if depth > 1:
                divide(b2, t2, c2, e2, depth - 1)
                break
    extra = set(eng) - {sq_name(m[0]) + sq_name(m[1]) + (m[2] or "") for m in legal_moves(board, turn, cas, ep)}
    if extra:
        print("engine generated moves the verifier rejects:", sorted(extra))
        bad += 1
    return bad


def playouts(games, seed):
    rng = random.Random(seed)
    checked = mismatches = 0
    for g in range(games):
        board = parse_fen(START_FEN)
        turn, cas, ep, hm = "white", "KQkq", None, 0
        reps = {board_to_fen(board, turn, cas, ep): 1}
        for ply in range(400):
            legal = legal_moves(board, turn, cas, ep)
            if not legal:
                break
            st = status_of(board, turn, cas, ep, hm)
            if st == "draw":
                break
            fen = engine_fen(board, turn, cas, ep)
            vm = verifier_moves(board, turn, cas, ep)
            em = engine_moves(fen)
            checked += 1
            if vm != em:
                mismatches += 1
                print(f"MISMATCH at {fen}\n  verifier only: {sorted(vm - em)}\n  engine only:   {sorted(em - vm)}")
                if mismatches > 10:
                    return checked, mismatches
            mv = rng.choice(legal)
            promo = mv[2]
            (board, turn, cas, ep), san = verify_move(board, turn, {"from": sq_name(mv[0]), "to": sq_name(mv[1]),
                                                                    "promotion": promo} if promo else
                                                      {"from": sq_name(mv[0]), "to": sq_name(mv[1])}, cas, ep)
            hm = 0 if (san[0].islower() or "x" in san or "=" in san) else hm + 1
            f = board_to_fen(board, turn, cas, ep)
            reps[f] = reps.get(f, 0) + 1
            if reps[f] >= 3:
                break
    return checked, mismatches


def main():
    cmd = sys.argv[1]
    if cmd == "divide":
        fen = sys.argv[2]
        depth = int(sys.argv[3])
        parts = fen.split()
        board = parse_fen(fen)
        turn = "white" if parts[1] in ("w", "white") else "black"
        cas = "" if parts[2] == "-" else parts[2]
        ep = None if len(parts) < 4 or parts[3] == "-" else parts[3]
        bad = divide(board, turn, cas, ep, depth)
        print("mismatches:", bad)
        sys.exit(1 if bad else 0)
    if cmd == "playouts":
        checked, bad = playouts(int(sys.argv[2]), int(sys.argv[3]) if len(sys.argv) > 3 else 1)
        print(f"checked {checked} positions, {bad} mismatches")
        sys.exit(1 if bad else 0)
    print(__doc__)


if __name__ == "__main__":
    main()
