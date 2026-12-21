"""Local match runner for this engine (offline, not FIDE-rated).

Opponents:
  --sf-elo N      Stockfish 17.1 with UCI_Elo N (N=0: full strength, no limit)
  --opp-binary P  another JSON-lines engine binary (e.g. a frozen snapshot)

Each opening (random legal plies from the start position, seeded) is played
twice with colours swapped. Every move is validated by the repo verifier
(verify.py); an illegal move is a loss for the side that made it.

usage:
  python3 tests/match.py --sf-elo 0 --pairs 20 --budget-ms 800 --sf-ms 800
  python3 tests/match.py --opp-binary /tmp/cpp_snap/engine_v1 --binary /tmp/cpp_snap/engine_v2 --pairs 40
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
ENGDIR = os.path.dirname(HERE)
sys.path.insert(0, ENGDIR)
import verify  # noqa: E402

STOCKFISH = os.environ.get("STOCKFISH", "/tmp/sfpkg/usr/games/stockfish")


class Uci:
    """One Stockfish process per game; hash and history are kept between moves."""

    def __init__(self, elo, hash_mb=32):
        self.p = subprocess.Popen([STOCKFISH], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, bufsize=1)
        self._send("uci")
        self._wait("uciok")
        self._send("setoption name Threads value 1")
        self._send(f"setoption name Hash value {hash_mb}")
        if elo:  # 0 = full strength, no UCI_LimitStrength
            self._send("setoption name UCI_LimitStrength value true")
            self._send(f"setoption name UCI_Elo value {elo}")
        self._send("ucinewgame")
        self._send("isready")
        self._wait("readyok")

    def _send(self, s):
        self.p.stdin.write(s + "\n")
        self.p.stdin.flush()

    def _wait(self, token):
        for line in self.p.stdout:
            if line.startswith(token):
                return line
        raise RuntimeError("stockfish closed")

    def bestmove(self, fen, movetime_ms):
        self._send(f"position fen {fen}")
        self._send(f"go movetime {movetime_ms}")
        for line in self.p.stdout:
            if line.startswith("bestmove"):
                return line.split()[1]
        raise RuntimeError("stockfish closed")

    def close(self):
        try:
            self._send("quit")
        except OSError:
            pass
        self.p.wait(timeout=5)


class Engine:
    """A JSON-lines engine process (one per game, like the battle runner)."""

    def __init__(self, binary, budget_ms):
        self.p = subprocess.Popen([binary, "--budget-ms", str(budget_ms)], cwd=os.path.dirname(binary),
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, text=True, bufsize=1)

    def choose(self, fen4, turn, legal_san, ply):
        msg = {"type": "choose", "fen": fen4, "turn": turn, "legal_moves": legal_san,
               "ply": ply, "error": None}
        self.p.stdin.write(json.dumps(msg) + "\n")
        self.p.stdin.flush()
        line = self.p.stdout.readline()
        if not line:
            raise RuntimeError("engine died")
        return json.loads(line)

    def close(self):
        try:
            self.p.stdin.write('{"type":"quit"}\n')
            self.p.stdin.flush()
        except OSError:
            pass
        self.p.wait(timeout=5)


def fen4(board, turn, castling, ep):
    return verify.board_to_fen(board, turn, castling, ep).rsplit(" ", 2)[0]


def to_mv(resp):
    if resp.get("type") != "move":
        return None
    if "from" in resp:
        mv = {"from": resp["from"], "to": resp["to"]}
        if resp.get("promotion"):
            mv["promotion"] = resp["promotion"]
        return mv
    return {"san": resp["san"]}


class Side:
    """Whoever plays one colour: this engine (JSON) or Stockfish or another binary."""

    def __init__(self, kind, budget_ms, sf_elo, sf_ms, binary):
        self.kind, self.sf_ms = kind, sf_ms
        self.eng = Engine(binary, budget_ms) if kind in ("engine", "binary") else None
        self.sf = Uci(sf_elo) if kind == "sf" else None

    def move(self, board, turn, castling, ep, legal, ply):
        if self.sf is not None:
            parts = fen4(board, turn, castling, ep).split(" ")
            parts[1] = "w" if turn == "white" else "b"  # Stockfish wants w/b, not the word
            uci = self.sf.bestmove(" ".join(parts) + " 0 1", self.sf_ms)
            mv = {"from": uci[:2], "to": uci[2:4]}
            if len(uci) == 5:
                mv["promotion"] = uci[4]
            return mv
        sans = [verify.to_san(board, turn, mt, castling, ep, legal) for mt in legal]
        return to_mv(self.eng.choose(fen4(board, turn, castling, ep), turn, sans, ply))

    def close(self):
        if self.eng:
            self.eng.close()
        if self.sf:
            self.sf.close()


def play_game(engine_is_white, opening_seed, opening_plies, opp_kind, sf_elo, budget_ms, sf_ms,
              binary, opp_binary, max_plies=400):
    rng = random.Random(opening_seed)
    board = verify.parse_fen(verify.START_FEN)
    turn, castling, ep = "white", "KQkq", None
    half = 0
    for _ in range(opening_plies):
        moves = verify.legal_moves(board, turn, castling, ep)
        if not moves:
            break
        frm, to, promo, _f = rng.choice(moves)
        mv = {"from": verify.sq_name(frm), "to": verify.sq_name(to)}
        if promo:
            mv["promotion"] = str(promo).lower()
        before = board
        (board, turn, castling, ep), _san = verify.verify_move(before, turn, mv, castling, ep)
        half = 0 if (before[frm] and before[frm].upper() == "P") or before[to] else half + 1

    me = Side("engine", budget_ms, sf_elo, sf_ms, binary)
    opp = Side("sf", budget_ms, sf_elo, sf_ms, binary) if opp_kind == "sf" else \
        Side("binary", budget_ms, sf_elo, sf_ms, opp_binary)
    my_side = "white" if engine_is_white else "black"
    seen = Counter()
    ply = opening_plies
    outcome = None
    try:
        while True:
            key = fen4(board, turn, castling, ep)
            seen[key] += 1
            if seen[key] >= 3:
                outcome = (0.5, "threefold")
                break
            status = verify.status_of(board, turn, castling, ep, halfmove=half)
            if status == "checkmate":
                outcome = (0.0 if turn == my_side else 1.0, "checkmate")
                break
            if status in ("stalemate", "draw"):
                outcome = (0.5, status)
                break
            if ply >= max_plies:
                outcome = (0.5, "max_ply")
                break
            legal = verify.legal_moves(board, turn, castling, ep)
            side = me if turn == my_side else opp
            mv = side.move(board, turn, castling, ep, legal, ply)
            if mv is None:
                outcome = (0.0 if turn == my_side else 1.0, "engine_error")
                break
            before = board
            try:
                (board, turn, castling, ep), _san = verify.verify_move(before, turn, mv, castling, ep)
            except verify.IllegalMove:
                outcome = (0.0 if turn == my_side else 1.0, "illegal_move")  # turn = mover
                break
            frm = verify.sq_index(mv["from"]) if "from" in mv else None
            to = verify.sq_index(mv["to"]) if "to" in mv else None
            if frm is not None and to is not None:
                half = 0 if (before[frm] and before[frm].upper() == "P") or before[to] else half + 1
            else:
                half += 1
            ply += 1
    finally:
        me.close()
        opp.close()
    return outcome


def elo_gap(score):
    score = min(max(score, 1e-6), 1 - 1e-6)
    return -400 * math.log10(1 / score - 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sf-elo", type=int, default=None, help="Stockfish UCI_Elo (0 = full strength)")
    ap.add_argument("--opp-binary", default=None, help="opponent JSON-lines engine binary")
    ap.add_argument("--pairs", type=int, default=10, help="openings; each played twice")
    ap.add_argument("--opening-plies", type=int, default=8)
    ap.add_argument("--budget-ms", type=int, default=800)
    ap.add_argument("--sf-ms", type=int, default=800)
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--binary", default=os.path.join(ENGDIR, "engine"),
                    help="engine under test (copy it first to freeze a version)")
    args = ap.parse_args()
    if (args.sf_elo is None) == (args.opp_binary is None):
        ap.error("choose exactly one of --sf-elo / --opp-binary")
    binary = os.path.abspath(args.binary)
    opp_kind = "sf" if args.sf_elo is not None else "binary"
    opp_binary = os.path.abspath(args.opp_binary) if args.opp_binary else None
    sf_elo = args.sf_elo or 0

    jobs = [(white, args.seed * 1000 + i) for i in range(args.pairs) for white in (True, False)]

    def run(job):
        white, seed = job
        return job, play_game(white, seed, args.opening_plies, opp_kind, sf_elo, args.budget_ms,
                              args.sf_ms, binary, opp_binary)

    scores, reasons = [], Counter()
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        for (white, seed), (score, reason) in ex.map(run, jobs):
            scores.append(score)
            reasons[reason] += 1
            print(f"seed {seed:5d} engine={'W' if white else 'B'} score={score:.1f} ({reason})", flush=True)

    n = len(scores)
    mean = sum(scores) / n
    var = sum((s - mean) ** 2 for s in scores) / max(1, n - 1)
    se = math.sqrt(var / n)
    gap = elo_gap(mean)
    lo, hi = elo_gap(mean - 1.96 * se), elo_gap(mean + 1.96 * se)
    wdl = (sum(s == 1 for s in scores), sum(s == 0.5 for s in scores), sum(s == 0 for s in scores))
    opp_name = f"stockfish UCI_Elo {sf_elo or 'full'}" if opp_kind == "sf" else os.path.basename(opp_binary)
    print(f"\n{os.path.basename(binary)} vs {opp_name}: games={n} score={mean*100:.1f}% "
          f"W/D/L={wdl[0]}/{wdl[1]}/{wdl[2]}")
    print(f"difference vs opponent: {gap:+.0f} Elo (95% CI {lo:+.0f}..{hi:+.0f})"
          + (f"  -> ~{(sf_elo or 0) + gap:.0f} on SF scale" if opp_kind == "sf" and sf_elo else ""))
    print("end reasons:", dict(reasons))


if __name__ == "__main__":
    main()
