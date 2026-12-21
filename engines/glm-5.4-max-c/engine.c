/*
 * glm-5.4-max-c — a single-file bitboard alpha-beta chess engine.
 *
 * Protocol: JSON lines on stdin/stdout (ENGINES.md, "External engines").
 * Board: bitboards, little-endian rank-file (a1 = 0, h8 = 63).  Sliding
 * attacks use PEXT when the CPU has BMI2 and plain ray walks otherwise.
 * Search: iterative deepening with aspiration windows, PVS, transposition
 * table, null move, LMR, reverse futility / razoring / futility / late-move
 * / SEE pruning, singular extensions, killer + history move ordering.
 * Eval: tapered (PeSTO-style PST + mobility, pawn structure, king safety,
 * passed pawns, rook files, bishop pair, outposts).
 *
 * Dev CLI:
 *   ./engine perft "<fen>" <d>      ./engine divide "<fen>" <d>
 *   ./engine go "<fen>" <ms>        ./engine eval "<fen>"
 *   ./engine bench [depth]          ./engine perftsuite
 *   ./engine [--ms <budget>]        JSON-lines protocol (default)
 */
#define _GNU_SOURCE
#include <immintrin.h>
#include <limits.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/mman.h>

typedef uint64_t U64;
typedef uint32_t U32;
typedef int8_t S8;
typedef int16_t S16;

#define INLINE inline __attribute__((always_inline))

/* Compile-time switches, mostly for A/B testing with -D flags. */
#ifndef OPT_NULL
#define OPT_NULL 1
#endif
#ifndef OPT_LMR
#define OPT_LMR 1
#endif
#ifndef OPT_FUT
#define OPT_FUT 1
#endif
#ifndef OPT_LMP
#define OPT_LMP 1
#endif
#ifndef OPT_RAZOR
#define OPT_RAZOR 1
#endif
#ifndef OPT_RFP
#define OPT_RFP 1
#endif
#ifndef OPT_SEE_PRUNE
#define OPT_SEE_PRUNE 1
#endif
#ifndef OPT_SINGULAR
#define OPT_SINGULAR 1
#endif
#ifndef OPT_EXTRA_EVAL
#define OPT_EXTRA_EVAL 1
#endif
#ifndef OPT_EVAL_PAWN
#define OPT_EVAL_PAWN 1 /* pawn structure + passed pawns (incl. king proximity) */
#endif
#ifndef OPT_EVAL_MOB
#define OPT_EVAL_MOB 1 /* piece mobility */
#endif
#ifndef OPT_EVAL_KING
#define OPT_EVAL_KING 1 /* king attack danger */
#endif
#ifndef OPT_EVAL_MINOR
#define OPT_EVAL_MINOR 1 /* bishop pair, outposts, rook files */
#endif
#ifndef OPT_CONT
#define OPT_CONT 2 /* 0 off, 1 countermove table only, 2 + continuation histories */
#endif
#ifndef OPT_LAZY
#define OPT_LAZY 1
#endif
#ifndef OPT_NOISE
#define OPT_NOISE 1
#endif

enum { WHITE = 0, BLACK = 1 };
enum { PAWN = 0, KNIGHT, BISHOP, ROOK, QUEEN, KING, NO_PIECE };
/* Move flags: 0-3 quiet, 4-7 promotion pushes, 8-11 promotion captures, 12-13 plain captures. */
enum { FLAG_QUIET = 0, FLAG_DPUSH, FLAG_KCASTLE, FLAG_QCASTLE,
       FLAG_PROMO_N, FLAG_PROMO_B, FLAG_PROMO_R, FLAG_PROMO_Q,
       FLAG_PROMOC_N, FLAG_PROMOC_B, FLAG_PROMOC_R, FLAG_PROMOC_Q,
       FLAG_CAPTURE, FLAG_EP };
enum { CASTLE_WK = 1, CASTLE_WQ = 2, CASTLE_BK = 4, CASTLE_BQ = 8 };
enum { GEN_ALL = 0, GEN_CAPS, GEN_QUIETS };
enum { TT_NONE = 0, TT_UPPER, TT_LOWER, TT_EXACT };
enum { ST_TT = 0, ST_CAPS, ST_KILLERS, ST_QUIETS, ST_TT_EVASION };

#define MAX_PLY 200
#define MAX_MOVE 256
#define MATE 32000
#define MATE_BOUND 31000
#define INF 32001
#define VALUE_NONE 32002
#define EVAL_NONE ((S16)INT16_MIN)
#define LAZY_MARGIN 600
#define CONTEMPT 10
#define MAX_GAME_PLY 400

#define MOVE(f, t, fl) ((f) | ((t) << 6) | ((fl) << 12))
#define FROM(m) ((m) & 63)
#define TO(m) (((m) >> 6) & 63)
#define FLAG(m) ((m) >> 12)
#define FLAG_IS_PROMO(f) (((f) & 12) == 4 || ((f) & 12) == 8)
#define IS_PROMO_PUSH(m) ((FLAG(m) & 12) == 4)
#define IS_PROMO_CAP(m) ((FLAG(m) & 12) == 8)
#define IS_PROMO(m) FLAG_IS_PROMO(FLAG(m))
#define IS_CAP(m) (FLAG(m) >= FLAG_PROMOC_N)
#define PROMO_PC(m) (KNIGHT + (FLAG(m) & 3))
#define QUIET_MOVE(m) (!IS_CAP(m) && !IS_PROMO(m))

#define BIT(s) (1ULL << (s))
#define POPCNT(x) __builtin_popcountll(x)
#define LSB(x) ((int)__builtin_ctzll(x))
#define POP_LSB(b) ((b) &= ((b) - 1))
#define MORE_THAN_ONE(x) ((x) & ((x) - 1))
#define FILE_OF(s) ((s) & 7)
#define RANK_OF(s) ((s) >> 3)
#define REL_RANK(c, s) ((c) == WHITE ? RANK_OF(s) : 7 - RANK_OF(s))
#define SQ(f, r) (((r) << 3) | (f))
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define ABS(x) ((x) < 0 ? -(x) : (x))

static const int SVal[6] = {100, 320, 340, 500, 1000, 20000};

/* ------------------------------------------------------------------ */
/* time                                                               */
/* ------------------------------------------------------------------ */

static INLINE long long now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

static long long cpu_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts);
    return ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

/* ------------------------------------------------------------------ */
/* bitboard helpers                                                   */
/* ------------------------------------------------------------------ */

static U64 FileBB[8], RankBB[8], KingFiles[8];

static INLINE U64 shift_north(U64 b) { return b << 8; }
static INLINE U64 shift_south(U64 b) { return b >> 8; }
static INLINE U64 shift_east(U64 b) { return (b & ~0x8080808080808080ULL) << 1; }
static INLINE U64 shift_west(U64 b) { return (b & ~0x0101010101010101ULL) >> 1; }
static INLINE U64 shift_ne(U64 b) { return (b & ~0x8080808080808080ULL) << 9; }
static INLINE U64 shift_nw(U64 b) { return (b & ~0x0101010101010101ULL) << 7; }
static INLINE U64 shift_se(U64 b) { return (b & ~0x8080808080808080ULL) >> 7; }
static INLINE U64 shift_sw(U64 b) { return (b & ~0x0101010101010101ULL) >> 9; }

static INLINE U64 fill_north(U64 b) {
    b |= b << 8;
    b |= b << 16;
    b |= b << 32;
    return b;
}
static INLINE U64 fill_south(U64 b) {
    b |= b >> 8;
    b |= b >> 16;
    b |= b >> 32;
    return b;
}

static INLINE int manhattan(int a, int b) {
    return ABS(FILE_OF(a) - FILE_OF(b)) + ABS(RANK_OF(a) - RANK_OF(b));
}

/* ------------------------------------------------------------------ */
/* attack tables                                                      */
/* ------------------------------------------------------------------ */

static U64 KnightAtt[64], KingAtt[64], PawnAtt[2][64], Between[64][64], Line[64][64];
static U64 BishopRel[64], RookRel[64], BishopMask[64], RookMask[64];
static int RookOffset[65], BishopOffset[65];
static U64 *RookTab, *BishopTab;
static int UsePext;
static int CastleMask[64];
static U64 KingZone[2][64], OutpostMask[2][64];
static int LmrTable[64][64];

static const int RookDirs[4][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}};
static const int BishopDirs[4][2] = {{1, 1}, {1, -1}, {-1, 1}, {-1, -1}};

static U64 sliding_attacks(int sq, U64 occ, const int dirs[4][2]) {
    U64 att = 0;
    int r = sq >> 3, f = sq & 7;
    for (int d = 0; d < 4; d++)
        for (int rr = r + dirs[d][0], ff = f + dirs[d][1]; rr >= 0 && rr < 8 && ff >= 0 && ff < 8;
             rr += dirs[d][0], ff += dirs[d][1]) {
            att |= BIT(SQ(ff, rr));
            if (occ & BIT(SQ(ff, rr))) break;
        }
    return att;
}

/* Squares along a ray, excluding the last one before the board edge. */
static U64 ray_mask(int sq, int dr, int df) {
    U64 m = 0;
    int r = sq >> 3, f = sq & 7;
    for (;;) {
        int rr = r + dr, ff = f + df;
        if (rr < 0 || rr > 7 || ff < 0 || ff > 7) break;
        if (rr + dr < 0 || rr + dr > 7 || ff + df < 0 || ff + df > 7) break;
        m |= BIT(SQ(ff, rr));
        r = rr;
        f = ff;
    }
    return m;
}

static U64 pext_sw(U64 x, U64 mask) {
    U64 res = 0;
    int i = 0;
    for (int b = 0; b < 64; b++)
        if (mask & BIT(b)) {
            if (x & BIT(b)) res |= BIT(i);
            i++;
        }
    return res;
}

__attribute__((target("bmi2"))) static U64 rook_att_pext(int sq, U64 occ) {
    return RookTab[RookOffset[sq] + _pext_u64(occ, RookMask[sq])];
}

__attribute__((target("bmi2"))) static U64 bishop_att_pext(int sq, U64 occ) {
    return BishopTab[BishopOffset[sq] + _pext_u64(occ, BishopMask[sq])];
}

static INLINE U64 rook_att(int sq, U64 occ) {
    return UsePext ? rook_att_pext(sq, occ) : sliding_attacks(sq, occ, RookDirs);
}

static INLINE U64 bishop_att(int sq, U64 occ) {
    return UsePext ? bishop_att_pext(sq, occ) : sliding_attacks(sq, occ, BishopDirs);
}

static void init_attacks(void) {
    static const int kn[8][2] = {{1, 2}, {2, 1}, {-1, 2}, {-2, 1}, {1, -2}, {2, -1}, {-1, -2}, {-2, -1}};
    static const int kg[8][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {1, -1}, {-1, 1}, {-1, -1}};
    static const int dirs[8][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {1, -1}, {-1, 1}, {-1, -1}};
    for (int f = 0; f < 8; f++)
        for (int r = 0; r < 8; r++) FileBB[f] |= BIT(SQ(f, r));
    for (int r = 0; r < 8; r++)
        for (int f = 0; f < 8; f++) RankBB[r] |= BIT(SQ(f, r));
    for (int f = 0; f < 8; f++) {
        KingFiles[f] = FileBB[f];
        if (f > 0) KingFiles[f] |= FileBB[f - 1];
        if (f < 7) KingFiles[f] |= FileBB[f + 1];
    }
    for (int s = 0; s < 64; s++) {
        int r = s >> 3, f = s & 7;
        for (int d = 0; d < 8; d++) {
            int rr = r + kn[d][0], ff = f + kn[d][1];
            if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) KnightAtt[s] |= BIT(SQ(ff, rr));
            rr = r + kg[d][0];
            ff = f + kg[d][1];
            if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) KingAtt[s] |= BIT(SQ(ff, rr));
        }
        PawnAtt[WHITE][s] = shift_ne(BIT(s)) | shift_nw(BIT(s));
        PawnAtt[BLACK][s] = shift_se(BIT(s)) | shift_sw(BIT(s));
        RookMask[s] = ray_mask(s, 1, 0) | ray_mask(s, -1, 0) | ray_mask(s, 0, 1) | ray_mask(s, 0, -1);
        BishopMask[s] = ray_mask(s, 1, 1) | ray_mask(s, 1, -1) | ray_mask(s, -1, 1) | ray_mask(s, -1, -1);
        RookRel[s] = sliding_attacks(s, 0, RookDirs);
        BishopRel[s] = sliding_attacks(s, 0, BishopDirs);
        U64 k = KingAtt[s] | BIT(s);
        KingZone[WHITE][s] = k | shift_north(k) | shift_north(shift_north(k));
        KingZone[BLACK][s] = k | shift_south(k) | shift_south(shift_south(k));
        U64 adj = shift_east(BIT(s)) | shift_west(BIT(s));
        OutpostMask[WHITE][s] = fill_north(adj);
        OutpostMask[BLACK][s] = fill_south(adj);
    }
    for (int a = 0; a < 64; a++)
        for (int d = 0; d < 8; d++) {
            U64 ray = 0, between = 0;
            int r = a >> 3, f = a & 7;
            for (int rr = r + dirs[d][0], ff = f + dirs[d][1]; rr >= 0 && rr < 8 && ff >= 0 && ff < 8;
                 rr += dirs[d][0], ff += dirs[d][1]) ray |= BIT(SQ(ff, rr));
            for (int rr = r - dirs[d][0], ff = f - dirs[d][1]; rr >= 0 && rr < 8 && ff >= 0 && ff < 8;
                 rr -= dirs[d][0], ff -= dirs[d][1]) ray |= BIT(SQ(ff, rr));
            for (int rr = r + dirs[d][0], ff = f + dirs[d][1]; rr >= 0 && rr < 8 && ff >= 0 && ff < 8;
                 rr += dirs[d][0], ff += dirs[d][1]) {
                int s = SQ(ff, rr);
                Between[a][s] = between;
                Line[a][s] = ray | BIT(a);
                between |= BIT(s);
            }
        }
    RookOffset[0] = BishopOffset[0] = 0;
    for (int s = 0; s < 64; s++) {
        RookOffset[s + 1] = RookOffset[s] + (1 << POPCNT(RookMask[s]));
        BishopOffset[s + 1] = BishopOffset[s] + (1 << POPCNT(BishopMask[s]));
    }
    __builtin_cpu_init();
    UsePext = __builtin_cpu_supports("bmi2") ? 1 : 0;
    if (UsePext) {
        RookTab = malloc((size_t)RookOffset[64] * sizeof(U64));
        BishopTab = malloc((size_t)BishopOffset[64] * sizeof(U64));
        if (!RookTab || !BishopTab) {
            UsePext = 0;
            free(RookTab);
            free(BishopTab);
            RookTab = BishopTab = NULL;
        } else {
            for (int s = 0; s < 64; s++) {
                U64 occ = 0;
                do {
                    RookTab[RookOffset[s] + (int)pext_sw(occ, RookMask[s])] = sliding_attacks(s, occ, RookDirs);
                    occ = (occ - RookMask[s]) & RookMask[s];
                } while (occ);
                occ = 0;
                do {
                    BishopTab[BishopOffset[s] + (int)pext_sw(occ, BishopMask[s])] = sliding_attacks(s, occ, BishopDirs);
                    occ = (occ - BishopMask[s]) & BishopMask[s];
                } while (occ);
            }
        }
    }
    for (int s = 0; s < 64; s++) CastleMask[s] = 15;
    CastleMask[0] = 15 ^ CASTLE_WQ;
    CastleMask[4] = 15 ^ (CASTLE_WK | CASTLE_WQ);
    CastleMask[7] = 15 ^ CASTLE_WK;
    CastleMask[56] = 15 ^ CASTLE_BQ;
    CastleMask[60] = 15 ^ (CASTLE_BK | CASTLE_BQ);
    CastleMask[63] = 15 ^ CASTLE_BK;
    for (int d = 1; d < 64; d++)
        for (int m = 1; m < 64; m++)
            LmrTable[d][m] = (d < 2 || m < 3) ? 0 : (int)(0.5 + log((double)d) * log((double)m) / 2.0);
}

/* ------------------------------------------------------------------ */
/* zobrist + piece-square tables                                      */
/* ------------------------------------------------------------------ */

static U64 ZPiece[2][6][64], ZCastle[16], ZEP[8], ZSide, ZKing[2][64];
static int PST_MG[2][6][64], PST_EG[2][6][64];

static U64 rngState = 0x8F3F73B49C6F1D2AULL;

static U64 rnd64(void) {
    U64 z = (rngState += 0x9E3779B97F4A7C15ULL);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
}

static INLINE U64 mix64(U64 x) {
    x ^= x >> 33;
    x *= 0xFF51AFD7ED558CCDULL;
    x ^= x >> 33;
    return x;
}

/* Piece-square tables for white, index 0 = a8 ... 63 = h1 (PeSTO-style). */
static const int MG_PAWN[64] = {
    0, 0, 0, 0, 0, 0, 0, 0,
    98, 134, 61, 95, 68, 126, 34, -11,
    -6, 7, 26, 31, 65, 56, 25, -20,
    -14, 13, 6, 21, 23, 12, 17, -23,
    -27, -2, -5, 12, 17, 6, 10, -25,
    -26, -4, -4, -10, 3, 3, 33, -12,
    -35, -1, -20, -23, -15, 24, 38, -22,
    0, 0, 0, 0, 0, 0, 0, 0};
static const int EG_PAWN[64] = {
    0, 0, 0, 0, 0, 0, 0, 0,
    213, 324, 208, 250, 259, 307, 332, 19,
    27, 71, 50, 81, 64, 54, 37, -27,
    -4, 21, 31, 45, 33, 20, 9, -10,
    -9, 5, 10, 21, 20, 5, 4, -9,
    -3, 1, 6, 9, 7, 2, -3, -5,
    -6, 5, -2, -2, -5, -2, 6, -8,
    0, 0, 0, 0, 0, 0, 0, 0};
static const int MG_KNIGHT[64] = {
    -167, -89, -34, -49, 61, -97, -15, -107,
    -73, -41, 72, 36, 23, 62, 7, -17,
    -47, 60, 37, 65, 84, 129, 73, 44,
    -9, 17, 19, 53, 37, 69, 18, 22,
    -13, 4, 16, 13, 28, 19, 21, -8,
    -23, -9, 12, 10, 19, 17, 25, -16,
    -29, -53, -12, -3, -1, 18, -14, -19,
    -105, -21, -58, -33, -17, -28, -19, -23};
static const int EG_KNIGHT[64] = {
    -58, -38, -13, -28, -31, -27, -63, -99,
    -25, -8, -25, -2, -9, -25, -24, -52,
    -24, -20, 10, 9, -1, -9, -19, -41,
    -17, 3, 22, 22, 22, 11, 8, -18,
    -18, -6, 16, 25, 16, 17, 4, -18,
    -23, -3, -1, 15, 10, -3, -20, -22,
    -42, -20, -10, -5, -2, -20, -23, -44,
    -29, -51, -23, -15, -22, -18, -50, -64};
static const int MG_BISHOP[64] = {
    -29, 4, -82, -37, -25, -42, 7, -8,
    -26, 16, -18, -13, 30, 59, 18, -47,
    -16, 37, 43, 40, 35, 50, 37, -2,
    -4, 5, 19, 50, 37, 37, 7, -2,
    -6, 13, 13, 26, 34, 12, 10, 4,
    0, 15, 15, 15, 14, 27, 18, 10,
    4, 15, 16, 0, 7, 21, 33, 1,
    -33, -3, -14, -21, -13, -12, -39, -21};
static const int EG_BISHOP[64] = {
    -14, -21, -11, -8, -7, -9, -17, -24,
    -8, -4, 7, -12, -3, -13, -4, -14,
    2, -8, 0, -1, -2, 6, 0, 4,
    -3, 9, 12, 9, 14, 10, 3, 2,
    -6, 3, 13, 19, 7, 10, -3, -9,
    -12, -3, 8, 10, 13, 3, -7, -15,
    -14, -18, -7, -1, 4, -9, -15, -27,
    -23, -9, -23, -5, -9, -16, -5, -17};
static const int MG_ROOK[64] = {
    32, 42, 32, 51, 63, 9, 31, 43,
    27, 32, 58, 62, 80, 67, 26, 44,
    -5, 19, 26, 36, 17, 45, 61, 16,
    -24, -11, 7, 26, 24, 35, -8, -20,
    -36, -26, -12, -1, 9, -7, 6, -23,
    -45, -25, -16, -17, 3, 0, -5, -33,
    -44, -16, -20, -9, -1, 11, -6, -71,
    -19, -13, 1, 17, 16, 7, -37, -26};
static const int EG_ROOK[64] = {
    13, 10, 18, 15, 12, 12, 8, 5,
    11, 13, 13, 11, -3, 3, 8, 3,
    7, 7, 7, 5, 4, -3, -5, -3,
    4, 3, 13, 1, 2, 1, -1, 2,
    3, 5, 8, 4, -5, -6, -8, -11,
    -4, 0, -5, -1, -7, -12, -8, -16,
    -6, -6, 0, 2, -9, -9, -11, -3,
    -9, 2, 3, -1, -5, -13, 4, -20};
static const int MG_QUEEN[64] = {
    -28, 0, 29, 12, 59, 44, 43, 45,
    -24, -39, -5, 1, -16, 57, 28, 54,
    -13, -17, 7, 8, 29, 56, 47, 57,
    -27, -27, -16, -16, -1, 17, -2, 1,
    -9, -26, -9, -10, -2, -4, 3, -3,
    -14, 2, -11, -2, -5, 2, 14, 5,
    -35, -8, 11, 2, 8, 15, -3, 1,
    -1, -18, -9, 10, -15, -25, -31, -50};
static const int EG_QUEEN[64] = {
    -9, 22, 22, 27, 27, 19, 10, 20,
    -17, 20, 32, 41, 58, 25, 30, 0,
    -20, 6, 9, 49, 47, 35, 19, 9,
    3, 22, 24, 45, 57, 40, 57, 36,
    -18, 28, 19, 47, 31, 34, 39, 23,
    -16, -27, 15, 6, 9, 17, 10, 5,
    -22, -23, -30, -16, -16, -23, -36, -32,
    -33, -28, -22, -43, -5, -32, -20, -41};
static const int MG_KING[64] = {
    -65, 23, 16, -15, -56, -34, 2, 13,
    29, -1, -20, -7, -8, -4, -38, -29,
    -9, 24, 2, -16, -20, 6, 22, -22,
    -17, -20, -12, -27, -30, -25, -14, -36,
    -49, -1, -27, -39, -46, -44, -33, -51,
    -14, -14, -22, -46, -44, -30, -15, -27,
    1, 7, -8, -64, -43, -16, 9, 8,
    -15, 36, 12, -54, 8, -28, 24, 14};
static const int EG_KING[64] = {
    -74, -35, -18, -18, -11, 15, 4, -17,
    -12, 17, 14, 17, 17, 38, 23, 11,
    10, 17, 23, 15, 20, 45, 44, 13,
    -8, 22, 24, 27, 26, 33, 26, 3,
    -18, -4, 21, 24, 27, 23, 9, -11,
    -19, -3, 11, 21, 23, 16, 7, -9,
    -27, -11, 4, 13, 14, 4, -5, -17,
    -53, -34, -21, -11, -28, -14, -24, -43};

static void init_eval_tables(void) {
    static const int *mgT[6] = {MG_PAWN, MG_KNIGHT, MG_BISHOP, MG_ROOK, MG_QUEEN, MG_KING};
    static const int *egT[6] = {EG_PAWN, EG_KNIGHT, EG_BISHOP, EG_ROOK, EG_QUEEN, EG_KING};
    static const int mgMat[6] = {82, 337, 365, 477, 1025, 0};
    static const int egMat[6] = {94, 281, 297, 512, 936, 0};
    for (int p = 0; p < 6; p++)
        for (int s = 0; s < 64; s++) {
            PST_MG[WHITE][p][s] = mgMat[p] + mgT[p][s ^ 56];
            PST_EG[WHITE][p][s] = egMat[p] + egT[p][s ^ 56];
            PST_MG[BLACK][p][s] = mgMat[p] + mgT[p][s];
            PST_EG[BLACK][p][s] = egMat[p] + egT[p][s];
        }
    for (int c = 0; c < 2; c++)
        for (int p = 0; p < 6; p++)
            for (int s = 0; s < 64; s++) ZPiece[c][p][s] = rnd64();
    for (int c = 0; c < 2; c++)
        for (int s = 0; s < 64; s++) ZKing[c][s] = rnd64();
    for (int i = 0; i < 16; i++) ZCastle[i] = rnd64();
    for (int i = 0; i < 8; i++) ZEP[i] = rnd64();
    ZSide = rnd64();
}

/* ------------------------------------------------------------------ */
/* position                                                           */
/* ------------------------------------------------------------------ */

typedef struct {
    U64 bb[2][6];
    U64 occ[2];
    U64 all;
    S8 board[64];
    int side, ep, castle, fifty, ply;
    int ksq[2];
    U64 key, pawnKey;
    int mg[2], eg[2];
} Pos;

typedef struct {
    int move, castle, ep, fifty, captured;
    int mg[2], eg[2];
    U64 key, pawnKey;
} Undo;

static Pos pos;

static int is_attacked_occ(const Pos *p, int sq, int by, U64 occ);
static void unmake_move(Pos *p, const Undo *u);

/* Recompute every derived field (occupancy, keys, PST sums, king squares). */
static void pos_finish(Pos *p) {
    p->occ[WHITE] = p->occ[BLACK] = 0;
    for (int pc = 0; pc < 6; pc++) {
        p->occ[WHITE] |= p->bb[WHITE][pc];
        p->occ[BLACK] |= p->bb[BLACK][pc];
    }
    p->all = p->occ[WHITE] | p->occ[BLACK];
    p->key = 0;
    p->pawnKey = 0;
    p->mg[WHITE] = p->mg[BLACK] = p->eg[WHITE] = p->eg[BLACK] = 0;
    p->ksq[WHITE] = p->ksq[BLACK] = -1;
    for (int c = 0; c < 2; c++)
        for (int pc = 0; pc < 6; pc++) {
            U64 b = p->bb[c][pc];
            while (b) {
                int s = LSB(b);
                POP_LSB(b);
                p->board[s] = (S8)pc;
                p->key ^= ZPiece[c][pc][s];
                p->mg[c] += PST_MG[c][pc][s];
                p->eg[c] += PST_EG[c][pc][s];
                if (pc == PAWN) p->pawnKey ^= ZPiece[c][PAWN][s];
                if (pc == KING) {
                    p->ksq[c] = s;
                    p->pawnKey ^= ZKing[c][s];
                }
            }
        }
    if (p->side == BLACK) p->key ^= ZSide;
    p->key ^= ZCastle[p->castle];
    if (p->ep >= 0) p->key ^= ZEP[FILE_OF(p->ep)];
}

/* Accepts "w"/"b" or "white"/"black" for the side to move.  Returns 0 on a malformed board. */
static int parse_fen(Pos *p, const char *fen) {
    memset(p, 0, sizeof *p);
    for (int i = 0; i < 64; i++) p->board[i] = NO_PIECE;
    p->ep = -1;
    const char *s = fen;
    int r = 7, f = 0;
    for (; *s && *s != ' '; s++) {
        char c = *s;
        if (c == '/') {
            r--;
            f = 0;
            if (r < 0) return 0;
        } else if (c >= '1' && c <= '8') {
            f += c - '0';
            if (f > 8) return 0;
        } else {
            int pc, col;
            if (f > 7 || r < 0) return 0;
            switch (c) {
                case 'P': pc = PAWN; col = WHITE; break;
                case 'N': pc = KNIGHT; col = WHITE; break;
                case 'B': pc = BISHOP; col = WHITE; break;
                case 'R': pc = ROOK; col = WHITE; break;
                case 'Q': pc = QUEEN; col = WHITE; break;
                case 'K': pc = KING; col = WHITE; break;
                case 'p': pc = PAWN; col = BLACK; break;
                case 'n': pc = KNIGHT; col = BLACK; break;
                case 'b': pc = BISHOP; col = BLACK; break;
                case 'r': pc = ROOK; col = BLACK; break;
                case 'q': pc = QUEEN; col = BLACK; break;
                case 'k': pc = KING; col = BLACK; break;
                default: return 0;
            }
            p->bb[col][pc] |= BIT(SQ(f, r));
            f++;
        }
    }
    while (*s == ' ') s++;
    if (*s == 'w' || !strncmp(s, "white", 5)) p->side = WHITE;
    else if (*s == 'b' || !strncmp(s, "black", 5)) p->side = BLACK;
    else return 0;
    while (*s && *s != ' ') s++;
    while (*s == ' ') s++;
    for (; *s && *s != ' '; s++) {
        if (*s == 'K') p->castle |= CASTLE_WK;
        else if (*s == 'Q') p->castle |= CASTLE_WQ;
        else if (*s == 'k') p->castle |= CASTLE_BK;
        else if (*s == 'q') p->castle |= CASTLE_BQ;
    }
    while (*s && *s != ' ') s++;
    while (*s == ' ') s++;
    if (*s && *s != '-') {
        if (s[0] >= 'a' && s[0] <= 'h' && s[1] >= '1' && s[1] <= '8') p->ep = SQ(s[0] - 'a', s[1] - '1');
        else return 0;
    }
    while (*s && *s != ' ') s++;
    while (*s == ' ') s++;
    if (*s) p->fifty = MAX(0, MIN(100, atoi(s)));
    pos_finish(p);
    if (POPCNT(p->bb[WHITE][KING]) != 1 || POPCNT(p->bb[BLACK][KING]) != 1) return 0;
    if ((p->bb[WHITE][PAWN] | p->bb[BLACK][PAWN]) & (RankBB[0] | RankBB[7])) return 0;
    /* castling rights must match the piece placement */
    {
        int old = p->castle;
        int wr = (p->ksq[WHITE] == 4 && p->occ[WHITE] & BIT(7) && p->board[7] == ROOK);
        int wq = (p->ksq[WHITE] == 4 && p->occ[WHITE] & BIT(0) && p->board[0] == ROOK);
        int br = (p->ksq[BLACK] == 60 && p->occ[BLACK] & BIT(63) && p->board[63] == ROOK);
        int bq = (p->ksq[BLACK] == 60 && p->occ[BLACK] & BIT(56) && p->board[56] == ROOK);
        if (!wr) p->castle &= ~CASTLE_WK;
        if (!wq) p->castle &= ~CASTLE_WQ;
        if (!br) p->castle &= ~CASTLE_BK;
        if (!bq) p->castle &= ~CASTLE_BQ;
        if (p->castle != old) p->key ^= ZCastle[old] ^ ZCastle[p->castle];
    }
    return 1;
}

/* Returns 0 for an illegal en passant capture (the only move whose legality
 * is not settled by the generator). */
static int make_move(Pos *p, int m, Undo *u) {
    const int us = p->side, them = us ^ 1, from = FROM(m), to = TO(m), flag = FLAG(m);
    const U64 fromBB = BIT(from), toBB = BIT(to), ft = fromBB | toBB;
    const int pc = p->board[from];
    const int captured = flag >= FLAG_PROMOC_N ? (flag == FLAG_EP ? PAWN : p->board[to]) : NO_PIECE;

    u->move = m;
    u->castle = p->castle;
    u->ep = p->ep;
    u->fifty = p->fifty;
    u->captured = captured;
    u->key = p->key;
    u->pawnKey = p->pawnKey;
    u->mg[0] = p->mg[0];
    u->mg[1] = p->mg[1];
    u->eg[0] = p->eg[0];
    u->eg[1] = p->eg[1];

    U64 key = p->key ^ ZSide;
    if (p->ep >= 0) key ^= ZEP[FILE_OF(p->ep)];
    p->ep = -1;

    if (captured != NO_PIECE) {
        int capSq = flag == FLAG_EP ? (us == WHITE ? to - 8 : to + 8) : to;
        U64 capBB = BIT(capSq);
        p->bb[them][captured] ^= capBB;
        p->occ[them] ^= capBB;
        p->board[capSq] = NO_PIECE;
        key ^= ZPiece[them][captured][capSq];
        p->mg[them] -= PST_MG[them][captured][capSq];
        p->eg[them] -= PST_EG[them][captured][capSq];
        if (captured == PAWN) p->pawnKey ^= ZPiece[them][PAWN][capSq];
    }

    p->bb[us][pc] ^= ft;
    p->occ[us] ^= ft;
    p->board[from] = NO_PIECE;
    key ^= ZPiece[us][pc][from];
    p->mg[us] += PST_MG[us][pc][to] - PST_MG[us][pc][from];
    p->eg[us] += PST_EG[us][pc][to] - PST_EG[us][pc][from];
    if (pc == PAWN) p->pawnKey ^= ZPiece[us][PAWN][from] ^ ZPiece[us][PAWN][to];
    if (pc == KING) {
        p->ksq[us] = to;
        p->pawnKey ^= ZKing[us][from] ^ ZKing[us][to];
    }

    if (FLAG_IS_PROMO(flag)) {
        int np = KNIGHT + (flag & 3);
        p->bb[us][PAWN] ^= toBB;
        p->bb[us][np] ^= toBB;
        p->board[to] = (S8)np;
        key ^= ZPiece[us][np][to]; /* the pawn was only removed from `from`, never added on `to` */
        p->pawnKey ^= ZPiece[us][PAWN][to];
        p->mg[us] += PST_MG[us][np][to] - PST_MG[us][PAWN][to];
        p->eg[us] += PST_EG[us][np][to] - PST_EG[us][PAWN][to];
    } else {
        p->board[to] = (S8)pc;
        key ^= ZPiece[us][pc][to];
        if (flag == FLAG_DPUSH) {
            p->ep = (from + to) >> 1;
            key ^= ZEP[FILE_OF(to)];
        }
    }

    if (flag == FLAG_KCASTLE || flag == FLAG_QCASTLE) {
        int rf = flag == FLAG_KCASTLE ? from + 3 : from - 4;
        int rt = flag == FLAG_KCASTLE ? from + 1 : from - 1;
        U64 rft = BIT(rf) | BIT(rt);
        p->bb[us][ROOK] ^= rft;
        p->occ[us] ^= rft;
        p->board[rf] = NO_PIECE;
        p->board[rt] = ROOK;
        key ^= ZPiece[us][ROOK][rf] ^ ZPiece[us][ROOK][rt];
        p->mg[us] += PST_MG[us][ROOK][rt] - PST_MG[us][ROOK][rf];
        p->eg[us] += PST_EG[us][ROOK][rt] - PST_EG[us][ROOK][rf];
    }

    if (p->castle) {
        key ^= ZCastle[p->castle];
        p->castle &= CastleMask[from] & CastleMask[to];
        key ^= ZCastle[p->castle];
    }
    p->key = key;
    p->fifty = (pc == PAWN || captured != NO_PIECE) ? 0 : p->fifty + 1;
    p->side = them;
    p->ply++;
    p->all = p->occ[WHITE] | p->occ[BLACK];

    if (flag == FLAG_EP && is_attacked_occ(p, p->ksq[us], them, p->all)) {
        unmake_move(p, u);
        return 0;
    }
    return 1;
}

static void unmake_move(Pos *p, const Undo *u) {
    const int m = u->move, flag = FLAG(m), from = FROM(m), to = TO(m);
    p->side ^= 1;
    p->ply--;
    const int us = p->side, them = us ^ 1;
    p->castle = u->castle;
    p->ep = u->ep;
    p->fifty = u->fifty;
    p->key = u->key;
    p->pawnKey = u->pawnKey;
    p->mg[0] = u->mg[0];
    p->mg[1] = u->mg[1];
    p->eg[0] = u->eg[0];
    p->eg[1] = u->eg[1];

    if (FLAG_IS_PROMO(flag)) {
        p->bb[us][KNIGHT + (flag & 3)] ^= BIT(to);
        p->bb[us][PAWN] ^= BIT(from);
    } else {
        int pc = p->board[to];
        p->bb[us][pc] ^= BIT(from) | BIT(to);
    }
    p->occ[us] ^= BIT(from) | BIT(to);
    p->board[from] = FLAG_IS_PROMO(flag) ? PAWN : p->board[to];
    p->board[to] = NO_PIECE;
    if (p->board[from] == KING) p->ksq[us] = from;

    if (u->captured != NO_PIECE) {
        int capSq = flag == FLAG_EP ? (us == WHITE ? to - 8 : to + 8) : to;
        p->bb[them][u->captured] |= BIT(capSq);
        p->occ[them] |= BIT(capSq);
        p->board[capSq] = (S8)u->captured;
    }
    if (flag == FLAG_KCASTLE || flag == FLAG_QCASTLE) {
        int rf = flag == FLAG_KCASTLE ? from + 3 : from - 4;
        int rt = flag == FLAG_KCASTLE ? from + 1 : from - 1;
        U64 rft = BIT(rf) | BIT(rt);
        p->bb[us][ROOK] ^= rft;
        p->occ[us] ^= rft;
        p->board[rt] = NO_PIECE;
        p->board[rf] = ROOK;
    }
    p->all = p->occ[WHITE] | p->occ[BLACK];
}

static void make_null(Pos *p, Undo *u) {
    u->move = 0;
    u->ep = p->ep;
    u->key = p->key;
    u->fifty = p->fifty;
    u->captured = NO_PIECE;
    if (p->ep >= 0) p->key ^= ZEP[FILE_OF(p->ep)];
    p->ep = -1;
    p->key ^= ZSide;
    p->side ^= 1;
    p->ply++;
    p->fifty = 0;
}

static void unmake_null(Pos *p, const Undo *u) {
    p->side ^= 1;
    p->ply--;
    p->ep = u->ep;
    p->key = u->key;
    p->fifty = u->fifty;
}

/* ------------------------------------------------------------------ */
/* attack queries                                                     */
/* ------------------------------------------------------------------ */

static INLINE int is_attacked_occ(const Pos *p, int sq, int by, U64 occ) {
    if (PawnAtt[by ^ 1][sq] & p->bb[by][PAWN]) return 1;
    if (KnightAtt[sq] & p->bb[by][KNIGHT]) return 1;
    if (KingAtt[sq] & p->bb[by][KING]) return 1;
    U64 bq = p->bb[by][BISHOP] | p->bb[by][QUEEN];
    if (bq && (BishopRel[sq] & bq) && (bishop_att(sq, occ) & bq)) return 1;
    U64 rq = p->bb[by][ROOK] | p->bb[by][QUEEN];
    if (rq && (RookRel[sq] & rq) && (rook_att(sq, occ) & rq)) return 1;
    return 0;
}

static INLINE int is_attacked(const Pos *p, int sq, int by) {
    return is_attacked_occ(p, sq, by, p->all);
}

static U64 attackers_to(const Pos *p, int sq, U64 occ) {
    U64 bishops = p->bb[WHITE][BISHOP] | p->bb[BLACK][BISHOP];
    U64 rooks = p->bb[WHITE][ROOK] | p->bb[BLACK][ROOK];
    U64 queens = p->bb[WHITE][QUEEN] | p->bb[BLACK][QUEEN];
    return ((PawnAtt[WHITE][sq] & p->bb[BLACK][PAWN]) | (PawnAtt[BLACK][sq] & p->bb[WHITE][PAWN]) |
            (KnightAtt[sq] & (p->bb[WHITE][KNIGHT] | p->bb[BLACK][KNIGHT])) |
            (KingAtt[sq] & (p->bb[WHITE][KING] | p->bb[BLACK][KING])) |
            (bishop_att(sq, occ) & (bishops | queens)) | (rook_att(sq, occ) & (rooks | queens)));
}

static U64 pinned_pieces(const Pos *p, int us) {
    int ksq = p->ksq[us], them = us ^ 1;
    U64 pinned = 0;
    U64 snipers = (RookRel[ksq] & (p->bb[them][ROOK] | p->bb[them][QUEEN])) |
                  (BishopRel[ksq] & (p->bb[them][BISHOP] | p->bb[them][QUEEN]));
    while (snipers) {
        int s = LSB(snipers);
        POP_LSB(snipers);
        U64 b = Between[ksq][s] & p->all;
        if (b && !MORE_THAN_ONE(b)) pinned |= b & p->occ[us];
    }
    return pinned;
}

/* All squares attacked by side `by`, given an occupancy (use occ ^ kingBB to see through a king). */
static U64 attacked_by(const Pos *p, int by, U64 occ) {
    U64 att = 0, b;
    U64 pawns = p->bb[by][PAWN];
    att |= by == WHITE ? (shift_ne(pawns) | shift_nw(pawns)) : (shift_se(pawns) | shift_sw(pawns));
    b = p->bb[by][KNIGHT];
    while (b) {
        att |= KnightAtt[LSB(b)];
        POP_LSB(b);
    }
    att |= KingAtt[p->ksq[by]];
    b = p->bb[by][BISHOP] | p->bb[by][QUEEN];
    while (b) {
        att |= bishop_att(LSB(b), occ);
        POP_LSB(b);
    }
    b = p->bb[by][ROOK] | p->bb[by][QUEEN];
    while (b) {
        att |= rook_att(LSB(b), occ);
        POP_LSB(b);
    }
    return att;
}

/* True when neither side can force mate: bare kings, a lone minor, or only bishops on one colour. */
static int insufficient_material(const Pos *p) {
    U64 pawns = p->bb[WHITE][PAWN] | p->bb[BLACK][PAWN];
    U64 rooks = p->bb[WHITE][ROOK] | p->bb[BLACK][ROOK];
    U64 queens = p->bb[WHITE][QUEEN] | p->bb[BLACK][QUEEN];
    U64 knights = p->bb[WHITE][KNIGHT] | p->bb[BLACK][KNIGHT];
    U64 bishops = p->bb[WHITE][BISHOP] | p->bb[BLACK][BISHOP];
    U64 minors = knights | bishops;
    if (pawns | rooks | queens) return 0;
    if (!minors) return 1;
    if (!MORE_THAN_ONE(minors)) return 1;
    if (!knights) {
        U64 dark = 0xAA55AA55AA55AA55ULL;
        if (!(bishops & dark) || !(bishops & ~dark)) return 1;
    }
    return 0;
}

/* Non-pawn material that makes a zugzwang unlikely: a major piece or two minors. */
static int has_attackers(const Pos *p, int c) {
    U64 np = p->bb[c][KNIGHT] | p->bb[c][BISHOP] | p->bb[c][ROOK] | p->bb[c][QUEEN];
    if (!np) return 0;
    if (p->bb[c][ROOK] | p->bb[c][QUEEN]) return 1;
    return POPCNT(np) >= 2;
}

/* ------------------------------------------------------------------ */
/* move generation                                                    */
/* ------------------------------------------------------------------ */

typedef struct {
    int moves[MAX_MOVE];
    int scores[MAX_MOVE];
    int count, idx, stage, ttMove, qs;
} MoveList;

static INLINE void add_move(MoveList *ml, int m) {
    ml->moves[ml->count++] = m;
}

static INLINE void add_moves_bb(MoveList *ml, int from, U64 att, U64 enemy) {
    while (att) {
        int t = LSB(att);
        POP_LSB(att);
        add_move(ml, MOVE(from, t, (enemy & BIT(t)) ? FLAG_CAPTURE : FLAG_QUIET));
    }
}

static INLINE void add_pawn_captures(MoveList *ml, int from, U64 att, int lastRank, int allPromos) {
    while (att) {
        int t = LSB(att);
        POP_LSB(att);
        if (RANK_OF(t) == lastRank) {
            add_move(ml, MOVE(from, t, FLAG_PROMOC_Q));
            if (allPromos) {
                add_move(ml, MOVE(from, t, FLAG_PROMOC_N));
                add_move(ml, MOVE(from, t, FLAG_PROMOC_R));
                add_move(ml, MOVE(from, t, FLAG_PROMOC_B));
            }
        } else
            add_move(ml, MOVE(from, t, FLAG_CAPTURE));
    }
}

/* Appends pseudo-legal moves (all legal except en passant, which make_move validates).
 * Only called when the side to move is not in check. */
static void gen_moves(const Pos *p, MoveList *ml, int mode) {
    const int us = p->side, them = us ^ 1, ksq = p->ksq[us];
    const U64 enemy = p->occ[them], all = p->all, empty = ~all;
    const U64 pinned = pinned_pieces(p, us);
    const int up = us == WHITE ? 8 : -8;
    const int lastRank = us == WHITE ? 7 : 0;
    const U64 target = mode == GEN_CAPS ? enemy : mode == GEN_QUIETS ? empty : (enemy | empty);
    U64 b;

    {
        U64 danger = attacked_by(p, them, all ^ BIT(ksq));
        U64 k = KingAtt[ksq] & target & ~danger;
        while (k) {
            int t = LSB(k);
            POP_LSB(k);
            add_move(ml, MOVE(ksq, t, (enemy & BIT(t)) ? FLAG_CAPTURE : FLAG_QUIET));
        }
    }
    b = p->bb[us][KNIGHT];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = KnightAtt[s] & target;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
    b = p->bb[us][BISHOP];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = bishop_att(s, all) & target;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
    b = p->bb[us][ROOK];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = rook_att(s, all) & target;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
    b = p->bb[us][QUEEN];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = (bishop_att(s, all) | rook_att(s, all)) & target;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }

    b = p->bb[us][PAWN];
    if (mode != GEN_QUIETS) {
        U64 c = b;
        while (c) {
            int s = LSB(c);
            POP_LSB(c);
            U64 att = PawnAtt[us][s] & enemy;
            if (BIT(s) & pinned) att &= Line[ksq][s];
            add_pawn_captures(ml, s, att, lastRank, mode == GEN_ALL);
        }
        if (p->ep >= 0) {
            U64 e = b & PawnAtt[them][p->ep];
            while (e) {
                int s = LSB(e);
                POP_LSB(e);
                add_move(ml, MOVE(s, p->ep, FLAG_EP));
            }
        }
    }
    {
        U64 one = us == WHITE ? (b << 8) : (b >> 8);
        U64 two;
        one &= empty;
        two = us == WHITE ? ((one & RankBB[2]) << 8) : ((one & RankBB[5]) >> 8);
        two &= empty;
        if (mode != GEN_CAPS)
            while (two) {
                int t = LSB(two);
                POP_LSB(two);
                int s = t - 2 * up;
                if ((BIT(s) & pinned) && !(Line[ksq][s] & BIT(t))) continue;
                add_move(ml, MOVE(s, t, FLAG_DPUSH));
            }
        while (one) {
            int t = LSB(one);
            POP_LSB(one);
            int s = t - up;
            if ((BIT(s) & pinned) && !(Line[ksq][s] & BIT(t))) continue;
            if (RANK_OF(t) == lastRank) {
                if (mode == GEN_ALL) {
                    add_move(ml, MOVE(s, t, FLAG_PROMO_Q));
                    add_move(ml, MOVE(s, t, FLAG_PROMO_N));
                    add_move(ml, MOVE(s, t, FLAG_PROMO_R));
                    add_move(ml, MOVE(s, t, FLAG_PROMO_B));
                } else if (mode == GEN_CAPS)
                    add_move(ml, MOVE(s, t, FLAG_PROMO_Q));
            } else if (mode != GEN_CAPS)
                add_move(ml, MOVE(s, t, FLAG_QUIET));
        }
    }

    if (mode != GEN_CAPS) {
        if (us == WHITE) {
            if ((p->castle & CASTLE_WK) && ksq == 4 && !(all & 0x60ULL) && !is_attacked(p, 5, BLACK) &&
                !is_attacked(p, 6, BLACK))
                add_move(ml, MOVE(4, 6, FLAG_KCASTLE));
            if ((p->castle & CASTLE_WQ) && ksq == 4 && !(all & 0x0EULL) && !is_attacked(p, 3, BLACK) &&
                !is_attacked(p, 2, BLACK))
                add_move(ml, MOVE(4, 2, FLAG_QCASTLE));
        } else {
            if ((p->castle & CASTLE_BK) && ksq == 60 && !(all & 0x6000000000000000ULL) &&
                !is_attacked(p, 61, WHITE) && !is_attacked(p, 62, WHITE))
                add_move(ml, MOVE(60, 62, FLAG_KCASTLE));
            if ((p->castle & CASTLE_BQ) && ksq == 60 && !(all & 0x0E00000000000000ULL) &&
                !is_attacked(p, 59, WHITE) && !is_attacked(p, 58, WHITE))
                add_move(ml, MOVE(60, 58, FLAG_QCASTLE));
        }
    }
}

/* All legal replies to a check. */
static void gen_evasions(const Pos *p, MoveList *ml) {
    const int us = p->side, them = us ^ 1, ksq = p->ksq[us];
    const U64 enemy = p->occ[them], all = p->all, empty = ~all;
    U64 checkers = attackers_to(p, ksq, all) & enemy;
    U64 danger = attacked_by(p, them, all ^ BIT(ksq));
    U64 b = KingAtt[ksq] & ~p->occ[us] & ~danger;
    while (b) {
        int t = LSB(b);
        POP_LSB(b);
        add_move(ml, MOVE(ksq, t, (enemy & BIT(t)) ? FLAG_CAPTURE : FLAG_QUIET));
    }
    if (MORE_THAN_ONE(checkers)) return;
    int csq = LSB(checkers);
    U64 mask = checkers | Between[ksq][csq];
    const U64 pinned = pinned_pieces(p, us);
    const int up = us == WHITE ? 8 : -8;
    const int lastRank = us == WHITE ? 7 : 0;

    U64 pawns = p->bb[us][PAWN];
    U64 two = us == WHITE ? ((((pawns << 8) & empty) & RankBB[2]) << 8)
                          : ((((pawns >> 8) & empty) & RankBB[5]) >> 8);
    two &= empty & mask;
    while (two) {
        int t = LSB(two);
        POP_LSB(two);
        int s = t - 2 * up;
        if ((BIT(s) & pinned) && !(Line[ksq][s] & BIT(t))) continue;
        add_move(ml, MOVE(s, t, FLAG_DPUSH));
    }
    U64 one = (us == WHITE ? (pawns << 8) : (pawns >> 8)) & empty & mask;
    while (one) {
        int t = LSB(one);
        POP_LSB(one);
        int s = t - up;
        if ((BIT(s) & pinned) && !(Line[ksq][s] & BIT(t))) continue;
        if (RANK_OF(t) == lastRank) {
            add_move(ml, MOVE(s, t, FLAG_PROMO_Q));
            add_move(ml, MOVE(s, t, FLAG_PROMO_N));
            add_move(ml, MOVE(s, t, FLAG_PROMO_R));
            add_move(ml, MOVE(s, t, FLAG_PROMO_B));
        } else
            add_move(ml, MOVE(s, t, FLAG_QUIET));
    }
    U64 c = pawns & PawnAtt[them][csq];
    while (c) {
        int s = LSB(c);
        POP_LSB(c);
        if ((BIT(s) & pinned) && !(Line[ksq][s] & BIT(csq))) continue;
        add_pawn_captures(ml, s, BIT(csq), lastRank, 1);
    }
    if (p->ep >= 0) {
        U64 e = pawns & PawnAtt[them][p->ep];
        while (e) {
            int s = LSB(e);
            POP_LSB(e);
            add_move(ml, MOVE(s, p->ep, FLAG_EP));
        }
    }
    b = p->bb[us][KNIGHT];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = KnightAtt[s] & mask;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
    b = p->bb[us][BISHOP];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = bishop_att(s, all) & mask;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
    b = p->bb[us][ROOK];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = rook_att(s, all) & mask;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
    b = p->bb[us][QUEEN];
    while (b) {
        int s = LSB(b);
        POP_LSB(b);
        U64 att = (bishop_att(s, all) | rook_att(s, all)) & mask;
        if (BIT(s) & pinned) att &= Line[ksq][s];
        add_moves_bb(ml, s, att, enemy);
    }
}

/* Full legality test for a move that did not come from the generator (e.g. a
 * transposition-table move).  Only valid when the side to move is not in check. */
static int move_legal(const Pos *p, int m) {
    const int us = p->side, them = us ^ 1, from = FROM(m), to = TO(m), flag = FLAG(m);
    const int ksq = p->ksq[us];
    if (from == to) return 0;
    int pc = p->board[from];
    if (pc == NO_PIECE || (pc == KING && ksq != from)) return 0;
    if (!(p->occ[us] & BIT(from)) || (p->occ[us] & BIT(to))) return 0;
    int enemyThere = (p->occ[them] & BIT(to)) != 0;
    int emptyThere = p->board[to] == NO_PIECE;
    int wantFlag = enemyThere ? FLAG_CAPTURE : FLAG_QUIET;

    if (pc == KING) {
        if (flag == FLAG_KCASTLE || flag == FLAG_QCASTLE) {
            if (us == WHITE) {
                if (ksq != 4) return 0;
                if (flag == FLAG_KCASTLE)
                    return to == 6 && (p->castle & CASTLE_WK) && p->board[7] == ROOK && !(p->all & 0x60ULL) &&
                           !is_attacked(p, 5, BLACK) && !is_attacked(p, 6, BLACK);
                return to == 2 && (p->castle & CASTLE_WQ) && p->board[0] == ROOK && !(p->all & 0x0EULL) &&
                       !is_attacked(p, 3, BLACK) && !is_attacked(p, 2, BLACK);
            }
            if (ksq != 60) return 0;
            if (flag == FLAG_KCASTLE)
                return to == 62 && (p->castle & CASTLE_BK) && p->board[63] == ROOK &&
                       !(p->all & 0x6000000000000000ULL) && !is_attacked(p, 61, WHITE) && !is_attacked(p, 62, WHITE);
            return to == 58 && (p->castle & CASTLE_BQ) && p->board[56] == ROOK && !(p->all & 0x0E00000000000000ULL) &&
                   !is_attacked(p, 59, WHITE) && !is_attacked(p, 58, WHITE);
        }
        if (flag != wantFlag || !(KingAtt[ksq] & BIT(to))) return 0;
        return !is_attacked_occ(p, to, them, p->all ^ BIT(ksq));
    }
    if (is_attacked(p, ksq, them)) return 0;
    U64 pinned = pinned_pieces(p, us);
    if ((BIT(from) & pinned) && !(Line[ksq][from] & BIT(to))) return 0;

    switch (pc) {
    case PAWN: {
        int dir = us == WHITE ? 8 : -8;
        int last = us == WHITE ? 7 : 0;
        if (flag == FLAG_EP) return p->ep == to && (PawnAtt[us][from] & BIT(to)) != 0;
        if (flag == FLAG_CAPTURE || IS_PROMO_CAP(m)) {
            if (!(PawnAtt[us][from] & BIT(to)) || !enemyThere) return 0;
            return (RANK_OF(to) == last) == (IS_PROMO_CAP(m) != 0);
        }
        if (flag == FLAG_QUIET || IS_PROMO_PUSH(m)) {
            if (to != from + dir || !emptyThere) return 0;
            return (RANK_OF(to) == last) == (IS_PROMO_PUSH(m) != 0);
        }
        if (flag == FLAG_DPUSH)
            return to == from + 2 * dir && RANK_OF(from) == (us == WHITE ? 1 : 6) && emptyThere &&
                   p->board[from + dir] == NO_PIECE;
        return 0;
    }
    case KNIGHT:
        return flag == wantFlag && (KnightAtt[from] & BIT(to)) != 0;
    case BISHOP:
        return flag == wantFlag && (bishop_att(from, p->all) & BIT(to)) != 0;
    case ROOK:
        return flag == wantFlag && (rook_att(from, p->all) & BIT(to)) != 0;
    default:
        return flag == wantFlag && ((bishop_att(from, p->all) | rook_att(from, p->all)) & BIT(to)) != 0;
    }
}

/* Every legal move for the side to move (evasions when in check). */
static void gen_all(const Pos *p, MoveList *ml) {
    if (is_attacked(p, p->ksq[p->side], p->side ^ 1))
        gen_evasions(p, ml);
    else
        gen_moves(p, ml, GEN_ALL);
}

/* ------------------------------------------------------------------ */
/* static exchange evaluation                                         */
/* ------------------------------------------------------------------ */

/* SEE of a capture/promotion from the mover's point of view. */
static int see(const Pos *p, int m) {
    static const int val[6] = {100, 320, 340, 500, 1000, 20000};
    int from = FROM(m), to = TO(m), flag = FLAG(m);
    int swap[32], d = 0;
    int victim = flag == FLAG_EP ? PAWN : p->board[to];
    if (victim == NO_PIECE) victim = PAWN;
    int attacker = IS_PROMO(m) ? PROMO_PC(m) : p->board[from];
    swap[0] = IS_PROMO(m) ? val[PROMO_PC(m)] - val[PAWN] + val[victim] : val[victim];
    U64 occ = p->all ^ BIT(from);
    U64 attackers = attackers_to(p, to, occ);
    U64 bq = p->bb[WHITE][BISHOP] | p->bb[BLACK][BISHOP] | p->bb[WHITE][QUEEN] | p->bb[BLACK][QUEEN];
    U64 rq = p->bb[WHITE][ROOK] | p->bb[BLACK][ROOK] | p->bb[WHITE][QUEEN] | p->bb[BLACK][QUEEN];
    if (flag == FLAG_EP) occ &= ~BIT(p->side == WHITE ? to - 8 : to + 8);
    int side = p->side ^ 1;
    for (;;) {
        U64 mine = attackers & p->occ[side];
        if (!mine) break;
        int a;
        for (a = PAWN; a <= KING; a++)
            if (mine & p->bb[side][a]) break;
        if (a == KING && (attackers & p->occ[side ^ 1])) break;
        int fs = LSB(mine & p->bb[side][a]);
        d++;
        swap[d] = val[attacker] - swap[d - 1];
        occ ^= BIT(fs);
        attackers ^= BIT(fs);
        attackers |= (bishop_att(to, occ) & bq) | (rook_att(to, occ) & rq);
        attackers &= occ;
        attacker = a;
        side ^= 1;
        if (d >= 30) break;
    }
    while (d) {
        d--;
        swap[d] = -MAX(-swap[d], swap[d + 1]);
    }
    return swap[0];
}

static void move_to_str(int m, char *buf) {
    static const char pc[4] = {'n', 'b', 'r', 'q'};
    int from = FROM(m), to = TO(m), flag = FLAG(m);
    buf[0] = (char)('a' + FILE_OF(from));
    buf[1] = (char)('1' + RANK_OF(from));
    buf[2] = (char)('a' + FILE_OF(to));
    buf[3] = (char)('1' + RANK_OF(to));
    int n = 4;
    if (IS_PROMO(m)) buf[n++] = pc[flag & 3];
    buf[n] = 0;
}

/* ------------------------------------------------------------------ */
/* evaluation                                                         */
/* ------------------------------------------------------------------ */

#define PAWN_HASH_BITS 16
#define PAWN_HASH_SIZE (1 << PAWN_HASH_BITS)

typedef struct {
    U64 key;
    U64 passed[2];
    int mg, eg;
} PawnEntry;

static PawnEntry pawnHash[PAWN_HASH_SIZE];
static int gamePlyNoise = MAX_GAME_PLY; /* game ply of the root (opening jitter only applies early) */
static U64 noiseSeed;

static const int PS_MG[8] = {0, 0, 4, 10, 22, 42, 75, 0};
static const int PS_EG[8] = {0, 8, 14, 24, 42, 80, 130, 0};

/* Pawn-structure terms from white's point of view, cached by pawn hash key. */
static void pawn_eval(const Pos *p, PawnEntry *pe) {
    const U64 wp = p->bb[WHITE][PAWN], bp = p->bb[BLACK][PAWN];
    int mg = 0, eg = 0;

    U64 blackFront = fill_north(shift_north(bp)) | fill_north(shift_ne(bp)) | fill_north(shift_nw(bp));
    U64 whiteFront = fill_south(shift_south(wp)) | fill_south(shift_se(wp)) | fill_south(shift_sw(wp));
    U64 passedW = wp & ~blackFront, passedB = bp & ~whiteFront;

    for (U64 b = passedW; b;) {
        int s = LSB(b);
        POP_LSB(b);
        int r = RANK_OF(s);
        mg += PS_MG[r];
        eg += PS_EG[r];
        U64 ring = shift_east(BIT(s)) | shift_west(BIT(s)) | shift_ne(BIT(s)) | shift_nw(BIT(s)) |
                   shift_se(BIT(s)) | shift_sw(BIT(s));
        if (passedW & ring) {
            mg += 8;
            eg += 18;
        }
    }
    for (U64 b = passedB; b;) {
        int s = LSB(b);
        POP_LSB(b);
        int r = REL_RANK(BLACK, s);
        mg -= PS_MG[r];
        eg -= PS_EG[r];
        U64 ring = shift_east(BIT(s)) | shift_west(BIT(s)) | shift_ne(BIT(s)) | shift_nw(BIT(s)) |
                   shift_se(BIT(s)) | shift_sw(BIT(s));
        if (passedB & ring) {
            mg -= 8;
            eg -= 18;
        }
    }

    U64 isoW = wp & ~shift_east(wp) & ~shift_west(wp);
    U64 isoB = bp & ~shift_east(bp) & ~shift_west(bp);
    int dblW = POPCNT(wp & shift_south(wp)), dblB = POPCNT(bp & shift_north(bp));
    U64 supW = wp & (shift_ne(wp) | shift_nw(wp));
    U64 supB = bp & (shift_se(bp) | shift_sw(bp));
    U64 bAtt = shift_sw(bp) | shift_se(bp);
    U64 wAtt = shift_nw(wp) | shift_ne(wp);
    U64 neighW = shift_east(wp) | shift_west(wp) | shift_ne(wp) | shift_nw(wp);
    U64 neighB = shift_east(bp) | shift_west(bp) | shift_se(bp) | shift_sw(bp);
    U64 backW = wp & ~passedW & ~neighW & shift_south(bAtt);
    U64 backB = bp & ~passedB & ~neighB & shift_north(wAtt);

    mg += 5 * POPCNT(supW) - 12 * POPCNT(isoW) - 10 * dblW - 9 * POPCNT(backW);
    mg -= 5 * POPCNT(supB) - 12 * POPCNT(isoB) - 10 * dblB - 9 * POPCNT(backB);
    eg += 12 * POPCNT(supW) - 15 * POPCNT(isoW) - 20 * dblW - 6 * POPCNT(backW);
    eg -= 12 * POPCNT(supB) - 15 * POPCNT(isoB) - 20 * dblB - 6 * POPCNT(backB);

    pe->key = p->pawnKey;
    pe->mg = mg;
    pe->eg = eg;
    pe->passed[WHITE] = passedW;
    pe->passed[BLACK] = passedB;
}

/* Static evaluation from the side-to-move's point of view.  When alpha != beta
 * (non-PV callers) a far-off-window lazy score may be returned instead. */
static int evaluate(const Pos *p, int alpha, int beta) {
    const int us = p->side;
    int phase = POPCNT(p->bb[WHITE][KNIGHT] | p->bb[BLACK][KNIGHT]) +
                POPCNT(p->bb[WHITE][BISHOP] | p->bb[BLACK][BISHOP]) +
                2 * POPCNT(p->bb[WHITE][ROOK] | p->bb[BLACK][ROOK]) +
                4 * POPCNT(p->bb[WHITE][QUEEN] | p->bb[BLACK][QUEEN]);
    if (phase > 24) phase = 24;
    int mg = p->mg[WHITE] - p->mg[BLACK];
    int eg = p->eg[WHITE] - p->eg[BLACK];

    if (OPT_LAZY && alpha != beta) {
        int lazy = (mg * phase + eg * (24 - phase)) / 24;
        int l = us == WHITE ? lazy : -lazy;
        if (l > beta + LAZY_MARGIN || l < alpha - LAZY_MARGIN) return l;
    }

#if OPT_EXTRA_EVAL && OPT_EVAL_PAWN
    PawnEntry *pe = &pawnHash[(U32)p->pawnKey & (PAWN_HASH_SIZE - 1)];
    if (pe->key != p->pawnKey) pawn_eval(p, pe);
    mg += pe->mg;
    eg += pe->eg;
#endif

#if OPT_EXTRA_EVAL && (OPT_EVAL_MOB || OPT_EVAL_KING || OPT_EVAL_MINOR || OPT_EVAL_PAWN)
    {
        int exMg[2] = {0, 0}, exEg[2] = {0, 0};
        int danger[2] = {0, 0}, nAtt[2] = {0, 0};
        U64 pawns[2] = {p->bb[WHITE][PAWN], p->bb[BLACK][PAWN]};
        U64 pawnAtt[2];
        pawnAtt[WHITE] = shift_ne(pawns[WHITE]) | shift_nw(pawns[WHITE]);
        pawnAtt[BLACK] = shift_se(pawns[BLACK]) | shift_sw(pawns[BLACK]);

        for (int c = WHITE; c <= BLACK; c++) {
            int e = c ^ 1;
#if OPT_EVAL_MOB
            U64 area = ~p->occ[c] & ~pawnAtt[e];
#endif
#if OPT_EVAL_KING
            U64 zone = KingZone[e][p->ksq[e]];
#endif
            U64 b;
#if OPT_EVAL_MINOR
            if (MORE_THAN_ONE(p->bb[c][BISHOP])) {
                exMg[c] += 32;
                exEg[c] += 48;
            }
#endif
            b = p->bb[c][KNIGHT];
            while (b) {
                int s = LSB(b);
                POP_LSB(b);
                U64 att = KnightAtt[s];
#if OPT_EVAL_MOB
                int mob = POPCNT(att & area) - 4;
                exMg[c] += 4 * mob;
                exEg[c] += 4 * mob;
#endif
#if OPT_EVAL_KING
                U64 hits = att & zone;
                if (hits) {
                    nAtt[e]++;
                    danger[e] += 2 + POPCNT(hits);
                }
#endif
#if OPT_EVAL_MINOR
                if (REL_RANK(c, s) >= 3 && REL_RANK(c, s) <= 5 && (pawnAtt[c] & BIT(s)) &&
                    !(OutpostMask[c][s] & pawns[e])) {
                    exMg[c] += 22;
                    exEg[c] += 10;
                }
#endif
            }
            b = p->bb[c][BISHOP];
            while (b) {
                int s = LSB(b);
                POP_LSB(b);
                U64 att = bishop_att(s, p->all);
#if OPT_EVAL_MOB
                int mob = POPCNT(att & area) - 6;
                exMg[c] += 3 * mob;
                exEg[c] += 3 * mob;
#endif
#if OPT_EVAL_KING
                U64 hits = att & zone;
                if (hits) {
                    nAtt[e]++;
                    danger[e] += 2 + POPCNT(hits);
                }
#endif
#if OPT_EVAL_MINOR
                if (REL_RANK(c, s) >= 3 && REL_RANK(c, s) <= 5 && (pawnAtt[c] & BIT(s)) &&
                    !(OutpostMask[c][s] & pawns[e])) {
                    exMg[c] += 10;
                    exEg[c] += 6;
                }
#endif
            }
            b = p->bb[c][ROOK];
            while (b) {
                int s = LSB(b);
                POP_LSB(b);
                U64 att = rook_att(s, p->all);
#if OPT_EVAL_MOB
                int mob = MIN(POPCNT(att & area), 14) - 7;
                exMg[c] += 2 * mob;
                exEg[c] += 5 * mob;
#endif
#if OPT_EVAL_KING
                U64 hits = att & zone;
                if (hits) {
                    nAtt[e]++;
                    danger[e] += 3 + POPCNT(hits);
                }
#endif
#if OPT_EVAL_MINOR
                int f = FILE_OF(s);
                if (!(pawns[c] & FileBB[f])) {
                    if (pawns[e] & FileBB[f]) {
                        exMg[c] += 10;
                        exEg[c] += 5;
                    } else {
                        exMg[c] += 24;
                        exEg[c] += 14;
                    }
                }
#endif
            }
            b = p->bb[c][QUEEN];
            while (b) {
                int s = LSB(b);
                POP_LSB(b);
                U64 att = bishop_att(s, p->all) | rook_att(s, p->all);
#if OPT_EVAL_MOB
                int mob = MIN(POPCNT(att & area), 27) - 14;
                exMg[c] += mob;
                exEg[c] += 2 * mob;
#endif
#if OPT_EVAL_KING
                U64 hits = att & zone;
                if (hits) {
                    nAtt[e]++;
                    danger[e] += 5 + POPCNT(hits);
                }
#endif
            }
        }

#if OPT_EVAL_KING
        for (int c = WHITE; c <= BLACK; c++) {
            int e = c ^ 1;
            int d = danger[c];
            if (d) {
                int ks = p->ksq[c];
                int f = FILE_OF(ks);
                if (REL_RANK(c, ks) <= 1) {
                    U64 box = KingFiles[f] & (c == WHITE ? (RankBB[1] | RankBB[2]) : (RankBB[5] | RankBB[6]));
                    int shield = POPCNT(pawns[c] & box);
                    d += (3 - MIN(3, shield)) * 8;
                    for (int ff = MAX(0, f - 1); ff <= MIN(7, f + 1); ff++)
                        if (!(pawns[c] & FileBB[ff])) d += 6;
                }
                if (nAtt[c] < 2) d /= 2;
                if (!p->bb[e][QUEEN]) d = d * 2 / 3;
                if (d > 120) d = 120;
                exMg[c] -= d * d / 16;
            }
        }
#endif
#if OPT_EVAL_PAWN
        for (int c = WHITE; c <= BLACK; c++) {
            int e = c ^ 1;
            for (U64 b = pe->passed[c]; b;) {
                int s = LSB(b);
                POP_LSB(b);
                exEg[c] += 2 * (7 - manhattan(p->ksq[c], s)) + 2 * manhattan(p->ksq[e], s);
            }
        }
#endif
        mg += exMg[WHITE] - exMg[BLACK];
        eg += exEg[WHITE] - exEg[BLACK];
    }
#endif

    /* unwinnable / drawish material (endgame scale only) */
    {
        U64 rooks = p->bb[WHITE][ROOK] | p->bb[BLACK][ROOK];
        U64 queens = p->bb[WHITE][QUEEN] | p->bb[BLACK][QUEEN];
        U64 knights = p->bb[WHITE][KNIGHT] | p->bb[BLACK][KNIGHT];
        U64 dark = 0xAA55AA55AA55AA55ULL;
        if (eg > 0 && !p->bb[WHITE][PAWN] && !(p->bb[WHITE][ROOK] | p->bb[WHITE][QUEEN]) &&
            POPCNT(p->bb[WHITE][KNIGHT] | p->bb[WHITE][BISHOP]) <= 1)
            eg = MIN(eg, 0);
        if (eg < 0 && !p->bb[BLACK][PAWN] && !(p->bb[BLACK][ROOK] | p->bb[BLACK][QUEEN]) &&
            POPCNT(p->bb[BLACK][KNIGHT] | p->bb[BLACK][BISHOP]) <= 1)
            eg = MAX(eg, 0);
        if (!rooks && !queens && !knights && POPCNT(p->bb[WHITE][BISHOP]) == 1 && POPCNT(p->bb[BLACK][BISHOP]) == 1 &&
            (((p->bb[WHITE][BISHOP] & dark) != 0) != ((p->bb[BLACK][BISHOP] & dark) != 0)))
            eg = eg * 60 / 100;
    }

    int score = (mg * phase + eg * (24 - phase)) / 24;
    if (OPT_NOISE && gamePlyNoise < 10) score += (int)(mix64(p->key ^ noiseSeed) % 9) - 4;
    return (us == WHITE ? score : -score) + 10; /* tempo */
}

/* ------------------------------------------------------------------ */
/* transposition table                                                */
/* ------------------------------------------------------------------ */

typedef struct {
    U32 key;
    uint16_t move;
    S16 score;
    S16 eval;
    S8 depth;
    uint8_t genBound; /* generation << 3 | pv << 2 | bound */
    S16 pad;
} TTEntry;

typedef struct { TTEntry e[4]; } TTBucket;

#ifndef TT_BITS
#define TT_BITS 22
#endif
#define TT_ENTRIES (1u << TT_BITS)
#define TT_MASK ((U64)((TT_ENTRIES / 4) - 1))
#define TT_BOUND(e) ((e)->genBound & 3)
#define TT_GEN(e) ((e)->genBound >> 3)

static TTBucket *tt;
static uint8_t ttGen = 1;

static void tt_alloc(void) {
    size_t bytes = (size_t)(TT_ENTRIES / 4) * sizeof(TTBucket);
    tt = mmap(NULL, bytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (tt == MAP_FAILED) tt = NULL;
#ifdef MADV_HUGEPAGE
    else madvise(tt, bytes, MADV_HUGEPAGE);
#endif
}

static INLINE TTEntry *tt_probe(U64 key) {
    if (!tt) return NULL;
    TTBucket *b = &tt[key & TT_MASK];
    U32 k = (U32)(key >> 32);
    for (int i = 0; i < 4; i++)
        if (b->e[i].key == k && TT_BOUND(&b->e[i]) != TT_NONE) return &b->e[i];
    return NULL;
}

static INLINE int tt_to(int v, int ply) {
    if (v >= MATE_BOUND) return v + ply;
    if (v <= -MATE_BOUND) return v - ply;
    return v;
}

static INLINE int tt_from(int v, int ply) {
    if (v >= MATE_BOUND) return v - ply;
    if (v <= -MATE_BOUND) return v + ply;
    return v;
}

static void tt_store(U64 key, int move, int score, int bound, int depth, int eval, int ply, int isPV) {
    if (!tt) return;
    TTBucket *b = &tt[key & TT_MASK];
    U32 k = (U32)(key >> 32);
    uint8_t gb = (uint8_t)((ttGen << 3) | (isPV << 2) | bound);
    TTEntry *rep = NULL;
    for (int i = 0; i < 4; i++) {
        TTEntry *e = &b->e[i];
        if (e->key == k && TT_BOUND(e) != TT_NONE) {
            if (move) e->move = (uint16_t)move;
            e->score = (S16)tt_to(score, ply);
            e->eval = eval == VALUE_NONE ? EVAL_NONE : (S16)eval;
            e->depth = (S8)depth;
            e->genBound = gb;
            return;
        }
        if (!rep && (TT_GEN(e) != ttGen || TT_BOUND(e) == TT_NONE)) rep = e;
    }
    if (!rep) {
        rep = &b->e[0];
        for (int i = 1; i < 4; i++)
            if (b->e[i].depth < rep->depth) rep = &b->e[i];
    }
    rep->key = k;
    rep->move = (uint16_t)move;
    rep->score = (S16)tt_to(score, ply);
    rep->eval = eval == VALUE_NONE ? EVAL_NONE : (S16)eval;
    rep->depth = (S8)depth;
    rep->genBound = gb;
}

/* ------------------------------------------------------------------ */
/* search state: history, killers, repetition stack                  */
/* ------------------------------------------------------------------ */

typedef struct { int move, pieceTo, eval; } SStack;

static SStack ssBuf[MAX_PLY + 4];
#define SS (ssBuf + 2)

static int killers[MAX_PLY + 2][2];
static int histMain[2][6][64];
static uint16_t counterMove[12 * 64];
#if OPT_CONT >= 2
static S16 contFollow[12 * 64][12 * 64];
static S16 contCounter[12 * 64][12 * 64];
#endif

static U64 nodes;
static int stopped;
static long long hardDeadline;
static U64 histKey[1024];
static int histLen;
static Undo undoStack[MAX_PLY + 2];
static int pvTable[MAX_PLY + 2][MAX_PLY + 2];
static int pvLen[MAX_PLY + 2];

static const int RazorMargin[4] = {0, 400, 250, 150};

static INLINE int piece_to(int us, int pc, int to) { return (us * 6 + pc) * 64 + to; }

static void upd_hist(int *h, int bonus) { *h += bonus - *h * ABS(bonus) / 16384; }

static void upd_hist16(S16 *h, int bonus) {
    int v = *h + bonus - *h * ABS(bonus) / 8192;
    *h = (S16)MAX(-16000, MIN(16000, v));
}

static int move_history(const Pos *p, int m, int ply) {
    const int us = p->side, pc = p->board[FROM(m)], to = TO(m);
    int h = histMain[us][pc][to];
#if OPT_CONT >= 2
    int pt = piece_to(us, pc, to);
    int prev = SS[ply].pieceTo, prevOwn = SS[ply - 1].pieceTo;
    if (prev >= 0) h += contFollow[prev][pt];
    if (prevOwn >= 0) h += contCounter[prevOwn][pt];
#endif
    return h;
}

/* Called at a beta cutoff on a quiet move (position = before the move). */
static void update_quiet_stats(const Pos *p, int m, int depth, int ply, const int *quiets, int nq) {
    const int us = p->side, pc = p->board[FROM(m)], to = TO(m);
    int bonus = MIN(depth * depth * 16, 1200);
    int malus = MIN(depth * depth * 8, 600);
    int prev = SS[ply].pieceTo, prevOwn = SS[ply - 1].pieceTo;
    if (killers[ply][0] != m) {
        killers[ply][1] = killers[ply][0];
        killers[ply][0] = m;
    }
    if (prev >= 0) counterMove[prev] = (uint16_t)m;
    upd_hist(&histMain[us][pc][to], bonus);
#if OPT_CONT >= 2
    {
        int pt = piece_to(us, pc, to);
        if (prev >= 0) upd_hist16(&contFollow[prev][pt], bonus / 2);
        if (prevOwn >= 0) upd_hist16(&contCounter[prevOwn][pt], bonus / 2);
    }
#endif
    for (int i = 0; i < nq; i++) {
        int q = quiets[i], qpc = p->board[FROM(q)], qto = TO(q);
        upd_hist(&histMain[us][qpc][qto], -malus);
#if OPT_CONT >= 2
        {
            int qpt = piece_to(us, qpc, qto);
            if (prev >= 0) upd_hist16(&contFollow[prev][qpt], -malus / 2);
            if (prevOwn >= 0) upd_hist16(&contCounter[prevOwn][qpt], -malus / 2);
        }
#endif
    }
}

static int is_repetition(void) {
    int i = histLen - 2, lo = histLen - pos.fifty;
    if (lo < 0) lo = 0;
    for (; i >= lo; i -= 2)
        if (histKey[i] == pos.key) return 1;
    return 0;
}

static void check_up(void) {
    if (now_us() >= hardDeadline) stopped = 1;
}

/* ------------------------------------------------------------------ */
/* move ordering                                                     */
/* ------------------------------------------------------------------ */

#define SCORE_TT (1 << 30)
#define SCORE_CAP (1 << 28)
#define SCORE_K1 ((1 << 27) + 2)
#define SCORE_K2 ((1 << 27) + 1)
#define SCORE_COUNTER ((1 << 27) - 1)
#define SCORE_BAD (-(1 << 27))
#define SCORE_SKIP (INT_MIN / 2)

static void score_captures(const Pos *p, MoveList *ml, int from) {
    for (int i = from; i < ml->count; i++) {
        int m = ml->moves[i];
        int victim = FLAG(m) == FLAG_EP ? PAWN : p->board[TO(m)];
        if (victim == NO_PIECE) victim = PAWN;
        int s = SCORE_CAP + SVal[victim] * 16 - SVal[p->board[FROM(m)]] / 8;
        if (IS_PROMO(m)) s += SVal[PROMO_PC(m)] * 8;
        ml->scores[i] = s;
    }
}

static void score_evasions(const Pos *p, MoveList *ml, int ply) {
    for (int i = 0; i < ml->count; i++) {
        int m = ml->moves[i];
        if (IS_CAP(m)) {
            int victim = FLAG(m) == FLAG_EP ? PAWN : p->board[TO(m)];
            ml->scores[i] = SCORE_CAP + SVal[victim] * 16 - SVal[p->board[FROM(m)]] / 8;
        } else
            ml->scores[i] = move_history(p, m, ply);
    }
}

static void init_move_list(const Pos *p, MoveList *ml, int ttMove, int inCheck, int qs, int ply) {
    ml->count = ml->idx = 0;
    ml->qs = qs;
    if (inCheck) {
        gen_evasions(p, ml);
        score_evasions(p, ml, ply);
        ml->stage = ST_TT_EVASION; /* the list is complete; the TT move is simply issued first */
        ml->ttMove = 0;
        for (int i = 0; i < ml->count; i++)
            if (ml->moves[i] == ttMove) ml->ttMove = ttMove;
    } else {
        /* quiescence only searches noisy moves, so a quiet TT move is not usable there */
        ml->ttMove = (ttMove && (!qs || IS_CAP(ttMove) || IS_PROMO(ttMove)) && move_legal(p, ttMove)) ? ttMove : 0;
        ml->stage = ST_TT;
        gen_moves(p, ml, GEN_CAPS);
        score_captures(p, ml, 0);
    }
}

static int pick_move(MoveList *ml) {
    int best = ml->idx;
    for (int i = ml->idx + 1; i < ml->count; i++)
        if (ml->scores[i] > ml->scores[best]) best = i;
    int m = ml->moves[best], s = ml->scores[best];
    ml->moves[best] = ml->moves[ml->idx];
    ml->scores[best] = ml->scores[ml->idx];
    ml->moves[ml->idx] = m;
    ml->scores[ml->idx] = s;
    ml->idx++;
    return m;
}

/* Returns the next move to search, or 0 when the list is exhausted. */
static int next_move(MoveList *ml, const Pos *p, int ply) {
    switch (ml->stage) {
    case ST_TT_EVASION:
        ml->stage = ST_QUIETS;
        if (ml->ttMove) return ml->ttMove;
        /* fall through */
    case ST_TT:
        ml->stage = ST_CAPS;
        if (ml->ttMove) return ml->ttMove;
        /* fall through */
    case ST_CAPS:
        while (ml->idx < ml->count) {
            int m = pick_move(ml);
            if (m == ml->ttMove) continue;
            if (ml->scores[ml->idx - 1] < SCORE_CAP) {
                ml->idx--;
                break; /* only losing captures are left: try them after the quiets */
            }
            if (IS_CAP(m) && see(p, m) < 0) {
                if (ml->qs) {
                    ml->count--;
                    ml->idx--;
                    ml->moves[ml->idx] = ml->moves[ml->count];
                    ml->scores[ml->idx] = ml->scores[ml->count];
                    continue;
                }
                ml->scores[ml->idx - 1] = SCORE_BAD + (ml->scores[ml->idx - 1] & 0xFFFFF);
                continue;
            }
            return m;
        }
        if (ml->qs) return 0;
        ml->stage = ST_KILLERS;
        /* fall through */
    case ST_KILLERS: {
        /* quiet moves are generated here; killers and the countermove come first */
        int k1 = killers[ply][0], k2 = killers[ply][1];
        int cm = SS[ply].pieceTo >= 0 ? counterMove[SS[ply].pieceTo] : 0;
        int from = ml->count;
        gen_moves(p, ml, GEN_QUIETS);
        for (int i = from; i < ml->count; i++) {
            int m = ml->moves[i];
            if (m == ml->ttMove)
                ml->scores[i] = SCORE_SKIP;
            else if (m == k1)
                ml->scores[i] = SCORE_K1;
            else if (m == k2)
                ml->scores[i] = SCORE_K2;
            else if (m == cm)
                ml->scores[i] = SCORE_COUNTER;
            else
                ml->scores[i] = move_history(p, m, ply);
        }
    }
        ml->stage = ST_QUIETS;
        /* fall through */
    case ST_QUIETS:
        while (ml->idx < ml->count) {
            int m = pick_move(ml);
            if (ml->scores[ml->idx - 1] == SCORE_SKIP || m == ml->ttMove) continue;
            return m;
        }
        return 0;
    }
    return 0;
}

static int dbgTrace; /* ENGINE_TRACE=<ply>: print per-move values up to that ply */
static int dbgMoves[MAX_PLY]; /* move path from the root (debug tracing) */
#ifdef POS_DEBUG
/* Development aid: verifies board/bitboard consistency around every make/unmake. */
static int pos_ok(void) {
    const Pos *p = &pos;
    for (int s = 0; s < 64; s++) {
        int pc = p->board[s];
        U64 b = BIT(s);
        if (pc == NO_PIECE) {
            if (p->all & b) return 0;
            continue;
        }
        if (pc < 0 || pc > KING) return 0;
        int w = (p->occ[WHITE] & b) != 0, bl = (p->occ[BLACK] & b) != 0;
        if (w == bl) return 0;
        if (!(p->bb[w ? WHITE : BLACK][pc] & b)) return 0;
    }
    if (p->all != (p->occ[WHITE] | p->occ[BLACK])) return 0;
    for (int c = 0; c < 2; c++)
        for (int pc = 0; pc < 6; pc++)
            for (U64 x = p->bb[c][pc]; x; x &= x - 1)
                if (p->board[LSB(x)] != pc) return 0;
    if (POPCNT(p->bb[WHITE][KING]) != 1 || POPCNT(p->bb[BLACK][KING]) != 1) return 0;
    if (!(p->bb[WHITE][KING] & BIT(p->ksq[WHITE])) || !(p->bb[BLACK][KING] & BIT(p->ksq[BLACK]))) return 0;
    /* incremental key and PST sums must equal a from-scratch recomputation */
    {
        Pos t = *p;
        U64 k0 = t.key, pk0 = t.pawnKey;
        int mg0[2] = {t.mg[0], t.mg[1]}, eg0[2] = {t.eg[0], t.eg[1]};
        pos_finish(&t);
        if (t.key != k0 || t.pawnKey != pk0 || t.mg[0] != mg0[0] || t.mg[1] != mg0[1] || t.eg[0] != eg0[0] ||
            t.eg[1] != eg0[1]) {
            fprintf(stderr, "KEY/PST DRIFT: key %llx vs %llx pawnkey %llx vs %llx mg %d/%d vs %d/%d eg %d/%d vs %d/%d\n",
                    (unsigned long long)k0, (unsigned long long)t.key, (unsigned long long)pk0,
                    (unsigned long long)t.pawnKey, mg0[0], t.mg[0], mg0[1], t.mg[1], eg0[0], t.eg[0], eg0[1], t.eg[1]);
            return 0;
        }
    }
    return 1;
}
static void dbg_check(int ply, int m, const char *what) {
    if (!pos_ok()) {
        char b[16];
        fprintf(stderr, "%s:", what);
        for (int k = 0; k < ply; k++) {
            move_to_str(dbgMoves[k], b);
            fprintf(stderr, " %s", b);
        }
        move_to_str(m, b);
        fprintf(stderr, " | %s (ply %d, move %x)\n", b, ply, m);
        exit(3);
    }
}
#define DBG_AFTER_MAKE(ply, m) dbg_check(ply, m, "inconsistent after make")
#define DBG_AFTER_UNMAKE(ply, m) dbg_check(ply, m, "inconsistent after unmake")
#else
#define DBG_AFTER_MAKE(ply, m) ((void)0)
#define DBG_AFTER_UNMAKE(ply, m) ((void)0)
#endif
#ifndef POS_DEBUG
#define DBG_AFTER_MAKE(ply, m) ((void)0)
#define DBG_AFTER_UNMAKE(ply, m) ((void)0)
#endif

/* ------------------------------------------------------------------ */
/* quiescence search                                                  */
/* ------------------------------------------------------------------ */

static int qsearch(int alpha, int beta, int ply, int isPV) {
    if (stopped) return 0;
    if (pos.fifty >= 100 || is_repetition() || insufficient_material(&pos)) return -CONTEMPT;
    if (ply >= MAX_PLY - 1) return evaluate(&pos, 0, 0);
    nodes++;
    if ((nodes & 1023) == 0) check_up();
    pvLen[ply] = 0;

    const int us = pos.side, them = us ^ 1;
    const int inCheck = is_attacked(&pos, pos.ksq[us], them);
    int best, stand = VALUE_NONE;
    if (inCheck) {
        SS[ply].eval = VALUE_NONE;
        best = -INF;
    } else {
        stand = evaluate(&pos, isPV ? 0 : alpha, isPV ? 0 : beta);
        SS[ply].eval = stand;
        if (stand >= beta) return stand;
        best = stand;
        if (stand > alpha) alpha = stand;
    }

    int ttMove = 0;
    if (!inCheck) {
        TTEntry *tte = tt_probe(pos.key);
        if (tte) ttMove = tte->move;
    }
    MoveList ml;
    init_move_list(&pos, &ml, ttMove, inCheck, 1, ply);
    U64 np = pos.bb[WHITE][KNIGHT] | pos.bb[BLACK][KNIGHT] | pos.bb[WHITE][BISHOP] | pos.bb[BLACK][BISHOP] |
             pos.bb[WHITE][ROOK] | pos.bb[BLACK][ROOK] | pos.bb[WHITE][QUEEN] | pos.bb[BLACK][QUEEN];
    const int rich = POPCNT(np) >= 4; /* delta pruning is unsafe in bare endgames */

    int legal = 0;
    for (int m = next_move(&ml, &pos, ply); m; m = next_move(&ml, &pos, ply)) {
        if (!inCheck && !IS_PROMO(m)) {
            int victim = FLAG(m) == FLAG_EP ? PAWN : pos.board[TO(m)];
            if (victim == NO_PIECE) victim = PAWN;
            if (rich && stand + SVal[victim] + 200 <= alpha) continue;
        }
        int pt = piece_to(us, pos.board[FROM(m)], TO(m));
        DBG_MAKE(ply, m);
        if (!make_move(&pos, m, &undoStack[ply])) continue;
        DBG_AFTER_MAKE(ply, m);
        histKey[++histLen] = pos.key;
        SS[ply + 1].move = m;
        SS[ply + 1].pieceTo = pt;
        SS[ply + 1].eval = VALUE_NONE;
        legal++;
        int v = -qsearch(-beta, -alpha, ply + 1, isPV && legal == 1);
        histLen--;
        unmake_move(&pos, &undoStack[ply]);
        DBG_AFTER_UNMAKE(ply, m);
        if (stopped) return 0;
        if (v > best) {
            best = v;
            if (v > alpha) {
                if (isPV) {
                    pvTable[ply][0] = m;
                    memcpy(&pvTable[ply][1], &pvTable[ply + 1][0], (size_t)pvLen[ply + 1] * sizeof(int));
                    pvLen[ply] = pvLen[ply + 1] + 1;
                }
                if (v >= beta) return v;
                alpha = v;
            }
        }
    }
    if (inCheck && !legal) return -MATE + ply;
    return best;
}

/* ------------------------------------------------------------------ */
/* main search (ply >= 1)                                             */
/* ------------------------------------------------------------------ */

static int search(int depth, int alpha, int beta, int ply, int cutNode, int isPV, int excludedMove) {
    if (stopped) return 0;
    if (pos.fifty >= 100 || is_repetition() || insufficient_material(&pos)) return -CONTEMPT;

    alpha = MAX(alpha, -MATE + ply);
    beta = MIN(beta, MATE - ply - 1);
    if (alpha >= beta) return alpha;

    if (depth <= 0) return qsearch(alpha, beta, ply, isPV);
    if (ply >= MAX_PLY - 1) return evaluate(&pos, 0, 0);

    nodes++;
    if ((nodes & 2047) == 0) check_up();

    const int us = pos.side, them = us ^ 1, ksq = pos.ksq[us];
    const int inCheck = is_attacked(&pos, ksq, them);
    if (tt) __builtin_prefetch(&tt[pos.key & TT_MASK]);

    int ttMove = 0, ttDepth = -100, ttValue = VALUE_NONE, ttBound = TT_NONE;
    int staticEval = VALUE_NONE;
    TTEntry *tte = tt_probe(pos.key);
    if (tte) {
        ttMove = tte->move;
        ttDepth = tte->depth;
        ttBound = TT_BOUND(tte);
        ttValue = tt_from(tte->score, ply);
        if (tte->eval != EVAL_NONE) staticEval = tte->eval;
    }
    if (inCheck) staticEval = VALUE_NONE;
    else if (staticEval == VALUE_NONE) staticEval = evaluate(&pos, isPV ? 0 : alpha, isPV ? 0 : beta);
    SS[ply].eval = staticEval;

    if (!isPV && tte && ttDepth >= depth &&
        (ttBound == TT_EXACT || (ttBound == TT_LOWER && ttValue >= beta) || (ttBound == TT_UPPER && ttValue <= alpha)))
        return ttValue;

    const int improving = !inCheck && SS[ply - 2].eval != VALUE_NONE && staticEval >= SS[ply - 2].eval;

    if (!isPV && !inCheck && !excludedMove) {
        /* reverse futility pruning */
        if (OPT_RFP && depth <= 8 && staticEval - 75 * depth - (improving ? 0 : 30) >= beta && ABS(beta) < MATE_BOUND)
            return staticEval;

        /* razoring */
        if (OPT_RAZOR && !ttMove && depth <= 3 && staticEval + RazorMargin[depth] <= alpha) {
            if (depth == 1) return qsearch(alpha, beta, ply, isPV);
            int v = qsearch(alpha, alpha + 1, ply, 0);
            if (stopped) return 0;
            if (v <= alpha) return v;
        }

        /* null move pruning */
        if (OPT_NULL && depth >= 3 && staticEval >= beta && SS[ply].move != 0 && has_attackers(&pos, us) &&
            beta > -MATE_BOUND && (!tte || ttMove || ttValue >= beta)) {
            int R = 3 + depth / 5 + ((staticEval - beta) > 150 ? 1 : 0);
            Undo nu;
            make_null(&pos, &nu);
            histKey[++histLen] = pos.key;
            SS[ply + 1].move = 0;
            SS[ply + 1].pieceTo = -1;
            SS[ply + 1].eval = VALUE_NONE;
            int v = -search(depth - 1 - R, -beta, -beta + 1, ply + 1, 0, 0, 0);
            histLen--;
            unmake_null(&pos, &nu);
            if (stopped) return 0;
            if (v >= beta) {
                if (v >= MATE_BOUND) v = beta;
                if (depth < 12 || ABS(v) >= MATE_BOUND) return v;
                make_null(&pos, &nu);
                histKey[++histLen] = pos.key;
                SS[ply + 1].move = 0;
                SS[ply + 1].pieceTo = -1;
                SS[ply + 1].eval = VALUE_NONE;
                int v2 = -search(depth - 1 - R / 2, -beta, -beta + 1, ply + 1, 0, 0, 0);
                histLen--;
                unmake_null(&pos, &nu);
                if (stopped) return 0;
                if (v2 >= beta) return v2;
            }
        }
    }

    if (inCheck) depth++;

    /* internal iterative deepening: get a transposition-table move for the PV node */
    if (isPV && !ttMove && depth >= 6) {
        search(depth - 2, alpha, beta, ply, 0, 1, 0);
        if (stopped) return 0;
        tte = tt_probe(pos.key);
        if (tte) {
            ttMove = tte->move;
            ttDepth = tte->depth;
            ttBound = TT_BOUND(tte);
            ttValue = tt_from(tte->score, ply);
        }
    }

    MoveList ml;
    init_move_list(&pos, &ml, ttMove, inCheck, 0, ply);
    ttMove = ml.ttMove;

    int extension = 0;
    if (OPT_SINGULAR && ttMove && !excludedMove && depth >= 6 && ttDepth >= depth - 3 && ABS(ttValue) < MATE_BOUND &&
        QUIET_MOVE(ttMove)) {
        int sBeta = MAX(ttValue - 2 * depth, -MATE_BOUND);
        int v = search((depth - 1) / 2, sBeta - 1, sBeta, ply, cutNode, 0, ttMove);
        if (stopped) return 0;
        if (v < sBeta) extension = 1;
    }

    int best = -INF, bestMove = 0, moveCount = 0, quietCount = 0;
    const int oldAlpha = alpha;
    int playedQuiets[MAX_MOVE], nPlayed = 0;
    const int trace = dbgTrace && ply <= dbgTrace;
    pvLen[ply] = 0;
    const int lmpLimit = 2 + depth * depth * (improving ? 2 : 1) / 2;

    for (int m = next_move(&ml, &pos, ply); m; m = next_move(&ml, &pos, ply)) {
        if (m == excludedMove) continue;
        const int quiet = QUIET_MOVE(m);
        const int movedPc = pos.board[FROM(m)];
        const int advanced = movedPc == PAWN && REL_RANK(us, TO(m)) >= 4;
        const int seeV = (!quiet && !isPV && !inCheck && depth <= 5) ? see(&pos, m) : 0;
        const int pt = piece_to(us, movedPc, TO(m));
        const int histScore = (quiet && OPT_LMR && depth >= 3 && moveCount >= 3 && OPT_CONT >= 2)
                                  ? move_history(&pos, m, ply)
                                  : 0;

        DBG_MAKE(ply, m);
        if (!make_move(&pos, m, &undoStack[ply])) continue;
        DBG_AFTER_MAKE(ply, m);
        moveCount++;
        int givesCheck = 0;
        if (quiet || depth <= 8) givesCheck = is_attacked(&pos, pos.ksq[them], us);

        if (!isPV && !inCheck && !givesCheck && best > -MATE_BOUND) {
            if (quiet) {
                quietCount++;
                if ((OPT_LMP && depth <= 6 && quietCount > lmpLimit && !advanced) ||
                    (OPT_FUT && depth <= 8 && staticEval + 90 + 110 * depth <= alpha && !advanced)) {
                    unmake_move(&pos, &undoStack[ply]);
                    continue;
                }
            } else if (OPT_SEE_PRUNE && depth <= 5 && !IS_PROMO(m) && seeV < -20 * depth * depth) {
                unmake_move(&pos, &undoStack[ply]);
                continue;
            }
        }

        histKey[++histLen] = pos.key;
        SS[ply + 1].move = m;
        SS[ply + 1].pieceTo = pt;
        SS[ply + 1].eval = VALUE_NONE;
        const int newDepth = depth - 1 + (m == ttMove && extension);
        int v;
        if (moveCount == 1) {
            v = -search(newDepth, -beta, -alpha, ply + 1, 0, isPV, 0);
        } else {
            int r = 0;
            if (OPT_LMR && depth >= 3 && moveCount > 3 && !inCheck && !givesCheck && quiet) {
                r = LmrTable[MIN(depth, 63)][MIN(moveCount, 63)];
                if (!improving) r++;
                if (cutNode) r++;
#if OPT_CONT >= 2
                if (histScore > 5000) r--;
#endif
                if (r < 0) r = 0;
                if (newDepth - r < 1) r = newDepth - 1;
            }
            v = -search(newDepth - r, -alpha - 1, -alpha, ply + 1, 1, 0, 0);
            if (v > alpha && r > 0) v = -search(newDepth, -alpha - 1, -alpha, ply + 1, 0, 0, 0);
            if (v > alpha && v < beta) v = -search(newDepth, -beta, -alpha, ply + 1, 0, isPV, 0);
        }
        histLen--;
        unmake_move(&pos, &undoStack[ply]);
        DBG_AFTER_UNMAKE(ply, m);
        if (trace) {
            char b[16];
            move_to_str(m, b);
            fprintf(stderr, "ply %d depth %d path", ply, depth);
#ifdef POS_DEBUG
            for (int k = 0; k < ply; k++) {
                move_to_str(dbgMoves[k], b);
                fprintf(stderr, " %s", b);
            }
#endif
            move_to_str(m, b);
            fprintf(stderr, " | %s -> %d (ttm %x ttd %d ttv %d bound %d pv %d)\n", b, v, ttMove, ttDepth, ttValue,
                    ttBound, isPV);
        }
        if (stopped) return 0;
        if (quiet) playedQuiets[nPlayed++] = m;

        if (v > best) {
            best = v;
            if (v > alpha) {
                bestMove = m;
                if (isPV) {
                    pvTable[ply][0] = m;
                    memcpy(&pvTable[ply][1], &pvTable[ply + 1][0], (size_t)pvLen[ply + 1] * sizeof(int));
                    pvLen[ply] = pvLen[ply + 1] + 1;
                }
                if (v >= beta) {
                    if (quiet && !inCheck) update_quiet_stats(&pos, m, depth, ply, playedQuiets, nPlayed - 1);
                    tt_store(pos.key, m, v, TT_LOWER, depth, staticEval, ply, isPV);
                    return v;
                }
                alpha = v;
            }
        }
    }

    if (!moveCount) {
        if (excludedMove) return alpha;
        return inCheck ? -MATE + ply : 0;
    }
    tt_store(pos.key, bestMove, best, best > oldAlpha ? TT_EXACT : TT_UPPER, depth, staticEval, ply, isPV);
    return best;
}

/* ------------------------------------------------------------------ */
/* root search + time management                                      */
/* ------------------------------------------------------------------ */

typedef struct { int move, score; } RootMove;

static RootMove rootMoves[MAX_MOVE];
static int rootCount, rootBest;
static int maxBudgetUs = 850000; /* wall-clock cap per move, well under the runner's 1 s */
static int verbose = 0;
static int searchDepth = 0; /* > 0: fixed-depth search (bench) */
static long long procStartUs;

static int root_search(int depth, int alpha, int beta) {
    int best = -INF, bestMove = 0, moveCount = 0;
    const int origAlpha = alpha;
    const int us = pos.side, them = us ^ 1;
    for (int i = 0; i < rootCount; i++) {
        int m = rootMoves[i].move;
        const int quiet = QUIET_MOVE(m);
        const int pt = piece_to(us, pos.board[FROM(m)], TO(m));
        DBG_MAKE(0, m);
        if (!make_move(&pos, m, &undoStack[0])) continue;
        DBG_AFTER_MAKE(0, m);
        histKey[++histLen] = pos.key;
        int givesCheck = is_attacked(&pos, pos.ksq[them], us);
        moveCount++;
        int r = 0;
        if (OPT_LMR && depth >= 3 && moveCount > 4 && quiet && !givesCheck) {
            r = LmrTable[MIN(depth, 63)][MIN(moveCount, 63)] - 1;
            if (r < 0) r = 0;
        }
        SS[1].move = m;
        SS[1].pieceTo = pt;
        SS[1].eval = VALUE_NONE;
        int v;
        if (moveCount == 1) {
            v = -search(depth - 1, -beta, -alpha, 1, 0, 1, 0);
        } else {
            v = -search(depth - 1 - r, -alpha - 1, -alpha, 1, 1, 0, 0);
            if (v > alpha && r > 0) v = -search(depth - 1, -alpha - 1, -alpha, 1, 0, 0, 0);
            if (v > alpha && v < beta) v = -search(depth - 1, -beta, -alpha, 1, 0, 1, 0);
        }
        histLen--;
        unmake_move(&pos, &undoStack[0]);
        DBG_AFTER_UNMAKE(0, m);
        if (stopped) return 0;
        rootMoves[i].score = v;
        if (v > best) {
            best = v;
            bestMove = m;
            if (v > origAlpha) {
                rootBest = m;
                pvTable[0][0] = m;
                memcpy(&pvTable[0][1], &pvTable[1][0], (size_t)pvLen[1] * sizeof(int));
                pvLen[0] = pvLen[1] + 1;
            }
            if (v > alpha) {
                alpha = v;
                if (alpha >= beta) break;
            }
        }
    }
    tt_store(pos.key, bestMove, best, best >= beta ? TT_LOWER : best > origAlpha ? TT_EXACT : TT_UPPER, depth,
             VALUE_NONE, 0, 1);
    return best;
}

static void sort_root(void) {
    for (int i = 1; i < rootCount; i++) {
        RootMove r = rootMoves[i];
        int j = i;
        while (j > 0 && rootMoves[j - 1].score < r.score) {
            rootMoves[j] = rootMoves[j - 1];
            j--;
        }
        rootMoves[j] = r;
    }
}

static void print_info(int depth, int score, long long el) {
    char buf[16], pv[1200];
    pv[0] = 0;
    for (int i = 0; i < pvLen[0]; i++) {
        move_to_str(pvTable[0][i], buf);
        if (strlen(pv) + strlen(buf) + 2 >= sizeof pv) break;
        if (i) strcat(pv, " ");
        strcat(pv, buf);
    }
    if (score >= MATE_BOUND) printf("info depth %d score mate %d", depth, (MATE - score + 1) / 2);
    else if (score <= -MATE_BOUND) printf("info depth %d score mate -%d", depth, (MATE + score + 1) / 2);
    else printf("info depth %d score cp %d", depth, score);
    printf(" nodes %llu time %lld nps %llu pv %s\n", (unsigned long long)nodes, el / 1000,
           el > 0 ? (unsigned long long)(nodes * 1000000ULL / (U64)el) : 0, pv);
    fflush(stdout);
}

/* Returns 1 if `m` is the move described by the SAN string `san`. */
static int san_matches(const Pos *p, int m, const char *san) {
    char buf[32];
    size_t n = strlen(san);
    if (n == 0 || n >= sizeof buf) return 0;
    memcpy(buf, san, n + 1);
    while (n && (buf[n - 1] == '+' || buf[n - 1] == '#')) buf[--n] = 0;
    if (!strcmp(buf, "O-O") || !strcmp(buf, "0-0")) return FLAG(m) == FLAG_KCASTLE;
    if (!strcmp(buf, "O-O-O") || !strcmp(buf, "0-0-0")) return FLAG(m) == FLAG_QCASTLE;
    int promo = -1;
    char *eq = strchr(buf, '=');
    if (eq) {
        char c = eq[1] | 0x20;
        if (c == 'n') promo = KNIGHT;
        else if (c == 'b') promo = BISHOP;
        else if (c == 'r') promo = ROOK;
        else if (c == 'q') promo = QUEEN;
        else return 0;
        *eq = 0;
    }
    int len = (int)strlen(buf);
    if (len < 2) return 0;
    if (buf[len - 2] < 'a' || buf[len - 2] > 'h' || buf[len - 1] < '1' || buf[len - 1] > '8') return 0;
    int to = SQ(buf[len - 2] - 'a', buf[len - 1] - '1');
    int pc = PAWN, i = 0;
    if (strchr("NBRQK", buf[0]) && buf[0]) {
        switch (buf[0]) {
            case 'N': pc = KNIGHT; break;
            case 'B': pc = BISHOP; break;
            case 'R': pc = ROOK; break;
            case 'Q': pc = QUEEN; break;
            default: pc = KING; break;
        }
        i = 1;
    }
    int fromFile = -1, fromRank = -1;
    for (; i < len - 2; i++) {
        char c = buf[i];
        if (c == 'x') continue;
        if (c >= 'a' && c <= 'h') fromFile = c - 'a';
        else if (c >= '1' && c <= '8') fromRank = c - '1';
        else return 0;
    }
    if (p->board[FROM(m)] != pc || TO(m) != to) return 0;
    if (promo >= 0) {
        if (!IS_PROMO(m) || PROMO_PC(m) != promo) return 0;
    } else if (IS_PROMO(m))
        return 0;
    if (fromFile >= 0 && FILE_OF(FROM(m)) != fromFile) return 0;
    if (fromRank >= 0 && RANK_OF(FROM(m)) != fromRank) return 0;
    return 1;
}

/* Searches the global `pos`.  `sans`/`nsan` (optional) restrict the root moves
 * to those matching the runner's legal SAN list; `avoid` is a move to drop
 * (our previous move was rejected).  Returns the chosen move. */
static int think(long long deadline, const char (*sans)[16], int nsan, int avoid) {
    long long startUs = now_us();
    hardDeadline = deadline;
    stopped = 0;
    nodes = 0;
    ttGen = (uint8_t)((ttGen + 1) & 31);
    if (ttGen == 0) ttGen = 1;
    memset(pvLen, 0, sizeof pvLen);
    SS[-2].eval = SS[-1].eval = SS[0].eval = VALUE_NONE;
    SS[-2].pieceTo = SS[-1].pieceTo = SS[0].pieceTo = -1;
    SS[-2].move = SS[-1].move = SS[0].move = 0;

    MoveList ml;
    ml.count = 0;
    gen_all(&pos, &ml);
    rootCount = 0;
    for (int i = 0; i < ml.count; i++) {
        int m = ml.moves[i];
        if (!make_move(&pos, m, &undoStack[0])) continue;
        unmake_move(&pos, &undoStack[0]);
        rootMoves[rootCount].move = m;
        rootMoves[rootCount].score = 0;
        rootCount++;
    }
    if (rootCount == 0) return 0;
    if (nsan > 0 && rootCount > 1) {
        int keep = 0;
        for (int i = 0; i < rootCount; i++) {
            int ok = 0;
            for (int j = 0; j < nsan && !ok; j++)
                if (san_matches(&pos, rootMoves[i].move, sans[j])) ok = 1;
            if (ok) rootMoves[keep++] = rootMoves[i];
        }
        if (keep > 0) rootCount = keep;
    }
    if (avoid && rootCount > 1) {
        int keep = 0;
        for (int i = 0; i < rootCount; i++)
            if (rootMoves[i].move != avoid) rootMoves[keep++] = rootMoves[i];
        if (keep > 0) rootCount = keep;
    }
    if (rootCount == 1) return rootMoves[0].move;

    {
        int ttm = 0;
        TTEntry *tte = tt_probe(pos.key);
        if (tte && move_legal(&pos, tte->move)) ttm = tte->move;
        for (int i = 0; i < rootCount; i++) {
            int m = rootMoves[i].move;
            if (m == ttm) rootMoves[i].score = SCORE_TT;
            else if (IS_CAP(m)) {
                int victim = FLAG(m) == FLAG_EP ? PAWN : pos.board[TO(m)];
                rootMoves[i].score = SCORE_CAP + SVal[victim] * 16 - SVal[pos.board[FROM(m)]] / 8;
            } else
                rootMoves[i].score = move_history(&pos, m, 0);
        }
        sort_root();
    }
    rootBest = rootMoves[0].move;

    int prevScore = 0, stableCount = 0, stableScore = 0, stableMove = 0;
    const long long budget = deadline - startUs;
    for (int depth = 1; depth < MAX_PLY; depth++) {
        int alpha = -INF, beta = INF, delta = 25, score = 0;
        if (depth >= 5 && ABS(prevScore) < MATE_BOUND) {
            alpha = prevScore - delta;
            beta = prevScore + delta;
        }
        for (;;) {
            score = root_search(depth, alpha, beta);
            if (stopped) break;
            if (score <= alpha) {
                alpha = MAX(score - delta, -INF);
                delta = MIN(delta * 2, 1000);
            } else if (score >= beta) {
                beta = MIN(score + delta, INF);
                delta = MIN(delta * 2, 1000);
            } else
                break;
        }
        if (stopped) break;
        sort_root();
        if (rootMoves[0].score == score) rootBest = rootMoves[0].move;
        prevScore = score;
        if (verbose > 1) {
            char b[16];
            fprintf(stderr, "depth %d root:", depth);
            for (int i = 0; i < rootCount && i < 8; i++) {
                move_to_str(rootMoves[i].move, b);
                fprintf(stderr, " %s=%d", b, rootMoves[i].score);
            }
            fputc('\n', stderr);
        }
        if (rootBest == stableMove && ABS(score - stableScore) <= 8) {
            stableCount++;
        } else {
            stableCount = 0;
            stableMove = rootBest;
            stableScore = score;
        }
        long long el = now_us() - startUs;
        if (verbose) print_info(depth, score, el);
        if (ABS(score) >= MATE_BOUND) break;
        if (searchDepth && depth >= searchDepth) break;
        if (el > budget * 45 / 100) break;
        if (depth >= 10 && stableCount >= 6 && el > budget * 20 / 100) break;
    }
    return rootBest;
}

/* ------------------------------------------------------------------ */
/* perft / bench                                                      */
/* ------------------------------------------------------------------ */

#ifdef PERFT_DEBUG
static int dbgPath[MAX_PLY], dbgPly = 0;
static void dbg_dump(const char *why, int m) {
    char b[16];
    fprintf(stderr, "%s:", why);
    for (int k = 0; k < dbgPly; k++) {
        move_to_str(dbgPath[k], b);
        fprintf(stderr, " %s", b);
    }
    if (m) {
        move_to_str(m, b);
        fprintf(stderr, " | %s", b);
    }
    fprintf(stderr, " (side %d)\n", pos.side);
    for (int r = 7; r >= 0; r--) {
        for (int f = 0; f < 8; f++) {
            int s = SQ(f, r), pc = pos.board[s];
            char c = (pc >= 0 && pc <= KING) ? "PNBRQK"[pc] : (pc == NO_PIECE ? '.' : '?');
            if (pc >= 0 && pc <= KING && (pos.occ[BLACK] & BIT(s))) c = (char)(c | 0x20);
            fputc(c, stderr);
        }
        fputc(' ', stderr);
        for (int f = 0; f < 8; f++)
            fputc((pos.occ[WHITE] & BIT(SQ(f, r))) ? 'W' : (pos.occ[BLACK] & BIT(SQ(f, r))) ? 'b' : '.', stderr);
        fputc('\n', stderr);
    }
    for (int c = 0; c < 2; c++)
        for (int pc = 0; pc < 6; pc++)
            fprintf(stderr, "%c%c %016llx\n", c ? 'b' : 'w', "PNBRQK"[pc], (unsigned long long)pos.bb[c][pc]);
    exit(1);
}

/* Every square's board entry, occupancy and piece bitboards must agree. */
static int dbg_ok(void) {
    const Pos *p = &pos;
    for (int s = 0; s < 64; s++) {
        int pc = p->board[s];
        U64 b = BIT(s);
        if (pc == NO_PIECE) {
            if (p->all & b) return 0;
            continue;
        }
        if (pc < 0 || pc > KING) return 0;
        int w = (p->occ[WHITE] & b) != 0, bl = (p->occ[BLACK] & b) != 0;
        if (w == bl) return 0;
        if (!(p->bb[w ? WHITE : BLACK][pc] & b)) return 0;
    }
    if (p->all != (p->occ[WHITE] | p->occ[BLACK])) return 0;
    for (int c = 0; c < 2; c++)
        for (int pc = 0; pc < 6; pc++)
            for (U64 x = p->bb[c][pc]; x; x &= x - 1)
                if (p->board[LSB(x)] != pc) return 0;
    if (!(p->bb[WHITE][KING] & BIT(p->ksq[WHITE])) || !(p->bb[BLACK][KING] & BIT(p->ksq[BLACK]))) return 0;
    if (POPCNT(p->bb[WHITE][KING]) != 1 || POPCNT(p->bb[BLACK][KING]) != 1) return 0;
    return 1;
}
#endif

static U64 perft(int depth) {
    MoveList ml;
    Undo u;
    ml.count = 0;
    if (depth <= 0) return 1;
    gen_all(&pos, &ml);
    U64 n = 0;
    for (int i = 0; i < ml.count; i++) {
        int m = ml.moves[i];
#ifdef PERFT_DEBUG
        if (pos.board[FROM(m)] < 0 || pos.board[FROM(m)] > KING) dbg_dump("move from empty square", m);
        dbgPath[dbgPly++] = m;
#endif
        if (depth == 1 && FLAG(m) != FLAG_EP) {
            n++;
#ifdef PERFT_DEBUG
            dbgPly--;
#endif
            continue;
        }
        if (!make_move(&pos, m, &u)) {
#ifdef PERFT_DEBUG
            dbgPly--;
#endif
            continue;
        }
#ifdef PERFT_DEBUG
        if (!dbg_ok()) dbg_dump("inconsistent after make", 0);
#endif
        n += depth == 1 ? 1 : perft(depth - 1);
        unmake_move(&pos, &u);
#ifdef PERFT_DEBUG
        dbgPly--;
        if (!dbg_ok()) dbg_dump("inconsistent after unmake", 0);
#endif
    }
    return n;
}

static const struct { const char *fen; int depth; U64 nodes; } PerftSuite[] = {
    {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 5, 4865609ULL},
    {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 6, 119060324ULL},
    {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 4, 4085603ULL},
    {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 5, 193690690ULL},
    {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 6, 11030083ULL},
    {"r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", 5, 15833292ULL},
    {"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 5, 89941194ULL},
    {"r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 5, 164075551ULL},
    {"8/5bk1/8/2Pp4/8/1K6/8/8 w - d6 0 1", 6, 824064ULL},
    {"8/8/1k6/2b5/2pP4/8/5K2/8 b - d3 0 1", 6, 1440467ULL},
    {"5k2/8/8/8/8/8/8/4K2R w K - 0 1", 6, 661072ULL},
    {"3k4/8/8/8/8/8/8/R3K3 w Q - 0 1", 6, 803711ULL},
    {"r3k2r/1b4bq/8/8/8/8/7B/R3K2R w KQkq - 0 1", 4, 1274206ULL},
    {"r3k2r/8/3Q4/8/8/5q2/8/R3K2R b KQkq - 0 1", 4, 1720476ULL},
    {"2K2r2/4P3/8/8/8/8/8/3k4 w - - 0 1", 6, 3821001ULL},
    {"8/P1k5/K7/8/8/8/8/8 w - - 0 1", 6, 92683ULL},
    {"K1k5/8/P7/8/8/8/8/8 w - - 0 1", 6, 2217ULL},
    {"8/k1P5/8/1K6/8/8/8/8 w - - 0 1", 7, 567584ULL},
    {"8/8/2k5/5q2/5n2/8/5K2/8 b - - 0 1", 4, 23527ULL},
};

static int perftsuite(void) {
    int fails = 0;
    for (size_t i = 0; i < sizeof PerftSuite / sizeof PerftSuite[0]; i++) {
        if (!parse_fen(&pos, PerftSuite[i].fen)) {
            printf("bad fen: %s\n", PerftSuite[i].fen);
            fails++;
            continue;
        }
        long long t0 = now_us();
        U64 n = perft(PerftSuite[i].depth);
        long long el = now_us() - t0;
        int ok = n == PerftSuite[i].nodes;
        if (!ok) fails++;
        printf("%s perft(%d) = %12llu  %-12s %8.2f Mclocks/s\n", ok ? "ok  " : "FAIL", PerftSuite[i].depth,
               (unsigned long long)n, PerftSuite[i].fen, el > 0 ? (double)n / (double)el : 0.0);
    }
    printf("%s: %d failures\n", fails ? "FAIL" : "PASS", fails);
    return fails ? 1 : 0;
}

static const char *BenchFens[] = {
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
    "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
    "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
    "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
    "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
    "4k3/8/8/8/8/8/8/4K2R w K - 0 1",
    "8/5bk1/8/2Pp4/8/1K6/8/8 w - d6 0 1",
};

static void bench(int depth) {
    long long t0 = now_us();
    U64 total = 0;
    searchDepth = depth;
    verbose = 1;
    for (size_t i = 0; i < sizeof BenchFens / sizeof BenchFens[0]; i++) {
        if (!parse_fen(&pos, BenchFens[i])) continue;
        histLen = 0;
        histKey[0] = pos.key;
        char dummy[16];
        think(LLONG_MAX / 2, &dummy, 0, 0);
        total += nodes;
    }
    long long el = now_us() - t0;
    printf("bench depth %d: %llu nodes in %lld ms (%.2f Mnps)\n", depth, (unsigned long long)total, el / 1000,
           el > 0 ? (double)total / (double)el : 0.0);
}

/* ------------------------------------------------------------------ */
/* JSON-lines protocol                                                */
/* ------------------------------------------------------------------ */

static int json_string(const char *line, const char *key, char *out, size_t n) {
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *q = strstr(line, pat);
    if (!q) return 0;
    q += strlen(pat);
    while (*q == ' ' || *q == ':') q++;
    if (*q == 'n') return 0; /* null */
    if (*q != '"') return 0;
    q++;
    size_t i = 0;
    while (*q && *q != '"') {
        if (*q == '\\' && q[1]) q++;
        if (i + 1 < n) out[i++] = *q;
        q++;
    }
    out[i] = 0;
    return 1;
}

static int json_int(const char *line, const char *key, int dflt) {
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *q = strstr(line, pat);
    if (!q) return dflt;
    q += strlen(pat);
    while (*q == ' ' || *q == ':') q++;
    if (*q == 'n' || (*q != '-' && (*q < '0' || *q > '9'))) return dflt;
    return atoi(q);
}

static int json_array(const char *line, const char *key, char out[][16], int max) {
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *q = strstr(line, pat);
    if (!q) return 0;
    q = strchr(q + strlen(pat), '[');
    if (!q) return 0;
    q++;
    int n = 0;
    while (*q && *q != ']') {
        if (*q == '"') {
            q++;
            size_t i = 0;
            while (*q && *q != '"' && *q != ']') {
                if (i + 1 < 16) out[n][i++] = *q;
                q++;
            }
            out[n][i] = 0;
            if (i) n++;
            if (n >= max) break;
        } else if (*q == ']')
            break;
        q++;
    }
    return n;
}

/* Game history rebuilt from the request stream (the FEN carries no history). */
static Pos gamePos;
static U64 gameKeys[1024];
static int gameKeyCount, haveGame, lastMove, firstRequest = 1;

static int same_position(const Pos *a, const Pos *b) {
    for (int c = 0; c < 2; c++)
        for (int pc = 0; pc < 6; pc++)
            if (a->bb[c][pc] != b->bb[c][pc]) return 0;
    return a->side == b->side && a->castle == b->castle && a->ep == b->ep;
}

/* Picks a move for the request position.  Returns 0 if no safe move could be produced. */
static int choose_move(const Pos *req, const char (*sans)[16], int nsan, int avoid, long long deadline) {
    int fresh = 1;
    if (haveGame) {
        if (same_position(&gamePos, req)) {
            fresh = 0; /* same position again (e.g. a rejected move): keep the history */
        } else {
            Pos tmp = gamePos;
            Undo u;
            if (make_move(&tmp, lastMove, &u)) {
                U64 keyAfterMine = tmp.key;
                MoveList ml;
                ml.count = 0;
                gen_all(&tmp, &ml);
                int found = 0;
                for (int i = 0; i < ml.count && !found; i++) {
                    if (!make_move(&tmp, ml.moves[i], &undoStack[0])) continue;
                    if (same_position(&tmp, req)) {
                        found = 1;
                        gameKeys[gameKeyCount++] = keyAfterMine;
                        gameKeys[gameKeyCount++] = tmp.key;
                        gamePos = tmp;
                    }
                    unmake_move(&tmp, &undoStack[0]);
                }
                if (found) {
                    fresh = 0;
                    lastMove = 0;
                }
            }
        }
    }
    if (fresh) {
        gamePos = *req;
        gameKeyCount = 0;
        gameKeys[gameKeyCount++] = gamePos.key;
        lastMove = 0;
    }
    haveGame = 1;

    pos = gamePos;
    histLen = 0;
    for (int i = 0; i < gameKeyCount; i++) histKey[i] = gameKeys[i];
    histLen = gameKeyCount - 1;

    int m = think(deadline, sans, nsan, avoid ? lastMove : 0);
    if (!m) return 0;
    /* the move must be in the runner's legal list */
    if (nsan > 0) {
        int ok = 0;
        for (int j = 0; j < nsan && !ok; j++)
            if (san_matches(&gamePos, m, sans[j])) ok = 1;
        if (!ok) return 0;
    }
    lastMove = m;
    return m;
}

/* Wall-clock budget for this move: the per-move cap, tapered so the game
 * never exhausts the sandbox's 120 s CPU allowance. */
static int budget_us(int ply) {
    long long left = 112000000LL - cpu_us();
    if (left < 0) left = 0;
    int movesLeft = (MAX_GAME_PLY - ply) / 2;
    if (movesLeft < 6) movesLeft = 6;
    long long b = left * 3 / (2 * movesLeft);
    if (b > maxBudgetUs) b = maxBudgetUs;
    if (b < 5000) b = 5000;
    return (int)b;
}

static void protocol_loop(void) {
    char *line = NULL;
    size_t cap = 0;
    noiseSeed = mix64((U64)now_us());
    while (getline(&line, &cap, stdin) > 0) {
        long long arrival = now_us();
        if (!strstr(line, "\"choose\"")) continue;
        char fen[512], turnS[16], sans[MAX_MOVE][16];
        int haveFen = json_string(line, "fen", fen, sizeof fen);
        int haveTurn = json_string(line, "turn", turnS, sizeof turnS);
        int ply = json_int(line, "ply", 0);
        int nsan = json_array(line, "legal_moves", sans, MAX_MOVE);
        char err[256];
        int hasError = json_string(line, "error", err, sizeof err);
        Pos req;
        int m = 0;
        if (haveFen && parse_fen(&req, fen)) {
            if (haveTurn) {
                int side = !strcmp(turnS, "white") ? WHITE : !strcmp(turnS, "black") ? BLACK : req.side;
                if (side != req.side) {
                    req.side = side;
                    pos_finish(&req);
                }
            }
            gamePlyNoise = ply;
            long long start = arrival;
            if (firstRequest && arrival - procStartUs < 500000) start = procStartUs;
            long long deadline = start + budget_us(ply);
            m = choose_move(&req, sans, nsan, hasError, deadline);
            firstRequest = 0;
        }
        if (m) {
            char buf[16];
            move_to_str(m, buf);
            if (IS_PROMO(m)) {
                static const char pc[4] = {'n', 'b', 'r', 'q'};
                printf("{\"type\":\"move\",\"from\":\"%c%c\",\"to\":\"%c%c\",\"promotion\":\"%c\"}\n", buf[0], buf[1],
                       buf[2], buf[3], pc[FLAG(m) & 3]);
            } else
                printf("{\"type\":\"move\",\"from\":\"%c%c\",\"to\":\"%c%c\"}\n", buf[0], buf[1], buf[2], buf[3]);
        } else if (nsan > 0) {
            /* cannot reason about the position: echo a legal move from the runner */
            printf("{\"type\":\"move\",\"san\":\"%s\"}\n", sans[0]);
        } else
            continue;
        fflush(stdout);
    }
    free(line);
}

/* ------------------------------------------------------------------ */
/* CLI                                                                */
/* ------------------------------------------------------------------ */

static void set_root(const char *fen) {
    if (!parse_fen(&pos, fen)) {
        fprintf(stderr, "bad fen: %s\n", fen);
        exit(2);
    }
    histLen = 0;
    histKey[0] = pos.key;
}

static int cli(int argc, char **argv) {
    const char *cmd = argv[1];
    if (!strcmp(cmd, "perftsuite")) return perftsuite();
    if (argc >= 4 && !strcmp(cmd, "perft")) {
        set_root(argv[2]);
        int d = atoi(argv[3]);
        long long t0 = now_us();
        U64 n = perft(d);
        long long el = now_us() - t0;
        printf("perft(%d) = %llu  (%.3f s, %.2f Mnps)\n", d, (unsigned long long)n, el / 1e6,
               el > 0 ? (double)n / (double)el : 0.0);
        return 0;
    }
    if (argc >= 4 && !strcmp(cmd, "divide")) {
        set_root(argv[2]);
        int d = atoi(argv[3]);
        MoveList ml;
        ml.count = 0;
        gen_all(&pos, &ml);
        U64 total = 0;
        char buf[16];
        for (int i = 0; i < ml.count; i++) {
            int m = ml.moves[i];
            if (!make_move(&pos, m, &undoStack[0])) continue;
            U64 n = perft(d - 1);
            unmake_move(&pos, &undoStack[0]);
            total += n;
            move_to_str(m, buf);
            printf("%s: %llu\n", buf, (unsigned long long)n);
        }
        printf("total: %llu\n", (unsigned long long)total);
        return 0;
    }
    if (argc >= 4 && !strcmp(cmd, "go")) {
        set_root(argv[2]);
        int ms = atoi(argv[3]);
        if (getenv("ENGINE_TRACE")) dbgTrace = atoi(getenv("ENGINE_TRACE"));
        verbose = getenv("ENGINE_VERBOSE") ? atoi(getenv("ENGINE_VERBOSE")) : 1;
        noiseSeed = mix64(12345);
        long long t0 = now_us();
        char dummy[16];
        int m = think(t0 + ms * 1000LL, &dummy, 0, 0);
        char buf[16];
        move_to_str(m, buf);
        printf("bestmove %s  (time %lld ms, nodes %llu)\n", buf, (now_us() - t0) / 1000,
               (unsigned long long)nodes);
        return 0;
    }
    if (argc >= 3 && !strcmp(cmd, "eval")) {
        set_root(argv[2]);
        printf("static eval: %d (side to move)\n", evaluate(&pos, 0, 0));
        return 0;
    }
    if (argc >= 3 && !strcmp(cmd, "moves")) {
        /* prints every legal move as e2e4 / e7e8q, one per line */
        set_root(argv[2]);
        MoveList ml;
        ml.count = 0;
        gen_all(&pos, &ml);
        char buf[16];
        for (int i = 0; i < ml.count; i++) {
            int m = ml.moves[i];
            if (!make_move(&pos, m, &undoStack[0])) continue;
            unmake_move(&pos, &undoStack[0]);
            move_to_str(m, buf);
            printf("%s\n", buf);
        }
        return 0;
    }
    if (argc >= 4 && !strcmp(cmd, "maketest")) {
        set_root(argv[2]);
        char buf[16];
        printf("root key %llx pawnKey %llx mg %d/%d eg %d/%d\n", (unsigned long long)pos.key,
               (unsigned long long)pos.pawnKey, pos.mg[0], pos.mg[1], pos.eg[0], pos.eg[1]);
        MoveList ml;
        ml.count = 0;
        gen_all(&pos, &ml);
        int want = -1;
        for (int i = 0; i < ml.count; i++) {
            move_to_str(ml.moves[i], buf);
            if (!strcmp(buf, argv[3])) want = ml.moves[i];
        }
        if (want < 0) {
            printf("move not found\n");
            return 1;
        }
        Undo u;
        make_move(&pos, want, &u);
        printf("after %s: incr key %llx pawnKey %llx mg %d/%d eg %d/%d\n", argv[3], (unsigned long long)pos.key,
               (unsigned long long)pos.pawnKey, pos.mg[0], pos.mg[1], pos.eg[0], pos.eg[1]);
        Pos t = pos;
        pos_finish(&t);
        printf("            scratch key %llx pawnKey %llx mg %d/%d eg %d/%d\n", (unsigned long long)t.key,
               (unsigned long long)t.pawnKey, t.mg[0], t.mg[1], t.eg[0], t.eg[1]);
        unmake_move(&pos, &u);
        printf("unmade:     key %llx pawnKey %llx mg %d/%d eg %d/%d\n", (unsigned long long)pos.key,
               (unsigned long long)pos.pawnKey, pos.mg[0], pos.mg[1], pos.eg[0], pos.eg[1]);
        return 0;
    }
    if (argc >= 3 && !strcmp(cmd, "show")) {
        set_root(argv[2]);
        for (int r = 7; r >= 0; r--) {
            for (int f = 0; f < 8; f++) {
                int s = SQ(f, r), pc = pos.board[s];
                char c = pc == NO_PIECE ? '.' : "PNBRQK"[pc];
                if (pc != NO_PIECE && (pos.occ[BLACK] & BIT(s))) c = (char)(c | 0x20);
                putchar(c);
            }
            putchar('\n');
        }
        printf("side %d ep %d castle %d fifty %d key %llx\n", pos.side, pos.ep, pos.castle, pos.fifty,
               (unsigned long long)pos.key);
        return 0;
    }
    if (!strcmp(cmd, "bench")) {
        bench(argc >= 3 ? atoi(argv[2]) : 12);
        return 0;
    }
    fprintf(stderr, "usage: engine [perft|divide|go|eval|bench|perftsuite] ...\n");
    return 1;
}

int main(int argc, char **argv) {
    procStartUs = now_us();
    init_attacks();
    init_eval_tables();
    tt_alloc();
    if (argc > 1 && !strcmp(argv[1], "--ms") && argc >= 3) {
        maxBudgetUs = MAX(1000, MIN(850000, atoi(argv[2]) * 1000));
        argc -= 2;
        argv += 2;
    }
    if (argc > 1) return cli(argc, argv);
    protocol_loop();
    return 0;
}
