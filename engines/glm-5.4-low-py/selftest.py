"""Self-test for glm-5.4-low-py: move generation vs verify.py, speed, search.

    python3 selftest.py            # perft cross-check + benchmarks
"""
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, ROOT)
os.environ.setdefault("GLM_PY_MS", "750")

from chess.verifier import legal_moves, parse_fen  # noqa: E402
import importlib.util  # noqa: E402

_spec = importlib.util.spec_from_file_location("glm_py_engine", os.path.join(HERE, "engine.py"))
eng = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(eng)

SUITE = [
    ("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -", 3),
    ("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -", 2),
    ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -", 4),
    ("r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 2),
    ("rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 2),
    ("r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 2),
    ("r3k2r/8/8/8/8/8/8/R3K2R w KQkq -", 3),
    ("r3k2r/8/8/8/8/8/8/R3K2R b KQkq -", 3),
    ("8/8/8/8/k2Pp2Q/8/8/3K4 b - d3", 4),
    ("8/8/8/8/k1pP3R/8/8/3K4 b - d3", 4),
    ("n1n5/PPPk4/8/8/8/8/4Kppp/5N1N b - - 0 1", 3),
    ("8/PPP4k/8/8/8/8/4Kppp/8 w - -", 3),
    ("n1n5/PPPk4/8/8/8/8/4Kppp/5N1N b - - 0 1", 3),
]


def bfen(pos):
    out = []
    for r in range(8):
        row = ""
        k = 0
        for f in range(8):
            pc = pos.bd[r * 8 + f]
            if pc < 0:
                k += 1
            else:
                if k:
                    row += str(k)
                    k = 0
                row += "PNBRQKpnbrqk"[pc]
        if k:
            row += str(k)
        out.append(row)
    return "/".join(out)


def crstr(cr):
    return (("K" if cr & 1 else "") + ("Q" if cr & 2 else "") +
            ("k" if cr & 4 else "") + ("q" if cr & 8 else "")) or "-"


def vcount(pos, depth):
    """Leaf count where every node's move list is the verifier's."""
    from chess.verifier import legal_moves, sq_name
    fen = " ".join([bfen(pos), "wb"[pos.side], crstr(pos.cr),
                    "-" if pos.ep < 0 else eng.SQN[pos.ep]])
    parts = fen.split()
    lm = legal_moves(parse_fen(fen), "white" if pos.side == 0 else "black",
                     parts[2], None if parts[3] == "-" else parts[3])
    mine = sorted(eng.SQN[m & 63] + eng.SQN[m >> 6 & 63] +
                  ("" if not m >> 20 & 15 else "pnbrqk"[((m >> 20 & 15) - 1) % 6])
                  for m in pos.legal())
    ref = sorted(sq_name(a) + sq_name(b) + (p or "") for a, b, p, f in lm)
    assert mine == ref, (fen, [x for x in ref if x not in mine],
                         [x for x in mine if x not in ref])
    if depth == 1:
        return len(lm)
    n = 0
    for m in pos.legal():
        u = pos.make(m)
        n += vcount(pos, depth - 1)
        pos.unmake(m, u)
    return n


def main():
    t0 = time.perf_counter()
    bad = 0
    for fen, depth in SUITE:
        parts = fen.split()
        board = parse_fen(fen)
        pos = eng.Pos(eng.PMG, eng.PEG)
        pos.set_fen(fen)
        pos.hist = [pos.key]
        mine = pos.perft(depth)
        ref = vcount(pos, depth)
        ok = mine == ref
        bad += not ok
        print(f"{'ok ' if ok else 'BAD'} perft {depth} = {mine:>9} (verifier {ref:>9})  {fen[:40]}")
    print(f"perft checks done in {time.perf_counter() - t0:.1f}s, {bad} mismatches")

    pos = eng.Pos(eng.PMG, eng.PEG)
    pos.set_fen(eng.START_FEN)
    for d in (4, 5):
        t0 = time.perf_counter()
        n = pos.perft(d)
        dt = time.perf_counter() - t0
        print(f"perft {d}: {n} nodes in {dt:.2f}s ({n / dt / 1e3:.0f}k make/s)")
    for fen in (eng.START_FEN,
                "r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4",
                "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 b - - 0 10",
                "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -"):
        pos.set_fen(fen)
        t0 = time.perf_counter()
        m = pos.think(0.75)
        dt = time.perf_counter() - t0
        print(f"think {dt*1000:6.0f} ms  nodes {pos.nodes:>8}  ({pos.nodes/dt/1e3:.0f}k nps)  "
              f"best {eng.SQN[m & 63]}{eng.SQN[m >> 6 & 63]}  eval {pos.evaluate():>5}  {fen[:30]}")


if __name__ == "__main__":
    main()
