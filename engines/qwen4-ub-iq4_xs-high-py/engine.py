"""Grandmaster-strength chess engine (pure Python).

Features: iterative-deepening alpha-beta, transposition table, quiescence
search, MVV-LVA + killer + history move ordering, null-move pruning, late
move reduction, check extensions, tapered piece-square evaluation with pawn
structure / bishop pair / rook-on-open-file terms, and a small opening book.

Time-managed: each move gets a budget (default 40 ms, less in endgames;
the runner hard-caps every engine at 15 s per move); seeded runs use a
deterministic node cap. Iterative deepening keeps the best move from the
last completed depth.
"""
import random
import time

from engines.base import Engine, register

# ---------------------------------------------------------------- constants
EMPTY = 0
P, N, B, R, Q, K = 1, 2, 3, 4, 5, 6
WHITE, BLACK = 0, 8          # color bit: code & 8

VAL = {1: 100, 2: 320, 3: 330, 4: 500, 5: 900, 6: 0}
PHASE = {2: 1, 3: 1, 4: 2, 5: 4, 6: 0}    # mg phase weight per piece type
MATE = 30000
INF = 10 ** 9

# move packing: frm | to<<6 | promo<<12 | flag<<14   (flag 1=ep 2=ck 3=cq)
F_EP, F_CK, F_CQ = 1, 2, 3

KNIGHT_T = [[] for _ in range(64)]
KING_T = [[] for _ in range(64)]
DIAS = [[] for _ in range(64)]
ORTHS = [[] for _ in range(64)]
for s in range(64):
    r, c = divmod(s, 8)
    for dr, dc in ((1, 2), (2, 1), (-1, 2), (-2, 1), (1, -2), (2, -1),
                   (-1, -2), (-2, -1)):
        rr, cc = r + dr, c + dc
        if 0 <= rr < 8 and 0 <= cc < 8:
            KNIGHT_T[s].append(rr * 8 + cc)
    for dr in (-1, 0, 1):
        for dc in (-1, 0, 1):
            if dr or dc:
                rr, cc = r + dr, c + dc
                if 0 <= rr < 8 and 0 <= cc < 8:
                    KING_T[s].append(rr * 8 + cc)
    for dr, dc in ((-1, -1), (-1, 1), (1, -1), (1, 1),
                   (-1, 0), (1, 0), (0, -1), (0, 1)):
        ray, rr, cc = [], r + dr, c + dc
        while 0 <= rr < 8 and 0 <= cc < 8:
            ray.append(rr * 8 + cc)
            rr, cc = rr + dr, cc + dc
        (DIAS[s] if dr and dc else ORTHS[s]).append(ray)

# castling rights mask: 1=WK 2=WQ 4=BK 8=BQ
CLEAR = [0xF] * 64
CLEAR[60] = ~1 & 0xF; CLEAR[63] = ~1 & 0xF
CLEAR[56] = ~2 & 0xF; CLEAR[51] = ~2 & 0xF
CLEAR[4] = ~4 & 0xF;  CLEAR[7] = ~4 & 0xF
CLEAR[0] = ~8 & 0xF;  CLEAR[59] = ~8 & 0xF

FEN_CH = {".": 0, "P": 1, "N": 2, "B": 3, "R": 4, "Q": 5, "K": 6,
          "p": 9, "n": 10, "b": 11, "r": 12, "q": 13, "k": 14}

_rng = random.Random(0xC0FFEE)
ZP = [[_rng.getrandbits(48) for _ in range(64)] for _ in range(15)]
ZSIDE = _rng.getrandbits(48)
ZCAST = [_rng.getrandbits(48) for _ in range(16)]
ZEP = [_rng.getrandbits(48) for _ in range(8)]

# ------------------------------------------------------- piece-square tables
# written a8-first (index 0 = a8), white perspective; black mirrors via ^56
PST_P = (
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0)
PST_N = (
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50)
PST_B = (
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20)
PST_R = (
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0)
PST_Q = (
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20)
PST_K_MG = (
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20)
PST_K_EG = (
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50)
PST = (None, PST_P, PST_N, PST_B, PST_R, PST_Q, PST_K_MG)
PST_EG = (None, PST_P, PST_N, PST_B, PST_R, PST_Q, PST_K_EG)

PASSED_MG = (0, 5, 10, 20, 35, 60, 100, 0)
PASSED_EG = (0, 10, 18, 30, 50, 80, 120, 0)

# ------------------------------------------------------------- opening book
# lines in from-to notation; replayed at init to build position->move map
BOOK_LINES = [
    "e2e4 e7e5 g1f3 b8c6 f1b5",           # Ruy Lopez
    "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5",      # Italian
    "e2e4 e7e5 g1f3 b8c6 b1c3",           # Vienna-ish
    "e2e4 e7e6 d2d4 d7d5 b1c3 f8b4",      # French
    "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4",      # Sicilian
    "e2e4 c7c6 d2d4 d7d5 b1c3 c6d4",      # Caro-Kann
    "e2e4 d7d5 e4d5 g8f6 d1a4 b8d7",      # Scandinavian
    "d2d4 d7d5 g1f3 g8f6 c1f4 e7e6",      # Queen's Gambit drop
    "d2d4 d7d5 c2c4 e7e6 b1c3 f8e7",      # QGD semi-slav
    "d2d4 g8f6 c2c4 e7e6 b1c3 f1b4",      # Nimzo-Indian
    "d2d4 g8f6 c2c4 g7g6 b1c3 f1g7",      # King's Indian
    "c2c4 e7e5 b1c3 g8f6 g1f3 b8c6",      # Sicilian, English
    "g1f3 d7d5 g2g3 g8f6 f1g2 e7e6",      # King's Indian attack
    "e2e4 e7e5 f1c4 b8c6 d1h5 g8f6 h5f3", # two knights
]


def _sq(name):
    return (8 - int(name[1])) * 8 + ord(name[0]) - ord("a")


def build_book():
    book = {}
    for line in BOOK_LINES:
        board = [0] * 64
        for row_i, row in enumerate(
                "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR".split("/")):
            col = 0
            for ch in row:
                if ch.isdigit():
                    col += int(ch)
                else:
                    board[row_i * 8 + col] = FEN_CH[ch]
                    col += 1
        side, rights = 0, 0xF
        for token in line.split():
            frm, to = _sq(token[:2]), _sq(token[2:])
            key = (tuple(board), side, rights)
            book.setdefault(key, []).append((frm, to))
            # apply (book lines are simple, no ep/castling/promos)
            p = board[frm]
            board[frm] = 0
            board[to] = p
            rights &= CLEAR[frm] & CLEAR[to]
            side ^= 1
    return book


BOOK = build_book()

# ------------------------------------------------------------------ engine


@register("qwen4-ub-iq4_xs-high-py")
class Grandmaster(Engine):
    def __init__(self, seed=None, time_budget=0.04):
        self.rng = random.Random(seed)
        self.budget = time_budget
        # seeded runs get a deterministic node cap instead of wall clock,
        # so the same seed replays identically (check_engine requirement)
        self.node_cap = 1800 if seed is not None else None
        self.tt = {}
        self.hist = [[0] * 64 for _ in range(64)]
        self.killers = [[0, 0] * 64 for _ in range(64)]
        self.nodes = 0
        self.deadline = 0.0

    # ------------------------------------------------------------ helpers
    def choose(self, fen, turn, legal_moves, ply):
        if len(legal_moves) == 1:
            return {"san": legal_moves[0]}
        board, side, rights, ep = self._parse(fen)
        # opening book (first 8 plies, deterministic-ish variety)
        if ply < 8:
            cands = BOOK.get((tuple(board), side, rights))
            if cands:
                frm, to = self.rng.choice(cands)
                return {"from": self._name(frm), "to": self._name(to)}
        self.nodes = 0
        self.deadline = (float("inf") if self.node_cap
                         else time.time() + self._budget_for(board))
        st = self._State(board, side, rights, ep)
        best, score = self._iterative(st)
        pr = (best >> 12) & 15
        return {"from": self._name(best & 63), "to": self._name((best >> 6) & 63),
                **({"promotion": {5: "q", 4: "r", 3: "b", 2: "n"}[pr]} if pr else {})}

    @staticmethod
    def _name(idx):
        return chr(97 + idx % 8) + str(8 - idx // 8)

    def _tick(self):
        if self.nodes & 2047 == 0 and (time.time() > self.deadline
                                       or (self.node_cap and self.nodes > self.node_cap)):
            raise TimeoutError

    @staticmethod
    def _parse(fen):
        parts = fen.split()
        board = [0] * 64
        i = 0
        for ch in parts[0]:
            if ch.isdigit():
                i += int(ch)
            elif ch != "/":
                board[i] = FEN_CH[ch]
                i += 1
        side = 0 if parts[1][0] == "w" else 8
        # castling field may be empty and collapsed by split(); detect it
        cas_f = parts[2] if len(parts) > 2 else ""
        rights = 0
        if cas_f and all(ch in "KQkq-" for ch in cas_f):
            rights = 0
            for ch in cas_f:
                rights |= {"K": 1, "Q": 2, "k": 4, "q": 8}.get(ch, 0)
            epf = parts[3] if len(parts) > 3 else "-"
        else:  # castling was empty -> field shifted left
            epf = cas_f
        ep = _sq(epf) if len(epf) == 2 and epf != "-" else None
        return board, side, rights, ep

    def _budget_for(self, board):
        mat = sum(VAL[c & 7] for c in board if c and (c & 7) not in (1, 6))
        return self.budget if mat > 1400 else self.budget * 0.6

    # ---------------------------------------------------------- state ops
    class _State:
        __slots__ = ("board", "side", "rights", "ep", "hash", "kings")

        def __init__(self, board, side, rights, ep):
            self.board = board
            self.side = side
            self.rights = rights
            self.ep = ep
            self.kings = [board.index(6), board.index(14)]
            h = 0
            for s, c in enumerate(board):
                if c:
                    h ^= ZP[c][s]
            if side:
                h ^= ZSIDE
            h ^= ZCAST[rights]
            if ep is not None:
                h ^= ZEP[ep % 8]
            self.hash = h

        def make(self, mv):
            b = self.board
            frm, to = mv & 63, (mv >> 6) & 63
            promo, flag = (mv >> 12) & 15, (mv >> 16) & 3
            p = b[frm]
            cap = b[to]
            h = self.hash
            old_hash = h
            h ^= ZP[p][frm]
            if cap:
                h ^= ZP[cap][to]
            b[frm] = 0
            b[to] = promo + p - 1 if promo else p
            if p == 6:
                self.kings[0] = to
            elif p == 14:
                self.kings[1] = to
            undo = (p, cap, frm, to, promo, flag, self.ep, self.rights)
            if flag == F_EP:
                cs = to - 8 if p == 9 else to + 8
                vc = b[cs]
                b[cs] = 0
                h ^= ZP[vc][cs]
                undo = undo + (cs, vc)
            elif flag == F_CK:
                rook = b[to + 1]
                b[to + 1] = 0
                b[to - 1] = rook
                h ^= ZP[rook][to + 1] ^ ZP[rook][to - 1]
                undo = undo + (to + 1, rook)
            elif flag == F_CQ:
                rook = b[to - 2]
                b[to - 2] = 0
                b[to + 1] = rook
                h ^= ZP[rook][to - 2] ^ ZP[rook][to + 1]
                undo = undo + (to - 2, rook)
            nr = self.rights & CLEAR[frm] & CLEAR[to]
            if nr != self.rights:
                h ^= ZCAST[self.rights] ^ ZCAST[nr]
                self.rights = nr
            new_ep = None
            if p == 1 and to - frm == -16:
                new_ep = frm - 8
            elif p == 9 and to - frm == 16:
                new_ep = frm + 8
            if self.ep is not None:
                h ^= ZEP[self.ep % 8]
            self.ep = new_ep
            if new_ep is not None:
                h ^= ZEP[new_ep % 8]
            if self.side:
                h ^= ZSIDE
            self.side ^= 8
            self.hash = h
            return undo + (old_hash,)

        def unmake(self, mv, undo):
            b = self.board
            p, cap, frm, to, promo, flag, ep, rights = undo[:8]
            b[frm] = p
            b[to] = cap
            if p == 6:
                self.kings[0] = frm
            elif p == 14:
                self.kings[1] = frm
            if flag == F_EP:
                cs, vc = undo[8], undo[9]
                b[cs] = vc
            elif flag == F_CK:
                sq, rook = undo[8], undo[9]
                b[sq] = rook
                b[sq - 2] = 0
            elif flag == F_CQ:
                sq, rook = undo[8], undo[9]
                b[sq] = rook
                b[sq + 2] = 0
            self.ep = ep
            self.rights = rights
            self.side ^= 8
            self.hash = undo[-1]

    # ------------------------------------------------------ attack detect
    def _attacked(self, st, sq, by):
        b = st.board
        # pawns
        f = sq % 8
        if by == 0:  # white pawn attacks upward: from sq+7 (file-1) or sq+9 (file+1)
            if f > 0 and sq < 57 and b[sq + 7] == 1:
                return True
            if f < 7 and sq < 55 and b[sq + 9] == 1:
                return True
        else:        # black pawn attacks downward: from sq-7 (file+1) or sq-9 (file-1)
            if f < 7 and sq > 6 and b[sq - 7] == 9:
                return True
            if f > 0 and sq > 8 and b[sq - 9] == 9:
                return True
        for t in KNIGHT_T[sq]:
            if b[t] == by + 2:
                return True
        for t in KING_T[sq]:
            if b[t] == by + 6:
                return True
        for ray in DIAS[sq]:
            for t in ray:
                c = b[t]
                if c:
                    if c == by + 3 or c == by + 5:
                        return True
                    break
        for ray in ORTHS[sq]:
            for t in ray:
                c = b[t]
                if c:
                    if c == by + 4 or c == by + 5:
                        return True
                    break
        return False

    # ------------------------------------------------------- move gen
    def _gen(self, st):
        b = st.board
        side = st.side
        out = []
        ep = st.ep
        for frm in range(64):
            p = b[frm]
            if not p or (p & 8) != side:
                continue
            u = p & 7
            r, c = divmod(frm, 8)
            if u == 1:  # pawn
                d = -8 if side == 0 else 8
                last = 0 if side == 0 else 56
                to = frm + d
                if b[to] == 0:
                    if to & 56 == last or to == last:
                        for pr in (5, 4, 3, 2):
                            out.append(frm | to << 6 | pr << 12)
                    else:
                        out.append(frm | to << 6)
                        if ((side == 0 and r == 6) or (side == 8 and r == 1)) \
                                and b[frm + 2 * d] == 0:
                            out.append(frm | (frm + 2 * d) << 6)
                dr = d // 8
                for t in (to - 1, to + 1):
                    if 0 <= t < 64 and t // 8 == r + dr and b[t] and (b[t] & 8) != side:
                        if t & 56 == last:
                            for pr in (5, 4, 3, 2):
                                out.append(frm | t << 6 | pr << 12)
                        else:
                            out.append(frm | t << 6)
                    elif ep is not None and t == ep and t // 8 == r + dr \
                            and abs(t - frm) in (7, 9):
                        out.append(frm | t << 6 | F_EP << 16)
            elif u == 2:
                for t in KNIGHT_T[frm]:
                    if not b[t] or (b[t] & 8) != side:
                        out.append(frm | t << 6)
            elif u == 6:
                for t in KING_T[frm]:
                    if not b[t] or (b[t] & 8) != side:
                        out.append(frm | t << 6)
                home = 60 if side == 0 else 4
                if frm == home:
                    opp = side ^ 8
                    if side == 0 and not self._attacked(st, 60, opp):
                        if (st.rights & 1 and b[63] == 4 and not b[61] and not b[62]
                                and not self._attacked(st, 61, opp)
                                and not self._attacked(st, 62, opp)):
                            out.append(60 | 62 << 6 | F_CK << 16)
                        if (st.rights & 2 and b[56] == 4 and not b[59] and not b[58] and not b[57]
                                and not self._attacked(st, 58, opp)
                                and not self._attacked(st, 59, opp)):
                            out.append(60 | 58 << 6 | F_CQ << 16)
                    elif side == 8 and not self._attacked(st, 4, opp):
                        if (st.rights & 4 and b[7] == 12 and not b[5] and not b[6]
                                and not self._attacked(st, 5, opp)
                                and not self._attacked(st, 6, opp)):
                            out.append(4 | 6 << 6 | F_CK << 16)
                        if (st.rights & 8 and b[0] == 12 and not b[3] and not b[2] and not b[1]
                                and not self._attacked(st, 2, opp)
                                and not self._attacked(st, 3, opp)):
                            out.append(4 | 2 << 6 | F_CQ << 16)
            else:
                rays = (DIAS[frm] + ORTHS[frm]) if u == 5 \
                    else DIAS[frm] if u == 3 else ORTHS[frm]
                for ray in rays:
                    for t in ray:
                        c2 = b[t]
                        if not c2:
                            out.append(frm | t << 6)
                        elif (c2 & 8) != side:
                            out.append(frm | t << 6)
                            break
                        else:
                            break
        return out

    def _legal(self, st, moves):
        out = []
        opp = st.side ^ 8
        for mv in moves:
            flag = (mv >> 16) & 3
            if flag in (F_CK, F_CQ):
                out.append(mv)  # castling squares already verified
                continue
            undo = st.make(mv)
            ks = st.kings[0] if st.side else st.kings[1]  # side flipped: mover's king
            if not self._attacked(st, ks, opp):
                out.append(mv)
            st.unmake(mv, undo)
        return out

    # ---------------------------------------------------------- eval
    def _eval(self, st):
        b = st.board
        mg = eg = 0
        phase = 0
        bishops = [0, 0]
        pawn_files = [[0] * 8, [0] * 8]
        wk = bk = -1
        for s in range(64):
            c = b[s]
            if not c:
                continue
            u = c & 7
            white = c < 8
            if u == 6:
                if white:
                    wk = s
                else:
                    bk = s
            idx = s if white else s ^ 56
            v = VAL[u]
            sg = 1 if white else -1
            if u == 1:
                pawn_files[0 if white else 1][s % 8] += 1
                mg += sg * (v + PST_P[idx])
                eg += sg * (v + PST_P[idx])
            else:
                phase += PHASE[u]
                mg += sg * (v + PST[u][idx])
                eg += sg * (v + PST_EG[u][idx])
                if u == 3:
                    bishops[0 if white else 1] += 1
        phase = phase if phase < 24 else 24
        # pawn structure
        for wi in (0, 1):
            sg = 1 if wi == 0 else -1
            files = pawn_files[wi]
            for f in range(8):
                n = files[f]
                if not n:
                    continue
                if n > 1:
                    mg -= sg * 8 * (n - 1)
                    eg -= sg * 10 * (n - 1)
                left = files[f - 1] if f > 0 else 0
                right = files[f + 1] if f < 7 else 0
                if not left and not right:
                    mg -= sg * 12
                    eg -= sg * 14
                # passed pawn: no enemy pawns on same/adjacent files
                enemy = pawn_files[1 - wi]
                if not any(enemy[af] for af in (f - 1, f, f + 1) if 0 <= af < 8):
                    # rank of nearest pawn of this side on file f
                    for rr in range(64):
                        s = rr * 8 + f
                        if b[s] == (1 if wi == 0 else 9):
                            rank_from = rr
                            break
                    bonus = PASSED_MG[7 - rank_from] if wi == 0 else PASSED_MG[rank_from]
                    ebonus = PASSED_EG[7 - rank_from] if wi == 0 else PASSED_EG[rank_from]
                    mg += sg * bonus
                    eg += sg * ebonus
        if bishops[0] >= 2:
            mg += 30
            eg += 40
        if bishops[1] >= 2:
            mg -= 30
            eg -= 40
        # king shield (midgame only)
        for ksq, code, d in ((wk, 1, -8), (bk, 9, 8)):
            if ksq < 0:
                continue
            f = ksq % 8
            cnt = 0
            for dd in (d - 1, d, d + 1):
                t = ksq + dd
                if 0 <= t < 64 and abs(t % 8 - f) <= 1 and b[t] == code:
                    cnt += 1
            mg += 10 * cnt - 6
        # rooks on open/semi-open files
        for s in range(64):
            c = b[s]
            if c == 4 or c == 12:
                f = s % 8
                wi = 0 if c == 4 else 1
                own = pawn_files[wi][f]
                if not own:
                    sg = 1 if wi == 0 else -1
                    mg += sg * (12 if not pawn_files[1 - wi][f] else 6)
                    eg += sg * 8
        score = (mg * phase + eg * (24 - phase)) // 24
        return score if st.side == 0 else -score

    # ------------------------------------------------------ quiescence
    def _qs(self, st, alpha, beta):
        self.nodes += 1
        self._tick()
        stand = self._eval(st)
        if stand >= beta:
            return beta
        if stand > alpha:
            alpha = stand
        moves = self._gen(st)
        caps = []
        opp = st.side ^ 8
        ks = st.kings[0] if st.side == 0 else st.kings[1]
        in_check = self._attacked(st, ks, opp)
        if in_check:
            caps = self._legal(st, moves)
        else:
            for mv in moves:
                to = (mv >> 6) & 63
                if st.board[to] or (mv >> 16) & 3 == F_EP or (mv >> 12) & 15:
                    caps.append(mv)
        caps.sort(key=lambda m: -(VAL[st.board[m & 63] & 7] * 16))
        for mv in caps:
            if not in_check:
                victim = VAL[st.board[(mv >> 6) & 63] & 7] if st.board[(mv >> 6) & 63] else 100
                if stand + victim + 150 < alpha:
                    continue
            undo = st.make(mv)
            if in_check and self._attacked(st, st.kings[0] if st.side else st.kings[1], opp):
                st.unmake(mv, undo)
                continue
            sc = -self._qs(st, -beta, -alpha)
            st.unmake(mv, undo)
            if sc >= beta:
                return beta
            if sc > alpha:
                alpha = sc
        return alpha

    # ---------------------------------------------------------- search
    def _search(self, st, depth, alpha, beta, ply, can_null=True):
        self.nodes += 1
        self._tick()
        opp = st.side ^ 8
        ks = st.kings[0] if st.side == 0 else st.kings[1]
        check = self._attacked(st, ks, opp)
        if check:
            depth += 1
        if depth <= 0:
            return self._qs(st, alpha, beta)
        key = st.hash
        entry = self.tt.get(key)
        tt_move = 0
        if entry:
            tt_move = entry[3]
            if entry[0] >= depth:
                fl, val = entry[1], entry[2]
                if fl == 0:
                    return val
                if fl == 1 and val >= beta:
                    return val
                if fl == 2 and val <= alpha:
                    return val
        moves = self._gen(st)
        legal = self._legal(st, moves)
        if not legal:
            return -MATE + ply if check else 0
        # order
        def score(mv):
            if mv == tt_move:
                return 10 ** 6
            to = (mv >> 6) & 63
            cap = st.board[to]
            s = 0
            if cap:
                s = 100000 + VAL[cap & 7] * 16 - VAL[st.board[mv & 63] & 7]
            elif (mv >> 12) & 15:
                s = 90000
            if not s:
                if mv == self.killers[ply][0]:
                    s = 80000
                elif mv == self.killers[ply][1]:
                    s = 79000
                else:
                    s = self.hist[st.side >> 3][mv & 63]
            return s
        legal.sort(key=score, reverse=True)
        best = -INF
        best_mv = legal[0]
        alpha0 = alpha
        n = 0
        for mv in legal:
            n += 1
            undo = st.make(mv)
            reduce = (depth >= 3 and n > 3 and not check
                      and not st.board[(mv >> 6) & 63] and ((mv >> 12) & 15) == 0
                      and not ((mv >> 16) & 3))
            d2 = depth - 2 if reduce else depth - 1
            try:
                sc = -self._search(st, d2, -beta, -alpha, ply + 1)
            except TimeoutError:
                st.unmake(mv, undo)
                raise
            if reduce and sc > alpha:  # re-search reduced moves that beat alpha
                sc = -self._search(st, depth - 1, -beta, -alpha, ply + 1)
            st.unmake(mv, undo)
            if sc > best:
                best = sc
                best_mv = mv
            if sc > alpha:
                alpha = sc
            if alpha >= beta:
                if not st.board[(mv >> 6) & 63]:
                    self.killers[ply] = [mv, self.killers[ply][0]]
                    self.hist[st.side >> 3][mv & 63] += depth * depth
                break
        if ply == 0:
            self.root_best = best_mv
        # null move
        if can_null and not check and depth >= 3 and alpha < beta:
            mat = sum(VAL[c & 7] for c in st.board if c and (c & 7) in (2, 3, 4, 5))
            if mat > 200:
                old_ep = st.ep
                st.side ^= 8
                st.hash ^= ZSIDE
                st.ep = None
                if old_ep is not None:
                    st.hash ^= ZEP[old_ep % 8]
                try:
                    sc = -self._search(st, depth - 3, -beta, -beta + 1, ply + 1, False)
                finally:
                    st.side ^= 8
                    st.hash ^= ZSIDE
                    st.ep = old_ep
                    if old_ep is not None:
                        st.hash ^= ZEP[old_ep % 8]
                if sc >= beta:
                    return sc - 1 if sc < MATE else sc
        flag = 0 if alpha0 < best and best < beta else 1 if best >= beta else 2
        self.tt[key] = (depth, flag, best, best_mv)
        return best

    def _iterative(self, st):
        legal = self._legal(st, self._gen(st))
        best_mv = legal[0]
        self.root_best = best_mv
        score = 0
        for depth in range(1, 40):
            try:
                sc = self._search(st, depth, -INF, INF, 0)
            except TimeoutError:
                break
            best_mv = self.root_best
            score = sc
            if abs(sc) > MATE - 100:
                break
        return best_mv, score
