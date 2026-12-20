#!/usr/bin/env python3
"""Compare engine.js move generation against chess/verifier.py."""
import json, random, subprocess, sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'chess'))
from verifier import START_FEN, parse_fen, legal_moves

FENS = [START_FEN,
        "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
        "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
        "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
        "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
        "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
        "8/4k3/8/8/8/8/4K3/4R2R w - - 0 1",  # check-ish, promotions absent
        "4k3/PPP4P/8/8/8/8/8/4K3 w - - 0 1",  # promotions both sides
       ]
rng = random.Random(7)
for _ in range(40):
    # random piece-soup FENs with guaranteed kings
    grid = [None] * 64
    for i in range(64):
        if rng.random() < 0.5:
            grid[i] = rng.choice("pnbrqkPNBRQK")
    wk, bk = rng.randrange(64), rng.randrange(64)
    while bk == wk: bk = rng.randrange(64)
    grid[wk], grid[bk] = "K", "k"
    if any(c and c in "pP" for c in grid[:8] + grid[56:]):
        continue
    rows = []
    for r in range(8):
        row, run = "", 0
        for c in grid[r * 8:(r + 1) * 8]:
            if c is None: run += 1
            else:
                if run: row += str(run); run = 0
                row += c
        if run: row += str(run)
        rows.append(row)
    FENS.append("/".join(rows) + f" {'wb'[rng.randint(0,1)]} {'KQkq- '[rng.randint(0,4)]} - 0 1")

proc = subprocess.Popen(["node", os.path.join(os.path.dirname(__file__), "engine.js")],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
fails = 0
def alg(sq):
    return "abcdefgh"[sq % 8] + str(8 - sq // 8)

for fen in FENS:
    board = parse_fen(fen)
    turn = "white" if fen.split()[1] == "w" else "black"
    expect = sorted(f"{alg(a)}{alg(b)}{p or ''}" for a, b, p, fl in legal_moves(board, turn, fen.split()[2]))
    proc.stdin.write(json.dumps({"type": "gen", "fen": fen}) + "\n"); proc.stdin.flush()
    got = sorted(json.loads(proc.stdout.readline())["moves"])
    if expect != got:
        fails += 1
        print("MISMATCH", fen)
        print(" missing:", set(expect) - set(got))
        print(" extra:  ", set(got) - set(expect))
proc.stdin.close(); proc.wait()
print("FAIL" if fails else "OK", f"({len(FENS)} positions)")
sys.exit(1 if fails else 0)