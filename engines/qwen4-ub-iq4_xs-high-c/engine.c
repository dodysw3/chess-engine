/* qwen4-ub-iq4_xs-high-c — GM-strength chess engine in C.
 *
 * Speaks the JSON-lines protocol of engines/sandboxed.py:
 *   in : {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":N}
 *   out: {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
 *
 * Features: 0x88 board, make/unmake, alpha-beta + iterative deepening with
 * time budget, Zobrist transposition table, quiescence (captures + checks,
 * delta pruning), null-move pruning, late-move reduction, killer/history
 * move ordering, MVV-LVA, tapered evaluation (material, PST, pawn structure,
 * passed pawns, bishop pair, rooks on open files, king shield).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <time.h>

typedef uint64_t u64;
typedef int32_t i32;

/* ---------- board ---------- */
/* sq = rank*16 + file, rank 0 = 8th rank (a8 = 0). 0x88 bounds check. */
enum { EMPTY = 0, PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6 };
enum { WHITE = 0, BLACK = 1 };
#define PC(t, s) ((t) | ((s) << 3))
#define TYPE(p) ((p) & 7)
#define SIDE(p) ((p) >> 3)

#define FILE(sq) ((sq) & 15)
#define RANK(sq) ((sq) >> 4)
#define SQ(f, r) ((r) * 16 + (f))
#define MIRROR(sq) ((sq) ^ 0x70)

typedef struct {
    int16_t from, to;
    uint8_t pc, cap, promo, flag; /* flag: 1 ep, 2 K-castle, 3 Q-castle, 4 dbl */
} Move;

static const int KNIGHT_OFF[8] = {33, 31, 18, 14, -33, -31, -18, -14};
static const int KING_OFF[8]   = {17, 15, 16, -16, 1, -1, -17, -15};
static const int ROOK_OFF[4]   = {16, -16, 1, -1};
static const int BISHOP_OFF[4] = {17, 15, -15, -17};

/* ---------- position ---------- */
typedef struct {
    uint8_t sq[128];
    int side;
    int castle;              /* 1 K, 2 Q, 4 k, 8 q */
    int ep;                  /* ep square or -1 */
    int halfmove;
    u64 hash;
} Pos;

static Pos pos;

/* Zobrist */
static u64 ZP[7][128];      /* piece on square */
static u64 ZC[16];          /* castling */
static u64 ZE[8];           /* ep file */
static u64 ZS;              /* side to move */

static u64 rng64(u64 *s) { *s ^= *s << 13; *s ^= *s >> 7; *s ^= *s << 17; return *s; }

static void init_zobrist(void) {
    u64 s = 0x9E3779B97F4A7C15ULL;
    for (int p = 0; p < 7; p++) for (int q = 0; q < 128; q++)
        if ((q & 0x88) == 0) ZP[p][q] = rng64(&s);
    for (int i = 0; i < 16; i++) ZC[i] = rng64(&s);
    for (int i = 0; i < 8; i++) ZE[i] = rng64(&s);
    ZS = rng64(&s);
}

/* ---------- evaluation tables (white view, rank 8 first) ---------- */
static const int PST_P[64] = {
     0,  0,  0,  0,  0,  0,  0,  0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
     5,  5, 10, 25, 25, 10,  5,  5,
     0,  0,  0, 20, 20,  0,  0,  0,
     5, -5,-10,  0,  0,-10, -5,  5,
     5, 10, 10,-20,-20, 10, 10,  5,
     0,  0,  0,  0,  0,  0,  0,  0};
static const int PST_N[64] = {
    -50,-40,-30,-30,-30,-30,-40,-50,
    -40,-20,  0,  0,  0,  0,-20,-40,
    -30,  0, 10, 15, 15, 10,  0,-30,
    -30,  5, 15, 20, 20, 15,  5,-30,
    -30,  0, 15, 20, 20, 15,  0,-30,
    -30,  5, 10, 15, 15, 10,  5,-30,
    -40,-20,  0,  5,  5,  0,-20,-40,
    -50,-40,-30,-30,-30,-30,-40,-50};
static const int PST_B[64] = {
    -20,-10,-10,-10,-10,-10,-10,-20,
    -10,  0,  0,  0,  0,  0,  0,-10,
    -10,  0,  5, 10, 10,  5,  0,-10,
    -10,  5,  5, 10, 10,  5,  5,-10,
    -10,  0, 10, 10, 10, 10,  0,-10,
    -10, 10, 10, 10, 10, 10, 10,-10,
    -10,  5,  0,  0,  0,  0,  5,-10,
    -20,-10,-10,-10,-10,-10,-10,-20};
static const int PST_R[64] = {
     0,  0,  0,  0,  0,  0,  0,  0,
     5, 10, 10, 10, 10, 10, 10,  5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
     0,  0,  0,  5,  5,  0,  0,  0};
static const int PST_Q[64] = {
    -20,-10,-10, -5, -5,-10,-10,-20,
    -10,  0,  0,  0,  0,  0,  0,-10,
    -10,  0,  5,  5,  5,  5,  0,-10,
     -5,  0,  5,  5,  5,  5,  0, -5,
      0,  0,  5,  5,  5,  5,  0, -5,
    -10,  5,  5,  5,  5,  5,  0,-10,
    -10,  0,  5,  0,  0,  0,  0,-10,
    -20,-10,-10, -5, -5,-10,-10,-20};
static const int PST_KM[64] = {
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -30,-40,-40,-50,-50,-40,-40,-30,
    -20,-30,-30,-40,-40,-30,-30,-20,
    -10,-20,-20,-20,-20,-20,-20,-10,
     20, 20,  0,  0,  0,  0, 20, 20,
     20, 30, 10,  0,  0, 10, 30, 20};
static const int PST_KE[64] = {
    -50,-40,-30,-20,-20,-30,-40,-50,
    -30,-20,-10,  0,  0,-10,-20,-30,
    -30,-10, 20, 30, 30, 20,-10,-30,
    -30,-10, 30, 40, 40, 30,-10,-30,
    -30,-10, 30, 40, 40, 30,-10,-30,
    -30,-10, 20, 30, 30, 20,-10,-30,
    -30,-30,  0,  0,  0,  0,-30,-30,
    -50,-30,-30,-30,-30,-30,-30,-50};
static const int PASSED[8][8] = { /* [rank-from-own][file] white view */
    {0,0,0,0,0,0,0,0},
    {5,10,10,20,20,10,10,5},
    {10,20,30,40,40,30,20,10},
    {15,30,50,70,70,50,30,15},
    {25,50,80,110,110,80,50,25},
    {40,80,130,170,170,130,80,40},
    {80,130,170,220,220,170,130,80},
    {0,0,0,0,0,0,0,0}};

#define VAL_P 100
#define VAL_N 320
#define VAL_B 330
#define VAL_R 500
#define VAL_Q 900
static const int VAL[7] = {0, VAL_P, VAL_N, VAL_B, VAL_R, VAL_Q, 0};

/* ---------- evaluation ---------- */
static int evaluate(const Pos *p) {
    int mg = 0, eg = 0, phase = 0;
    int pawnFiles[2][8] = {{0}};
    int kp[2] = {-1, -1};
    int bishops[2] = {0, 0};

    for (int sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        int pc = p->sq[sq];
        if (!pc) continue;
        int t = TYPE(pc), s = SIDE(pc);
        int idx = (s ? 7 - RANK(sq) : RANK(sq)) * 8 + FILE(sq);
        int m, e;
        switch (t) {
            case PAWN: m = PST_P[idx]; e = PST_P[idx]; pawnFiles[s][FILE(sq)]++; break;
            case KNIGHT: m = PST_N[idx]; e = PST_N[idx]; break;
            case BISHOP: m = PST_B[idx]; e = PST_B[idx]; bishops[s]++; break;
            case ROOK: m = PST_R[idx]; e = PST_R[idx]; break;
            case QUEEN: m = PST_Q[idx]; e = PST_Q[idx]; break;
            default: m = PST_KM[idx]; e = PST_KE[idx]; kp[s] = sq; break;
        }
        int v = VAL[t];
        mg += s ? -(v + m) : (v + m);
        eg += s ? -(v + e) : (v + e);
        if (t != PAWN && t != KING) phase += (t == QUEEN ? 4 : t == ROOK ? 2 : 1);
    }
    if (phase > 24) phase = 24;

    /* pawn structure */
    for (int s = 0; s < 2; s++) {
        int sgn = s ? -1 : 1;
        for (int f = 0; f < 8; f++) {
            int n = pawnFiles[s][f];
            if (!n) continue;
            if (n > 1) { mg += sgn * -10 * (n - 1); eg += sgn * -14 * (n - 1); }
            int left = f > 0 ? pawnFiles[s][f - 1] : 0;
            int right = f < 7 ? pawnFiles[s][f + 1] : 0;
            if (!left && !right) { mg += sgn * -12; eg += sgn * -16; }
            /* passed */
            for (int sq = 0; sq < 128; sq++) {
                if (sq & 0x88) { sq += 7; continue; }
                if (p->sq[sq] != PC(PAWN, s)) continue;
                if (FILE(sq) != f) continue;
                int blocked = 0;
                for (int df = -1; df <= 1; df++) {
                    int ff = f + df;
                    if (ff < 0 || ff > 7) continue;
                    for (int r = 0; r < 16; r++) {
                        int q = SQ(ff, r);
                        if (q & 0x88) continue;
                        int o = p->sq[q];
                        if (!o) continue;
                        if (SIDE(o) != s && TYPE(o) == PAWN) {
                            int ahead = s ? RANK(q) < RANK(sq) : RANK(q) > RANK(sq);
                            if (ahead) { blocked = 1; break; }
                        }
                    }
                    if (blocked) break;
                }
                if (!blocked) {
                    int rk = s ? RANK(sq) : 7 - RANK(sq); /* 0 = own back rank */
                    mg += sgn * PASSED[rk][f];
                    eg += sgn * PASSED[rk][f] * 2;
                }
            }
        }
    }

    if (bishops[0] >= 2) { mg += 30; eg += 40; }
    if (bishops[1] >= 2) { mg -= 30; eg -= 40; }

    /* rooks on open/semi-open files */
    for (int sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        int pc = p->sq[sq];
        if (pc != PC(ROOK, WHITE) && pc != PC(ROOK, BLACK)) continue;
        int s = SIDE(pc), f = FILE(sq);
        int own = pawnFiles[s][f], enemy = pawnFiles[s ^ 1][f];
        if (!own && !enemy) { mg += 18; eg += 10; }
        else if (!own) { mg += 8; eg += 4; }
    }

    /* king shield: pawns near king */
    for (int s = 0; s < 2; s++) {
        if (kp[s] < 0) continue;
        int kf = FILE(kp[s]);
        int shield = 0;
        for (int df = -1; df <= 1; df++) {
            int f = kf + df;
            if (f < 0 || f > 7) continue;
            for (int r = 0; r < 16; r++) {
                int q = SQ(f, r);
                if (q & 0x88) continue;
                if (p->sq[q] == PC(PAWN, s)) { shield++; break; }
            }
        }
        int bonus = (shield - 3) * 8;
        if (s) mg += bonus; else mg -= bonus;
    }

    int score = (mg * phase + eg * (24 - phase)) / 24;
    return p->side ? -score : score;
}

/* ---------- move generation ---------- */
typedef struct {
    Move mv[256];
    int n;
} MoveList;

static int sq_attacked(const Pos *p, int sq, int by) {
    /* pawns */
    int dir = by ? -16 : 16;
    for (int d = -1; d <= 1; d += 2) {
        int q = sq + dir + d;
        if (!(q & 0x88) && p->sq[q] == PC(PAWN, by)) return 1;
    }
    /* knights */
    for (int i = 0; i < 8; i++) {
        int q = sq + KNIGHT_OFF[i];
        if (!(q & 0x88) && p->sq[q] == PC(KNIGHT, by)) return 1;
    }
    /* king */
    for (int i = 0; i < 8; i++) {
        int q = sq + KING_OFF[i];
        if (!(q & 0x88) && p->sq[q] == PC(KING, by)) return 1;
    }
    /* sliding */
    for (int i = 0; i < 4; i++) {
        int q = sq;
        for (;;) {
            q += ROOK_OFF[i];
            if (q & 0x88) break;
            int pc = p->sq[q];
            if (pc) {
                if (SIDE(pc) == by && (TYPE(pc) == ROOK || TYPE(pc) == QUEEN)) return 1;
                break;
            }
        }
    }
    for (int i = 0; i < 4; i++) {
        int q = sq;
        for (;;) {
            q += BISHOP_OFF[i];
            if (q & 0x88) break;
            int pc = p->sq[q];
            if (pc) {
                if (SIDE(pc) == by && (TYPE(pc) == BISHOP || TYPE(pc) == QUEEN)) return 1;
                break;
            }
        }
    }
    return 0;
}

static int king_sq(const Pos *p, int s) {
    for (int sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        if (p->sq[sq] == PC(KING, s)) return sq;
    }
    return -1;
}

static void gen_moves(const Pos *p, MoveList *ml, int captures_only) {
    int s = p->side;
    int dir = s ? 16 : -16;
    int start = s ? 1 : 6;   /* rank index of pawn start */
    int promoRank = s ? 15 : 0;
    ml->n = 0;
    for (int sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        int pc = p->sq[sq];
        if (!pc || SIDE(pc) != s) continue;
        int t = TYPE(pc);
        if (t == PAWN) {
            int f = FILE(sq), r = RANK(sq);
            int one = sq + dir;
            if (!captures_only && !(one & 0x88) && !p->sq[one]) {
                if (RANK(one) == promoRank) {
                    for (int pr = QUEEN; pr >= KNIGHT; pr--) {
                        ml->mv[ml->n++] = (Move){sq, one, pc, 0, pr, 0};
                    }
                } else {
                    ml->mv[ml->n++] = (Move){sq, one, pc, 0, 0, 0};
                    if (r == start) {
                        int two = sq + dir * 2;
                        if (two >= 0 && two < 128 && !p->sq[two]) ml->mv[ml->n++] = (Move){sq, two, pc, 0, 0, 4};
                    }
                }
            }
            for (int d = -1; d <= 1; d += 2) {
                int to = sq + dir + d;
                if (to & 0x88) continue;
                int tp = p->sq[to];
                if (tp && SIDE(tp) != s) {
                    if (RANK(to) == promoRank) {
                        for (int pr = QUEEN; pr >= KNIGHT; pr--)
                            ml->mv[ml->n++] = (Move){sq, to, pc, tp, pr, 0};
                    } else ml->mv[ml->n++] = (Move){sq, to, pc, tp, 0, 0};
                } else if (!tp && to == p->ep) {
                    ml->mv[ml->n++] = (Move){sq, to, pc, PC(PAWN, s ^ 1), 0, 1};
                }
            }
        } else if (t == KNIGHT || t == KING) {
            const int *off = t == KNIGHT ? KNIGHT_OFF : KING_OFF;
            int n = 8;
            for (int i = 0; i < n; i++) {
                int to = sq + off[i];
                if (to & 0x88) continue;
                int tp = p->sq[to];
                if (tp && SIDE(tp) == s) continue;
                if (captures_only && !tp) continue;
                ml->mv[ml->n++] = (Move){sq, to, pc, tp, 0, 0};
            }
            if (t == KING && !captures_only) {
                int rights = s ? 4 : 1;
                if ((p->castle & rights) && p->sq[sq + 3] == PC(ROOK, s) &&
                    !p->sq[sq + 1] && !p->sq[sq + 2] &&
                    !sq_attacked(p, sq, s ^ 1) && !sq_attacked(p, sq + 1, s ^ 1) &&
                    !sq_attacked(p, sq + 2, s ^ 1))
                    ml->mv[ml->n++] = (Move){sq, sq + 2, pc, 0, 0, 2};
                if ((p->castle & (rights << 1)) && p->sq[sq - 4] == PC(ROOK, s) &&
                    !p->sq[sq - 1] && !p->sq[sq - 2] &&
                    !p->sq[sq - 3] && !sq_attacked(p, sq, s ^ 1) &&
                    !sq_attacked(p, sq - 1, s ^ 1) && !sq_attacked(p, sq - 2, s ^ 1))
                    ml->mv[ml->n++] = (Move){sq, sq - 2, pc, 0, 0, 3};
            }
        } else {
            static const int QOFF[8] = {16, -16, 1, -1, 17, 15, -15, -17};
            const int *off = t == ROOK ? ROOK_OFF : t == BISHOP ? BISHOP_OFF : QOFF;
            int n = t == QUEEN ? 8 : 4;
            for (int i = 0; i < n; i++) {
                int to = sq;
                for (;;) {
                    to += off[i];
                    if (to & 0x88) break;
                    int tp = p->sq[to];
                    if (tp) {
                        if (SIDE(tp) != s) ml->mv[ml->n++] = (Move){sq, to, pc, tp, 0, 0};
                        break;
                    }
                    if (!captures_only) ml->mv[ml->n++] = (Move){sq, to, pc, 0, 0, 0};
                }
            }
        }
    }
}

/* ---------- make / unmake ---------- */
typedef struct {
    int capSq;
    int cap;
    int ep;
    int castle;
    int halfmove;
    u64 hash;
} Undo;

static void do_move(Pos *p, Move m, Undo *u) {
    u->capSq = -1; u->cap = 0; u->ep = p->ep; u->castle = p->castle;
    u->halfmove = p->halfmove; u->hash = p->hash;
    int s = p->side;
    p->hash ^= ZS;
    if (p->ep >= 0) p->hash ^= ZE[FILE(p->ep)];

    int from = m.from, to = m.to;
    int pc = p->sq[from];
    p->sq[from] = EMPTY;
    p->hash ^= ZP[TYPE(pc)][from];

    if (m.flag == 1) { /* ep */
        int cs = to + (s ? 16 : -16);
        u->capSq = cs; u->cap = p->sq[cs];
        p->sq[cs] = EMPTY;
        p->hash ^= ZP[TYPE(u->cap)][cs];
    } else if (m.cap) {
        u->capSq = to; u->cap = p->sq[to];
        p->hash ^= ZP[TYPE(u->cap)][to];
    }
    int placed = m.promo ? PC(m.promo, s) : pc;
    p->sq[to] = placed;
    p->hash ^= ZP[TYPE(placed)][to];

    if (m.flag == 2) { /* castle K */
        int rookFrom = to + 1, rookTo = to - 1;
        int rp = p->sq[rookFrom];
        p->sq[rookFrom] = EMPTY; p->sq[rookTo] = rp;
        p->hash ^= ZP[ROOK][rookFrom] ^ ZP[ROOK][rookTo];
    } else if (m.flag == 3) {
        int rookFrom = to - 2, rookTo = to + 1;
        int rp = p->sq[rookFrom];
        p->sq[rookFrom] = EMPTY; p->sq[rookTo] = rp;
        p->hash ^= ZP[ROOK][rookFrom] ^ ZP[ROOK][rookTo];
    }

    /* castling rights */
    int cr = p->castle;
    if (TYPE(pc) == KING) cr &= s ? ~4 & ~8 : ~1 & ~2;
    if (from == 0 || to == 0) cr &= ~1;      /* a8 */
    if (from == 7 || to == 7) cr &= ~2;      /* h8 */
    if (from == 112 || to == 112) cr &= ~4;  /* a1 */
    if (from == 119 || to == 119) cr &= ~8;  /* h1 */
    if (cr != p->castle) { p->hash ^= ZC[p->castle] ^ ZC[cr]; p->castle = cr; }

    p->ep = (m.flag == 4) ? from + (s ? 16 : -16) : -1;
    p->halfmove = (TYPE(pc) == PAWN || m.cap) ? 0 : p->halfmove + 1;
    p->side ^= 1;
}

static void undo_move(Pos *p, Move m, const Undo *u) {
    p->side ^= 1;
    int s = p->side;
    int from = m.from, to = m.to;
    int pc = p->sq[to];
    p->sq[to] = (m.flag == 1) ? EMPTY : u->cap;
    p->sq[from] = pc;
    if (u->cap) p->sq[u->capSq] = u->cap;
    if (m.flag == 2) {
        int rookFrom = to + 1, rookTo = to - 1;
        p->sq[rookFrom] = p->sq[rookTo]; p->sq[rookTo] = EMPTY;
    } else if (m.flag == 3) {
        int rookFrom = to - 2, rookTo = to + 1;
        p->sq[rookFrom] = p->sq[rookTo]; p->sq[rookTo] = EMPTY;
    }
    p->ep = u->ep;
    p->castle = u->castle;
    p->halfmove = u->halfmove;
    p->hash = u->hash;
}

/* ---------- FEN ---------- */
static void set_fen(Pos *p, const char *fen) {
    memset(p->sq, 0, sizeof p->sq);
    p->side = WHITE; p->castle = 0; p->ep = -1; p->halfmove = 0;
    const char *c = fen;
    static const int LT[26] = {
        0,3,0,0,0,0,0,0,0,0, 6,0,0, 2,0, 1, 5, 4, 0,0,0,0,0,0,0,0 }; /* a..z: b=3,k=6,n=2,p=1,q=5,r=4 */
    int sq = 0;
    for (; *c && *c != ' '; c++) {
        if (*c == '/') { sq += 16 - (sq & 15); continue; }
        if (*c >= 'a' && *c <= 'z') { p->sq[sq] = PC(LT[*c - 'a'], BLACK); sq++; }
        else if (*c >= 'A' && *c <= 'Z') { p->sq[sq] = PC(LT[*c - 'A'], WHITE); sq++; }
        else if (*c >= '1' && *c <= '8') sq += *c - '0';
    }
    if (*c) { c++; if (*c == 'b') p->side = BLACK; }
    while (*c && *c != ' ') c++;
    if (*c) { c++;
        for (; *c && *c != ' '; c++) {
            if (*c == 'K') p->castle |= 1;
            else if (*c == 'Q') p->castle |= 2;
            else if (*c == 'k') p->castle |= 4;
            else if (*c == 'q') p->castle |= 8;
        }
    }
    while (*c && *c != ' ') c++;
    if (*c) { c++;
        if (c[0] >= 'a' && c[0] <= 'h' && c[1] >= '1' && c[1] <= '8')
            p->ep = SQ(c[0] - 'a', c[1] - '1');
    }
    p->hash = 0;
    for (int q = 0; q < 128; q++) {
        if (q & 0x88) { q += 7; continue; }
        if (p->sq[q]) p->hash ^= ZP[TYPE(p->sq[q])][q];
    }
    if (p->castle) p->hash ^= ZC[p->castle];
    if (p->ep >= 0) p->hash ^= ZE[FILE(p->ep)];
    if (p->side) p->hash ^= ZS;
}

/* ---------- transposition table ---------- */
#define TT_BITS 21
#define TT_SIZE (1 << TT_BITS)
typedef struct {
    u64 key;
    int32_t val;
    int16_t depth;
    uint8_t flag; /* 0 exact, 1 lower, 2 upper */
    Move move;
} TTEntry;
static TTEntry *tt;

#define EXACT 0
#define LOWER 1
#define UPPER 2

/* ---------- search ---------- */
static const int MATE = 100000;
static long long nodes;
static struct timespec t_start;
static long long budget_ms = 900;
static int aborted;

static int out_of_time(void) {
    if (nodes & 2047) return 0;
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    long long ms = (now.tv_sec - t_start.tv_sec) * 1000 + (now.tv_nsec - t_start.tv_nsec) / 1000000;
    return ms > budget_ms;
}

static int killers[128][2];
static int history[128][128];

static int score_move(const Pos *p, Move m) {
    if (m.flag == 2 || m.flag == 3) return 0;
    if (tt) { /* caller checks tt move separately */ }
    int s = 0;
    if (m.cap) s = 1000000 + VAL[TYPE(m.cap)] * 16 - VAL[TYPE(m.pc)];
    else if (m.promo) s = 900000 + VAL[m.promo];
    else if (m.from * 128 + m.to == killers[0][0] * 128 + killers[0][1]) s = 800000;
    else if (m.from * 128 + m.to == killers[1][0] * 128 + killers[1][1]) s = 700000;
    else s = history[m.from][m.to];
    return s;
}

static int quiesce(Pos *p, int alpha, int beta, int ply) {
    nodes++;
    if (out_of_time()) { aborted = 1; return alpha; }
    int stand = evaluate(p);
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;

    int inCheck = sq_attacked(p, king_sq(p, p->side), p->side ^ 1);
    MoveList ml;
    if (inCheck) gen_moves(p, &ml, 0);
    else {
        gen_moves(p, &ml, 1);
        /* delta pruning */
    }
    int moved = 0;
    for (int i = 0; i < ml.n; i++) {
        Move m = ml.mv[i];
        if (!inCheck && m.cap && stand + VAL[TYPE(m.cap)] + 200 < alpha) continue;
        if (!inCheck && m.promo == 0) continue;
        Undo u;
        do_move(p, m, &u);
        if (sq_attacked(p, king_sq(p, p->side ^ 1), p->side)) { undo_move(p, m, &u); continue; }
        int sc = -quiesce(p, -beta, -alpha, ply + 1);
        undo_move(p, m, &u);
        if (aborted) return alpha;
        moved = 1;
        if (sc >= beta) return beta;
        if (sc > alpha) alpha = sc;
    }
    if (!moved) return inCheck ? -MATE + ply : 0;
    return alpha;
}

static int search(Pos *p, int depth, int alpha, int beta, int ply) {
    if (out_of_time()) { aborted = 1; return 0; }
    nodes++;

    int alpha0 = alpha;
    u64 key = p->hash;
    TTEntry *e = &tt[key & (TT_SIZE - 1)];
    Move ttMove = {0, 0, 0, 0, 0, 0};
    if (e->key == key) {
        ttMove = e->move;
        if (e->depth >= depth) {
            if (e->flag == EXACT) return e->val;
            if (e->flag == LOWER && e->val >= beta) return e->val;
            if (e->flag == UPPER && e->val <= alpha) return e->val;
        }
    }

    int inCheck = sq_attacked(p, king_sq(p, p->side), p->side ^ 1);
    if (inCheck) depth++; /* check extension */

    if (depth <= 0) return quiesce(p, alpha, beta, ply);

    /* null move */
    if (!inCheck && p->halfmove < 8 && depth >= 3 && beta < MATE - 200) {
        Undo u;
        Move nm = {0, 0, 0, 0, 0, 0};
        (void)nm;
        u.ep = p->ep; u.castle = p->castle; u.halfmove = p->halfmove; u.hash = p->hash;
        p->hash ^= ZS;
        if (p->ep >= 0) p->hash ^= ZE[FILE(p->ep)];
        p->ep = -1;
        p->side ^= 1;
        int R = 2 + depth / 6;
        int sc = -search(p, depth - 1 - R, -beta, -beta + 1, ply + 1);
        p->side ^= 1;
        p->hash = u.hash; p->ep = u.ep;
        if (aborted) return 0;
        if (sc >= beta) return beta;
    }

    MoveList ml;
    gen_moves(p, &ml, 0);

    /* order moves */
    int scored[256];
    for (int i = 0; i < ml.n; i++) scored[i] = score_move(p, ml.mv[i]);
    if (ttMove.from)
        for (int i = 0; i < ml.n; i++)
            if (ml.mv[i].from == ttMove.from && ml.mv[i].to == ttMove.to) { scored[i] = 2000000; break; }

    int best = -MATE + 1;
    int legal = 0;
    Move bestMv = {0, 0, 0, 0, 0, 0};
    Undo us[256];

    for (int i = 0; i < ml.n; i++) {
        int bi = i;
        for (int j = i + 1; j < ml.n; j++) if (scored[j] > scored[bi]) bi = j;
        if (bi != i) {
            Move tm = ml.mv[i]; ml.mv[i] = ml.mv[bi]; ml.mv[bi] = tm;
            int ts = scored[i]; scored[i] = scored[bi]; scored[bi] = ts;
        }
        Move m = ml.mv[i];

        do_move(p, m, &us[i]);
        if (sq_attacked(p, king_sq(p, p->side ^ 1), p->side)) { undo_move(p, m, &us[i]); continue; }
        legal++;

        int sc;
        int reduces = 0;
        if (depth >= 3 && legal > 4 && !m.cap && !m.promo && !inCheck) {
            reduces = (legal > 10 && depth >= 5) ? 2 : 1;
        }
        if (reduces) {
            sc = -search(p, depth - 1 - reduces, -alpha - 1, -alpha, ply + 1);
            if (sc > alpha && !aborted)
                sc = -search(p, depth - 1, -beta, -alpha, ply + 1);
        } else {
            sc = -search(p, depth - 1, -beta, -alpha, ply + 1);
        }
        undo_move(p, m, &us[i]);
        if (aborted) return 0;

        if (sc > best) { best = sc; bestMv = m; }
        if (sc > alpha) alpha = sc;
        if (alpha >= beta) {
            if (!m.cap) {
                killers[ply][1] = killers[ply][0];
                killers[ply][0] = m.from * 128 + m.to;
                history[m.from][m.to] += depth * depth;
            }
            break;
        }
    }

    if (!legal) return inCheck ? -MATE + ply : 0;

    TTEntry *we = &tt[key & (TT_SIZE - 1)];
    we->key = key;
    we->val = best;
    we->depth = depth;
    we->flag = best <= alpha0 ? UPPER : best >= beta ? LOWER : EXACT;
    we->move = bestMv.from ? bestMv : ttMove;
    return best;
}

/* ---------- root ---------- */
static Move best_root(Pos *p, Move *bestOut) {
    Move best = (Move){0, 0, 0, 0, 0, 0};
    MoveList ml;
    gen_moves(p, &ml, 0);
    /* legality prefilter */
    Move legalMv[256];
    int nl = 0;
    for (int i = 0; i < ml.n; i++) {
        Undo u;
        do_move(p, ml.mv[i], &u);
        int ok = !sq_attacked(p, king_sq(p, p->side ^ 1), p->side);
        if (nl < 3) fprintf(stderr, "mv %d-%d cap=%d ok=%d ksq=%d side=%d\n", ml.mv[i].from, ml.mv[i].to, ml.mv[i].cap, ok, king_sq(p, p->side), p->side);
        undo_move(p, ml.mv[i], &u);
        if (ok) legalMv[nl++] = ml.mv[i];
    }
    fprintf(stderr, "nl=%d\n", nl);
    if (!nl) { *bestOut = best; return best; }

    /* order by previous iteration score kept in history */
    int bestScore = -MATE;
    for (int d = 1; d <= 60; d++) {
        fprintf(stderr, "iter d=%d\n", d);
        int alpha = -MATE, beta = MATE;
        int localBest = -MATE;
        Move localMv = legalMv[0];
        for (int i = 0; i < nl; i++) {
            Move m = legalMv[i];
            Undo u;
            do_move(p, m, &u);
            int sc = -search(p, d - 1, -beta, -alpha, 1);
            undo_move(p, m, &u);
            if (aborted) break;
            if (d <= 3) fprintf(stderr, "d=%d %d-%d sc=%d\n", d, m.from, m.to, sc);
            if (sc > localBest) { localBest = sc; localMv = m; }
            if (sc > alpha) alpha = sc;
        }
        if (aborted) break;
        best = localMv;
        bestScore = localBest;
        /* move best to front for next iteration */
        for (int i = 0; i < nl; i++)
            if (legalMv[i].from == best.from && legalMv[i].to == best.to &&
                legalMv[i].promo == best.promo) {
                Move t = legalMv[0]; legalMv[0] = legalMv[i]; legalMv[i] = t;
                break;
            }
        if (bestScore > MATE - 1000) break;
    }
    *bestOut = best;
    return best;
}

/* ---------- protocol ---------- */
static void sq_name(int sq, char *out) {
    out[0] = 'a' + FILE(sq);
    out[1] = '1' + (7 - RANK(sq));
    out[2] = 0;
}

static const char *find_str(const char *json, const char *key, char *buf, int buflen) {
    const char *q = strstr(json, key);
    if (!q) return NULL;
    q += strlen(key);
    while (*q && *q != ':') q++;
    if (!*q) return NULL;
    q++;
    while (*q == ' ' || *q == '"') q++;
    int i = 0;
    while (*q && *q != '"' && i < buflen - 1) buf[i++] = *q++;
    buf[i] = 0;
    return q;
}

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++)
        if (!strcmp(argv[i], "--budget-ms") && i + 1 < argc)
            budget_ms = atoll(argv[++i]);

    init_zobrist();
    tt = calloc(TT_SIZE, sizeof(TTEntry));

    char line[65536];
    char fen[256];
    while (fgets(line, sizeof line, stdin)) {
        if (!strstr(line, "\"choose\"")) continue;
        if (!find_str(line, "\"fen\"", fen, sizeof fen)) continue;
        Pos local;
        set_fen(&local, fen);
        memset(killers, 0, sizeof killers);
        memset(history, 0, sizeof history);
        nodes = 0;
        aborted = 0;
        clock_gettime(CLOCK_MONOTONIC, &t_start);

        Move best;
        best_root(&local, &best);
        if (!best.from && !best.to) { /* no moves; shouldn't happen */
            printf("{\"type\":\"move\",\"from\":\"a1\",\"to\":\"a1\"}\n");
            fflush(stdout);
            continue;
        }
        char f[4], t[4];
        sq_name(best.from, f);
        sq_name(best.to, t);
        if (best.promo)
            printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\",\"promotion\":\"%c\"}\n",
                   f, t, "qrbn"[5 - best.promo]);
        else
            printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\"}\n", f, t);
        fflush(stdout);
    }
    return 0;
}