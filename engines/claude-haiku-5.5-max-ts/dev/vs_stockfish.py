#!/usr/bin/env python3
"""Calibrates the engine against Stockfish at a fixed UCI_Elo (external reference).

Games are played with the authoritative rules (verify.py) and the engine over the
JSON-lines protocol. Stockfish runs with UCI_LimitStrength/UCI_Elo and a fixed
time per move. Games come in colour-swapped pairs from the same random opening,
so the result is not biased by one opening. Elo is estimated as the Stockfish
UCI_Elo plus 400*log10(p/(1-p)) for our score fraction p (draws count half).

Usage (from the engine directory):
  python3 dev/vs_stockfish.py --sf /tmp/sfpkg/usr/games/stockfish --elo 2400 --pairs 10 --parallel 8
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor

HERE = os.path.dirname(os.path.realpath(__file__))
ENGINE_DIR = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, ENGINE_DIR)

from verify import (START_FEN, IllegalMove, board_to_fen, legal_moves, parse_fen,  # noqa: E402
                    sq_name, status_of, to_san, verify_move)
from check_external import new_engine  # noqa: E402

MAX_PLIES = 400


class Stockfish:
    def __init__(self, path, elo, movetime_ms, hash_mb=32):
        self.movetime = movetime_ms
        self.p = subprocess.Popen([path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, bufsize=1)
        self.send("uci")
        self.wait_for("uciok")
        self.send("setoption name Threads value 1")
        self.send(f"setoption name Hash value {hash_mb}")
        self.send("setoption name UCI_LimitStrength value true")
        self.send(f"setoption name UCI_Elo value {elo}")
        self.send("isready")
        self.wait_for("readyok")

    def send(self, text):
        self.p.stdin.write(text + "\n")
        self.p.stdin.flush()

    def wait_for(self, token):
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError("stockfish exited")
            if token in line:
                return line

    def move(self, uci_moves):
        pos = "position startpos" + (" moves " + " ".join(uci_moves) if uci_moves else "")
        self.send(pos)
        self.send(f"go movetime {self.movetime}")
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError("stockfish exited")
            if line.startswith("bestmove"):
                return line.split()[1]

    def close(self):
        try:
            self.send("quit")
            self.p.wait(timeout=5)
        except Exception:  # noqa: BLE001
            self.p.kill()


def uci_of(mv):
    return sq_name(mv[0]) + sq_name(mv[1]) + (mv[2] or "")


def play(job):
    sf_path, elo, movetime, opening, seed, our_white, cmd = job
    rng = random.Random(seed)  # same seed for both colours of a pair: same opening
    board = parse_fen(START_FEN)
    turn, castling, ep, halfmove = "white", "KQkq", None, 0
    our_color = "white" if our_white else "black"
    uci_moves, ms_list = [], []
    sf = Stockfish(sf_path, elo, movetime)
    eng = new_engine(cmd)
    outcome, reason = "draw", "max_plies"
    plies = 0
    try:
        for ply in range(MAX_PLIES):
            legal = legal_moves(board, turn, castling, ep)
            if not legal:
                if status_of(board, turn, castling, ep, halfmove) == "checkmate":
                    outcome = "loss" if turn == our_color else "win"
                    reason = "checkmate"
                else:
                    reason = "stalemate"
                break
            if status_of(board, turn, castling, ep, halfmove) == "draw":
                reason = "draw rule"
                break
            if ply < opening:
                mv = rng.choice(legal)
                pick = {"from": sq_name(mv[0]), "to": sq_name(mv[1]), "promotion": mv[2]}
            elif turn == our_color:
                sans = [to_san(board, turn, m, castling, ep, legal) for m in legal]
                fen = board_to_fen(board, turn, castling, ep) + f" {halfmove} {ply // 2 + 1}"
                t0 = time.perf_counter()
                pick = eng.choose(fen, turn, sans, ply)
                ms_list.append((time.perf_counter() - t0) * 1000)
            else:
                best = sf.move(uci_moves)
                mv = next((m for m in legal if uci_of(m) == best), None)
                if mv is None:
                    outcome, reason = "win", f"stockfish illegal move {best}"
                    break
                pick = {"from": sq_name(mv[0]), "to": sq_name(mv[1]), "promotion": mv[2]}
            try:
                (board, turn, castling, ep), san = verify_move(board, turn, pick, castling, ep)
            except IllegalMove as e:
                outcome = "loss" if turn == our_color else "win"
                reason = f"illegal move by {'us' if turn == our_color else 'stockfish'}: {e}"
                break
            uci_moves.append(f"{pick['from']}{pick['to']}{pick.get('promotion') or ''}")
            pawn_or_cap = "x" in san or san[0].islower()
            halfmove = 0 if pawn_or_cap else halfmove + 1
            plies += 1
    finally:
        sf.close()
        eng.close()
    avg = sum(ms_list) / len(ms_list) if ms_list else 0.0
    return {"seed": seed, "our_color": our_color, "outcome": outcome, "reason": reason,
            "plies": plies, "avg_ms": round(avg, 1), "worst_ms": round(max(ms_list, default=0.0), 1)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sf", required=True, help="path to a Stockfish binary")
    ap.add_argument("--elo", type=int, default=2400, help="Stockfish UCI_Elo")
    ap.add_argument("--pairs", type=int, default=10, help="colour-swapped pairs (2 games each)")
    ap.add_argument("--movetime", type=int, default=500, help="Stockfish ms per move")
    ap.add_argument("--opening", type=int, default=6, help="random opening plies")
    ap.add_argument("--parallel", type=int, default=8)
    ap.add_argument("--seed", type=int, default=100)
    ap.add_argument("--cmd", default="bun engine.ts")
    ap.add_argument("--log", default=None, help="JSON lines output (default /tmp/vs_sf_<elo>.jsonl)")
    args = ap.parse_args()
    log_path = args.log or f"/tmp/vs_sf_{args.elo}.jsonl"

    jobs = []
    for i in range(args.pairs):
        seed = args.seed + i
        for our_white in (True, False):
            jobs.append((args.sf, args.elo, args.movetime, args.opening, seed, our_white, args.cmd))

    score = 0.0
    games = 0
    with open(log_path, "w") as log, ProcessPoolExecutor(max_workers=args.parallel) as pool:
        for res in pool.map(play, jobs):
            games += 1
            if res["outcome"] == "win":
                score += 1.0
            elif res["outcome"] == "draw":
                score += 0.5
            log.write(json.dumps(res) + "\n")
            log.flush()
            print(f"game {games:3d}: {res['our_color']:5s} {res['outcome']:4s} ({res['reason']}) "
                  f"{res['plies']} plies, avg {res['avg_ms']:.0f} ms", flush=True)

    p = score / games
    wins = sum(1 for r in (json.loads(x) for x in open(log_path)) if r["outcome"] == "win")
    losses = sum(1 for r in (json.loads(x) for x in open(log_path)) if r["outcome"] == "loss")
    draws = games - wins - losses
    if 0 < p < 1:
        elo_diff = 400 * math.log10(p / (1 - p))
        se = math.sqrt(p * (1 - p) / games) / (p * (1 - p)) * 400 / math.log(10)
    else:
        elo_diff, se = float("nan"), float("nan")
    print(f"\nvs Stockfish UCI_Elo {args.elo}: +{wins} ={draws} -{losses} over {games} games, "
          f"score {p * 100:.1f}%")
    print(f"estimated Elo: {args.elo + elo_diff:.0f} (+/- ~{se:.0f} at 1 sigma, before any "
          f"Stockfish calibration error)")


if __name__ == "__main__":
    main()
