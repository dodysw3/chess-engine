#!/usr/bin/env python3
"""check_engine.py checks for an external (JSON-lines) engine.

check_engine.py only loads Python engine.py modules, so it cannot load this
engine. This script reuses check_engine's play_game() (every move is re-verified
by verify.py) and its determinism rule, and drives the engine over the same
JSON-lines protocol the runner uses. It also checks the illegal-move retry path
and tolerance of garbage input.

Usage (from the engine directory):
  python3 dev/check_external.py [--games 3] [--seed 42] [--cmd "bun dev/fast_engine.ts 30000"]
"""
import argparse
import json
import os
import select
import shlex
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.realpath(__file__))
ENGINE_DIR = os.path.dirname(HERE)
sys.path.insert(0, ENGINE_DIR)

import check_engine as ce  # noqa: E402  (symlink in the engine dir; imports chess.verifier)
from verify import START_FEN, legal_moves, parse_fen, to_san  # noqa: E402

REPLY_TIMEOUT_S = 3.0


class ExternalEngine:
    """Minimal runner-side client: one process, JSON lines in and out."""

    def __init__(self, cmd, cwd, log_path):
        self.log = open(log_path, "w")  # stderr goes to a file so it can never block us
        self.proc = subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=self.log, text=True, bufsize=1)

    def send(self, obj):
        self.proc.stdin.write(json.dumps(obj) + "\n")
        self.proc.stdin.flush()

    def read_reply(self):
        ready, _, _ = select.select([self.proc.stdout], [], [], REPLY_TIMEOUT_S)
        if not ready:
            raise AssertionError(f"no reply within {REPLY_TIMEOUT_S}s (engine error)")
        line = self.proc.stdout.readline()
        if not line:
            raise AssertionError("engine process exited")
        return json.loads(line)

    def choose(self, fen, turn, legal_sans, ply, error=None):
        self.send({"type": "choose", "fen": fen, "turn": turn, "legal_moves": legal_sans,
                   "ply": ply, "error": error})
        resp = self.read_reply()
        if resp.get("type") != "move":
            raise AssertionError(f"ply {ply}: unexpected reply {resp!r}")
        if "san" in resp:
            return {"san": resp["san"]}
        move = {"from": resp["from"], "to": resp["to"]}
        if "promotion" in resp:
            move["promotion"] = resp["promotion"]
        return move

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            self.proc.kill()
        self.log.close()


def new_engine(cmd):
    log = tempfile.NamedTemporaryFile(prefix="ext-engine-", suffix=".log", delete=False).name
    return ExternalEngine(shlex.split(cmd), ENGINE_DIR, log)


def start_position_sans():
    """Legal SAN list for the start position, as the runner would send it."""
    board = parse_fen(START_FEN)
    legal = legal_moves(board, "white", "KQkq", None)
    return [to_san(board, "white", mv, "KQkq", None, legal) for mv in legal]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--games", type=int, default=3)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--cmd", default="bun engine.ts")
    args = ap.parse_args()

    failures = 0
    ms_per_game = []
    for g in range(args.games):
        eng = new_engine(args.cmd)
        try:
            result, plies, ms = ce.play_game(eng, seed=args.seed + g, record=[])
            print(f"game {g}: {result} in {plies} plies, {ms:.1f} ms/move"
                  + ("  <-- over 50 ms" if ms > 50 else ""))
            ms_per_game.append(ms)
        except (ce.IllegalMove, AssertionError) as e:
            print(f"game {g}: FAIL ({e})")
            failures += 1
        finally:
            eng.close()

    # Determinism: two fresh processes playing the same game must agree move for move.
    records = []
    try:
        for _ in range(2):
            rec = []
            eng = new_engine(args.cmd)
            try:
                ce.play_game(eng, seed=999, record=rec)
            finally:
                eng.close()
            records.append(rec)
        if records[0] != records[1]:
            print("determinism: FAIL (same game diverged across fresh processes)")
            failures += 1
        else:
            print(f"determinism: OK ({len(records[0])} moves identical across two fresh processes)")
    except (ce.IllegalMove, AssertionError) as e:
        print(f"determinism: FAIL ({e})")
        failures += 1

    # Retry path, garbage input, and a fresh position over the wire.
    fields = START_FEN.split()
    fen = " ".join([fields[0], "white", fields[2], "-", "0", "1"])
    sans = start_position_sans()
    eng = new_engine(args.cmd)
    try:
        first = eng.choose(fen, "white", sans, 0)
        second = eng.choose(fen, "white", sans, 0, error="illegal_move")
        if first == second:
            print(f"retry: FAIL (same move {first} after an illegal_move error)")
            failures += 1
        else:
            print(f"retry: OK ({first} then {second})")
        eng.proc.stdin.write("not json\n")
        eng.proc.stdin.write(json.dumps({"type": "ping"}) + "\n")
        eng.proc.stdin.flush()
        third = eng.choose(fen, "white", sans, 0)
        if "from" not in third:
            print(f"garbage input: FAIL (reply {third})")
            failures += 1
        else:
            print("garbage input: OK (engine still answers)")
    except (ce.IllegalMove, AssertionError) as e:
        print(f"retry/garbage: FAIL ({e})")
        failures += 1
    finally:
        eng.close()

    if ms_per_game:
        avg = sum(ms_per_game) / len(ms_per_game)
        print(f"average ms per move over {len(ms_per_game)} game(s): {avg:.1f}")
    print("PASS" if not failures else f"FAIL ({failures} problem(s))")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
