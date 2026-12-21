"""gemini-helium-high-py: Pure-Python GM-level bitboard chess engine.

Self-contained single-file engine implementing:
  - 64-bit integer bitboards with precomputed magic sliding attack tables
  - Hybrid mailbox + bitboard board representation with incremental Zobrist
    hashing, pawn hash key, material/PST MG/EG scores, and game phase
  - Tapered evaluation (PeSTO-style MG/EG PSTs, pawn structure + passed pawns
    with pawn hash table, bishop pair, outposts, mobility, rook files/7th rank,
    king safety with pawn shield/storm + attack units, threats, endgame scaling
    & mop-up)
  - Alpha-beta search with iterative deepening, aspiration windows, PVS,
    fixed-size depth/age transposition table, check extensions, null move
    pruning (+ verification), reverse futility pruning, razoring, IIR,
    futility pruning, late move pruning, late move reductions, SEE + delta
    pruning in quiescence, killer/countermove/history/continuation heuristics
  - Deterministic node-budgeted time management with hard wall-clock guard
  - Verified transposition-safe Zobrist opening book
"""

import math
import random
import time

from engines.base import Engine, register

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

MASK64 = 0xFFFFFFFFFFFFFFFF
WHITE = 0
BLACK = 1
EMPTY = -1

# Piece types (0..5)
PAWN = 0
KNIGHT = 1
BISHOP = 2
ROOK = 3
QUEEN = 4
KING = 5

# Colored pieces (0..11)
WP, WN, WB, WR, WQ, WK = 0, 1, 2, 3, 4, 5
BP, BN, BB, BR, BQ, BK = 6, 7, 8, 9, 10, 11

PIECE_TYPE = (0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5)
PIECE_COLOR = (0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1)
PIECE_PHASE = (0, 1, 1, 2, 4, 0, 0, 1, 1, 2, 4, 0)
PT_PHASE = (0, 1, 1, 2, 4, 0)

CHAR_TO_PIECE = {
    "P": WP, "N": WN, "B": WB, "R": WR, "Q": WQ, "K": WK,
    "p": BP, "n": BN, "b": BB, "r": BR, "q": BQ, "k": BK,
}
PIECE_CHARS = "PNBRQKpnbrqk"
PROMO_PT = (0, KNIGHT, BISHOP, ROOK, QUEEN)
PROMO_CHAR = ("", "n", "b", "r", "q")
PROMO_CHAR_U = ("", "N", "B", "R", "Q")
CHAR_TO_PROMO = {"n": 1, "b": 2, "r": 3, "q": 4, "N": 1, "B": 2, "R": 3, "Q": 4}

# Move flags (stored in bits 15..17)
FLAG_NONE = 0
FLAG_DPUSH = 1
FLAG_EP = 2
FLAG_CASTLE_K = 3
FLAG_CASTLE_Q = 4

# Castling bits
CK_W = 1
CQ_W = 2
CK_B = 4
CQ_B = 8

# Castling rights preserved when moving from or capturing on a square
_CASTLE_KEEP = [15] * 64
_CASTLE_KEEP[0] = ~CQ_W & 15   # a1
_CASTLE_KEEP[4] = ~(CK_W | CQ_W) & 15  # e1
_CASTLE_KEEP[7] = ~CK_W & 15   # h1
_CASTLE_KEEP[56] = ~CQ_B & 15  # a8
_CASTLE_KEEP[60] = ~(CK_B | CQ_B) & 15  # e8
_CASTLE_KEEP[63] = ~CK_B & 15  # h8
CASTLE_KEEP = tuple(_CASTLE_KEEP)

# Square names
FILES = "abcdefgh"
RANKS = "12345678"
SQ_NAMES = tuple(FILES[f] + RANKS[r] for r in range(8) for f in range(8))
SQ_INDEX = {name: i for i, name in enumerate(SQ_NAMES)}

# File / rank bitboard masks
FILE_A = 0x0101010101010101
FILE_H = 0x8080808080808080
NOT_FILE_A = MASK64 ^ FILE_A
NOT_FILE_H = MASK64 ^ FILE_H
FILE_MASKS = tuple(FILE_A << f for f in range(8))
RANK_MASKS = tuple(0xFF << (r * 8) for r in range(8))
ADJ_FILE_MASKS = tuple(
    (FILE_MASKS[f - 1] if f > 0 else 0) | (FILE_MASKS[f + 1] if f < 7 else 0)
    for f in range(8)
)
LIGHT_SQUARES = 0x55AA55AA55AA55AA
DARK_SQUARES = MASK64 ^ LIGHT_SQUARES
CENTER_4 = (1 << 27) | (1 << 28) | (1 << 35) | (1 << 36)
EXT_CENTER = 0x00003C3C3C3C0000

INF = 30000
MATE_SCORE = 29000
MATE_BOUND = 28000
MAX_PLY = 96

# Transposition table flags
TT_NONE = 0
TT_EXACT = 1
TT_LOWER = 2
TT_UPPER = 3

# ---------------------------------------------------------------------------
# Precomputed attack tables & magic bitboards
# ---------------------------------------------------------------------------

R_MAGICS = (
    0x1080018494400020, 0x0040002000100044, 0x1080100080200008, 0x2100042100100208,
    0x2200100200200805, 0x2200040200100108, 0x520008810812004c, 0x4200020040a11684,
    0x4080800040008020, 0x2002400050042000, 0x3082001020408a00, 0x1202800800100085,
    0x0041000700100800, 0x0000808004000200, 0x120c000201108408, 0x0022000102208054,
    0xc820208000400080, 0x2010094002200040, 0x0080420012048021, 0x0900808008001000,
    0x0031010010080004, 0x3100808004000200, 0x88108c0010019208, 0x1400020000450c8c,
    0x4000800080204008, 0x4020200040100042, 0x0000401100200105, 0x0050100080800800,
    0x9024080100050010, 0x0007000300080400, 0x0010018400081042, 0x2609000100006082,
    0x0920400020800088, 0x5000201001400040, 0x0a00801000802000, 0x0010030011002008,
    0x0260100801000500, 0x1102000806001034, 0x4000022104000830, 0x10014400b2000041,
    0x0400408001010020, 0x0030004020004000, 0x8000102001010040, 0x0010002411010008,
    0x0406080004008080, 0x4a14000200808004, 0x0400100102040008, 0x808014804512000c,
    0x0400400280042480, 0x200201e110844600, 0x082a401100200100, 0x000340200a001200,
    0x0000080004008080, 0x0101000804000300, 0x0105004402002100, 0x8880105401188a00,
    0x1243062044148001, 0x408020c001018013, 0x900100300a41a001, 0x0020100005002009,
    0x4202000420081002, 0x0882001001040802, 0x0040720cc8051014, 0x0011140100402082,
)
B_MAGICS = (
    0x0020041010810410, 0x400802208c010800, 0x205228820a002402, 0x0202208200009040,
    0x0002021000000000, 0x0821100804034403, 0x00404108a0504010, 0x8000208808903000,
    0x022040100a020270, 0x0104051004145080, 0x0841080a20421041, 0x5141020a06008802,
    0x0002308820209000, 0x0000824110407904, 0x20a2106804100820, 0x02270c884402a000,
    0x020a002008010824, 0x8042048808084090, 0x8101104802440081, 0x0210200104008400,
    0x0026004400940004, 0x2002000100410400, 0x0802800202700204, 0x0401000d24026208,
    0x01a0204a04052400, 0x0001200048080100, 0x100150005800a044, 0x2004080202220040,
    0x4504040000410048, 0x2008302002008401, 0x0001121489009000, 0x2041020000220104,
    0x0421202018090804, 0x4100842000100280, 0x0814004844240402, 0x028a020080680081,
    0x0444080200032008, 0x0002008204010044, 0x21104a2200004128, 0x00082a82a0010110,
    0x040110b004001002, 0x080c150828700a00, 0x0241004050011842, 0x8000014010400a01,
    0x02145c0102125c00, 0x0001040808100481, 0x010801212c100200, 0x014200a502081300,
    0x2404620820281008, 0x0068420804020402, 0x02c0290411040102, 0x0400490884044240,
    0x0024001002120184, 0x020c446888084004, 0x0042040144110001, 0x4a08080084204081,
    0x0841018a00824040, 0x00014d010082a002, 0x0000200200461880, 0x1040202010840410,
    0x2000400230020a10, 0x0120000460041448, 0x0028120401080214, 0x4831200800808c90,
)


def _sliding_atk(sq, occ, dirs):
    r, f = sq >> 3, sq & 7
    m = 0
    for dr, df in dirs:
        rr, ff = r + dr, f + df
        while 0 <= rr < 8 and 0 <= ff < 8:
            b = 1 << (rr * 8 + ff)
            m |= b
            if occ & b:
                break
            rr += dr
            ff += df
    return m


def _build_attack_tables():
    r_dirs = ((1, 0), (-1, 0), (0, 1), (0, -1))
    b_dirs = ((1, 1), (1, -1), (-1, 1), (-1, -1))
    r_masks = []
    r_shifts = []
    r_atks = []
    b_masks = []
    b_shifts = []
    b_atks = []
    knight_atk = []
    king_atk = []
    pawn_atk_w = []
    pawn_atk_b = []
    king_zone_w = []
    king_zone_b = []
    passed_w = []
    passed_b = []
    outpost_w = []
    outpost_b = []
    front_w = []
    front_b = []
    cheb = []

    for sq in range(64):
        r, f = sq >> 3, sq & 7
        # Rook mask
        rm = 0
        for rr in range(r + 1, 7):
            rm |= 1 << (rr * 8 + f)
        for rr in range(r - 1, 0, -1):
            rm |= 1 << (rr * 8 + f)
        for ff in range(f + 1, 7):
            rm |= 1 << (r * 8 + ff)
        for ff in range(f - 1, 0, -1):
            rm |= 1 << (r * 8 + ff)
        bits = rm.bit_count()
        shift = 64 - bits
        mag = R_MAGICS[sq]
        tab = [0] * (1 << bits)
        sub = 0
        while True:
            tab[((sub * mag) & MASK64) >> shift] = _sliding_atk(sq, sub, r_dirs)
            sub = (sub - rm) & rm
            if sub == 0:
                break
        r_masks.append(rm)
        r_shifts.append(shift)
        r_atks.append(tuple(tab))

        # Bishop mask
        bm = 0
        for dr, df in b_dirs:
            rr, ff = r + dr, f + df
            while 0 < rr < 7 and 0 < ff < 7:
                bm |= 1 << (rr * 8 + ff)
                rr += dr
                ff += df
        bits = bm.bit_count()
        shift = 64 - bits
        mag = B_MAGICS[sq]
        tab = [0] * (1 << bits)
        sub = 0
        while True:
            tab[((sub * mag) & MASK64) >> shift] = _sliding_atk(sq, sub, b_dirs)
            sub = (sub - bm) & bm
            if sub == 0:
                break
        b_masks.append(bm)
        b_shifts.append(shift)
        b_atks.append(tuple(tab))

        # Knight
        nm = 0
        for dr, df in ((2, 1), (2, -1), (-2, 1), (-2, -1), (1, 2), (1, -2), (-1, 2), (-1, -2)):
            rr, ff = r + dr, f + df
            if 0 <= rr < 8 and 0 <= ff < 8:
                nm |= 1 << (rr * 8 + ff)
        knight_atk.append(nm)

        # King
        km = 0
        for dr in (-1, 0, 1):
            for df in (-1, 0, 1):
                if dr or df:
                    rr, ff = r + dr, f + df
                    if 0 <= rr < 8 and 0 <= ff < 8:
                        km |= 1 << (rr * 8 + ff)
        king_atk.append(km)

        # Pawn attacks (squares attacked BY a pawn on sq)
        pw = 0
        pb = 0
        if r < 7:
            if f > 0:
                pw |= 1 << ((r + 1) * 8 + f - 1)
            if f < 7:
                pw |= 1 << ((r + 1) * 8 + f + 1)
        if r > 0:
            if f > 0:
                pb |= 1 << ((r - 1) * 8 + f - 1)
            if f < 7:
                pb |= 1 << ((r - 1) * 8 + f + 1)
        pawn_atk_w.append(pw)
        pawn_atk_b.append(pb)

        # King zone (3x3 around king + 1 rank forward)
        kzw = km | (1 << sq)
        kzb = km | (1 << sq)
        if r + 2 < 8:
            for df in (-1, 0, 1):
                if 0 <= f + df < 8:
                    kzw |= 1 << ((r + 2) * 8 + f + df)
        if r - 2 >= 0:
            for df in (-1, 0, 1):
                if 0 <= f + df < 8:
                    kzb |= 1 << ((r - 2) * 8 + f + df)
        king_zone_w.append(kzw)
        king_zone_b.append(kzb)

        # Passed / front / outpost masks
        fw = 0
        fb = 0
        for rr in range(r + 1, 8):
            fw |= 1 << (rr * 8 + f)
        for rr in range(r - 1, -1, -1):
            fb |= 1 << (rr * 8 + f)
        front_w.append(fw)
        front_b.append(fb)
        adj = ADJ_FILE_MASKS[f]
        pw_m = fw
        pb_m = fb
        ow = 0
        ob = 0
        for rr in range(r + 1, 8):
            rmask = RANK_MASKS[rr] & adj
            pw_m |= rmask
            ow |= rmask
        for rr in range(r - 1, -1, -1):
            rmask = RANK_MASKS[rr] & adj
            pb_m |= rmask
            ob |= rmask
        passed_w.append(pw_m)
        passed_b.append(pb_m)
        outpost_w.append(ow)
        outpost_b.append(ob)

        # Chebyshev distances
        cheb.append(tuple(max(abs(r - (s2 >> 3)), abs(f - (s2 & 7))) for s2 in range(64)))

    # Between squares mask (for pins / lines if needed)
    shield_1_w = []
    shield_2_w = []
    storm_1_w = []
    storm_2_w = []
    shield_1_b = []
    shield_2_b = []
    storm_1_b = []
    storm_2_b = []
    shield_files = []
    for f in range(8):
        fm = FILE_MASKS[f] | ADJ_FILE_MASKS[f]
        shield_files.append(fm)
        shield_1_w.append(fm & RANK_MASKS[1])
        shield_2_w.append(fm & RANK_MASKS[2])
        storm_1_w.append(fm & RANK_MASKS[2])
        storm_2_w.append(fm & RANK_MASKS[3])
        shield_1_b.append(fm & RANK_MASKS[6])
        shield_2_b.append(fm & RANK_MASKS[5])
        storm_1_b.append(fm & RANK_MASKS[5])
        storm_2_b.append(fm & RANK_MASKS[4])

    open_lines = []
    for sq in range(64):
        open_lines.append(_sliding_atk(sq, 0, b_dirs) | _sliding_atk(sq, 0, r_dirs))

    return (
        tuple(r_masks), tuple(r_shifts), tuple(r_atks),
        tuple(b_masks), tuple(b_shifts), tuple(b_atks),
        tuple(knight_atk), tuple(king_atk),
        (tuple(pawn_atk_w), tuple(pawn_atk_b)),
        (tuple(king_zone_w), tuple(king_zone_b)),
        (tuple(passed_w), tuple(passed_b)),
        (tuple(outpost_w), tuple(outpost_b)),
        (tuple(front_w), tuple(front_b)),
        tuple(cheb),
        tuple(shield_files),
        tuple(shield_1_w), tuple(shield_2_w), tuple(storm_1_w), tuple(storm_2_w),
        tuple(shield_1_b), tuple(shield_2_b), tuple(storm_1_b), tuple(storm_2_b),
        tuple(open_lines),
    )


(
    R_MASKS, R_SHIFTS, R_ATKS,
    B_MASKS, B_SHIFTS, B_ATKS,
    KNIGHT_ATK, KING_ATK,
    PAWN_ATK,
    KING_ZONE,
    PASSED_MASK,
    OUTPOST_MASK,
    FRONT_MASK,
    CHEB,
    SHIELD_FILES,
    SHIELD_1_W, SHIELD_2_W, STORM_1_W, STORM_2_W,
    SHIELD_1_B, SHIELD_2_B, STORM_1_B, STORM_2_B,
    OPEN_LINES,
) = _build_attack_tables()

# ---------------------------------------------------------------------------
# Zobrist Hashing (deterministic seed)
# ---------------------------------------------------------------------------


def _build_zobrist():
    rng = random.Random(0xC0FFEE42DEADBEEF)
    pieces = tuple(tuple(rng.getrandbits(64) for _ in range(64)) for _ in range(12))
    side = rng.getrandbits(64)
    castle = tuple(rng.getrandbits(64) for _ in range(16))
    ep = tuple(rng.getrandbits(64) for _ in range(8))
    return pieces, side, castle, ep


Z_PIECE, Z_SIDE, Z_CASTLE, Z_EP = _build_zobrist()

# ---------------------------------------------------------------------------
# Tapered Evaluation Tables (PeSTO-style MG & EG values and PSTs)
# Tables are written from White's perspective, rank 8 down to rank 1,
# then flipped into LERF indexing (a1=0 .. h8=63).
# ---------------------------------------------------------------------------

MG_VALUE = (82, 337, 365, 477, 1025, 0)
EG_VALUE = (94, 281, 297, 512, 936, 0)
SEE_VALUE = (100, 320, 330, 500, 950, 20000)

_MG_PAWN = (
      0,   0,   0,   0,   0,   0,  0,   0,
     98, 134,  61,  95,  68, 126, 34, -11,
     -6,   7,  26,  31,  65,  56, 25, -20,
    -14,  13,   6,  21,  23,  12, 17, -23,
    -27,  -2,  -5,  12,  17,   6, 10, -25,
    -26,  -4,  -4, -10,   3,   3, 33, -12,
    -35,  -1, -20, -23, -15,  24, 38, -22,
      0,   0,   0,   0,   0,   0,  0,   0,
)
_EG_PAWN = (
      0,   0,   0,   0,   0,   0,   0,   0,
    178, 173, 158, 134, 147, 132, 165, 187,
     94, 100,  85,  67,  56,  53,  82,  84,
     32,  24,  13,   5,  -2,   4,  17,  17,
     13,   9,  -3,  -7,  -7,  -8,   3,  -1,
      4,   7,  -6,   1,   0,  -5,  -1,  -8,
     13,   8,   8,  10,  13,   0,   2,  -7,
      0,   0,   0,   0,   0,   0,   0,   0,
)
_MG_KNIGHT = (
    -167, -89, -34, -49,  61, -97, -15, -107,
     -73, -41,  72,  36,  23,  62,   7,  -17,
     -47,  60,  37,  65,  84, 129,  73,   44,
      -9,  17,  19,  53,  37,  69,  18,   22,
     -13,   4,  16,  13,  28,  19,  21,   -8,
     -23,  -9,  12,  10,  19,  17,  25,  -16,
     -29, -53, -12,  -3,  -1,  18, -14,  -19,
    -105, -21, -58, -33, -17, -28, -19,  -23,
)
_EG_KNIGHT = (
    -58, -38, -13, -28, -31, -27, -63, -99,
    -25,  -8, -25,  -2,  -9, -25, -24, -52,
    -24, -20,  10,   9,  -1,  -9, -19, -41,
    -17,   3,  22,  22,  22,  11,   8, -18,
    -18,  -6,  16,  25,  16,  17,   4, -18,
    -23,  -3,  -1,  15,  10,  -3, -20, -22,
    -42, -20, -10,  -5,  -2, -20, -23, -44,
    -29, -51, -23, -15, -22, -18, -50, -64,
)
_MG_BISHOP = (
    -29,   4, -82, -37, -25, -42,   7,  -8,
    -26,  16, -18, -13,  30,  59,  18, -47,
    -16,  37,  43,  40,  35,  50,  37,  -2,
     -4,   5,  19,  50,  37,  37,   7,  -2,
     -6,  13,  13,  26,  34,  12,  10,   4,
      0,  15,  15,  15,  14,  27,  18,  10,
      4,  15,  16,   0,   7,  21,  33,   1,
    -33,  -3, -14, -21, -13, -12, -39, -21,
)
_EG_BISHOP = (
    -14, -21, -11,  -8, -7,  -9, -17, -24,
     -8,  -4,   7, -12, -3, -13,  -4, -14,
      2,  -8,   0,  -1, -2,   6,   0,   4,
     -3,   9,  12,   9, 14,  10,   3,   2,
     -6,   3,  13,  19,  7,  10,  -3,  -9,
    -12,  -3,   8,  10, 13,   3,  -7, -15,
    -14, -18,  -7,  -1,  4,  -9, -15, -27,
    -23,  -9, -23,  -5, -9, -16,  -5, -17,
)
_MG_ROOK = (
     32,  42,  32,  51, 63,  9,  31,  43,
     27,  32,  58,  62, 80, 67,  26,  44,
     -5,  19,  26,  36, 17, 45,  61,  16,
    -24, -11,   7,  26, 24, 35,  -8, -20,
    -36, -26, -12,  -1,  9, -7,   6, -23,
    -45, -25, -16, -17,  3,  0,  -5, -33,
    -44, -16, -20,  -9, -1, 11,  -6, -71,
    -19, -13,   1,  17, 16,  7, -37, -26,
)
_EG_ROOK = (
    13, 10, 18, 15, 12,  12,   8,   5,
    11, 13, 13, 11, -3,   3,   8,   3,
     7,  7,  7,  5,  4,  -3,  -5,  -3,
     4,  3, 13,  1,  2,   1,  -1,   2,
     3,  5,  8,  4, -5,  -6,  -8, -11,
    -4,  0, -5, -1, -7, -12,  -8, -16,
    -6, -6,  0,  2, -9,  -9, -11,  -3,
    -9,  2,  3, -1, -5, -13,   4, -20,
)
_MG_QUEEN = (
    -28,   0,  29,  12,  59,  44,  43,  45,
    -24, -39,  -5,   1, -16,  57,  28,  54,
    -13, -17,   7,   8,  29,  56,  47,  57,
    -27, -27, -16, -16,  -1,  17,  -2,   1,
     -9, -26,  -9, -10,  -2,  -4,   3,  -3,
    -14,   2, -11,  -2,  -5,   2,  14,   5,
    -35,  -8,  11,   2,   8,  15,  -3,   1,
     -1, -18,  -9,  10, -15, -25, -31, -50,
)
_EG_QUEEN = (
     -9,  22,  22,  27,  27,  19,  10,  20,
    -17,  20,  32,  41,  58,  25,  30,   0,
    -20,   6,   9,  49,  47,  35,  19,   9,
      3,  22,  24,  45,  57,  40,  57,  36,
    -18,  28,  19,  47,  31,  34,  39,  23,
    -16, -27,  15,   6,   9,  17,  10,   5,
    -22, -23, -30, -16, -16, -23, -36, -32,
    -33, -28, -22, -43,  -5, -32, -20, -41,
)
_MG_KING = (
    -65,  23,  16, -15, -56, -34,   2,  13,
     29,  -1, -20,  -7,  -8,  -4, -38, -29,
     -9,  24,   2, -16, -20,   6,  22, -22,
    -17, -20, -12, -27, -30, -25, -14, -36,
    -49,  -1, -27, -39, -46, -44, -33, -51,
    -14, -14, -22, -46, -44, -30, -15, -27,
      1,   7,  -8, -64, -43, -16,   9,   8,
    -15,  36,  12, -54,   8, -28,  24,  14,
)
_EG_KING = (
    -74, -35, -18, -18, -11,  15,   4, -17,
    -12,  17,  14,  17,  17,  38,  23,  11,
     10,  17,  23,  15,  20,  45,  44,  13,
     -8,  22,  24,  27,  26,  33,  26,   3,
    -18,  -4,  21,  24,  27,  23,   9, -11,
    -19,  -3,  11,  21,  23,  16,   7,  -9,
    -27, -11,   4,  13,  14,   4,  -5, -17,
    -53, -34, -21, -11, -28, -14, -24, -43,
)


def _build_pst():
    mg_raw = (_MG_PAWN, _MG_KNIGHT, _MG_BISHOP, _MG_ROOK, _MG_QUEEN, _MG_KING)
    eg_raw = (_EG_PAWN, _EG_KNIGHT, _EG_BISHOP, _EG_ROOK, _EG_QUEEN, _EG_KING)
    mg_tbl = []
    eg_tbl = []
    # White pieces (0..5): index r*8+f gets raw[(7-r)*8+f]
    for pt in range(6):
        mg_tbl.append(tuple(MG_VALUE[pt] + mg_raw[pt][(7 - (sq >> 3)) * 8 + (sq & 7)] for sq in range(64)))
        eg_tbl.append(tuple(EG_VALUE[pt] + eg_raw[pt][(7 - (sq >> 3)) * 8 + (sq & 7)] for sq in range(64)))
    # Black pieces (6..11): mirrored vertically (r*8+f gets raw[r*8+f])
    for pt in range(6):
        mg_tbl.append(tuple(MG_VALUE[pt] + mg_raw[pt][(sq >> 3) * 8 + (sq & 7)] for sq in range(64)))
        eg_tbl.append(tuple(EG_VALUE[pt] + eg_raw[pt][(sq >> 3) * 8 + (sq & 7)] for sq in range(64)))
    return tuple(mg_tbl), tuple(eg_tbl)


MG_PST, EG_PST = _build_pst()

# Evaluation bonus tables
PASSED_MG = (0, 5, 10, 20, 38, 65, 110, 0)
PASSED_EG = (0, 12, 22, 40, 72, 120, 195, 0)
MOB_N_MG = (-24, -14, -6, 0, 5, 10, 14, 17, 19)
MOB_N_EG = (-20, -10, -3, 1, 5, 8, 11, 13, 15)
MOB_B_MG = (-28, -16, -6, 2, 9, 15, 20, 24, 27, 30, 32, 34, 35, 36)
MOB_B_EG = (-26, -14, -5, 3, 10, 16, 21, 25, 28, 31, 33, 35, 36, 37)
MOB_R_MG = (-18, -12, -6, -2, 2, 5, 8, 11, 14, 17, 19, 21, 23, 24, 25)
MOB_R_EG = (-24, -16, -8, -2, 4, 9, 14, 18, 22, 26, 29, 32, 34, 36, 37)
MOB_Q_MG = tuple(int((i - 8) * 1.5) for i in range(28))
MOB_Q_EG = tuple(int((i - 8) * 2.2) for i in range(28))

SAFETY_TABLE = tuple(
    min(500, int(i * i * 0.42)) if i >= 3 else i
    for i in range(100)
)

# LMR precomputed table: LMR[depth][move_index]
LMR_TABLE = tuple(
    tuple(
        0 if (d < 2 or m < 2) else int(0.6 + math.log(d) * math.log(m) / 2.25)
        for m in range(64)
    )
    for d in range(64)
)

# Center distance for endgame mop-up
CENTER_MANHATTAN = tuple(
    min(sq & 7, 7 - (sq & 7)) + min(sq >> 3, 7 - (sq >> 3))
    for sq in range(64)
)
EDGE_DIST = tuple(
    (3 - min(sq & 7, 7 - (sq & 7))) + (3 - min(sq >> 3, 7 - (sq >> 3)))
    for sq in range(64)
)

# ---------------------------------------------------------------------------
# Fast Engine Position & Search
# ---------------------------------------------------------------------------

TT_BITS = 18
TT_SIZE = 1 << TT_BITS
TT_MASK = TT_SIZE - 1

PHT_BITS = 14
PHT_SIZE = 1 << PHT_BITS
PHT_MASK = PHT_SIZE - 1

EHT_BITS = 16
EHT_SIZE = 1 << EHT_BITS
EHT_MASK = EHT_SIZE - 1


class _BoardState:
    """Fast mutable chess position with incremental Zobrist, pawn key, and PeSTO eval."""

    __slots__ = (
        "board", "bb", "occ_w", "occ_b", "occ", "king_sq",
        "turn", "castling", "ep", "halfmove",
        "key", "pkey", "mg_w", "eg_w", "mg_b", "eg_b", "phase",
        "undo_stack", "key_stack",
    )

    def __init__(self):
        self.board = [EMPTY] * 64
        self.bb = [0] * 12
        self.occ_w = 0
        self.occ_b = 0
        self.occ = 0
        self.king_sq = [4, 60]
        self.turn = WHITE
        self.castling = 15
        self.ep = -1
        self.halfmove = 0
        self.key = 0
        self.pkey = 0
        self.mg_w = 0
        self.eg_w = 0
        self.mg_b = 0
        self.eg_b = 0
        self.phase = 0
        self.undo_stack = []
        self.key_stack = []

    def load_fen(self, fen, turn_override=None):
        parts = fen.split()
        board = [EMPTY] * 64
        bb = [0] * 12
        occ_w = 0
        occ_b = 0
        key = 0
        pkey = 0
        mg_w = eg_w = mg_b = eg_b = phase = 0
        king_sq = [0, 0]

        rows = parts[0].split("/")
        for r_idx, row in enumerate(rows):
            r = 7 - r_idx
            f = 0
            for ch in row:
                if ch.isdigit():
                    f += int(ch)
                else:
                    sq = (r << 3) | f
                    p = CHAR_TO_PIECE[ch]
                    bit = 1 << sq
                    board[sq] = p
                    bb[p] |= bit
                    if p < 6:
                        occ_w |= bit
                        mg_w += MG_PST[p][sq]
                        eg_w += EG_PST[p][sq]
                        if p == WK:
                            king_sq[0] = sq
                        elif p == WP:
                            pkey ^= Z_PIECE[WP][sq]
                    else:
                        occ_b |= bit
                        mg_b += MG_PST[p][sq]
                        eg_b += EG_PST[p][sq]
                        if p == BK:
                            king_sq[1] = sq
                        elif p == BP:
                            pkey ^= Z_PIECE[BP][sq]
                    phase += PIECE_PHASE[p]
                    key ^= Z_PIECE[p][sq]
                    f += 1

        if turn_override is not None:
            turn = WHITE if turn_override == "white" else BLACK
        elif len(parts) > 1:
            t = parts[1].lower()
            turn = WHITE if (t == "w" or t == "white") else BLACK
        else:
            turn = WHITE
        if turn == BLACK:
            key ^= Z_SIDE

        castling = 0
        if len(parts) > 2 and parts[2] != "-":
            cstr = parts[2]
            if "K" in cstr:
                castling |= CK_W
            if "Q" in cstr:
                castling |= CQ_W
            if "k" in cstr:
                castling |= CK_B
            if "q" in cstr:
                castling |= CQ_B
        key ^= Z_CASTLE[castling]

        ep = -1
        if len(parts) > 3 and parts[3] != "-":
            ep = SQ_INDEX.get(parts[3], -1)
            if ep != -1:
                key ^= Z_EP[ep & 7]

        halfmove = 0
        if len(parts) > 4:
            try:
                halfmove = int(parts[4])
            except ValueError:
                halfmove = 0

        self.board = board
        self.bb = bb
        self.occ_w = occ_w
        self.occ_b = occ_b
        self.occ = occ_w | occ_b
        self.king_sq = king_sq
        self.turn = turn
        self.castling = castling
        self.ep = ep
        self.halfmove = halfmove
        self.key = key
        self.pkey = pkey
        self.mg_w = mg_w
        self.eg_w = eg_w
        self.mg_b = mg_b
        self.eg_b = eg_b
        self.phase = phase
        self.undo_stack.clear()
        self.key_stack = [key]

    def is_attacked(self, sq, by_side):
        occ = self.occ
        bb = self.bb
        if by_side == WHITE:
            if PAWN_ATK[BLACK][sq] & bb[WP]:
                return True
            if KNIGHT_ATK[sq] & bb[WN]:
                return True
            if KING_ATK[sq] & bb[WK]:
                return True
            bq = bb[WB] | bb[WQ]
            if bq and (B_ATKS[sq][((occ & B_MASKS[sq]) * B_MAGICS[sq] & MASK64) >> B_SHIFTS[sq]] & bq):
                return True
            rq = bb[WR] | bb[WQ]
            if rq and (R_ATKS[sq][((occ & R_MASKS[sq]) * R_MAGICS[sq] & MASK64) >> R_SHIFTS[sq]] & rq):
                return True
            return False
        else:
            if PAWN_ATK[WHITE][sq] & bb[BP]:
                return True
            if KNIGHT_ATK[sq] & bb[BN]:
                return True
            if KING_ATK[sq] & bb[BK]:
                return True
            bq = bb[BB] | bb[BQ]
            if bq and (B_ATKS[sq][((occ & B_MASKS[sq]) * B_MAGICS[sq] & MASK64) >> B_SHIFTS[sq]] & bq):
                return True
            rq = bb[BR] | bb[BQ]
            if rq and (R_ATKS[sq][((occ & R_MASKS[sq]) * R_MAGICS[sq] & MASK64) >> R_SHIFTS[sq]] & rq):
                return True
            return False

    def in_check(self, side=None):
        if side is None:
            side = self.turn
        return self.is_attacked(self.king_sq[side], side ^ 1)

    def make_move(self, mv):
        frm = mv & 63
        to = (mv >> 6) & 63
        promo = (mv >> 12) & 7
        flag = (mv >> 15) & 7

        board = self.board
        bb = self.bb
        side = self.turn
        p = board[frm]
        cap = board[to]
        castling = self.castling
        ep = self.ep
        key = self.key
        pkey = self.pkey
        mg_w = self.mg_w
        eg_w = self.eg_w
        mg_b = self.mg_b
        eg_b = self.eg_b
        phase = self.phase

        self.undo_stack.append((cap, castling, ep, self.halfmove, key, pkey, mg_w, eg_w, mg_b, eg_b, phase))

        # Remove old ep & castling hash
        if ep != -1:
            key ^= Z_EP[ep & 7]
        key ^= Z_CASTLE[castling]
        ep = -1

        fbit = 1 << frm
        tbit = 1 << to
        ftbit = fbit | tbit

        board[frm] = EMPTY
        bb[p] ^= ftbit
        key ^= Z_PIECE[p][frm] ^ Z_PIECE[p][to]

        if side == WHITE:
            self.occ_w ^= ftbit
            mg_w += MG_PST[p][to] - MG_PST[p][frm]
            eg_w += EG_PST[p][to] - EG_PST[p][frm]
            if p == WP:
                pkey ^= Z_PIECE[WP][frm] ^ Z_PIECE[WP][to]
                self.halfmove = 0
            elif p == WK:
                self.king_sq[0] = to
                self.halfmove += 1
            else:
                self.halfmove += 1

            if cap != EMPTY:
                self.halfmove = 0
                bb[cap] ^= tbit
                self.occ_b ^= tbit
                key ^= Z_PIECE[cap][to]
                mg_b -= MG_PST[cap][to]
                eg_b -= EG_PST[cap][to]
                phase -= PIECE_PHASE[cap]
                if cap == BP:
                    pkey ^= Z_PIECE[BP][to]

            if promo:
                np = promo  # 1..4 == WN..WQ
                bb[WP] ^= tbit
                bb[np] ^= tbit
                board[to] = np
                key ^= Z_PIECE[WP][to] ^ Z_PIECE[np][to]
                pkey ^= Z_PIECE[WP][to]
                mg_w += MG_PST[np][to] - MG_PST[WP][to]
                eg_w += EG_PST[np][to] - EG_PST[WP][to]
                phase += PIECE_PHASE[np]
            else:
                board[to] = p

            if flag:
                if flag == FLAG_DPUSH:
                    ep = frm + 8
                    key ^= Z_EP[ep & 7]
                elif flag == FLAG_EP:
                    csq = to - 8
                    cbit = 1 << csq
                    board[csq] = EMPTY
                    bb[BP] ^= cbit
                    self.occ_b ^= cbit
                    key ^= Z_PIECE[BP][csq]
                    pkey ^= Z_PIECE[BP][csq]
                    mg_b -= MG_PST[BP][csq]
                    eg_b -= EG_PST[BP][csq]
                    self.halfmove = 0
                elif flag == FLAG_CASTLE_K:
                    rbit = (1 << 7) | (1 << 5)
                    board[7] = EMPTY
                    board[5] = WR
                    bb[WR] ^= rbit
                    self.occ_w ^= rbit
                    key ^= Z_PIECE[WR][7] ^ Z_PIECE[WR][5]
                    mg_w += MG_PST[WR][5] - MG_PST[WR][7]
                    eg_w += EG_PST[WR][5] - EG_PST[WR][7]
                elif flag == FLAG_CASTLE_Q:
                    rbit = (1 << 0) | (1 << 3)
                    board[0] = EMPTY
                    board[3] = WR
                    bb[WR] ^= rbit
                    self.occ_w ^= rbit
                    key ^= Z_PIECE[WR][0] ^ Z_PIECE[WR][3]
                    mg_w += MG_PST[WR][3] - MG_PST[WR][0]
                    eg_w += EG_PST[WR][3] - EG_PST[WR][0]
        else:
            self.occ_b ^= ftbit
            mg_b += MG_PST[p][to] - MG_PST[p][frm]
            eg_b += EG_PST[p][to] - EG_PST[p][frm]
            if p == BP:
                pkey ^= Z_PIECE[BP][frm] ^ Z_PIECE[BP][to]
                self.halfmove = 0
            elif p == BK:
                self.king_sq[1] = to
                self.halfmove += 1
            else:
                self.halfmove += 1

            if cap != EMPTY:
                self.halfmove = 0
                bb[cap] ^= tbit
                self.occ_w ^= tbit
                key ^= Z_PIECE[cap][to]
                mg_w -= MG_PST[cap][to]
                eg_w -= EG_PST[cap][to]
                phase -= PIECE_PHASE[cap]
                if cap == WP:
                    pkey ^= Z_PIECE[WP][to]

            if promo:
                np = 6 + promo  # 7..10 == BN..BQ
                bb[BP] ^= tbit
                bb[np] ^= tbit
                board[to] = np
                key ^= Z_PIECE[BP][to] ^ Z_PIECE[np][to]
                pkey ^= Z_PIECE[BP][to]
                mg_b += MG_PST[np][to] - MG_PST[BP][to]
                eg_b += EG_PST[np][to] - EG_PST[BP][to]
                phase += PIECE_PHASE[np]
            else:
                board[to] = p

            if flag:
                if flag == FLAG_DPUSH:
                    ep = frm - 8
                    key ^= Z_EP[ep & 7]
                elif flag == FLAG_EP:
                    csq = to + 8
                    cbit = 1 << csq
                    board[csq] = EMPTY
                    bb[WP] ^= cbit
                    self.occ_w ^= cbit
                    key ^= Z_PIECE[WP][csq]
                    pkey ^= Z_PIECE[WP][csq]
                    mg_w -= MG_PST[WP][csq]
                    eg_w -= EG_PST[WP][csq]
                    self.halfmove = 0
                elif flag == FLAG_CASTLE_K:
                    rbit = (1 << 63) | (1 << 61)
                    board[63] = EMPTY
                    board[61] = BR
                    bb[BR] ^= rbit
                    self.occ_b ^= rbit
                    key ^= Z_PIECE[BR][63] ^ Z_PIECE[BR][61]
                    mg_b += MG_PST[BR][61] - MG_PST[BR][63]
                    eg_b += EG_PST[BR][61] - EG_PST[BR][63]
                elif flag == FLAG_CASTLE_Q:
                    rbit = (1 << 56) | (1 << 59)
                    board[56] = EMPTY
                    board[59] = BR
                    bb[BR] ^= rbit
                    self.occ_b ^= rbit
                    key ^= Z_PIECE[BR][56] ^ Z_PIECE[BR][59]
                    mg_b += MG_PST[BR][59] - MG_PST[BR][56]
                    eg_b += EG_PST[BR][59] - EG_PST[BR][56]

        castling &= CASTLE_KEEP[frm] & CASTLE_KEEP[to]
        key ^= Z_CASTLE[castling] ^ Z_SIDE

        self.occ = self.occ_w | self.occ_b
        self.turn = side ^ 1
        self.castling = castling
        self.ep = ep
        self.key = key
        self.pkey = pkey
        self.mg_w = mg_w
        self.eg_w = eg_w
        self.mg_b = mg_b
        self.eg_b = eg_b
        self.phase = phase

        if self.is_attacked(self.king_sq[side], side ^ 1):
            self.unmake_move_raw(mv)
            return False
        self.key_stack.append(key)
        return True

    def unmake_move_raw(self, mv):
        """Unmake move without popping key_stack (used when rolling back illegal)."""
        frm = mv & 63
        to = (mv >> 6) & 63
        promo = (mv >> 12) & 7
        flag = (mv >> 15) & 7

        cap, castling, ep, hm, key, pkey, mg_w, eg_w, mg_b, eg_b, phase = self.undo_stack.pop()
        board = self.board
        bb = self.bb
        side = self.turn ^ 1
        self.turn = side
        self.castling = castling
        self.ep = ep
        self.halfmove = hm
        self.key = key
        self.pkey = pkey
        self.mg_w = mg_w
        self.eg_w = eg_w
        self.mg_b = mg_b
        self.eg_b = eg_b
        self.phase = phase

        fbit = 1 << frm
        tbit = 1 << to
        ftbit = fbit | tbit

        if side == WHITE:
            if promo:
                np = promo
                bb[np] ^= tbit
                bb[WP] ^= fbit
                board[frm] = WP
            else:
                p = board[to]
                bb[p] ^= ftbit
                board[frm] = p
                if p == WK:
                    self.king_sq[0] = frm
            self.occ_w ^= ftbit
            board[to] = cap
            if cap != EMPTY:
                bb[cap] ^= tbit
                self.occ_b ^= tbit
            if flag >= FLAG_EP:
                if flag == FLAG_EP:
                    csq = to - 8
                    cbit = 1 << csq
                    board[csq] = BP
                    bb[BP] ^= cbit
                    self.occ_b ^= cbit
                elif flag == FLAG_CASTLE_K:
                    rbit = (1 << 7) | (1 << 5)
                    board[5] = EMPTY
                    board[7] = WR
                    bb[WR] ^= rbit
                    self.occ_w ^= rbit
                else:  # FLAG_CASTLE_Q
                    rbit = (1 << 0) | (1 << 3)
                    board[3] = EMPTY
                    board[0] = WR
                    bb[WR] ^= rbit
                    self.occ_w ^= rbit
        else:
            if promo:
                np = 6 + promo
                bb[np] ^= tbit
                bb[BP] ^= fbit
                board[frm] = BP
            else:
                p = board[to]
                bb[p] ^= ftbit
                board[frm] = p
                if p == BK:
                    self.king_sq[1] = frm
            self.occ_b ^= ftbit
            board[to] = cap
            if cap != EMPTY:
                bb[cap] ^= tbit
                self.occ_w ^= tbit
            if flag >= FLAG_EP:
                if flag == FLAG_EP:
                    csq = to + 8
                    cbit = 1 << csq
                    board[csq] = WP
                    bb[WP] ^= cbit
                    self.occ_w ^= cbit
                elif flag == FLAG_CASTLE_K:
                    rbit = (1 << 63) | (1 << 61)
                    board[61] = EMPTY
                    board[63] = BR
                    bb[BR] ^= rbit
                    self.occ_b ^= rbit
                else:  # FLAG_CASTLE_Q
                    rbit = (1 << 56) | (1 << 59)
                    board[59] = EMPTY
                    board[56] = BR
                    bb[BR] ^= rbit
                    self.occ_b ^= rbit

        self.occ = self.occ_w | self.occ_b

    def unmake_move(self, mv):
        self.key_stack.pop()
        self.unmake_move_raw(mv)

    def make_null(self):
        ep = self.ep
        key = self.key
        self.undo_stack.append((EMPTY, self.castling, ep, self.halfmove, key, self.pkey,
                                self.mg_w, self.eg_w, self.mg_b, self.eg_b, self.phase))
        if ep != -1:
            key ^= Z_EP[ep & 7]
            self.ep = -1
        key ^= Z_SIDE
        self.key = key
        self.turn ^= 1
        self.halfmove += 1
        self.key_stack.append(key)

    def unmake_null(self):
        self.key_stack.pop()
        _, self.castling, self.ep, self.halfmove, self.key, self.pkey, \
            self.mg_w, self.eg_w, self.mg_b, self.eg_b, self.phase = self.undo_stack.pop()
        self.turn ^= 1

    def gen_moves(self, captures_only=False):
        """Generate pseudo-legal moves as 18-bit ints."""
        moves = []
        append = moves.append
        bb = self.bb
        occ = self.occ
        side = self.turn

        if side == WHITE:
            own = self.occ_w
            them = self.occ_b
            empty = ~occ & MASK64
            target_mask = them if captures_only else (~own & MASK64)

            # Pawns
            pawns = bb[WP]
            if captures_only:
                # Promotions (push)
                pp = (pawns & 0x00FF000000000000) << 8 & empty
                while pp:
                    lsb = pp & -pp
                    to = lsb.bit_length() - 1
                    frm = to - 8
                    base = frm | (to << 6)
                    append(base | 16384)  # Q
                    append(base | 12288)  # R
                    append(base | 8192)   # B
                    append(base | 4096)   # N
                    pp ^= lsb
            else:
                p1 = (pawns << 8) & empty
                # Non-promo single pushes
                np1 = p1 & 0x00FFFFFFFFFFFFFF
                while np1:
                    lsb = np1 & -np1
                    to = lsb.bit_length() - 1
                    append((to - 8) | (to << 6))
                    np1 ^= lsb
                # Double pushes
                p2 = ((p1 & 0x0000000000FF0000) << 8) & empty
                while p2:
                    lsb = p2 & -p2
                    to = lsb.bit_length() - 1
                    append((to - 16) | (to << 6) | 32768)  # FLAG_DPUSH = 1 << 15
                    p2 ^= lsb
                # Promo pushes
                pp = p1 & 0xFF00000000000000
                while pp:
                    lsb = pp & -pp
                    to = lsb.bit_length() - 1
                    base = (to - 8) | (to << 6)
                    append(base | 16384)
                    append(base | 12288)
                    append(base | 8192)
                    append(base | 4096)
                    pp ^= lsb

            # Pawn captures left (<< 7) and right (<< 9)
            cl = ((pawns & NOT_FILE_A) << 7) & them
            cr = ((pawns & NOT_FILE_H) << 9) & them
            cl_np = cl & 0x00FFFFFFFFFFFFFF
            while cl_np:
                lsb = cl_np & -cl_np
                to = lsb.bit_length() - 1
                append((to - 7) | (to << 6))
                cl_np ^= lsb
            cl_pr = cl & 0xFF00000000000000
            while cl_pr:
                lsb = cl_pr & -cl_pr
                to = lsb.bit_length() - 1
                base = (to - 7) | (to << 6)
                append(base | 16384)
                append(base | 12288)
                append(base | 8192)
                append(base | 4096)
                cl_pr ^= lsb
            cr_np = cr & 0x00FFFFFFFFFFFFFF
            while cr_np:
                lsb = cr_np & -cr_np
                to = lsb.bit_length() - 1
                append((to - 9) | (to << 6))
                cr_np ^= lsb
            cr_pr = cr & 0xFF00000000000000
            while cr_pr:
                lsb = cr_pr & -cr_pr
                to = lsb.bit_length() - 1
                base = (to - 9) | (to << 6)
                append(base | 16384)
                append(base | 12288)
                append(base | 8192)
                append(base | 4096)
                cr_pr ^= lsb

            # En passant
            ep = self.ep
            if ep != -1:
                ep_atk = PAWN_ATK[BLACK][ep] & pawns
                while ep_atk:
                    lsb = ep_atk & -ep_atk
                    frm = lsb.bit_length() - 1
                    append(frm | (ep << 6) | 65536)  # FLAG_EP = 2 << 15
                    ep_atk ^= lsb

            # Knights
            m = bb[WN]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = KNIGHT_ATK[frm] & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            # Bishops
            m = bb[WB]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = B_ATKS[frm][((occ & B_MASKS[frm]) * B_MAGICS[frm] & MASK64) >> B_SHIFTS[frm]] & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            # Rooks
            m = bb[WR]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = R_ATKS[frm][((occ & R_MASKS[frm]) * R_MAGICS[frm] & MASK64) >> R_SHIFTS[frm]] & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            # Queens
            m = bb[WQ]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = (
                    B_ATKS[frm][((occ & B_MASKS[frm]) * B_MAGICS[frm] & MASK64) >> B_SHIFTS[frm]]
                    | R_ATKS[frm][((occ & R_MASKS[frm]) * R_MAGICS[frm] & MASK64) >> R_SHIFTS[frm]]
                ) & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            # King
            ksq = self.king_sq[0]
            atk = KING_ATK[ksq] & target_mask
            while atk:
                b = atk & -atk
                append(ksq | ((b.bit_length() - 1) << 6))
                atk ^= b

            if not captures_only:
                castling = self.castling
                if castling & (CK_W | CQ_W) and ksq == 4 and not self.is_attacked(4, BLACK):
                    if (castling & CK_W) and not (occ & 0x60) and self.board[7] == WR:
                        if not self.is_attacked(5, BLACK) and not self.is_attacked(6, BLACK):
                            append(4 | (6 << 6) | 98304)  # FLAG_CASTLE_K = 3 << 15
                    if (castling & CQ_W) and not (occ & 0x0E) and self.board[0] == WR:
                        if not self.is_attacked(3, BLACK) and not self.is_attacked(2, BLACK):
                            append(4 | (2 << 6) | 131072)  # FLAG_CASTLE_Q = 4 << 15
        else:
            own = self.occ_b
            them = self.occ_w
            empty = ~occ & MASK64
            target_mask = them if captures_only else (~own & MASK64)

            pawns = bb[BP]
            if captures_only:
                pp = ((pawns & 0x000000000000FF00) >> 8) & empty
                while pp:
                    lsb = pp & -pp
                    to = lsb.bit_length() - 1
                    base = (to + 8) | (to << 6)
                    append(base | 16384)
                    append(base | 12288)
                    append(base | 8192)
                    append(base | 4096)
                    pp ^= lsb
            else:
                p1 = (pawns >> 8) & empty
                np1 = p1 & 0xFFFFFFFFFFFFFF00
                while np1:
                    lsb = np1 & -np1
                    to = lsb.bit_length() - 1
                    append((to + 8) | (to << 6))
                    np1 ^= lsb
                p2 = ((p1 & 0x0000FF0000000000) >> 8) & empty
                while p2:
                    lsb = p2 & -p2
                    to = lsb.bit_length() - 1
                    append((to + 16) | (to << 6) | 32768)
                    p2 ^= lsb
                pp = p1 & 0xFF
                while pp:
                    lsb = pp & -pp
                    to = lsb.bit_length() - 1
                    base = (to + 8) | (to << 6)
                    append(base | 16384)
                    append(base | 12288)
                    append(base | 8192)
                    append(base | 4096)
                    pp ^= lsb

            cl = ((pawns & NOT_FILE_A) >> 9) & them
            cr = ((pawns & NOT_FILE_H) >> 7) & them
            cl_np = cl & 0xFFFFFFFFFFFFFF00
            while cl_np:
                lsb = cl_np & -cl_np
                to = lsb.bit_length() - 1
                append((to + 9) | (to << 6))
                cl_np ^= lsb
            cl_pr = cl & 0xFF
            while cl_pr:
                lsb = cl_pr & -cl_pr
                to = lsb.bit_length() - 1
                base = (to + 9) | (to << 6)
                append(base | 16384)
                append(base | 12288)
                append(base | 8192)
                append(base | 4096)
                cl_pr ^= lsb
            cr_np = cr & 0xFFFFFFFFFFFFFF00
            while cr_np:
                lsb = cr_np & -cr_np
                to = lsb.bit_length() - 1
                append((to + 7) | (to << 6))
                cr_np ^= lsb
            cr_pr = cr & 0xFF
            while cr_pr:
                lsb = cr_pr & -cr_pr
                to = lsb.bit_length() - 1
                base = (to + 7) | (to << 6)
                append(base | 16384)
                append(base | 12288)
                append(base | 8192)
                append(base | 4096)
                cr_pr ^= lsb

            ep = self.ep
            if ep != -1:
                ep_atk = PAWN_ATK[WHITE][ep] & pawns
                while ep_atk:
                    lsb = ep_atk & -ep_atk
                    frm = lsb.bit_length() - 1
                    append(frm | (ep << 6) | 65536)
                    ep_atk ^= lsb

            m = bb[BN]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = KNIGHT_ATK[frm] & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            m = bb[BB]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = B_ATKS[frm][((occ & B_MASKS[frm]) * B_MAGICS[frm] & MASK64) >> B_SHIFTS[frm]] & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            m = bb[BR]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = R_ATKS[frm][((occ & R_MASKS[frm]) * R_MAGICS[frm] & MASK64) >> R_SHIFTS[frm]] & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            m = bb[BQ]
            while m:
                lsb = m & -m
                frm = lsb.bit_length() - 1
                atk = (
                    B_ATKS[frm][((occ & B_MASKS[frm]) * B_MAGICS[frm] & MASK64) >> B_SHIFTS[frm]]
                    | R_ATKS[frm][((occ & R_MASKS[frm]) * R_MAGICS[frm] & MASK64) >> R_SHIFTS[frm]]
                ) & target_mask
                while atk:
                    b = atk & -atk
                    append(frm | ((b.bit_length() - 1) << 6))
                    atk ^= b
                m ^= lsb

            ksq = self.king_sq[1]
            atk = KING_ATK[ksq] & target_mask
            while atk:
                b = atk & -atk
                append(ksq | ((b.bit_length() - 1) << 6))
                atk ^= b

            if not captures_only:
                castling = self.castling
                if castling & (CK_B | CQ_B) and ksq == 60 and not self.is_attacked(60, WHITE):
                    if (castling & CK_B) and not (occ & 0x6000000000000000) and self.board[63] == BR:
                        if not self.is_attacked(61, WHITE) and not self.is_attacked(62, WHITE):
                            append(60 | (62 << 6) | 98304)
                    if (castling & CQ_B) and not (occ & 0x0E00000000000000) and self.board[56] == BR:
                        if not self.is_attacked(59, WHITE) and not self.is_attacked(58, WHITE):
                            append(60 | (58 << 6) | 131072)

        return moves

    def legal_moves(self):
        out = []
        for mv in self.gen_moves(False):
            if self.make_move(mv):
                out.append(mv)
                self.unmake_move(mv)
        return out

    def attackers_to(self, sq, occ):
        bb = self.bb
        b_atk = B_ATKS[sq][((occ & B_MASKS[sq]) * B_MAGICS[sq] & MASK64) >> B_SHIFTS[sq]]
        r_atk = R_ATKS[sq][((occ & R_MASKS[sq]) * R_MAGICS[sq] & MASK64) >> R_SHIFTS[sq]]
        return (
            (PAWN_ATK[BLACK][sq] & bb[WP])
            | (PAWN_ATK[WHITE][sq] & bb[BP])
            | (KNIGHT_ATK[sq] & (bb[WN] | bb[BN]))
            | (KING_ATK[sq] & (bb[WK] | bb[BK]))
            | (b_atk & (bb[WB] | bb[WQ] | bb[BB] | bb[BQ]))
            | (r_atk & (bb[WR] | bb[WQ] | bb[BR] | bb[BQ]))
        ) & occ

    def see_ge(self, mv, threshold=0):
        """Fast check whether Static Exchange Evaluation >= threshold."""
        frm = mv & 63
        to = (mv >> 6) & 63
        promo = (mv >> 12) & 7
        flag = (mv >> 15) & 7
        board = self.board
        cap = board[to]
        if flag == FLAG_EP:
            vic = 100
        else:
            vic = SEE_VALUE[PIECE_TYPE[cap]] if cap != EMPTY else 0
        if promo:
            vic += SEE_VALUE[PROMO_PT[promo]] - 100
        # Even if opponent captures our piece for free, if vic - threshold >= 0 and ...
        balance = vic - threshold
        if balance < 0:
            return False
        att_pt = PROMO_PT[promo] if promo else PIECE_TYPE[board[frm]]
        if balance - SEE_VALUE[att_pt] >= 0:
            return True
        # If target square is not defended by enemy (ignoring pinned/x-ray edge), we win immediately
        if not self.is_attacked(to, self.turn ^ 1):
            return True
        return self.see(mv) >= threshold

    def see(self, mv):
        """Static Exchange Evaluation in centipawns (positive = winning exchange)."""
        frm = mv & 63
        to = (mv >> 6) & 63
        promo = (mv >> 12) & 7
        flag = (mv >> 15) & 7
        board = self.board
        bb = self.bb
        p = board[frm]
        if p == EMPTY:
            return 0
        side = self.turn
        if flag == FLAG_EP:
            gain_val = 100
        else:
            cap = board[to]
            gain_val = SEE_VALUE[PIECE_TYPE[cap]] if cap != EMPTY else 0
        attacker_pt = PIECE_TYPE[p]
        if promo:
            npt = PROMO_PT[promo]
            gain_val += SEE_VALUE[npt] - 100
            attacker_pt = npt

        gain = [gain_val]
        occ = self.occ ^ (1 << frm)
        if flag == FLAG_EP:
            csq = to - 8 if side == WHITE else to + 8
            occ ^= (1 << csq)
        diag = bb[WB] | bb[WQ] | bb[BB] | bb[BQ]
        orth = bb[WR] | bb[WQ] | bb[BR] | bb[BQ]
        attackers = self.attackers_to(to, occ)

        s = side ^ 1
        d = 0
        while True:
            d += 1
            gain.append(SEE_VALUE[attacker_pt] - gain[d - 1])
            if max(-gain[d - 1], gain[d]) < 0:
                break
            own_att = attackers & ((self.occ_w & occ) if s == WHITE else (self.occ_b & occ))
            if not own_att:
                break
            # Find least valuable attacker
            off = 0 if s == WHITE else 6
            chosen_pt = -1
            lva_bit = 0
            for pt in range(6):
                cand = own_att & bb[off + pt]
                if cand:
                    chosen_pt = pt
                    lva_bit = cand & -cand
                    break
            if chosen_pt == -1:
                break
            occ ^= lva_bit
            if chosen_pt == PAWN or chosen_pt == BISHOP or chosen_pt == QUEEN:
                attackers |= B_ATKS[to][((occ & B_MASKS[to]) * B_MAGICS[to] & MASK64) >> B_SHIFTS[to]] & diag
            if chosen_pt == ROOK or chosen_pt == QUEEN:
                attackers |= R_ATKS[to][((occ & R_MASKS[to]) * R_MAGICS[to] & MASK64) >> R_SHIFTS[to]] & orth
            attackers &= occ
            attacker_pt = chosen_pt
            s ^= 1
            if d > 16:
                break

        while d > 1:
            d -= 1
            gain[d - 1] = -max(-gain[d - 1], gain[d])
        return gain[0]

    def move_to_san(self, mv, all_legal=None):
        flag = (mv >> 15) & 7
        if flag == FLAG_CASTLE_K:
            san = "O-O"
        elif flag == FLAG_CASTLE_Q:
            san = "O-O-O"
        else:
            frm = mv & 63
            to = (mv >> 6) & 63
            promo = (mv >> 12) & 7
            p = self.board[frm]
            pt = PIECE_TYPE[p]
            is_cap = (self.board[to] != EMPTY) or (flag == FLAG_EP)
            if pt == PAWN:
                san = (SQ_NAMES[frm][0] + "x" if is_cap else "") + SQ_NAMES[to]
                if promo:
                    san += "=" + PROMO_CHAR_U[promo]
            else:
                if all_legal is None:
                    all_legal = self.legal_moves()
                rivals = [
                    m for m in all_legal
                    if m != mv and ((m >> 6) & 63) == to and self.board[m & 63] == p
                ]
                dis = ""
                if rivals:
                    ff = frm & 7
                    fr = frm >> 3
                    if all((m & 7) != ff for m in rivals):
                        dis = FILES[ff]
                    elif all(((m & 63) >> 3) != fr for m in rivals):
                        dis = RANKS[fr]
                    else:
                        dis = SQ_NAMES[frm]
                san = PIECE_CHARS[pt] + dis + ("x" if is_cap else "") + SQ_NAMES[to]
        if self.make_move(mv):
            if self.in_check():
                has_reply = False
                for m2 in self.gen_moves(False):
                    if self.make_move(m2):
                        has_reply = True
                        self.unmake_move(m2)
                        break
                san += "+" if has_reply else "#"
            self.unmake_move(mv)
        return san

    def insufficient_material(self):
        bb = self.bb
        if bb[WP] or bb[BP] or bb[WR] or bb[BR] or bb[WQ] or bb[BQ]:
            return False
        minors = bb[WN] | bb[WB] | bb[BN] | bb[BB]
        mc = minors.bit_count()
        if mc <= 1:
            return True
        if bb[WN] or bb[BN]:
            return False
        bishops = bb[WB] | bb[BB]
        return not (bishops & LIGHT_SQUARES) or not (bishops & DARK_SQUARES)

    def has_non_pawn(self, side):
        bb = self.bb
        if side == WHITE:
            return bool(bb[WN] | bb[WB] | bb[WR] | bb[WQ])
        return bool(bb[BN] | bb[BB] | bb[BR] | bb[BQ])

    def is_repetition(self):
        ks = self.key_stack
        n = len(ks)
        limit = max(0, n - 1 - self.halfmove)
        cur = self.key
        for i in range(n - 3, limit - 1, -2):
            if ks[i] == cur:
                return True
        return False


# ---------------------------------------------------------------------------
# Tapered GM Evaluation (with Pawn Hash Table)
# ---------------------------------------------------------------------------


def _eval_pawns(bb, wk, bk):
    """Evaluate pawn structure for both sides; returns (mg_diff, eg_diff, passed_w, passed_b, wp_atk, bp_atk)."""
    wp = bb[WP]
    bp = bb[BP]
    mg = 0
    eg = 0
    passed_w = 0
    passed_b = 0

    wp_atk = ((wp & NOT_FILE_A) << 7) | ((wp & NOT_FILE_H) << 9)
    bp_atk = ((bp & NOT_FILE_A) >> 9) | ((bp & NOT_FILE_H) >> 7)

    file_masks = FILE_MASKS
    adj_masks = ADJ_FILE_MASKS
    rank_masks = RANK_MASKS
    bw_w = BACKWARD_MASK_W
    bw_b = BACKWARD_MASK_B
    pm_w = PASSED_MASK[0]
    pm_b = PASSED_MASK[1]
    p_mg = PASSED_MG
    p_eg = PASSED_EG
    cheb_bk = CHEB[bk]
    cheb_wk = CHEB[wk]

    # White pawns
    m = wp
    while m:
        lsb = m & -m
        sq = lsb.bit_length() - 1
        r = sq >> 3
        f = sq & 7
        fmask = file_masks[f]
        adj = adj_masks[f]
        # Doubled (only penalize pawns that have another pawn ahead on same file)
        if wp & fmask & ~lsb:
            if wp & FRONT_MASK[0][sq]:
                mg -= 10
                eg -= 18
        # Isolated
        if not (wp & adj):
            semi_open = not (bp & fmask)
            mg -= 16 if semi_open else 11
            eg -= 20 if semi_open else 15
        # Backward
        elif not (wp & bw_w[r] & adj) and (bp_atk & (1 << (sq + 8))) and not (wp & (1 << (sq + 8))):
            mg -= 8
            eg -= 12
        # Connected / phalanx / supported
        if lsb & wp_atk:
            mg += 6 + r * 2
            eg += 5 + r * 2
        elif wp & rank_masks[r] & adj:
            mg += 5 + r
            eg += 4 + r
        # Passed
        if not (bp & pm_w[sq]):
            passed_w |= lsb
            pmg = p_mg[r]
            peg = p_eg[r]
            ahead = 1 << (sq + 8)
            if bp & ahead:
                pmg >>= 1
                peg = peg * 3 // 5
            elif ahead & wp_atk:
                pmg += 6
                peg += 12
            if lsb & wp_atk:
                pmg += pmg // 3
                peg += peg // 3
            if r >= 3:
                peg += (cheb_bk[sq + 8] * 5 - cheb_wk[sq + 8] * 2) * (r - 2)
            mg += pmg
            eg += peg
        m ^= lsb

    # Black pawns
    m = bp
    while m:
        lsb = m & -m
        sq = lsb.bit_length() - 1
        r = sq >> 3
        rr = 7 - r
        f = sq & 7
        fmask = file_masks[f]
        adj = adj_masks[f]
        if bp & fmask & ~lsb:
            if bp & FRONT_MASK[1][sq]:
                mg += 10
                eg += 18
        if not (bp & adj):
            semi_open = not (wp & fmask)
            mg += 16 if semi_open else 11
            eg += 20 if semi_open else 15
        elif not (bp & bw_b[r] & adj) and (wp_atk & (1 << (sq - 8))) and not (bp & (1 << (sq - 8))):
            mg += 8
            eg += 12
        if lsb & bp_atk:
            mg -= 6 + rr * 2
            eg -= 5 + rr * 2
        elif bp & rank_masks[r] & adj:
            mg -= 5 + rr
            eg -= 4 + rr
        if not (wp & pm_b[sq]):
            passed_b |= lsb
            pmg = p_mg[rr]
            peg = p_eg[rr]
            ahead = 1 << (sq - 8)
            if wp & ahead:
                pmg >>= 1
                peg = peg * 3 // 5
            elif ahead & bp_atk:
                pmg += 6
                peg += 12
            if lsb & bp_atk:
                pmg += pmg // 3
                peg += peg // 3
            if rr >= 3:
                peg += (cheb_wk[sq - 8] * 5 - cheb_bk[sq - 8] * 2) * (rr - 2)
            mg -= pmg
            eg -= peg
        m ^= lsb

    # Connected passed pawns bonus
    m = passed_w
    while m:
        lsb = m & -m
        sq = lsb.bit_length() - 1
        r = sq >> 3
        if passed_w & adj_masks[sq & 7] & (rank_masks[r] | (rank_masks[r - 1] if r > 0 else 0)):
            mg += r * 4
            eg += r * 10
        m ^= lsb
    m = passed_b
    while m:
        lsb = m & -m
        sq = lsb.bit_length() - 1
        r = sq >> 3
        rr = 7 - r
        if passed_b & adj_masks[sq & 7] & (rank_masks[r] | (rank_masks[r + 1] if r < 7 else 0)):
            mg -= rr * 4
            eg -= rr * 10
        m ^= lsb

    return mg, eg, passed_w, passed_b, wp_atk, bp_atk


# Precompute behind/adjacent masks for backward pawn detection
_BACKWARD_MASK_W = []
_BACKWARD_MASK_B = []
for _r in range(8):
    mw = 0
    for _rr in range(_r + 1):
        mw |= RANK_MASKS[_rr]
    _BACKWARD_MASK_W.append(mw)
    mb = 0
    for _rr in range(_r, 8):
        mb |= RANK_MASKS[_rr]
    _BACKWARD_MASK_B.append(mb)
BACKWARD_MASK_W = tuple(_BACKWARD_MASK_W)
BACKWARD_MASK_B = tuple(_BACKWARD_MASK_B)


def passed_b_adj(r, f, adj):
    return BACKWARD_MASK_W[r] & adj


def passed_w_adj(r, f, adj):
    return BACKWARD_MASK_B[r] & adj


# ---------------------------------------------------------------------------
# Engine Implementation
# ---------------------------------------------------------------------------


def _build_opening_book():
    """Build a verified, transposition-safe GM opening book mapping zobrist_key -> [(move_int, weight), ...]."""
    # Lines are (san_sequence_str, weight) — strong, sound classical GM repertoire.
    lines = [
        # --- 1. e4 e5 (Ruy Lopez, Italian, Petrov) ---
        ("e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Na5 Bc2 c5 d4 Qc7 Nbd2 cxd4 cxd4", 12),
        ("e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Nb8 d4 Nbd7 Nbd2 Bb7 Bc2 Re8", 8),
        ("e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3 Bb7 d4 Re8 Nbd2 Bf8", 7),
        ("e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 O-O c3 d5 exd5 Nxd5 Nxe5 Nxe5 Rxe5 c6 d4 Bd6 Re1", 8),
        ("e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8+ Kxd8 h3 Ke8 Nc3", 10),
        ("e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 Nd6 Bxc6 dxc6 dxe5 Nf5 Qxd8+ Kxd8 Nc3 Bd7", 6),
        ("e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O b5 Bb3 Bb7 d3 Be7 Nc3 O-O a3 d6", 5),
        ("e4 e5 Nf3 Nc6 Bb5 Bc5 c3 Nf6 O-O O-O d4 Bb6", 5),
        ("e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O h3 a6 Re1 Ba7", 10),
        ("e4 e5 Nf3 Nc6 Bc4 Bc5 O-O Nf6 d3 d6 c3 a6 a4 O-O h3 Ba7 Re1", 8),
        ("e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4 exd4 e5 d5 Bb5 Ne4 cxd4 Bb6 Nc3 O-O Be3", 6),
        ("e4 e5 Nf3 Nc6 Bc4 Nf6 d3 Be7 O-O O-O Re1 d6 a4 Na5 Ba2 c5", 8),
        ("e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Na5 Bb5+ c6 dxc6 bxc6 Be2 h6 Nf3 e4 Ne5 Bd6 d4", 6),
        ("e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5 Bd3 Nc6 O-O Be7 c4 Nb4 Be2 O-O Nc3 Bf5", 9),
        ("e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 Nc3 Nxc3 dxc3 Be7 Be3 O-O Qd2 Nd7 O-O-O", 6),
        ("e4 e5 Nf3 d6 d4 exd4 Nxd4 Nf6 Nc3 Be7 Bf4 O-O Qd2 Re8 O-O-O", 6),
        ("e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6 Nxc6 bxc6 e5 Qe7 Qe2 Nd5 c4 Ba6 b3", 6),
        ("e4 e5 Nc3 Nf6 Nf3 Nc6 Bb5 Bb4 O-O O-O d3 d6 Bg5 Bxc3 bxc3 Qe7", 5),
        # --- 1. e4 c5 (Sicilian) ---
        ("e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6 f3 Be7 Qd2 O-O O-O-O Nbd7", 10),
        ("e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Bg5 e6 f4 Be7 Qf3 Qc7 O-O-O Nbd7", 8),
        ("e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be2 e5 Nb3 Be7 O-O O-O Be3 Be6", 8),
        ("e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6 Bg5 a6 Na3 b5 Nd5 Be7 Bxf6 Bxf6 c3 O-O", 9),
        ("e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 e6 Nc3 Qc7 Be3 a6 Bd3 Nf6 O-O Nxd4 Bxd4 Bc5", 8),
        ("e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 g6 c4 Nf6 Nc3 d6 f3 Nxd4 Qxd4 Bg7 Be3 O-O Qd2", 6),
        ("e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7 Be2 a6 O-O Nf6 Be3 Bb4 Na4 Be7 Nxc6 bxc6 Nb6 Rb8", 8),
        ("e4 c5 Nf3 e6 d4 cxd4 Nxd4 a6 Bd3 Nf6 O-O Qc7 Qe2 d6 c4 g6 Nc3 Bg7", 6),
        ("e4 c5 Nf3 Nc6 Bb5 g6 O-O Bg7 Re1 Nf6 c3 O-O d4 cxd4 cxd4 d5 e5 Ne4 Nc3", 7),
        ("e4 c5 c3 d5 exd5 Qxd5 d4 Nf6 Nf3 Bg4 Be2 e6 O-O Nc6 h3 Bh5", 6),
        ("e4 c5 c3 Nf6 e5 Nd5 d4 cxd4 Nf3 Nc6 cxd4 d6 Bc4 Nb6 Bb5 dxe5 Nxe5 Bd7", 6),
        # --- 1. e4 e6 (French) ---
        ("e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6 Be3 a6 Qd2 b5", 8),
        ("e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3 Bxc3+ bxc3 Ne7 Qg4 Qc7 Qxg7 Rg8 Qxh7 cxd4", 7),
        ("e4 e6 d4 d5 Nd2 c5 exd5 Qxd5 Ngf3 cxd4 Bc4 Qd6 O-O Nf6 Nb3 Nc6 Nbxd4 Nxd4 Nxd4", 8),
        ("e4 e6 d4 d5 Nd2 Nf6 e5 Nfd7 Bd3 c5 c3 Nc6 Ne2 cxd4 cxd4 f6 exf6 Nxf6 Nf3 Bd6", 8),
        ("e4 e6 d4 d5 e5 c5 c3 Nc6 Nf3 Qb6 a3 c4 Nbd2 Na5 Be2 Bd7 O-O", 7),
        # --- 1. e4 c6 (Caro-Kann) ---
        ("e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6 Nf3 Nd7 h5 Bh7 Bd3 Bxd3 Qxd3 e6 Bf4 Qa5+ Bd2", 10),
        ("e4 c6 d4 d5 Nc3 dxe4 Nxe4 Nf6 Nxf6+ exf6 c3 Bd6 Bd3 O-O Ne2 Re8 O-O", 8),
        ("e4 c6 d4 d5 e5 Bf5 Nf3 e6 Be2 c5 Be3 cxd4 Nxd4 Ne7 Nd2 Nbc6 N2f3", 9),
        ("e4 c6 d4 d5 e5 Bf5 h4 h6 g4 Bd7 h5 c5 c3 Nc6", 6),
        ("e4 c6 d4 d5 exd5 cxd5 Bd3 Nc6 c3 Nf6 Bf4 Bg4 Qb3 Qd7 Nd2 e6 Ngf3", 7),
        # --- Other 1. e4 defenses ---
        ("e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6 Bc4 Bf5 Bd2 e6 Nd5 Qd8 Nxf6+ gxf6", 6),
        ("e4 d5 exd5 Nf6 d4 Nxd5 Nf3 g6 Be2 Bg7 O-O O-O c4 Nb6 Nc3 Nc6 Be3", 6),
        ("e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7 Be2 O-O O-O c6 a4 a5 h3 Na6", 6),
        ("e4 g6 d4 Bg7 Nc3 d6 Nf3 Nf6 Be2 O-O O-O c6 a4", 5),
        ("e4 Nf6 e5 Nd5 d4 d6 Nf3 dxe5 Nxe5 c6 Be2 Bf5 O-O Nd7 Nf3", 5),
        # --- 1. d4 d5 (QGD, Slav, Semi-Slav, QGA, Catalan) ---
        ("d4 d5 c4 e6 Nc3 Nf6 cxd5 exd5 Bg5 c6 e3 Bf5 Qf3 Bg6 Bxf6 Qxf6 Qxf6 gxf6", 9),
        ("d4 d5 c4 e6 Nc3 Nf6 Nf3 Be7 Bf4 O-O e3 Nbd7 c5 Nh5 Bd3 Nxf4 exf4 b6 b4", 8),
        ("d4 d5 c4 e6 Nc3 Be7 cxd5 exd5 Bf4 Nf6 e3 O-O Bd3 c6 Qc2 Re8 Nf3 Nbd7", 8),
        ("d4 d5 c4 e6 Nf3 Nf6 g3 Be7 Bg2 O-O O-O dxc4 Qc2 a6 Qxc4 b5 Qc2 Bb7 Bd2", 10),
        ("d4 d5 c4 e6 Nf3 Nf6 g3 Be7 Bg2 O-O O-O dxc4 Qc2 b5 a4 b4 Nfd2", 7),
        ("d4 d5 c4 e6 Nf3 Nf6 Nc3 Bb4 Bg5 h6 Bxf6 Qxf6 e3 O-O Rc1", 8),
        ("d4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 e3 e6 Bxc4 Bb4 O-O O-O Qe2 Nbd7", 10),
        ("d4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5 Ne5 Nbd7 Nxc4 Qc7 g3 e5 dxe5 Nxe5 Bf4", 8),
        ("d4 d5 c4 c6 Nf3 Nf6 Nc3 e6 e3 Nbd7 Bd3 dxc4 Bxc4 b5 Bd3 Bd6 O-O O-O", 9),
        ("d4 d5 c4 c6 Nf3 Nf6 Nc3 e6 Bg5 dxc4 e4 b5 e5 h6 Bh4 g5 Nxg5 hxg5 Bxg5 Nbd7", 7),
        ("d4 d5 c4 c6 cxd5 cxd5 Nc3 Nf6 Bf4 Nc6 e3 Bf5 Nf3 e6 Qb3 Bb4", 7),
        ("d4 d5 c4 dxc4 Nf3 Nf6 e3 e6 Bxc4 c5 O-O a6 b3 Nc6 Bb2", 8),
        ("d4 d5 Nf3 Nf6 Bf4 e6 e3 c5 c3 Nc6 Nbd2 Bd6 Bg3 O-O Bd3", 8),
        ("d4 d5 Nf3 Nf6 Bf4 c5 e3 Nc6 c3 Qb6 Qb3 c4 Qxb6 axb6", 7),
        # --- 1. d4 Nf6 (Nimzo, QID, KID, Grünfeld, Benoni) ---
        ("d4 Nf6 c4 e6 Nc3 Bb4 Qc2 O-O a3 Bxc3+ Qxc3 b6 Nf3 Bb7 Bg5 d6 e3 Nbd7", 10),
        ("d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O Nc6 a3 Bxc3 bxc3 dxc4 Bxc4 Qc7", 9),
        ("d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5 O-O dxc4 Bxc4 Nbd7", 7),
        ("d4 Nf6 c4 e6 Nf3 b6 g3 Ba6 b3 Bb4+ Bd2 Be7 Bg2 c6 Bc3 d5 Ne5", 8),
        ("d4 Nf6 c4 e6 Nf3 b6 a3 Bb7 Nc3 d5 cxd5 Nxd5 Qc2 Nxc3 bxc3 Be7 e4 O-O", 7),
        ("d4 Nf6 c4 e6 g3 d5 Bg2 dxc4 Nf3 a6 O-O Nc6 e3 Rb8 Nfd2 e5", 8),
        ("d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7 Ne1 Nd7 Be3 f5 f3", 10),
        ("d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6 d5 Ne7 b4 Nh5 Re1 f5", 7),
        ("d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 h3 O-O Nf3 e5 d5 a5 Be3 Na6 g4 Nc5 Nd2", 7),
        ("d4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7 Nf3 c5 Be3 Qa5 Qd2 Nc6", 9),
        ("d4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7 Bc4 c5 Ne2 Nc6 Be3 O-O O-O", 8),
        ("d4 Nf6 c4 c5 d5 e6 Nc3 exd5 cxd5 d6 e4 g6 Nf3 Bg7 h3 O-O Bd3", 7),
        ("d4 Nf6 c4 c5 d5 b5 cxb5 a6 bxa6 Bxa6 Nc3 d6 Nf3 g6 g3 Bg7 Bg2", 6),
        ("d4 f5 g3 Nf6 Bg2 e6 Nf3 Be7 O-O O-O c4 d6 Nc3 Qe8", 6),
        # --- 1. c4 (English) & 1. Nf3 (Réti) ---
        ("c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5 Bg2 Nb6 O-O Be7 a3 O-O b4 Be6 d3 f6", 8),
        ("c4 e5 g3 Nf6 Bg2 d5 cxd5 Nxd5 Nc3 Nb6 Nf3 Nc6 O-O Be7 a3 O-O b4 Be6", 7),
        ("c4 Nf6 Nc3 e5 Nf3 Nc6 g3 Bb4 Bg2 O-O O-O e4 Ng5 Bxc3 bxc3 Re8 f3", 8),
        ("c4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7 Nf3 Nf6 O-O O-O d4 cxd4 Nxd4", 8),
        ("c4 e6 Nf3 d5 d4 Nf6 g3 Be7 Bg2 O-O O-O dxc4", 7),
        ("Nf3 d5 g3 Nf6 Bg2 e6 O-O Be7 d4 O-O c4 dxc4", 8),
        ("Nf3 d5 d4 Nf6 c4 e6 Nc3 Be7 Bf4 O-O e3", 8),
        ("Nf3 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7 d4 c5", 7),
        ("Nf3 c5 c4 Nc6 Nc3 e5 e3 Nf6 d4 exd4 exd4 d5 cxd5 Nxd5", 6),
    ]

    book = {}
    st = _BoardState()
    start_fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"

    for seq, weight in lines:
        st.load_fen(start_fen)
        for san in seq.split():
            legal = st.legal_moves()
            matched = None
            for mv in legal:
                if st.move_to_san(mv, legal) == san:
                    matched = mv
                    break
            if matched is None:
                break
            key = st.key
            entry = book.get(key)
            if entry is None:
                book[key] = {matched: weight}
            else:
                entry[matched] = entry.get(matched, 0) + weight
            st.make_move(matched)

    # Freeze into tuples of (move_int, weight)
    return {k: tuple(v.items()) for k, v in book.items()}


OPENING_BOOK = _build_opening_book()


# ---------------------------------------------------------------------------
# Searcher
# ---------------------------------------------------------------------------


class _SearchTimeout(Exception):
    pass


@register("gemini-helium-high-py")
class GeminiHeliumHighPy(Engine):
    """GM-strength pure-Python chess engine."""

    def __init__(self, seed=None):
        self.rng = random.Random(seed)
        self.pos = _BoardState()
        # Transposition table (parallel arrays for zero-dict-overhead lookup)
        self.tt_key = [0] * TT_SIZE
        self.tt_depth = [-1] * TT_SIZE
        self.tt_flag = [0] * TT_SIZE
        self.tt_score = [0] * TT_SIZE
        self.tt_move = [0] * TT_SIZE
        self.tt_age = [0] * TT_SIZE
        self.age = 0

        # Pawn hash table & eval hash table
        self.pht_key = [0] * PHT_SIZE
        self.pht_val = [None] * PHT_SIZE
        self.eht_key = [0] * EHT_SIZE
        self.eht_val = [0] * EHT_SIZE

        # Heuristics
        self.killers = [[0, 0] for _ in range(MAX_PLY)]
        self.history = [[[0] * 64 for _ in range(64)] for _ in range(2)]
        self.countermoves = [[0] * 64 for _ in range(12)]
        self.prev_piece = [-1] * MAX_PLY
        self.prev_to = [-1] * MAX_PLY
        self.static_evals = [0] * MAX_PLY

        # Persistent game history across choose() calls for repetition detection
        self.game_keys = []
        self.last_ply = -1

        # Search control
        self.nodes = 0
        self.node_limit = 50000
        self.deadline = 0.0
        self.aborted = False
        self.seldepth = 0
        self.root_depth = 0
        self.use_book = True

        # Default deterministic node budget per move
        self.base_nodes = 40000
        self.max_wall_sec = 0.85

    def _clear_heuristics_soft(self):
        hist = self.history
        for s in (0, 1):
            hs = hist[s]
            for f in range(64):
                row = hs[f]
                for t in range(64):
                    row[t] >>= 2
        for i in range(MAX_PLY):
            self.killers[i][0] = 0
            self.killers[i][1] = 0

    def _check_limits(self):
        if self.nodes >= self.node_limit:
            self.aborted = True
            raise _SearchTimeout()
        if (self.nodes & 511) == 0 and time.perf_counter() >= self.deadline:
            self.aborted = True
            raise _SearchTimeout()

    # ------------------------------------------------------------------
    # Evaluation
    # ------------------------------------------------------------------

    def evaluate(self, alpha=-INF, beta=INF):
        pos = self.pos
        key = pos.key
        eidx = key & EHT_MASK
        if self.eht_key[eidx] == key:
            return self.eht_val[eidx]

        bb = pos.bb
        phase = pos.phase
        if phase > 24:
            phase = 24
        wk = pos.king_sq[0]
        bk = pos.king_sq[1]
        occ = pos.occ

        mg = pos.mg_w - pos.mg_b
        eg = pos.eg_w - pos.eg_b

        # Lazy eval exit when score is overwhelmingly far from window
        if alpha > -MATE_BOUND and beta < MATE_BOUND and phase >= 4:
            rough = (mg * phase + eg * (24 - phase)) // 24
            if pos.turn == BLACK:
                rough = -rough
            if rough - 320 >= beta or rough + 320 <= alpha:
                return rough + 14

        # Pawn structure (cached via pawn hash table)
        pkey = pos.pkey
        pidx = pkey & PHT_MASK
        if self.pht_key[pidx] == pkey:
            pval = self.pht_val[pidx]
            if pval is not None:
                pmg, peg, passed_w, passed_b, wp_atk, bp_atk = pval
            else:
                pmg, peg, passed_w, passed_b, wp_atk, bp_atk = _eval_pawns(bb, wk, bk)
                self.pht_key[pidx] = pkey
                self.pht_val[pidx] = (pmg, peg, passed_w, passed_b, wp_atk, bp_atk)
        else:
            pmg, peg, passed_w, passed_b, wp_atk, bp_atk = _eval_pawns(bb, wk, bk)
            self.pht_key[pidx] = pkey
            self.pht_val[pidx] = (pmg, peg, passed_w, passed_b, wp_atk, bp_atk)
        mg += pmg
        eg += peg

        # Local refs for speed
        b_atks = B_ATKS
        b_masks = B_MASKS
        b_magics = B_MAGICS
        b_shifts = B_SHIFTS
        r_atks = R_ATKS
        r_masks = R_MASKS
        r_magics = R_MAGICS
        r_shifts = R_SHIFTS
        knight_atk = KNIGHT_ATK
        file_masks = FILE_MASKS
        rank_masks = RANK_MASKS
        outpost_w = OUTPOST_MASK[0]
        outpost_b = OUTPOST_MASK[1]
        front_w = FRONT_MASK[0]
        front_b = FRONT_MASK[1]
        mob_n_mg = MOB_N_MG
        mob_n_eg = MOB_N_EG
        mob_b_mg = MOB_B_MG
        mob_b_eg = MOB_B_EG
        mob_r_mg = MOB_R_MG
        mob_r_eg = MOB_R_EG
        mob_q_mg = MOB_Q_MG
        mob_q_eg = MOB_Q_EG
        light_sq = LIGHT_SQUARES
        dark_sq = DARK_SQUARES
        m64 = MASK64

        wp = bb[WP]
        bp = bb[BP]
        not_wp_and_bpatk = ~(wp | bp_atk) & m64
        not_bp_and_wpatk = ~(bp | wp_atk) & m64
        wk_zone = KING_ZONE[0][wk]
        bk_zone = KING_ZONE[1][bk]
        w_atk_units = 0
        b_atk_units = 0
        w_attackers = 0
        b_attackers = 0
        w_all_atk = wp_atk | KING_ATK[wk]
        b_all_atk = bp_atk | KING_ATK[bk]
        wp_count = wp.bit_count()
        bp_count = bp.bit_count()
        closed_bonus = (wp_count + bp_count - 10) * 2

        # Bishop pair (fast x & (x-1) instead of bit_count())
        wb = bb[WB]
        if wb & (wb - 1):
            mg += 32
            eg += 52
        bb_b = bb[BB]
        if bb_b & (bb_b - 1):
            mg -= 32
            eg -= 52

        # White Knights
        m = bb[WN]
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            atk = knight_atk[sq]
            w_all_atk |= atk
            mob = (atk & not_wp_and_bpatk).bit_count()
            mg += mob_n_mg[mob] + closed_bonus
            eg += mob_n_eg[mob]
            r = sq >> 3
            if 3 <= r <= 5 and not (bp & outpost_w[sq]):
                if lsb & wp_atk:
                    mg += 26 if (2 <= (sq & 7) <= 5) else 14
                    eg += 16 if (2 <= (sq & 7) <= 5) else 8
                else:
                    mg += 10
            if atk & bk_zone:
                w_attackers += 1
                w_atk_units += 2
            m ^= lsb

        # Black Knights
        m = bb[BN]
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            atk = knight_atk[sq]
            b_all_atk |= atk
            mob = (atk & not_bp_and_wpatk).bit_count()
            mg -= mob_n_mg[mob] + closed_bonus
            eg -= mob_n_eg[mob]
            r = sq >> 3
            if 2 <= r <= 4 and not (wp & outpost_b[sq]):
                if lsb & bp_atk:
                    mg -= 26 if (2 <= (sq & 7) <= 5) else 14
                    eg -= 16 if (2 <= (sq & 7) <= 5) else 8
                else:
                    mg -= 10
            if atk & wk_zone:
                b_attackers += 1
                b_atk_units += 2
            m ^= lsb

        # White Bishops
        m = wb
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            atk = b_atks[sq][((occ & b_masks[sq]) * b_magics[sq] & m64) >> b_shifts[sq]]
            w_all_atk |= atk
            mob = (atk & not_wp_and_bpatk).bit_count()
            mg += mob_b_mg[mob]
            eg += mob_b_eg[mob]
            sc_pawns = (wp & (light_sq if (lsb & light_sq) else dark_sq)).bit_count()
            mg -= sc_pawns * 2
            eg -= sc_pawns * 3
            if atk & bk_zone:
                w_attackers += 1
                w_atk_units += 2
            m ^= lsb

        # Black Bishops
        m = bb_b
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            atk = b_atks[sq][((occ & b_masks[sq]) * b_magics[sq] & m64) >> b_shifts[sq]]
            b_all_atk |= atk
            mob = (atk & not_bp_and_wpatk).bit_count()
            mg -= mob_b_mg[mob]
            eg -= mob_b_eg[mob]
            sc_pawns = (bp & (light_sq if (lsb & light_sq) else dark_sq)).bit_count()
            mg += sc_pawns * 2
            eg += sc_pawns * 3
            if atk & wk_zone:
                b_attackers += 1
                b_atk_units += 2
            m ^= lsb

        # White Rooks
        wr = bb[WR]
        m = wr
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            fmask = file_masks[sq & 7]
            atk = r_atks[sq][((occ & r_masks[sq]) * r_magics[sq] & m64) >> r_shifts[sq]]
            w_all_atk |= atk
            mob = (atk & not_wp_and_bpatk).bit_count()
            mg += mob_r_mg[mob]
            eg += mob_r_eg[mob]
            if not (wp & fmask):
                if not (bp & fmask):
                    mg += 24
                    eg += 12
                    if wr & fmask & ~lsb:
                        mg += 8
                        eg += 6
                else:
                    mg += 13
                    eg += 6
            if (sq >> 3) == 6 and ((bk >> 3) == 7 or (bp & rank_masks[6])):
                mg += 22
                eg += 32
            if passed_w & front_w[sq]:
                mg += 10
                eg += 22
            if atk & bk_zone:
                w_attackers += 1
                w_atk_units += 3
            m ^= lsb

        # Black Rooks
        br = bb[BR]
        m = br
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            fmask = file_masks[sq & 7]
            atk = r_atks[sq][((occ & r_masks[sq]) * r_magics[sq] & m64) >> r_shifts[sq]]
            b_all_atk |= atk
            mob = (atk & not_bp_and_wpatk).bit_count()
            mg -= mob_r_mg[mob]
            eg -= mob_r_eg[mob]
            if not (bp & fmask):
                if not (wp & fmask):
                    mg -= 24
                    eg -= 12
                    if br & fmask & ~lsb:
                        mg -= 8
                        eg -= 6
                else:
                    mg -= 13
                    eg -= 6
            if (sq >> 3) == 1 and ((wk >> 3) == 0 or (wp & rank_masks[1])):
                mg -= 22
                eg -= 32
            if passed_b & front_b[sq]:
                mg -= 10
                eg -= 22
            if atk & wk_zone:
                b_attackers += 1
                b_atk_units += 3
            m ^= lsb

        # White Queens
        wq = bb[WQ]
        m = wq
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            atk = (
                b_atks[sq][((occ & b_masks[sq]) * b_magics[sq] & m64) >> b_shifts[sq]]
                | r_atks[sq][((occ & r_masks[sq]) * r_magics[sq] & m64) >> r_shifts[sq]]
            )
            w_all_atk |= atk
            mob = (atk & not_wp_and_bpatk).bit_count()
            mg += mob_q_mg[mob]
            eg += mob_q_eg[mob]
            if atk & bk_zone:
                w_attackers += 1
                w_atk_units += 5
            m ^= lsb

        # Black Queens
        bq = bb[BQ]
        m = bq
        while m:
            lsb = m & -m
            sq = lsb.bit_length() - 1
            atk = (
                b_atks[sq][((occ & b_masks[sq]) * b_magics[sq] & m64) >> b_shifts[sq]]
                | r_atks[sq][((occ & r_masks[sq]) * r_magics[sq] & m64) >> r_shifts[sq]]
            )
            b_all_atk |= atk
            mob = (atk & not_bp_and_wpatk).bit_count()
            mg -= mob_q_mg[mob]
            eg -= mob_q_eg[mob]
            if atk & wk_zone:
                b_attackers += 1
                b_atk_units += 5
            m ^= lsb

        # King safety (MG only, bitboard-parallel zero-loop shield & storm)
        if phase > 4:
            if (wk >> 3) <= 1:
                wf = wk & 7
                mg += (wp & SHIELD_1_W[wf]).bit_count() * 18
                mg += (wp & SHIELD_2_W[wf]).bit_count() * 9
                mg -= (bp & STORM_1_W[wf]).bit_count() * 18
                mg -= (bp & STORM_2_W[wf]).bit_count() * 8
                # Open/semi-open file penalty near king
                sf_w = SHIELD_FILES[wf]
                if not (wp & sf_w):
                    mg -= 26
            if (bk >> 3) >= 6:
                bf = bk & 7
                mg -= (bp & SHIELD_1_B[bf]).bit_count() * 18
                mg -= (bp & SHIELD_2_B[bf]).bit_count() * 9
                mg += (wp & STORM_1_B[bf]).bit_count() * 18
                mg += (wp & STORM_2_B[bf]).bit_count() * 8
                sf_b = SHIELD_FILES[bf]
                if not (bp & sf_b):
                    mg += 26

            if w_attackers >= 2 and wq:
                idx_s = w_atk_units * w_attackers
                mg += SAFETY_TABLE[idx_s if idx_s < 100 else 99]
            if b_attackers >= 2 and bq:
                idx_s = b_atk_units * b_attackers
                mg -= SAFETY_TABLE[idx_s if idx_s < 100 else 99]

        # Threats: enemy pawns attacking pieces, hanging pieces
        w_minors = bb[WN] | wb
        b_minors = bb[BN] | bb_b
        w_pawn_threats = bp_atk & w_minors
        if w_pawn_threats:
            c = w_pawn_threats.bit_count()
            mg -= c * 38
            eg -= c * 30
        w_heavy_threats = bp_atk & (wr | wq)
        if w_heavy_threats:
            c = w_heavy_threats.bit_count()
            mg -= c * 52
            eg -= c * 42
        b_pawn_threats = wp_atk & b_minors
        if b_pawn_threats:
            c = b_pawn_threats.bit_count()
            mg += c * 38
            eg += c * 30
        b_heavy_threats = wp_atk & (br | bq)
        if b_heavy_threats:
            c = b_heavy_threats.bit_count()
            mg += c * 52
            eg += c * 42

        w_hanging = (w_minors | wr | wq) & b_all_atk & ~w_all_atk
        if w_hanging:
            hc = w_hanging.bit_count()
            mg -= hc * 16
            eg -= hc * 14
        b_hanging = (b_minors | br | bq) & w_all_atk & ~b_all_atk
        if b_hanging:
            hc = b_hanging.bit_count()
            mg += hc * 16
            eg += hc * 14

        score = (mg * phase + eg * (24 - phase)) // 24

        # Endgame scaling & mop-up
        if phase <= 10:
            if phase == 2 and wb and not (wb & (wb - 1)) and bb_b and not (bb_b & (bb_b - 1)):
                if bool(wb & light_sq) != bool(bb_b & light_sq) and abs(wp_count - bp_count) <= 2:
                    score = score * 5 // 9
            if wp_count == 0 and bp_count == 0:
                if score >= 250 or score <= -250:
                    if score > 0:
                        score += EDGE_DIST[bk] * 14 + (14 - CHEB[wk][bk]) * 6
                    else:
                        score -= EDGE_DIST[wk] * 14 + (14 - CHEB[wk][bk]) * 6
                elif not (wr | br | wq | bq):
                    score //= 4

        res = (score + 14) if pos.turn == WHITE else (-score + 14)
        self.eht_key[eidx] = key
        self.eht_val[eidx] = res
        return res

    # ------------------------------------------------------------------
    # Move ordering
    # ------------------------------------------------------------------

    def _score_moves(self, moves, tt_mv, ply, side):
        pos = self.pos
        board = pos.board
        k1 = self.killers[ply][0] if ply < MAX_PLY else 0
        k2 = self.killers[ply][1] if ply < MAX_PLY else 0
        cm = 0
        if ply > 0 and self.prev_piece[ply - 1] != -1:
            cm = self.countermoves[self.prev_piece[ply - 1]][self.prev_to[ply - 1]]
        hist = self.history[side]
        scores = []
        append = scores.append
        for mv in moves:
            if mv == tt_mv:
                append(10000000)
                continue
            frm = mv & 63
            to = (mv >> 6) & 63
            promo = (mv >> 12) & 7
            flag = (mv >> 15) & 7
            cap = board[to]
            if cap != EMPTY or flag == FLAG_EP:
                vic = 100 if flag == FLAG_EP else SEE_VALUE[PIECE_TYPE[cap]]
                att = SEE_VALUE[PIECE_TYPE[board[frm]]]
                if vic >= att:
                    append(5000000 + (vic - att) * 16 + vic * 10 + (promo * 200 if promo else 0))
                elif pos.see_ge(mv, 0):
                    append(5000000 + vic * 10 - att + (promo * 200 if promo else 0))
                else:
                    append(-500000 + vic * 16 - att)
            elif promo:
                if promo == 4:  # Queen promo
                    append(4800000)
                else:
                    append(-600000 + promo)
            elif mv == k1:
                append(900000)
            elif mv == k2:
                append(850000)
            elif mv == cm:
                append(800000)
            else:
                append(hist[frm][to])
        return scores

    def _update_history(self, side, mv, bonus):
        frm = mv & 63
        to = (mv >> 6) & 63
        row = self.history[side][frm]
        v = row[to]
        row[to] = v + bonus - (v * abs(bonus) // 32768)

    # ------------------------------------------------------------------
    # Quiescence Search
    # ------------------------------------------------------------------

    def _qsearch(self, alpha, beta, ply, in_chk=-1):
        self.nodes += 1
        if (self.nodes & 255) == 0:
            self._check_limits()
        if ply > self.seldepth:
            self.seldepth = ply

        pos = self.pos
        if pos.halfmove >= 100 or pos.insufficient_material():
            return 0
        if ply >= MAX_PLY - 1:
            return self.evaluate(alpha, beta)

        if in_chk == -1:
            in_chk = pos.in_check()
        stand_pat = -INF
        if not in_chk:
            stand_pat = self.evaluate(alpha, beta)
            if stand_pat >= beta:
                return beta
            if stand_pat > alpha:
                alpha = stand_pat

        moves = pos.gen_moves(captures_only=not in_chk)
        if not moves:
            if in_chk:
                return -MATE_SCORE + ply
            return stand_pat

        board = pos.board
        if in_chk:
            scores = self._score_moves(moves, 0, ply, pos.turn)
        else:
            scores = []
            for mv in moves:
                frm = mv & 63
                to = (mv >> 6) & 63
                promo = (mv >> 12) & 7
                flag = (mv >> 15) & 7
                cap = board[to]
                vic = 100 if flag == FLAG_EP else (SEE_VALUE[PIECE_TYPE[cap]] if cap != EMPTY else 0)
                att = SEE_VALUE[PIECE_TYPE[board[frm]]]
                scores.append(vic * 16 - att + (promo * 1000 if promo else 0))

        n = len(moves)
        legal_count = 0
        best = stand_pat if not in_chk else -MATE_SCORE + ply
        use_delta = (not in_chk) and (pos.phase >= 4)

        for i in range(n):
            best_j = i
            best_s = scores[i]
            for j in range(i + 1, n):
                sj = scores[j]
                if sj > best_s:
                    best_s = sj
                    best_j = j
            if best_j != i:
                moves[i], moves[best_j] = moves[best_j], moves[i]
                scores[i], scores[best_j] = scores[best_j], scores[i]
            mv = moves[i]

            if not in_chk:
                promo = (mv >> 12) & 7
                flag = (mv >> 15) & 7
                if promo and promo != 4:
                    continue
                cap = board[(mv >> 6) & 63]
                gain = 100 if flag == FLAG_EP else (SEE_VALUE[PIECE_TYPE[cap]] if cap != EMPTY else 0)
                if promo:
                    gain += 850
                if use_delta and stand_pat + gain + 200 < alpha:
                    continue
                if not pos.see_ge(mv, 0):
                    continue

            if not pos.make_move(mv):
                continue
            legal_count += 1
            score = -self._qsearch(-beta, -alpha, ply + 1, -1)
            pos.unmake_move(mv)

            if score >= beta:
                return beta
            if score > best:
                best = score
                if score > alpha:
                    alpha = score

        if in_chk and legal_count == 0:
            return -MATE_SCORE + ply
        return best

    # ------------------------------------------------------------------
    # Principal Variation Search
    # ------------------------------------------------------------------

    def _pvs(self, depth, alpha, beta, ply, allow_null, in_chk=-1):
        pos = self.pos
        if ply > 0:
            if pos.is_repetition() or pos.halfmove >= 100 or pos.insufficient_material():
                return 0
            alpha = max(alpha, -MATE_SCORE + ply)
            beta = min(beta, MATE_SCORE - ply - 1)
            if alpha >= beta:
                return alpha

        if in_chk == -1:
            in_chk = pos.in_check()
        # Check extension
        if in_chk and ply < self.root_depth * 2 and ply < MAX_PLY - 4:
            depth += 1

        if depth <= 0 or ply >= MAX_PLY - 2:
            return self._qsearch(alpha, beta, ply, 1 if in_chk else 0)

        self.nodes += 1
        if (self.nodes & 255) == 0:
            self._check_limits()
        if ply > self.seldepth:
            self.seldepth = ply

        is_pv = (beta - alpha) > 1
        orig_alpha = alpha

        # Transposition table probe
        key = pos.key
        tidx = key & TT_MASK
        tt_mv = 0
        if self.tt_key[tidx] == key:
            tt_mv = self.tt_move[tidx]
            tt_d = self.tt_depth[tidx]
            if not is_pv and ply > 0 and tt_d >= depth:
                tt_sc = self.tt_score[tidx]
                if tt_sc >= MATE_BOUND:
                    tt_sc -= ply
                elif tt_sc <= -MATE_BOUND:
                    tt_sc += ply
                flag = self.tt_flag[tidx]
                if flag == TT_EXACT:
                    return tt_sc
                if flag == TT_LOWER and tt_sc >= beta:
                    return tt_sc
                if flag == TT_UPPER and tt_sc <= alpha:
                    return tt_sc

        # Static evaluation (for pruning)
        if in_chk:
            static_eval = -INF
            improving = False
        else:
            static_eval = self.evaluate()
            self.static_evals[ply] = static_eval
            improving = ply >= 2 and static_eval > self.static_evals[ply - 2]

        # Non-PV pruning
        if not is_pv and not in_chk and ply > 0 and abs(beta) < MATE_BOUND:
            if depth <= 7:
                margin = (72 - (12 if improving else 0)) * depth
                if static_eval - margin >= beta:
                    return static_eval - margin

            if depth <= 2 and static_eval + 180 + 140 * depth < alpha:
                qscore = self._qsearch(alpha, beta, ply, 0)
                if qscore <= alpha:
                    return qscore

            if allow_null and depth >= 3 and static_eval >= beta and pos.has_non_pawn(pos.turn):
                r = 3 + depth // 6 + min(3, (static_eval - beta) // 200)
                self.prev_piece[ply] = -1
                self.prev_to[ply] = -1
                pos.make_null()
                score = -self._pvs(depth - 1 - r, -beta, -beta + 1, ply + 1, False, 0)
                pos.unmake_null()
                if score >= beta:
                    if score >= MATE_BOUND:
                        score = beta
                    if depth < 12:
                        return score
                    vscore = self._pvs(depth - 1 - r, beta - 1, beta, ply, False, 0)
                    if vscore >= beta:
                        return score

        if depth >= 4 and tt_mv == 0:
            depth -= 1

        moves = pos.gen_moves(False)
        if not moves:
            return -MATE_SCORE + ply if in_chk else 0

        side = pos.turn
        board = pos.board
        scores = self._score_moves(moves, tt_mv, ply, side)
        n = len(moves)

        best_score = -INF
        best_move = 0
        legal_count = 0
        quiets_tried = []
        lmp_limit = (3 + depth * depth) if improving else (2 + depth * depth // 2)
        can_fp = (not is_pv and not in_chk and depth <= 3 and abs(alpha) < MATE_BOUND)
        fp_margin = 95 + 110 * depth
        k1 = self.killers[ply][0]
        k2 = self.killers[ply][1]
        eks = pos.king_sq[side ^ 1]
        chk_zone = OPEN_LINES[eks] | KNIGHT_ATK[eks]
        quiets_seen = 0

        for i in range(n):
            best_j = i
            best_s = scores[i]
            for j in range(i + 1, n):
                sj = scores[j]
                if sj > best_s:
                    best_s = sj
                    best_j = j
            if best_j != i:
                moves[i], moves[best_j] = moves[best_j], moves[i]
                scores[i], scores[best_j] = scores[best_j], scores[i]
            mv = moves[i]

            frm = mv & 63
            to = (mv >> 6) & 63
            promo = (mv >> 12) & 7
            flag = (mv >> 15) & 7
            moved_piece = board[frm]
            is_cap = (board[to] != EMPTY) or (flag == FLAG_EP)
            is_quiet = (not is_cap) and (promo == 0)

            # Fast pre-make_move LMP & Futility Pruning (never skip direct/discovered check candidates)
            if can_fp and legal_count > 0 and is_quiet and abs(best_score) < MATE_BOUND:
                if not (((1 << to) | (1 << frm)) & chk_zone):
                    if legal_count >= lmp_limit:
                        continue
                    if static_eval + fp_margin <= alpha:
                        continue

            if not pos.make_move(mv):
                continue
            legal_count += 1
            gives_check = pos.in_check()

            if is_quiet:
                quiets_seen += 1
                if can_fp and legal_count > 1 and not gives_check and abs(best_score) < MATE_BOUND:
                    if quiets_seen > lmp_limit or static_eval + fp_margin <= alpha:
                        pos.unmake_move(mv)
                        continue

            self.prev_piece[ply] = moved_piece
            self.prev_to[ply] = to
            gc_flag = 1 if gives_check else 0

            if legal_count == 1:
                score = -self._pvs(depth - 1, -beta, -alpha, ply + 1, True, gc_flag)
            else:
                r = 0
                if depth >= 3 and legal_count >= 3 and is_quiet and not in_chk and not gives_check:
                    r = LMR_TABLE[min(63, depth)][min(63, legal_count)]
                    if is_pv:
                        r -= 1
                    if not improving:
                        r += 1
                    if mv == k1 or mv == k2:
                        r -= 1
                    hist_val = self.history[side][frm][to]
                    if hist_val > 2000:
                        r -= 1
                    elif hist_val < -2000:
                        r += 1
                    if r < 0:
                        r = 0
                    elif r > depth - 2:
                        r = depth - 2

                if r > 0:
                    score = -self._pvs(depth - 1 - r, -alpha - 1, -alpha, ply + 1, True, gc_flag)
                    if score > alpha:
                        score = -self._pvs(depth - 1, -alpha - 1, -alpha, ply + 1, True, gc_flag)
                else:
                    score = -self._pvs(depth - 1, -alpha - 1, -alpha, ply + 1, True, gc_flag)

                if alpha < score < beta:
                    score = -self._pvs(depth - 1, -beta, -alpha, ply + 1, True, gc_flag)

            pos.unmake_move(mv)

            if score > best_score:
                best_score = score
                best_move = mv
                if score > alpha:
                    alpha = score
                    if score >= beta:
                        if is_quiet:
                            ks = self.killers[ply]
                            if ks[0] != mv:
                                ks[1] = ks[0]
                                ks[0] = mv
                            if ply > 0 and self.prev_piece[ply - 1] != -1:
                                self.countermoves[self.prev_piece[ply - 1]][self.prev_to[ply - 1]] = mv
                            bonus = min(1600, depth * depth * 16)
                            self._update_history(side, mv, bonus)
                            for qm in quiets_tried:
                                self._update_history(side, qm, -bonus)
                        break

            if is_quiet:
                quiets_tried.append(mv)

        if legal_count == 0:
            return -MATE_SCORE + ply if in_chk else 0

        tt_flag = TT_EXACT
        if best_score <= orig_alpha:
            tt_flag = TT_UPPER
        elif best_score >= beta:
            tt_flag = TT_LOWER

        store_score = best_score
        if store_score >= MATE_BOUND:
            store_score += ply
        elif store_score <= -MATE_BOUND:
            store_score -= ply

        if self.tt_key[tidx] != key or depth >= self.tt_depth[tidx] or self.tt_age[tidx] != self.age or tt_flag == TT_EXACT:
            self.tt_key[tidx] = key
            self.tt_depth[tidx] = depth
            self.tt_flag[tidx] = tt_flag
            self.tt_score[tidx] = store_score
            self.tt_move[tidx] = best_move
            self.tt_age[tidx] = self.age

        return best_score

    # ------------------------------------------------------------------
    # Root Search & Public Contract
    # ------------------------------------------------------------------

    def _search_root(self, legal_moves):
        pos = self.pos
        t0 = time.perf_counter()
        self.nodes = 0
        self.aborted = False
        self.age = (self.age + 1) & 255
        self.deadline = t0 + self.max_wall_sec
        self.node_limit = self.base_nodes

        # Soft heuristic decay between moves
        self._clear_heuristics_soft()

        # Always guarantee a depth-1 fallback result
        best_move = legal_moves[0]
        best_score = -INF
        side = pos.turn
        root_moves = list(legal_moves)

        try:
            for depth in range(1, 32):
                self.root_depth = depth
                self.seldepth = 0
                if depth >= 4 and abs(best_score) < MATE_BOUND:
                    delta = 24
                    alpha = max(-INF, best_score - delta)
                    beta = min(INF, best_score + delta)
                else:
                    delta = INF
                    alpha = -INF
                    beta = INF

                cur_best = best_move
                cur_score = best_score

                while True:
                    # Order root moves with previous best first
                    tidx = pos.key & TT_MASK
                    tt_mv = best_move if depth > 1 else (self.tt_move[tidx] if self.tt_key[tidx] == pos.key else 0)
                    rscores = self._score_moves(root_moves, tt_mv, 0, side)
                    order = sorted(range(len(root_moves)), key=lambda i: rscores[i], reverse=True)

                    local_best = 0
                    local_score = -INF
                    a = alpha
                    b = beta
                    for rank, idx in enumerate(order):
                        mv = root_moves[idx]
                        moved_piece = pos.board[mv & 63]
                        to = (mv >> 6) & 63
                        pos.make_move(mv)
                        self.prev_piece[0] = moved_piece
                        self.prev_to[0] = to
                        if rank == 0:
                            sc = -self._pvs(depth - 1, -b, -a, 1, True)
                        else:
                            sc = -self._pvs(depth - 1, -a - 1, -a, 1, True)
                            if a < sc < b:
                                sc = -self._pvs(depth - 1, -b, -a, 1, True)
                        pos.unmake_move(mv)

                        if sc > local_score:
                            local_score = sc
                            local_best = mv
                            if sc > a:
                                a = sc
                                if sc >= b:
                                    break

                    if local_score <= alpha and alpha > -INF:
                        delta = min(INF, delta * 2)
                        alpha = -INF if delta >= 800 else max(-INF, best_score - delta)
                        continue
                    if local_score >= beta and beta < INF:
                        delta = min(INF, delta * 2)
                        beta = INF if delta >= 800 else min(INF, best_score + delta)
                        continue
                    cur_best = local_best
                    cur_score = local_score
                    break

                best_move = cur_best
                best_score = cur_score

                # Store root result in TT
                tidx = pos.key & TT_MASK
                self.tt_key[tidx] = pos.key
                self.tt_depth[tidx] = depth
                self.tt_flag[tidx] = TT_EXACT
                self.tt_score[tidx] = (
                    best_score if abs(best_score) < MATE_BOUND else best_score
                )
                self.tt_move[tidx] = best_move
                self.tt_age[tidx] = self.age

                # Early stop on forced mate found
                if best_score >= MATE_BOUND:
                    mate_plies = MATE_SCORE - best_score
                    if depth >= mate_plies + 1:
                        break
                # Stop before starting next depth if already over ~55% of node budget
                if depth >= 3 and self.nodes >= (self.node_limit * 55) // 100:
                    break
        except _SearchTimeout:
            pass

        return best_move

    def choose(self, fen, turn, legal_moves, ply):
        """Return one legal move dict {"san": ...} chosen from legal_moves."""
        if not legal_moves:
            return {"san": ""}
        if len(legal_moves) == 1:
            return {"san": legal_moves[0]}

        pos = self.pos
        pos.load_fen(fen, turn_override=turn)

        # Update persistent game key history for accurate repetition detection
        if ply == 0 or ply < self.last_ply or len(self.game_keys) > 450:
            self.game_keys = [pos.key]
        else:
            if not self.game_keys or self.game_keys[-1] != pos.key:
                self.game_keys.append(pos.key)
        pos.key_stack = list(self.game_keys)
        self.last_ply = ply

        # Map our legal moves to SAN strings present in legal_moves
        internal_legal = pos.legal_moves()
        if not internal_legal:
            return {"san": legal_moves[0]}

        legal_set = set(legal_moves)
        mv_to_san = {}
        for mv in internal_legal:
            san = pos.move_to_san(mv, internal_legal)
            if san in legal_set:
                mv_to_san[mv] = san
            else:
                base = san.rstrip("+#")
                for cand in legal_moves:
                    if cand.rstrip("+#") == base:
                        mv_to_san[mv] = cand
                        break

        # Opening book lookup (deterministic via self.rng)
        chosen = None
        if self.use_book and ply < 28:
            entry = OPENING_BOOK.get(pos.key)
            if entry:
                valid = [(mv, w) for mv, w in entry if mv in mv_to_san]
                if valid:
                    total = sum(w for _, w in valid)
                    r = self.rng.randrange(total)
                    acc = 0
                    for mv, w in valid:
                        acc += w
                        if r < acc:
                            chosen = mv
                            break

        if chosen is None:
            chosen = self._search_root(internal_legal)

        # Record resulting position key for accurate repetition parity
        if pos.make_move(chosen):
            self.game_keys.append(pos.key)
            pos.unmake_move(chosen)
        self.last_ply = ply + 1

        san = mv_to_san.get(chosen)
        if san is not None and san in legal_set:
            return {"san": san}
        return {"san": legal_moves[0]}
