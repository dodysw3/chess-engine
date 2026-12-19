"""Random engine: picks any legal move. Baseline for battles."""
import random

from engines.base import Engine, register


@register("random")
class RandomEngine(Engine):
    def __init__(self, seed=None):
        self.rng = random.Random(seed)

    def choose(self, fen, turn, legal_moves, ply):
        return {"san": self.rng.choice(legal_moves)}
