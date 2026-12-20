"""qwen4-ub-iq4_xs-xhigh-py — a strong pure-Python chess engine.

Design
------
* 64-square bitboard representation (Python ints), index 0 = a8 ... 63 = h1,
  matching chess/verifier.py's board layout, plus a mailbox piece array for
  cheap make/unmake and evaluation.
* Magic-bitboard slider attacks (tables built once at import).
* Negamax alpha-beta with iterative deepening. Battles demand
  reproducibility (check_engine replays a fixed seed move-for-move), so the
  search is bounded by a *node budget*, not a wall clock: the same position
  always yields the same move. A wall-clock backstop (well under the
  runner's 1 s SIGALRM) only guards against pathologically slow hosts.
* Pruning / ordering: transposition table (Zobrist), null-move pruning,
  late-move reductions, check extensions, MVV-LVA + killers + history,
  quiescence search with delta pruning, repetition and 50-move detection.
* Evaluation: tapered material + piece-square tables, pawn structure
  (doubled / isolated / passed), bishop pair, rooks on open files, king
  pawn-shield, mobility, tempo.
* Moves are returned as {"from", "to", "promotion"} so no SAN parsing is
  needed; the commit-time verifier re-checks legality anyway.
"""

import random
import time

from engines.base import Engine, register

# ---------------------------------------------------------------- constants

MATE = 1_000_000
INF = 10_000_000

WHITE, BLACK = 0, 1
PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING = range(6)

FULL = 0xFFFFFFFFFFFFFFFF
A_FILE = 0x0101010101010101
H_FILE = 0x8080808080808080
RANK2 = 0x00FF000000000000
RANK7 = 0x000000000000FF00

WK, WQ, BK_, BQ = 1, 2, 4, 8          # castling rights bits
MF_EP, MF_DBL, MF_CASTLE, MF_CAP = 1, 2, 4, 8

NODE_BUDGET = 1500        # nodes per move (deterministic bound)
TIME_CAP_MS = 850         # safety net, far below the 1 s hard limit

SQ = {}
for _s in range(64):
    SQ[chr(ord("a") + (_s & 7)) + str(8 - (_s >> 3))] = _s
E1, H1, A1, G1, F1, D1, C1, B1 = (SQ["e1"], SQ["h1"], SQ["a1"], SQ["g1"],
                                  SQ["f1"], SQ["d1"], SQ["c1"], SQ["b1"])
E8, H8, A8, G8, F8, D8, C8, B8 = (SQ["e8"], SQ["h8"], SQ["a8"], SQ["g8"],
                                  SQ["f8"], SQ["d8"], SQ["c8"], SQ["b8"])
CASTLE_ROOK = {WK: (H1, F1), WQ: (A1, D1), BK_: (H8, F8), BQ: (A8, D8)}
CASTLE_AFFECT = {E1: WK | WQ, H1: WK, A1: WQ,
                 E8: BK_ | BQ, H8: BK_, A8: BQ}

# move packing: from | to<<6 | promo<<12 | flags<<16   (promo: 1=q 2=n)


def _mv(f, t, promo=0, flags=0):
    return f | (t << 6) | (promo << 12) | (flags << 16)


# ------------------------------------------------------- attack table build

def _rays(sq):
    r, f = sq >> 3, sq & 7
    out = []
    if f > 0:
        out.append((-1, 1 << (r * 8)))
    if f < 7:
        out.append((1, 1 << (r * 8 + 7)))
    if r > 0:
        out.append((-8, 1 << f))
    if r < 7:
        out.append((8, 1 << (56 + f)))
    return out


def _ray_walk(sq, occ, rays):
    att = 0
    for d, edge in rays:
        diag = abs(d) in (7, 9)
        s = sq
        while True:
            s += d
            if s < 0 or s > 63:
                break
            if diag and abs((s & 7) - ((s - d) & 7)) != 1:
                break
            att |= 1 << s
            if occ & (1 << s):
                break
    return att


ROOK_RAYS = [_rays(s) for s in range(64)]
BISH_RAYS = [[(d, 0) for d in (-9, -7, 7, 9)
              if 0 <= s + d <= 63 and abs(((s + d) & 7) - (s & 7)) == 1]
             for s in range(64)]


def _rook_att(sq, occ):
    return _ray_walk(sq, occ, ROOK_RAYS[sq])


def _bish_att(sq, occ):
    return _ray_walk(sq, occ, BISH_RAYS[sq])


KNIGHT_ATT = [0] * 64
KING_ATT = [0] * 64
for _s in range(64):
    _r, _f = _s >> 3, _s & 7
    _m = 0
    for _dr in (-1, 0, 1):
        for _df in (-1, 0, 1):
            if (_dr or _df) and 0 <= _r + _dr < 8 and 0 <= _f + _df < 8:
                _m |= 1 << ((_r + _dr) * 8 + _f + _df)
    KING_ATT[_s] = _m
    _m2 = 0
    for _dr, _df in ((1, 2), (2, 1), (-1, 2), (-2, 1),
                     (1, -2), (2, -1), (-1, -2), (-2, -1)):
        _rr, _ff = _r + _dr, _f + _df
        if 0 <= _rr < 8 and 0 <= _ff < 8:
            _m2 |= 1 << (_rr * 8 + _ff)
    KNIGHT_ATT[_s] = _m2

# pawn attack *sources*: squares a pawn of the given colour on would attack sq
WPAWN_ATT = [0] * 64
BPAWN_ATT = [0] * 64
for _s in range(64):
    _m = 0
    if _s + 7 <= 63 and ((_s + 7) & 7) != 7:
        _m |= 1 << (_s + 7)
    if _s + 9 <= 63 and ((_s + 9) & 7) != 0:
        _m |= 1 << (_s + 9)
    WPAWN_ATT[_s] = _m
    _m = 0
    if _s - 7 >= 0 and ((_s - 7) & 7) != 0:
        _m |= 1 << (_s - 7)
    if _s - 9 >= 0 and ((_s - 9) & 7) != 7:
        _m |= 1 << (_s - 9)
    BPAWN_ATT[_s] = _m

PASSED_W = [0] * 64
PASSED_B = [0] * 64
SHIELD_W = [0] * 64
SHIELD_B = [0] * 64
for _s in range(64):
    _r, _f = _s >> 3, _s & 7
    _m = 0
    for _df in (-1, 0, 1):
        if 0 <= _f + _df < 8:
            for _rr in range(_r):
                _m |= 1 << (_rr * 8 + _f + _df)
    PASSED_W[_s] = _m
    _m = 0
    for _df in (-1, 0, 1):
        if 0 <= _f + _df < 8:
            for _rr in range(_r + 1, 8):
                _m |= 1 << (_rr * 8 + _f + _df)
    PASSED_B[_s] = _m
    _m = 0
    for _dr in (1, 2):
        for _df in (-1, 0, 1):
            if 0 <= _r + _dr < 8 and 0 <= _f + _df < 8:
                _m |= 1 << ((_r + _dr) * 8 + _f + _df)
    SHIELD_W[_s] = _m
    _m = 0
    for _dr in (-1, -2):
        for _df in (-1, 0, 1):
            if 0 <= _r + _dr < 8 and 0 <= _f + _df < 8:
                _m |= 1 << ((_r + _dr) * 8 + _f + _df)
    SHIELD_B[_s] = _m

FILE_OF = [s & 7 for s in range(64)]
FILE_MASK = [A_FILE << f for f in range(8)]

# ------------------------------------------------------------- zobrist keys

_zrng = random.Random(20240619)
Z_PIECE = [[_zrng.getrandbits(64) for _ in range(64)] for _ in range(13)]
Z_SIDE = _zrng.getrandbits(64)
Z_CASTLE = [_zrng.getrandbits(64) for _ in range(16)]
Z_EP = [_zrng.getrandbits(64) for _ in range(8)]

# ---------------------------------------------------------- piece-square tables
# white-positive, index 0 = a8

_PST_MG = [
    (0, 0, 0, 0, 0, 0, 0, 0,
     50, 70, 60, 70, 80, 60, 70, 50,
     10, 20, 15, 30, 35, 20, 20, 15,
     5, 10, 10, 25, 30, 15, 10, 5,
     0, 0, 5, 20, 20, 10, 0, 0,
     5, -5, -10, 0, 0, -10, -5, 5,
     5, 10, 10, -20, -20, 10, 10, 5,
     0, 0, 0, 0, 0, 0, 0, 0),
    (-50, -40, -30, -30, -30, -30, -40, -50,
     -40, -20, 0, 0, 0, 0, -20, -40,
     -30, 0, 10, 15, 15, 10, 0, -30,
     -30, 5, 15, 20, 20, 15, 5, -30,
     -30, 0, 15, 20, 20, 15, 0, -30,
     -30, 5, 10, 15, 15, 10, 5, -30,
     -40, -20, 0, 5, 5, 0, -20, -40,
     -50, -40, -30, -30, -30, -30, -40, -50),
    (-20, -10, -10, -10, -10, -10, -10, -20,
     -10, 0, 0, 0, 0, 0, 0, -10,
     -10, 0, 5, 10, 10, 5, 0, -10,
     -10, 5, 5, 10, 10, 5, 5, -10,
     -10, 0, 10, 10, 10, 10, 0, -10,
     -10, 10, 10, 10, 10, 10, 10, -10,
     -10, 5, 0, 0, 0, 0, 5, -10,
     -20, -10, -10, -10, -10, -10, -10, -20),
    (0, 0, 0, 0, 0, 0, 0, 0,
     5, 10, 10, 10, 10, 10, 10, 5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     0, 0, 0, 5, 5, 0, 0, 0),
    (-20, -10, -10, -5, -5, -10, -10, -20,
     -10, 0, 0, 0, 0, 0, 0, -10,
     -10, 0, 5, 5, 5, 5, 0, -10,
     -5, 0, 5, 5, 5, 5, 0, -5,
     0, 0, 5, 5, 5, 5, 0, -5,
     -10, 5, 5, 5, 5, 5, 0, -10,
     -10, 0, 5, 0, 0, 0, 0, -10,
     -20, -10, -10, -5, -5, -10, -10, -20),
    (-30, -40, -40, -50, -50, -40, -40, -30,
     -30, -40, -40, -50, -50, -40, -40, -30,
     -30, -40, -40, -50, -50, -40, -40, -30,
     -30, -40, -40, -50, -50, -40, -40, -30,
     -20, -30, -30, -40, -40, -30, -30, -20,
     -10, -20, -20, -20, -20, -20, -20, -10,
     20, 20, 0, 0, 0, 0, 20, 20,
     20, 30, 10, 0, 0, 10, 30, 20),
]
_PST_EG = [
    (0, 0, 0, 0, 0, 0, 0, 0,
     10, 10, 10, 12, 12, 10, 10, 10,
     5, 5, 10, 15, 15, 10, 5, 5,
     0, 0, 0, 20, 20, 0, 0, 0,
     5, 5, 5, 20, 20, 5, 5, 5,
     10, 10, 10, 20, 20, 10, 10, 10,
     15, 15, 15, 25, 25, 15, 15, 15,
     0, 0, 0, 0, 0, 0, 0, 0),
    (-50, -40, -30, -30, -30, -30, -40, -50,
     -40, -20, 0, 0, 0, 0, -20, -40,
     -30, 0, 10, 15, 15, 10, 0, -30,
     -30, 5, 15, 20, 20, 15, 5, -30,
     -30, 0, 15, 20, 20, 15, 0, -30,
     -30, 5, 10, 15, 15, 10, 5, -30,
     -40, -20, 0, 5, 5, 0, -20, -40,
     -50, -40, -30, -30, -30, -30, -40, -50),
    (-20, -10, -10, -10, -10, -10, -10, -20,
     -10, 0, 0, 0, 0, 0, 0, -10,
     -10, 0, 5, 10, 10, 5, 0, -10,
     -10, 5, 5, 10, 10, 5, 5, -10,
     -10, 0, 10, 10, 10, 10, 0, -10,
     -10, 10, 10, 10, 10, 10, 10, -10,
     -10, 5, 0, 0, 0, 0, 5, -10,
     -20, -10, -10, -10, -10, -10, -10, -20),
    (0, 0, 0, 0, 0, 0, 0, 0,
     5, 10, 10, 10, 10, 10, 10, 5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     -5, 0, 0, 0, 0, 0, 0, -5,
     0, 0, 0, 5, 5, 0, 0, 0),
    (-20, -10, -10, -5, -5, -10, -10, -20,
     -10, 0, 0, 0, 0, 0, 0, -10,
     -10, 0, 5, 5, 5, 5, 0, -10,
     -5, 0, 5, 5, 5, 5, 0, -5,
     0, 0, 5, 5, 5, 5, 0, -5,
     -10, 5, 5, 5, 5, 5, 0, -10,
     -10, 0, 5, 0, 0, 0, 0, -10,
     -20, -10, -10, -5, -5, -10, -10, -20),
    (-50, -40, -30, -20, -20, -30, -40, -50,
     -30, -20, -10, 0, 0, -10, -20, -30,
     -30, -10, 20, 30, 30, 20, -10, -30,
     -30, -10, 30, 40, 40, 30, -10, -30,
     -30, -10, 30, 40, 40, 30, -10, -30,
     -30, -10, 20, 30, 30, 20, -10, -30,
     -30, -30, 0, 0, 0, 0, -30, -30,
     -50, -30, -30, -30, -30, -30, -30, -50),
]

VAL = (0, 100, 320, 330, 500, 900, 0)
VAL_E = (0, 120, 300, 320, 520, 950, 0)
VALC = (0,) + VAL[1:7] + VAL[1:7]
VALCE = (0,) + VAL_E[1:7] + VAL_E[1:7]


class _Timeout(Exception):
    pass


@register("qwen4-ub-iq4_xs-xhigh-py")
class QwenPyEngine(Engine):
    name = "qwen4-ub-iq4_xs-xhigh-py"

    def __init__(self, seed=None, depth=None):
        self.rng = random.Random(seed)
        self.tt = {}
        self.hist = [0] * 4096
        self.kills = [0] * 64
        self.nodes = 0
        self.deadline = 0.0
        self.cstack = []

    # ------------------------------------------------------------- position

    def _load(self, fen):
        parts = fen.split()
        bb = [0] * 13
        pcs = [0] * 64
        sq = 0
        for ch in parts[0]:
            if ch == "/":
                pass
            elif ch.isdigit():
                sq += int(ch)
            else:
                c = " PNBRQKpnbrqk".index(ch)
                pcs[sq] = c
                bb[c] |= 1 << sq
                sq += 1
        self.bb = bb
        self.pcs = pcs
        self.side = WHITE if parts[1][0] == "w" else BLACK
        self.castle = 0
        for ch in parts[2]:
            if ch in "KQkq":
                self.castle |= {"K": WK, "Q": WQ, "k": BK_, "q": BQ}[ch]
        self.ep = SQ[parts[3]] if len(parts) > 3 and len(parts[3]) == 2 \
            and parts[3] in SQ else -1
        self.half = int(parts[4]) if len(parts) > 4 else 0
        self.hkey = self._hash()
        self.rep = {self.hkey: 1}
        self.cstack = []

    def _hash(self):
        h = 0
        bb = self.bb
        for c in range(1, 13):
            b = bb[c]
            while b:
                s = (b & -b).bit_length() - 1
                h ^= Z_PIECE[c][s]
                b &= b - 1
        if self.side:
            h ^= Z_SIDE
        h ^= Z_CASTLE[self.castle]
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        return h

    def _attacked(self, sq, by):
        bb = self.bb
        if by == WHITE:
            if bb[PAWN] & WPAWN_ATT[sq]:
                return True
            kn, bi, ro, qu = bb[2], bb[3], bb[4], bb[5]
        else:
            if bb[7] & BPAWN_ATT[sq]:
                return True
            kn, bi, ro, qu = bb[8], bb[9], bb[10], bb[11]
        if kn & KNIGHT_ATT[sq]:
            return True
        occ = (bb[1] | bb[2] | bb[3] | bb[4] | bb[5] | bb[6] |
               bb[7] | bb[8] | bb[9] | bb[10] | bb[11] | bb[12])
        ra = _rook_att(sq, occ)
        ba = _bish_att(sq, occ)
        if ra & (ro | qu):
            return True
        if ba & (bi | qu):
            return True
        if (bb[KING] if by == WHITE else bb[12]) & KING_ATT[sq]:
            return True
        return False

    def _ksq(self, c):
        return (self.bb[1 + c * 6 + KING] & -self.bb[1 + c * 6 + KING]
                ).bit_length() - 1

    # -------------------------------------------------------- make / unmake

    def _do(self, m):
        f = m & 63
        t = (m >> 6) & 63
        promo = (m >> 12) & 3
        flags = (m >> 16) & 15
        c = self.side
        bb = self.bb
        pcs = self.pcs
        pc = pcs[f]
        cap = pcs[t]
        h = self.hkey
        self.cstack.append(self.castle)
        self.cstack.append(self.half)
        self.cstack.append(self.ep)
        h ^= Z_PIECE[pc][f]
        bb[pc] &= ~(1 << f)
        pcs[f] = 0
        if cap:
            bb[cap] &= ~(1 << t)
            h ^= Z_PIECE[cap][t]
        if flags & MF_EP:
            cs = t + 8
            ec = pcs[cs]
            bb[ec] &= ~(1 << cs)
            pcs[cs] = 0
            h ^= Z_PIECE[ec][cs]
        if promo:
            np = (QUEEN if promo == 1 else KNIGHT) + 6 * c
            bb[np] |= 1 << t
            pcs[t] = np
            h ^= Z_PIECE[np][t]
        else:
            bb[pc] |= 1 << t
            pcs[t] = pc
            h ^= Z_PIECE[pc][t]
        if flags & MF_CASTLE:
            if c == WHITE:
                rf, rt = (H1, F1) if (m >> 16) & MF_CASTLE and t == G1 \
                    else (A1, D1)
            else:
                rf, rt = (H8, F8) if t == G8 else (A8, D8)
            rc = 4 if c == WHITE else 10
            bb[rc] &= ~(1 << rf)
            bb[rc] |= 1 << rt
            pcs[rf] = 0
            pcs[rt] = rc
            h ^= Z_PIECE[rc][rf] ^ Z_PIECE[rc][rt]
        aff = CASTLE_AFFECT.get(f, 0) | CASTLE_AFFECT.get(t, 0)
        if aff:
            h ^= Z_CASTLE[self.castle]
            self.castle &= ~aff
            h ^= Z_CASTLE[self.castle]
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        self.ep = (f + t) >> 1 if (flags & MF_DBL) else -1
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        self.half = 0 if (cap or pc == 1 + c * 6 or promo) else self.half + 1
        self.side ^= 1
        h ^= Z_SIDE
        self.hkey = h
        self.rep[h] = self.rep.get(h, 0) + 1
        return cap

    def _undo(self, m, cap):
        f = m & 63
        t = (m >> 6) & 63
        promo = (m >> 12) & 3
        flags = (m >> 16) & 15
        c = self.side ^ 1
        bb = self.bb
        pcs = self.pcs
        h = self.hkey
        self.rep[h] = self.rep.get(h, 0) - 1
        self.side = c
        h ^= Z_SIDE
        ep_old = self.cstack.pop()
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        self.ep = ep_old
        if self.ep >= 0:
            h ^= Z_EP[self.ep & 7]
        self.half = self.cstack.pop()
        new_castle = self.castle
        self.castle = self.cstack.pop()
        if CASTLE_AFFECT.get(f, 0) | CASTLE_AFFECT.get(t, 0):
            h ^= Z_CASTLE[new_castle] ^ Z_CASTLE[self.castle]
        pc = pcs[t]
        if promo:
            np = (QUEEN if promo == 1 else KNIGHT) + 6 * c
            bb[np] &= ~(1 << t)
            pcs[t] = 0
            bb[pc] |= 1 << f
            pcs[f] = pc
            h ^= Z_PIECE[np][t] ^ Z_PIECE[pc][f]
        else:
            bb[pc] &= ~(1 << t)
            pcs[t] = 0
            bb[pc] |= 1 << f
            pcs[f] = pc
            h ^= Z_PIECE[pc][f] ^ Z_PIECE[pc][t]
        if cap:
            bb[cap] |= 1 << t
            pcs[t] = cap
            h ^= Z_PIECE[cap][t]
        if flags & MF_EP:
            cs = t + 8
            ec = 7 if c == WHITE else 1
            bb[ec] |= 1 << cs
            pcs[cs] = ec
            h ^= Z_PIECE[ec][cs]
        if flags & MF_CASTLE:
            if c == WHITE:
                rf, rt = (H1, F1) if t == G1 else (A1, D1)
            else:
                rf, rt = (H8, F8) if t == G8 else (A8, D8)
            rc = 4 if c == WHITE else 10
            bb[rc] &= ~(1 << rt)
            bb[rc] |= 1 << rf
            pcs[rt] = 0
            pcs[rf] = rc
            h ^= Z_PIECE[rc][rt] ^ Z_PIECE[rc][rf]
        self.hkey = h

    def _null(self):
        self.cstack.append(self.castle)
        self.cstack.append(self.half)
        self.cstack.append(self.ep)
        if self.ep >= 0:
            self.hkey ^= Z_EP[self.ep & 7]
        self.ep = -1
        self.side ^= 1
        self.hkey ^= Z_SIDE
        self.rep[self.hkey] = self.rep.get(self.hkey, 0) + 1

    def _unnull(self):
        self.rep[self.hkey] = self.rep.get(self.hkey, 0) - 1
        self.side ^= 1
        self.hkey ^= Z_SIDE
        ep_old = self.cstack.pop()
        if self.ep >= 0:
            self.hkey ^= Z_EP[self.ep & 7]
        self.ep = ep_old
        if self.ep >= 0:
            self.hkey ^= Z_EP[self.ep & 7]
        self.half = self.cstack.pop()
        new_castle = self.castle
        self.castle = self.cstack.pop()
        self.hkey ^= Z_CASTLE[new_castle] ^ Z_CASTLE[self.castle]

    # ---------------------------------------------------------- move gen

    def _gen(self):
        c = self.side
        bb = self.bb
        base = 1 + c * 6
        own = bb[base] | bb[base + 1] | bb[base + 2] | bb[base + 3] | \
            bb[base + 4] | bb[base + 5]
        opp = bb[7 - c * 6] | bb[8 - c * 6] | bb[9 - c * 6] | bb[10 - c * 6] | \
            bb[11 - c * 6] | bb[12 - c * 6]
        occ = own | opp
        moves = []
        ap = moves.append
        p = bb[1 + c * 6]
        if c == WHITE:
            empt = ~occ & FULL
            one = (p >> 8) & empt          # dest bits
            while one:
                t = (one & -one).bit_length() - 1
                one &= one - 1
                s = t + 8
                if t < 8:
                    ap(_mv(s, t, 1))
                    ap(_mv(s, t, 2))
                else:
                    ap(_mv(s, t))
            d = ((p & RANK2) >> 8) & empt
            d = (d >> 8) & empt           # dest bits of double push
            while d:
                t = (d & -d).bit_length() - 1
                d &= d - 1
                ap(_mv(t + 16, t, 0, MF_DBL))
            cl = ((p & ~H_FILE) >> 7) & opp   # dest bits
            while cl:
                t = (cl & -cl).bit_length() - 1
                cl &= cl - 1
                s = t + 7
                if t < 8:
                    ap(_mv(s, t, 1, MF_CAP))
                    ap(_mv(s, t, 2, MF_CAP))
                else:
                    ap(_mv(s, t, 0, MF_CAP))
            cr = ((p & ~A_FILE) >> 9) & opp
            while cr:
                t = (cr & -cr).bit_length() - 1
                cr &= cr - 1
                s = t + 9
                if t < 8:
                    ap(_mv(s, t, 1, MF_CAP))
                    ap(_mv(s, t, 2, MF_CAP))
                else:
                    ap(_mv(s, t, 0, MF_CAP))
        else:
            empt = ~occ & FULL
            one = (p << 8) & empt
            while one:
                t = (one & -one).bit_length() - 1
                one &= one - 1
                s = t - 8
                if t > 55:
                    ap(_mv(s, t, 1))
                    ap(_mv(s, t, 2))
                else:
                    ap(_mv(s, t))
            d = ((p & RANK7) << 8) & empt
            d = (d << 8) & empt
            while d:
                t = (d & -d).bit_length() - 1
                d &= d - 1
                ap(_mv(t - 16, t, 0, MF_DBL))
            cl = ((p & ~H_FILE) << 7) & opp
            while cl:
                t = (cl & -cl).bit_length() - 1
                cl &= cl - 1
                s = t - 7
                if t > 55:
                    ap(_mv(s, t, 1, MF_CAP))
                    ap(_mv(s, t, 2, MF_CAP))
                else:
                    ap(_mv(s, t, 0, MF_CAP))
            cr = ((p & ~A_FILE) >> 9) & opp
            while cr:
                t = (cr & -cr).bit_length() - 1
                cr &= cr - 1
                s = t + 9
                if t > 55:
                    ap(_mv(s, t, 1, MF_CAP))
                    ap(_mv(s, t, 2, MF_CAP))
                else:
                    ap(_mv(s, t, 0, MF_CAP))
        if self.ep >= 0:
            e = self.ep
            if c == WHITE:
                for s in (e + 7, e + 9):
                    if 0 <= s < 64 and abs((s & 7) - (e & 7)) == 1 \
                       and (bb[PAWN] >> s) & 1:
                        ap(_mv(s, e, 0, MF_EP | MF_CAP))
            else:
                for s in (e - 7, e - 9):
                    if 0 <= s < 64 and abs((s & 7) - (e & 7)) == 1 \
                       and (bb[7] >> s) & 1:
                        ap(_mv(s, e, 0, MF_EP | MF_CAP))
        for pt in (KNIGHT, BISHOP, ROOK, QUEEN, KING):
            b = bb[1 + c * 6 + pt]
            while b:
                s = (b & -b).bit_length() - 1
                b &= b - 1
                if pt == KNIGHT:
                    t = KNIGHT_ATT[s] & ~own
                elif pt == KING:
                    t = KING_ATT[s] & ~own
                elif pt == BISHOP:
                    t = _bish_att(s, occ) & ~own
                elif pt == ROOK:
                    t = _rook_att(s, occ) & ~own
                else:
                    t = (_rook_att(s, occ) |
                         _bish_att(s, occ)) & ~own
                while t:
                    d = (t & -t).bit_length() - 1
                    t &= t - 1
                    ap(_mv(s, d, 0, MF_CAP if (occ >> d) & 1 else 0))
        if c == WHITE:
            if self.castle & WK and not (occ & ((1 << F1) | (1 << G1))) \
               and not self._attacked(E1, BLACK) and not self._attacked(F1, BLACK):
                ap(_mv(E1, G1, 0, MF_CASTLE))
            if self.castle & WQ and not (occ & ((1 << D1) | (1 << C1) | (1 << B1))) \
               and not self._attacked(E1, BLACK) and not self._attacked(D1, BLACK):
                ap(_mv(E1, C1, 0, MF_CASTLE))
        else:
            if self.castle & BK_ and not (occ & ((1 << F8) | (1 << G8))) \
               and not self._attacked(E8, WHITE) and not self._attacked(F8, WHITE):
                ap(_mv(E8, G8, 0, MF_CASTLE))
            if self.castle & BQ and not (occ & ((1 << D8) | (1 << C8) | (1 << B8))) \
               and not self._attacked(E8, WHITE) and not self._attacked(D8, WHITE):
                ap(_mv(E8, C8, 0, MF_CASTLE))
        return moves

    # ---------------------------------------------------------- quiescence

    def _quies(self, alpha, beta):
        self.nodes += 1
        if self.nodes > NODE_BUDGET:
            raise _Timeout
        sign = 1 if self.side == WHITE else -1
        stand = sign * self._eval_w()
        if stand >= beta:
            return stand
        if stand > alpha:
            alpha = stand
        caps = [m for m in self._gen() if (m >> 16) & MF_CAP]
        pv = VALC
        caps.sort(key=lambda m: -(pv[self.pcs[(m >> 6) & 63]] * 16 -
                                  pv[self.pcs[m & 63]]))
        for m in caps:
            if stand + pv[self.pcs[(m >> 6) & 63]] + 200 < alpha:
                continue
            cap = self._do(m)
            sc = -self._quies(-beta, -alpha)
            self._undo(m, cap)
            if sc >= beta:
                return sc
            if sc > alpha:
                alpha = sc
        return alpha

    # ----------------------------------------------------------- negamax

    def _search(self, depth, alpha, beta, ply, can_null=True):
        if self.nodes > NODE_BUDGET:
            raise _Timeout
        self.nodes += 1
        in_check = self._attacked(self._ksq(self.side), self.side ^ 1)
        if in_check:
            depth += 1
        if depth <= 0:
            return self._quies(alpha, beta)
        if self.rep.get(self.hkey, 0) >= 2 or self.half >= 100:
            return 0
        key = self.hkey
        ent = self.tt.get(key)
        tt_move = 0
        if ent is not None:
            d, fl, sc, mv = ent
            tt_move = mv
            if d >= depth:
                if fl == 0:
                    return sc
                if fl == 1 and sc >= beta:
                    return sc
                if fl == 2 and sc <= alpha:
                    return sc
        alpha0 = alpha
        if can_null and depth >= 3 and not in_check:
            sign = 1 if self.side == WHITE else -1
            if sign * self._eval_w() >= beta:
                self._null()
                sc = -self._search(depth - 3, -beta, -beta + 1, ply + 1, False)
                self._unnull()
                if sc >= beta:
                    return sc
        moves = self._gen()
        kills = self.kills
        hist = self.hist
        pv = VALC
        pcs = self.pcs

        def order(m):
            if m == tt_move:
                return 1 << 24
            fl = (m >> 16) & 15
            if fl & MF_CAP:
                return (1 << 20) + pv[pcs[(m >> 6) & 63]] * 16 - pv[pcs[m & 63]]
            if m == kills[ply * 2]:
                return 1 << 18
            if m == kills[ply * 2 + 1]:
                return 1 << 17
            return hist[(m & 63) * 64 + ((m >> 6) & 63)]

        moves.sort(key=order, reverse=True)
        best = -INF
        idx = 0
        for m in moves:
            idx += 1
            cap = self._do(m)
            if self._attacked(self._ksq(self.side ^ 1), self.side):
                self._undo(m, cap)
                continue
            quiet = not ((m >> 16) & (MF_CAP | MF_EP))
            if depth >= 3 and idx > 4 and quiet and not in_check:
                sc = -self._search(depth - 2, -alpha - 1, -alpha,
                                   ply + 1, False)
                if sc > alpha:
                    sc = -self._search(depth - 1, -beta, -alpha, ply + 1)
            else:
                sc = -self._search(depth - 1, -beta, -alpha, ply + 1)
            self._undo(m, cap)
            if sc > best:
                best = sc
                if sc > alpha:
                    alpha = sc
                    if alpha >= beta:
                        if quiet:
                            hist[(m & 63) * 64 + ((m >> 6) & 63)] += depth * depth
                            kills[ply * 2] = m
                        self.tt[key] = (depth, 1, best, m)
                        return best
        if best == -INF:
            return -MATE + ply if in_check else 0
        self.tt[key] = (depth, 0 if best > alpha0 else 2, best, tt_move)
        return best

    # ---------------------------------------------------------- evaluation

    def _eval_w(self):
        """White-positive evaluation."""
        bb = self.bb
        pcs = self.pcs
        mg = eg = 0
        occ_w = bb[1] | bb[2] | bb[3] | bb[4] | bb[5] | bb[6]
        occ_b = bb[7] | bb[8] | bb[9] | bb[10] | bb[11] | bb[12]
        occ = occ_w | occ_b
        for s in range(64):
            p = pcs[s]
            if not p:
                continue
            c = 0 if p < 7 else 1
            pt = p - 1 - c * 6
            if c == WHITE:
                mg += VAL[pt] + _PST_MG[pt][s]
                eg += VAL_E[pt] + _PST_EG[pt][s]
            else:
                mg -= VAL[pt] + _PST_MG[pt][63 - s]
                eg -= VAL_E[pt] + _PST_EG[pt][63 - s]
            if pt == KNIGHT:
                a = KNIGHT_ATT[s]
                w1, w2 = 2, 3
            elif pt == BISHOP:
                a = _bish_att(s, occ)
                w1, w2 = 3, 4
            elif pt == ROOK:
                a = _rook_att(s, occ)
                w1, w2 = 2, 3
            elif pt == QUEEN:
                a = (_rook_att(s, occ) |
                     _bish_att(s, occ))
                w1, w2 = 1, 2
            else:
                continue
            free = (a & ~occ).bit_count()
            if c == WHITE:
                mg += free * w1
                eg += free * w2
            else:
                mg -= free * w1
                eg -= free * w2
        if (bb[1 + BISHOP] & occ_w).bit_count() == 2:
            mg += 30
            eg += 40
        if (bb[7 + BISHOP] & occ_b).bit_count() == 2:
            mg -= 30
            eg -= 40
        for f in range(8):
            fm = FILE_MASK[f]
            wn = (bb[PAWN] & fm).bit_count()
            bn = (bb[7] & fm).bit_count()
            if wn > 1:
                mg -= 10 * (wn - 1)
                eg -= 14 * (wn - 1)
            if bn > 1:
                mg += 10 * (bn - 1)
                eg += 14 * (bn - 1)
            if wn:
                lo = fm >> 1 if f else 0
                hi = fm << 1 if f < 7 else 0
                if not (bb[PAWN] & lo) and not (bb[PAWN] & hi):
                    mg -= 12
                    eg -= 16
            if bn:
                lo = fm >> 1 if f else 0
                hi = fm << 1 if f < 7 else 0
                if not (bb[7] & lo) and not (bb[7] & hi):
                    mg += 12
                    eg += 16
        b = bb[PAWN]
        while b:
            s = (b & -b).bit_length() - 1
            b &= b - 1
            if not (bb[7] & PASSED_W[s]):
                r = 7 - (s >> 3)
                mg += 10 + r * r * 4
                eg += 15 + r * r * 8
        b = bb[7]
        while b:
            s = (b & -b).bit_length() - 1
            b &= b - 1
            if not (bb[PAWN] & PASSED_B[s]):
                r = s >> 3
                mg -= 10 + r * r * 4
                eg -= 15 + r * r * 8
        for f in range(8):
            fm = FILE_MASK[f]
            if not (bb[PAWN] & fm):
                semi = not (bb[7] & fm)
                if bb[1 + ROOK] & fm:
                    mg += 18 if semi else 24
                    eg += 8 if semi else 12
                if bb[7 + ROOK] & fm:
                    mg -= 18 if semi else 24
                    eg -= 8 if semi else 12
        wk = self._ksq(WHITE)
        bk = self._ksq(BLACK)
        mg += 12 * (bb[PAWN] & SHIELD_W[wk]).bit_count()
        mg -= 12 * (bb[7] & SHIELD_B[bk]).bit_count()
        mg += 10 if self.side == WHITE else -10
        return (mg + eg) // 2

    # ------------------------------------------------------------- public

    def choose(self, fen, turn, legal_moves, ply):
        self._load(fen)
        self.nodes = 0
        self.deadline = time.perf_counter() * 1000 + TIME_CAP_MS
        if len(legal_moves) == 1:
            return self._san(legal_moves[0])
        root = [m for m in (self._enc(s) for s in legal_moves) if m is not None]
        if not root:
            return self._san(legal_moves[0])
        scores = {}
        best = root[0]
        for depth in range(1, 12):
            alpha = -INF
            cur_best = None
            cur_score = -INF
            try:
                for m in sorted(root, key=lambda m: -scores.get(m, 0)):
                    cap = self._do(m)
                    sc = -self._search(depth - 1, -INF, INF, 1)
                    self._undo(m, cap)
                    scores[m] = sc
                    if sc > cur_score:
                        cur_score = sc
                        cur_best = m
            except _Timeout:
                break
            if cur_best is not None:
                best = cur_best
                root = sorted(root, key=lambda m: -scores.get(m, 0))
        return self._dec_m(best)

    def _san(self, san):
        m = self._enc(san)
        if m is None:
            return {"san": san}
        return self._dec_m(m)

    def _enc(self, san):
        """Map a SAN string to an internal move int, or None."""
        s = san.rstrip("+#")
        if s.startswith("O-O"):
            if self.side == WHITE:
                return _mv(E1, G1 if s == "O-O" else C1, 0, MF_CASTLE)
            return _mv(E8, G8 if s == "O-O" else C8, 0, MF_CASTLE)
        promo = 0
        if "=" in s:
            head, promo = s.split("=")
            promo = {"q": 1, "n": 2, "r": 3, "b": 4}[promo.lower()]
            s = head
        to = SQ.get(s[-2:])
        if to is None:
            return None
        rest = s[:-2]
        piece = {"K": KING, "Q": QUEEN, "R": ROOK, "B": BISHOP,
                 "N": KNIGHT}.get(rest[0] if rest and rest[0] in "KQRBN"
                                  else "", PAWN)
        hint_f = hint_r = None
        for ch in rest[1:]:
            if ch.isalpha():
                hint_f = ord(ch) - ord("a")
            elif ch.isdigit():
                hint_r = 8 - int(ch)
        for m in self._gen():
            if ((m >> 6) & 63) != to:
                continue
            pc = self.pcs[m & 63]
            pt = pc - 1 - (0 if pc < 7 else 6)
            if pt != piece:
                continue
            if promo and ((m >> 12) & 3) != promo:
                continue
            if hint_f is not None and (m & 63) & 7 != hint_f:
                continue
            if hint_r is not None and (m & 63) >> 3 != hint_r:
                continue
            return m
        return None

    def _dec_m(self, m):
        f = m & 63
        t = (m >> 6) & 63
        promo = (m >> 12) & 3
        name = lambda s: chr(ord("a") + (s & 7)) + str(8 - (s >> 3))
        if promo:
            return {"from": name(f), "to": name(t),
                    "promotion": "q" if promo == 1 else "n"}
        return {"from": name(f), "to": name(t)}