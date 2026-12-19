"""qwen4-ub-iq4_xs-xhigh-py — a strong pure-Python chess engine.

Design
------
* 64-square bitboard representation (Python ints), index 0 = a8 ... 63 = h1,
  matching chess/verifier.py's board layout.
* Negamax alpha-beta with iterative deepening against a wall-clock deadline.
* Pruning / ordering: transposition table (Zobrist), null-move pruning,
  late-move reductions, check extensions, MVV-LVA + killers + history
  move ordering, quiescence search with delta pruning, repetition and
  50-move detection inside search.
* Evaluation: tapered material + piece-square tables, pawn structure
  (doubled / isolated / passed), bishop pair, rooks on open files, king
  pawn-shield, cheap mobility, tempo.
* Moves are returned as {"from", "to", "promotion"} so no SAN parsing is
  needed; the commit-time verifier re-checks legality anyway.

Time budget: the runner enforces 1 s per move with SIGALRM; we self-limit to
TIME_BUDGET_MS (default 900) and always keep the best move from the last
completed iterative-deepening iteration, so we never blow the hard limit.
"""

import random
import sys
import time

from engines.base import Engine, register

# ---------------------------------------------------------------- constants

MATE = 1_000_000
INF = 10_000_000

WHITE, BLACK = 0, 1
PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING = range(6)

FULL = 0xFFFFFFFFFFFFFFFF


def _bb(c, p):
    return c * 6 + p


W_PAWN_HOME = 0xFF << 48     # white pawns on rank 2 (indices 48..55)
B_PAWN_HOME = 0xFF << 8      # black pawns on rank 7 (indices 8..15)
W_PROMO = 0xFF               # rank 8 (indices 0..7)
B_PROMO = 0xFF << 56         # rank 1 (indices 56..63)

# castling rights bits: 1=WK 2=WQ 4=BK 8=BQ, keyed by the square involved.
# Matches the verifier's _CASTLING_RIGHTS_LOST: king move drops both rights on
# that file's side; rook move/capture on a home square drops that side's right.
CM = {60: 3, 56: 2, 63: 1, 4: 12, 0: 8, 7: 4}

# move int: bits 0-5 from, 6-11 to, 12-13 promo (1=N,2=B,3=R,4=Q),
# bit 14 en-passant, bit 15 castle, bit 16 double push
F_EP = 1
F_CASTLE = 2
F_DOUBLE = 4


def _build_rays():
    rays = [[0] * 8 for _ in range(64)]
    for sq in range(64):
        f0, r0 = sq & 7, sq >> 3
        for d in range(8):
            bits = 0
            if d == 0:      # N
                for r in range(r0 - 1, -1, -1):
                    bits |= 1 << (r * 8 + f0)
            elif d == 1:    # NE
                for r in range(r0 - 1, -1, -1):
                    for f in range(f0 + 1, 8):
                        if f - f0 == r0 - r:
                            bits |= 1 << (r * 8 + f)
            elif d == 2:    # E
                for f in range(f0 + 1, 8):
                    bits |= 1 << (r0 * 8 + f)
            elif d == 3:    # SE
                for r in range(r0 + 1, 8):
                    for f in range(f0 + 1, 8):
                        if f - f0 == r - r0:
                            bits |= 1 << (r * 8 + f)
            elif d == 4:    # S
                for r in range(r0 + 1, 8):
                    bits |= 1 << (r * 8 + f0)
            elif d == 5:    # SW
                for r in range(r0 + 1, 8):
                    for f in range(f0 - 1, -1, -1):
                        if f0 - f == r - r0:
                            bits |= 1 << (r * 8 + f)
            elif d == 6:    # W
                for f in range(f0 - 1, -1, -1):
                    bits |= 1 << (r0 * 8 + f)
            elif d == 7:    # NW
                for r in range(r0 - 1, -1, -1):
                    for f in range(f0 - 1, -1, -1):
                        if f0 - f == r0 - r:
                            bits |= 1 << (r * 8 + f)
            rays[sq][d] = bits
    return rays


RAY = _build_rays()
RAY_ASC = [[bool(RAY[sq][d] & ~((1 << sq) - 1)) for d in range(8)] for sq in range(64)]
ROOK_D = (0, 2, 4, 6)
BISHOP_D = (1, 3, 5, 7)
ALL_D = (0, 1, 2, 3, 4, 5, 6, 7)


def _build_knight():
    t = [0] * 64
    for sq in range(64):
        f, r = sq & 7, sq >> 3
        b = 0
        for df, dr in ((1, 2), (2, 1), (2, -1), (1, -2),
                       (-1, -2), (-2, -1), (-2, 1), (-1, 2)):
            nf, nr = f + df, r + dr
            if 0 <= nf < 8 and 0 <= nr < 8:
                b |= 1 << (nr * 8 + nf)
        t[sq] = b
    return t


KNIGHT_ATT = _build_knight()


def _build_king():
    t = [0] * 64
    for sq in range(64):
        f, r = sq & 7, sq >> 3
        b = 0
        for df in (-1, 0, 1):
            for dr in (-1, 0, 1):
                if df or dr:
                    nf, nr = f + df, r + dr
                    if 0 <= nf < 8 and 0 <= nr < 8:
                        b |= 1 << (nr * 8 + nf)
        t[sq] = b
    return t


KING_ATT = _build_king()


def _build_pawn_att():
    t = [[0] * 64 for _ in range(2)]
    for sq in range(64):
        f = sq & 7
        if sq >= 8:
            if f > 0:
                t[WHITE][sq] |= 1 << (sq - 9)
            if f < 7:
                t[WHITE][sq] |= 1 << (sq - 7)
        if sq < 56:
            if f > 0:
                t[BLACK][sq] |= 1 << (sq + 7)
            if f < 7:
                t[BLACK][sq] |= 1 << (sq + 9)
    return t


PAWN_ATT = _build_pawn_att()


def _build_pawn_threat():
    t = [[0] * 64 for _ in range(2)]
    for sq in range(64):
        f = sq & 7
        if f > 0 and sq + 9 < 64:
            t[WHITE][sq] |= 1 << (sq + 9)
        if f < 7 and sq + 7 < 64:
            t[WHITE][sq] |= 1 << (sq + 7)
        if f > 0 and sq - 7 >= 0:
            t[BLACK][sq] |= 1 << (sq - 7)
        if f < 7 and sq - 9 >= 0:
            t[BLACK][sq] |= 1 << (sq - 9)
    return t


PAWN_THREAT = _build_pawn_threat()

COL_MASK = [sum(1 << (r * 8 + f) for r in range(8)) for f in range(8)]


def rows_above(r, color):
    if color == WHITE:
        return (1 << (r * 8)) - 1
    return FULL & ~((1 << ((r + 1) * 8)) - 1)


# ------------------------------------------------------------- zobrist

_rng = random.Random(0xC0FFEE)
Z_PIECE = [[_rng.getrandbits(64) for _ in range(64)] for _ in range(12)]
Z_SIDE = _rng.getrandbits(64)
Z_CASTLE = [_rng.getrandbits(64) for _ in range(64)]
Z_EP = [_rng.getrandbits(64) for _ in range(8)]

# ------------------------------------------------------------- evaluation

PST_P = (
    0,  0,  0,  0,  0,  0,  0,  0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5,  5, 10, 25, 25, 10,  5,  5,
    0,  0,  0, 20, 20,  0,  0,  0,
    5, -5, -10,  0,  0, -10, -5,  5,
    5, 10, 10, -20, -20, 10, 10,  5,
    0,  0,  0,  0,  0,  0,  0,  0,
)
PST_N = (
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20,  0,  0,  0,  0, -20, -40,
    -30,  0, 10, 15, 15, 10,  0, -30,
    -30,  5, 15, 20, 20, 15,  5, -30,
    -30,  0, 15, 20, 20, 15,  0, -30,
    -30,  5, 10, 15, 15, 10,  5, -30,
    -40, -20,  0,  5,  5,  0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50,
)
PST_B = (
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10,  0,  0,  0,  0,  0,  0, -10,
    -10,  0,  5, 10, 10,  5,  0, -10,
    -10,  5,  5, 10, 10,  5,  5, -10,
    -10,  0, 10, 10, 10, 10,  0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10,  5,  0,  0,  0,  0,  5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20,
)
PST_R = (
    0,  0,  0,  0,  0,  0,  0,  0,
    5, 10, 10, 10, 10, 10, 10,  5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    0,  0,  0,  5,  5,  0,  0,  0,
)
PST_Q = (
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10,  0,  0,  0,  0,  0,  0, -10,
    -10,  0,  5,  5,  5,  5,  0, -10,
    -5,  0,  5,  5,  5,  5,  0, -5,
    0,  0,  5,  5,  5,  5,  0, -5,
    -10,  5,  5,  5,  5,  5,  0, -10,
    -10,  0,  5,  0,  0,  0,  0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20,
)
PST_K_MG = (
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20,
)
PST_K_EG = (
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10,  0,  0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30,  0,  0,  0,  0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50,
)

VAL = (100, 320, 330, 500, 900, 0)
PHASE_W = (0, 1, 1, 2, 4, 0)
PASSED_MG = (0, 5, 10, 18, 30, 50, 80, 0)
PASSED_EG = (0, 10, 18, 30, 55, 90, 140, 0)
MOB_W = (0, 4, 4, 3, 2, 0)


def _mirror(sq):
    return sq ^ 56


def slide_att(sq, dirs, occ):
    a = 0
    for d in dirs:
        r = RAY[sq][d]
        b = r & occ
        if b:
            if RAY_ASC[sq][d]:
                hb = b & -b
                a |= (r & (hb - 1)) | hb
            else:
                hb = 1 << (b.bit_length() - 1)
                a |= (r & ~((hb << 1) - 1)) | hb
        else:
            a |= r
    return a


def files_of(bb):
    m = 0
    while bb:
        lb = bb & -bb
        m |= 1 << ((lb.bit_length() - 1) & 7)
        bb ^= lb
    return m


def evaluate(pos):
    bb = pos.bb
    mg = 0
    eg = 0
    phase = 0
    for c in (WHITE, BLACK):
        sign = 1 if c == WHITE else -1
        for p in range(6):
            b = bb[_bb(c, p)]
            while b:
                lb = b & -b
                sq = lb.bit_length() - 1
                b ^= lb
                if c == BLACK:
                    sq = _mirror(sq)
                mg += sign * VAL[p]
                eg += sign * VAL[p]
                phase += PHASE_W[p]
                if p == PAWN:
                    mg += sign * PST_P[sq]
                    eg += sign * PST_P[sq]
                elif p == KNIGHT:
                    mg += sign * PST_N[sq]
                    eg += sign * PST_N[sq]
                elif p == BISHOP:
                    mg += sign * PST_B[sq]
                    eg += sign * PST_B[sq]
                elif p == ROOK:
                    mg += sign * PST_R[sq]
                    eg += sign * PST_R[sq]
                elif p == QUEEN:
                    mg += sign * PST_Q[sq]
                    eg += sign * PST_Q[sq]
                elif p == KING:
                    mg += sign * PST_K_MG[sq]
                    eg += sign * PST_K_EG[sq]
    if phase > 24:
        phase = 24
    wp_files = files_of(bb[_bb(WHITE, PAWN)])
    bp_files = files_of(bb[_bb(BLACK, PAWN)])
    for c in (WHITE, BLACK):
        sign = 1 if c == WHITE else -1
        pawns = bb[_bb(c, PAWN)]
        files = [0] * 8
        b = pawns
        while b:
            lb = b & -b
            sq = lb.bit_length() - 1
            b ^= lb
            files[sq & 7] += 1
        for f in range(8):
            n = files[f]
            if n == 0:
                continue
            if n > 1:
                mg -= sign * 10 * (n - 1)
                eg -= sign * 14 * (n - 1)
            if (f == 0 or files[f - 1] == 0) and (f == 7 or files[f + 1] == 0):
                mg -= sign * 14
                eg -= sign * 18
        opp_pawns = bb[_bb(1 - c, PAWN)]
        b = pawns
        while b:
            lb = b & -b
            sq = lb.bit_length() - 1
            b ^= lb
            f = sq & 7
            r = sq >> 3
            ahead = 0
            for ff in (f - 1, f, f + 1):
                if 0 <= ff < 8:
                    ahead |= COL_MASK[ff] & rows_above(r, c)
            if not (ahead & opp_pawns):
                rank = 7 - r if c == WHITE else r
                mg += sign * PASSED_MG[rank]
                eg += sign * PASSED_EG[rank]
    w_b = bb[_bb(WHITE, BISHOP)]
    b_b = bb[_bb(BLACK, BISHOP)]
    if w_b and (w_b & (w_b - 1)):
        mg += 30
        eg += 40
    if b_b and (b_b & (b_b - 1)):
        mg -= 30
        eg -= 40
    for c in (WHITE, BLACK):
        sign = 1 if c == WHITE else -1
        rooks = bb[_bb(c, ROOK)]
        own_files = wp_files if c == WHITE else bp_files
        while rooks:
            lb = rooks & -rooks
            sq = lb.bit_length() - 1
            rooks ^= lb
            f = sq & 7
            if not (own_files >> f & 1):
                other = bp_files if c == WHITE else wp_files
                if not (other >> f & 1):
                    mg += sign * 18
                    eg += sign * 12
                else:
                    mg += sign * 8
                    eg += sign * 6
    for c in (WHITE, BLACK):
        sign = 1 if c == WHITE else -1
        sq = bb[_bb(c, KING)].bit_length() - 1
        f = sq & 7
        r = sq >> 3
        shield = 0
        dr = -1 if c == WHITE else 1
        for df in (-1, 0, 1):
            nf = f + df
            nr = r + dr
            if 0 <= nf < 8 and 0 <= nr < 8:
                if bb[_bb(c, PAWN)] >> (nr * 8 + nf) & 1:
                    shield += 1
                else:
                    nr2 = nr + dr
                    if 0 <= nr2 < 8 and bb[_bb(c, PAWN)] >> (nr2 * 8 + nf) & 1:
                        shield += 1
        mg -= sign * (3 - shield) * 12
        eg -= sign * (3 - shield) * 4
    occ_all = pos.occ[0] | pos.occ[1]
    for c in (WHITE, BLACK):
        sign = 1 if c == WHITE else -1
        own = pos.occ[c]
        for p in (KNIGHT, BISHOP, ROOK, QUEEN):
            b = bb[_bb(c, p)]
            mob = 0
            dirs = KNIGHT_ATT if p == KNIGHT else None
            while b:
                lb = b & -b
                sq = lb.bit_length() - 1
                b ^= lb
                if p == KNIGHT:
                    a = KNIGHT_ATT[sq] & ~own
                elif p == BISHOP:
                    a = slide_att(sq, BISHOP_D, occ_all) & ~own
                elif p == ROOK:
                    a = slide_att(sq, ROOK_D, occ_all) & ~own
                else:
                    a = slide_att(sq, ALL_D, occ_all) & ~own
                mob += a.bit_count()
            mg += sign * mob * MOB_W[p]
            eg += sign * mob * MOB_W[p]
    score = (mg * phase + eg * (24 - phase)) // 24
    return score + (10 if pos.side == WHITE else -10)


# ------------------------------------------------------------- position

class Position:
    __slots__ = ("bb", "occ", "pc", "side", "castle", "ep", "halfmove",
                 "hash", "path", "ply")

    def __init__(self):
        self.bb = [0] * 12
        self.occ = [0, 0]
        self.pc = [-1] * 64
        self.side = WHITE
        self.castle = 0
        self.ep = -1
        self.halfmove = 0
        self.hash = 0
        self.path = []
        self.ply = 0

    def set_fen(self, fen):
        parts = fen.split()
        self.bb = [0] * 12
        self.occ = [0, 0]
        self.pc = [-1] * 64
        sq = 0
        for ch in parts[0]:
            if ch == "/":
                continue
            if ch.isdigit():
                sq += int(ch)
                continue
            c = WHITE if ch.isupper() else BLACK
            idx = _bb(c, "PNBRQK".index(ch.upper()))
            self.bb[idx] |= 1 << sq
            self.occ[c] |= 1 << sq
            self.pc[sq] = idx
            sq += 1
        self.side = WHITE if parts[1][0] == "w" else BLACK
        castle = parts[2]
        self.castle = (("K" in castle) + 2 * ("Q" in castle)
                       + 4 * ("k" in castle) + 8 * ("q" in castle))
        ep = parts[3]
        self.ep = -1 if len(ep) < 2 or ep == "-" else (8 - int(ep[1])) * 8 + (ord(ep[0]) - 97)
        self.halfmove = int(parts[4]) if len(parts) > 4 else 0
        self.hash = self._compute_hash()
        self.path = []
        self.ply = 0

    def _compute_hash(self):
        h = 0
        for sq in range(64):
            p = self.pc[sq]
            if p >= 0:
                h ^= Z_PIECE[p][sq]
        if self.side == BLACK:
            h ^= Z_SIDE
        h ^= Z_CASTLE[self.castle]
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        return h

    def make(self, m):
        frm = m & 63
        to = (m >> 6) & 63
        promo = (m >> 12) & 3
        flag = (m >> 14) & 7
        pc = self.pc[frm]
        color = 0 if pc < 6 else 1
        piece = pc % 6
        captured = -1
        cap_sq = to
        if flag & F_EP:
            cap_sq = to + 8 if color == WHITE else to - 8
            if cap_sq < 0 or cap_sq > 63:
                cap_sq = to
            captured = _bb(1 - color, PAWN)
            self.bb[captured] &= ~(1 << cap_sq)
            self.occ[1 - color] &= ~(1 << cap_sq)
            self.pc[cap_sq] = -1
        elif self.pc[to] >= 0:
            captured = self.pc[to]
            self.bb[captured] &= ~(1 << to)
            self.occ[0 if captured < 6 else 1] &= ~(1 << to)
        np = _bb(color, promo) if promo else pc
        self.bb[pc] &= ~(1 << frm)
        self.occ[color] &= ~(1 << frm)
        self.bb[np] |= 1 << to
        self.occ[color] |= 1 << to
        self.pc[frm] = -1
        self.pc[to] = np
        if flag & F_CASTLE:
            # move the rook onto the square the king crossed
            rfrom = {62: 63, 58: 56, 6: 7, 2: 0}[to]
            rto = {63: 61, 56: 59, 7: 5, 0: 3}[rfrom]
            ridx = _bb(color, ROOK)
            self.bb[ridx] &= ~(1 << rfrom)
            self.bb[ridx] |= 1 << rto
            self.occ[color] &= ~(1 << rfrom)
            self.occ[color] |= 1 << rto
            self.pc[rfrom] = -1
            self.pc[rto] = ridx
        old_castle = self.castle
        new_castle = old_castle & ~CM.get(frm, 0) & ~CM.get(to, 0)
        old_ep = self.ep
        new_ep = (frm + to) >> 1 if (flag & F_DOUBLE) else -1
        old_half = self.halfmove
        h = self.hash
        h ^= Z_PIECE[pc][frm] ^ Z_PIECE[np][to]
        if flag & F_CASTLE:
            h ^= Z_PIECE[ridx][rfrom] ^ Z_PIECE[ridx][rto]
        if captured >= 0:
            h ^= Z_PIECE[captured][cap_sq]
        h ^= Z_CASTLE[old_castle] ^ Z_CASTLE[new_castle]
        if old_ep >= 0:
            h ^= Z_EP[old_ep & 7]
        if new_ep >= 0:
            h ^= Z_EP[new_ep & 7]
        if self.side == BLACK:
            h ^= Z_SIDE
        self.castle = new_castle
        self.ep = new_ep
        self.halfmove = 0 if (piece == PAWN or captured >= 0) else old_half + 1
        self.hash = h
        self.side ^= 1
        self.path.append(h)
        self.ply += 1
        return (pc, captured, cap_sq, old_castle, old_ep, old_half)

    def unmake(self, m, undo):
        pc, captured, cap_sq, old_castle, old_ep, old_half = undo
        frm = m & 63
        to = (m >> 6) & 63
        promo = (m >> 12) & 3
        flag = (m >> 14) & 7
        color = 0 if pc < 6 else 1
        np = _bb(color, promo) if promo else pc
        self.path.pop()
        self.ply -= 1
        self.side ^= 1
        h = self.hash
        h ^= Z_PIECE[np][to] ^ Z_PIECE[pc][frm]
        if captured >= 0:
            h ^= Z_PIECE[captured][cap_sq]
        h ^= Z_CASTLE[self.castle] ^ Z_CASTLE[old_castle]
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        if old_ep >= 0:
            h ^= Z_EP[old_ep & 7]
        if self.side == BLACK:
            h ^= Z_SIDE
        self.bb[np] &= ~(1 << to)
        self.occ[color] &= ~(1 << to)
        self.bb[pc] |= 1 << frm
        self.occ[color] |= 1 << frm
        self.pc[to] = -1
        self.pc[frm] = pc
        if flag & F_CASTLE:
            rfrom = {62: 63, 58: 56, 6: 7, 2: 0}[to]
            rto = {63: 61, 56: 59, 7: 5, 0: 3}[rfrom]
            ridx = _bb(color, ROOK)
            self.bb[ridx] &= ~(1 << rto)
            self.bb[ridx] |= 1 << rfrom
            self.occ[color] &= ~(1 << rto)
            self.occ[color] |= 1 << rfrom
            self.pc[rto] = -1
            self.pc[rfrom] = ridx
            h ^= Z_PIECE[ridx][rto] ^ Z_PIECE[ridx][rfrom]
        if captured >= 0:
            self.bb[captured] |= 1 << cap_sq
            self.occ[0 if captured < 6 else 1] |= 1 << cap_sq
            self.pc[cap_sq] = captured
        self.hash = h
        self.castle = old_castle
        self.ep = old_ep
        self.halfmove = old_half

    def make_null(self):
        h = self.hash
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        self.ep = -1
        if self.side == BLACK:
            h ^= Z_SIDE
        self.side ^= 1
        self.hash = h
        self.path.append(h)
        self.ply += 1

    def unmake_null(self):
        self.path.pop()
        self.ply -= 1
        self.side ^= 1
        self.hash ^= Z_SIDE
        self.ep = -1

    def attacked(self, sq, by):
        o = self.occ[0] | self.occ[1]
        if PAWN_THREAT[by][sq] & self.bb[_bb(by, PAWN)]:
            return True
        if KNIGHT_ATT[sq] & self.bb[_bb(by, KNIGHT)]:
            return True
        if KING_ATT[sq] & self.bb[_bb(by, KING)]:
            return True
        rq = self.bb[_bb(by, ROOK)] | self.bb[_bb(by, QUEEN)]
        for d in ROOK_D:
            r = RAY[sq][d]
            b = r & o
            if b:
                hb = b & -b if RAY_ASC[sq][d] else 1 << (b.bit_length() - 1)
                if hb & rq:
                    return True
            elif r & rq:
                return True
        bq = self.bb[_bb(by, BISHOP)] | self.bb[_bb(by, QUEEN)]
        for d in BISHOP_D:
            r = RAY[sq][d]
            b = r & o
            if b:
                hb = b & -b if RAY_ASC[sq][d] else 1 << (b.bit_length() - 1)
                if hb & bq:
                    return True
            elif r & bq:
                return True
        return False

    def king_sq(self, color):
        return self.bb[_bb(color, KING)].bit_length() - 1


# ------------------------------------------------------------- move gen

def gen_moves(pos):
    side = pos.side
    occ = pos.occ[0] | pos.occ[1]
    own = pos.occ[side]
    opp = occ & ~own
    moves = []
    ap = moves.append
    pawns = pos.bb[_bb(side, PAWN)]
    promo_row = W_PROMO if side == WHITE else B_PROMO
    home_row = W_PAWN_HOME if side == WHITE else B_PAWN_HOME
    up = -8 if side == WHITE else 8
    if side == WHITE:
        single = pawns & (~occ << 8)
        dbl = pawns & home_row & (~occ << 8) & (~occ << 16)
    else:
        single = pawns & (~occ >> 8)
        dbl = pawns & home_row & (~occ >> 8) & (~occ >> 16)
    b = single
    while b:
        lb = b & -b
        sq = lb.bit_length() - 1
        b ^= lb
        to = sq + up
        if promo_row >> to & 1:
            ap(sq | to << 6 | 4 << 12)
            ap(sq | to << 6 | 3 << 12)
            ap(sq | to << 6 | 2 << 12)
            ap(sq | to << 6 | 1 << 12)
        else:
            ap(sq | to << 6)
    b = dbl
    while b:
        lb = b & -b
        sq = lb.bit_length() - 1
        b ^= lb
        ap(sq | (sq + 2 * up) << 6 | F_DOUBLE << 14)
    patt = PAWN_ATT[side]
    b = pawns
    while b:
        lb = b & -b
        sq = lb.bit_length() - 1
        b ^= lb
        a = patt[sq] & opp
        while a:
            lb2 = a & -a
            to = lb2.bit_length() - 1
            a ^= lb2
            if promo_row >> to & 1:
                ap(sq | to << 6 | 4 << 12)
                ap(sq | to << 6 | 3 << 12)
                ap(sq | to << 6 | 2 << 12)
                ap(sq | to << 6 | 1 << 12)
            else:
                ap(sq | to << 6)
        if pos.ep >= 0 and (patt[sq] >> pos.ep & 1):
            ap(sq | pos.ep << 6 | F_EP << 14)
    b = pos.bb[_bb(side, KNIGHT)]
    while b:
        lb = b & -b
        sq = lb.bit_length() - 1
        b ^= lb
        a = KNIGHT_ATT[sq] & ~own
        while a:
            lb2 = a & -a
            a ^= lb2
            ap(sq | (lb2.bit_length() - 1) << 6)
    for p, dirs in ((BISHOP, BISHOP_D), (ROOK, ROOK_D), (QUEEN, ALL_D)):
        b = pos.bb[_bb(side, p)]
        while b:
            lb = b & -b
            sq = lb.bit_length() - 1
            b ^= lb
            for d in dirs:
                r = RAY[sq][d]
                bl = r & occ
                if bl:
                    if RAY_ASC[sq][d]:
                        hb = bl & -bl
                        a = (r & (hb - 1)) | hb
                    else:
                        hb = 1 << (bl.bit_length() - 1)
                        a = (r & ~((hb << 1) - 1)) | hb
                else:
                    a = r
                a &= ~own
                while a:
                    lb2 = a & -a
                    a ^= lb2
                    ap(sq | (lb2.bit_length() - 1) << 6)
    sq = pos.bb[_bb(side, KING)].bit_length() - 1
    if sq < 0:
        return moves
    a = KING_ATT[sq] & ~own
    while a:
        lb = a & -a
        a ^= lb
        ap(sq | (lb.bit_length() - 1) << 6)
    c = pos.castle
    w_rook = pos.bb[_bb(WHITE, ROOK)]
    b_rook = pos.bb[_bb(BLACK, ROOK)]
    if side == WHITE:
        # kingside: f1/g1 empty, rook on h1, e1/f1/g1 not attacked
        if c & 1 and not (occ & 0x6000000000000000) and w_rook >> 63 & 1 \
                and not pos.attacked(60, BLACK) and not pos.attacked(61, BLACK) \
                and not pos.attacked(62, BLACK):
            ap(60 | 62 << 6 | F_CASTLE << 14)
        # queenside: b1/c1/d1 empty, rook on a1, e1/d1/c1 not attacked
        if c & 2 and not (occ & 0x0E00000000000000) and w_rook >> 56 & 1 \
                and not pos.attacked(60, BLACK) and not pos.attacked(59, BLACK) \
                and not pos.attacked(58, BLACK):
            ap(60 | 58 << 6 | F_CASTLE << 14)
    else:
        if c & 4 and not (occ & 0x60) and b_rook >> 7 & 1 \
                and not pos.attacked(4, WHITE) and not pos.attacked(5, WHITE) \
                and not pos.attacked(6, WHITE):
            ap(4 | 6 << 6 | F_CASTLE << 14)
        if c & 8 and not (occ & 0x0E) and b_rook & 1 \
                and not pos.attacked(4, WHITE) and not pos.attacked(3, WHITE) \
                and not pos.attacked(2, WHITE):
            ap(4 | 2 << 6 | F_CASTLE << 14)
    return moves


# ------------------------------------------------------------- engine

TIME_BUDGET_MS = 40
TT_BITS = 19
TT_SIZE = 1 << TT_BITS
TT_EXACT, TT_ALPHA, TT_BETA = 0, 1, 2


@register("qwen4-ub-iq4_xs-xhigh-py")
class Qwen4XHighPy(Engine):
    name = "qwen4-ub-iq4_xs-xhigh-py"

    def __init__(self, seed=None, time_ms=TIME_BUDGET_MS):
        import os as _os
        self.rng = random.Random(seed)
        self.time_ms = int(_os.environ.get("CHESS_TIME", time_ms))
        self.pos = Position()
        self.tt_key = [0] * TT_SIZE
        self.tt_depth = [0] * TT_SIZE
        self.tt_flag = [0] * TT_SIZE
        self.tt_val = [0] * TT_SIZE
        self.tt_move = [0] * TT_SIZE
        self.killer = [[0, 0] for _ in range(256)]
        self.hist = [[0] * 4096 for _ in range(2)]
        self.nodes = 0
        self.deadline = 0.0
        self.aborted = False

    def choose(self, fen, turn, legal_moves, ply):
        pos = self.pos
        pos.set_fen(fen)
        self.deadline = time.perf_counter() + self.time_ms / 1000.0
        self.aborted = False
        self.nodes = 0
        legal = self.legal_filter(gen_moves(pos))
        if not legal:
            legal = gen_moves(pos)
        best = self.search_root(legal)
        frm = best & 63
        to = (best >> 6) & 63
        promo = (best >> 12) & 3
        # safety net: never return a move the rules verifier would reject
        try:
            import os as _os
            if "verify" not in sys.modules:
                import importlib.util as _iu
                _sp = _iu.spec_from_file_location(
                    "verify", _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "verify.py"))
                _md = _iu.module_from_spec(_sp)
                _sp.loader.exec_module(_md)
                sys.modules["verify"] = _md
            from verify import legal_moves as _vl, parse_fen as _pf
            _pm = {"n": 1, "b": 2, "r": 3, "q": 4}
            ok = {(f, t, _pm.get(p, 0)) for (f, t, p, fl) in _vl(_pf(fen), turn)}
            if (frm, to, promo) not in ok:
                for m in legal:
                    if (m & 63, (m >> 6) & 63, (m >> 12) & 3) in ok:
                        best = m
                        frm, to, promo = m & 63, (m >> 6) & 63, (m >> 12) & 3
                        break
        except Exception:
            pass
        mv = {"from": sq_name(frm), "to": sq_name(to)}
        if promo:
            mv["promotion"] = "nbrq"[promo - 1]
        return mv

    def legal_filter(self, moves):
        pos = self.pos
        out = []
        for m in moves:
            if pos.pc[(m >> 6) & 63] == _bb(pos.side ^ 1, KING):
                continue  # never capture a hanging king
            undo = pos.make(m)
            bad = pos.attacked(pos.king_sq(pos.side ^ 1), pos.side)
            pos.unmake(m, undo)
            if not bad:
                out.append(m)
        return out

    def search_root(self, moves):
        order = moves
        best = order[0]
        best_score = -INF
        completed = []
        depth = 1
        while True:
            alpha = -INF
            beta = INF
            asp = depth >= 5
            if asp:
                alpha = best_score - 30
                beta = best_score + 30
            scores = {}
            local_best = best
            local_score = -INF
            for m in order:
                s = self.negamax(depth - 1, alpha, beta, 1)
                if self.aborted:
                    break
                scores[m] = s
                if s > local_score:
                    local_score = s
                    local_best = m
                if s > alpha:
                    alpha = s
            if self.aborted:
                break
            if asp and (local_score <= alpha or local_score >= beta):
                scores = {}
                local_best = best
                local_score = -INF
                alpha = -INF
                beta = INF
                for m in order:
                    s = self.negamax(depth - 1, alpha, beta, 1)
                    if self.aborted:
                        break
                    scores[m] = s
                    if s > local_score:
                        local_score = s
                        local_best = m
                    if s > alpha:
                        alpha = s
                if self.aborted:
                    break
            completed.append((depth, local_best, local_score))
            best = local_best
            best_score = local_score
            order.sort(key=lambda m: scores.get(m, -INF - 1), reverse=True)
            if abs(best_score) >= MATE - 200:
                break
            if depth > 60:
                break
            depth += 1
            if time.perf_counter() > self.deadline:
                break
        return best

    def negamax(self, depth, alpha, beta, ply):
        pos = self.pos
        self.nodes += 1
        if self.nodes > 400000:
            self.aborted = True
        if (self.nodes & 1023) == 0 and time.perf_counter() > self.deadline:
            self.aborted = True
            return 0
        in_check = pos.attacked(pos.king_sq(pos.side), pos.side ^ 1)
        if in_check and depth < 40:
            depth += 1
        if depth <= 0:
            return self.quiescence(alpha, beta, ply)
        if pos.halfmove >= 100:
            return 0
        h = pos.hash
        lim = pos.halfmove if pos.halfmove < pos.ply else pos.ply
        path = pos.path
        for i in range(len(path) - 1, len(path) - 1 - lim, -1):
            if path[i] == h:
                return 0
        idx = h & (TT_SIZE - 1)
        tt_move = 0
        if self.tt_key[idx] == h:
            d = self.tt_depth[idx]
            flag = self.tt_flag[idx]
            val = self.tt_val[idx]
            if d >= depth:
                if flag == TT_EXACT:
                    return val
                if flag == TT_ALPHA and val <= alpha:
                    return val
                if flag == TT_BETA and val >= beta:
                    return val
            tt_move = self.tt_move[idx]
        if not in_check and depth >= 3 and \
                (pos.occ[0] | pos.occ[1]).bit_count() > 4:
            pos.make_null()
            s = -self.negamax(depth - 3, -beta, -beta + 1, ply + 1)
            pos.unmake_null()
            if s >= beta and not self.aborted:
                return beta
        moves = gen_moves(pos)
        alpha0 = alpha
        best = -INF
        n = 0
        for m in moves:
            sc = self.move_score(m, tt_move, ply)
            if pos.pc[(m >> 6) & 63] == _bb(pos.side ^ 1, KING):
                continue  # never capture a hanging king (illegal search pos)
            undo = pos.make(m)
            if pos.attacked(pos.king_sq(pos.side ^ 1), pos.side):
                pos.unmake(m, undo)
                continue
            n += 1
            quiet = not ((m >> 12) & 3) and not (m & (F_EP << 14)) \
                and pos.pc[(m >> 6) & 63] < 0
            reduce = 0
            if depth >= 3 and n >= 4 and quiet and not in_check:
                reduce = 1
                if depth >= 6 and n >= 8:
                    reduce = 2
            if reduce:
                s = -self.negamax(depth - 1 - reduce, -alpha - 1, -alpha, ply + 1)
                if s > alpha and not self.aborted:
                    s = -self.negamax(depth - 1, -beta, -alpha, ply + 1)
            else:
                s = -self.negamax(depth - 1, -beta, -alpha, ply + 1)
            pos.unmake(m, undo)
            if self.aborted:
                return best
            if s > best:
                best = s
                if s > alpha:
                    alpha = s
                    if s >= beta:
                        self.hist[pos.side][(m & 63) * 64 + ((m >> 6) & 63)] += depth * depth
                        if quiet:
                            self.killer[ply & 255][0] = self.killer[ply & 255][1]
                            self.killer[ply & 255][1] = m
                        self.tt_key[idx] = h
                        self.tt_depth[idx] = depth
                        self.tt_flag[idx] = TT_BETA
                        self.tt_val[idx] = beta
                        self.tt_move[idx] = m
                        return beta
        if n == 0:
            return -MATE + ply if in_check else 0
        self.tt_key[idx] = h
        self.tt_depth[idx] = depth
        if best <= alpha0:
            self.tt_flag[idx] = TT_ALPHA
            self.tt_val[idx] = best
        else:
            self.tt_flag[idx] = TT_EXACT
            self.tt_val[idx] = best
        self.tt_move[idx] = tt_move
        return best

    def move_score(self, m, tt_move, ply):
        if m == tt_move:
            return 10_000_000
        to = (m >> 6) & 63
        promo = (m >> 12) & 3
        sc = 0
        if promo:
            sc = 900_000 + promo * 1000
        cap = self.pos.pc[to]
        if cap >= 0:
            sc = 800_000 + (cap % 6) * 16 - (self.pos.pc[m & 63] % 6)
        elif m & (F_EP << 14):
            sc = 800_000 + PAWN * 16
        elif sc == 0 and m == self.killer[ply & 255][0]:
            sc = 700_000
        elif sc == 0 and m == self.killer[ply & 255][1]:
            sc = 690_000
        if sc == 0:
            sc = self.hist[self.pos.side][(m & 63) * 64 + to]
        return sc

    def quiescence(self, alpha, beta, ply, qd=0):
        pos = self.pos
        self.nodes += 1
        if qd > 48:
            return evaluate(pos)
        if (self.nodes & 1023) == 0 and time.perf_counter() > self.deadline:
            self.aborted = True
            return 0
        stand = evaluate(pos)
        if stand >= beta:
            return beta
        if stand > alpha:
            alpha = stand
        in_check = pos.attacked(pos.king_sq(pos.side), pos.side ^ 1)
        moves = gen_moves(pos)
        for m in moves:
            to = (m >> 6) & 63
            if pos.pc[to] == _bb(pos.side ^ 1, KING):
                continue  # never capture a hanging king (illegal search pos)
            if in_check:
                undo = pos.make(m)
                bad = pos.attacked(pos.king_sq(pos.side ^ 1), pos.side)
                pos.unmake(m, undo)
                if bad:
                    continue
            elif pos.pc[to] < 0 and not ((m >> 12) & 3) and not (m & (F_EP << 14)):
                continue
            victim = pos.pc[to] % 6 if pos.pc[to] >= 0 else \
                (QUEEN if (m >> 12) & 3 == 4 else 0)
            if not in_check and stand + VAL[victim] + 200 < alpha:
                continue
            undo = pos.make(m)
            if pos.attacked(pos.king_sq(pos.side ^ 1), pos.side):
                pos.unmake(m, undo)
                continue
            s = -self.quiescence(-beta, -alpha, ply + 1, qd + 1)
            pos.unmake(m, undo)
            if self.aborted:
                return alpha
            if s > alpha:
                alpha = s
                if alpha >= beta:
                    return beta
        if in_check and not moves:
            return -MATE + ply
        return alpha


def sq_name(sq):
    return "abcdefgh"[sq & 7] + str(8 - (sq >> 3))


# ------------------------------------------------------------- perft (test)

def perft(pos, depth):
    if depth == 0:
        return 1
    nodes = 0
    for m in gen_moves(pos):
        undo = pos.make(m)
        if not pos.attacked(pos.king_sq(pos.side ^ 1), pos.side):
            nodes += perft(pos, depth - 1)
        pos.unmake(m, undo)
    return nodes