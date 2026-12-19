"""Dumbass engine: low ELO on purpose.

Plays random, but with a strong bias for shuffling the queen around and
almost zero interest in captures or defense. Should lose to anything that
knows what a knight is.
"""
import random

from engines.base import Engine, register


@register("dumbass_engine")
class DumbassEngine(Engine):
    def __init__(self, seed=None):
        self.rng = random.Random(seed)

    def choose(self, fen, turn, legal_moves, ply):
        queen_moves = [s for s in legal_moves if s.startswith("Q")
                       and "x" not in s]           # queen, no captures
        if queen_moves and self.rng.random() < 0.7:
            return {"san": self.rng.choice(queen_moves)}
        # otherwise: random, but ignore captures 80% of the time
        quiet = [s for s in legal_moves if "x" not in s and "=" not in s]
        if quiet and self.rng.random() < 0.8:
            return {"san": self.rng.choice(quiet)}
        return {"san": self.rng.choice(legal_moves)}
