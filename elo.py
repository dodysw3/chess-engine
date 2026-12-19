#!/usr/bin/env python3
"""Compute ELO ratings for engines from records/games.json.

Standard ELO: K-factor updates, draw = 0.5. All engines start at BASE (1500).
Games are processed in creation order. Games that ended due to an engine
error (end_reason == "engine error") are not valid results and are skipped;
unfinished games are skipped too.

Importable: compute_elo(games_dict) -> list of rating rows, sorted by rating.
CLI: python3 elo.py [games.json path]
"""
import json
import sys
from collections import defaultdict

from game_store import STATE_FILE

BASE = 1500.0
K = 32.0
GAMES_FILE = str(STATE_FILE)
INVALID_END_REASONS = {"engine error"}  # not a real result — skip


def expected(ra, rb):
    return 1.0 / (1.0 + 10 ** ((rb - ra) / 400.0))


def compute_elo(games):
    """games: dict gid -> game state. Returns (rows, skipped) where rows are
    dicts sorted by rating desc."""
    ratings = defaultdict(lambda: BASE)
    games_count = defaultdict(int)
    wins = defaultdict(int)
    draws = defaultdict(int)
    losses = defaultdict(int)
    skipped = 0

    for gid, g in sorted(games.items(), key=lambda kv: kv[1].get("created", 0)):
        players = g.get("players") or {}
        white, black = players.get("white"), players.get("black")
        if not white or not black:
            skipped += 1
            continue
        if g.get("end_reason") in INVALID_END_REASONS:
            skipped += 1
            continue
        status = g.get("status")
        if status not in ("checkmate", "resigned", "draw", "stalemate"):
            skipped += 1
            continue
        winner = g.get("winner")
        if status in ("draw", "stalemate"):
            score = {"white": 0.5, "black": 0.5}
        elif winner == "white":
            score = {"white": 1.0, "black": 0.0}
        elif winner == "black":
            score = {"white": 0.0, "black": 1.0}
        else:
            skipped += 1
            continue

        rw, rb = ratings[white], ratings[black]
        ew, eb = expected(rw, rb), expected(rb, rw)
        sw, sb = score["white"], score["black"]
        ratings[white] = rw + K * (sw - ew)
        ratings[black] = rb + K * (sb - eb)
        for p, s in ((white, sw), (black, sb)):
            games_count[p] += 1
            if s == 1.0:
                wins[p] += 1
            elif s == 0.5:
                draws[p] += 1
            else:
                losses[p] += 1

    rows = []
    for p, r in ratings.items():
        n = games_count[p]
        rows.append({
            "engine": p, "rating": round(r), "games": n,
            "wins": wins[p], "draws": draws[p], "losses": losses[p],
            "score_pct": round(100 * (wins[p] + 0.5 * draws[p]) / n, 1) if n else None,
        })
    rows.sort(key=lambda x: -x["rating"])
    return rows, skipped


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else GAMES_FILE
    games = json.load(open(path))["games"]
    rows, skipped = compute_elo(games)
    print(f"{'Engine':<16}{'Rating':>8}{'Games':>7}{'W':>5}{'D':>5}{'L':>5}{'Score%':>8}")
    print("-" * 56)
    for r in rows:
        sp = f"{r['score_pct']:.1f}%" if r["score_pct"] is not None else "-"
        print(f"{r['engine']:<16}{r['rating']:>8}{r['games']:>7}"
              f"{r['wins']:>5}{r['draws']:>5}{r['losses']:>5}{sp:>8}")
    if skipped:
        print(f"\n(skipped {skipped} unfinished/invalid games)")


if __name__ == "__main__":
    main()
