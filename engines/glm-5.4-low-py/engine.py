"""glm-5.4-low-py — a pure-Python (CPython, stdlib only) chess engine.

Bitboard board with precomputed sliding-attack tables, incremental tapered
PeSTO-style evaluation, principal-variation search with transposition table,
null-move pruning, late move reductions, futility pruning, check extensions
and a capture+promotion quiescence search. Repetitions are detected from the
game history the instance accumulates across moves. A small opening book
gives varied openings. Everything is tuned for CPython: flat int tables,
in-place lists, big-int bit tricks, and as few function calls as possible.
"""
import math as _math
import os
import random
import sys
import time

from engines.base import Engine, register

_stderr = sys.stderr
DEBUG = bool(os.environ.get("GLM_PY_DEBUG"))

FULL = (1 << 64) - 1
FILE_A = 0x0101010101010101
FILE_H = FILE_A << 7
NFA = FULL ^ FILE_A
NFH = FULL ^ FILE_H
RANK3 = 0x0000FF0000000000   # white pawns land here after a single push
RANK6 = 0x0000000000FF0000   # black pawns land here after a single push
PROMO_W = 0xFF
PROMO_B = 0xFF00000000000000

WHITE, BLACK = 0, 1
# piece codes: 0..5 = white P N B R Q K, 6..11 = black p n b r q k
PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING = 0, 1, 2, 3, 4, 5

INF = 1 << 24
MATE = 30000
MMASK = (1 << 28) - 1      # move payload without ordering score
TTS = 1 << 24              # ordering score of the transposition-table move
KIL = 1 << 19              # ordering score of a killer move
HMAX = KIL - 1             # cap for history scores
TT_MAX = 1_200_000         # transposition-table entries
MATE_BOUND = MATE - 1000


class Abort(Exception):
    """Raised inside the search when the move budget is used up."""


# --------------------------------------------------------------------------
# Precomputed attack tables
# --------------------------------------------------------------------------
def _rays(sq, dirs):
    r, f = sq >> 3, sq & 7
    out = []
    for dr, df in dirs:
        ray = []
        rr, ff = r + dr, f + df
        while 0 <= rr < 8 and 0 <= ff < 8:
            ray.append(rr * 8 + ff)
            rr += dr
            ff += df
        out.append(ray)
    return out


def _slider_tables(dirs):
    """Per square: (relevant-occupancy mask, {masked occupancy: attacks})."""
    masks, tabs = [], []
    for sq in range(64):
        rays = _rays(sq, dirs)
        mask = 0
        for ray in rays:
            for s in ray[:-1]:
                mask |= 1 << s
        tab = {}
        sub = 0
        while True:                      # carry-rippler over the subsets
            att = 0
            for ray in rays:
                for s in ray:
                    att |= 1 << s
                    if sub >> s & 1:
                        break
            tab[sub] = att
            sub = (sub - mask) & mask
            if sub == 0:
                break
        masks.append(mask)
        tabs.append(tab)
    return masks, tabs


def _step_tables():
    knight, king, pw, pb = [], [], [], []
    for sq in range(64):
        r, f = sq >> 3, sq & 7
        n = k = a = b = 0
        for dr, df in ((1, 2), (2, 1), (-1, 2), (-2, 1),
                       (1, -2), (2, -1), (-1, -2), (-2, -1)):
            rr, ff = r + dr, f + df
            if 0 <= rr < 8 and 0 <= ff < 8:
                n |= 1 << (rr * 8 + ff)
        for dr in (-1, 0, 1):
            for df in (-1, 0, 1):
                rr, ff = r + dr, f + df
                if (dr or df) and 0 <= rr < 8 and 0 <= ff < 8:
                    k |= 1 << (rr * 8 + ff)
        if r > 0:
            if f > 0:
                a |= 1 << (sq - 9)     # attacked by a white pawn on sq
            if f < 7:
                a |= 1 << (sq - 7)
        if r < 7:
            if f < 7:
                b |= 1 << (sq + 9)     # attacked by a black pawn on sq
            if f > 0:
                b |= 1 << (sq + 7)
        knight.append(n)
        king.append(k)
        pw.append(a)
        pb.append(b)
    return knight, king, [pb, pw]      # PATT[by][sq] & pawns-of-colour `by`


NATT, KATT, PATT = _step_tables()


def _line_tables():
    """BETWEEN[a][b]: squares strictly between aligned a, b (else 0).
    LINE[a][b]: the whole line through aligned a, b (else 0)."""
    between = [[0] * 64 for _ in range(64)]
    line = [[0] * 64 for _ in range(64)]
    for a in range(64):
        ra, fa = a >> 3, a & 7
        for dr, df in ((1, 0), (0, 1), (1, 1), (1, -1)):
            sqs = []
            rr, ff = ra, fa
            while 0 <= rr < 8 and 0 <= ff < 8:
                sqs.append(rr * 8 + ff)
                rr += dr
                ff += df
            npos = len(sqs)                     # `a` plus the squares in +direction
            rr, ff = ra - dr, fa - df
            while 0 <= rr < 8 and 0 <= ff < 8:
                sqs.append(rr * 8 + ff)
                rr -= dr
                ff -= df
            full = 0
            for x in sqs:
                full |= 1 << x
            for idx, b in enumerate(sqs):
                line[a][b] = full
                mid = sqs[1:idx] if idx < npos else sqs[npos:idx]
                for c in mid:
                    between[a][b] |= 1 << c
    return between, line


BETWEEN, LINE = _line_tables()
RMASK, RTAB = _slider_tables(((1, 0), (-1, 0), (0, 1), (0, -1)))
BMASK, BTAB = _slider_tables(((1, 1), (1, -1), (-1, 1), (-1, -1)))

# castling right bits: 1 = K, 2 = Q, 4 = k, 8 = q ; cleared when frm/to hits these
CRM = [15] * 64
CRM[60] = 12            # e1
CRM[63] = 14            # h1
CRM[56] = 13            # a1
CRM[4] = 3              # e8
CRM[7] = 11             # h8
CRM[0] = 7              # a8

# zobrist keys (fixed seed: keys must be identical in every process)
_rng = random.Random(0x5EED_2026)
Z = [_rng.getrandbits(64) for _ in range(12 * 64)]
ZSIDE = _rng.getrandbits(64)
ZCR = [_rng.getrandbits(64) for _ in range(16)]
ZEP = [_rng.getrandbits(64) for _ in range(8)]


# --------------------------------------------------------------------------
# Evaluation tables (white's view, a8 = 0 ... h1 = 63)
# --------------------------------------------------------------------------
_MG_PAWN = [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50,
            10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5,
            0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5,
            5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0]
_MG_KNIGHT = [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40,
              -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30,
              -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30,
              -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50]
_EG_KNIGHT = [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40,
              -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30,
              -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30,
              -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50]
_MG_BISHOP = [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10,
              -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10,
              -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10,
              -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20]
_EG_BISHOP = [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10,
              -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10,
              -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10,
              -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20]
_MG_ROOK = [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5,
            -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
            -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
            -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0]
_EG_ROOK = [0, 0, 0, 0, 0, 0, 0, 0, 5, 5, 5, 5, 5, 5, 5, 5,
            -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
            -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
            -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5]
_MG_QUEEN = [-20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10,
             -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5,
             0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10,
             -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20]
_EG_QUEEN = [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10,
             -10, 0, 5, 5, 5, 5, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10,
             -10, 0, 5, 5, 5, 5, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10,
             -10, 0, 0, 0, 0, 0, 0, -10, -20, -10, -10, -10, -10, -10, -10, -20]
_MG_KING = [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
            -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
            -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10,
            20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20]
_EG_KING = [-50, -40, -30, -20, -20, -30, -40, -50, -30, -20, -10, 0, 0, -10, -20, -30,
            -30, -10, 20, 30, 30, 20, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30,
            -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 20, 30, 30, 20, -10, -30,
            -30, -30, 0, 0, 0, 0, -30, -30, -50, -30, -30, -30, -30, -30, -30, -50]
_MAT_MG = [82, 337, 365, 477, 1025, 0]
_MAT_EG = [94, 281, 297, 512, 936, 0]
PHASE = [0, 1, 1, 2, 4, 0]


def _flat_pst(mg, eg):
    """PMG[pc*64+sq] = material + PST (+ optional jitter) for piece pc on sq."""
    out_mg, out_eg = [], []
    for pc in range(12):
        t = pc % 6
        for sq in range(64):
            s = sq if pc < 6 else sq ^ 56
            out_mg.append(_MAT_MG[t] + mg[t][s])
            out_eg.append(_MAT_EG[t] + eg[t][s])
    return out_mg, out_eg


PMG, PEG = _flat_pst(
    (_MG_PAWN, _MG_KNIGHT, _MG_BISHOP, _MG_ROOK, _MG_QUEEN, _MG_KING),
    (_MG_PAWN, _EG_KNIGHT, _EG_BISHOP, _EG_ROOK, _EG_QUEEN, _EG_KING))


def _jitter(rng):
    """Per-instance ±2 cp jitter on PST values, for opening variety."""
    jmg = [v + rng.randint(-2, 2) for v in PMG]
    jeg = [v + rng.randint(-2, 2) for v in PEG]
    return jmg, jeg


CS = [0, 100, 310, 330, 550, 1000, 0] * 2   # MVV part of capture ordering (per piece code)
PRW = ((5, 4), (2, 3), (4, 1), (3, 0))      # white promotions: Q N R B (piece field, score)
PRB = ((11, 4), (8, 3), (10, 1), (9, 0))    # black promotions

# --------------------------------------------------------------------------
# Opening book: SAN move sequence -> replies. Used only from the start position.
# --------------------------------------------------------------------------
_BOOK_LINES = [
    "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O",
    "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Bb7",
    "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6 Bb3",
    "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O Re1 a6 Bb3 Ba7",
    "e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Bc5 Be3 Qf6 c3 Nge7 Bc4",
    "e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 c3 d6 O-O O-O Re1 a6",
    "e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Bc5 c3 d6 O-O O-O Re1 a6 Bb3 Ba7 Bg5",
    "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2 e5 Nf3 Be7 O-O O-O",
    "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3",
    "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2 e5 Nb3 Be7 O-O O-O",
    "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 Nc3 Bg7 Be3 Nf6 Bc4 O-O Bb3 d6",
    "e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be3 a6 Bd3",
    "e4 c5 c3 d5 exd5 Qxd5 d4 Nf6 Nf3 e6 Bd3",
    "e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Qg4",
    "e4 e6 d4 d5 Nc3 Nf6 Bg5 Be7 e5 Nfd7 h4",
    "e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Qg4 cxd4 Nxd4 Bc5",
    "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7",
    "e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 Be3",
    "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Nf6 Nxf6+ gxf6",
    "e4 d5 exd5 Nf6 d4 Nxd5 Nc3 Nb6 Nf3 g6 Bc4 Bg7 O-O O-O",
    "e4 Nf6 e5 Nd5 d4 d6 Nf3 Bg5 c3 c6 Bf4",
    "e4 d6 d4 Nf6 Nc3 Nbd7 f4 e5 fxe5 dxe5 Nxe5",
    "d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6",
    "d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 Ne4 Bxe7 Qxe7",
    "d4 d5 c4 e6 Nf3 Nf6 Nc3 Be7 Bf4 O-O e3 c5",
    "d4 d5 c4 e6 Nf3 Nf6 g3 Be7 Bg2 O-O O-O dxc4",
    "d4 d5 c4 e6 e3 Nf6 Nf3 Be7 Bd3 O-O O-O dxc4",
    "d4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3 e6 Bxc4",
    "d4 d5 c4 c6 Nc3 Nf6 Nf3 dxc4 a4 Bf5 e3 e6 Bxc4 Bb4",
    "d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O",
    "d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6 a3 Bxc3+ bxc3",
    "d4 Nf6 c4 e6 Nf3 Bb4 Nbd2 d5 a3 e5 cxd5",
    "d4 Nf6 c4 e6 Nf3 d5 Nc3 Be7 Bg5 O-O e3",
    "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7",
    "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7 Ne6",
    "d4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7 Nf3 c5",
    "d4 Nf6 c4 c5 d5 e6 Nc3 exd5 cxd5 d6 e4 g6",
    "d4 f5 g3 Nf6 Bg2 e6 Nf3 Be7 O-O O-O c4 d6",
    "d4 f5 Nf3 Nf6 g3 e6 Bg2 Be7 O-O O-O c4 d6 Nc3 Qe8",
    "d4 d5 Nf3 Nf6 c4 e6 Nc3 Be7 Bf4 O-O e3 c5",
    "Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 d3 O-O Nbd2 c5",
    "Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 c4 O-O b3 c5",
    "Nf3 d5 d4 Nf6 c4 e6 Nc3 Be7 Bf4 O-O e3 O-O",
    "Nf3 Nf6 g3 g6 Bg2 Bg7 O-O O-O d3 d6 Nbd2",
    "Nf3 c5 g3 Nc6 Bg2 g6 O-O Bg7 c4 e5",
    "c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5 Bg2 Nb6",
    "c4 e5 Nc3 Nf6 Nf3 Nc6 g3 Bb4 Bg2 O-O O-O O-O",
    "c4 e6 Nc3 Nf6 Nf3 d5 d4 c5 exd5 exd5",
    "c4 c5 Nf3 Nf6 Nc3 Nc6 d4 cxd4 Nxd4",
    "c4 e5 g3 Nf6 Bg2 Nc6 Nc3 Bb4 Nd5",
]


# --------------------------------------------------------------------------
# Board + search
# --------------------------------------------------------------------------
SQN = [chr(97 + (s & 7)) + str(8 - (s >> 3)) for s in range(64)]
START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"
VAL = (0, 3, 3, 5, 9, 0)
TEMPO = 8
# late move reduction: moves per depth (row) by move number (column)
LMR = [[0] * 16] + [[int(0.7 + _math.log(d) * _math.log(l - 1) / 2.0) if l > 2 and l < 16
           else 0 for l in range(16)] for d in range(1, 8)]
# tapered bonus per game-phase value (24 = opening .. 0 = bare kings)
BP = [(30 * p + 46 * (24 - p)) // 24 for p in range(25)]    # bishop pair
PP = [(4 * p + 24 * (24 - p)) // 24 for p in range(25)]    # passed pawn
NONPROMO_W = 0xFFFFFFFFFFFFFF00
NONPROMO_B = 0x00FFFFFFFFFFFFFF


class Pos:
    __slots__ = ("bb", "oc", "bd", "side", "cr", "ep", "key", "mg", "eg", "ph",
                 "hist", "zidx", "tt", "htab", "kill", "pmg", "peg",
                 "nodes", "deadline", "ksq", "pin", "mask")

    def __init__(self, pmg, peg):
        self.pmg = pmg
        self.peg = peg
        self.tt = {}
        self.htab = [0] * (12 * 4096)
        self.kill = [[0, 0] for _ in range(128)]
        self.hist = []
        self.zidx = 0
        self.nodes = 0
        self.deadline = 0.0
        self.ksq = 0
        self.pin = 0
        self.mask = -1
        self.bb = [0] * 12
        self.oc = [0, 0]
        self.bd = [-1] * 64
        self.side = 0
        self.cr = 15
        self.ep = -1
        self.key = 0
        self.mg = [0, 0]
        self.eg = [0, 0]
        self.ph = 0

    # ---------------- setup ----------------
    def set_fen(self, fen):
        parts = fen.split()
        bb = [0] * 12
        bd = [-1] * 64
        sq = 0
        for ch in parts[0]:
            if ch == "/":
                continue
            if ch.isdigit():
                sq += int(ch)
                continue
            pc = "PNBRQKpnbrqk".index(ch)
            bb[pc] |= 1 << sq
            bd[sq] = pc
            sq += 1
        self.bb = bb
        self.bd = bd
        self.oc = [bb[0] | bb[1] | bb[2] | bb[3] | bb[4] | bb[5],
                   bb[6] | bb[7] | bb[8] | bb[9] | bb[10] | bb[11]]
        self.side = WHITE if parts[1][0] == "w" else BLACK
        c = parts[2] if len(parts) > 2 else "-"
        cr = (1 if "K" in c else 0) | (2 if "Q" in c else 0) | \
             (4 if "k" in c else 0) | (8 if "q" in c else 0)
        self.cr = cr
        ep = parts[3] if len(parts) > 3 else "-"
        self.ep = (ord(ep[0]) - 97) + (8 - int(ep[1])) * 8 if ep != "-" else -1
        pmg = self.pmg
        peg = self.peg
        mg = [0, 0]
        eg = [0, 0]
        ph = 0
        key = 0
        for pc in range(12):
            b = bb[pc]
            ph += PHASE[pc % 6] * b.bit_count()
            c = pc // 6
            while b:
                i = b & -b
                b ^= i
                k = pc * 64 + i.bit_length() - 1
                mg[c] += pmg[k]
                eg[c] += peg[k]
                key ^= Z[k]
        self.mg = mg
        self.eg = eg
        self.ph = ph
        key ^= ZCR[cr]
        if self.side:
            key ^= ZSIDE
        if self.ep >= 0:
            key ^= ZEP[self.ep & 7]
        self.key = key

    # ---------------- attacks ----------------
    def attacked(self, sq, by):
        """Is square `sq` attacked by side `by`?"""
        bb = self.bb
        b = by * 6
        if NATT[sq] & bb[b + KNIGHT] or PATT[by][sq] & bb[b] or \
                KATT[sq] & bb[b + KING]:
            return True
        sl = bb[b + ROOK] | bb[b + BISHOP] | bb[b + QUEEN]
        if sl:
            o = self.oc[0] | self.oc[1]
            if (bb[b + ROOK] | bb[b + QUEEN]) & RTAB[sq][o & RMASK[sq]]:
                return True
            if (bb[b + BISHOP] | bb[b + QUEEN]) & BTAB[sq][o & BMASK[sq]]:
                return True
        return False

    # ---------------- make / unmake ----------------
    def make(self, m):
        frm = m & 63
        to = (m >> 6) & 63
        pc = (m >> 12) & 15
        cap = (m >> 16) & 15
        promo = (m >> 20) & 15
        bb = self.bb
        oc = self.oc
        bd = self.bd
        s = self.side
        t = s ^ 1
        mg = self.mg
        eg = self.eg
        pmg = self.pmg
        peg = self.peg
        cr = self.cr
        ep = self.ep
        u = (cr, ep, self.key, mg[s], mg[t], eg[s], eg[t], self.ph, self.zidx)
        key = self.key ^ ZSIDE ^ ZCR[cr]
        if ep >= 0:
            key ^= ZEP[ep & 7]
        fbb = 1 << frm
        tbb = 1 << to
        fl = m >> 24
        if cap:
            cap -= 1
            if fl == 2:                       # en passant
                cs = to + 8 if s == 0 else to - 8
                cbb = 1 << cs
                bb[cap] ^= cbb
                oc[t] ^= cbb
                bd[cs] = -1
                k = cap * 64 + cs
            else:
                bb[cap] ^= tbb
                oc[t] ^= tbb
                k = cap * 64 + to
            key ^= Z[k]
            mg[t] -= pmg[k]
            eg[t] -= peg[k]
            self.ph -= PHASE[cap % 6]
            self.zidx = len(self.hist)
        k = pc * 64 + frm
        bb[pc] ^= fbb
        bd[frm] = -1
        key ^= Z[k]
        mg[s] -= pmg[k]
        eg[s] -= peg[k]
        if promo:
            promo -= 1
            bb[promo] ^= tbb
            bd[to] = promo
            k = promo * 64 + to
            self.ph += PHASE[promo % 6]
            self.zidx = len(self.hist)
        else:
            bb[pc] ^= tbb
            bd[to] = pc
            k = pc * 64 + to
        key ^= Z[k]
        mg[s] += pmg[k]
        eg[s] += peg[k]
        if fl:
            if fl == 1:
                self.ep = (frm + to) >> 1
            elif fl == 3:                     # castling: move the rook too
                if to > frm:
                    rf = to + 1
                    rt = to - 1
                else:
                    rf = to - 2
                    rt = to + 1
                rk = s * 6 + ROOK
                rbb = (1 << rf) | (1 << rt)
                bb[rk] ^= rbb
                oc[s] ^= rbb
                bd[rf] = -1
                bd[rt] = rk
                k = rk * 64 + rf
                key ^= Z[k]
                mg[s] -= pmg[k]
                eg[s] -= peg[k]
                k = rk * 64 + rt
                key ^= Z[k]
                mg[s] += pmg[k]
                eg[s] += peg[k]
                self.ep = -1
            else:
                self.ep = -1
        else:
            self.ep = -1
        self.cr = cr & CRM[frm] & CRM[to]
        oc[s] ^= fbb | tbb
        if self.ep >= 0:
            key ^= ZEP[self.ep & 7]
        key ^= ZCR[self.cr]
        self.side = t
        self.key = key
        return u

    def unmake(self, m, u):
        frm = m & 63
        to = (m >> 6) & 63
        pc = (m >> 12) & 15
        cap = (m >> 16) & 15
        promo = (m >> 20) & 15
        bb = self.bb
        oc = self.oc
        bd = self.bd
        s = self.side ^ 1
        t = s ^ 1
        self.side = s
        self.cr = u[0]
        self.ep = u[1]
        self.key = u[2]
        mg = self.mg
        eg = self.eg
        mg[s] = u[3]
        mg[t] = u[4]
        eg[s] = u[5]
        eg[t] = u[6]
        self.ph = u[7]
        self.zidx = u[8]
        fbb = 1 << frm
        tbb = 1 << to
        if promo:
            promo -= 1
            bb[promo] ^= tbb
            bb[pc] |= fbb
        else:
            bb[pc] ^= fbb | tbb
        bd[frm] = pc
        if cap:
            cap -= 1
            if m >> 24 == 2:
                cbb = 1 << (to + 8 if s == 0 else to - 8)
                bd[to] = -1
            else:
                cbb = tbb
            bb[cap] |= cbb
            oc[t] |= cbb
            bd[cbb.bit_length() - 1] = cap
        else:
            bd[to] = -1
        if m >> 24 == 3:
            if to > frm:
                rf = to + 1
                rt = to - 1
            else:
                rf = to - 2
                rt = to + 1
            rk = s * 6 + ROOK
            rbb = (1 << rf) | (1 << rt)
            bb[rk] ^= rbb
            oc[s] ^= rbb
            bd[rt] = -1
            bd[rf] = rk
        oc[s] ^= fbb | tbb

    def attackers(self, sq, by):
        """Bitboard of all pieces of side `by` attacking square `sq`."""
        bb = self.bb
        b = by * 6
        o = self.oc[0] | self.oc[1]
        a = (NATT[sq] & bb[b + KNIGHT] | PATT[by][sq] & bb[b]
             | KATT[sq] & bb[b + KING]
             | RTAB[sq][o & RMASK[sq]] & (bb[b + ROOK] | bb[b + QUEEN])
             | BTAB[sq][o & BMASK[sq]] & (bb[b + BISHOP] | bb[b + QUEEN]))
        return a

    def set_reach(self, ksq, pin, mask):
        """Constraints for move generation: own king square, absolutely pinned
        pieces, and the set of squares non-king moves must land on (evasions)."""
        self.ksq = ksq
        self.pin = pin
        self.mask = mask

    # ---------------- move generation ----------------
    # move = frm | to<<6 | pc<<12 | (cap+1)<<16 | (promo+1)<<20 | flag<<24
    #        | ordering score << 28 ;  flag: 1 double push, 2 e.p., 3 castle
    # mode: 0 = all moves, 1 = captures + promotions + e.p., 2 = quiet moves
    # generation honours self.pin / self.mask (see set_reach); king moves and
    # e.p. captures still need an attack test after make().
    def _q(self, mv, bits, delta, pc, ttm, k1, k2, fl=0):
        """Quiet pawn moves (frm = to + delta); fl = 1 for double pushes."""
        HT = self.htab
        fl <<= 24
        while bits:
            i = bits & -bits
            bits ^= i
            to = i.bit_length() - 1
            m = (to + delta) | to << 6 | pc | fl
            s = HT[m & 0xFFFF]
            if m == ttm:
                s = TTS
            elif m == k1 or m == k2:
                s = KIL
            mv.append(m | s << 28)

    def _c(self, mv, bits, delta, pc, bd, ttm):
        """Pawn captures (non-promotion)."""
        while bits:
            i = bits & -bits
            bits ^= i
            to = i.bit_length() - 1
            cap = bd[to] + 1
            m = (to + delta) | to << 6 | pc | cap << 16
            s = TTS if m == ttm else CS[cap - 1]
            mv.append(m | s << 28)

    def _pp(self, mv, bits, delta, pc, bd, prs):
        """Promotions; prs = [promo piece field, ordering score] pairs."""
        while bits:
            i = bits & -bits
            bits ^= i
            to = i.bit_length() - 1
            m = (to + delta) | to << 6 | pc | (bd[to] + 1) << 16
            for p, sc in prs:
                mv.append(m | p << 20 | sc << 28)

    def _ep(self, mv, frm, ep, pc, cap):
        mv.append(frm | ep << 6 | pc | cap << 16 | 2 << 24 | CS[0] << 28)

    def gen(self, mode, ttm, k1, k2):
        bb = self.bb
        oc = self.oc
        bd = self.bd
        HT = self.htab
        side = self.side
        base = side * 6
        us = oc[side]
        them = oc[side ^ 1]
        o = us | them
        emp = FULL ^ o
        ep = self.ep
        mv = []
        mask = self.mask
        pin = self.pin
        ksq = self.ksq
        p = bb[base]
        if pin & p:                         # pinned pawns: stay on the pin line
            q = p & pin
            p ^= q
            while q:
                i = q & -q
                q ^= i
                allow = LINE[ksq][i.bit_length() - 1] & mask
                t = (i >> 8) & emp & allow if side == 0 else (i << 8) & emp & allow
                self._q(mv, t & 0xFFFFFFFFFFFFFF00 if side == 0 else t & 0x00FFFFFFFFFFFFFF,
                        8 if side == 0 else -8, base << 12, ttm, k1, k2)
                if mode != 1:                 # double push along the pin file
                    self._q(mv, ((t & RANK3) >> 8) & emp & allow if side == 0
                            else ((t & RANK6) << 8) & emp & allow,
                            16 if side == 0 else -16, base << 12, ttm, k1, k2, 1)
                if side == 0:
                    self._c(mv, ((i & NFH) >> 7) & them & allow, 7, 0, bd, ttm)
                    self._c(mv, ((i & NFA) >> 9) & them & allow, 9, 0, bd, ttm)
                else:
                    self._c(mv, ((i & NFA) << 7) & them & allow, -7, 6 << 12, bd, ttm)
                    self._c(mv, ((i & NFH) << 9) & them & allow, -9, 6 << 12, bd, ttm)
                if ep >= 0 and mode != 2 and PATT[side][ep] & i:
                    self._ep(mv, i.bit_length() - 1, ep, base << 12, 7 - base)
        if side == 0:
            t = (p >> 8) & emp
            if mode != 2:
                self._pp(mv, t & PROMO_W & mask, 8, 0, bd, PRW)
            if mode != 1:
                self._q(mv, t & NONPROMO_W & mask, 8, 0, ttm, k1, k2)
                self._q(mv, ((t & RANK3) >> 8) & emp & mask, 16, 0, ttm, k1, k2, 1)
            if mode != 2:
                c = ((p & NFA) >> 9) & them
                self._c(mv, c & NONPROMO_W & mask, 9, 0, bd, ttm)
                self._pp(mv, c & PROMO_W & mask, 9, 0, bd, PRW)
                c = ((p & NFH) >> 7) & them
                self._c(mv, c & NONPROMO_W & mask, 7, 0, bd, ttm)
                self._pp(mv, c & PROMO_W & mask, 7, 0, bd, PRW)
                if ep >= 0:
                    e = PATT[0][ep] & p & mask
                    while e:
                        i = e & -e
                        e ^= i
                        self._ep(mv, i.bit_length() - 1, ep, 0, 7)
        else:
            t = (p << 8) & emp
            if mode != 2:
                self._pp(mv, t & PROMO_B & mask, -8, 6 << 12, bd, PRB)
            if mode != 1:
                self._q(mv, t & NONPROMO_B & mask, -8, 6 << 12, ttm, k1, k2)
                self._q(mv, ((t & RANK6) << 8) & emp & mask, -16, 6 << 12, ttm, k1, k2, 1)
            if mode != 2:
                c = ((p & NFA) << 7) & them
                self._c(mv, c & NONPROMO_B & mask, -7, 6 << 12, bd, ttm)
                self._pp(mv, c & PROMO_B & mask, -7, 6 << 12, bd, PRB)
                c = ((p & NFH) << 9) & them
                self._c(mv, c & NONPROMO_B & mask, -9, 6 << 12, bd, ttm)
                self._pp(mv, c & PROMO_B & mask, -9, 6 << 12, bd, PRB)
                if ep >= 0:
                    e = PATT[1][ep] & p & mask
                    while e:
                        i = e & -e
                        e ^= i
                        self._ep(mv, i.bit_length() - 1, ep, 6 << 12, 1)
        tgt = them if mode == 1 else emp if mode == 2 else FULL ^ us
        n = bb[base + KNIGHT]
        while n:
            i = n & -n
            n ^= i
            frm = i.bit_length() - 1
            a = NATT[frm] & tgt & mask
            if pin >> frm & 1:
                a &= LINE[ksq][frm]
            if a:
                hi = frm | base + KNIGHT << 12
                v = VAL[KNIGHT]
                while a:
                    i = a & -a
                    a ^= i
                    to = i.bit_length() - 1
                    m = hi | to << 6
                    cap = bd[to] + 1
                    if cap:
                        s = CS[cap - 1] - v
                        m |= cap << 16
                    else:
                        s = HT[m & 0xFFFF]
                        if m == ttm:
                            s = TTS
                        elif m == k1 or m == k2:
                            s = KIL
                    mv.append(m | s << 28)
        n = bb[base + BISHOP] | bb[base + QUEEN]
        while n:
            i = n & -n
            n ^= i
            frm = i.bit_length() - 1
            a = BTAB[frm][o & BMASK[frm]] & tgt & mask
            if pin >> frm & 1:
                a &= LINE[ksq][frm]
            if a:
                pc = bd[frm]
                hi = frm | pc << 12
                v = VAL[pc - base]
                while a:
                    i = a & -a
                    a ^= i
                    to = i.bit_length() - 1
                    m = hi | to << 6
                    cap = bd[to] + 1
                    if cap:
                        s = CS[cap - 1] - v
                        m |= cap << 16
                    else:
                        s = HT[m & 0xFFFF]
                        if m == ttm:
                            s = TTS
                        elif m == k1 or m == k2:
                            s = KIL
                    mv.append(m | s << 28)
        n = bb[base + ROOK] | bb[base + QUEEN]
        while n:
            i = n & -n
            n ^= i
            frm = i.bit_length() - 1
            a = RTAB[frm][o & RMASK[frm]] & tgt & mask
            if pin >> frm & 1:
                a &= LINE[ksq][frm]
            if a:
                pc = bd[frm]
                hi = frm | pc << 12
                v = VAL[pc - base]
                while a:
                    i = a & -a
                    a ^= i
                    to = i.bit_length() - 1
                    m = hi | to << 6
                    cap = bd[to] + 1
                    if cap:
                        s = CS[cap - 1] - v
                        m |= cap << 16
                    else:
                        s = HT[m & 0xFFFF]
                        if m == ttm:
                            s = TTS
                        elif m == k1 or m == k2:
                            s = KIL
                    mv.append(m | s << 28)
        k = bb[base + KING].bit_length() - 1
        a = KATT[k] & tgt
        while a:
            i = a & -a
            a ^= i
            to = i.bit_length() - 1
            m = k | to << 6 | base + KING << 12
            cap = bd[to] + 1
            if cap:
                s = CS[cap - 1]
                m |= cap << 16
            else:
                s = HT[m & 0xFFFF]
                if m == ttm:
                    s = TTS
                elif m == k1 or m == k2:
                    s = KIL
            mv.append(m | s << 28)
        if mode != 1:
            cr = self.cr
            if side == 0:
                if cr & 1 and not o & 0x6000000000000000 \
                        and not self.attacked(60, 1) and not self.attacked(61, 1) \
                        and not self.attacked(62, 1):
                    mv.append(60 | 62 << 6 | 5 << 12 | 3 << 24)
                if cr & 2 and not o & 0x0E00000000000000 \
                        and not self.attacked(60, 1) and not self.attacked(59, 1) \
                        and not self.attacked(58, 1):
                    mv.append(60 | 58 << 6 | 5 << 12 | 3 << 24)
            else:
                if cr & 4 and not o & 0x60 and not self.attacked(4, 0) \
                        and not self.attacked(5, 0) and not self.attacked(6, 0):
                    mv.append(4 | 6 << 6 | 11 << 12 | 3 << 24)
                if cr & 8 and not o & 0x0E and not self.attacked(4, 0) \
                        and not self.attacked(3, 0) and not self.attacked(2, 0):
                    mv.append(4 | 2 << 6 | 11 << 12 | 3 << 24)
        return mv

    def legal(self):
        """Legal moves as a list of (scored) move ints."""
        out = []
        bb = self.bb
        s = self.side
        self.set_reach(0, 0, -1)
        for m in self.gen(0, 0, 0, 0):
            m &= MMASK
            u = self.make(m)
            if not self.attacked((bb[s * 6 + KING]).bit_length() - 1, s ^ 1):
                out.append(m)
            self.unmake(m, u)
        return out

    # ---------------- evaluation (side to move) ----------------
    def evaluate(self):
        """Static evaluation from the side to move's point of view."""
        ph = self.ph
        if ph > 24:
            ph = 24
        mg = self.mg
        eg = self.eg
        s = (mg[0] - mg[1]) * ph + (eg[0] - eg[1]) * (24 - ph)
        s = (s + 12) // 24 if s >= 0 else -((-s + 12) // 24)
        bb = self.bb
        d = (bb[2].bit_count() > 1) - (bb[8].bit_count() > 1)
        if d:
            s += d * BP[ph]
        p = bb[0]
        e = bb[6]
        sp = (p >> 8) | (p >> 16) | (p >> 24) | (p >> 32) | (p >> 40) | (p >> 48)
        sp = (sp | (sp << 1) & NFA | sp >> 1 & NFH) & ~e
        wp = sp << 8 & p
        sp = ((e << 8) | (e << 16) | (e << 24) | (e << 32) | (e << 40) | (e << 48)) & FULL
        sp = sp | (sp << 1) & NFA | sp >> 1 & NFH
        bp = sp >> 8 & e & ~p
        d = (wp.bit_count() - bp.bit_count()) if wp | bp else 0
        if d:
            s += d * PP[ph]
        return s + TEMPO if self.side == 0 else TEMPO - s

    # ---------------- quiescence search ----------------
    def qsearch(self, alpha, beta, ply):
        n = self.nodes = self.nodes + 1
        if not n & 511 and time.perf_counter() > self.deadline:
            raise Abort
        tt = self.tt
        key = self.key
        e = tt.get(key)
        if e is not None and not e[0]:
            sc = e[2]
            f = e[1]
            if f == 0:
                return sc
            if f == 1:
                if sc >= beta:
                    return sc
            elif sc <= alpha:
                return sc
        a0 = alpha
        best = self.evaluate()
        if best >= beta:
            if e is None:
                tt[key] = (0, 1, best, 0)
            return best
        if best > alpha:
            alpha = best
        self.set_reach(0, 0, -1)
        moves = self.gen(1, 0, 0, 0)
        moves.sort(reverse=True)
        bb = self.bb
        base = self.side * 6
        kq = bb[base + KING].bit_length() - 1
        kingp = base + KING << 12
        t = self.side ^ 1
        for m in moves:
            m &= MMASK
            cap = m >> 16 & 15
            if cap and not m >> 20 & 15 and best + VAL[cap - 1 if cap < 7 else cap - 7] * 100 + 200 <= alpha:
                continue
            u = self.make(m)
            if m & 0xF000 == kingp:
                ok = not self.attacked(bb[base + KING].bit_length() - 1, t)
            else:
                ok = not self.attacked(kq, t)
            if ok:
                sc = -self.qsearch(-beta, -alpha, ply + 1)
                self.unmake(m, u)
                if sc > best:
                    best = sc
                    if sc > alpha:
                        if sc >= beta:
                            if e is None:
                                tt[key] = (0, 1, sc, 0)
                            return sc
                        alpha = sc
            else:
                self.unmake(m, u)
        if e is None:
            tt[key] = (0, 0 if best > a0 else 2, best, 0)
        return best

    # ---------------- main search ----------------
    def search(self, depth, alpha, beta, ply):
        n = self.nodes = self.nodes + 1
        if not n & 511 and time.perf_counter() > self.deadline:
            raise Abort
        if depth <= 0:
            return self.qsearch(alpha, beta, ply)
        bb = self.bb
        s = self.side
        t = s ^ 1
        base = s * 6
        h = self.hist
        z = self.zidx
        key = self.key
        if z < len(h) - 1 and key in h[z:-1]:
            return 0
        us_ = self.oc[s]
        ki = base + KING
        kingp = ki << 12
        kq = bb[ki].bit_length() - 1
        chk = self.attackers(kq, t)          # checkers (0 = not in check)
        in_chk = chk != 0
        pin = 0                               # absolutely pinned own pieces
        mask = -1
        ti = t * 6
        o = self.oc[0] | self.oc[1]
        sn = (RTAB[kq][0] & (bb[ti + ROOK] | bb[ti + QUEEN])
              | BTAB[kq][0] & (bb[ti + BISHOP] | bb[ti + QUEEN]))
        while sn:
            i = sn & -sn
            sn ^= i
            b = BETWEEN[kq][i.bit_length() - 1] & o
            if b and not b & b - 1 and b & us_:
                pin |= b
        if in_chk:                           # a pinned piece may not capture the checker
            if chk & chk - 1:               # double check: king moves only
                mask = 0
            else:
                mask = chk | BETWEEN[kq][chk.bit_length() - 1]
        self.set_reach(kq, pin, mask)
        pv = beta - alpha > 1
        if in_chk:
            depth += 1
        tt = self.tt
        e = tt.get(key)
        ttm = 0
        if e is not None:
            ttm = e[3]
            if e[0] >= depth and not pv:
                sc = e[2]
                f = e[1]
                if sc > MATE_BOUND:
                    sc -= ply
                elif sc < -MATE_BOUND:
                    sc += ply
                if f == 0:
                    return sc
                if f == 1:
                    if sc >= beta:
                        return sc
                elif sc <= alpha:
                    return sc
        ev = None if in_chk or pv else self.evaluate()
        futil = False
        lmp = 0
        if ev is not None:
            if depth <= 3 and ev + 80 * depth <= alpha:
                futil = True
                if depth == 1 and ev + 120 <= alpha:
                    return self.qsearch(alpha, beta, ply)
            if depth <= 4:
                lmp = 3 + depth * depth
            if depth >= 2 and beta < MATE_BOUND:
                np_ = self.oc[s] ^ (bb[base] | bb[ki])
                if np_ and (np_ ^ bb[base + KNIGHT] ^ bb[base + BISHOP]
                            or (bb[base + KNIGHT] | bb[base + BISHOP]).bit_count() > 1):
                    oep = self.ep
                    okey = key
                    self.key = okey ^ ZSIDE
                    if oep >= 0:
                        self.key ^= ZEP[oep & 7]
                    self.ep = -1
                    self.side = t
                    h.append(self.key)
                    sc = -self.search(depth - 3 if depth > 6 else depth - 2,
                                      -beta, 1 - beta, ply + 1)
                    h.pop()
                    self.side = s
                    self.ep = oep
                    self.key = okey
                    if sc >= beta:
                        return beta
        kill = self.kill[ply if ply < 127 else 127]
        self.set_reach(kq, pin, mask)        # null-move search overwrote them
        moves = self.gen(0, ttm, kill[0], kill[1])
        moves.sort(reverse=True)
        legal = 0
        best = -INF
        bm = 0
        f = 1
        htab = self.htab
        k1 = kill[0]
        for m in [x & MMASK for x in moves]:
            cap = m >> 16 & 15
            if not cap and not m >> 20 & 15 and (futil or lmp and legal >= lmp):
                continue
            u = self.make(m)
            if m & 0xF000 == kingp:
                if self.attacked(bb[ki].bit_length() - 1, t):
                    self.unmake(m, u)
                    continue
            elif m >> 24 == 2 and self.attacked(kq, t):     # e.p. may uncover
                self.unmake(m, u)
                continue
            legal += 1
            h.append(self.key)
            d1 = depth - 1
            if legal == 1:
                sc = -self.search(d1, -beta, -alpha, ply + 1)
            else:
                if d1 > 1 and legal > 2 and not cap and not in_chk:
                    r = LMR[d1 if d1 < 8 else 7][legal if legal < 16 else 15]
                    if r:
                        sc = -self.search(d1 - r, -alpha - 1, -alpha, ply + 1)
                    else:
                        sc = alpha + 1
                else:
                    sc = alpha + 1
                if sc > alpha:
                    sc = -self.search(d1, -alpha - 1, -alpha, ply + 1)
                    if sc > alpha and sc < beta:
                        sc = -self.search(d1, -beta, -alpha, ply + 1)
            h.pop()
            self.unmake(m, u)
            if sc > best:
                best = sc
                bm = m
                if sc > alpha:
                    if sc >= beta:
                        f = 2
                        if not cap and not m >> 20 & 15:
                            if m != k1:
                                kill[1] = k1
                                kill[0] = m
                            i = m & 0xFFFF
                            v = htab[i] + depth * depth
                            htab[i] = v if v < HMAX else HMAX
                        break
                    alpha = sc
                    f = 0
        if legal == 0:
            return -MATE + ply if in_chk else 0
        sc = best
        if sc > MATE_BOUND:
            sc += ply
        elif sc < -MATE_BOUND:
            sc -= ply
        tt[key] = (depth, f, sc, bm)
        return best

    def think(self, budget):
        """Iterative deepening with aspiration windows; returns the chosen move int."""
        start = time.perf_counter()
        self.deadline = start + budget
        self.nodes = 0
        tt = self.tt
        if len(tt) > TT_MAX:
            tt.clear()
        root = self.legal()
        if not root:
            return 0
        best = root[0]
        if len(root) == 1:
            return best
        h = self.hist
        self.kill = [[0, 0] for _ in range(128)]
        score = 0
        for d in range(1, 60):
            w = 30 if d >= 4 else 0
            lo = score - w
            hi = score + w
            aborted = False
            while True:
                a0 = lo
                alpha = lo
                cur = None
                order = []
                try:
                    for i, m in enumerate(root):
                        u = self.make(m)
                        h.append(self.key)
                        if i == 0:
                            sc = -self.search(d - 1, -hi, -alpha, 1)
                        else:
                            sc = -self.search(d - 1, -alpha - 1, -alpha, 1)
                            if sc > alpha and sc < hi:
                                sc = -self.search(d - 1, -hi, -alpha, 1)
                        h.pop()
                        self.unmake(m, u)
                        order.append((sc, m))
                        if sc > alpha:
                            alpha = sc
                            cur = m
                except Abort:
                    aborted = True
                    break
                if alpha <= a0 and lo > -INF:      # failed low: widen and retry
                    lo = -INF
                    continue
                if alpha >= hi and hi < INF:       # failed high: widen and retry
                    hi = INF
                    continue
                break
            if aborted:
                if cur is not None and alpha > a0:
                    best = cur
                break
            best = cur
            score = alpha
            if DEBUG:
                print(f"d{d} score {score} nodes {self.nodes} "
                      f"time {(time.perf_counter() - start) * 1000:.0f}ms "
                      f"best {SQN[cur & 63]}{SQN[cur >> 6 & 63]}", file=_stderr, flush=True)
            order.sort(key=lambda x: -x[0])
            root = [x[1] for x in order]
            if score >= MATE_BOUND or score <= -MATE_BOUND:
                break
            if time.perf_counter() - start > budget * 0.4:
                break
        return best

    def perft(self, depth):
        if depth == 0:
            return 1
        n = 0
        bb = self.bb
        s = self.side
        self.set_reach(0, 0, -1)
        for m in self.gen(0, 0, 0, 0):
            m &= MMASK
            u = self.make(m)
            if not self.attacked((bb[s * 6 + KING]).bit_length() - 1, s ^ 1):
                n += self.perft(depth - 1) if depth > 1 else 1
            self.unmake(m, u)
        return n


# --------------------------------------------------------------------------
# Opening book keyed by position key (built once per process)
# --------------------------------------------------------------------------
_KEYBOOK = None


def _san_of(m, legal):
    """SAN (no check suffix) of move `m` given the pseudo-legal list."""
    frm = m & 63
    to = m >> 6 & 63
    pc = m >> 12 & 15
    if m >> 24 == 3:
        return "O-O" if to > frm else "O-O-O"
    t = pc % 6
    s = ""
    if t != PAWN:
        s = " PNBRQK"[t]
        rivals = [x for x in legal
                  if x != m and x >> 6 & 63 == to and x >> 12 & 15 == pc]
        if rivals:
            if all(x & 7 != frm & 7 for x in rivals):
                s += SQN[frm][0]
            elif all(x >> 6 & 56 != frm & 56 for x in rivals):
                s += SQN[frm][1]
            else:
                s += SQN[frm]
    elif m >> 16 & 15:
        s = SQN[frm][0]
    if m >> 16 & 15:
        s += "x"
    s += SQN[to]
    p = m >> 20 & 15
    if p:
        s += "=" + " PNBRQK"[p - 1]
    return s


def build_book():
    """Map position key -> SAN replies from the book lines."""
    pos = Pos(PMG, PEG)
    kb = {}
    for line in _BOOK_LINES:
        toks = line.split()
        pos.set_fen(START_FEN)
        for i, tok in enumerate(toks):
            legal = [m & MMASK for m in pos.gen(False, 0, 0, 0)]
            sans = [_san_of(m, legal) for m in legal]
            if tok not in sans:
                break
            if i + 1 < len(toks):
                kb.setdefault(pos.key, []).append(toks[i + 1])
            pos.make(legal[sans.index(tok)])
    return kb


def _book_lookup(pos, legal, rng):
    """Return a book move (int) for the position, or None."""
    global _KEYBOOK
    if _KEYBOOK is None:
        _KEYBOOK = build_book()
    replies = _KEYBOOK.get(pos.key)
    if not replies:
        return None
    sans = [_san_of(m, legal) for m in legal]
    pick = rng.choice(replies)
    return legal[sans.index(pick)] if pick in sans else None


# --------------------------------------------------------------------------
# Engine wrapper
# --------------------------------------------------------------------------
def _sq(name):
    return (ord(name[0]) - 97) + (8 - int(name[1])) * 8


def _name(sq):
    return SQN[sq]


@register("glm-5.4-low-py")
class GlmPy(Engine):
    def __init__(self, seed=None):
        self.rng = random.Random(seed)
        self.pmg, self.peg = _jitter(self.rng)
        self.pos = Pos(self.pmg, self.peg)
        self.budget = float(os.environ.get("GLM_PY_MS", "750")) / 1000.0
        self.last_ply = -2
        self.sig = None
        self.opp_pawns = None

    def choose(self, fen, turn, legal_moves, ply):
        pos = self.pos
        pos.set_fen(fen)
        h = pos.hist
        bb = pos.bb
        opp_pawns = bb[6 - 6 * pos.side]
        occ = pos.oc[0] | pos.oc[1]
        if ply == self.last_ply + 2 and h:
            if occ != self.sig or opp_pawns != self.opp_pawns:
                pos.zidx = len(h)
            h.append(pos.key)
        else:
            h[:] = [pos.key]
            pos.zidx = 0
        legal = pos.legal()
        mv = 0
        if ply < 30 and legal:
            mv = _book_lookup(pos, legal, self.rng) or 0
        if not mv:
            mv = pos.think(self.budget)
        if not mv and legal:
            mv = legal[0]
        # remember the position after our move for repetition detection
        u = pos.make(mv)
        h.append(pos.key)
        self.sig = pos.oc[0] | pos.oc[1]
        self.opp_pawns = pos.bb[6 - 6 * pos.side]
        pos.unmake(mv, u)
        self.last_ply = ply
        out = {"from": SQN[mv & 63], "to": SQN[mv >> 6 & 63]}
        p = mv >> 20 & 15
        if p:
            out["promotion"] = " nbrq"[(p - 1) % 6]
        return out
