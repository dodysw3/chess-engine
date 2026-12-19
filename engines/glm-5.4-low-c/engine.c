/*
 * glm-5.4-low-c — a bitboard chess engine in plain C.
 *
 * Speaks the JSON-lines "choose" protocol from ENGINES.md on stdin/stdout.
 *   request : {"type":"choose","fen":...,"turn":"white"|"black","legal_moves":[...],"ply":N,"error":null}
 *   response: {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
 *
 * Squares are 0 = a1 ... 63 = h8. Build: see build.sh
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <math.h>
#include <time.h>
#include <limits.h>
#include <unistd.h>

typedef uint64_t u64;

enum { WHITE, BLACK };
enum { PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING };
enum { F_NONE = 0, F_EP = 1, F_CASTLE = 2, F_DPUSH = 3 };
#define EMPTY 12
#define PIECE(c, pt)   (((c) * 6) + (pt))
#define COLOR_OF(pc)   ((pc) / 6)
#define TYPE_OF(pc)    ((pc) % 6)
#define BIT(s)         (1ULL << (s))

#define MOVE(f, t, cap, promo, flag) \
    ((f) | ((t) << 6) | ((cap) << 15) | ((promo) << 18) | ((flag) << 21))
#define FROM(m)        ((m) & 63)
#define TO(m)          (((m) >> 6) & 63)
#define CAPTURED(m)    (((m) >> 15) & 7)
#define PROMO(m)       (((m) >> 18) & 7)
#define FLAG(m)        (((m) >> 21) & 3)
#define NO_CAP 7
#define IS_QUIET(m)  (CAPTURED(m) == NO_CAP && PROMO(m) == 0)

#define MAX_PLY 120
#define MATE 30000
#define MATE_BOUND 29000
#define INF 32000
#define VALUE_NONE SHRT_MAX

enum { TT_NONE = 0, TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3 };

typedef struct {
    int m[256];
    int s[256];
    int n;
} MoveList;

typedef struct {
    u64 bb[2][6];
    u64 occ[2];
    u64 all;
    int board[64];
    int stm, castling, ep, halfmove;
    u64 key;
} Pos;

typedef struct {
    u64 key;
    int16_t score;
    int16_t eval;
    int8_t depth;
    uint8_t flag;
    uint32_t move;
} TTEntry;

/* ------------------------------------------------------------------ tables */

static u64 knight_att[64], king_att[64], pawn_att[2][64];
static u64 rook_mask[64], bishop_mask[64], rook_magic[64], bishop_magic[64];
static int rook_shift[64], bishop_shift[64];
static u64 *rook_tbl[64], *bishop_tbl[64];
static u64 file_mask[8], rank_mask[8], adj_files[64], passed_mask[2][64], front_mask[2][64];
static int castle_mask[64];
static u64 zpc[12][64], zcast[16], zep[8], zstm;
static int lmr_tbl[MAX_PLY][64];
static int lmp_tbl[8];

static const int see_val[6] = {100, 320, 330, 500, 900, 2000};

static int pst_mg[12][64], pst_eg[12][64];   /* PeSTO + per-game jitter */

/* PeSTO tables, written a8..h8 first (index 0 = a8). */
static const int mg_pawn[64] = {
    0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10,
    5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5,
    5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0 };
static const int eg_pawn[64] = {
    0,0,0,0,0,0,0,0, 80,80,80,80,80,80,80,80, 50,50,50,50,50,50,50,50,
    30,30,30,30,30,30,30,30, 15,15,15,15,15,15,15,15, 0,0,0,0,0,0,0,0,
    15,15,15,15,15,15,15,15, 0,0,0,0,0,0,0,0 };
static const int mg_knight[64] = {
    -50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40,
    -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30,
    -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30,
    -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50 };
static const int eg_knight[64] = {
    -50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40,
    -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30,
    -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30,
    -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50 };
static const int mg_bishop[64] = {
    -20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10,
    -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10,
    -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10,
    -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20 };
static const int eg_bishop[64] = {
    -20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10,
    -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10,
    -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10,
    -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20 };
static const int mg_rook[64] = {
    0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5,
    -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
    -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0 };
static const int eg_rook[64] = {
    0,0,0,0,0,0,0,0, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
    -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
    5,10,10,10,10,10,10,5, 0,0,0,0,0,0,0,0 };
static const int mg_queen[64] = {
    -20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10,
    -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5,
    -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20 };
static const int eg_queen[64] = {
    -20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10,
    -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5,
    -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20 };
static const int mg_king[64] = {
    -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
    -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10,
    20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20 };
static const int eg_king[64] = {
    -50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30,
    -30,-10,20,30,30,20,-10,-30, -30,-10,30,40,40,30,-10,-30,
    -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30,
    -30,-30,0,0,0,0,-30,-30, -50,-30,-30,-30,-30,-30,-30,-50 };

/* PeSTO material values (the PSTs above are PeSTO's and pair with these) */
static const int mat_mg[6] = {82, 337, 365, 477, 1025, 0};
static const int mat_eg[6] = {94, 281, 297, 512, 936, 0};

static const int passed_mg[8] = {0, 4, 8, 18, 30, 55, 95, 0};
static const int passed_eg[8] = {0, 12, 22, 42, 75, 130, 210, 0};
/* king attack units (knight/bishop 2, rook 3, queen 5 per zone square) -> centipawn penalty */
static int ks_score(int u) {
    static const int small[7] = {0, 0, 1, 2, 3, 5, 7};
    if (u <= 6) return small[u];
    int v = 7 + (int)(2.6 * (u - 6));
    return v > 263 ? 263 : v;
}

/* ------------------------------------------------------------- utilities */

static inline int lsb(u64 b) { return __builtin_ctzll(b); }
static inline int msb(u64 b) { return 63 - __builtin_clzll(b); }
static inline int popcnt(u64 b) { return __builtin_popcountll(b); }
static inline int rel_rank(int c, int s) { return c == WHITE ? (s >> 3) : 7 - (s >> 3); }

static u64 now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (u64)ts.tv_sec * 1000000000ULL + ts.tv_nsec;
}
static u64 cpu_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts);
    return (u64)ts.tv_sec * 1000000000ULL + ts.tv_nsec;
}

static u64 rng_s = 0x9E3779B97F4A7C15ULL;
static u64 rnd64(void) {
    u64 x = rng_s;
    x ^= x >> 12; x ^= x << 25; x ^= x >> 27;
    rng_s = x;
    return x * 2685821657736338717ULL;
}

/* --------------------------------------------------------------- attacks */

#include <immintrin.h>
static int has_bmi2;

/* Index of `occ` restricted to `mask`: PEXT when the CPU has it, otherwise plain magics. */
static inline int slide_index(int s, u64 occ, int is_rook) {
    if (has_bmi2) {
        u64 mask = is_rook ? rook_mask[s] : bishop_mask[s];
        return (int)__builtin_ia32_pext_di(occ, mask);
    }
    if (is_rook) return (int)(((occ & rook_mask[s]) * rook_magic[s]) >> rook_shift[s]);
    return (int)(((occ & bishop_mask[s]) * bishop_magic[s]) >> bishop_shift[s]);
}
static inline u64 rook_attacks(int s, u64 occ) {
    return rook_tbl[s][slide_index(s, occ, 1)];
}
static inline u64 bishop_attacks(int s, u64 occ) {
    return bishop_tbl[s][slide_index(s, occ, 0)];
}

static u64 slide_att(int s, u64 occ, const int dr[4], const int df[4]) {
    u64 a = 0;
    int r = s >> 3, f = s & 7, i;
    for (i = 0; i < 4; i++) {
        int rr = r + dr[i], ff = f + df[i];
        while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
            int t = rr * 8 + ff;
            a |= BIT(t);
            if (occ & BIT(t)) break;
            rr += dr[i]; ff += df[i];
        }
    }
    return a;
}

static void init_tables(void) {
    static const int nr[8] = {2, 2, 1, 1, -1, -1, -2, -2}, nf[8] = {1, -1, 2, -2, 2, -2, 1, -1};
    static const int kr[8] = {1, 1, 1, 0, 0, -1, -1, -1}, kf[8] = {1, 0, -1, 1, -1, 1, 0, -1};
    static const int rd[4] = {1, -1, 0, 0}, rf[4] = {0, 0, 1, -1};
    static const int bd[4] = {1, 1, -1, -1}, bf[4] = {1, -1, 1, -1};
    u64 occ[4096], ref[4096], used[4096];
    int i, s;
    for (i = 0; i < 8; i++) {
        file_mask[i] = 0x0101010101010101ULL << i;
        rank_mask[i] = 0xFFULL << (8 * i);
    }
    for (s = 0; s < 64; s++) {
        int r = s >> 3, f = s & 7;
        u64 w = 0, bl = 0;
        for (i = 0; i < 8; i++) {
            int rr = r + nr[i], ff = f + nf[i];
            if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) knight_att[s] |= BIT(rr * 8 + ff);
            rr = r + kr[i]; ff = f + kf[i];
            if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) king_att[s] |= BIT(rr * 8 + ff);
        }
        if (r < 7) {
            if (f > 0) w |= BIT(s + 7);
            if (f < 7) w |= BIT(s + 9);
        }
        if (r > 0) {
            if (f > 0) bl |= BIT(s - 9);
            if (f < 7) bl |= BIT(s - 7);
        }
        pawn_att[WHITE][s] = w;
        pawn_att[BLACK][s] = bl;
        adj_files[s] = (f > 0 ? file_mask[f - 1] : 0) | file_mask[f] | (f < 7 ? file_mask[f + 1] : 0);
        castle_mask[s] = 15;
        for (int rr = 0; rr < 8; rr++) {
            if (rr > r) front_mask[WHITE][s] |= rank_mask[rr];
            if (rr < r) front_mask[BLACK][s] |= rank_mask[rr];
        }
        passed_mask[WHITE][s] = adj_files[s] & front_mask[WHITE][s];
        passed_mask[BLACK][s] = adj_files[s] & front_mask[BLACK][s];
        {
            static const int xr[4] = {0, 0, 0, 0}, xf[4] = {1, -1, 1, -1}, yr[4] = {1, -1, 1, -1}, yf[4] = {0, 0, 0, 0};
            rook_mask[s] = (slide_att(s, 0, xr, xf) & ~(file_mask[0] | file_mask[7])) |
                           (slide_att(s, 0, yr, yf) & ~(rank_mask[0] | rank_mask[7]));
        }
        bishop_mask[s] = slide_att(s, 0, bd, bf) & ~(file_mask[0] | file_mask[7] | rank_mask[0] | rank_mask[7]);
        rook_shift[s] = 64 - popcnt(rook_mask[s]);
        bishop_shift[s] = 64 - popcnt(bishop_mask[s]);
    }
    castle_mask[0] = 15 & ~2;   /* a1 */
    castle_mask[4] = 15 & ~3;   /* e1 */
    castle_mask[7] = 15 & ~1;   /* h1 */
    castle_mask[56] = 15 & ~8;  /* a8 */
    castle_mask[60] = 15 & ~12; /* e8 */
    castle_mask[63] = 15 & ~4;  /* h8 */

    rng_s = 0x1234567887654321ULL;
    for (int pc = 0; pc < 12; pc++) for (s = 0; s < 64; s++) zpc[pc][s] = rnd64();
    for (i = 0; i < 16; i++) zcast[i] = rnd64();
    for (i = 0; i < 8; i++) zep[i] = rnd64();
    zstm = rnd64();

    for (int d = 0; d < MAX_PLY; d++)
        for (int m = 0; m < 64; m++)
            lmr_tbl[d][m] = (d < 1 || m < 1) ? 0 : (int)(0.5 + log((double)d) * log((double)m) / 2.4);
    for (i = 0; i < 8; i++) lmp_tbl[i] = 3 + i * i;

    /* sliding attack tables: PEXT-indexed when available, plain magic otherwise */
    has_bmi2 = __builtin_cpu_supports("bmi2");
    for (int is_rook = 0; is_rook < 2; is_rook++) {
        for (s = 0; s < 64; s++) {
            u64 mask = is_rook ? rook_mask[s] : bishop_mask[s];
            int bits = popcnt(mask), n = 1 << bits, shift = is_rook ? rook_shift[s] : bishop_shift[s];
            u64 *tbl = calloc((size_t)n, sizeof(u64));
            int cnt = 0;
            u64 b = 0;
            do {
                occ[cnt] = b;
                ref[cnt] = is_rook ? slide_att(s, b, rd, rf) : slide_att(s, b, bd, bf);
                cnt++;
                b = (b - mask) & mask;
            } while (b);
            if (has_bmi2) {
                for (int k = 0; k < n; k++) tbl[__builtin_ia32_pext_di(occ[k], mask)] = ref[k];
                if (is_rook) rook_tbl[s] = tbl; else bishop_tbl[s] = tbl;
                continue;
            }
            rng_s = 0x1234567887654321ULL + (u64)s * 7919ULL + (u64)is_rook;
            for (;;) {
                u64 magic = rnd64() & rnd64() & rnd64();
                int ok = 1;
                memset(used, 0, (size_t)n * sizeof(u64));
                for (int k = 0; k < n && ok; k++) {
                    int idx = (int)((occ[k] * magic) >> shift);
                    if (!used[idx]) { used[idx] = 1; tbl[idx] = ref[k]; }
                    else if (tbl[idx] != ref[k]) ok = 0;
                }
                if (ok) {
                    if (is_rook) { rook_magic[s] = magic; rook_tbl[s] = tbl; }
                    else { bishop_magic[s] = magic; bishop_tbl[s] = tbl; }
                    break;
                }
            }
        }
    }
}

static void init_pst(int jitter) {
    /* PeSTO tables are indexed a8-first; mirror for our a1-first squares. */
    for (int pc = 0; pc < 12; pc++) {
        const int *mg, *eg;
        switch (pc % 6) {
            case PAWN:   mg = mg_pawn;   eg = eg_pawn;   break;
            case KNIGHT: mg = mg_knight; eg = eg_knight; break;
            case BISHOP: mg = mg_bishop; eg = eg_bishop; break;
            case ROOK:   mg = mg_rook;   eg = eg_rook;   break;
            case QUEEN:  mg = mg_queen;  eg = eg_queen;  break;
            default:     mg = mg_king;   eg = eg_king;   break;
        }
        for (int s = 0; s < 64; s++) {
            int r = s >> 3, f = s & 7;
            int idx = pc < 6 ? (7 - r) * 8 + f : r * 8 + f;
            int j = jitter ? (int)(rnd64() % (u64)(2 * jitter + 1)) - jitter : 0;
            pst_mg[pc][s] = mg[idx] + j;
            pst_eg[pc][s] = eg[idx] + j;
        }
    }
}

/* ------------------------------------------------------- board updates */

static void add_piece(Pos *p, int c, int pt, int s, u64 *key) {
    u64 b = BIT(s);
    p->bb[c][pt] |= b; p->occ[c] |= b; p->all |= b; p->board[s] = PIECE(c, pt);
    *key ^= zpc[PIECE(c, pt)][s];
}
static void remove_piece(Pos *p, int c, int pt, int s, u64 *key) {
    u64 b = BIT(s);
    p->bb[c][pt] ^= b; p->occ[c] ^= b; p->all ^= b; p->board[s] = EMPTY;
    *key ^= zpc[PIECE(c, pt)][s];
}

/* ----------------------------------------------------------- move making */

static u64 repstack[4096];
static int repn;

static void make(Pos *p, int m) {
    int from = FROM(m), to = TO(m), us = p->stm, them = us ^ 1;
    int pt = TYPE_OF(p->board[from]), flag = FLAG(m), promo = PROMO(m);
    u64 key = p->key;

    key ^= zcast[p->castling];
    if (p->ep >= 0) key ^= zep[p->ep & 7];
    p->halfmove++;
    p->ep = -1;

    if (flag == F_EP) {
        remove_piece(p, them, PAWN, us == WHITE ? to - 8 : to + 8, &key);
        p->halfmove = 0;
    } else if (p->board[to] != EMPTY) {
        remove_piece(p, them, TYPE_OF(p->board[to]), to, &key);
        p->halfmove = 0;
    }
    remove_piece(p, us, pt, from, &key);
    add_piece(p, us, promo ? promo : pt, to, &key);
    if (pt == PAWN) {
        p->halfmove = 0;
        if (flag == F_DPUSH) {
            int eps = (from + to) / 2;
            if (pawn_att[us][eps] & p->bb[them][PAWN]) p->ep = eps;
        }
    }
    if (flag == F_CASTLE) {
        int rf, rt;
        if (to > from) { rf = from + 3; rt = from + 1; } else { rf = from - 4; rt = from - 1; }
        remove_piece(p, us, ROOK, rf, &key);
        add_piece(p, us, ROOK, rt, &key);
    }
    p->castling &= castle_mask[from] & castle_mask[to];
    if (p->ep >= 0) key ^= zep[p->ep & 7];
    key ^= zcast[p->castling];
    key ^= zstm;
    p->key = key;
    p->stm = them;
    if (repn < 4095) repstack[repn++] = key;
}

static void make_null(Pos *p) {
    if (p->ep >= 0) p->key ^= zep[p->ep & 7];
    p->ep = -1;
    p->key ^= zstm;
    p->stm ^= 1;
    if (repn < 4095) repstack[repn++] = 0;   /* never matches: null path is not a repetition */
}

/* Undo = restore a saved copy of Pos and pop the repetition stack. */

/* ------------------------------------------------------- move generation */

static inline int king_sq(const Pos *p, int c) { return lsb(p->bb[c][KING]); }

static int attacked(const Pos *p, int sq, int by) {
    if (pawn_att[by ^ 1][sq] & p->bb[by][PAWN]) return 1;
    if (knight_att[sq] & p->bb[by][KNIGHT]) return 1;
    if (king_att[sq] & p->bb[by][KING]) return 1;
    if (bishop_attacks(sq, p->all) & (p->bb[by][BISHOP] | p->bb[by][QUEEN])) return 1;
    if (rook_attacks(sq, p->all) & (p->bb[by][ROOK] | p->bb[by][QUEEN])) return 1;
    return 0;
}

static inline int in_check(const Pos *p) { return attacked(p, king_sq(p, p->stm), p->stm ^ 1); }

static void add_move(MoveList *ml, int m) { ml->m[ml->n] = m; ml->s[ml->n] = 0; ml->n++; }

static void gen_moves(const Pos *p, MoveList *ml, int caps_only) {
    int us = p->stm, them = us ^ 1;
    u64 own = p->occ[us], opp = p->occ[them], all = p->all, empty = ~all;
    u64 b, att;
    int from, to;

    ml->n = 0;
    /* pawns */
    b = p->bb[us][PAWN];
    while (b) {
        from = lsb(b); b &= b - 1;
        int rr = rel_rank(us, from);
        int fwd = us == WHITE ? 8 : -8;
        to = from + fwd;
        if (!caps_only || rr == 6) {
            if (to >= 0 && to < 64 && (empty & BIT(to))) {
                if (rr == 6) {
                    add_move(ml, MOVE(from, to, NO_CAP, QUEEN, F_NONE));
                    add_move(ml, MOVE(from, to, NO_CAP, ROOK, F_NONE));
                    add_move(ml, MOVE(from, to, NO_CAP, BISHOP, F_NONE));
                    add_move(ml, MOVE(from, to, NO_CAP, KNIGHT, F_NONE));
                } else {
                    add_move(ml, MOVE(from, to, NO_CAP, 0, F_NONE));
                    if (rr == 1 && (empty & BIT(to + fwd)))
                        add_move(ml, MOVE(from, to + fwd, NO_CAP, 0, F_DPUSH));
                }
            }
        }
        att = pawn_att[us][from] & opp;
        while (att) {
            to = lsb(att); att &= att - 1;
            int cap = TYPE_OF(p->board[to]);
            if (rr == 6) {
                add_move(ml, MOVE(from, to, cap, QUEEN, F_NONE));
                add_move(ml, MOVE(from, to, cap, ROOK, F_NONE));
                add_move(ml, MOVE(from, to, cap, BISHOP, F_NONE));
                add_move(ml, MOVE(from, to, cap, KNIGHT, F_NONE));
            } else {
                add_move(ml, MOVE(from, to, cap, 0, F_NONE));
            }
        }
        if (p->ep >= 0 && (pawn_att[us][from] & BIT(p->ep)))
            add_move(ml, MOVE(from, p->ep, PAWN, 0, F_EP));
    }
    /* knights */
    b = p->bb[us][KNIGHT];
    while (b) {
        from = lsb(b); b &= b - 1;
        att = knight_att[from] & (caps_only ? opp : ~own);
        while (att) {
            to = lsb(att); att &= att - 1;
            add_move(ml, MOVE(from, to, caps_only ? TYPE_OF(p->board[to]) : (p->board[to] == EMPTY ? NO_CAP : TYPE_OF(p->board[to])), 0, F_NONE));
        }
    }
    /* bishops, rooks, queens */
    for (int pt = BISHOP; pt <= QUEEN; pt++) {
        b = p->bb[us][pt];
        while (b) {
            from = lsb(b); b &= b - 1;
            att = (pt == ROOK ? rook_attacks(from, all) : pt == BISHOP ? bishop_attacks(from, all)
                                                                       : (rook_attacks(from, all) | bishop_attacks(from, all)))
                  & (caps_only ? opp : ~own);
            while (att) {
                to = lsb(att); att &= att - 1;
                add_move(ml, MOVE(from, to, p->board[to] == EMPTY ? NO_CAP : TYPE_OF(p->board[to]), 0, F_NONE));
            }
        }
    }
    /* king */
    from = king_sq(p, us);
    att = king_att[from] & (caps_only ? opp : ~own);
    while (att) {
        to = lsb(att); att &= att - 1;
        add_move(ml, MOVE(from, to, p->board[to] == EMPTY ? NO_CAP : TYPE_OF(p->board[to]), 0, F_NONE));
    }
    if (caps_only) return;
    /* castling */
    if (us == WHITE) {
        if ((p->castling & 1) && !(all & 0x0000000000000060ULL) &&
            !attacked(p, 4, BLACK) && !attacked(p, 5, BLACK) && !attacked(p, 6, BLACK))
            add_move(ml, MOVE(4, 6, NO_CAP, 0, F_CASTLE));
        if ((p->castling & 2) && !(all & 0x000000000000000EULL) &&
            !attacked(p, 4, BLACK) && !attacked(p, 3, BLACK) && !attacked(p, 2, BLACK))
            add_move(ml, MOVE(4, 2, NO_CAP, 0, F_CASTLE));
    } else {
        if ((p->castling & 4) && !(all & 0x6000000000000000ULL) &&
            !attacked(p, 60, WHITE) && !attacked(p, 61, WHITE) && !attacked(p, 62, WHITE))
            add_move(ml, MOVE(60, 62, NO_CAP, 0, F_CASTLE));
        if ((p->castling & 8) && !(all & 0x0E00000000000000ULL) &&
            !attacked(p, 60, WHITE) && !attacked(p, 59, WHITE) && !attacked(p, 58, WHITE))
            add_move(ml, MOVE(60, 58, NO_CAP, 0, F_CASTLE));
    }
}

/* ----------------------------------------------------------------- SEE */

static u64 attackers_to(const Pos *p, int sq, u64 occ, int c) {
    return (pawn_att[c ^ 1][sq] & p->bb[c][PAWN]) |
           (knight_att[sq] & p->bb[c][KNIGHT]) |
           (king_att[sq] & p->bb[c][KING]) |
           (bishop_attacks(sq, occ) & (p->bb[c][BISHOP] | p->bb[c][QUEEN])) |
           (rook_attacks(sq, occ) & (p->bb[c][ROOK] | p->bb[c][QUEEN]));
}

static int see(const Pos *p, int m) {
    int to = TO(m), from = FROM(m), side = p->stm;
    int gain[32], d = 0;
    int cur = TYPE_OF(p->board[from]);
    u64 occ = p->all, att[2];
    int last_rank_to = rel_rank(side, to) == 7;

    if (FLAG(m) == F_EP) {
        gain[0] = see_val[PAWN];
        occ ^= BIT(side == WHITE ? to - 8 : to + 8);
    } else {
        gain[0] = p->board[to] == EMPTY ? 0 : see_val[TYPE_OF(p->board[to])];
    }
    att[0] = attackers_to(p, to, occ, WHITE);
    att[1] = attackers_to(p, to, occ, BLACK);
    att[side] &= ~BIT(from);
    att[side ^ 1] &= ~BIT(to);   /* the captured piece is gone and cannot recapture */
    occ ^= BIT(from);

    for (;;) {
        att[0] &= occ;
        att[1] &= occ;
        side ^= 1;
        u64 a = att[side];
        if (!a) break;
        int pt;
        for (pt = PAWN; pt <= KING; pt++) if (a & p->bb[side][pt]) break;
        if (pt > KING) break;
        int f = lsb(a & p->bb[side][pt]);
        d++;
        gain[d] = see_val[cur] - gain[d - 1];
        if (last_rank_to && cur == PAWN) gain[d] += see_val[QUEEN] - see_val[PAWN];
        occ ^= BIT(f);
        u64 bq = p->bb[WHITE][BISHOP] | p->bb[WHITE][QUEEN] | p->bb[BLACK][BISHOP] | p->bb[BLACK][QUEEN];
        u64 rq = p->bb[WHITE][ROOK] | p->bb[WHITE][QUEEN] | p->bb[BLACK][ROOK] | p->bb[BLACK][QUEEN];
        u64 ba = bishop_attacks(to, occ) & bq, ra = rook_attacks(to, occ) & rq;
        att[WHITE] |= (ba | ra) & p->occ[WHITE];
        att[BLACK] |= (ba | ra) & p->occ[BLACK];
        cur = pt;
        if (d >= 30) break;
    }
    /* back-propagate: the side to recapture takes the line that is best for it */
    while (d > 0) {
        d--;
        if (gain[d + 1] > -gain[d]) gain[d] = -gain[d + 1];
    }
    return gain[0];
}

/* ------------------------------------------------------------ evaluation */

static int evaluate(const Pos *p) {
    int mg[2] = {0, 0}, eg[2] = {0, 0};
    int phase = 0;
    int kings[2];

    for (int c = 0; c < 2; c++) kings[c] = king_sq(p, c);

    for (int c = 0; c < 2; c++) {
        int them = c ^ 1;
        u64 own = p->occ[c];
        u64 b;
        int s, cnt;

        /* pawns */
        u64 pawns = p->bb[c][PAWN], opawns = p->bb[them][PAWN];
        b = pawns;
        while (b) {
            s = lsb(b); b &= b - 1;
            mg[c] += mat_mg[PAWN] + pst_mg[PIECE(c, PAWN)][s];
            eg[c] += mat_eg[PAWN] + pst_eg[PIECE(c, PAWN)][s];
            if (!(passed_mask[c][s] & opawns)) {
                int rr = rel_rank(c, s);
                mg[c] += passed_mg[rr];
                eg[c] += passed_eg[rr];
                int promo = (c == WHITE ? 56 : 0) | (s & 7);
                int kd = __builtin_abs(kings[c] / 8 - promo / 8) + __builtin_abs(kings[c] % 8 - promo % 8);
                int ed = __builtin_abs(kings[them] / 8 - promo / 8) + __builtin_abs(kings[them] % 8 - promo % 8);
                eg[c] += 4 * (rr >= 3) * (ed - kd);
            }
            if (!(adj_files[s] & pawns)) { mg[c] -= 12; eg[c] -= 18; }
        }
        for (int f = 0; f < 8; f++) {
            cnt = popcnt(pawns & file_mask[f]);
            if (cnt > 1) { mg[c] -= 10 * (cnt - 1); eg[c] -= 22 * (cnt - 1); }
        }
        phase += popcnt(pawns);

        /* knights */
        b = p->bb[c][KNIGHT];
        while (b) {
            s = lsb(b); b &= b - 1;
            mg[c] += mat_mg[KNIGHT] + pst_mg[PIECE(c, KNIGHT)][s];
            eg[c] += mat_eg[KNIGHT] + pst_eg[PIECE(c, KNIGHT)][s];
            cnt = popcnt(knight_att[s] & ~own) - 4;
            mg[c] += 4 * cnt; eg[c] += 4 * cnt;
        }
        phase += popcnt(p->bb[c][KNIGHT]);
        /* bishops */
        b = p->bb[c][BISHOP];
        while (b) {
            s = lsb(b); b &= b - 1;
            mg[c] += mat_mg[BISHOP] + pst_mg[PIECE(c, BISHOP)][s];
            eg[c] += mat_eg[BISHOP] + pst_eg[PIECE(c, BISHOP)][s];
            cnt = popcnt(bishop_attacks(s, p->all) & ~own) - 6;
            mg[c] += 3 * cnt; eg[c] += 3 * cnt;
        }
        if ((p->bb[c][BISHOP] & (p->bb[c][BISHOP] - 1)) != 0) { mg[c] += 30; eg[c] += 45; }
        phase += popcnt(p->bb[c][BISHOP]);
        /* rooks */
        b = p->bb[c][ROOK];
        while (b) {
            s = lsb(b); b &= b - 1;
            mg[c] += mat_mg[ROOK] + pst_mg[PIECE(c, ROOK)][s];
            eg[c] += mat_eg[ROOK] + pst_eg[PIECE(c, ROOK)][s];
            cnt = popcnt(rook_attacks(s, p->all) & ~own) - 7;
            mg[c] += 2 * cnt; eg[c] += 4 * cnt;
            int f = s & 7;
            if (!(pawns & file_mask[f])) {
                mg[c] += opawns & file_mask[f] ? 10 : 24;
                eg[c] += opawns & file_mask[f] ? 14 : 28;
            }
            if (rel_rank(c, s) == 6 && (p->occ[them] & rank_mask[c == WHITE ? 6 : 1])) { mg[c] += 20; eg[c] += 30; }
        }
        phase += 2 * popcnt(p->bb[c][ROOK]);
        /* queens */
        b = p->bb[c][QUEEN];
        while (b) {
            s = lsb(b); b &= b - 1;
            mg[c] += mat_mg[QUEEN] + pst_mg[PIECE(c, QUEEN)][s];
            eg[c] += mat_eg[QUEEN] + pst_eg[PIECE(c, QUEEN)][s];
            cnt = popcnt((rook_attacks(s, p->all) | bishop_attacks(s, p->all)) & ~own) - 14;
            mg[c] += cnt; eg[c] += 2 * cnt;
        }
        phase += 4 * popcnt(p->bb[c][QUEEN]);
        /* king PST */
        s = kings[c];
        mg[c] += pst_mg[PIECE(c, KING)][s];
        eg[c] += pst_eg[PIECE(c, KING)][s];

        /* pawn shield (middlegame, king on back two ranks) */
        int kr = rel_rank(c, s);
        if (kr <= 1) {
            int shield = 0;
            u64 zone = adj_files[s] & front_mask[c][s] & pawns;
            int open_files = 0;
            for (int f = (s & 7) - 1; f <= (s & 7) + 1; f++) {
                if (f < 0 || f > 7) continue;
                u64 t = zone & file_mask[f];
                if (!t) { shield -= 20; open_files++; }
                else {
                    int ps = c == WHITE ? lsb(t) : msb(t);
                    int dist = rel_rank(c, ps) - kr;
                    shield -= dist == 2 ? 8 : dist > 2 ? 14 : 0;
                }
            }
            if (c == WHITE && s == 4 && (p->castling & 3)) shield /= 2;
            if (c == BLACK && s == 60 && (p->castling & 12)) shield /= 2;
            mg[c] += shield;
            (void)open_files;
        }
    }

    /* king safety: enemy attackers of the king zone */
    for (int c = 0; c < 2; c++) {
        int them = c ^ 1;
        int k = kings[c];
        if (!p->bb[them][QUEEN]) continue;
        int kr = rel_rank(c, k);
        if (kr > 2) continue;
        u64 zone = king_att[k] | BIT(k);
        u64 far = c == WHITE ? zone << 8 : zone >> 8;
        zone |= far;
        u64 occ = p->all;
        u64 att_n = 0, att_b = 0, att_r = 0, att_q = 0;
        u64 bb2 = p->bb[them][KNIGHT];
        while (bb2) { int s = lsb(bb2); bb2 &= bb2 - 1; att_n |= knight_att[s] & zone; }
        bb2 = p->bb[them][BISHOP];
        while (bb2) { int s = lsb(bb2); bb2 &= bb2 - 1; att_b |= bishop_attacks(s, occ) & zone; }
        bb2 = p->bb[them][ROOK];
        while (bb2) { int s = lsb(bb2); bb2 &= bb2 - 1; att_r |= rook_attacks(s, occ) & zone; }
        bb2 = p->bb[them][QUEEN];
        while (bb2) { int s = lsb(bb2); bb2 &= bb2 - 1; att_q |= (rook_attacks(s, occ) | bishop_attacks(s, occ)) & zone; }
        int units = 2 * popcnt(att_n) + 2 * popcnt(att_b) + 3 * popcnt(att_r) + 5 * popcnt(att_q);
        if (units > 99) units = 99;
        mg[c] -= ks_score(units);
    }

    if (phase > 24) phase = 24;
    int mgd = mg[WHITE] - mg[BLACK], egd = eg[WHITE] - eg[BLACK];
    int score = (mgd * phase + egd * (24 - phase)) / 24;
    score += p->stm == WHITE ? 14 : -14;
    return p->stm == WHITE ? score : -score;
}

/* ------------------------------------------------------------------- TT */

static TTEntry *tt;
static u64 tt_mask;

static void tt_init(void) {
    u64 n = 1ULL << 22;
    tt = calloc((size_t)n, sizeof(TTEntry));
    tt_mask = n - 1;
}

static inline int score_to_tt(int s, int ply) {
    if (s >= MATE_BOUND) return s + ply;
    if (s <= -MATE_BOUND) return s - ply;
    return s;
}
static inline int score_from_tt(int s, int ply) {
    if (s >= MATE_BOUND) return s - ply;
    if (s <= -MATE_BOUND) return s + ply;
    return s;
}

/* --------------------------------------------------------------- search */

static u64 nodes, hard_deadline, start_ns;
static int stopped, history_heur[2][64][64], killers[MAX_PLY][2];
static long budget_ms = 820;
static int dbg;   /* GLM_DBG debug switches: 1 no TT cutoff, 2 no TT probe, 4 clear TT per move, 8 clear history */

static void check_time(void) {
    if (now_ns() >= hard_deadline) stopped = 1;
}

static int is_repetition(const Pos *p) {
    /* repstack[repn-1] == current key */
    int i = repn - 3;
    int lo = repn - 1 - p->halfmove;
    if (lo < 0) lo = 0;
    for (; i >= lo; i -= 2)
        if (repstack[i] != 0 && repstack[i] == p->key) return 1;
    return 0;
}

static int qsearch(Pos *p, int alpha, int beta, int ply) {
    nodes++;
    if ((nodes & 2047) == 0) check_time();
    if (stopped) return 0;

    int us = p->stm, them = us ^ 1;
    int inChk = in_check(p);
    int stand, best;
    MoveList ml;

    if (ply >= MAX_PLY - 1) return evaluate(p);

    if (!inChk) {
        stand = evaluate(p);
        if (stand >= beta) return stand;
        if (stand > alpha) alpha = stand;
        best = stand;
    } else {
        stand = -INF;
        best = -INF;
    }

    gen_moves(p, &ml, !inChk);
    for (int i = 0; i < ml.n; i++) {
        int m = ml.m[i];
        int cap = CAPTURED(m);
        ml.s[i] = cap == NO_CAP ? PROMO(m) ? see_val[PROMO(m)] : 0 : 8000000 + see_val[cap] * 16 - see_val[TYPE_OF(p->board[FROM(m)])] / 8;
    }
    Pos undo;
    int best_any = 0;
    for (int i = 0; i < ml.n; i++) {
        /* selection sort pick */
        int bi = i;
        for (int j = i + 1; j < ml.n; j++) if (ml.s[j] > ml.s[bi]) bi = j;
        if (bi != i) { int tm = ml.m[i]; ml.m[i] = ml.m[bi]; ml.m[bi] = tm; int ts = ml.s[i]; ml.s[i] = ml.s[bi]; ml.s[bi] = ts; }
        int m = ml.m[i];
        if (!inChk && CAPTURED(m) != NO_CAP && ml.s[i] < 8000000 + 100 * 16 - 100 / 8 && see(p, m) < 0) continue;
        if (!inChk && CAPTURED(m) == NO_CAP && PROMO(m) && see(p, m) < 0) continue;
        undo = *p;
        make(p, m);
        if (attacked(p, king_sq(p, us), them)) { *p = undo; repn--; continue; }
        int score = -qsearch(p, -beta, -alpha, ply + 1);
        *p = undo; repn--;
        if (stopped) return 0;
        best_any = 1;
        if (score > best) best = score;
        if (score > alpha) {
            alpha = score;
            if (score >= beta) break;
        }
    }
    if (inChk && !best_any) return -MATE + ply;
    return best;
}

static int search(Pos *p, int depth, int alpha, int beta, int ply, int can_null) {
    nodes++;
    if ((nodes & 2047) == 0) check_time();
    if (stopped) return 0;

    int us = p->stm, them = us ^ 1;

    if (ply > 0 && (is_repetition(p) || p->halfmove >= 100)) return 0;

    /* mate distance pruning */
    if (alpha < -MATE + ply) alpha = -MATE + ply;
    if (beta > MATE - ply - 1) beta = MATE - ply - 1;
    if (alpha >= beta) return alpha;

    int inChk = in_check(p);
    if (inChk && ply > 0) depth++;
    if (depth <= 0 || ply >= MAX_PLY - 1) return qsearch(p, alpha, beta, ply);

    int pv_node = (beta - alpha) > 1;
    TTEntry *e = &tt[p->key & tt_mask];
    int tt_move = 0, tt_eval = VALUE_NONE;
    if (e->key == p->key) {
        if (!(dbg & 2)) { tt_move = e->move; tt_eval = e->eval; }
        if (e->depth >= depth && !(dbg & 1)) {
            int s = score_from_tt(e->score, ply);
            if (e->flag == TT_EXACT) return s;
            if (e->flag == TT_LOWER && s >= beta) return s;
            if (e->flag == TT_UPPER && s <= alpha) return s;
        }
    }

    int static_eval = (tt_eval != VALUE_NONE) ? tt_eval : evaluate(p);

    if (!pv_node && !inChk) {
        /* reverse futility pruning */
        if (depth <= 8 && static_eval - 95 * depth >= beta && static_eval < MATE_BOUND) return static_eval;
        /* null move */
        u64 nonpawn = p->occ[us] ^ (p->bb[us][PAWN] | p->bb[us][KING]);
        if (can_null && depth >= 3 && static_eval >= beta && nonpawn) {
            Pos undo = *p;
            int r = 2 + depth / 6;
            make_null(p);
            int score = -search(p, depth - 1 - r, -beta, -beta + 1, ply + 1, 0);
            *p = undo; repn--;
            if (stopped) return 0;
            if (score >= beta) return score < MATE_BOUND ? score : beta;
        }
    }

    MoveList ml;
    gen_moves(p, &ml, 0);
    int killed1 = killers[ply][0], killed2 = killers[ply][1];
    for (int i = 0; i < ml.n; i++) {
        int m = ml.m[i];
        int s;
        if (m == tt_move) s = 1 << 30;
        else if (CAPTURED(m) != NO_CAP) s = (1 << 28) + see_val[CAPTURED(m)] * 10 - TYPE_OF(p->board[FROM(m)]);
        else if (m == killed1) s = (1 << 27) + 1;
        else if (m == killed2) s = (1 << 27);
        else s = history_heur[us][FROM(m)][TO(m)];
        ml.s[i] = s;
    }

    int alpha_orig = alpha, best = -INF, best_move = 0, legal = 0, quiets = 0;
    Pos undo;
    int tried[256];

    for (int i = 0; i < ml.n; i++) {
        int bi = i;
        for (int j = i + 1; j < ml.n; j++) if (ml.s[j] > ml.s[bi]) bi = j;
        if (bi != i) {
            int tm = ml.m[i]; ml.m[i] = ml.m[bi]; ml.m[bi] = tm;
            int ts = ml.s[i]; ml.s[i] = ml.s[bi]; ml.s[bi] = ts;
        }
        int m = ml.m[i];
        int is_cap = CAPTURED(m) != NO_CAP;
        int is_quiet = !is_cap && !PROMO(m);

        if (!pv_node && !inChk && legal > 0) {
            if (is_quiet) {
                if (depth <= 5 && quiets >= lmp_tbl[depth] && m != killed1 && m != killed2) continue;
                if (depth <= 4 && static_eval + 100 * depth + 90 <= alpha) continue;
            } else if (depth <= 6 && m != tt_move && see(p, m) < -25 * depth) {
                continue;
            }
        }

        undo = *p;
        make(p, m);
        if (attacked(p, king_sq(p, us), them)) { *p = undo; repn--; continue; }
        legal++;
        int gives_check = in_check(p);
        tried[legal - 1] = m;

        if (!pv_node && !inChk && is_quiet && legal > 1 && gives_check && depth <= 3 &&
            static_eval + 100 * depth + 250 <= alpha) {
            *p = undo; repn--;
            continue;
        }

        int new_depth = depth - 1, score;
        if (legal == 1) {
            score = -search(p, new_depth, -beta, -alpha, ply + 1, 1);
        } else {
            int r = 0;
            if (is_quiet && depth >= 3 && legal >= 4 && !inChk && !gives_check && m != killed1) {
                r = lmr_tbl[depth < MAX_PLY ? depth : MAX_PLY - 1][legal < 64 ? legal : 63];
                if (!pv_node) r++;
                if (static_eval + 60 < alpha) r++;
                if (r < 0) r = 0;
                if (r >= new_depth) r = new_depth - 1;
            }
            score = -search(p, new_depth - r, -alpha - 1, -alpha, ply + 1, 1);
            if (score > alpha && r > 0)
                score = -search(p, new_depth, -alpha - 1, -alpha, ply + 1, 1);
            if (score > alpha && score < beta)
                score = -search(p, new_depth, -beta, -alpha, ply + 1, 1);
        }
        *p = undo; repn--;
        if (stopped) return 0;

        if (score > best) {
            best = score;
            best_move = m;
            if (score > alpha) {
                alpha = score;
                if (score >= beta) {
                    if (is_quiet) {
                        if (killers[ply][0] != m) { killers[ply][1] = killers[ply][0]; killers[ply][0] = m; }
                        int *h = &history_heur[us][FROM(m)][TO(m)];
                        *h += depth * depth;
                        if (*h > (1 << 24)) *h = 1 << 24;
                        for (int q = 0; q < legal - 1; q++) {
                            int mq = tried[q];
                            if (!IS_QUIET(mq)) continue;
                            int *hq = &history_heur[us][FROM(mq)][TO(mq)];
                            *hq -= depth * depth;
                            if (*hq < -(1 << 24)) *hq = -(1 << 24);
                        }
                    }
                    break;
                }
            }
        }
        if (is_quiet) quiets++;
    }

    if (legal == 0) return inChk ? -MATE + ply : 0;

    e = &tt[p->key & tt_mask];
    int flag = best >= beta ? TT_LOWER : (best > alpha_orig ? TT_EXACT : TT_UPPER);
    int se = static_eval > 30000 ? 30000 : (static_eval < -30000 ? -30000 : static_eval);
    e->key = p->key;
    e->score = (int16_t)score_to_tt(best, ply);
    e->eval = (int16_t)se;
    e->depth = (int8_t)(depth > 120 ? 120 : depth);
    e->move = (uint32_t)best_move;
    e->flag = (uint8_t)flag;
    return best;
}

/* ------------------------------------------------------------ root search */

typedef struct { int move; int score; } RootMove;

/* Returns the chosen move; out_depth/out_score describe the last completed iteration. */
static int think(Pos *p, int *out_depth, int *out_score) {
    RootMove rm[256];
    int n = 0, us = p->stm, them = us ^ 1;
    MoveList ml;
    nodes = 0;
    stopped = 0;
    memset(killers, 0, sizeof(killers));
    if (dbg & 4) memset(tt, 0, (tt_mask + 1) * sizeof(TTEntry));
    if (dbg & 8) memset(history_heur, 0, sizeof(history_heur));

    gen_moves(p, &ml, 0);
    for (int i = 0; i < ml.n; i++) {
        Pos undo = *p;
        make(p, ml.m[i]);
        int ok = !attacked(p, king_sq(p, us), them);
        *p = undo; repn--;
        if (ok) { rm[n].move = ml.m[i]; rm[n].score = 0; n++; }
    }
    if (n == 0) return 0;
    *out_depth = 0; *out_score = 0;

    /* depth 1 first so ordering is sane */
    int best_move = rm[0].move, best_score = 0;
    for (int depth = 1; depth < MAX_PLY; depth++) {
        if (depth > 2 && now_ns() - start_ns > (u64)budget_ms * 450000ULL) break;
        int alpha = -INF, beta = INF;
        if (depth >= 5) { alpha = best_score - 30; beta = best_score + 30; }

        for (;;) {
            /* best move of the previous iteration first, rest by previous score */
            for (int i = 0; i < n; i++) {
                int bi = i;
                for (int j = i + 1; j < n; j++) if (rm[j].score > rm[bi].score) bi = j;
                RootMove t = rm[i]; rm[i] = rm[bi]; rm[bi] = t;
            }
            for (int i = 1; i < n; i++) if (rm[i].move == best_move) { RootMove t = rm[0]; rm[0] = rm[i]; rm[i] = t; break; }

            int a = alpha;
            int local_best = 0, local_score = -INF;
            for (int i = 0; i < n; i++) {
                int m = rm[i].move;
                Pos undo = *p;
                make(p, m);
                int score;
                if (i == 0)
                    score = -search(p, depth - 1, -beta, -alpha, 1, 1);
                else {
                    score = -search(p, depth - 1, -alpha - 1, -alpha, 1, 1);
                    if (score > alpha && score < beta && !stopped)
                        score = -search(p, depth - 1, -beta, -alpha, 1, 1);
                }
                *p = undo; repn--;
                if (stopped) break;
                rm[i].score = score;
                if (score > local_score) { local_score = score; local_best = m; }
                if (score > alpha) {
                    alpha = score;
                    /* a fully searched, better root move is safe to keep even if we run out of time */
                    if (i > 0 || depth > 1) { best_move = m; best_score = score; }
                }
            }
            if (stopped) break;
            best_move = local_best;
            best_score = local_score;
            if (best_score <= a && alpha > -INF) { alpha = -INF; beta = INF; continue; }
            if (best_score >= beta && beta < INF) { alpha = best_score - 30; beta = INF; continue; }
            break;
        }
        if (stopped) break;
        *out_depth = depth; *out_score = best_score;
        fprintf(stderr, "info depth %d score cp %d nodes %llu time %llu\n", depth, best_score,
                (unsigned long long)nodes, (unsigned long long)((now_ns() - start_ns) / 1000000));
        if (best_score >= MATE_BOUND || best_score <= -MATE_BOUND) break;
    }
    return best_move;
}

/* ---------------------------------------------------------- FEN / JSON I/O */

static int parse_fen(Pos *p, const char *fen) {
    u64 key = 0;
    memset(p, 0, sizeof(*p));
    p->ep = -1;
    for (int i = 0; i < 64; i++) p->board[i] = EMPTY;
    int rank = 7, file = 0;
    const char *c = fen;
    static const char *wp = "PNBRQK", *bp = "pnbrqk";
    for (; *c && *c != ' '; c++) {
        char ch = *c;
        if (ch == '/') { rank--; file = 0; continue; }
        if (ch >= '1' && ch <= '8') { file += ch - '0'; continue; }
        const char *q = strchr(wp, ch);
        if (q && ch != 'K' ) { add_piece(p, WHITE, (int)(q - wp), rank * 8 + file, &key); file++; continue; }
        if (ch == 'K') { add_piece(p, WHITE, KING, rank * 8 + file, &key); file++; continue; }
        q = strchr(bp, ch);
        if (q) { add_piece(p, BLACK, (int)(q - bp), rank * 8 + file, &key); file++; }
        else return -1;
    }
    while (*c == ' ') c++;
    if (*c == 'b' || *c == 'B' || *c == '\0' ) { if (*c == 'b' || *c == 'B') { p->stm = BLACK; key ^= zstm; } }
    else if (*c == 'w' || *c == 'W') p->stm = WHITE;
    else if (!strncmp(c, "black", 5)) { p->stm = BLACK; key ^= zstm; }
    else if (!strncmp(c, "white", 5)) p->stm = WHITE;
    else return -1;
    while (*c && *c != ' ') c++;
    while (*c == ' ') c++;
    if (*c && *c != '-') {
        for (; *c && *c != ' '; c++) {
            if (*c == 'K') p->castling |= 1;
            else if (*c == 'Q') p->castling |= 2;
            else if (*c == 'k') p->castling |= 4;
            else if (*c == 'q') p->castling |= 8;
        }
    } else if (*c == '-') c++;
    while (*c == ' ') c++;
    if (*c && *c != '-') {
        int f = c[0] - 'a', r = c[1] - '1';
        if (f >= 0 && f < 8 && r >= 0 && r < 8) {
            int eps = r * 8 + f;
            if (pawn_att[p->stm ^ 1][eps] & p->bb[p->stm][PAWN]) { p->ep = eps; key ^= zep[f]; }
        }
    } else if (*c == '-') c++;
    while (*c == ' ') c++;
    int has_clock = 0;
    if (*c >= '0' && *c <= '9') { p->halfmove = atoi(c); has_clock = 1; }
    key ^= zcast[p->castling];
    p->key = key;
    return has_clock;
}

/* Minimal JSON helpers: locate "key": and read a string / int / null. */
static const char *json_value(const char *s, const char *key) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *q = strstr(s, pat);
    if (!q) return NULL;
    q += strlen(pat);
    while (*q == ' ' || *q == ':' || *q == '\t') q++;
    return q;
}
static int json_string(const char *s, const char *key, char *out, int cap) {
    const char *q = json_value(s, key);
    if (!q || *q != '"') return 0;
    q++;
    int n = 0;
    while (*q && *q != '"' && n < cap - 1) out[n++] = *q++;
    out[n] = 0;
    return 1;
}
static long json_int(const char *s, const char *key, long dflt) {
    const char *q = json_value(s, key);
    if (!q || (*q != '-' && (*q < '0' || *q > '9'))) return dflt;
    return strtol(q, NULL, 10);
}
static int json_null(const char *s, const char *key) {
    const char *q = json_value(s, key);
    return !q || !strncmp(q, "null", 4);
}

static void sq_name(int s, char *out) { out[0] = 'a' + (s & 7); out[1] = '1' + (s >> 3); out[2] = 0; }

static u64 perft(Pos *p, int d) {
    if (d == 0) return 1;
    MoveList ml;
    gen_moves(p, &ml, 0);
    u64 n = 0;
    int us = p->stm, them = us ^ 1;
    for (int i = 0; i < ml.n; i++) {
        Pos undo = *p;
        make(p, ml.m[i]);
        if (!attacked(p, king_sq(p, us), them)) n += d == 1 ? 1 : perft(p, d - 1);
        *p = undo; repn--;
    }
    return n;
}

static void print_move_json(int m) {
    char a[4], b[4];
    sq_name(FROM(m), a); sq_name(TO(m), b);
    if (PROMO(m)) printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\",\"promotion\":\"%c\"}\n", a, b, " nbrq"[PROMO(m)]);
    else printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\"}\n", a, b);
    fflush(stdout);
}

int main(int argc, char **argv) {
    u64 t0 = now_ns();
    init_tables();
    tt_init();
    init_pst(0);
    repn = 0;
    if (getenv("GLM_DBG")) dbg = atoi(getenv("GLM_DBG"));

    if (argc >= 4 && !strcmp(argv[1], "perft")) {
        Pos p;
        parse_fen(&p, argv[2]);
        for (int d = 1; d <= atoi(argv[3]); d++)
            printf("perft %d = %llu\n", d, (unsigned long long)perft(&p, d));
        return 0;
    }
    if (argc >= 3 && !strcmp(argv[1], "eval")) {
        Pos p;
        parse_fen(&p, argv[2]);
        if (getenv("GLM_SEED")) { rng_s = strtoull(getenv("GLM_SEED"), NULL, 10); init_pst(4); }
        printf("eval %d (stm %d) in_check %d\n", evaluate(&p), p.stm, in_check(&p));
        return 0;
    }
    if (argc >= 3 && !strcmp(argv[1], "go")) {
        Pos p;
        parse_fen(&p, argv[2]);
        if (argc >= 4) budget_ms = atol(argv[3]);
        if (getenv("GLM_SEED")) { rng_s = strtoull(getenv("GLM_SEED"), NULL, 10); init_pst(4); }
        repn = 0;
        repstack[repn++] = p.key;
        start_ns = now_ns();
        hard_deadline = start_ns + (u64)budget_ms * 1000000ULL;
        int d = 0, s = 0;
        int m = think(&p, &d, &s);
        print_move_json(m);
        {   /* PV walk through the TT */
            Pos q = p; char a[4], b[4];
            printf("pv: %s%s", (sq_name(FROM(m), a), a), (sq_name(TO(m), b), b));
            make(&q, m);
            for (int i = 0; i < 23; i++) {
                TTEntry *e = &tt[q.key & tt_mask];
                if (e->key != q.key || !e->move) break;
                sq_name(FROM(e->move), a); sq_name(TO(e->move), b);
                printf(" %s%s%s", a, b, PROMO(e->move) ? " nbrq" + PROMO(e->move) : "");
                make(&q, (int)e->move);
            }
            printf("\n");
        }
        fprintf(stderr, "init+search wall %llu ms, depth %d, nodes %llu\n",
                (unsigned long long)((now_ns() - t0) / 1000000), d, (unsigned long long)nodes);
        (void)t0;
        return 0;
    }

    char *line = NULL;
    size_t cap = 0;
    long last_ply = 1L << 30, g_halfmove = 0;   /* first request always starts a new game */
    Pos prev;
    int have_prev = 0;
    rng_s = now_ns() ^ ((u64)getpid() << 32) ^ 0x5DEECE66DULL;

    while (getline(&line, &cap, stdin) > 0) {
        if (!strstr(line, "\"choose\"") && !strstr(line, "\"fen\"")) continue;
        char fen[256];
        if (!json_string(line, "fen", fen, sizeof(fen))) continue;
        long ply = json_int(line, "ply", 0);
        Pos p;
        int has_clock = parse_fen(&p, fen);

        if (ply <= last_ply) {          /* new game */
            repn = 0;
            have_prev = 0;
            g_halfmove = 0;
            rng_s = getenv("GLM_SEED") ? strtoull(getenv("GLM_SEED"), NULL, 10) : now_ns() ^ ((u64)getpid() << 32);
            init_pst(4);
        }
        last_ply = ply;

        if (!has_clock) {
            if (!have_prev || p.bb[WHITE][PAWN] != prev.bb[WHITE][PAWN] || p.bb[BLACK][PAWN] != prev.bb[BLACK][PAWN] ||
                popcnt(p.all) != popcnt(prev.all) || p.castling != prev.castling)
                g_halfmove = 0;
            else g_halfmove += 2;
            p.halfmove = (int)g_halfmove;
        } else g_halfmove = p.halfmove;
        prev = p;
        have_prev = 1;

        /* keep the game's position keys: unknown in-between positions are stored as 0 */
        if (repn < 2 || repstack[repn - 1] != p.key) {
            if (repn + 2 < 4090) { repstack[repn++] = 0; repstack[repn++] = p.key; }
        }

        long cpu_ms = (long)(cpu_ns() / 1000000);
        long budget = budget_ms;
        long left = 112000 - cpu_ms;
        if (left < budget) budget = left > 50 ? left : 50;
        start_ns = now_ns();
        hard_deadline = start_ns + (u64)budget * 1000000ULL;

        int m = 0;
        if (json_null(line, "error")) {
            int d = 0, s = 0;
            m = think(&p, &d, &s);
            fprintf(stderr, "ply %ld depth %d score %d nodes %llu time %llu ms\n", ply, d, s,
                    (unsigned long long)nodes, (unsigned long long)((now_ns() - start_ns) / 1000000));
        }
        if (m) print_move_json(m);
        else {
            /* fallback: echo the first legal move we were given */
            char san[32];
            const char *q = json_value(line, "legal_moves");
            if (q) {
                q = strchr(q, '"');
                if (q) {
                    q++;
                    int n = 0;
                    while (*q && *q != '"' && n < 30) san[n++] = *q++;
                    san[n] = 0;
                    printf("{\"type\":\"move\",\"san\":\"%s\"}\n", san);
                    fflush(stdout);
                }
            }
        }
    }
    return 0;
}
