/*
 * claude-haiku-5.5-xhigh-c
 *
 * Standalone chess move-chooser speaking the ENGINES.md external protocol
 * (one JSON object per line on stdin, one JSON reply per line on stdout).
 * Written from scratch; no external code.
 *
 * Board     64-bit bitboards, square = rank*8 + file (a1 = 0 ... h8 = 63).
 * Moves     magic-bitboard sliders, copy-make, legality by king-attack test.
 * Search    iterative deepening, aspiration windows, PVS, transposition table,
 *           null-move pruning, late-move reductions, check extensions,
 *           futility and late-move pruning, quiescence search with SEE and
 *           delta pruning, killer + history ordering. Draws: 50-move rule,
 *           insufficient material, repetition (2-fold inside the tree, and
 *           against positions this engine has already seen in the game).
 * Eval      tapered material + piece-square tables, mobility, pawn structure,
 *           bishop pair, rooks on open files, king shelter.
 *
 * Options   --nodes N       per-move node budget (default 150k, ~40 ms here; deterministic)
 *           --time MS      wall-clock safety cap per move (default 900 ms; hard limit 1 s)
 *           --perft D [FEN]  count leaf nodes (move generator check)
 *           --divide D [FEN] per-root-move perft counts
 *           --selftest       run the perft suite
 *           --bench          fixed-time search on a few positions, prints nps
 */
#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef uint64_t U64;
typedef uint32_t U32;

#define CTZ(b) __builtin_ctzll(b)
#define POPC(b) __builtin_popcountll(b)

enum { WHITE = 0, BLACK = 1 };
enum { PAWN = 0, KNIGHT, BISHOP, ROOK, QUEEN, KING };
enum { CR_WK = 1, CR_WQ = 2, CR_BK = 4, CR_BQ = 8 };
enum { B_EXACT = 1, B_LOWER = 2, B_UPPER = 3 };

#define MAX_PLY 128
#define MATE 30000
#define MATE_BOUND (MATE - 1000)
#define INF 32000
#define TT_BITS 22
#define TT_MASK ((1ULL << TT_BITS) - 1)
#define HIST_MAX 1024
#define DEFAULT_NODES 150000ULL
#define DEFAULT_CAP_MS 900.0
#define TEMPO 12

#define F_CAP (1U << 15)
#define F_EP (1U << 16)
#define F_CASTLE (1U << 17)
#define F_DBL (1U << 18)

/* move = from | to<<6 | promo_pt<<12 | flags  (promo_pt: 0 none, 1 N, 2 B, 3 R, 4 Q) */
#define FROM(m) ((int)((m) & 63U))
#define TO(m) ((int)(((m) >> 6) & 63U))
#define PROMO(m) ((int)(((m) >> 12) & 7U))
#define IS_CAP(m) (((m) & F_CAP) != 0)

typedef struct {
    U64 bb[12];        /* index = color*6 + piece type */
    U64 occ[2];
    U64 all;
    int8_t board[64];  /* color*6 + piece type, or -1 */
    int side;
    int castle;
    int ep;            /* en-passant square (only when capturable), or -1 */
    int halfmove;
    int fullmove;
    U64 key;
} Pos;

typedef struct { U32 m; int score; } SMove;
typedef struct { SMove mv[256]; int n; } MoveList;

typedef struct {
    U64 key;
    U32 move;
    int16_t score;
    int8_t depth;
    uint8_t bound_age; /* bound in bits 0-1, age in bits 2-7 */
} TTEntry;

static const U64 ROOK_MAGIC[64] = {
    0x008000908064c000ULL,     0x0040200040001000ULL,
    0x0180100080a0010aULL,     0x8880041000800800ULL,
    0x1200100201200804ULL,     0x0200020004011008ULL,
    0x2180010000800600ULL,     0x0200005088210204ULL,
    0x0400800040008021ULL,     0x0400400020005000ULL,
    0x8240801000200080ULL,     0x8611001004200900ULL,
    0x008180800c001800ULL,     0x0100800200800400ULL,
    0x0a02000102000408ULL,     0x8020802300104280ULL,
    0x0080004000402000ULL,     0xe010104000402000ULL,
    0x0800808010002000ULL,     0xa280210008100100ULL,
    0x0001818014000800ULL,     0xa002010100080400ULL,
    0x0080240001020870ULL,     0x0001020004048845ULL,
    0x0081826280004004ULL,     0x2020810900284000ULL,
    0x0200100080802000ULL,     0x0200080080100080ULL,
    0x8083080100100500ULL,     0x4406000901000400ULL,
    0x0005020080800100ULL,     0x0090204200008114ULL,
    0x0010400094800420ULL,     0x0900804000802002ULL,
    0x0201001841002000ULL,     0x4100080080801000ULL,
    0x4540040080800800ULL,     0x0002001004040020ULL,
    0x0281195814001002ULL,     0x1240800040800100ULL,
    0x0880042000524004ULL,     0x02c080410206002cULL,
    0x0801200241050010ULL,     0x8400080010008080ULL,
    0x0008000500090010ULL,     0x0082009084020008ULL,
    0x4012000108020004ULL,     0x9000104d08860004ULL,
    0x2004204114800100ULL,     0x0148802112400300ULL,
    0x0202842000100880ULL,     0x001b080080900080ULL,
    0x001a002008100600ULL,     0x0004008004020080ULL,
    0x5181000600040300ULL,     0x0000044401128a00ULL,
    0x8044110480002441ULL,     0x2008110084402202ULL,
    0x90806005090010c1ULL,     0x000420310a004a42ULL,
    0x0023001004020801ULL,     0x0882001008040102ULL,
    0x000230088118020cULL,     0x0000019025040042ULL,
};
static const U64 BISHOP_MAGIC[64] = {
    0x0045010808008680ULL,     0x2002080204004898ULL,
    0x0210009a10400006ULL,     0x0824050200810200ULL,
    0x0006061105004090ULL,     0x00010108c0000000ULL,
    0x0814040282104004ULL,     0x0012012201106800ULL,
    0x10823014100c1040ULL,     0x0080c2088802808cULL,
    0x0281108410404000ULL,     0x0101212041826200ULL,
    0x0020141028221058ULL,     0x2201020202200202ULL,
    0x000082a801482000ULL,     0x0000008401411044ULL,
    0x0007103014300404ULL,     0x0002091110010100ULL,
    0x42140012040c0808ULL,     0x0800808802004020ULL,
    0x90c4004210140000ULL,     0x0800200900a01000ULL,
    0x00d0400201108810ULL,     0x80820183814412a0ULL,
    0x00a01008202202b4ULL,     0x01c2021a09500402ULL,
    0x0084440208042400ULL,     0x800400400c090100ULL,
    0xba10040010802100ULL,     0xd182009006005000ULL,
    0x5011021001009004ULL,     0x0020420200510400ULL,
    0x0292104000468800ULL,     0x00043009091c0500ULL,
    0x0280441000020025ULL,     0x0042820080080080ULL,
    0x0440101010010040ULL,     0x1000900100808080ULL,
    0x0108108120089800ULL,     0x0044010200012682ULL,
    0xc002500420900400ULL,     0x0040482210710800ULL,
    0x0002060024000200ULL,     0x0281020a44000800ULL,
    0xa0021200a4000200ULL,     0x0001301000840840ULL,
    0x2868500108444220ULL,     0x0004111041000200ULL,
    0x8044020842080200ULL,     0x0000220104210200ULL,
    0x0000021201044000ULL,     0x0000280884040028ULL,
    0x4012114010858003ULL,     0x0000081004082b88ULL,
    0x3892700508208002ULL,     0x00220a041b060400ULL,
    0x0812020284014881ULL,     0x010434a282103100ULL,
    0x0490400824020800ULL,     0x4a20002c00208800ULL,
    0x000000a011020200ULL,     0x4002940a02482202ULL,
    0x5100100202140406ULL,     0x02102000840540c1ULL,
};

/* ------------------------------------------------------------------------ */
/* Global tables                                                            */
/* ------------------------------------------------------------------------ */

static U64 knight_att[64], king_att[64], pawn_att[2][64];
static U64 rook_mask[64], bishop_mask[64];
static int rook_shift[64], bishop_shift[64];
static U64 *rook_tab[64], *bishop_tab[64];
static U64 zob_piece[12][64], zob_castle[16], zob_ep[8], zob_side;
static U64 file_mask[8], adj_files[8];
static U64 passed_mask[2][64], shield_mask[2][64];
static U64 dark_squares;
static int castle_mask[64];
static int lmr_tab[MAX_PLY][64];
static int psq_mg[2][6][64], psq_eg[2][6][64];

static const int MG_VAL[6] = {82, 337, 365, 477, 1025, 0};
static const int EG_VAL[6] = {94, 281, 297, 512, 936, 0};
static const int SEE_VAL[7] = {100, 320, 330, 500, 900, 20000, 0};
static const int PHASE_W[6] = {0, 1, 1, 2, 4, 0};
static const int PASS_MG[8] = {0, 5, 10, 20, 35, 60, 100, 0};
static const int PASS_EG[8] = {0, 10, 20, 40, 70, 120, 200, 0};

/* Piece-square tables, written with rank 8 first (index 0 = a8). */
static const int PST_MG[6][64] = {
    { 0,  0,  0,  0,  0,  0,  0,  0,
     50, 50, 50, 50, 50, 50, 50, 50,
     10, 10, 20, 30, 30, 20, 10, 10,
      5,  5, 10, 25, 25, 10,  5,  5,
      0,  0,  0, 20, 20,  0,  0,  0,
      5, -5,-10,  0,  0,-10, -5,  5,
      5, 10, 10,-20,-20, 10, 10,  5,
      0,  0,  0,  0,  0,  0,  0,  0},
    {-50,-40,-30,-30,-30,-30,-40,-50,
     -40,-20,  0,  0,  0,  0,-20,-40,
     -30,  0, 10, 15, 15, 10,  0,-30,
     -30,  5, 15, 20, 20, 15,  5,-30,
     -30,  0, 15, 20, 20, 15,  0,-30,
     -30,  5, 10, 15, 15, 10,  5,-30,
     -40,-20,  0,  5,  5,  0,-20,-40,
     -50,-40,-30,-30,-30,-30,-40,-50},
    {-20,-10,-10,-10,-10,-10,-10,-20,
     -10,  0,  0,  0,  0,  0,  0,-10,
     -10,  0,  5, 10, 10,  5,  0,-10,
     -10,  5,  5, 10, 10,  5,  5,-10,
     -10,  0, 10, 10, 10, 10,  0,-10,
     -10, 10, 10, 10, 10, 10, 10,-10,
     -10,  5,  0,  0,  0,  0,  5,-10,
     -20,-10,-10,-10,-10,-10,-10,-20},
    {  0,  0,  0,  0,  0,  0,  0,  0,
       5, 10, 10, 10, 10, 10, 10,  5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
      -5,  0,  0,  0,  0,  0,  0, -5,
       0,  0,  0,  5,  5,  0,  0,  0},
    {-20,-10,-10, -5, -5,-10,-10,-20,
     -10,  0,  0,  0,  0,  0,  0,-10,
     -10,  0,  5,  5,  5,  5,  0,-10,
      -5,  0,  5,  5,  5,  5,  0, -5,
       0,  0,  5,  5,  5,  5,  0, -5,
     -10,  5,  5,  5,  5,  5,  0,-10,
     -10,  0,  5,  0,  0,  0,  0,-10,
     -20,-10,-10, -5, -5,-10,-10,-20},
    {-30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -30,-40,-40,-50,-50,-40,-40,-30,
     -20,-30,-30,-40,-40,-30,-30,-20,
     -10,-20,-20,-20,-20,-20,-20,-10,
      20, 20,  0,  0,  0,  0, 20, 20,
      20, 30, 10,  0,  0, 10, 30, 20}
};

static const int PST_EG_KING[64] = {
    -50,-40,-30,-20,-20,-30,-40,-50,
    -30,-20,-10,  0,  0,-10,-20,-30,
    -30,-10, 20, 30, 30, 20,-10,-30,
    -30,-10, 30, 40, 40, 30,-10,-30,
    -30,-10, 30, 40, 40, 30,-10,-30,
    -30,-10, 20, 30, 30, 20,-10,-30,
    -30,-30,  0,  0,  0,  0,-30,-30,
    -50,-30,-30,-30,-30,-30,-30,-50
};

static const int ROOK_DIRS[4][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}};
static const int BISHOP_DIRS[4][2] = {{1, 1}, {1, -1}, {-1, 1}, {-1, -1}};

/* ------------------------------------------------------------------------ */
/* Attack generation                                                        */
/* ------------------------------------------------------------------------ */

static U64 slide_ref(int sq, U64 occ, const int dirs[4][2]) {
    U64 att = 0;
    int f0 = sq & 7, r0 = sq >> 3;
    for (int d = 0; d < 4; d++) {
        int f = f0 + dirs[d][0], r = r0 + dirs[d][1];
        while (f >= 0 && f < 8 && r >= 0 && r < 8) {
            int s = r * 8 + f;
            att |= 1ULL << s;
            if (occ & (1ULL << s)) break;
            f += dirs[d][0];
            r += dirs[d][1];
        }
    }
    return att;
}

static U64 rook_relevant(int s) {
    U64 m = 0;
    int f0 = s & 7, r0 = s >> 3;
    for (int r = r0 + 1; r <= 6; r++) m |= 1ULL << (r * 8 + f0);
    for (int r = r0 - 1; r >= 1; r--) m |= 1ULL << (r * 8 + f0);
    for (int f = f0 + 1; f <= 6; f++) m |= 1ULL << (r0 * 8 + f);
    for (int f = f0 - 1; f >= 1; f--) m |= 1ULL << (r0 * 8 + f);
    return m;
}

static U64 bishop_relevant(int s) {
    U64 m = 0;
    int f0 = s & 7, r0 = s >> 3;
    for (int d = 0; d < 4; d++) {
        int f = f0 + BISHOP_DIRS[d][0], r = r0 + BISHOP_DIRS[d][1];
        while (f >= 1 && f <= 6 && r >= 1 && r <= 6) {
            m |= 1ULL << (r * 8 + f);
            f += BISHOP_DIRS[d][0];
            r += BISHOP_DIRS[d][1];
        }
    }
    return m;
}

static void init_sliders(void) {
    for (int s = 0; s < 64; s++) {
        for (int pass = 0; pass < 2; pass++) {
            int is_rook = pass == 0;
            U64 mask = is_rook ? rook_relevant(s) : bishop_relevant(s);
            int bits = POPC(mask);
            U64 magic = is_rook ? ROOK_MAGIC[s] : BISHOP_MAGIC[s];
            U64 *tab = malloc(sizeof(U64) << bits);
            if (!tab) { fprintf(stderr, "out of memory\n"); exit(1); }
            U64 sub = 0;
            do {
                U64 idx = (sub * magic) >> (64 - bits);
                tab[idx] = slide_ref(s, sub, is_rook ? ROOK_DIRS : BISHOP_DIRS);
                sub = (sub - mask) & mask;
            } while (sub);
            if (is_rook) { rook_mask[s] = mask; rook_shift[s] = 64 - bits; rook_tab[s] = tab; }
            else { bishop_mask[s] = mask; bishop_shift[s] = 64 - bits; bishop_tab[s] = tab; }
        }
    }
}

static inline U64 rook_att(int s, U64 occ) {
    return rook_tab[s][((occ & rook_mask[s]) * ROOK_MAGIC[s]) >> rook_shift[s]];
}

static inline U64 bishop_att(int s, U64 occ) {
    return bishop_tab[s][((occ & bishop_mask[s]) * BISHOP_MAGIC[s]) >> bishop_shift[s]];
}

static inline U64 queen_att(int s, U64 occ) { return rook_att(s, occ) | bishop_att(s, occ); }

static void init_tables(void) {
    static const int KN[8][2] = {{1, 2}, {2, 1}, {2, -1}, {1, -2}, {-1, -2}, {-2, -1}, {-2, 1}, {-1, 2}};
    static const int KG[8][2] = {{1, 0}, {1, 1}, {0, 1}, {-1, 1}, {-1, 0}, {-1, -1}, {0, -1}, {1, -1}};
    for (int s = 0; s < 64; s++) {
        int f = s & 7, r = s >> 3;
        knight_att[s] = king_att[s] = 0;
        for (int i = 0; i < 8; i++) {
            int nf = f + KN[i][0], nr = r + KN[i][1];
            if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) knight_att[s] |= 1ULL << (nr * 8 + nf);
            nf = f + KG[i][0];
            nr = r + KG[i][1];
            if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) king_att[s] |= 1ULL << (nr * 8 + nf);
        }
        pawn_att[WHITE][s] = pawn_att[BLACK][s] = 0;
        for (int d = -1; d <= 1; d += 2) {
            int nf = f + d;
            if (nf < 0 || nf > 7) continue;
            if (r < 7) pawn_att[WHITE][s] |= 1ULL << ((r + 1) * 8 + nf);
            if (r > 0) pawn_att[BLACK][s] |= 1ULL << ((r - 1) * 8 + nf);
        }
        passed_mask[WHITE][s] = passed_mask[BLACK][s] = 0;
        shield_mask[WHITE][s] = shield_mask[BLACK][s] = 0;
        for (int df = -1; df <= 1; df++) {
            int nf = f + df;
            if (nf < 0 || nf > 7) continue;
            for (int nr = r + 1; nr < 8; nr++) passed_mask[WHITE][s] |= 1ULL << (nr * 8 + nf);
            for (int nr = r - 1; nr >= 0; nr--) passed_mask[BLACK][s] |= 1ULL << (nr * 8 + nf);
            if (r + 1 < 8) shield_mask[WHITE][s] |= 1ULL << ((r + 1) * 8 + nf);
            if (r + 2 < 8) shield_mask[WHITE][s] |= 1ULL << ((r + 2) * 8 + nf);
            if (r - 1 >= 0) shield_mask[BLACK][s] |= 1ULL << ((r - 1) * 8 + nf);
            if (r - 2 >= 0) shield_mask[BLACK][s] |= 1ULL << ((r - 2) * 8 + nf);
        }
        if (((f + r) & 1) == 0) dark_squares |= 1ULL << s;
        castle_mask[s] = 15;
    }
    for (int f = 0; f < 8; f++) {
        file_mask[f] = 0x0101010101010101ULL << f;
        adj_files[f] = (f > 0 ? file_mask[f - 1] : 0) | (f < 7 ? file_mask[f + 1] : 0);
    }
    castle_mask[0] = 15 & ~CR_WQ;
    castle_mask[4] = 15 & ~(CR_WK | CR_WQ);
    castle_mask[7] = 15 & ~CR_WK;
    castle_mask[56] = 15 & ~CR_BQ;
    castle_mask[60] = 15 & ~(CR_BK | CR_BQ);
    castle_mask[63] = 15 & ~CR_BK;

    U64 seed = 0x9E3779B97F4A7C15ULL;
    for (int i = 0; i < 12; i++)
        for (int s = 0; s < 64; s++) {
            U64 z = (seed += 0x9E3779B97F4A7C15ULL);
            z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
            z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
            zob_piece[i][s] = z ^ (z >> 31);
        }
    for (int i = 0; i < 16; i++) {
        U64 z = (seed += 0x9E3779B97F4A7C15ULL);
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        zob_castle[i] = (z ^ (z >> 31));
    }
    for (int i = 0; i < 8; i++) {
        U64 z = (seed += 0x9E3779B97F4A7C15ULL);
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        zob_ep[i] = (z ^ (z >> 31));
    }
    {
        U64 z = (seed += 0x9E3779B97F4A7C15ULL);
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        zob_side = (z ^ (z >> 31));
    }

    init_sliders();

    for (int c = 0; c < 2; c++)
        for (int pt = 0; pt < 6; pt++)
            for (int s = 0; s < 64; s++) {
                int idx = c == WHITE ? (s ^ 56) : s;
                int pst_m = pt == KING ? PST_MG[KING][idx] : PST_MG[pt][idx];
                int pst_e = pt == KING ? PST_EG_KING[idx] : PST_MG[pt][idx];
                psq_mg[c][pt][s] = MG_VAL[pt] + pst_m;
                psq_eg[c][pt][s] = EG_VAL[pt] + pst_e;
            }

    for (int d = 1; d < MAX_PLY; d++)
        for (int m = 1; m < 64; m++) {
            double v = 0.5 + log((double)d) * log((double)m) / 2.2;
            lmr_tab[d][m] = (int)v;
        }
    for (int m = 0; m < 64; m++) lmr_tab[0][m] = 0;
}

/* ------------------------------------------------------------------------ */
/* Position: piece placement, FEN, hashing                                  */
/* ------------------------------------------------------------------------ */

static inline void put_piece(Pos *p, int sq, int pc) {
    U64 b = 1ULL << sq;
    p->bb[pc] |= b;
    p->occ[pc / 6] |= b;
    p->all |= b;
    p->board[sq] = (int8_t)pc;
    p->key ^= zob_piece[pc][sq];
}

static inline void remove_piece(Pos *p, int sq) {
    int pc = p->board[sq];
    U64 b = 1ULL << sq;
    p->bb[pc] &= ~b;
    p->occ[pc / 6] &= ~b;
    p->all &= ~b;
    p->board[sq] = -1;
    p->key ^= zob_piece[pc][sq];
}

static inline void move_piece(Pos *p, int from, int to) {
    int pc = p->board[from];
    remove_piece(p, from);
    put_piece(p, to, pc);
}

static inline int king_sq(const Pos *p, int c) {
    U64 k = p->bb[c * 6 + KING];
    return k ? CTZ(k) : 0;
}

static inline U64 attackers_to(const Pos *p, int sq, U64 occ) {
    U64 bish = p->bb[BISHOP] | p->bb[6 + BISHOP] | p->bb[QUEEN] | p->bb[6 + QUEEN];
    U64 rook = p->bb[ROOK] | p->bb[6 + ROOK] | p->bb[QUEEN] | p->bb[6 + QUEEN];
    U64 a = (pawn_att[BLACK][sq] & p->bb[PAWN]) | (pawn_att[WHITE][sq] & p->bb[6 + PAWN]);
    a |= knight_att[sq] & (p->bb[KNIGHT] | p->bb[6 + KNIGHT]);
    a |= king_att[sq] & (p->bb[KING] | p->bb[6 + KING]);
    a |= bishop_att(sq, occ) & bish;
    a |= rook_att(sq, occ) & rook;
    return a & occ;
}

static inline int attacked(const Pos *p, int sq, int by) {
    if (pawn_att[by ^ 1][sq] & p->bb[by * 6 + PAWN]) return 1;
    if (knight_att[sq] & p->bb[by * 6 + KNIGHT]) return 1;
    if (king_att[sq] & p->bb[by * 6 + KING]) return 1;
    if (bishop_att(sq, p->all) & (p->bb[by * 6 + BISHOP] | p->bb[by * 6 + QUEEN])) return 1;
    if (rook_att(sq, p->all) & (p->bb[by * 6 + ROOK] | p->bb[by * 6 + QUEEN])) return 1;
    return 0;
}

static U64 compute_key(const Pos *p) {
    U64 k = 0;
    for (int s = 0; s < 64; s++)
        if (p->board[s] >= 0) k ^= zob_piece[p->board[s]][s];
    k ^= zob_castle[p->castle];
    if (p->ep >= 0) k ^= zob_ep[p->ep & 7];
    if (p->side == BLACK) k ^= zob_side;
    return k;
}

static int ep_capturable(const Pos *p, int ep) {
    return (pawn_att[p->side ^ 1][ep] & p->bb[p->side * 6 + PAWN]) != 0;
}

static int parse_fen(Pos *p, const char *fen) {
    memset(p, 0, sizeof *p);
    for (int s = 0; s < 64; s++) p->board[s] = -1;
    const char *s = fen;
    int rank = 7, file = 0;
    while (*s && *s != ' ') {
        char c = *s++;
        if (c == '/') {
            rank--;
            file = 0;
        } else if (c >= '1' && c <= '8') {
            file += c - '0';
        } else {
            int color = isupper((unsigned char)c) ? WHITE : BLACK;
            int pt;
            switch (tolower((unsigned char)c)) {
                case 'p': pt = PAWN; break;
                case 'n': pt = KNIGHT; break;
                case 'b': pt = BISHOP; break;
                case 'r': pt = ROOK; break;
                case 'q': pt = QUEEN; break;
                case 'k': pt = KING; break;
                default: return 0;
            }
            if (rank < 0 || file > 7) return 0;
            put_piece(p, rank * 8 + file, color * 6 + pt);
            file++;
        }
    }
    while (*s == ' ') s++;
    p->side = (*s == 'b') ? BLACK : WHITE;
    if (*s) s++;
    while (*s == ' ') s++;
    p->castle = 0;
    while (*s && *s != ' ') {
        switch (*s) {
            case 'K': p->castle |= CR_WK; break;
            case 'Q': p->castle |= CR_WQ; break;
            case 'k': p->castle |= CR_BK; break;
            case 'q': p->castle |= CR_BQ; break;
            default: break;
        }
        s++;
    }
    while (*s == ' ') s++;
    p->ep = -1;
    if (*s && *s != '-') {
        int f = s[0] - 'a', r = s[1] - '1';
        if (f >= 0 && f < 8 && r >= 0 && r < 8) {
            int e = r * 8 + f;
            if (ep_capturable(p, e)) p->ep = e;
        }
    }
    while (*s && *s != ' ') s++;
    while (*s == ' ') s++;
    p->halfmove = atoi(s);
    while (*s && *s != ' ') s++;
    while (*s == ' ') s++;
    p->fullmove = *s ? atoi(s) : 1;
    if (p->fullmove < 1) p->fullmove = 1;
    p->key = compute_key(p);
    return p->bb[WHITE * 6 + KING] && p->bb[BLACK * 6 + KING];
}

/* ------------------------------------------------------------------------ */
/* Move generation                                                          */
/* ------------------------------------------------------------------------ */

static inline void add_move(MoveList *ml, int from, int to, int promo, U32 flags) {
    SMove *s = &ml->mv[ml->n++];
    s->m = (U32)from | ((U32)to << 6) | ((U32)promo << 12) | flags;
    s->score = 0;
}

static void add_promos(MoveList *ml, int from, int to, U32 flags) {
    add_move(ml, from, to, KNIGHT, flags);
    add_move(ml, from, to, BISHOP, flags);
    add_move(ml, from, to, ROOK, flags);
    add_move(ml, from, to, QUEEN, flags);
}

static void gen_castles(const Pos *p, MoveList *ml) {
    int side = p->side, them = side ^ 1;
    if (side == WHITE) {
        if (!(p->bb[KING] & (1ULL << 4))) return;
        if ((p->castle & CR_WK) && (p->bb[ROOK] & (1ULL << 7)) &&
            !(p->all & ((1ULL << 5) | (1ULL << 6))) &&
            !attacked(p, 4, them) && !attacked(p, 5, them))
            add_move(ml, 4, 6, 0, F_CASTLE);
        if ((p->castle & CR_WQ) && (p->bb[ROOK] & (1ULL << 0)) &&
            !(p->all & ((1ULL << 1) | (1ULL << 2) | (1ULL << 3))) &&
            !attacked(p, 4, them) && !attacked(p, 3, them))
            add_move(ml, 4, 2, 0, F_CASTLE);
    } else {
        if (!(p->bb[6 + KING] & (1ULL << 60))) return;
        if ((p->castle & CR_BK) && (p->bb[6 + ROOK] & (1ULL << 63)) &&
            !(p->all & ((1ULL << 61) | (1ULL << 62))) &&
            !attacked(p, 60, them) && !attacked(p, 61, them))
            add_move(ml, 60, 62, 0, F_CASTLE);
        if ((p->castle & CR_BQ) && (p->bb[6 + ROOK] & (1ULL << 56)) &&
            !(p->all & ((1ULL << 57) | (1ULL << 58) | (1ULL << 59))) &&
            !attacked(p, 60, them) && !attacked(p, 59, them))
            add_move(ml, 60, 58, 0, F_CASTLE);
    }
}

/* Pseudo-legal generation; caps_only yields captures and promotions. */
static void gen_moves(const Pos *p, MoveList *ml, int caps_only) {
    ml->n = 0;
    int side = p->side, them = side ^ 1;
    U64 own = p->occ[side], enemy = p->occ[them], all = p->all;

    U64 pawns = p->bb[side * 6 + PAWN];
    int push = side == WHITE ? 8 : -8;
    int start_rank = side == WHITE ? 1 : 6;
    int promo_rank = side == WHITE ? 7 : 0;
    while (pawns) {
        int from = CTZ(pawns);
        pawns &= pawns - 1;
        int to = from + push;
        if (!(all & (1ULL << to))) {
            if ((to >> 3) == promo_rank) {
                add_promos(ml, from, to, 0);
            } else if (!caps_only) {
                add_move(ml, from, to, 0, 0);
                if ((from >> 3) == start_rank && !(all & (1ULL << (to + push))))
                    add_move(ml, from, to + push, 0, F_DBL);
            }
        }
        U64 att = pawn_att[side][from];
        U64 caps = att & enemy;
        while (caps) {
            int t = CTZ(caps);
            caps &= caps - 1;
            if ((t >> 3) == promo_rank) add_promos(ml, from, t, F_CAP);
            else add_move(ml, from, t, 0, F_CAP);
        }
        if (p->ep >= 0 && (att & (1ULL << p->ep)))
            add_move(ml, from, p->ep, 0, F_CAP | F_EP);
    }

    for (int pt = KNIGHT; pt <= KING; pt++) {
        U64 pcs = p->bb[side * 6 + pt];
        while (pcs) {
            int from = CTZ(pcs);
            pcs &= pcs - 1;
            U64 att;
            if (pt == KNIGHT) att = knight_att[from];
            else if (pt == BISHOP) att = bishop_att(from, all);
            else if (pt == ROOK) att = rook_att(from, all);
            else if (pt == QUEEN) att = queen_att(from, all);
            else att = king_att[from];
            att &= ~own;
            if (caps_only) att &= enemy;
            while (att) {
                int to = CTZ(att);
                att &= att - 1;
                add_move(ml, from, to, 0, ((enemy >> to) & 1ULL) ? F_CAP : 0);
            }
        }
    }

    if (!caps_only) gen_castles(p, ml);
}

/* ------------------------------------------------------------------------ */
/* Make move (copy-make style: caller passes a private copy)                */
/* ------------------------------------------------------------------------ */

static void make_move(Pos *p, U32 m) {
    int from = FROM(m), to = TO(m), promo = PROMO(m);
    int side = p->side, them = side ^ 1;
    int pc = p->board[from];
    int pt = pc % 6;

    p->key ^= zob_castle[p->castle];
    if (p->ep >= 0) p->key ^= zob_ep[p->ep & 7];
    p->ep = -1;
    p->halfmove++;

    if (m & F_EP) {
        remove_piece(p, side == WHITE ? to - 8 : to + 8);
        p->halfmove = 0;
    } else if (p->board[to] >= 0) {
        remove_piece(p, to);
        p->halfmove = 0;
    }
    remove_piece(p, from);
    put_piece(p, to, promo ? side * 6 + promo : pc);
    if (pt == PAWN) p->halfmove = 0;

    if (m & F_CASTLE) {
        switch (to) {
            case 6: move_piece(p, 7, 5); break;
            case 2: move_piece(p, 0, 3); break;
            case 62: move_piece(p, 63, 61); break;
            case 58: move_piece(p, 56, 59); break;
            default: break;
        }
    }

    p->castle &= castle_mask[from] & castle_mask[to];

    if (pt == PAWN && (to - from == 16 || from - to == 16)) {
        int e = (from + to) >> 1;
        if (pawn_att[side][e] & p->bb[them * 6 + PAWN]) {
            p->ep = e;
            p->key ^= zob_ep[e & 7];
        }
    }

    p->key ^= zob_castle[p->castle];
    p->key ^= zob_side;
    p->side = them;
    if (side == BLACK) p->fullmove++;
}

static void make_null(Pos *p) {
    if (p->ep >= 0) {
        p->key ^= zob_ep[p->ep & 7];
        p->ep = -1;
    }
    p->side ^= 1;
    p->key ^= zob_side;
    p->halfmove++;
}

static inline int illegal_after(const Pos *c, int mover) {
    U64 k = c->bb[mover * 6 + KING];
    if (!k) return 0;
    return attacked(c, CTZ(k), mover ^ 1);
}

static inline int has_nonpawn(const Pos *p, int c) {
    return (p->bb[c * 6 + KNIGHT] | p->bb[c * 6 + BISHOP] | p->bb[c * 6 + ROOK] | p->bb[c * 6 + QUEEN]) != 0;
}

/* ------------------------------------------------------------------------ */
/* Static exchange evaluation                                               */
/* ------------------------------------------------------------------------ */

static int see(const Pos *p, U32 m) {
    int from = FROM(m), to = TO(m);
    int side = p->side;
    int victim;
    if (m & F_EP) victim = PAWN;
    else {
        int vp = p->board[to];
        if (vp < 0) return 0;
        victim = vp % 6;
    }
    int cur = p->board[from] % 6;
    int promo = PROMO(m);
    int gain[34];
    gain[0] = SEE_VAL[victim];
    if (promo) {
        gain[0] += SEE_VAL[promo] - SEE_VAL[PAWN];
        cur = promo;
    }
    U64 occ = p->all ^ (1ULL << from);
    if (m & F_EP) occ &= ~(1ULL << (side == WHITE ? to - 8 : to + 8));
    U64 att = attackers_to(p, to, occ);
    int d = 0;
    side ^= 1;
    for (;;) {
        int pt = -1;
        U64 lva = 0;
        for (int t = PAWN; t <= KING; t++) {
            U64 c = att & p->bb[side * 6 + t];
            if (c) {
                pt = t;
                lva = c & (0 - c);
                break;
            }
        }
        if (pt < 0 || d >= 30) break;
        d++;
        gain[d] = SEE_VAL[cur] - gain[d - 1];
        occ ^= lva;
        att = attackers_to(p, to, occ);
        cur = pt;
        side ^= 1;
    }
    while (d > 0) {
        int a = -gain[d - 1], b = gain[d];
        gain[d - 1] = -(a > b ? a : b);
        d--;
    }
    return gain[0];
}

/* ------------------------------------------------------------------------ */
/* Evaluation (from side-to-move perspective)                               */
/* ------------------------------------------------------------------------ */

static int evaluate(const Pos *p) {
    int mg = 0, eg = 0, phase = 0;
    U64 wp = p->bb[PAWN], bp = p->bb[6 + PAWN];
    U64 all = p->all;

    for (int c = 0; c < 2; c++) {
        int sg = c == WHITE ? 1 : -1;
        U64 own_p = c == WHITE ? wp : bp;
        U64 opp_p = c == WHITE ? bp : wp;
        U64 own = p->occ[c];

        for (int pt = 0; pt < 6; pt++) {
            U64 b = p->bb[c * 6 + pt];
            phase += PHASE_W[pt] * POPC(b);
            while (b) {
                int s = CTZ(b);
                b &= b - 1;
                mg += sg * psq_mg[c][pt][s];
                eg += sg * psq_eg[c][pt][s];
            }
        }

        /* pawn structure */
        for (int f = 0; f < 8; f++) {
            int cnt = POPC(own_p & file_mask[f]);
            if (cnt > 1) {
                mg -= sg * 10 * (cnt - 1);
                eg -= sg * 20 * (cnt - 1);
            }
            if (cnt && !(own_p & adj_files[f])) {
                mg -= sg * 12 * cnt;
                eg -= sg * 15 * cnt;
            }
        }
        U64 pb = own_p;
        while (pb) {
            int s = CTZ(pb);
            pb &= pb - 1;
            if (!(opp_p & passed_mask[c][s])) {
                int r = c == WHITE ? (s >> 3) : 7 - (s >> 3);
                mg += sg * PASS_MG[r];
                eg += sg * PASS_EG[r];
            }
        }

        if (POPC(p->bb[c * 6 + BISHOP]) >= 2) {
            mg += sg * 30;
            eg += sg * 50;
        }

        U64 rk = p->bb[c * 6 + ROOK];
        while (rk) {
            int s = CTZ(rk);
            rk &= rk - 1;
            U64 fm = file_mask[s & 7];
            if (!(fm & (wp | bp))) {
                mg += sg * 20;
                eg += sg * 10;
            } else if (!(fm & own_p)) {
                mg += sg * 10;
                eg += sg * 5;
            }
        }

        U64 nb = p->bb[c * 6 + KNIGHT];
        while (nb) {
            int s = CTZ(nb);
            nb &= nb - 1;
            int m = POPC(knight_att[s] & ~own);
            mg += sg * 4 * (m - 4);
            eg += sg * 4 * (m - 4);
        }
        U64 bb = p->bb[c * 6 + BISHOP];
        while (bb) {
            int s = CTZ(bb);
            bb &= bb - 1;
            int m = POPC(bishop_att(s, all) & ~own);
            mg += sg * 4 * (m - 7);
            eg += sg * 5 * (m - 7);
        }
        rk = p->bb[c * 6 + ROOK];
        while (rk) {
            int s = CTZ(rk);
            rk &= rk - 1;
            int m = POPC(rook_att(s, all) & ~own);
            mg += sg * 2 * (m - 7);
            eg += sg * 4 * (m - 7);
        }
        U64 qb = p->bb[c * 6 + QUEEN];
        while (qb) {
            int s = CTZ(qb);
            qb &= qb - 1;
            int m = POPC(queen_att(s, all) & ~own);
            mg += sg * (m - 14);
            eg += sg * 2 * (m - 14);
        }

        int ks = king_sq(p, c);
        int shield = POPC(own_p & shield_mask[c][ks]);
        mg += sg * 8 * shield;
    }

    if (phase > 24) phase = 24;
    int score = (mg * phase + eg * (24 - phase)) / 24;
    score += TEMPO;
    return p->side == WHITE ? score : -score;
}

static int insufficient_material(const Pos *p) {
    if (p->bb[PAWN] | p->bb[6 + PAWN] | p->bb[ROOK] | p->bb[6 + ROOK] |
        p->bb[QUEEN] | p->bb[6 + QUEEN])
        return 0;
    if (POPC(p->bb[KNIGHT] | p->bb[6 + KNIGHT] | p->bb[BISHOP] | p->bb[6 + BISHOP]) <= 1)
        return 1;
    if (p->bb[KNIGHT] | p->bb[6 + KNIGHT]) return 0;
    U64 bish = p->bb[BISHOP] | p->bb[6 + BISHOP];
    return !((bish & dark_squares) && (bish & ~dark_squares));
}

/* ------------------------------------------------------------------------ */
/* Search state                                                             */
/* ------------------------------------------------------------------------ */

static TTEntry *tt;
static int g_age;
static int history[2][64][64];
static U32 killers[MAX_PLY][2];
static U64 path_keys[MAX_PLY + 2];
static U64 hist_keys[HIST_MAX];
static int hist_n;
static U32 root_best;
static U32 g_exclude;
static U64 g_nodes;
static int g_stop;
static double g_t0;
static double g_limit_ms = DEFAULT_CAP_MS;   /* wall-clock safety cap */
static U64 g_node_limit = DEFAULT_NODES;     /* primary, deterministic budget */
static U64 g_node_override;
static int g_verbose;
static int g_time_override;

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000.0 + ts.tv_nsec / 1e6;
}

static inline int limits_hit(void) {
    return g_nodes >= g_node_limit || now_ms() - g_t0 >= g_limit_ms;
}

static inline int to_tt(int s, int ply) {
    if (s >= MATE_BOUND) return s + ply;
    if (s <= -MATE_BOUND) return s - ply;
    return s;
}

static inline int from_tt(int s, int ply) {
    if (s >= MATE_BOUND) return s - ply;
    if (s <= -MATE_BOUND) return s + ply;
    return s;
}

static void store_tt(U64 key, U32 move, int score, int depth, int bound, int ply) {
    TTEntry *e = &tt[key & TT_MASK];
    int age = g_age & 63;
    if (e->key == key) {
        if (!move) move = e->move;
        if (depth < e->depth - 2 && (e->bound_age >> 2) == age && bound != B_EXACT) {
            /* keep the deeper entry from this search */
            e->move = move;
            return;
        }
    }
    e->key = key;
    e->move = move;
    e->score = (int16_t)to_tt(score, ply);
    e->depth = (int8_t)depth;
    e->bound_age = (uint8_t)(bound | (age << 2));
}

static void hist_update(int side, U32 m, int bonus) {
    int *h = &history[side][FROM(m)][TO(m)];
    *h += bonus - (*h) * (bonus < 0 ? -bonus : bonus) / 16384;
}

static int is_draw(const Pos *p, int ply) {
    if (p->halfmove >= 100) return 1;
    if (insufficient_material(p)) return 1;
    int lim = p->halfmove;
    for (int k = ply - 2; k >= 0 && ply - k <= lim; k -= 2)
        if (path_keys[k] == p->key) return 1;
    int scan = p->halfmove / 2 + 2;
    if (scan > hist_n) scan = hist_n;
    for (int i = hist_n - 1; i >= hist_n - scan; i--)
        if (hist_keys[i] == p->key) return 1;
    return 0;
}

static inline int captured_value(const Pos *p, U32 m) {
    if (m & F_EP) return SEE_VAL[PAWN];
    int pc = p->board[TO(m)];
    return pc < 0 ? 0 : SEE_VAL[pc % 6];
}

static void score_moves(const Pos *p, MoveList *ml, U32 tt_move, int ply) {
    int side = p->side;
    for (int i = 0; i < ml->n; i++) {
        U32 m = ml->mv[i].m;
        int s;
        int promo = PROMO(m);
        if (tt_move && m == tt_move) {
            s = 10000000;
        } else if (IS_CAP(m)) {
            int victim = (m & F_EP) ? PAWN : p->board[TO(m)] % 6;
            int attacker = p->board[FROM(m)] % 6;
            int sv = see(p, m);
            if (sv >= 0) s = 5000000 + SEE_VAL[victim] * 8 - attacker;
            else s = -2000000 + sv;
        } else if (promo) {
            s = promo == QUEEN ? 4000000 : -100000 + promo;
        } else if (m == killers[ply][0]) {
            s = 3000000;
        } else if (m == killers[ply][1]) {
            s = 2900000;
        } else {
            s = history[side][FROM(m)][TO(m)];
        }
        ml->mv[i].score = s;
    }
}

static inline void pick_best(MoveList *ml, int i) {
    int bi = i;
    for (int j = i + 1; j < ml->n; j++)
        if (ml->mv[j].score > ml->mv[bi].score) bi = j;
    if (bi != i) {
        SMove t = ml->mv[i];
        ml->mv[i] = ml->mv[bi];
        ml->mv[bi] = t;
    }
}

/* ------------------------------------------------------------------------ */
/* Quiescence and main search                                               */
/* ------------------------------------------------------------------------ */

static int qsearch(Pos *p, int alpha, int beta, int ply) {
    if (g_stop) return 0;
    if ((++g_nodes & 2047) == 0 && limits_hit()) {
        g_stop = 1;
        return 0;
    }
    int side = p->side;
    int in_check = attacked(p, king_sq(p, side), side ^ 1);
    if (ply >= MAX_PLY - 1) return in_check ? 0 : evaluate(p);

    int stand = 0;
    if (!in_check) {
        stand = evaluate(p);
        if (stand >= beta) return stand;
        if (stand > alpha) alpha = stand;
    }

    MoveList ml;
    gen_moves(p, &ml, !in_check);
    score_moves(p, &ml, 0, ply);

    int best = in_check ? -MATE + ply : stand;
    for (int i = 0; i < ml.n; i++) {
        pick_best(&ml, i);
        U32 m = ml.mv[i].m;
        if (!in_check) {
            int promo = PROMO(m);
            if (!IS_CAP(m) && !promo) continue;
            if (!promo && see(p, m) < 0) continue;
            if (!promo && stand + captured_value(p, m) + 200 < alpha) continue;
        }
        Pos c = *p;
        make_move(&c, m);
        if (illegal_after(&c, side)) continue;
        int score = -qsearch(&c, -beta, -alpha, ply + 1);
        if (g_stop) return 0;
        if (score > best) {
            best = score;
            if (score > alpha) {
                alpha = score;
                if (score >= beta) return score;
            }
        }
    }
    return best;
}

static int search(Pos *p, int depth, int alpha, int beta, int ply, int can_null) {
    if (g_stop) return 0;
    if ((++g_nodes & 2047) == 0 && limits_hit()) {
        g_stop = 1;
        return 0;
    }

    int side = p->side;
    int in_check = attacked(p, king_sq(p, side), side ^ 1);
    if (in_check) depth++;
    if (depth <= 0) return qsearch(p, alpha, beta, ply);
    if (ply >= MAX_PLY - 1) return evaluate(p);

    path_keys[ply] = p->key;
    int is_root = ply == 0;
    if (!is_root) {
        if (is_draw(p, ply)) return 0;
        int lo = -MATE + ply, hi = MATE - ply - 1;
        if (alpha < lo) alpha = lo;
        if (beta > hi) beta = hi;
        if (alpha >= beta) return alpha;
    }
    int pv = (beta - alpha) > 1;

    U64 key = p->key;
    TTEntry *e = &tt[key & TT_MASK];
    U32 tt_move = 0;
    if (e->key == key) {
        tt_move = e->move;
        if (!is_root && !pv && e->depth >= depth) {
            int s = from_tt(e->score, ply);
            int bound = e->bound_age & 3;
            if (bound == B_EXACT || (bound == B_LOWER && s >= beta) || (bound == B_UPPER && s <= alpha))
                return s;
        }
    }

    int eval = in_check ? 0 : evaluate(p);

    if (!pv && !is_root && !in_check && can_null && depth >= 3 && eval >= beta && has_nonpawn(p, side)) {
        Pos np = *p;
        make_null(&np);
        int R = 2 + depth / 4 + (eval >= beta + 200 ? 1 : 0);
        int ns = -search(&np, depth - 1 - R, -beta, -beta + 1, ply + 1, 0);
        if (g_stop) return 0;
        if (ns >= beta) return ns >= MATE_BOUND ? beta : ns;
    }

    MoveList ml;
    gen_moves(p, &ml, 0);
    score_moves(p, &ml, tt_move, ply);

    int best = -INF, best_move = 0, legal = 0;
    int alpha0 = alpha;
    U32 quiets[64];
    int nq = 0;

    for (int i = 0; i < ml.n; i++) {
        pick_best(&ml, i);
        U32 m = ml.mv[i].m;
        if (is_root && m == g_exclude) continue;

        int noisy = IS_CAP(m) || PROMO(m) != 0;
        Pos c = *p;
        make_move(&c, m);
        if (illegal_after(&c, side)) continue;
        legal++;
        int gives_check = attacked(&c, king_sq(&c, side ^ 1), side);

        if (!pv && !in_check && !noisy && !gives_check && best > -MATE_BOUND) {
            if (depth <= 3 && legal > 4 + depth * depth) continue;
            if (depth <= 4 && eval + 90 * depth <= alpha) continue;
        }

        int nd = depth - 1;
        int score;
        if (legal == 1) {
            score = -search(&c, nd, -beta, -alpha, ply + 1, 1);
        } else {
            int red = 0;
            if (depth >= 3 && legal > 2 && !noisy && !in_check && !gives_check) {
                int dd = depth < MAX_PLY ? depth : MAX_PLY - 1;
                red = lmr_tab[dd][legal < 64 ? legal : 63];
                if (pv) red--;
                if (red < 0) red = 0;
                if (red > nd - 1) red = nd - 1 < 0 ? 0 : nd - 1;
            }
            score = -search(&c, nd - red, -alpha - 1, -alpha, ply + 1, 1);
            if (score > alpha && red > 0)
                score = -search(&c, nd, -alpha - 1, -alpha, ply + 1, 1);
            if (score > alpha && score < beta)
                score = -search(&c, nd, -beta, -alpha, ply + 1, 1);
        }
        if (g_stop) return 0;

        if (score > best) {
            best = score;
            best_move = (int)m;
            if (is_root) root_best = m;
            if (score > alpha) {
                alpha = score;
                if (score >= beta) {
                    if (!noisy) {
                        if (killers[ply][0] != m) {
                            killers[ply][1] = killers[ply][0];
                            killers[ply][0] = m;
                        }
                        int bonus = depth * depth;
                        if (bonus > 1200) bonus = 1200;
                        hist_update(side, m, bonus);
                        for (int j = 0; j < nq; j++) hist_update(side, quiets[j], -bonus);
                    }
                    store_tt(key, m, score, depth, B_LOWER, ply);
                    return score;
                }
            }
        }
        if (!noisy && nq < 64) quiets[nq++] = m;
    }

    if (legal == 0) return in_check ? -MATE + ply : 0;

    int bound = best <= alpha0 ? B_UPPER : B_EXACT;
    store_tt(key, (U32)best_move, best, depth, bound, ply);
    return best;
}

/* ------------------------------------------------------------------------ */
/* Root: iterative deepening under a time budget                            */
/* ------------------------------------------------------------------------ */

static U32 think(Pos *root, U32 fallback) {
    g_t0 = now_ms();
    g_stop = 0;
    g_nodes = 0;
    memset(killers, 0, sizeof killers);
    U32 best = fallback;
    int prev = 0;

    for (int depth = 1; depth < MAX_PLY - 4; depth++) {
        double it0 = now_ms();
        U64 nodes0 = g_nodes;
        int alpha = -INF, beta = INF, delta = 30;
        if (depth >= 5) {
            alpha = prev - delta;
            beta = prev + delta;
        }
        int score;
        for (;;) {
            root_best = 0;
            score = search(root, depth, alpha, beta, 0, 0);
            if (g_stop) break;
            if (score <= alpha) {
                alpha = score - delta;
                if (alpha < -INF) alpha = -INF;
            } else if (score >= beta) {
                beta = score + delta;
                if (beta > INF) beta = INF;
            } else {
                break;
            }
            delta += delta / 2;
        }
        if (g_stop) break;
        prev = score;
        if (root_best) best = root_best;

        double it_ms = now_ms() - it0;
        double elapsed = now_ms() - g_t0;
        double it_nodes = (double)(g_nodes - nodes0);
        if (g_verbose)
            fprintf(stderr, "depth %d score %d nodes %llu time %.0f ms\n", depth, score,
                    (unsigned long long)g_nodes, elapsed);
        if (score >= MATE_BOUND || score <= -MATE_BOUND) {
            if (depth >= 8) break;
        }
        /* next iteration is expected to cost ~2.5x this one; stop if it would overrun */
        if ((double)g_nodes + 2.5 * it_nodes > (double)g_node_limit) break;
        if (elapsed + it_ms * 2.5 > g_limit_ms) break;
    }
    return best;
}

/* ------------------------------------------------------------------------ */
/* SAN helpers (used to check our move against the verifier's legal list)   */
/* ------------------------------------------------------------------------ */

static void make_san(const Pos *p, const MoveList *legal, U32 m, char *out) {
    int from = FROM(m), to = TO(m);
    int pt = p->board[from] % 6;
    char *o = out;
    if (pt == KING && (to - from == 2 || from - to == 2)) {
        strcpy(out, to > from ? "O-O" : "O-O-O");
        return;
    }
    if (pt == PAWN) {
        if (IS_CAP(m)) {
            *o++ = (char)('a' + (from & 7));
            *o++ = 'x';
        }
        *o++ = (char)('a' + (to & 7));
        *o++ = (char)('1' + (to >> 3));
        if (PROMO(m)) {
            *o++ = '=';
            *o++ = "XNBRQ"[PROMO(m)];
        }
        *o = 0;
        return;
    }
    *o++ = "PNBRQK"[pt];
    int others = 0, share_file = 0, share_rank = 0;
    for (int i = 0; i < legal->n; i++) {
        U32 q = legal->mv[i].m;
        if (TO(q) != to || FROM(q) == from) continue;
        if (p->board[FROM(q)] % 6 != pt) continue;
        others++;
        if ((FROM(q) & 7) == (from & 7)) share_file = 1;
        if ((FROM(q) >> 3) == (from >> 3)) share_rank = 1;
    }
    if (others) {
        if (!share_file) *o++ = (char)('a' + (from & 7));
        else if (!share_rank) *o++ = (char)('1' + (from >> 3));
        else {
            *o++ = (char)('a' + (from & 7));
            *o++ = (char)('1' + (from >> 3));
        }
    }
    if (IS_CAP(m)) *o++ = 'x';
    *o++ = (char)('a' + (to & 7));
    *o++ = (char)('1' + (to >> 3));
    *o = 0;
}

static int san_matches(const char *listed, const char *san) {
    size_t n = strlen(listed);
    while (n > 0 && (listed[n - 1] == '+' || listed[n - 1] == '#')) n--;
    return strlen(san) == n && strncmp(listed, san, n) == 0;
}

/* ------------------------------------------------------------------------ */
/* JSON-lines protocol                                                      */
/* ------------------------------------------------------------------------ */

#define MAX_LEGAL 256
#define SAN_LEN 16

static const char *json_value(const char *s, const char *key) {
    char pat[48];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *p = strstr(s, pat);
    if (!p) return NULL;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    if (*p == ':') p++;
    while (*p == ' ' || *p == '\t') p++;
    return p;
}

static int json_string(const char *s, const char *key, char *out, size_t cap) {
    const char *v = json_value(s, key);
    if (!v || *v != '"') return 0;
    v++;
    size_t n = 0;
    while (*v && *v != '"') {
        if (n + 1 < cap) out[n++] = *v;
        v++;
    }
    out[n] = 0;
    return *v == '"';
}

static int json_string_array(const char *s, const char *key, char list[][SAN_LEN], int max) {
    const char *v = json_value(s, key);
    if (!v || *v != '[') return 0;
    v++;
    int n = 0;
    while (*v && *v != ']') {
        if (*v == '"') {
            v++;
            size_t k = 0;
            while (*v && *v != '"') {
                if (k + 1 < SAN_LEN) list[n][k++] = *v;
                v++;
            }
            list[n][k] = 0;
            if (n < max) n++;
            if (*v) v++;
        } else {
            v++;
        }
    }
    return n;
}

static void print_move(U32 m) {
    char promo[32] = "";
    if (PROMO(m)) snprintf(promo, sizeof promo, ", \"promotion\": \"%c\"", "xnbrq"[PROMO(m)]);
    printf("{\"type\": \"move\", \"from\": \"%c%c\", \"to\": \"%c%c\"%s}\n",
           'a' + (FROM(m) & 7), '1' + (FROM(m) >> 3),
           'a' + (TO(m) & 7), '1' + (TO(m) >> 3), promo);
    fflush(stdout);
}

static U32 g_last_sent;

static void handle_choose(const char *line) {
    char fen[256];
    if (!json_string(line, "fen", fen, sizeof fen)) return;
    static char legal_sans[MAX_LEGAL][SAN_LEN];
    int nsan = json_string_array(line, "legal_moves", legal_sans, MAX_LEGAL);

    const char *err = json_value(line, "error");
    int had_error = err && strncmp(err, "null", 4) != 0;

    Pos root;
    if (!parse_fen(&root, fen)) return;
    if (hist_n >= HIST_MAX) {
        memmove(hist_keys, hist_keys + 1, (HIST_MAX - 1) * sizeof(U64));
        hist_n = HIST_MAX - 1;
    }
    if (hist_n == 0 || hist_keys[hist_n - 1] != root.key) hist_keys[hist_n++] = root.key;
    g_age++;

    MoveList all;
    gen_moves(&root, &all, 0);
    MoveList legal;
    legal.n = 0;
    for (int i = 0; i < all.n; i++) {
        Pos c = root;
        make_move(&c, all.mv[i].m);
        if (!illegal_after(&c, root.side)) legal.mv[legal.n++] = all.mv[i];
    }
    if (legal.n == 0) return;

    /* after an illegal-move report, never resend the same move */
    U32 exclude = had_error ? g_last_sent : 0;
    U32 fallback = legal.mv[0].m;
    for (int i = 0; i < legal.n; i++)
        if (legal.mv[i].m != exclude) {
            fallback = legal.mv[i].m;
            break;
        }
    U32 chosen = fallback;
    if (legal.n > 1) {
        g_node_limit = g_node_override > 0 ? g_node_override : DEFAULT_NODES;
        g_limit_ms = g_time_override > 0 ? (double)g_time_override : DEFAULT_CAP_MS;
        g_exclude = exclude;
        U32 found = think(&root, fallback);
        g_exclude = 0;
        if (found && found != exclude) chosen = found;
    }

    char san[SAN_LEN];
    make_san(&root, &legal, chosen, san);
    int ok = 0;
    for (int i = 0; i < nsan && !ok; i++)
        if (san_matches(legal_sans[i], san)) ok = 1;
    if (!ok) {
        /* our SAN disagrees with the verifier's list: take the first move that does match */
        for (int i = 0; i < legal.n && !ok; i++) {
            char alt[SAN_LEN];
            make_san(&root, &legal, legal.mv[i].m, alt);
            for (int j = 0; j < nsan && !ok; j++)
                if (san_matches(legal_sans[j], alt)) {
                    chosen = legal.mv[i].m;
                    ok = 1;
                }
        }
        if (!ok && nsan > 0) {
            printf("{\"type\": \"move\", \"san\": \"%s\"}\n", legal_sans[0]);
            fflush(stdout);
            return;
        }
    }
    g_last_sent = chosen;
    print_move(chosen);
}

/* ------------------------------------------------------------------------ */
/* Perft (move generator self-check)                                        */
/* ------------------------------------------------------------------------ */

static U64 perft(Pos *p, int depth) {
    if (depth == 0) return 1;
    MoveList ml;
    gen_moves(p, &ml, 0);
    U64 n = 0;
    for (int i = 0; i < ml.n; i++) {
        Pos c = *p;
        make_move(&c, ml.mv[i].m);
        if (illegal_after(&c, p->side)) continue;
        n += depth == 1 ? 1 : perft(&c, depth - 1);
    }
    return n;
}

static int run_selftest(void) {
    static const struct { const char *fen; int depth; U64 nodes; } cases[] = {
        {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 1, 20},
        {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 2, 400},
        {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 3, 8902},
        {"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", 4, 197281},
        {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 1, 48},
        {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 2, 2039},
        {"r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", 3, 97862},
        {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 1, 14},
        {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 2, 191},
        {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 3, 2812},
        {"8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", 4, 43238},
        {"r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1", 1, 6},
        {"r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1", 2, 264},
        {"r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1", 3, 9467},
        {"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 1, 44},
        {"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 2, 1486},
        {"rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", 3, 62379},
        {"r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 1, 46},
        {"r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 2, 2079},
        {"r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", 3, 89890},
    };
    int fails = 0;
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        Pos p;
        if (!parse_fen(&p, cases[i].fen)) { printf("bad fen %zu\n", i); fails++; continue; }
        U64 n = perft(&p, cases[i].depth);
        int ok = n == cases[i].nodes;
        if (!ok) fails++;
        printf("%s d%d: %llu (expect %llu) %s\n", ok ? "ok  " : "FAIL", cases[i].depth,
               (unsigned long long)n, (unsigned long long)cases[i].nodes, cases[i].fen);
    }
    printf("%s\n", fails ? "SELFTEST FAILED" : "SELFTEST PASSED");
    return fails ? 1 : 0;
}

/* ------------------------------------------------------------------------ */
/* main                                                                     */
/* ------------------------------------------------------------------------ */

int main(int argc, char **argv) {
    static const char *START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    init_tables();
    tt = calloc((size_t)1 << TT_BITS, sizeof(TTEntry));
    if (!tt) {
        fprintf(stderr, "out of memory\n");
        return 1;
    }

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--selftest")) return run_selftest();
        if (!strcmp(argv[i], "--perft") && i + 1 < argc) {
            int d = atoi(argv[++i]);
            const char *fen = (i + 1 < argc && argv[i + 1][0] != '-') ? argv[++i] : START;
            Pos p;
            if (!parse_fen(&p, fen)) { fprintf(stderr, "bad fen\n"); return 1; }
            printf("%llu\n", (unsigned long long)perft(&p, d));
            return 0;
        }
        if (!strcmp(argv[i], "--divide") && i + 1 < argc) {
            int d = atoi(argv[++i]);
            const char *fen = (i + 1 < argc && argv[i + 1][0] != '-') ? argv[++i] : START;
            Pos p;
            if (!parse_fen(&p, fen)) { fprintf(stderr, "bad fen\n"); return 1; }
            MoveList ml;
            gen_moves(&p, &ml, 0);
            U64 total = 0;
            for (int k = 0; k < ml.n; k++) {
                U32 m = ml.mv[k].m;
                Pos c = p;
                make_move(&c, m);
                if (illegal_after(&c, p.side)) continue;
                U64 n = d <= 1 ? 1 : perft(&c, d - 1);
                total += n;
                printf("%c%c%c%c%s %llu\n", 'a' + (FROM(m) & 7), '1' + (FROM(m) >> 3),
                       'a' + (TO(m) & 7), '1' + (TO(m) >> 3),
                       PROMO(m) ? (char[]){0, 'n', 'b', 'r', 'q'}[PROMO(m)] == 0 ? "" : (char[2]){"xnbrq"[PROMO(m)], 0} : "",
                       (unsigned long long)n);
            }
            printf("total %llu\n", (unsigned long long)total);
            return 0;
        }
        if (!strcmp(argv[i], "--time") && i + 1 < argc) g_time_override = atoi(argv[++i]);
        if (!strcmp(argv[i], "--nodes") && i + 1 < argc) g_node_override = (U64)strtoull(argv[++i], NULL, 10);
        if (!strcmp(argv[i], "--verbose")) g_verbose = 1;
        if (!strcmp(argv[i], "--bench")) {
            const char *fens[] = {START,
                "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
                "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1"};
            U64 total = 0;
            double t0 = now_ms();
            for (int k = 0; k < 3; k++) {
                Pos p;
                parse_fen(&p, fens[k]);
                g_age++;
                g_stop = 0;
                g_nodes = 0;
                g_node_limit = 1000000;
                g_limit_ms = 5000;
                U32 mv = think(&p, 0);
                total += g_nodes;
                printf("pos %d best %c%c%c%c nodes %llu\n", k, 'a' + (FROM(mv) & 7), '1' + (FROM(mv) >> 3),
                       'a' + (TO(mv) & 7), '1' + (TO(mv) >> 3), (unsigned long long)g_nodes);
            }
            double ms = now_ms() - t0;
            printf("total nodes %llu, %.0f ms, %.0f knps\n", (unsigned long long)total, ms, total / ms);
            return 0;
        }
    }

    char *line = NULL;
    size_t cap = 0;
    ssize_t n;
    while ((n = getline(&line, &cap, stdin)) != -1) {
        if (n <= 0) continue;
        if (strstr(line, "\"choose\"")) handle_choose(line);
    }
    free(line);
    return 0;
}
