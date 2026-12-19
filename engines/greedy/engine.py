"""Greedy engine: captures the most valuable piece, else random."""
import random

from engines.base import Engine, register
from chess.verifier import SAN_RE, parse_fen, sq_index

VALUE = {"P": 1, "N": 3, "B": 3, "R": 5, "Q": 9, "K": 0}


@register("greedy")
class GreedyEngine(Engine):
    def __init__(self, seed=None):
        self.rng = random.Random(seed)

    def choose(self, fen, turn, legal_moves, ply):
        board = parse_fen(fen)
        best, best_gain = None, 0
        for san in legal_moves:
            m = SAN_RE.match(san.rstrip("+#"))
            if not m:
                continue
            to = sq_index(m.group("to"))
            victim = board[to]
            gain = VALUE[victim.upper()] if victim else 0
            if gain > best_gain:
                best, best_gain = san, gain
        return {"san": best} if best else {"san": self.rng.choice(legal_moves)}
