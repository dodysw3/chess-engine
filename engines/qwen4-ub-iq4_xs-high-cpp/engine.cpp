// qwen4-ub-iq4_xs-high-cpp — C++ chess engine
// Negamax + alpha-beta, iterative deepening, TT, null-move, LMR, quiescence,
// tapered PST eval with pawn structure / king safety / mobility.
// Wire protocol: JSON-lines on stdin/stdout (see ENGINES.md).
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <cstdlib>
#include <string>
#include <vector>
#include <chrono>
#include <algorithm>
#include <iostream>

using namespace std;
using Clock = chrono::steady_clock;

static const int INF = 1000000;
static const int MAXPLY = 512;

// ---------- board ----------
// sq 0=a8 .. 63=h1; file = sq&7, rank row = sq>>3 (0 = 8th rank)
// pieces stored as chars: 'P','N','B','R','Q','K' white upper; lowercase black; 0 empty
static int8_t board[64];
static int side;              // 0 white, 1 black
static int epSq;              // en-passant target sq or -1
static int castling;          // bits: 1 WK, 2 WQ, 4 BK, 8 BQ
static uint64_t hashKey;

// zobrist
static uint64_t ZP[64][13], ZE[64], ZS, ZC[16];
static int PIDX[128];
static uint64_t splitmix64(uint64_t &x) {
    uint64_t z = (x += 0x9E3779B97F4A7C15ULL);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
}
static void initZobrist() {
    uint64_t s = 0x123456789ABCDEULL;
    memset(PIDX, 0, sizeof(PIDX));
    const char *pcs = "PNBRQK";
    for (int i = 0; i < 6; i++) { PIDX[(int)pcs[i]] = i + 1; PIDX[(int)(pcs[i] + 32)] = i + 7; }
    for (int i = 0; i < 64; i++)
        for (int j = 0; j < 13; j++) ZP[i][j] = splitmix64(s);
    for (int i = 0; i < 64; i++) ZE[i] = splitmix64(s);
    ZS = splitmix64(s);
    for (int i = 0; i < 16; i++) ZC[i] = splitmix64(s);
}
static inline int pidx(int8_t p) { return PIDX[(uint8_t)p]; }

// ---------- moves ----------
struct Move { int from, to, promo, flag; }; // flag: 0 norm,1 ep,2 castleK,3 castleQ,4 dbl,5 promo,6 promoCap
static const int F_EP = 1, F_CK = 2, F_CQ = 3, F_DBL = 4;

struct Undo { int8_t cap; int castling; int ep; uint64_t hash; };
static Undo undoStack[MAXPLY];
static int qsortDummy;

static inline int sqName(int sq) { return sq; }
static void sqToStr(int sq, char *out) {
    out[0] = 'a' + (sq & 7);
    out[1] = '1' + (7 - (sq >> 3));
    out[2] = 0;
}

// ---------- attack detection ----------
static bool attacked(int sq, int byWhite) {
    int r = sq >> 3, f = sq & 7;
    // pawns
    int pr = byWhite ? r + 1 : r - 1;
    if (pr >= 0 && pr < 8) {
        int8_t p = byWhite ? 'P' : 'p';
        if (f > 0 && board[pr * 8 + f - 1] == p) return true;
        if (f < 7 && board[pr * 8 + f + 1] == p) return true;
    }
    // knights
    static const int kd[8][2] = {{-2,-1},{-2,1},{-1,-2},{-1,2},{1,-2},{1,2},{2,-1},{2,1}};
    int8_t n = byWhite ? 'N' : 'n';
    for (auto &d : kd) {
        int rr = r + d[0], ff = f + d[1];
        if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && board[rr * 8 + ff] == n) return true;
    }
    // king
    int8_t k = byWhite ? 'K' : 'k';
    for (int dr = -1; dr <= 1; dr++) for (int df = -1; df <= 1; df++) {
        if (!dr && !df) continue;
        int rr = r + dr, ff = f + df;
        if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && board[rr * 8 + ff] == k) return true;
    }
    // sliders
    static const int rd[4][2] = {{1,0},{-1,0},{0,1},{0,-1}};
    static const int bd[4][2] = {{1,1},{1,-1},{-1,1},{-1,-1}};
    int8_t rq = byWhite ? 'R' : 'r', bq = byWhite ? 'B' : 'b', qq = byWhite ? 'Q' : 'q';
    for (auto &d : rd) {
        int rr = r + d[0], ff = f + d[1];
        while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
            int8_t p = board[rr * 8 + ff];
            if (p) { if (p == rq || p == qq) return true; break; }
            rr += d[0]; ff += d[1];
        }
    }
    for (auto &d : bd) {
        int rr = r + d[0], ff = f + d[1];
        while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
            int8_t p = board[rr * 8 + ff];
            if (p) { if (p == bq || p == qq) return true; break; }
            rr += d[0]; ff += d[1];
        }
    }
    return false;
}

static inline int kingSq(int white) {
    int8_t k = white ? 'K' : 'k';
    for (int i = 0; i < 64; i++) if (board[i] == k) return i;
    return -1;
}

// ---------- move generation ----------
static vector<Move> moves;
static inline void push(int a, int b, int promo, int flag) { moves.push_back({a, b, promo, flag}); }

static void genMoves() {
    moves.clear();
    int8_t me = side ? 'a' - 32 : 'A'; // base for white 'A'..'K'? use explicit below
    (void)me;
    int dir = side ? 8 : -8;
    int startRow = side ? 1 : 6;
    int promoRow = side ? 7 : 0;
    for (int sq = 0; sq < 64; sq++) {
        int8_t p = board[sq];
        if (!p) continue;
        if ((p >= 'a') != (bool)side) continue;
        char u = side ? p - 32 : p; // uppercase letter
        int r = sq >> 3, f = sq & 7;
        switch (u) {
        case 'P': {
            int one = sq + dir;
            if (!board[one]) {
                if (one >> 3 == promoRow) { push(sq, one, 'Q', 5); push(sq, one, 'R', 5); push(sq, one, 'B', 5); push(sq, one, 'N', 5); }
                else {
                    push(sq, one, 0, 0);
                    if (r == startRow && !board[sq + 2 * dir]) push(sq, sq + 2 * dir, 0, F_DBL);
                }
            }
            for (int df = -1; df <= 1; df += 2) {
                int ff = f + df;
                if (ff < 0 || ff > 7) continue;
                int t = one + df;
                int8_t tp = board[t];
                if (tp && ((tp >= 'A' && tp <= 'Z') ? side == 1 : side == 0)) {
                    if (t >> 3 == promoRow) { push(sq, t, 'Q', 6); push(sq, t, 'R', 6); push(sq, t, 'B', 6); push(sq, t, 'N', 6); }
                    else push(sq, t, 0, 0);
                } else if (t == epSq) push(sq, t, 0, F_EP);
            }
            break;
        }
        case 'N': {
            static const int kd[8][2] = {{-2,-1},{-2,1},{-1,-2},{-1,2},{1,-2},{1,2},{2,-1},{2,1}};
            for (auto &d : kd) {
                int rr = r + d[0], ff = f + d[1];
                if (rr < 0 || rr > 7 || ff < 0 || ff > 7) continue;
                int t = rr * 8 + ff;
                if (!board[t] || ((board[t] >= 'A' && board[t] <= 'Z') ? side == 1 : side == 0)) push(sq, t, 0, 0);
            }
            break;
        }
        case 'B': case 'R': case 'Q': {
            static const int dirs[8][2] = {{1,0},{-1,0},{0,1},{0,-1},{1,1},{1,-1},{-1,1},{-1,-1}};
            int nD = (u == 'B') ? 4 : (u == 'R') ? 4 : 8;
            if (u == 'B') { // diagonals only: reorder
                static const int bd[4][2] = {{1,1},{1,-1},{-1,1},{-1,-1}};
                for (auto &d : bd) {
                    int rr = r + d[0], ff = f + d[1];
                    while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
                        int t = rr * 8 + ff;
                        if (!board[t]) push(sq, t, 0, 0);
                        else { if ((board[t] >= 'A' && board[t] <= 'Z') ? side == 1 : side == 0) push(sq, t, 0, 0); break; }
                        rr += d[0]; ff += d[1];
                    }
                }
                break;
            }
            for (int i = 0; i < nD; i++) {
                int rr = r + dirs[i][0], ff = f + dirs[i][1];
                while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
                    int t = rr * 8 + ff;
                    if (!board[t]) push(sq, t, 0, 0);
                    else { if ((board[t] >= 'A' && board[t] <= 'Z') ? side == 1 : side == 0) push(sq, t, 0, 0); break; }
                    rr += dirs[i][0]; ff += dirs[i][1];
                }
            }
            break;
        }
        case 'K': {
            for (int dr = -1; dr <= 1; dr++) for (int df = -1; df <= 1; df++) {
                if (!dr && !df) continue;
                int rr = r + dr, ff = f + df;
                if (rr < 0 || rr > 7 || ff < 0 || ff > 7) continue;
                int t = rr * 8 + ff;
                if (!board[t] || ((board[t] >= 'A' && board[t] <= 'Z') ? side == 1 : side == 0)) push(sq, t, 0, 0);
            }
            // castling
            int kr = side ? 4 : 60; // e8 / e1
            if (sq == kr) {
                int opp = side ^ 1;
                if (side == 0) {
                    if ((castling & 1) && !board[61] && !board[62] && !attacked(60, opp == 0) && !attacked(61, opp == 0) && !attacked(62, opp == 0)) push(60, 62, 0, F_CK);
                    if ((castling & 2) && !board[59] && !board[58] && !board[57] && !attacked(60, opp == 0) && !attacked(59, opp == 0) && !attacked(58, opp == 0)) push(60, 58, 0, F_CQ);
                } else {
                    if ((castling & 4) && !board[5] && !board[6] && !attacked(4, opp == 0) && !attacked(5, opp == 0) && !attacked(6, opp == 0)) push(4, 6, 0, F_CK);
                    if ((castling & 8) && !board[3] && !board[2] && !board[1] && !attacked(4, opp == 0) && !attacked(3, opp == 0) && !attacked(2, opp == 0)) push(4, 2, 0, F_CQ);
                }
            }
            break;
        }
        }
    }
}

// ---------- make / unmake ----------
static void makeMove(const Move &m, Undo &u) {
    int8_t orig = board[m.from];
    u.cap = board[m.to];
    u.castling = castling;
    u.ep = epSq;
    u.hash = hashKey;
    hashKey ^= ZP[m.from][pidx(orig)];
    if (m.flag == F_EP) {
        int capSq = m.to + (side ? -8 : 8);
        int8_t cap = board[capSq];
        board[capSq] = 0;
        hashKey ^= ZE[capSq];
        u.cap = cap;
    } else if (board[m.to]) {
        hashKey ^= ZP[m.to][pidx(board[m.to])];
    }
    board[m.from] = 0;
    int8_t placed = orig;
    if (m.promo) placed = side ? (int8_t)(m.promo + 32) : (int8_t)m.promo;
    board[m.to] = placed;
    hashKey ^= ZP[m.to][pidx(placed)];
    if (m.flag == F_CK || m.flag == F_CQ) {
        // move rook
        if (side == 0) {
            if (m.flag == F_CK) { hashKey ^= ZP[63][pidx('R')]; board[63] = 0; board[61] = 'R'; hashKey ^= ZP[61][pidx('R')]; }
            else { hashKey ^= ZP[56][pidx('R')]; board[56] = 0; board[59] = 'R'; hashKey ^= ZP[59][pidx('R')]; }
        } else {
            if (m.flag == F_CK) { hashKey ^= ZP[7][pidx('r')]; board[7] = 0; board[5] = 'r'; hashKey ^= ZP[5][pidx('r')]; }
            else { hashKey ^= ZP[0][pidx('r')]; board[0] = 0; board[3] = 'r'; hashKey ^= ZP[3][pidx('r')]; }
        }
    }
    // castling rights
    int c = castling;
    if (orig == 'K') c &= ~1;
    if (orig == 'k') c &= ~4;
    if (m.from == 63 || m.to == 63) c &= ~1;
    if (m.from == 56 || m.to == 56) c &= ~2;
    if (m.from == 7 || m.to == 7) c &= ~4;
    if (m.from == 0 || m.to == 0) c &= ~8;
    if (c != castling) { hashKey ^= ZC[castling]; castling = c; hashKey ^= ZC[castling]; }
    // ep
    if (epSq >= 0) hashKey ^= ZE[epSq];
    epSq = (m.flag == F_DBL) ? (m.from + m.to) / 2 : -1;
    if (epSq >= 0) hashKey ^= ZE[epSq];
    // side
    side ^= 1;
    hashKey ^= ZS;
}

static void unmakeMove(const Move &m, Undo &u) {
    side ^= 1;
    hashKey ^= ZS;
    if (epSq >= 0) hashKey ^= ZE[epSq];
    epSq = u.ep;
    if (epSq >= 0) hashKey ^= ZE[epSq];
    if (castling != u.castling) { hashKey ^= ZC[castling]; castling = u.castling; hashKey ^= ZC[u.castling]; }
    int8_t orig;
    if (m.promo) orig = side ? (int8_t)('p') : (int8_t)('P');
    else orig = board[m.to];
    if (m.flag == F_CK || m.flag == F_CQ) {
        if (side == 0) {
            if (m.flag == F_CK) { board[61] = 0; board[63] = 'R'; }
            else { board[59] = 0; board[56] = 'R'; }
        } else {
            if (m.flag == F_CK) { board[5] = 0; board[7] = 'r'; }
            else { board[3] = 0; board[0] = 'r'; }
        }
    }
    board[m.from] = orig;
    if (m.flag == F_EP) {
        int capSq = m.to + (side ? -8 : 8);
        board[m.to] = 0;
        board[capSq] = u.cap;
    } else {
        board[m.to] = u.cap;
    }
}

// ---------- evaluation ----------
// PSTs indexed [sq], white perspective (row 0 = rank 8)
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

static const int VAL[13] = {0, 100, 320, 330, 500, 900, 20000,
                            100, 320, 330, 500, 900, 20000};

static int evaluate() {
    int mg = 0, eg = 0, phasePts = 0;
    int wb = 0, bb = 0;
    int pawnFilesW[8] = {0}, pawnFilesB[8] = {0};
    int8_t wp[64], bp[64];
    memset(wp, 0, 64); memset(bp, 0, 64);
    int wk = -1, bk = -1;
    for (int sq = 0; sq < 64; sq++) {
        int8_t p = board[sq];
        if (!p) continue;
        char u = p >= 'A' ? p : p - 32;
        bool white = p >= 'A';
        int v = VAL[pidx(p)];
        if (u != 'K' && u != 'P') phasePts += (u == 'Q' ? 4 : u == 'R' ? 2 : 1);
        if (u == 'P') { (white ? pawnFilesW : pawnFilesB)[sq & 7]++; if (white) wp[sq] = 1; else bp[sq] = 1; }
        if (u == 'B') { white ? wb++ : bb++; }
        if (u == 'K') { white ? wk = sq : bk = sq; }
        const int *pm = nullptr, *pe = nullptr;
        switch (u) {
        case 'P': pm = PST_P; pe = PST_P; break;
        case 'N': pm = PST_N; pe = PST_N; break;
        case 'B': pm = PST_B; pe = PST_B; break;
        case 'R': pm = PST_R; pe = PST_R; break;
        case 'Q': pm = PST_Q; pe = PST_Q; break;
        default: pm = PST_KM; pe = PST_KE; break;
        }
        int idx = white ? sq : sq ^ 56;
        if (white) { mg += v + pm[idx]; eg += v + pe[idx]; }
        else { mg -= v + pm[idx]; eg -= v + pe[idx]; }
    }
    if (phasePts > 24) phasePts = 24;
    // bishop pair
    if (wb >= 2) mg += 30, eg += 50;
    if (bb >= 2) mg -= 30, eg -= 50;
    // pawn structure
    for (int f = 0; f < 8; f++) {
        if (pawnFilesW[f] > 1) { mg -= 10 * (pawnFilesW[f] - 1); eg -= 18 * (pawnFilesW[f] - 1); }
        if (pawnFilesB[f] > 1) { mg += 10 * (pawnFilesB[f] - 1); eg += 18 * (pawnFilesB[f] - 1); }
        bool isoW = f > 0 ? pawnFilesW[f - 1] : 0, isoW2 = f < 7 ? pawnFilesW[f + 1] : 0;
        if (pawnFilesW[f] && !isoW && !isoW2) { mg -= 12; eg -= 16; }
        bool isoB = f > 0 ? pawnFilesB[f - 1] : 0, isoB2 = f < 7 ? pawnFilesB[f + 1] : 0;
        if (pawnFilesB[f] && !isoB && !isoB2) { mg += 12; eg += 16; }
    }
    // passed pawns
    static const int PASS[8] = {0, 5, 10, 20, 40, 70, 110, 0};
    for (int sq = 0; sq < 64; sq++) {
        if (wp[sq]) {
            int r = sq >> 3, f = sq & 7;
            bool blocked = false;
            for (int rr = r - 1; rr >= 0; rr--)
                for (int df = -1; df <= 1; df++) {
                    int ff = f + df;
                    if (ff < 0 || ff > 7) continue;
                    if (bp[rr * 8 + ff]) blocked = true;
                }
            if (!blocked) { mg += PASS[7 - r]; eg += PASS[7 - r] * 2; }
        }
        if (bp[sq]) {
            int r = sq >> 3, f = sq & 7;
            bool blocked = false;
            for (int rr = r + 1; rr < 8; rr++)
                for (int df = -1; df <= 1; df++) {
                    int ff = f + df;
                    if (ff < 0 || ff > 7) continue;
                    if (wp[rr * 8 + ff]) blocked = true;
                }
            if (!blocked) { mg -= PASS[r]; eg -= PASS[r] * 2; }
        }
    }
    // rooks on open/semi-open files
    for (int sq = 0; sq < 64; sq++) {
        int8_t p = board[sq];
        if (p == 'R') {
            int f = sq & 7;
            if (!pawnFilesW[f] && !pawnFilesB[f]) mg += 18, eg += 10;
            else if (!pawnFilesW[f]) mg += 9, eg += 5;
        } else if (p == 'r') {
            int f = sq & 7;
            if (!pawnFilesW[f] && !pawnFilesB[f]) mg -= 18, eg -= 10;
            else if (!pawnFilesB[f]) mg -= 9, eg -= 5;
        }
    }
    // king shield
    auto shield = [&](int k, bool white) {
        int r = k >> 3, f = k & 7;
        int dr = white ? -1 : 1;
        int miss = 0;
        for (int df = -1; df <= 1; df++) {
            int ff = f + df;
            if (ff < 0 || ff > 7) continue;
            int rr = r + dr;
            if (rr < 0 || rr > 7 || !((white ? wp : bp)[rr * 8 + ff])) miss++;
            rr = r + 2 * dr;
            if (rr >= 0 && rr <= 7 && !((white ? wp : bp)[rr * 8 + ff])) miss++;
        }
        return miss * 12;
    };
    if (wk >= 0) { int s = shield(wk, true); mg -= s; eg -= s / 2; }
    if (bk >= 0) { int s = shield(bk, false); mg += s; eg += s / 2; }
    // mobility (cheap: pseudo-move counts)
    int mobW = 0, mobB = 0;
    for (int sq = 0; sq < 64; sq++) {
        int8_t p = board[sq];
        if (!p) continue;
        char u = p >= 'A' ? p : p - 32;
        if (u == 'P' || u == 'K') continue;
        bool white = p >= 'A';
        int r = sq >> 3, f = sq & 7, cnt = 0;
        if (u == 'N') {
            static const int kd[8][2] = {{-2,-1},{-2,1},{-1,-2},{-1,2},{1,-2},{1,2},{2,-1},{2,1}};
            for (auto &d : kd) {
                int rr = r + d[0], ff = f + d[1];
                if (rr < 0 || rr > 7 || ff < 0 || ff > 7) continue;
                int8_t t = board[rr * 8 + ff];
                if (!t || (t >= 'A') != white) cnt++;
            }
        } else {
            static const int dirs[8][2] = {{1,0},{-1,0},{0,1},{0,-1},{1,1},{1,-1},{-1,1},{-1,-1}};
            int nD = (u == 'B') ? 4 : (u == 'R') ? 4 : 8;
            if (u == 'B') {
                static const int bd[4][2] = {{1,1},{1,-1},{-1,1},{-1,-1}};
                for (auto &d : bd) {
                    int rr = r + d[0], ff = f + d[1];
                    while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
                        int8_t t = board[rr * 8 + ff];
                        if (!t) cnt++; else { if ((t >= 'A') != white) cnt++; break; }
                        rr += d[0]; ff += d[1];
                    }
                }
            } else for (int i = 0; i < nD; i++) {
                int rr = r + dirs[i][0], ff = f + dirs[i][1];
                while (rr >= 0 && rr < 8 && ff >= 0 && ff < 8) {
                    int8_t t = board[rr * 8 + ff];
                    if (!t) cnt++; else { if ((t >= 'A') != white) cnt++; break; }
                    rr += dirs[i][0]; ff += dirs[i][1];
                }
            }
        }
        int w = u == 'N' ? 4 : u == 'B' ? 4 : u == 'R' ? 3 : 2;
        if (white) mobW += cnt * w; else mobB += cnt * w;
    }
    mg += (mobW - mobB) / 8;
    eg += (mobW - mobB) / 16;
    int score = (mg * (24 - phasePts) + eg * phasePts) / 24;
    return side == 0 ? score + 10 : -score - 10; // tempo
}

// ---------- search ----------
struct TTEntry { uint64_t key; int move; int score; int depth; int flag; }; // flag 0 exact,1 alpha,2 beta
static const int TTBITS = 20;
static TTEntry *tt;
static int killers[MAXPLY][2];
static int hist[64][64];
static long long nodes;
static Clock::time_point deadline;
static bool timedOut;

static inline int ttIndex(uint64_t k) { return k & ((1 << TTBITS) - 1); }

static int qsearch(int alpha, int beta, int ply) {
    if ((++nodes & 2047) == 0 && Clock::now() > deadline) { timedOut = true; return alpha; }
    int stand = evaluate();
    if (stand >= beta) return stand;
    if (stand > alpha) alpha = stand;
    genMoves();
    // captures + promos only
    vector<Move> caps;
    for (auto &m : moves)
        if (m.flag == F_EP || m.promo || board[m.to]) caps.push_back(m);
    // MVV-LVA order
    auto vval = [](const Move &m) { return board[m.to] ? VAL[pidx(board[m.to])] : (m.promo ? 800 : 0); };
    sort(caps.begin(), caps.end(), [&](const Move &a, const Move &b) { return vval(a) > vval(b); });
    for (auto &m : caps) {
        int victim = board[m.flag == F_EP ? m.to + (side ? -8 : 8) : m.to];
        if (!m.promo && victim && stand + VAL[pidx(victim)] + 150 < alpha) continue; // delta pruning
        Undo u;
        makeMove(m, u);
        int s = -qsearch(-beta, -alpha, ply + 1);
        unmakeMove(m, u);
        if (timedOut) return alpha;
        if (s >= beta) return s;
        if (s > alpha) alpha = s;
    }
    return alpha;
}

static int ab(int depth, int alpha, int beta, int ply) {
    if ((++nodes & 2047) == 0 && Clock::now() > deadline) { timedOut = true; return alpha; }
    int8_t kcur = side ? 'k' : 'K';
    int ks = -1;
    for (int i = 0; i < 64; i++) if (board[i] == kcur) { ks = i; break; }
    bool inCheck = ks >= 0 && attacked(ks, side);
    if (ply >= 100) return evaluate();
    if (inCheck && depth < 12 && ply < 50) depth++;
    if (depth <= 0) return qsearch(alpha, beta, ply);
    // TT probe
    uint64_t key = hashKey;
    TTEntry &e = tt[ttIndex(key)];
    int ttMove = -1;
    if (e.key == key && e.depth >= depth) {
        if (e.flag == 0) return e.score;
        if (e.flag == 1 && e.score <= alpha) return alpha;
        if (e.flag == 2 && e.score >= beta) return beta;
    }
    if (e.key == key) ttMove = e.move;
    // null move
    if (depth >= 3 && !inCheck) {
        int R = 2 + depth / 6;
        Undo u; u.hash = hashKey; u.castling = castling; u.ep = epSq; u.cap = 0;
        side ^= 1; hashKey ^= ZS;
        int epSave = epSq; epSq = -1; if (epSave >= 0) hashKey ^= ZE[epSave];
        int s = -ab(depth - 1 - R, -beta, -beta + 1, ply + 1);
        side ^= 1; hashKey ^= ZS;
        epSq = epSave; if (epSave >= 0) hashKey ^= ZE[epSave];
        if (timedOut) return alpha;
        if (s >= beta) return beta;
    }
    genMoves();
    // order: tt move, captures MVV-LVA, killers, history
    vector<Move> ms = moves; // local copy: qsearch refills global moves
    int n = ms.size();
    vector<int> ord(n);
    for (int i = 0; i < n; i++) ord[i] = i;
    auto score = [&](int i) {
        const Move &m = ms[i];
        int sc = 0;
        int kp = ply < MAXPLY ? ply : MAXPLY - 1;
        if (ttMove >= 0 && m.from == (ttMove >> 12) && m.to == ((ttMove >> 6) & 63)) sc = 100000;
        else if (board[m.to] || m.flag == F_EP) sc = 10000 + VAL[pidx(board[m.flag == F_EP ? m.to + (side ? -8 : 8) : m.to])] * 8 - VAL[pidx(board[m.from])];
        else if (m.promo) sc = 9000 + m.promo;
        else if (killers[kp][0] == (m.from << 6 | m.to)) sc = 8000;
        else if (killers[kp][1] == (m.from << 6 | m.to)) sc = 7900;
        else sc = hist[m.from][m.to];
        return sc;
    };
    sort(ord.begin(), ord.end(), [&](int a, int b) { return score(a) > score(b); });
    int best = -INF, bestMove = -1;
    int alphaOrig = alpha;
    int legal = 0;
    for (int oi = 0; oi < n; oi++) {
        Move m = ms[ord[oi]];
        Undo u;
        makeMove(m, u);
        // legality: the side that moved (now side^1) must not be in check
        {
            int8_t k = side ? 'K' : 'k'; // side flipped: mover is side^1
            int ks = -1;
            for (int i = 0; i < 64; i++) if (board[i] == k) { ks = i; break; }
            if (ks >= 0 && attacked(ks, side == 0)) { unmakeMove(m, u); continue; }
        }
        legal++;
        int s;
        int ext = 0;
        if (legal == 1) ext = 0;
        else if (depth >= 3 && oi >= 4 && !board[m.to] && !m.promo) ext = 1; // LMR
        if (ext) {
            s = -ab(depth - 2, -alpha - 1, -alpha, ply + 1);
            if (s > alpha && s < beta) s = -ab(depth - 1, -beta, -alpha, ply + 1);
        } else {
            s = -ab(depth - 1, -beta, -alpha, ply + 1);
        }
        unmakeMove(m, u);
        if (timedOut) return best > -INF ? best : alpha;
        if (s > best) { best = s; bestMove = (m.from << 12) | (m.to << 6) | (m.promo ? 1 : 0); }
        if (s > alpha) alpha = s;
        if (alpha >= beta) {
            int kp = ply < MAXPLY ? ply : MAXPLY - 1;
            if (!board[m.to] && !m.promo) {
                killers[kp][1] = killers[kp][0];
                killers[kp][0] = m.from << 6 | m.to;
                hist[m.from][m.to] += depth * depth;
            }
            break;
        }
    }
    if (legal == 0) {
        return inCheck ? -INF + ply : 0; // mate or stalemate
    }
    TTEntry &e2 = tt[ttIndex(key)];
    if (e2.key != key || e2.depth < depth) {
        e2.key = key; e2.move = bestMove;
        e2.score = best; e2.depth = depth;
        e2.flag = best >= beta ? 2 : (best <= alphaOrig ? 1 : 0);
    }
    return best;
}

// ---------- FEN ----------
static bool parseFEN(const string &fen) {
    memset(board, 0, 64);
    side = 0; epSq = -1; castling = 0;
    int sq = 0; int i = 0;
    while (fen[i] && fen[i] != ' ') {
        char c = fen[i];
        if (c == '/') { i++; continue; }
        if (c >= '1' && c <= '8') { sq += c - '0'; i++; continue; }
        board[sq++] = c; i++;
    }
    if (fen[i] == ' ') {
        i++;
        if (fen[i] == 'w') side = 0; else side = 1;
        while (fen[i] && fen[i] != ' ') i++;
    }
    if (fen[i] == ' ') {
        i++;
        for (; fen[i] && fen[i] != ' '; i++) {
            if (fen[i] == 'K') castling |= 1;
            else if (fen[i] == 'Q') castling |= 2;
            else if (fen[i] == 'k') castling |= 4;
            else if (fen[i] == 'q') castling |= 8;
        }
    }
    if (fen[i] == ' ') {
        i++;
        if (fen[i] >= 'a' && fen[i] <= 'h' && fen[i + 1] >= '1' && fen[i + 1] <= '8') {
            epSq = (8 - (fen[i + 1] - '0')) * 8 + (fen[i] - 'a');
        }
    }
    hashKey = 0;
    for (int s = 0; s < 64; s++) if (board[s]) hashKey ^= ZP[s][pidx(board[s])];
    if (epSq >= 0) hashKey ^= ZE[epSq];
    hashKey ^= side ? ZS : 0;
    hashKey ^= ZC[castling];
    return true;
}

// ---------- main ----------
int main(int argc, char **argv) {
    int budgetMs = 900;
    for (int i = 1; i < argc; i++)
        if (!strcmp(argv[i], "--budget-ms") && i + 1 < argc) budgetMs = atoi(argv[++i]);
    initZobrist();
    tt = (TTEntry *)calloc(1 << TTBITS, sizeof(TTEntry));
    string line;
    while (getline(cin, line)) {
        if (line.find("\"choose\"") == string::npos) continue;
        auto getStr = [&](const char *key) -> string {
            // tolerant of whitespace: matches "key": "value" and "key":"value"
            string pat = string("\"") + key + "\"";
            size_t p = line.find(pat);
            if (p == string::npos) return "";
            p += pat.size();
            while (p < line.size() && (line[p] == ' ' || line[p] == '\t' || line[p] == ':')) p++;
            if (p >= line.size() || line[p] != '"') return "";
            p++;
            size_t q = line.find('"', p);
            if (q == string::npos) return "";
            return line.substr(p, q - p);
        };
        string fen = getStr("fen");
        string turn = getStr("turn");
        if (fen.empty()) continue;
        parseFEN(fen);
        if (turn == "black") side = 1; else side = 0;
        // recompute hash for turn correctness (parseFEN used fen's turn)
        nodes = 0; timedOut = false;
        memset(killers, 0, sizeof(killers));
        deadline = Clock::now() + chrono::milliseconds(budgetMs);
        // iterative deepening
        int bestMove = -1, bestScore = -INF;
        genMoves();
        if (moves.empty()) { printf("{\"type\":\"move\",\"san\":\"0-0\"}\n"); fflush(stdout); continue; }
        // root ordering: prefer tt move
        for (int d = 1; d <= 60; d++) {
            int alpha = -INF, beta = INF;
            int localBest = -1, localScore = -INF;
            genMoves();
            vector<Move> rootMoves = moves;
            // order root: captures first
            sort(rootMoves.begin(), rootMoves.end(), [&](const Move &a, const Move &b) {
                int va = board[a.to] ? VAL[pidx(board[a.to])] : 0;
                int vb = board[b.to] ? VAL[pidx(board[b.to])] : 0;
                return va > vb;
            });
            for (auto &m : rootMoves) {
                Undo u;
                makeMove(m, u);
                // legality: the mover's king must not remain attacked
                // (same check ab() applies to its own moves)
                {
                    int8_t k = side ? 'K' : 'k';
                    int ks = -1;
                    for (int i = 0; i < 64; i++) if (board[i] == k) { ks = i; break; }
                    if (ks >= 0 && attacked(ks, side == 0)) { unmakeMove(m, u); continue; }
                }
                int s = -ab(d - 1, -beta, -alpha, 1);
                unmakeMove(m, u);
                if (timedOut) break;
                if (s > localScore) { localScore = s; localBest = (m.from << 12) | (m.to << 6) | (m.promo ? 1 : 0); }
                if (s > alpha) alpha = s;
            }
            if (!timedOut && localBest >= 0) { bestMove = localBest; bestScore = localScore; }
            else if (d == 1 && localBest >= 0) { bestMove = localBest; }
            if (timedOut) break;
            // keep searching deeper
        }
        if (bestMove < 0) {
            // fallback: first legal
            Move m = moves[0];
            char fs[3], ts[3];
            sqToStr(m.from, fs); sqToStr(m.to, ts);
            printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\"}\n", fs, ts);
        } else {
            int from = bestMove >> 12, to = (bestMove >> 6) & 63, pr = bestMove & 63 ? 0 : 0;
            pr = bestMove & 1;
            char fs[3], ts[3];
            sqToStr(from, fs); sqToStr(to, ts);
            if (pr) printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\",\"promotion\":\"q\"}\n", fs, ts);
            else printf("{\"type\":\"move\",\"from\":\"%s\",\"to\":\"%s\"}\n", fs, ts);
        }
        fflush(stdout);
    }
    return 0;
}