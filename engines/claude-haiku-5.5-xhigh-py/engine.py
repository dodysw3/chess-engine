"""claude-haiku-5.5-xhigh-py: a pure-Python alpha-beta chess engine.

Board   64-entry mailbox, square = rank*8 + file (a1 = 0 ... h8 = 63).
        Piece codes: 0 empty; 1..6 = white P N B R Q K; 7..12 = black.
        Pawns are also kept as bitboards for the pawn-structure terms.
Search  iterative deepening with aspiration windows, principal variation
        search, Zobrist transposition table, null-move pruning, late-move
        reductions, check extensions, reverse and futility pruning, killer
        and history ordering, MVV-LVA capture ordering, quiescence search
        (with full check evasions), repetition and 50-move / insufficient
        material draws.
Eval    tapered material + piece-square tables, bishop pair, passed /
        doubled / isolated pawns, pawn shield, side-to-move tempo.
Budget  NODE_LIMIT nodes per move (deterministic, machine-independent); the
        wall-clock TIME_LIMIT is only a safety net under the 1 s runner limit.
Draws   repetition of any position seen this game or on the search path,
        50-move rule (own clock, since FEN halfmove fields are unreliable),
        insufficient material (same rules as chess/verifier.py).

The engine builds its position from the FEN and turn it is given and
generates its own moves; the move it returns is {"from", "to", "promotion"}.
"""

import math
import random
import sys
import time
import traceback

from engines.base import Engine, register

WHITE, BLACK = 0, 1
PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING = 1, 2, 3, 4, 5, 6  # white codes; black = +6

EP_FLAG = 1
CASTLE_FLAG = 2
CW_K, CW_Q, CB_K, CB_Q = 1, 2, 4, 8

MATE = 30000
MATE_BOUND = MATE - 1000
INF = 1 << 30
MAX_PLY = 128
MAX_DEPTH = 40
TT_BITS = 20
TT_MASK = (1 << TT_BITS) - 1
EXACT, LOWER, UPPER = 0, 1, 2
TEMPO = 10
FUT_MARGIN = (0, 180, 330, 480)
# Search is bounded by a node budget so the same position always yields the same
# move (reproducible games, machine-independent). The wall-clock limit is only a
# safety net below the runner's 1 s hard kill.
NODE_LIMIT = 60000
TIME_LIMIT = 0.9

# ----------------------------------------------------------------- pieces
TYPE = [0] * 13
COLOR = [2] * 13  # 2 = empty, never equal to a side
for _p in range(1, 13):
    TYPE[_p] = (_p - 1) % 6 + 1
    COLOR[_p] = WHITE if _p <= 6 else BLACK
PHASE = [(0, 0, 1, 1, 2, 4, 0)[TYPE[p]] for p in range(13)]
CODE = {"P": 1, "N": 2, "B": 3, "R": 4, "Q": 5, "K": 6,
        "p": 7, "n": 8, "b": 9, "r": 10, "q": 11, "k": 12}
MAT_MG = (0, 100, 320, 330, 500, 900, 0)
MAT_EG = (0, 120, 320, 340, 520, 940, 0)

# Piece-square tables, written with rank 8 first (index 0 = a8).
PAWN_MG = (
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0,
)
PAWN_EG = (
    0, 0, 0, 0, 0, 0, 0, 0,
    80, 80, 80, 80, 80, 80, 80, 80,
    50, 50, 50, 50, 50, 50, 50, 50,
    30, 30, 30, 30, 30, 30, 30, 30,
    20, 20, 20, 20, 20, 20, 20, 20,
    10, 10, 10, 10, 10, 10, 10, 10,
    5, 5, 5, 5, 5, 5, 5, 5,
    0, 0, 0, 0, 0, 0, 0, 0,
)
KNIGHT_MG = (
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50,
)
BISHOP_MG = (
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20,
)
ROOK_MG = (
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0,
)
QUEEN_MG = (
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20,
)
KING_MG = (
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20,
)
KING_EG = (
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50,
)
MG_TAB = (None, PAWN_MG, KNIGHT_MG, BISHOP_MG, ROOK_MG, QUEEN_MG, KING_MG)
EG_TAB = (None, PAWN_EG, KNIGHT_MG, BISHOP_MG, ROOK_MG, QUEEN_MG, KING_EG)

# PMG[p][sq] / PEG[p][sq]: signed (white +, black -) material + PST per code.
PMG = [[0] * 64]
PEG = [[0] * 64]
for _p in range(1, 13):
    _t = TYPE[_p]
    _white = _p <= 6
    _sign = 1 if _white else -1
    _mg, _eg = [], []
    for _sq in range(64):
        _idx = _sq ^ 56 if _white else _sq  # black looks at the table from its side
        _mg.append(_sign * (MAT_MG[_t] + MG_TAB[_t][_idx]))
        _eg.append(_sign * (MAT_EG[_t] + EG_TAB[_t][_idx]))
    PMG.append(_mg)
    PEG.append(_eg)

# ----------------------------------------------------------------- hashing
_rng = random.Random(0xC0FFEE)
ZP = [[_rng.getrandbits(64) for _ in range(64)] for _ in range(13)]
ZSIDE = _rng.getrandbits(64)
ZCAST = [_rng.getrandbits(64) for _ in range(16)]
ZEP = [_rng.getrandbits(64) for _ in range(64)]

# ---------------------------------------------------------------- geometry
def _on(f, r):
    return 0 <= f < 8 and 0 <= r < 8


def _ray(f, r, df, dr):
    out = []
    f += df
    r += dr
    while _on(f, r):
        out.append(r * 8 + f)
        f += df
        r += dr
    return tuple(out)


def _targets(f, r, deltas):
    return tuple((r + dr) * 8 + f + df for df, dr in deltas if _on(f + df, r + dr))


DIR_OFFSETS = ((0, 1), (0, -1), (1, 0), (-1, 0), (1, 1), (-1, 1), (1, -1), (-1, -1))
ORTHO_DIRS = (2, 3, 0, 1)  # indexes into DIR_OFFSETS for rook-like rays
DIAG_DIRS = (4, 5, 6, 7)
QUEEN_DIRS = DIAG_DIRS + ORTHO_DIRS
KNIGHT_D = ((1, 2), (2, 1), (2, -1), (1, -2), (-1, -2), (-2, -1), (-2, 1), (-1, 2))
KING_D = ((0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1), (-1, 0), (-1, 1))

RAYS = [[_ray(sq & 7, sq >> 3, df, dr) for df, dr in DIR_OFFSETS] for sq in range(64)]
KNIGHT_T = [_targets(sq & 7, sq >> 3, KNIGHT_D) for sq in range(64)]
KING_T = [_targets(sq & 7, sq >> 3, KING_D) for sq in range(64)]
# PAWN_ATT[c][sq]: squares attacked by a pawn of colour c standing on sq.
PAWN_ATT = (
    [_targets(sq & 7, sq >> 3, ((-1, 1), (1, 1))) for sq in range(64)],
    [_targets(sq & 7, sq >> 3, ((-1, -1), (1, -1))) for sq in range(64)],
)

FILE_MASK = [sum(1 << (r * 8 + f) for r in range(8)) for f in range(8)]
ADJ_FILES = [sum(FILE_MASK[nf] for nf in (f - 1, f + 1) if 0 <= nf < 8) for f in range(8)]


def _front_masks(color):
    """Squares a pawn of `color` on sq must not see enemy pawns on (passed test)."""
    masks = [0] * 64
    for sq in range(64):
        f, r = sq & 7, sq >> 3
        m = 0
        for nf in (f - 1, f, f + 1):
            if 0 <= nf < 8:
                for nr in range(8):
                    if (color == WHITE and nr > r) or (color == BLACK and nr < r):
                        m |= 1 << (nr * 8 + nf)
        masks[sq] = m
    return masks


def _shield_masks(color):
    """Two ranks in front of a king on sq, on its file and both neighbours."""
    step = 1 if color == WHITE else -1
    masks = [0] * 64
    for sq in range(64):
        f, r = sq & 7, sq >> 3
        m = 0
        for nf in (f - 1, f, f + 1):
            for k in (1, 2):
                nr = r + step * k
                if _on(nf, nr):
                    m |= 1 << (nr * 8 + nf)
        masks[sq] = m
    return masks


FRONT = (_front_masks(WHITE), _front_masks(BLACK))
SHIELD = (_shield_masks(WHITE), _shield_masks(BLACK))
PASS_MG = (0, 5, 10, 18, 30, 50, 80, 0)
PASS_EG = (0, 10, 20, 35, 60, 100, 160, 0)
ISO_MG, ISO_EG = 10, 15
DBL_MG, DBL_EG = 10, 20

# Castling rights lost when a piece moves from / to a given square.
CASTLE_CLR = [15] * 64
CASTLE_CLR[0] = 15 ^ CW_Q
CASTLE_CLR[7] = 15 ^ CW_K
CASTLE_CLR[4] = 15 ^ (CW_K | CW_Q)
CASTLE_CLR[56] = 15 ^ CB_Q
CASTLE_CLR[63] = 15 ^ CB_K
CASTLE_CLR[60] = 15 ^ (CB_K | CB_Q)

# Late-move reduction table.
LMR = [[0] * 64 for _ in range(64)]
for _d in range(1, 64):
    for _m in range(1, 64):
        LMR[_d][_m] = int(0.75 + math.log(_d) * math.log(_m) / 2.25)


class _Timeout(Exception):
    pass


def _to_tt(s, ply):
    if s > MATE_BOUND:
        return s + ply
    if s < -MATE_BOUND:
        return s - ply
    return s


def _from_tt(s, ply):
    if s > MATE_BOUND:
        return s - ply
    if s < -MATE_BOUND:
        return s + ply
    return s


def _pawn_terms(own, opp, color):
    """(mg, eg) structure score of one side's pawns (bitboards)."""
    mg = eg = 0
    files = [0] * 8
    front = FRONT[color]
    x = own
    while x:
        low = x & -x
        sq = low.bit_length() - 1
        x ^= low
        f = sq & 7
        files[f] += 1
        rank = (sq >> 3) if color == WHITE else 7 - (sq >> 3)
        if not (opp & front[sq]):
            mg += PASS_MG[rank]
            eg += PASS_EG[rank]
        if not (own & ADJ_FILES[f]):
            mg -= ISO_MG
            eg -= ISO_EG
    for n in files:
        if n > 1:
            mg -= DBL_MG * (n - 1)
            eg -= DBL_EG * (n - 1)
    return mg, eg


def _sqname(sq):
    return "abcdefgh"[sq & 7] + str((sq >> 3) + 1)


def _to_move(m):
    out = {"from": _sqname(m & 63), "to": _sqname((m >> 6) & 63)}
    promo = (m >> 12) & 7
    if promo:
        out["promotion"] = "nbrq"[promo - 2]
    return out


@register("claude-haiku-5.5-xhigh-py")
class ClaudeHaiku55XhighPy(Engine):
    def __init__(self, seed=None, depth=None):
        # `depth` is deliberately ignored: the runner and check_engine pass depth=2
        # to every engine that accepts it (a convention for fixed-depth minimax).
        # This engine is iterative deepening bounded by its time budget.
        self.max_depth = MAX_DEPTH
        self.rng = random.Random(seed) if seed is not None else None
        self.time_limit = TIME_LIMIT
        self.node_limit = NODE_LIMIT
        self.tt = [None] * (1 << TT_BITS)
        self.hist = [0] * 8192
        self.killers = [[0, 0] for _ in range(MAX_PLY)]
        self.game_set = set()  # hashes of every position seen at our turns this game
        self.rep = []          # hashes along the current search path
        self.clock = 0         # plies since the last capture or pawn move
        self.prev_sig = None
        self.prev_ply = 0
        self.deadline = 0.0
        self.nodes = 0
        self.last_scored = []
        self._reset_position()

    # ----------------------------------------------------------- position
    def _reset_position(self):
        self.board = [0] * 64
        self.side = WHITE
        self.castle = 0
        self.ep = -1
        self.halfmove = 0
        self.hash = 0
        self.mg = self.eg = self.phase = 0
        self.pw = self.pb = 0
        self.kw = self.kb = -1
        self.cnt = [0] * 13

    def _load(self, fen, turn):
        parts = fen.split()
        self._reset_position()
        b = self.board
        for i, row in enumerate(parts[0].split("/")[:8]):
            r = 7 - i
            f = 0
            for ch in row:
                if ch.isdigit():
                    f += int(ch)
                else:
                    b[r * 8 + f] = CODE[ch]
                    f += 1
        if turn in ("white", "black"):
            side = WHITE if turn == "white" else BLACK
        else:
            side = BLACK if len(parts) > 1 and parts[1] == "b" else WHITE
        # Fields after the side to move are matched by shape, not position:
        # some FEN writers drop an empty castling field entirely.
        rights = "-"
        ep_tok = "-"
        half = 0
        for tok in parts[2:]:
            if tok.isdigit():
                half = int(tok)
                break
            if len(tok) == 2 and tok[0] in "abcdefgh" and tok[1].isdigit():
                ep_tok = tok
            elif tok != "-" and set(tok) <= set("KQkq"):
                rights = tok
        castle = 0
        if "K" in rights:
            castle |= CW_K
        if "Q" in rights:
            castle |= CW_Q
        if "k" in rights:
            castle |= CB_K
        if "q" in rights:
            castle |= CB_Q
        ep = -1
        if ep_tok != "-":
            ep = (int(ep_tok[1]) - 1) * 8 + (ord(ep_tok[0]) - ord("a"))

        h = 0
        mg = eg = phase = 0
        cnt = self.cnt
        pw = pb = 0
        for sq in range(64):
            p = b[sq]
            if not p:
                continue
            cnt[p] += 1
            mg += PMG[p][sq]
            eg += PEG[p][sq]
            phase += PHASE[p]
            h ^= ZP[p][sq]
            if p == PAWN:
                pw |= 1 << sq
            elif p == PAWN + 6:
                pb |= 1 << sq
            elif p == KING:
                self.kw = sq
            elif p == KING + 6:
                self.kb = sq
        h ^= ZCAST[castle]
        if ep >= 0:
            h ^= ZEP[ep]
        if side == BLACK:
            h ^= ZSIDE
        self.side = side
        self.castle = castle
        self.ep = ep
        self.halfmove = half
        self.hash = h
        self.mg, self.eg, self.phase = mg, eg, phase
        self.pw, self.pb = pw, pb

    # ------------------------------------------------------------ attacks
    def _attacked(self, sq, by):
        b = self.board
        base = 6 * by
        for s in PAWN_ATT[1 - by][sq]:
            if b[s] == base + PAWN:
                return True
        for s in KNIGHT_T[sq]:
            if b[s] == base + KNIGHT:
                return True
        for s in KING_T[sq]:
            if b[s] == base + KING:
                return True
        bishop, rook, queen = base + BISHOP, base + ROOK, base + QUEEN
        for d in DIAG_DIRS:
            for s in RAYS[sq][d]:
                p = b[s]
                if p:
                    if p == bishop or p == queen:
                        return True
                    break
        for d in ORTHO_DIRS:
            for s in RAYS[sq][d]:
                p = b[s]
                if p:
                    if p == rook or p == queen:
                        return True
                    break
        return False

    # ---------------------------------------------------------- generation
    def _gen(self, caps_only):
        """Pseudo-legal moves; caps_only yields captures and queen promotions."""
        b = self.board
        side = self.side
        ep = self.ep
        out = []
        add = out.append
        if side == WHITE:
            fwd, start_rank, last_rank = 8, 1, 7
        else:
            fwd, start_rank, last_rank = -8, 6, 0
        for frm in range(64):
            p = b[frm]
            if COLOR[p] != side:
                continue
            t = TYPE[p]
            if t == PAWN:
                to = frm + fwd
                if b[to] == 0:
                    if (to >> 3) == last_rank:
                        add(frm | to << 6 | QUEEN << 12)
                        if not caps_only:
                            add(frm | to << 6 | ROOK << 12)
                            add(frm | to << 6 | BISHOP << 12)
                            add(frm | to << 6 | KNIGHT << 12)
                    elif not caps_only:
                        add(frm | to << 6)
                        if (frm >> 3) == start_rank:
                            to2 = to + fwd
                            if b[to2] == 0:
                                add(frm | to2 << 6)
                f = frm & 7
                for df in (-1, 1):
                    if not 0 <= f + df < 8:
                        continue
                    to = frm + fwd + df
                    tp = b[to]
                    if tp:
                        if COLOR[tp] == side:
                            continue
                        if (to >> 3) == last_rank:
                            add(frm | to << 6 | QUEEN << 12)
                            if not caps_only:
                                add(frm | to << 6 | ROOK << 12)
                                add(frm | to << 6 | BISHOP << 12)
                                add(frm | to << 6 | KNIGHT << 12)
                        else:
                            add(frm | to << 6)
                    elif to == ep:
                        add(frm | to << 6 | EP_FLAG << 15)
            elif t == KNIGHT or t == KING:
                targets = KNIGHT_T[frm] if t == KNIGHT else KING_T[frm]
                for to in targets:
                    tp = b[to]
                    if tp:
                        if COLOR[tp] != side:
                            add(frm | to << 6)
                    elif not caps_only:
                        add(frm | to << 6)
            else:
                if t == BISHOP:
                    dirs = DIAG_DIRS
                elif t == ROOK:
                    dirs = ORTHO_DIRS
                else:
                    dirs = QUEEN_DIRS
                for d in dirs:
                    for to in RAYS[frm][d]:
                        tp = b[to]
                        if tp == 0:
                            if not caps_only:
                                add(frm | to << 6)
                            continue
                        if COLOR[tp] != side:
                            add(frm | to << 6)
                        break
        if not caps_only and self.castle:
            self._gen_castles(add)
        return out

    def _gen_castles(self, add):
        b = self.board
        castle = self.castle
        if self.side == WHITE:
            if b[4] != KING or not (castle & (CW_K | CW_Q)):
                return
            if self._attacked(4, BLACK):
                return
            if (castle & CW_K) and b[7] == ROOK and b[5] == 0 and b[6] == 0:
                if not self._attacked(5, BLACK) and not self._attacked(6, BLACK):
                    add(4 | 6 << 6 | CASTLE_FLAG << 15)
            if (castle & CW_Q) and b[0] == ROOK and b[1] == 0 and b[2] == 0 and b[3] == 0:
                if not self._attacked(3, BLACK) and not self._attacked(2, BLACK):
                    add(4 | 2 << 6 | CASTLE_FLAG << 15)
        else:
            if b[60] != KING + 6 or not (castle & (CB_K | CB_Q)):
                return
            if self._attacked(60, WHITE):
                return
            if (castle & CB_K) and b[63] == ROOK + 6 and b[61] == 0 and b[62] == 0:
                if not self._attacked(61, WHITE) and not self._attacked(62, WHITE):
                    add(60 | 62 << 6 | CASTLE_FLAG << 15)
            if (castle & CB_Q) and b[56] == ROOK + 6 and b[57] == 0 and b[58] == 0 and b[59] == 0:
                if not self._attacked(59, WHITE) and not self._attacked(58, WHITE):
                    add(60 | 58 << 6 | CASTLE_FLAG << 15)

    # ------------------------------------------------------ make / unmake
    def _make(self, m):
        b = self.board
        frm = m & 63
        to = (m >> 6) & 63
        promo = (m >> 12) & 7
        fl = m >> 15
        side = self.side
        p = b[frm]
        t = TYPE[p]
        cnt = self.cnt
        undo_head = (self.castle, self.ep, self.hash, self.halfmove,
                     self.mg, self.eg, self.phase, self.pw, self.pb, self.kw, self.kb)

        h = self.hash ^ ZP[p][frm]
        mg = self.mg - PMG[p][frm]
        eg = self.eg - PEG[p][frm]
        phase = self.phase
        pw, pb = self.pw, self.pb

        b[frm] = 0
        cap = b[to]
        cap_sq = to
        if fl == EP_FLAG:
            cap_sq = to - 8 if side == WHITE else to + 8
            cap = b[cap_sq]
            b[cap_sq] = 0
        if cap:
            h ^= ZP[cap][cap_sq]
            mg -= PMG[cap][cap_sq]
            eg -= PEG[cap][cap_sq]
            phase -= PHASE[cap]
            cnt[cap] -= 1
            if TYPE[cap] == PAWN:
                if side == WHITE:
                    pb &= ~(1 << cap_sq)
                else:
                    pw &= ~(1 << cap_sq)

        np_ = p
        if promo:
            np_ = promo + 6 * side
            phase += PHASE[np_]
        cnt[p] -= 1
        cnt[np_] += 1
        b[to] = np_
        h ^= ZP[np_][to]
        mg += PMG[np_][to]
        eg += PEG[np_][to]

        if t == PAWN:
            if side == WHITE:
                pw ^= 1 << frm
                if not promo:
                    pw |= 1 << to
            else:
                pb ^= 1 << frm
                if not promo:
                    pb |= 1 << to

        if fl == CASTLE_FLAG:
            if to == 6:
                rf, rt = 7, 5
            elif to == 2:
                rf, rt = 0, 3
            elif to == 62:
                rf, rt = 63, 61
            else:
                rf, rt = 56, 59
            rk = b[rf]
            b[rf] = 0
            b[rt] = rk
            h ^= ZP[rk][rf] ^ ZP[rk][rt]
            mg += PMG[rk][rt] - PMG[rk][rf]
            eg += PEG[rk][rt] - PEG[rk][rf]

        kw, kb = self.kw, self.kb
        if t == KING:
            if side == WHITE:
                kw = to
            else:
                kb = to

        old_c = self.castle
        nc = old_c & CASTLE_CLR[frm] & CASTLE_CLR[to]
        if nc != old_c:
            h ^= ZCAST[old_c] ^ ZCAST[nc]
        if self.ep >= 0:
            h ^= ZEP[self.ep]
        new_ep = -1
        if t == PAWN and (to - frm == 16 or frm - to == 16):
            new_ep = (frm + to) >> 1
            h ^= ZEP[new_ep]
        h ^= ZSIDE

        self.side = 1 - side
        self.castle = nc
        self.ep = new_ep
        self.hash = h
        self.mg, self.eg, self.phase = mg, eg, phase
        self.pw, self.pb = pw, pb
        self.kw, self.kb = kw, kb
        self.halfmove = 0 if (t == PAWN or cap) else self.halfmove + 1
        return undo_head + (cap,)

    def _unmake(self, m, u):
        castle, ep, h, half, mg, eg, phase, pw, pb, kw, kb, cap = u
        b = self.board
        frm = m & 63
        to = (m >> 6) & 63
        promo = (m >> 12) & 7
        fl = m >> 15
        side = 1 - self.side
        self.side = side
        np_ = b[to]
        p = PAWN + 6 * side if promo else np_
        cnt = self.cnt
        cnt[np_] -= 1
        cnt[p] += 1
        b[frm] = p
        b[to] = 0
        if cap:
            cnt[cap] += 1
            if fl == EP_FLAG:
                b[to - 8 if side == WHITE else to + 8] = cap
            else:
                b[to] = cap
        if fl == CASTLE_FLAG:
            if to == 6:
                rf, rt = 7, 5
            elif to == 2:
                rf, rt = 0, 3
            elif to == 62:
                rf, rt = 63, 61
            else:
                rf, rt = 56, 59
            rk = b[rt]
            b[rt] = 0
            b[rf] = rk
        self.castle = castle
        self.ep = ep
        self.hash = h
        self.halfmove = half
        self.mg, self.eg, self.phase = mg, eg, phase
        self.pw, self.pb = pw, pb
        self.kw, self.kb = kw, kb

    def _make_null(self):
        u = (self.ep, self.hash, self.halfmove)
        h = self.hash ^ ZSIDE
        if self.ep >= 0:
            h ^= ZEP[self.ep]
        self.ep = -1
        self.hash = h
        self.side = 1 - self.side
        self.halfmove += 1
        return u

    def _unmake_null(self, u):
        self.ep, self.hash, self.halfmove = u
        self.side = 1 - self.side

    def _legal(self):
        side = self.side
        out = []
        for m in self._gen(False):
            u = self._make(m)
            k = self.kw if side == WHITE else self.kb
            if not self._attacked(k, 1 - side):
                out.append(m)
            self._unmake(m, u)
        return out

    def _has_pieces(self, side):
        c = self.cnt
        base = 6 * side
        return c[base + KNIGHT] + c[base + BISHOP] + c[base + ROOK] + c[base + QUEEN] > 0

    def _insufficient(self):
        """Bare kings, lone minor, or bishops all on one colour (verifier rule)."""
        c = self.cnt
        if c[PAWN] or c[PAWN + 6] or c[ROOK] or c[ROOK + 6] or c[QUEEN] or c[QUEEN + 6]:
            return False
        minors = c[KNIGHT] + c[KNIGHT + 6] + c[BISHOP] + c[BISHOP + 6]
        if minors <= 1:
            return True
        if c[KNIGHT] + c[KNIGHT + 6]:
            return False
        colours = set()
        for sq in range(64):
            if self.board[sq] in (BISHOP, BISHOP + 6):
                colours.add(((sq >> 3) + (sq & 7)) & 1)
        return len(colours) <= 1

    # ------------------------------------------------------------ eval
    def evaluate(self):
        """Score from the side to move's point of view (centipawns)."""
        phase = self.phase if self.phase < 24 else 24
        mg = self.mg
        eg = self.eg
        cnt = self.cnt
        if cnt[BISHOP] >= 2:
            mg += 30
            eg += 45
        if cnt[BISHOP + 6] >= 2:
            mg -= 30
            eg -= 45
        pw, pb = self.pw, self.pb
        m1, e1 = _pawn_terms(pw, pb, WHITE)
        m2, e2 = _pawn_terms(pb, pw, BLACK)
        mg += m1 - m2
        eg += e1 - e2
        shield = (pw & SHIELD[WHITE][self.kw]).bit_count() - (pb & SHIELD[BLACK][self.kb]).bit_count()
        mg += 12 * shield
        s = (mg * phase + eg * (24 - phase)) // 24
        if self.side == WHITE:
            return s + TEMPO
        return TEMPO - s

    # ----------------------------------------------------------- ordering
    def _order(self, moves, tt_move, ply):
        b = self.board
        base = self.side * 4096
        hist = self.hist
        k0 = k1 = 0
        if ply < MAX_PLY:
            k0, k1 = self.killers[ply]
        scored = []
        for m in moves:
            if m == tt_move:
                s = 4000000
            else:
                frm = m & 63
                to = (m >> 6) & 63
                promo = (m >> 12) & 7
                cap = b[to]
                if promo:
                    s = 2500000 + MAT_MG[promo] + (MAT_MG[TYPE[cap]] if cap else 0)
                elif cap or (m >> 15) == EP_FLAG:
                    victim = MAT_MG[TYPE[cap]] if cap else MAT_MG[PAWN]
                    s = 2000000 + victim * 16 - MAT_MG[TYPE[b[frm]]]
                elif m == k0:
                    s = 1500000
                elif m == k1:
                    s = 1400000
                else:
                    s = hist[base + frm * 64 + to]
            scored.append((s, m))
        scored.sort(reverse=True)
        return [m for _, m in scored]

    def _reward(self, m, depth, ply, side):
        if ply < MAX_PLY:
            k = self.killers[ply]
            if k[0] != m:
                k[1] = k[0]
                k[0] = m
        idx = side * 4096 + (m & 63) * 64 + ((m >> 6) & 63)
        v = self.hist[idx] + depth * depth
        self.hist[idx] = v if v < 1000000 else 1000000

    # ----------------------------------------------------------- search
    def _out_of_budget(self):
        return self.nodes >= self.node_limit or time.perf_counter() > self.deadline

    def _root(self, order, depth, alpha, beta):
        best = -INF
        best_m = order[0]
        scored = []
        for i, m in enumerate(order):
            u = self._make(m)
            self.rep.append(self.hash)
            exact = True
            if i == 0:
                score = -self._search(depth - 1, -beta, -alpha, 1, True)
            else:
                score = -self._search(depth - 1, -alpha - 1, -alpha, 1, True)
                if alpha < score < beta:
                    score = -self._search(depth - 1, -beta, -alpha, 1, True)
                else:
                    exact = False  # null-window result: only a bound
            self.rep.pop()
            self._unmake(m, u)
            scored.append((score, m, exact))
            if score > best:
                best = score
                best_m = m
                if score > alpha:
                    alpha = score
                    if alpha >= beta:
                        break
        return best, best_m, scored

    def _search(self, depth, alpha, beta, ply, allow_null):
        self.nodes += 1
        if not (self.nodes & 1023) and self._out_of_budget():
            raise _Timeout()
        if self.halfmove >= 100:
            return 0
        key = self.hash
        if key in self.game_set:
            return 0
        rep = self.rep
        n = len(rep)
        lim = self.halfmove
        for i in range(n - 2, max(-1, n - 2 - lim), -1):
            if rep[i] == key:
                return 0
        if self._insufficient():
            return 0
        if ply >= MAX_PLY - 1:
            return self.evaluate()

        side = self.side
        ksq = self.kw if side == WHITE else self.kb
        in_check = self._attacked(ksq, 1 - side)
        if in_check:
            depth += 1
        if depth <= 0:
            return self._qsearch(alpha, beta, ply)

        tt = self.tt
        slot = tt[key & TT_MASK]
        tt_move = 0
        if slot is not None and slot[0] == key:
            tt_move = slot[4]
            if slot[1] >= depth:
                s = _from_tt(slot[2], ply)
                f = slot[3]
                if f == EXACT or (f == LOWER and s >= beta) or (f == UPPER and s <= alpha):
                    return s

        pv = beta - alpha > 1
        static = None
        if not in_check:
            static = self.evaluate()
            if not pv:
                if depth <= 3 and static - 150 * depth >= beta:
                    return static
                if allow_null and depth >= 3 and static >= beta and self._has_pieces(side):
                    r = 2 + depth // 4
                    u = self._make_null()
                    rep.append(self.hash)
                    s = -self._search(depth - 1 - r, -beta, -beta + 1, ply + 1, False)
                    rep.pop()
                    self._unmake_null(u)
                    if s >= beta:
                        return beta if s >= MATE_BOUND else s
        futile = (not pv) and static is not None and depth <= 3 and static + FUT_MARGIN[depth] <= alpha

        b = self.board
        ordered = self._order(self._gen(False), tt_move, ply)
        best = -INF
        best_m = 0
        alpha0 = alpha
        searched = 0
        for m in ordered:
            to = (m >> 6) & 63
            promo = (m >> 12) & 7
            quiet = b[to] == 0 and promo == 0 and (m >> 15) == 0
            if futile and quiet and best > -INF:
                continue
            u = self._make(m)
            mk = self.kw if side == WHITE else self.kb
            if self._attacked(mk, 1 - side):
                self._unmake(m, u)
                continue
            searched += 1
            rep.append(self.hash)
            if searched == 1:
                score = -self._search(depth - 1, -beta, -alpha, ply + 1, True)
            else:
                red = 0
                if quiet and depth >= 3 and searched > 3 and not in_check:
                    red = LMR[min(depth, 63)][min(searched, 63)]
                    ek = self.kb if side == WHITE else self.kw
                    if red and self._attacked(ek, side):
                        red -= 1
                score = -self._search(depth - 1 - red, -alpha - 1, -alpha, ply + 1, True)
                if red and score > alpha:
                    score = -self._search(depth - 1, -alpha - 1, -alpha, ply + 1, True)
                if alpha < score < beta:
                    score = -self._search(depth - 1, -beta, -alpha, ply + 1, True)
            rep.pop()
            self._unmake(m, u)
            if score > best:
                best = score
                best_m = m
                if score > alpha:
                    alpha = score
                    if alpha >= beta:
                        if quiet:
                            self._reward(m, depth, ply, side)
                        break
        if searched == 0:
            return -MATE + ply if in_check else 0

        if best >= beta:
            flag = LOWER
        elif best > alpha0:
            flag = EXACT
        else:
            flag = UPPER
        idx = key & TT_MASK
        old = tt[idx]
        if old is None or old[0] != key or depth >= old[1]:
            tt[idx] = (key, depth, _to_tt(best, ply), flag, best_m)
        return best

    def _qsearch(self, alpha, beta, ply):
        self.nodes += 1
        if not (self.nodes & 1023) and self._out_of_budget():
            raise _Timeout()
        side = self.side
        ksq = self.kw if side == WHITE else self.kb
        in_check = self._attacked(ksq, 1 - side)
        if in_check:
            best = -MATE + ply
            moves = self._gen(False)
            stand = 0
        else:
            stand = self.evaluate()
            if stand >= beta or ply >= MAX_PLY - 1:
                return stand
            if stand > alpha:
                alpha = stand
            best = stand
            moves = self._gen(True)
        b = self.board
        searched = 0
        for m in self._order(moves, 0, ply):
            frm = m & 63
            to = (m >> 6) & 63
            promo = (m >> 12) & 7
            cap = b[to]
            if not in_check and not promo:
                vic = MAT_MG[TYPE[cap]] if cap else (MAT_MG[PAWN] if (m >> 15) == EP_FLAG else 0)
                if stand + vic + 200 <= alpha:
                    continue
                if cap and MAT_MG[TYPE[b[frm]]] > vic and self._attacked(to, 1 - side):
                    continue
            u = self._make(m)
            mk = self.kw if side == WHITE else self.kb
            if self._attacked(mk, 1 - side):
                self._unmake(m, u)
                continue
            searched += 1
            score = -self._qsearch(-beta, -alpha, ply + 1)
            self._unmake(m, u)
            if score > best:
                best = score
                if score > alpha:
                    alpha = score
                    if alpha >= beta:
                        return best
        if in_check and searched == 0:
            return -MATE + ply
        return best

    # ------------------------------------------------------- driver
    def _think(self, root, ply):
        t0 = time.perf_counter()
        self.deadline = t0 + self.time_limit
        self.nodes = 0
        # A fresh table each move: entries from earlier moves were scored without
        # knowing about later repetitions and would hide them (graph history effect).
        self.tt = [None] * (1 << TT_BITS)
        self.killers = [[0, 0] for _ in range(MAX_PLY)]
        self.hist = [v >> 1 for v in self.hist]
        self.rep = []
        order = list(root)
        best_m, best_score = root[0], 0
        scored = []
        last_nodes = 0
        try:
            for depth in range(1, self.max_depth + 1):
                before = self.nodes
                if depth > 1 and self.nodes + 3 * last_nodes > self.node_limit:
                    break
                lo, hi = (best_score - 40, best_score + 40) if depth >= 5 else (-INF, INF)
                while True:
                    score, m, now = self._root(order, depth, lo, hi)
                    if (lo < score < hi) or (lo == -INF and hi == INF):
                        break
                    if score <= lo:
                        lo = -INF
                    if score >= hi:
                        hi = INF
                best_m, best_score, scored = m, score, now
                order = [mv for _, mv, _ in sorted(scored, reverse=True)]
                last_nodes = self.nodes - before
                if best_score >= MATE_BOUND:
                    break
        except _Timeout:
            pass
        finally:
            self.rep = []
        self.last_scored = [(s, m) for s, m, _ in scored]
        if self.rng is not None and ply < 16 and scored:
            # Opening variety: choose among moves whose scores are exact and close
            # to the best. Bounds from null-window searches must not be used here.
            exact = [(s, m) for s, m, ok in scored if ok]
            top = max(s for s, _ in exact)
            cands = [m for s, m in exact if s >= top - 12]
            best_m = self.rng.choice(cands)
        return best_m

    def choose(self, fen, turn, legal_moves, ply):
        self._load(fen, turn)
        if self.kw < 0 or self.kb < 0:
            return {"san": legal_moves[0]}
        # Our own 50-move clock: the FEN's halfmove field is not trusted (some
        # runners send 0). Any capture or pawn move changes the material/pawn
        # signature; otherwise the clock advances by the plies since last call.
        sig = (self.pw, self.pb, tuple(self.cnt))
        if self.prev_sig is None:
            self.clock = self.halfmove
        elif sig != self.prev_sig:
            self.clock = 0
        else:
            self.clock += max(0, ply - self.prev_ply)
        self.prev_sig = sig
        self.prev_ply = ply
        self.halfmove = self.clock
        self.game_set.add(self.hash)
        root = self._legal()
        if not root:
            return {"san": legal_moves[0]}
        if len(root) == 1:
            best = root[0]
        else:
            try:
                best = self._think(root, ply)
            except Exception:  # never forfeit a move to an internal error
                traceback.print_exc(file=sys.stderr)
                best = root[0]
        return _to_move(best)
