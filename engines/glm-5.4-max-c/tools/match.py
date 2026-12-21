#!/usr/bin/env python3
"""Head-to-head match between two JSON-lines engine binaries (development tool).

  python3 tools/match.py ./out/engine_new ./engine --games 200 --ms 120 --workers 10

Each game drives the two engines exactly the way the server does (4-field FEN
with white/black, legal SAN list, ply) and adjudicates with chess/verifier.py.
Openings are built in and every opening is played with both colour orders.

Options:
  --ms N        per-move budget passed to both engines as "--ms N"
  --workers N   games played in parallel
  --arg-a / --arg-b  extra argv appended to engine A / B (after --ms)
  --openings F  file with one FEN per line (white to move) instead of the built-ins
"""
import argparse
import json
import math
import multiprocessing as mp
import os
import random
import select
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
sys.path.insert(0, ROOT)

from chess.verifier import IllegalMove, board_to_fen, legal_moves, parse_fen, status_of, to_san, verify_move  # noqa: E402

OPENINGS = [
    "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkbnr/pppp1ppp/4p3/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkb1r/pppppppp/5n2/8/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkbnr/pppp1ppp/8/4p3/2P5/8/PP1PPPPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkbnr/ppp1pppp/8/3p4/8/5N2/PPPPPPPP/RNBQKB1R w KQkq - 0 2",
    "rnbqkbnr/pp1ppppp/2p5/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkbnr/ppp1pppp/8/8/3P4/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1",
    "rnbqkb1r/pppp1ppp/4pn2/8/2PP4/8/PP2PPPP/RNBQKBNR w KQkq - 0 4",
    "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
    "rnbqkbnr/pp2pppp/3p4/8/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3",
    "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 3 3",
    "rnbqkbnr/ppp2ppp/4p3/3p4/2PP4/8/PP2PPPP/RNBQKBNR w KQkq - 0 4",
    "rnbqkbnr/pp2pppp/2p5/3p4/2PP4/8/PP2PPPP/RNBQKBNR w KQkq - 0 4",
    "rnbqkbnr/ppp2ppp/4p3/3p4/3PP3/8/PPP2PPP/RNBQKBNR w KQkq - 0 4",
    "rnbqkb1r/pppp1ppp/5n2/4p3/2P5/2N5/PP1PPPPP/R1BQKBNR w KQkq - 2 3",
    "rnbqkb1r/ppp1pppp/5n2/3p4/3P4/5N2/PPP1PPPP/RNBQKB1R w KQkq - 2 3",
    "rnbqkbnr/ppp1pppp/3p4/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
    "rnbqkb1r/pppp1ppp/2n5/8/2PP4/8/PP2PPPP/RNBQKBNR w KQkq - 2 3",
    "rnbqkbnr/ppp1pppp/8/3p4/8/2N5/PPPPPPPP/R1BQKBNR w KQkq - 0 2",
    "rnbqkbnr/pppp1ppp/8/8/1P6/8/P1PPPPPP/RNBQKBNR b KQkq - 0 1",
    "rnbqkbnr/pppp1ppp/8/8/8/P7/1PPPPPPP/RNBQKBNR b KQkq - 0 1",
    "rnbqkbnr/pppp1ppp/8/8/2P5/8/PP1PPPPP/RNBQKBNR b KQkq - 0 1",
]


def play_game(job):
    a_path, a_args, b_path, b_args, opening, a_white, ms, timeout_s, seed = job
    parts = opening.split()
    board = parse_fen(opening)
    turn = "white" if parts[1] in ("w", "white") else "black"
    cas = "" if parts[2] == "-" else parts[2]
    ep = None if len(parts) < 4 or parts[3] == "-" else parts[3]
    start_ply = int(parts[5]) * 2 - (2 if turn == "white" else 1) if len(parts) > 5 else 0
    hm = int(parts[4]) if len(parts) > 4 else 0

    procs = {}
    for color, path, extra in (("white" if a_white else "black", a_path, a_args),
                               ("black" if a_white else "white", b_path, b_args)):
        exe = os.path.abspath(path)
        procs[color] = subprocess.Popen([exe, "--ms", str(ms)] + extra, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                                        bufsize=1, cwd=os.path.dirname(exe))
    try:
        fen = board_to_fen(board, turn, cas, ep)
        reps = {fen: 1}
        ply = start_ply
        winner, reason, max_t = None, None, {p: 0.0 for p in procs}
        while True:
            st = status_of(board, turn, cas, ep, hm)
            if st == "checkmate":
                winner, reason = ("black" if turn == "white" else "white"), "checkmate"
                break
            if st in ("stalemate", "draw"):
                winner, reason = None, st
                break
            if ply >= 400:
                winner, reason = None, "move cap"
                break
            legal = legal_moves(board, turn, cas, ep)
            sans = [to_san(board, turn, m, cas, ep, legal) for m in legal]
            fen = board_to_fen(board, turn, cas, ep)
            proc = procs[turn]
            err = None
            res = None
            for _attempt in range(3):
                proc.stdin.write(json.dumps({"type": "choose", "fen": fen, "turn": turn, "legal_moves": sans,
                                             "ply": ply, "error": err}) + "\n")
                proc.stdin.flush()
                t0 = time.time()
                line = None
                rl, _, _ = select.select([proc.stdout], [], [], timeout_s)
                if rl:
                    line = proc.stdout.readline()
                dt = time.time() - t0
                max_t[turn] = max(max_t[turn], dt)
                if not line:
                    res = ("timeout", None)
                    break
                try:
                    msg = json.loads(line)
                except ValueError:
                    res = ("bad json", None)
                    break
                try:
                    (state, turn2, cas2, ep2), san = verify_move(board, turn, msg, cas, ep)
                    res = ("ok", ((state, turn2, cas2, ep2), san))
                    break
                except IllegalMove as e:
                    err = f"illegal move: {e}"
            if res[0] != "ok":
                winner = "black" if turn == "white" else "white"
                reason = f"engine error ({res[0]})"
                break
            (board, turn2, cas2, ep2), san = res[1]
            turn, cas, ep = turn2, cas2, ep2
            ply += 1
            hm = 0 if (san[0].islower() or "x" in san or "=" in san) else hm + 1
            fen = board_to_fen(board, turn, cas, ep)
            reps[fen] = reps.get(fen, 0) + 1
            if reps[fen] >= 3:
                winner, reason = None, "threefold repetition"
                break
    finally:
        for p in procs.values():
            try:
                p.kill()
            except OSError:
                pass
    a_color = "white" if a_white else "black"
    score = 0.5 if winner is None else (1.0 if winner == a_color else 0.0)
    return {"score": score, "reason": reason, "plies": ply, "a_white": a_white,
            "max_t_a": max_t[a_color], "max_t_b": max_t["black" if a_white else "white"]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("engine_a")
    ap.add_argument("engine_b")
    ap.add_argument("--games", type=int, default=100)
    ap.add_argument("--ms", type=int, default=120)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--arg-a", default="")
    ap.add_argument("--arg-b", default="")
    ap.add_argument("--openings", default="")
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args()
    openings = OPENINGS
    if a.openings:
        openings = [l.strip() for l in open(a.openings) if l.strip() and not l.startswith("#")]
    rng = random.Random(a.seed)
    jobs = []
    for g in range(a.games):
        op = openings[(g // 2) % len(openings)]
        a_white = (g % 2 == 0)
        jobs.append((a.engine_a, a.arg_a.split(), a.engine_b, a.arg_b.split(), op, a_white, a.ms, a.ms / 1000 + 2.0,
                     a.seed))
    rng.shuffle(jobs)
    t0 = time.time()
    w = d = l = 0
    reasons = {}
    late = 0.0
    done = 0
    with mp.Pool(a.workers) as pool:
        for r in pool.imap_unordered(play_game, jobs):
            done += 1
            w += r["score"] == 1.0
            d += r["score"] == 0.5
            l += r["score"] == 0.0
            reasons[r["reason"]] = reasons.get(r["reason"], 0) + 1
            late = max(late, r["max_t_a"] - a.ms / 1000, r["max_t_b"] - a.ms / 1000)
            if done % 20 == 0 or done == a.games:
                s = (w + d / 2) / done
                elo = 400 * math.log10(s / (1 - s)) if 0 < s < 1 else float("inf") * (1 if s >= 1 else -1)
                print(f"{done}/{a.games}  A: +{w} ={d} -{l}  score {100*s:5.1f}%  elo {elo:+6.0f}  "
                      f"({time.time()-t0:.0f}s)", flush=True)
    n = max(1, w + d + l)
    s = (w + d / 2) / n
    if 0 < s < 1:
        var = (w * (1 - s) ** 2 + d * (0.5 - s) ** 2 + l * s ** 2) / (n * (n - 1)) if n > 1 else 0
        sd = math.sqrt(var)
        elo = 400 * math.log10(s / (1 - s))
        sd_elo = 400 * sd / (math.log(10) * s * (1 - s))
        print(f"RESULT A vs B: +{w} ={d} -{l}  ({100*s:.1f}%)  elo {elo:+.0f} +- {2*sd_elo:.0f} (95%)")
    else:
        print(f"RESULT A vs B: +{w} ={d} -{l}")
    print("reasons:", dict(sorted(reasons.items(), key=lambda kv: -kv[1])))
    print(f"slowest reply beyond budget: {late*1000:.0f} ms")


if __name__ == "__main__":
    main()
