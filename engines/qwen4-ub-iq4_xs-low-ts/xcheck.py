import json, random, subprocess, sys
sys.path.insert(0, "../..")
from chess.verifier import START_FEN, parse_fen, legal_moves

random.seed(7)

def rand_fen():
    rows = []
    for r in range(8):
        s = ""; run = 0
        for f in range(8):
            if random.random() < 0.45:
                run += 1
            else:
                if run: s += str(run); run = 0
                s += random.choice("pnbrqkPNBRQK")
        if run: s += str(run)
        rows.append(s)
    fen = "/".join(rows)
    turn = random.choice("wb")
    cast = "".join(random.sample("KQkq", random.randint(0, 4))) or "-"
    ep = random.choice(["-", "e3", "e6", "a3", "h6"])
    return f"{fen} {turn} {cast} {ep} 0 1"

fens = [START_FEN,
        "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
        "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
        "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
        "8/8/8/8/8/k7/8/7K w - - 0 1",
        "rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 2"]
fens += [f for f in (rand_fen() for _ in range(400))
         if f.split()[0].count("K") == 1 and f.split()[0].count("k") == 1]

inp = "\n".join(fens) + "\n"
out = subprocess.run(["bun", "engine.ts", "--dump"], input=inp, capture_output=True, text=True, timeout=120)
lines = out.stdout.strip().split("\n")
assert len(lines) == len(fens), (len(lines), len(fens))
bad = 0
for fen, line in zip(fens, lines):
    mine = sorted(json.loads(line))
    turn = "white" if fen.split()[1] == "w" else "black"
    nm = lambda s: chr(97 + s % 8) + str(8 - s // 8)
    try:
        ref = sorted(nm(f) + nm(t) + (p or "") for f, t, p, fl in legal_moves(parse_fen(fen), turn))
    except IndexError:
        continue
    if mine != ref:
        bad += 1
        if bad <= 3:
            print("MISMATCH", fen)
            print(" mine:", sorted(set(mine)))
            print(" ref :", sorted(set(ref)))
print("checked", len(fens), "mismatches", bad)
sys.exit(1 if bad else 0)