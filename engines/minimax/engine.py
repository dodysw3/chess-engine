"""Minimax engine: alpha-beta search over verifier-generated moves."""
from engines.base import Engine, register
from chess.verifier import parse_fen, verify_move, legal_moves, status_of

VALUE = {"P": 100, "N": 320, "B": 330, "R": 500, "Q": 900, "K": 0}


def sq(i):
    """Board index -> algebraic square name."""
    return chr(97 + i % 8) + str(8 - i // 8)


def evaluate(board, turn):
    score = 0
    for p in board:
        if p:
            score += VALUE[p.upper()] * (1 if p.isupper() else -1)
    return score if turn == "white" else -score


def search(board, turn, cas, ep, depth, alpha, beta):
    if depth == 0:
        return evaluate(board, turn), None
    moves = legal_moves(board, turn, cas, ep)
    if not moves:
        st = status_of(board, turn, cas, ep)
        if st == "checkmate":
            return (-100000 - depth, None)
        return 0, None
    best_mv, best = None, -10**9
    for mv in moves:
        d = {"from": sq(mv[0]), "to": sq(mv[1])}
        if mv[2]:
            d["promotion"] = mv[2]
        (b2, t2, c2, e2), _ = verify_move(board, turn, d, cas, ep)
        val, _ = search(b2, t2, c2, e2, depth - 1, -beta, -alpha)
        val = -val
        if val > best:
            best, best_mv = val, mv
        alpha = max(alpha, val)
        if alpha >= beta:
            break
    return best, best_mv


@register("minimax")
class MinimaxEngine(Engine):
    def __init__(self, depth=2):
        self.depth = depth

    def choose(self, fen, turn, legal_moves, ply):
        board = parse_fen(fen)
        # recover castling/ep from fen tail
        parts = fen.split()
        cas, ep = parts[2], parts[3] if parts[3] != "-" else None
        _, mv = search(board, turn, cas, ep, self.depth, -10**9, 10**9)
        if mv is None:
            return {"san": legal_moves[0]}
        d = {"from": sq(mv[0]), "to": sq(mv[1])}
        if mv[2]:
            d["promotion"] = mv[2]
        return d
