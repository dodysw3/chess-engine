"""Colour symmetry check for the evaluation.

For a random position P (from random legal play), its colour-flipped mirror
M (ranks flipped, colours swapped, side to move swapped) must evaluate to the
same score from the side-to-move point of view. Any sign error in an
evaluation term shows up as a mismatch.

usage: python3 tests/eval_symmetry.py [--positions N]
"""
import argparse, os, random, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__))
ENGDIR = os.path.dirname(HERE)
sys.path.insert(0, ENGDIR)
import verify

def mirror(fen):
    placement, turn, castling, ep = fen.split(" ")[:4]
    ranks = placement.split("/")[::-1]
    flipped = "/".join(r.swapcase() for r in ranks)
    t = "black" if turn == "white" else "white"
    c = "".join(sorted(ch.swapcase() for ch in castling if ch != "-")) if castling != "-" else "-"
    c = c if c else "-"
    e = "-" if ep == "-" else ep[0] + str(9 - int(ep[1]))
    return f"{flipped} {t} {c} {e}"

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--positions", type=int, default=1500)
    ap.add_argument("--binary", default=os.path.join(ENGDIR, "engine"))
    ap.add_argument("--seed", type=int, default=5); args = ap.parse_args()
    rng = random.Random(args.seed)
    fens = []
    while len(fens) < args.positions:
        board = verify.parse_fen(verify.START_FEN); turn, castling, ep = "white", "KQkq", None
        for _ in range(rng.randint(4, 120)):
            moves = verify.legal_moves(board, turn, castling, ep)
            if not moves: break
            frm, to, promo, _f = rng.choice(moves)
            mv = {"from": verify.sq_name(frm), "to": verify.sq_name(to)}
            if promo: mv["promotion"] = str(promo).lower()
            (board, turn, castling, ep), _ = verify.verify_move(board, turn, mv, castling, ep)
        fens.append(verify.board_to_fen(board, turn, castling, ep))
    mirrors = [mirror(f) for f in fens]
    out = subprocess.run([os.path.abspath(args.binary), "eval"], input="\n".join(fens + mirrors) + "\n",
                         capture_output=True, text=True, check=True).stdout.split()
    n = len(fens); bad = [(fens[i], int(out[i]), int(out[n + i])) for i in range(n) if out[i] != out[n + i]]
    print(f"positions={n} asymmetric={len(bad)}")
    for f, a, b in bad[:5]: print("  ", f, a, b)
    return 1 if bad else 0

if __name__ == "__main__":
    sys.exit(main())
