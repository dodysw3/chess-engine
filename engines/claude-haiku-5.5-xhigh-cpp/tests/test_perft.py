"""Regression: perft node counts against published values (fast depths).

usage: python3 tests/test_perft.py   (builds nothing; uses ../engine)
"""
import os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "engine")

CASES = [  # (name, fen, depth, expected)
    ("startpos", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 4, 197281),
    ("kiwipete", "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 3, 97862),
    ("pos3", "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 5, 674624),
    ("pos4-mirrored", "r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1", 3, 9467),
    ("pos5", "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 3, 62379),
    ("pos6", "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 3, 89890),
]

def main():
    failed = 0
    for name, fen, depth, want in CASES:
        got = int(subprocess.run([ENGINE, "perft", str(depth), fen], capture_output=True, text=True,
                                 check=True).stdout)
        ok = got == want
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {name:14s} depth {depth}: {got} (want {want})")
    print("all perft counts match" if not failed else f"{failed} failed")
    return 1 if failed else 0

if __name__ == "__main__":
    sys.exit(main())
