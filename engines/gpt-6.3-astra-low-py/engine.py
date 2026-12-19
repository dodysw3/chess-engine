"""Astra: deterministic iterative PVS on a padded 10x12 mailbox."""
from functools import lru_cache
from time import perf_counter

from engines.base import Engine, register
from chess.verifier import parse_fen, legal_moves as legal, to_san, sq_index

P, N, B, R, Q, K = range(1, 7)
BLACK = 8
VALUE = (0, 100, 325, 338, 510, 955, 20000)
KNIGHT = (-21, -19, -12, -8, 8, 12, 19, 21)
ORTH = (-10, 10, -1, 1)
DIAG = (-11, -9, 9, 11)
KING = ORTH + DIAG
DIR = ((), (), KNIGHT, DIAG, ORTH, KING, KING)
SQ = [21 + i // 8 * 10 + i % 8 for i in range(64)]
RIGHT = {95: 3, 25: 12, 91: 2, 98: 1, 21: 8, 28: 4}
MATE = 30000

# Positional bonuses by relative rank, blended with endgame king activity.
PST = [[0] * 120 for _ in range(16)]
END = [[0] * 120 for _ in range(16)]
for side in (0, BLACK):
    for s in SQ:
        f = s % 10 - 1
        r = s // 10 - 2 if side else 9 - s // 10
        x, y = min(f, 7-f), min(r, 7-r)
        c = x + y
        mg = (0, 6*r + (20 if x == 3 and 3 <= r <= 4 else 0) - 12*(x == 3 and r == 1),
              12*c - 46 + 3*r, 6*c - 20 + 4*r, 22*(r == 6) + 3*x,
              3*c - 5*r, -13*r - 9*x + 24*(f in (1, 6) and not r))
        eg = (0, (0, 0, 6, 14, 28, 54, 100, 0)[r], 9*c-34, 5*c-12,
              4*r, 5*c, 15*c-45)
        for p in range(1, 7):
            PST[side+p][s] = VALUE[p] + mg[p]
            END[side+p][s] = VALUE[p] + eg[p]


def attacked(b, s, by):
    d = -10 if by else 10
    if b[s+d-1] == by+P or b[s+d+1] == by+P:
        return True
    for delta in KNIGHT:
        if b[s+delta] == by+N:
            return True
    for delta in KING:
        t = s + delta
        if b[t] == by+K:
            return True
        while not b[t]:
            t += delta
        if b[t] == by+Q or b[t] == by+(R if delta in ORTH else B):
            return True
    return False


def generate(b, us, rights, ep, tactical):
    them = us ^ BLACK
    step = 10 if us else -10
    for a in SQ:
        piece = b[a]
        if not us < piece <= us+K:
            continue
        p = piece - us
        if p == P:
            t = a + step
            promote = t < 30 or t > 90
            if not b[t]:
                if promote:
                    for q in (Q, N, R, B):
                        yield a, t, q
                elif not tactical:
                    yield a, t, 0
                    if a//10 == (3 if us else 8) and not b[t+step]:
                        yield a, t+step, 0
            for j in (t-1, t+1):
                if them < b[j] <= them+K or j == ep:
                    if promote:
                        for q in (Q, N, R, B):
                            yield a, j, q
                    else:
                        yield a, j, 0
            continue
        slide = B <= p <= Q
        for d in DIR[p]:
            t = a+d
            while not b[t]:
                if not tactical:
                    yield a, t, 0
                if not slide:
                    break
                t += d
            if them < b[t] <= them+K:
                yield a, t, 0
        # Castles are generated only outside check; destination checked after make.
        if p == K and rights and not tactical and a == (25 if us else 95):
            mask = 4 if us else 1
            if rights & mask and b[a+3] == us+R and not (b[a+1] or b[a+2]) and not attacked(b, a+1, them):
                yield a, a+2, 0
            if rights & (2*mask) and b[a-4] == us+R and not (b[a-1] or b[a-2] or b[a-3]) and not attacked(b, a-1, them):
                yield a, a-2, 0


def play(b, us, rights, ep, move):
    a, t, q = move
    child = bytearray(b)
    child[a] = 0
    child[t] = us+q if q else b[a]
    new_ep = 0
    if b[a] == us+P:
        if t == ep:
            child[t + (-10 if us else 10)] = 0
        elif abs(a-t) == 20:
            new_ep = (a+t)//2
    elif b[a] == us+K and abs(a-t) == 2:
        child[a+3 if t>a else a-4] = 0
        child[(a+t)//2] = us+R
    child = bytes(child)
    if attacked(child, child.index(us+K), us^BLACK):
        return None
    return child, us^BLACK, rights & ~(RIGHT.get(a, 0) | RIGHT.get(t, 0)), new_ep


@lru_cache(8192)
def pawn_score(white, black):
    score = 0
    for pawns, enemy, sign in ((white, black, 1), (black, white, -1)):
        for s in pawns:
            r = 9-s//10 if sign == 1 else s//10-2
            bonus = 0
            if not any(abs(t%10-s%10) == 1 for t in pawns):
                bonus -= 14
            if s+10*sign-1 in pawns or s+10*sign+1 in pawns:
                bonus += 10
            if any(t%10 == s%10 and (s-t)*sign > 0 for t in pawns):
                bonus -= 18
            elif not any(abs(t%10-s%10) <= 1 and (s-t)*sign > 0 for t in enemy):
                bonus += (0, 5, 10, 19, 35, 68, 120, 0)[r]
            score += bonus*sign
    return score


@lru_cache(32768)
def evaluate(b):
    mg = eg = phase = 0
    pawns = {0: [], BLACK: []}
    for s in SQ:
        piece = b[s]
        if not piece:
            continue
        us, p = piece & BLACK, piece & 7
        sign = -1 if us else 1
        mg += sign*PST[piece][s]
        eg += sign*END[piece][s]
        phase += (0, 0, 1, 1, 2, 4, 0)[p]
        if p == P:
            pawns[us].append(s)
        elif p == K:
            front = s + (10 if us else -10)
            mg += sign*15*b[front-1:front+2].count(us+P)
        elif p == R:
            file = b[s%10::10]
            if us+P not in file:
                mg += sign*(14 if (us^BLACK)+P in file else 28)
        elif p in (B, N):
            mobility = 0
            for d in DIR[p]:
                t = s+d
                while not b[t]:
                    mobility += 1
                    if p == N:
                        break
                    t += d
            mg += sign*4*(mobility-5)
    phase = min(24, phase)
    pair = 36*((b.count(B) >= 2) - (b.count(B+BLACK) >= 2))
    return (mg*phase + eg*(24-phase))//24 + pair + pawn_score(tuple(pawns[0]), tuple(pawns[BLACK]))


# Coordinate lines keyed by position, so transpositions also hit the book.
def opening_book():
    book = {}
    start = parse_fen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -')
    for line in (
        'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3',
        'e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 d2d3 f8c5 e1g1 d7d6',
        'e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 f3d4 g8f6',
        'e2e4 e7e5 b1c3 g8f6',
        'e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3',
        'e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4',
        'e2e4 e7e6 d2d4 d7d5 b1c3',
        'e2e4 c7c6 d2d4 d7d5 e4e5',
        'e2e4 d7d5 e4d5 d8d5 b1c3',
        'd2d4 g8f6 c2c4 e7e6 b1c3 f8b4',
        'd2d4 g8f6 c2c4 e7e6 g1f3 d7d5',
        'd2d4 g8f6 g1f3 d7d5 c2c4 e7e6',
        'c2c4 e7e5 b1c3 g8f6',
        'g1f3 d7d5 c2c4 e7e6',
    ):
        board = start.copy()
        for i, token in enumerate(line.split()):
            a, t = sq_index(token[:2]), sq_index(token[2:])
            book.setdefault((tuple(board), i%2), (SQ[a], SQ[t], 0))
            if board[a] == 'K' and t-a == 2:
                board[t-1], board[t+1] = 'R', None
            board[t], board[a] = board[a], None
    return book


BOOK = opening_book()


@register('gpt-6.3-astra-low-py')
class Astra(Engine):
    def __init__(self, seed=None):
        # Iterative deepening is node-limited rather than fixed-depth.
        self.depth = 32
        self.table = {}
        self.seen = set()
        self.history = {}

    def search(self, pos, depth, alpha, beta, ply, allow_null=True):
        self.nodes += 1
        if self.nodes > self.budget or (not self.nodes % 64 and perf_counter() >= self.deadline):
            raise TimeoutError
        b, us, rights, ep = pos
        if ply and (pos in self.path or pos in self.seen):
            return 0
        if not any(p in b for p in (1, 9, 4, 12, 5, 13)):
            if b.count(0) >= 61:
                return 0
            if N not in b and BLACK+N not in b:
                colors = {(s//10 + s%10) % 2 for s in SQ if b[s] in (B, BLACK+B)}
                if len(colors) == 1:
                    return 0
        check = attacked(b, b.index(us+K), us^BLACK)
        if check and depth >= 0 and ply < 14:
            depth += 1
        tactical = depth <= 0 and not check
        entry = self.table.get(pos)
        hint = None
        if entry:
            d, score, bound, hint = entry
            if ply and d >= max(depth, 0) and abs(score) < MATE-100:
                if not bound or (bound > 0 and score >= beta) or (bound < 0 and score <= alpha):
                    return score
        static = (evaluate(b) if not us else -evaluate(b)) + 12
        if ply >= 48:
            return static
        start = alpha
        best = -MATE+ply if check else 0
        if tactical:
            best = static
            if best >= beta:
                return best
            alpha = max(alpha, best)
        elif not check and beta == alpha+1 and abs(beta) < 25000:
            if depth <= 2 and static-110*depth >= beta:
                return static
            if allow_null and depth >= 3 and static >= beta and any(us+p in b for p in (N,B,R,Q)):
                null = b, us^BLACK, rights, 0
                if -self.search(null, depth-3-depth//5, -beta, 1-beta, ply+1, False) >= beta:
                    return beta

        moves = self.root if not ply else generate(b, us, 0 if check else rights, ep, tactical)
        ordered = []
        for m in moves:
            a, t, q = m
            victim = b[t] & 7 or int(t == ep and b[a] == us+P)
            gain = VALUE[victim] + VALUE[q]
            if m == hint:
                priority = 1000000
            elif gain:
                priority = 20000 + gain*10 - (b[a]&7)
            elif m == self.killer[ply]:
                priority = 15000
            else:
                priority = self.history.get(m, 0) + PST[b[a]][t] - PST[b[a]][a]
            ordered.append((priority, m, gain))
        ordered.sort(reverse=True)
        count = 0
        choice = None
        self.path.add(pos)
        for _, m, gain in ordered:
            if tactical and static+gain+175 < alpha:
                continue
            child = play(b, us, rights, ep, m)
            if child is None:
                continue
            count += 1
            if count == 1:
                score = -self.search(child, depth-1, -beta, -alpha, ply+1)
            else:
                quiet = not gain and not check and m != self.killer[ply]
                reduce = int(quiet and depth >= 3 and count >= 4)
                if reduce and count >= 10 and depth >= 5:
                    reduce += 1
                score = -self.search(child, depth-1-reduce, -alpha-1, -alpha, ply+1)
                if score > alpha and (reduce or score < beta):
                    score = -self.search(child, depth-1, -beta, -alpha, ply+1)
            if (count == 1 and not tactical) or score > best:
                best, choice = score, m
            if score > alpha:
                alpha = score
                if not ply:
                    self.current = m
                if alpha >= beta:
                    if not gain:
                        self.killer[ply] = m
                        self.history[m] = min(10000, self.history.get(m, 0)+depth*depth)
                    break
        self.path.remove(pos)
        if not tactical and (not entry or entry[0] <= depth):
            bound = 1 if best >= beta else -1 if best <= start else 0
            self.table[pos] = depth, best, bound, choice
        return best

    def choose(self, fen, turn, legal_moves, ply):
        self.deadline = perf_counter()+0.62
        for san in legal_moves:
            if san.endswith('#'):
                return {'san': san}
        board = parse_fen(fen)
        # The checker can emit an empty castling field rather than '-'.
        fields = fen.split()
        if len(fields) < 4 or fields[3].isdigit():
            fields.insert(2, '-')
        castling, target = fields[2:4]
        b = bytearray([16])*120
        for s, piece in zip(SQ, board):
            b[s] = ' PNBRQK  pnbrqk'.index(piece) if piece else 0
        rights = sum(1 << i for i, c in enumerate('KQkq') if c in castling)
        ep = SQ[sq_index(target)] if target != '-' else 0
        pos = bytes(b), BLACK if turn == 'black' else 0, rights, ep
        candidates = legal(board, turn, castling, None if target == '-' else target)
        self.root = {}
        allowed = set(legal_moves)
        for mv in candidates:
            a, t, q, flag = mv
            san = to_san(board, turn, mv, castling, None if target == '-' else target, candidates)
            if san in allowed:
                self.root[SQ[a], SQ[t], ' pnbrq'.index(q.lower()) if q else 0] = san
        if not self.root:
            return {'san': legal_moves[0]}
        self.seen.add(pos)
        book_move = BOOK.get((tuple(board), int(turn == 'black')))
        if book_move in self.root:
            return {'san': self.root[book_move]}
        if len(self.table) > 80000:
            self.table.clear()
        self.history = {m: v//2 for m, v in self.history.items() if v > 1}
        self.killer = [None]*50
        self.path = set()
        self.nodes = 0
        self.budget = 4200
        self.current = next(iter(self.root))
        try:
            for depth in range(1, self.depth+1):
                score = self.search(pos, depth, -MATE, MATE, 0)
                if score > MATE-100 or len(self.root) == 1:
                    break
        except TimeoutError:
            pass
        return {'san': self.root[self.current]}
