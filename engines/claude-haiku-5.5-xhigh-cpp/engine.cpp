// claude-haiku-5.5-xhigh-cpp
// -----------------------------------------------------------------------------
// C++17 chess engine speaking the ENGINES.md external JSON-lines protocol.
//
//   * bitboards, incremental Zobrist keys, make/unmake, pseudo-legal movegen
//     with make-and-check legality
//   * PVS alpha-beta, iterative deepening, aspiration windows
//   * transposition table, null-move, late-move reductions,
//     futility / late-move / SEE pruning, check extension
//   * killer + history ordering, SEE-ordered quiescence with check evasions
//   * tapered handcrafted evaluation: material, piece-square tables, mobility,
//     pawn structure, rooks on files, king safety, bishop pair, mop-up, tempo
//   * per-move wall-clock budget (default 800 ms) with a CPU governor so a long
//     game cannot exhaust the sandbox RLIMIT_CPU (120 s per process)
//
// Modes
//   (no args)                  JSON-lines protocol on stdin/stdout
//   perft <depth> <fen>        node count (add -k to verify Zobrist keys)
//   divide <depth> <fen>       per-root-move node counts
//   moves                      reads FENs per line, prints legal UCI moves
//   eval                       reads FENs per line, prints static evaluation
//   search <ms> <fen>          single search, prints best move and stats
// Protocol-mode options: --budget-ms N   --debug (stderr search trace)
// -----------------------------------------------------------------------------

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <exception>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>
#include <utility>
#include <vector>

#include <sys/resource.h>
#include <time.h>

namespace {

using U64 = std::uint64_t;
using Move = std::uint32_t;
using Clock = std::chrono::steady_clock;

constexpr int WHITE = 0, BLACK = 1;
constexpr int PAWN = 0, KNIGHT = 1, BISHOP = 2, ROOK = 3, QUEEN = 4, KING = 5;
constexpr int EMPTY = 12;  // piece code for an empty square; code = color*6 + type
constexpr int MAX_PLY = 128;
constexpr int MATE = 30000;
constexpr int INF = 32000;
constexpr int MATE_BOUND = MATE - MAX_PLY;
constexpr int CR_WK = 1, CR_WQ = 2, CR_BK = 4, CR_BQ = 8;
constexpr U64 LIGHT_SQUARES = 0x55AA55AA55AA55AAULL;
constexpr int TT_BITS = 22;
constexpr U64 TT_MASK = (1ULL << TT_BITS) - 1;
constexpr int B_EXACT = 1, B_LOWER = 2, B_UPPER = 3;

inline U64 bit(int s) { return 1ULL << s; }
inline int lsb(U64 b) { return __builtin_ctzll(b); }
inline int msb(U64 b) { return 63 - __builtin_clzll(b); }
inline int popcnt(U64 b) { return __builtin_popcountll(b); }
inline int popLsb(U64& b) { int s = lsb(b); b &= b - 1; return s; }
inline int fileOf(int s) { return s & 7; }
inline int rankOf(int s) { return s >> 3; }

// Move encoding: bits 0-5 from, 6-11 to, 12-14 promotion piece (2..5: N,B,R,Q as 1..4).
inline int mFrom(Move m) { return m & 63; }
inline int mTo(Move m) { return (m >> 6) & 63; }
inline int mPromo(Move m) { return (m >> 12) & 7; }
inline Move mkMove(int f, int t, int promo = 0) {
    return (Move)(f | (t << 6) | (promo << 12));
}

// -----------------------------------------------------------------------------
// Static tables
// -----------------------------------------------------------------------------
constexpr int DF[8] = {0, 0, 1, -1, 1, -1, 1, -1};  // N S E W NE NW SE SW
constexpr int DR[8] = {1, -1, 0, 0, 1, 1, -1, -1};
// Direction increases the square index => "positive" ray; first blocker is the lsb.
constexpr bool DIR_POS[8] = {true, false, true, false, true, true, false, false};

struct Tables {
    U64 knight[64], king[64], pawnAtt[2][64];
    U64 ray[8][64];
    U64 passed[2][64];
    U64 file[8], adjFile[8];
    int lmr[64][64];
    int castleMask[64];
};
Tables T;

struct Zobrist {
    U64 pc[12][64];
    U64 castle[16];
    U64 ep[8];
    U64 side;
};
Zobrist Z;

// Piece-square tables, written in visual order (rank 8 first, file a..h).
constexpr int V_PAWN_MG[64] = {
     0,  0,  0,  0,  0,  0,  0,  0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
     5,  5, 10, 25, 25, 10,  5,  5,
     0,  0,  0, 20, 20,  0,  0,  0,
     5, -5,-10,  0,  0,-10, -5,  5,
     5, 10, 10,-20,-20, 10, 10,  5,
     0,  0,  0,  0,  0,  0,  0,  0};
constexpr int V_PAWN_EG[64] = {
     0,  0,  0,  0,  0,  0,  0,  0,
    80, 80, 80, 80, 80, 80, 80, 80,
    50, 50, 50, 50, 50, 50, 50, 50,
    30, 30, 30, 30, 30, 30, 30, 30,
    15, 15, 15, 15, 15, 15, 15, 15,
     5,  5,  5,  5,  5,  5,  5,  5,
     0,  0,  0,  0,  0,  0,  0,  0,
     0,  0,  0,  0,  0,  0,  0,  0};
constexpr int V_KNIGHT[64] = {
   -50,-40,-30,-30,-30,-30,-40,-50,
   -40,-20,  0,  0,  0,  0,-20,-40,
   -30,  0, 10, 15, 15, 10,  0,-30,
   -30,  5, 15, 20, 20, 15,  5,-30,
   -30,  0, 15, 20, 20, 15,  0,-30,
   -30,  5, 10, 15, 15, 10,  5,-30,
   -40,-20,  0,  5,  5,  0,-20,-40,
   -50,-40,-30,-30,-30,-30,-40,-50};
constexpr int V_BISHOP[64] = {
   -20,-10,-10,-10,-10,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  5, 10, 10,  5,  0,-10,
   -10,  5,  5, 10, 10,  5,  5,-10,
   -10,  0, 10, 10, 10, 10,  0,-10,
   -10, 10, 10, 10, 10, 10, 10,-10,
   -10,  5,  0,  0,  0,  0,  5,-10,
   -20,-10,-10,-10,-10,-10,-10,-20};
constexpr int V_ROOK[64] = {
     0,  0,  0,  0,  0,  0,  0,  0,
     5, 10, 10, 10, 10, 10, 10,  5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
    -5,  0,  0,  0,  0,  0,  0, -5,
     0,  0,  0,  5,  5,  0,  0,  0};
constexpr int V_QUEEN[64] = {
   -20,-10,-10, -5, -5,-10,-10,-20,
   -10,  0,  0,  0,  0,  0,  0,-10,
   -10,  0,  5,  5,  5,  5,  0,-10,
    -5,  0,  5,  5,  5,  5,  0, -5,
     0,  0,  5,  5,  5,  5,  0, -5,
   -10,  5,  5,  5,  5,  5,  0,-10,
   -10,  0,  5,  0,  0,  0,  0,-10,
   -20,-10,-10, -5, -5,-10,-10,-20};
constexpr int V_KING_MG[64] = {
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -30,-40,-40,-50,-50,-40,-40,-30,
   -20,-30,-30,-40,-40,-30,-30,-20,
   -10,-20,-20,-20,-20,-20,-20,-10,
    20, 20,  0,  0,  0,  0, 20, 20,
    20, 30, 10,  0,  0, 10, 30, 20};
constexpr int V_KING_EG[64] = {
   -50,-40,-30,-20,-20,-30,-40,-50,
   -30,-20,-10,  0,  0,-10,-20,-30,
   -30,-10, 20, 30, 30, 20,-10,-30,
   -30,-10, 30, 40, 40, 30,-10,-30,
   -30,-10, 30, 40, 40, 30,-10,-30,
   -30,-10, 20, 30, 30, 20,-10,-30,
   -30,-30,  0,  0,  0,  0,-30,-30,
   -50,-30,-30,-30,-30,-30,-30,-50};

constexpr int MAT_MG[6] = {100, 320, 330, 500, 900, 0};
constexpr int MAT_EG[6] = {120, 320, 330, 530, 940, 0};
constexpr int PHASE_W[6] = {0, 1, 1, 2, 4, 0};
constexpr int MOB_MG[6] = {0, 4, 5, 2, 1, 0};
constexpr int MOB_EG[6] = {0, 4, 5, 4, 2, 0};
constexpr int MOB_BASE[6] = {0, 4, 6, 7, 10, 0};
constexpr int ATT_W[6] = {0, 2, 2, 3, 5, 0};
constexpr int PASS_MG[8] = {0, 5, 10, 20, 35, 60, 100, 0};
constexpr int PASS_EG[8] = {0, 10, 20, 40, 70, 120, 200, 0};
constexpr int SEE_VAL[6] = {100, 320, 330, 500, 900, 20000};

int PST_MG[6][64];
int PST_EG[6][64];

void setPst(int (&dst)[64], const int (&visual)[64]) {
    for (int s = 0; s < 64; ++s) dst[s] = visual[(7 - rankOf(s)) * 8 + fileOf(s)];
}

U64 splitmix(U64& x) {
    U64 z = (x += 0x9E3779B97F4A7C15ULL);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
}

void initTables() {
    std::memset(&T, 0, sizeof T);
    for (int f = 0; f < 8; ++f)
        for (int r = 0; r < 8; ++r) T.file[f] |= bit(r * 8 + f);
    for (int f = 0; f < 8; ++f)
        T.adjFile[f] = (f > 0 ? T.file[f - 1] : 0) | (f < 7 ? T.file[f + 1] : 0);

    static const int KN[8][2] = {{1, 2}, {2, 1}, {2, -1}, {1, -2},
                                 {-1, -2}, {-2, -1}, {-2, 1}, {-1, 2}};
    for (int s = 0; s < 64; ++s) {
        const int f = fileOf(s), r = rankOf(s);
        for (const auto& o : KN) {
            const int nf = f + o[0], nr = r + o[1];
            if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) T.knight[s] |= bit(nr * 8 + nf);
        }
        for (int d = 0; d < 8; ++d) {
            const int nf = f + DF[d], nr = r + DR[d];
            if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) T.king[s] |= bit(nr * 8 + nf);
        }
        for (int df : {-1, 1}) {
            const int nf = f + df;
            if (nf < 0 || nf > 7) continue;
            if (r + 1 < 8) T.pawnAtt[WHITE][s] |= bit((r + 1) * 8 + nf);
            if (r - 1 >= 0) T.pawnAtt[BLACK][s] |= bit((r - 1) * 8 + nf);
        }
        for (int d = 0; d < 8; ++d) {
            U64 b = 0;
            int nf = f + DF[d], nr = r + DR[d];
            while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
                b |= bit(nr * 8 + nf);
                nf += DF[d];
                nr += DR[d];
            }
            T.ray[d][s] = b;
        }
        for (int ff = std::max(0, f - 1); ff <= std::min(7, f + 1); ++ff)
            for (int rr = 0; rr < 8; ++rr) {
                if (rr > r) T.passed[WHITE][s] |= bit(rr * 8 + ff);
                if (rr < r) T.passed[BLACK][s] |= bit(rr * 8 + ff);
            }
    }
    for (int d = 1; d < 64; ++d)
        for (int m = 1; m < 64; ++m)
            T.lmr[d][m] = (int)(0.5 + std::log((double)d) * std::log((double)m) / 2.0);

    for (int s = 0; s < 64; ++s) T.castleMask[s] = 15;
    T.castleMask[0] &= ~CR_WQ;
    T.castleMask[4] &= ~(CR_WK | CR_WQ);
    T.castleMask[7] &= ~CR_WK;
    T.castleMask[56] &= ~CR_BQ;
    T.castleMask[60] &= ~(CR_BK | CR_BQ);
    T.castleMask[63] &= ~CR_BK;

    U64 seed = 0x2545F4914F6CDD1DULL;
    for (int pc = 0; pc < 12; ++pc)
        for (int s = 0; s < 64; ++s) Z.pc[pc][s] = splitmix(seed);
    for (int i = 0; i < 16; ++i) Z.castle[i] = splitmix(seed);
    for (int f = 0; f < 8; ++f) Z.ep[f] = splitmix(seed);
    Z.side = splitmix(seed);

    setPst(PST_MG[PAWN], V_PAWN_MG);
    setPst(PST_EG[PAWN], V_PAWN_EG);
    setPst(PST_MG[KNIGHT], V_KNIGHT);
    setPst(PST_EG[KNIGHT], V_KNIGHT);
    setPst(PST_MG[BISHOP], V_BISHOP);
    setPst(PST_EG[BISHOP], V_BISHOP);
    setPst(PST_MG[ROOK], V_ROOK);
    setPst(PST_EG[ROOK], V_ROOK);
    setPst(PST_MG[QUEEN], V_QUEEN);
    setPst(PST_EG[QUEEN], V_QUEEN);
    setPst(PST_MG[KING], V_KING_MG);
    setPst(PST_EG[KING], V_KING_EG);
}

// -----------------------------------------------------------------------------
// Sliding attacks: ray-walk with first-blocker lookup (no magic tables needed).
// -----------------------------------------------------------------------------
inline U64 rayAtt(int d, int s, U64 occ) {
    U64 r = T.ray[d][s];
    const U64 blk = r & occ;
    if (blk) {
        const int b = DIR_POS[d] ? lsb(blk) : msb(blk);
        r ^= T.ray[d][b];
    }
    return r;
}
inline U64 bishopAtt(int s, U64 occ) {
    return rayAtt(4, s, occ) | rayAtt(5, s, occ) | rayAtt(6, s, occ) | rayAtt(7, s, occ);
}
inline U64 rookAtt(int s, U64 occ) {
    return rayAtt(0, s, occ) | rayAtt(1, s, occ) | rayAtt(2, s, occ) | rayAtt(3, s, occ);
}
inline U64 attackOf(int t, int s, U64 occ) {
    switch (t) {
        case KNIGHT: return T.knight[s];
        case BISHOP: return bishopAtt(s, occ);
        case ROOK: return rookAtt(s, occ);
        case QUEEN: return bishopAtt(s, occ) | rookAtt(s, occ);
        case KING: return T.king[s];
        default: return 0;
    }
}

// -----------------------------------------------------------------------------
// Position
// -----------------------------------------------------------------------------
struct Position {
    U64 bb[2][6];
    U64 occ[2];
    U64 all;
    std::uint8_t pc[64];
    int side;
    int castle;
    int ep;         // en-passant target square or -1
    int halfmove;   // plies since last capture / pawn move
    U64 key;
};

struct Undo {
    U64 key;
    int castle;
    int ep;
    int halfmove;
    int captured;   // piece code captured (for en passant: the pawn that was removed)
    bool epCap;
};

inline void rawPut(Position& p, int s, int code) {
    const int c = code / 6, t = code % 6;
    p.bb[c][t] |= bit(s);
    p.occ[c] |= bit(s);
    p.all |= bit(s);
    p.pc[s] = (std::uint8_t)code;
}
inline void rawTake(Position& p, int s) {
    const int code = p.pc[s];
    const int c = code / 6, t = code % 6;
    p.bb[c][t] &= ~bit(s);
    p.occ[c] &= ~bit(s);
    p.all &= ~bit(s);
    p.pc[s] = EMPTY;
}

U64 computeKey(const Position& p) {
    U64 k = 0;
    for (int s = 0; s < 64; ++s)
        if (p.pc[s] != EMPTY) k ^= Z.pc[p.pc[s]][s];
    k ^= Z.castle[p.castle];
    if (p.ep >= 0) k ^= Z.ep[fileOf(p.ep)];
    if (p.side == BLACK) k ^= Z.side;
    return k;
}

inline int kingSq(const Position& p, int c) { return lsb(p.bb[c][KING]); }

inline bool attacked(const Position& p, int s, int by) {
    if (T.pawnAtt[by ^ 1][s] & p.bb[by][PAWN]) return true;
    if (T.knight[s] & p.bb[by][KNIGHT]) return true;
    if (T.king[s] & p.bb[by][KING]) return true;
    const U64 diag = p.bb[by][BISHOP] | p.bb[by][QUEEN];
    if (diag && (bishopAtt(s, p.all) & diag)) return true;
    const U64 orth = p.bb[by][ROOK] | p.bb[by][QUEEN];
    if (orth && (rookAtt(s, p.all) & orth)) return true;
    return false;
}

inline bool kingSafe(const Position& p, int c) { return !attacked(p, kingSq(p, c), c ^ 1); }

inline bool isEpMove(const Position& p, Move m) {
    const int from = mFrom(m), to = mTo(m);
    return p.pc[from] % 6 == PAWN && to == p.ep && p.pc[to] == EMPTY &&
           fileOf(from) != fileOf(to);
}

void doMove(Position& p, Move m, Undo& u) {
    const int from = mFrom(m), to = mTo(m), promo = mPromo(m);
    const int code = p.pc[from];
    const int c = code / 6, t = code % 6;
    u.key = p.key;
    u.castle = p.castle;
    u.ep = p.ep;
    u.halfmove = p.halfmove;
    const bool epCap = isEpMove(p, m);
    const int captured = epCap ? (c == WHITE ? 6 + PAWN : PAWN) : p.pc[to];
    u.captured = captured;
    u.epCap = epCap;

    if (p.ep >= 0) {
        p.key ^= Z.ep[fileOf(p.ep)];
        p.ep = -1;
    }
    p.halfmove = (t == PAWN || captured != EMPTY) ? 0 : p.halfmove + 1;

    if (epCap) {
        const int cs = to + (c == WHITE ? -8 : 8);
        p.key ^= Z.pc[captured][cs];
        rawTake(p, cs);
    } else if (captured != EMPTY) {
        p.key ^= Z.pc[captured][to];
        rawTake(p, to);
    }
    p.key ^= Z.pc[code][from];
    rawTake(p, from);
    const int placed = promo ? (c * 6 + promo) : code;
    rawPut(p, to, placed);
    p.key ^= Z.pc[placed][to];

    if (t == KING && (to - from == 2 || from - to == 2)) {
        const int rf = to > from ? to + 1 : to - 2;
        const int rt = to > from ? to - 1 : to + 1;
        const int rook = c * 6 + ROOK;
        p.key ^= Z.pc[rook][rf];
        rawTake(p, rf);
        rawPut(p, rt, rook);
        p.key ^= Z.pc[rook][rt];
    }
    if (t == PAWN && (to - from == 16 || from - to == 16)) {
        p.ep = (from + to) / 2;
        p.key ^= Z.ep[fileOf(p.ep)];
    }
    const int nc = p.castle & T.castleMask[from] & T.castleMask[to];
    if (nc != p.castle) {
        p.key ^= Z.castle[p.castle] ^ Z.castle[nc];
        p.castle = nc;
    }
    p.side ^= 1;
    p.key ^= Z.side;
}

void undoMove(Position& p, Move m, const Undo& u) {
    const int from = mFrom(m), to = mTo(m), promo = mPromo(m);
    p.side ^= 1;
    const int c = p.side;
    const int placed = p.pc[to];
    rawTake(p, to);
    const int orig = promo ? (c * 6 + PAWN) : placed;
    rawPut(p, from, orig);
    if (orig % 6 == KING && (to - from == 2 || from - to == 2)) {
        const int rf = to > from ? to + 1 : to - 2;
        const int rt = to > from ? to - 1 : to + 1;
        rawTake(p, rt);
        rawPut(p, rf, c * 6 + ROOK);
    }
    if (u.epCap) {
        rawPut(p, to + (c == WHITE ? -8 : 8), u.captured);
    } else if (u.captured != EMPTY) {
        rawPut(p, to, u.captured);
    }
    p.key = u.key;
    p.castle = u.castle;
    p.ep = u.ep;
    p.halfmove = u.halfmove;
}

void doNull(Position& p, Undo& u) {
    u.key = p.key;
    u.castle = p.castle;
    u.ep = p.ep;
    u.halfmove = p.halfmove;
    u.captured = EMPTY;
    u.epCap = false;
    if (p.ep >= 0) {
        p.key ^= Z.ep[fileOf(p.ep)];
        p.ep = -1;
    }
    p.side ^= 1;
    p.key ^= Z.side;
    p.halfmove++;
}

void undoNull(Position& p, const Undo& u) {
    p.side ^= 1;
    p.key = u.key;
    p.ep = u.ep;
    p.halfmove = u.halfmove;
}

// -----------------------------------------------------------------------------
// Move generation
// -----------------------------------------------------------------------------
struct MoveList {
    Move mv[256];
    int n = 0;
    void add(Move m) { mv[n++] = m; }
};

inline void addPromos(MoveList& ml, int from, int to) {
    ml.add(mkMove(from, to, QUEEN));
    ml.add(mkMove(from, to, ROOK));
    ml.add(mkMove(from, to, BISHOP));
    ml.add(mkMove(from, to, KNIGHT));
}

// Pseudo-legal moves. capsOnly yields captures and promotions (quiescence).
void genMoves(const Position& p, MoveList& ml, bool capsOnly) {
    const int c = p.side;
    const U64 own = p.occ[c], enemy = p.occ[c ^ 1], empty = ~p.all;

    U64 pawns = p.bb[c][PAWN];
    if (c == WHITE) {
        while (pawns) {
            const int from = popLsb(pawns);
            const int to = from + 8;
            if (to < 64 && (bit(to) & empty)) {
                if (to >= 56) {
                    addPromos(ml, from, to);
                } else if (!capsOnly) {
                    ml.add(mkMove(from, to));
                    if (from >= 8 && from < 16 && (bit(to + 8) & empty)) ml.add(mkMove(from, to + 8));
                }
            }
            U64 caps = T.pawnAtt[WHITE][from] & enemy;
            if (p.ep >= 0) caps |= T.pawnAtt[WHITE][from] & bit(p.ep);
            while (caps) {
                const int t = popLsb(caps);
                if (t >= 56) addPromos(ml, from, t);
                else ml.add(mkMove(from, t));
            }
        }
    } else {
        while (pawns) {
            const int from = popLsb(pawns);
            const int to = from - 8;
            if (to >= 0 && (bit(to) & empty)) {
                if (to < 8) {
                    addPromos(ml, from, to);
                } else if (!capsOnly) {
                    ml.add(mkMove(from, to));
                    if (from >= 48 && from < 56 && (bit(to - 8) & empty)) ml.add(mkMove(from, to - 8));
                }
            }
            U64 caps = T.pawnAtt[BLACK][from] & enemy;
            if (p.ep >= 0) caps |= T.pawnAtt[BLACK][from] & bit(p.ep);
            while (caps) {
                const int t = popLsb(caps);
                if (t < 8) addPromos(ml, from, t);
                else ml.add(mkMove(from, t));
            }
        }
    }

    for (int t = KNIGHT; t <= QUEEN; ++t) {
        U64 pcs = p.bb[c][t];
        while (pcs) {
            const int from = popLsb(pcs);
            U64 att = attackOf(t, from, p.all) & ~own;
            if (capsOnly) att &= enemy;
            while (att) ml.add(mkMove(from, popLsb(att)));
        }
    }

    const int ks = kingSq(p, c);
    U64 katt = T.king[ks] & ~own;
    if (capsOnly) katt &= enemy;
    while (katt) ml.add(mkMove(ks, popLsb(katt)));

    if (!capsOnly) {
        if (c == WHITE && ks == 4) {
            if ((p.castle & CR_WK) && p.pc[7] == 3 && !(p.all & (bit(5) | bit(6))) &&
                !attacked(p, 4, BLACK) && !attacked(p, 5, BLACK))
                ml.add(mkMove(4, 6));
            if ((p.castle & CR_WQ) && p.pc[0] == 3 && !(p.all & (bit(1) | bit(2) | bit(3))) &&
                !attacked(p, 4, BLACK) && !attacked(p, 3, BLACK))
                ml.add(mkMove(4, 2));
        } else if (c == BLACK && ks == 60) {
            if ((p.castle & CR_BK) && p.pc[63] == 9 && !(p.all & (bit(61) | bit(62))) &&
                !attacked(p, 60, WHITE) && !attacked(p, 61, WHITE))
                ml.add(mkMove(60, 62));
            if ((p.castle & CR_BQ) && p.pc[56] == 9 && !(p.all & (bit(57) | bit(58) | bit(59))) &&
                !attacked(p, 60, WHITE) && !attacked(p, 59, WHITE))
                ml.add(mkMove(60, 58));
        }
    }
}

// -----------------------------------------------------------------------------
// FEN and protocol helpers
// -----------------------------------------------------------------------------
std::string sqName(int s) {
    return std::string(1, (char)('a' + fileOf(s))) + std::string(1, (char)('1' + rankOf(s)));
}

std::string uciOf(Move m) {
    std::string s = sqName(mFrom(m)) + sqName(mTo(m));
    if (mPromo(m)) s += "nbrq"[mPromo(m) - 1];
    return s;
}

int pieceCode(char ch) {
    switch (ch) {
        case 'P': return 0;  case 'N': return 1;  case 'B': return 2;
        case 'R': return 3;  case 'Q': return 4;  case 'K': return 5;
        case 'p': return 6;  case 'n': return 7;  case 'b': return 8;
        case 'r': return 9;  case 'q': return 10; case 'k': return 11;
        default: return -1;
    }
}

std::vector<std::string> splitWs(const std::string& s) {
    std::vector<std::string> out;
    std::string cur;
    for (char ch : s) {
        if (std::isspace((unsigned char)ch)) {
            if (!cur.empty()) out.push_back(cur);
            cur.clear();
        } else {
            cur += ch;
        }
    }
    if (!cur.empty()) out.push_back(cur);
    return out;
}

// Accepts 4- or 6-field FENs; side field may be "w"/"b" or "white"/"black".
bool parseFen(const std::string& fen, Position& p, int& halfOut) {
    std::memset(&p, 0, sizeof p);
    for (int s = 0; s < 64; ++s) p.pc[s] = EMPTY;
    p.ep = -1;
    halfOut = -1;
    const std::vector<std::string> tok = splitWs(fen);
    if (tok.empty()) return false;
    int rank = 7, file = 0;
    for (char ch : tok[0]) {
        if (ch == '/') {
            if (--rank < 0 || file != 8) return false;
            file = 0;
        } else if (ch >= '1' && ch <= '8') {
            file += ch - '0';
            if (file > 8) return false;
        } else {
            const int code = pieceCode(ch);
            if (code < 0 || file > 7) return false;
            rawPut(p, rank * 8 + file, code);
            ++file;
        }
    }
    if (rank != 0 || file != 8) return false;
    if (popcnt(p.bb[WHITE][KING]) != 1 || popcnt(p.bb[BLACK][KING]) != 1) return false;
    p.side = WHITE;
    if (tok.size() > 1) {
        const char c0 = (char)std::tolower((unsigned char)tok[1][0]);
        if (c0 == 'b') p.side = BLACK;
        else if (c0 != 'w') return false;
    }
    p.castle = 0;
    if (tok.size() > 2 && tok[2] != "-") {
        for (char ch : tok[2]) {
            if (ch == 'K') p.castle |= CR_WK;
            else if (ch == 'Q') p.castle |= CR_WQ;
            else if (ch == 'k') p.castle |= CR_BK;
            else if (ch == 'q') p.castle |= CR_BQ;
        }
    }
    if (tok.size() > 3 && tok[3] != "-" && tok[3].size() >= 2) {
        const int f = tok[3][0] - 'a', r = tok[3][1] - '1';
        if (f >= 0 && f < 8 && r >= 0 && r < 8) p.ep = r * 8 + f;
    }
    if (tok.size() > 4) {
        try {
            halfOut = std::stoi(tok[4]);
        } catch (...) {
            halfOut = -1;
        }
    }
    p.halfmove = 0;
    p.key = computeKey(p);
    return true;
}

// -----------------------------------------------------------------------------
// Evaluation (returns centipawns from the side-to-move point of view)
// -----------------------------------------------------------------------------
bool insufficientMaterial(const Position& p) {
    if (p.bb[WHITE][PAWN] | p.bb[BLACK][PAWN] | p.bb[WHITE][ROOK] | p.bb[BLACK][ROOK] |
        p.bb[WHITE][QUEEN] | p.bb[BLACK][QUEEN])
        return false;
    const int nN = popcnt(p.bb[WHITE][KNIGHT] | p.bb[BLACK][KNIGHT]);
    const U64 bishops = p.bb[WHITE][BISHOP] | p.bb[BLACK][BISHOP];
    const int nB = popcnt(bishops);
    if (nN + nB <= 1) return true;
    if (nN == 0 && ((bishops & LIGHT_SQUARES) == 0 || (bishops & ~LIGHT_SQUARES) == 0)) return true;
    return false;
}

int kingSafetyMg(const Position& p, int c, int ks) {
    const int opp = c ^ 1;
    const int f = fileOf(ks), r = rankOf(ks);
    const int rr = c == WHITE ? r : 7 - r;
    const int dir = c == WHITE ? 1 : -1;
    const U64 own = p.bb[c][PAWN], foe = p.bb[opp][PAWN];
    int sc = 0;
    const int f0 = std::max(0, f - 1), f1 = std::min(7, f + 1);
    if (rr <= 1) {
        for (int ff = f0; ff <= f1; ++ff) {
            const int r1 = r + dir, r2 = r + 2 * dir;
            if (r1 >= 0 && r1 < 8) sc += (own & bit(r1 * 8 + ff)) ? 12 : -8;
            if (r2 >= 0 && r2 < 8 && (own & bit(r2 * 8 + ff))) sc += 6;
        }
    }
    for (int ff = f0; ff <= f1; ++ff)
        if (!(own & T.file[ff])) sc -= (foe & T.file[ff]) ? 8 : 16;

    const U64 zone = T.king[ks] | bit(ks);
    int units = 0, attackers = 0;
    for (int t = KNIGHT; t <= QUEEN; ++t) {
        U64 pcs = p.bb[opp][t];
        while (pcs) {
            const int s = popLsb(pcs);
            if (attackOf(t, s, p.all) & zone) {
                ++attackers;
                units += ATT_W[t];
            }
        }
    }
    if (attackers >= 2) sc -= std::min(250, units * units * 2 / 3);
    return sc;
}

// Bits for all ranks strictly below r (r in 0..8).
inline U64 belowRank(int r) { return r <= 0 ? 0ULL : ((1ULL << (r * 8)) - 1); }

int mopUp(const Position& p, int w) {
    const int l = w ^ 1;
    const int wk = kingSq(p, w), lk = kingSq(p, l);
    const int lf = fileOf(lk), lr = rankOf(lk);
    const int cd = std::max(std::abs(2 * lf - 7), std::abs(2 * lr - 7));
    const int dist = std::max(std::abs(fileOf(wk) - lf), std::abs(rankOf(wk) - lr));
    return cd * 5 + (7 - dist) * 3;
}

int evaluate(const Position& p) {
    if (insufficientMaterial(p)) return 0;
    int mg = 0, eg = 0, phase = 0;
    int pawnCount[2] = {0, 0};
    int matMg[2] = {0, 0};
    U64 pawnAtt[2] = {0, 0};
    for (int c = 0; c < 2; ++c) {
        U64 pw = p.bb[c][PAWN];
        while (pw) pawnAtt[c] |= T.pawnAtt[c][popLsb(pw)];
    }

    for (int c = 0; c < 2; ++c) {
        const int sg = c == WHITE ? 1 : -1;
        for (int t = PAWN; t <= KING; ++t) {
            U64 b = p.bb[c][t];
            if (t == PAWN) pawnCount[c] = popcnt(b);
            while (b) {
                const int s = popLsb(b);
                const int idx = c == WHITE ? s : (s ^ 56);
                mg += sg * (MAT_MG[t] + PST_MG[t][idx]);
                eg += sg * (MAT_EG[t] + PST_EG[t][idx]);
                phase += PHASE_W[t];
                if (t != KING) matMg[c] += MAT_MG[t];
            }
        }
        if (popcnt(p.bb[c][BISHOP]) >= 2) {
            mg += sg * 30;
            eg += sg * 50;
        }
    }

    for (int c = 0; c < 2; ++c) {
        const int sg = c == WHITE ? 1 : -1;
        const int opp = c ^ 1;
        const U64 own = p.bb[c][PAWN], foe = p.bb[opp][PAWN];

        const int ourK = kingSq(p, c), theirK = kingSq(p, opp);
        U64 pawns = own;
        while (pawns) {
            const int s = popLsb(pawns);
            const int f = fileOf(s);
            const int rr = c == WHITE ? rankOf(s) : 7 - rankOf(s);
            const bool passed = !(T.passed[c][s] & foe);
            if (!(own & T.adjFile[f])) {  // isolated
                mg -= sg * 10;
                eg -= sg * 15;
            }
            if (own & T.file[f] & ~bit(s)) {  // doubled
                mg -= sg * 8;
                eg -= sg * 12;
            }
            if (passed) {
                mg += sg * PASS_MG[rr];
                eg += sg * PASS_EG[rr];
                if (T.pawnAtt[opp][s] & own) eg += sg * (rr >= 4 ? 15 : 8);  // protected
                if (rr >= 3) {  // king support: own king close, enemy king far
                    const int ours = 7 - std::max(std::abs(fileOf(ourK) - f), std::abs(rankOf(ourK) - rankOf(s)));
                    const int theirs = 7 - std::max(std::abs(fileOf(theirK) - f), std::abs(rankOf(theirK) - rankOf(s)));
                    eg += sg * (ours * 3 - theirs * 2) * rr / 4;
                }
            } else {
                // backward: no friendly pawn can support it and its stop square is covered by a foe pawn
                const U64 behind = T.adjFile[f] & (c == WHITE ? belowRank(rankOf(s) + 1) : ~belowRank(rankOf(s)));
                const int stop = c == WHITE ? s + 8 : s - 8;
                if (!(own & behind) && stop >= 0 && stop < 64 && (pawnAtt[opp] & bit(stop))) {
                    mg -= sg * 8;
                    eg -= sg * 10;
                }
            }
        }

        for (int t = KNIGHT; t <= QUEEN; ++t) {
            U64 pcs = p.bb[c][t];
            while (pcs) {
                const int s = popLsb(pcs);
                const int n = popcnt(attackOf(t, s, p.all) & ~p.occ[c]);
                mg += sg * MOB_MG[t] * (n - MOB_BASE[t]);
                eg += sg * MOB_EG[t] * (n - MOB_BASE[t]);
                if (t == KNIGHT) {  // outpost: supported by own pawn, not attackable by enemy pawns
                    const int rr = c == WHITE ? rankOf(s) : 7 - rankOf(s);
                    if (rr >= 3 && rr <= 5 && (pawnAtt[c] & bit(s)) && !(pawnAtt[opp] & bit(s))) {
                        mg += sg * 20;
                        eg += sg * 15;
                    }
                }
                if (t == ROOK) {
                    const int f = fileOf(s);
                    const int rr = c == WHITE ? rankOf(s) : 7 - rankOf(s);
                    if (!(own & T.file[f])) {
                        if (!(foe & T.file[f])) {
                            mg += sg * 20;
                            eg += sg * 10;
                        } else {
                            mg += sg * 10;
                            eg += sg * 6;
                        }
                    }
                    if (rr == 6) {
                        mg += sg * 5;
                        eg += sg * 15;
                    }
                }
            }
        }

        mg += sg * kingSafetyMg(p, c, kingSq(p, c));
    }

    const int diff = matMg[WHITE] - matMg[BLACK];
    if (diff > 400 && pawnCount[BLACK] == 0) eg += mopUp(p, WHITE);
    else if (diff < -400 && pawnCount[WHITE] == 0) eg -= mopUp(p, BLACK);

    if (phase > 24) phase = 24;
    const int wscore = (mg * phase + eg * (24 - phase)) / 24;
    return (p.side == WHITE ? wscore : -wscore) + 10;  // +10 tempo for side to move
}

// -----------------------------------------------------------------------------
// Static exchange evaluation
// -----------------------------------------------------------------------------
U64 attackersTo(const Position& p, int s, U64 occ, int c) {
    return ((T.pawnAtt[c ^ 1][s] & p.bb[c][PAWN]) |
            (T.knight[s] & p.bb[c][KNIGHT]) |
            (T.king[s] & p.bb[c][KING]) |
            (bishopAtt(s, occ) & (p.bb[c][BISHOP] | p.bb[c][QUEEN])) |
            (rookAtt(s, occ) & (p.bb[c][ROOK] | p.bb[c][QUEEN]))) & occ;
}

int see(const Position& p, Move m) {
    const int from = mFrom(m), to = mTo(m);
    const int mover = p.pc[from] / 6;
    const int moverType = p.pc[from] % 6;
    const bool epCap = isEpMove(p, m);
    const int promo = mPromo(m);

    int gain[40];
    int d = 0;
    int victimVal = 0;
    if (epCap) victimVal = SEE_VAL[PAWN];
    else if (p.pc[to] != EMPTY) victimVal = SEE_VAL[p.pc[to] % 6];
    if (promo) victimVal += SEE_VAL[promo] - SEE_VAL[PAWN];
    gain[0] = victimVal;

    int attackerVal = promo ? SEE_VAL[promo] : SEE_VAL[moverType];
    U64 occ = p.all & ~bit(from);
    if (epCap) occ &= ~bit(to + (mover == WHITE ? -8 : 8));
    int side = mover ^ 1;

    while (true) {
        const U64 att = attackersTo(p, to, occ, side);
        if (!att) break;
        int lt = PAWN;
        U64 lb = 0;
        for (lt = PAWN; lt <= KING; ++lt) {
            const U64 x = att & p.bb[side][lt];
            if (x) {
                lb = x & (0 - x);
                break;
            }
        }
        if (++d >= 39) break;
        gain[d] = attackerVal - gain[d - 1];
        attackerVal = SEE_VAL[lt];
        occ &= ~lb;
        side ^= 1;
    }
    while (d > 0) {
        gain[d - 1] = -std::max(-gain[d - 1], gain[d]);
        --d;
    }
    return gain[0];
}

// -----------------------------------------------------------------------------
// Search state
// -----------------------------------------------------------------------------
struct TTEntry {
    U64 key;
    Move move;
    std::int16_t score;
    std::int8_t depth;
    std::uint8_t flags;  // bits 0-1 bound, bits 2-7 age
};
static_assert(sizeof(TTEntry) == 16, "TTEntry must be 16 bytes");

std::vector<TTEntry> gTT;
std::uint8_t gAge = 0;

std::vector<U64> gHist;  // keys of game history + current search path (for repetition)
U64 gNodes = 0;
bool gStop = false;
bool gDebug = false;
bool gCheckKeys = false;
int gCurDepth = 0;
Clock::time_point gDeadline;
Move gKillers[MAX_PLY][2];
int gHistory[2][64][64];
Move gRootBest = 0;
Move gExclude = 0;
double gBudgetMs = 800.0;

inline void checkTime() {
    if (gCurDepth > 1 && Clock::now() >= gDeadline) gStop = true;
}

inline int toTT(int s, int ply) {
    if (s >= MATE_BOUND) return s + ply;
    if (s <= -MATE_BOUND) return s - ply;
    return s;
}
inline int fromTT(int s, int ply) {
    if (s >= MATE_BOUND) return s - ply;
    if (s <= -MATE_BOUND) return s + ply;
    return s;
}

void ttStore(U64 key, Move m, int score, int depth, int bound, int ply) {
    TTEntry& e = gTT[key & TT_MASK];
    const std::uint8_t age = gAge & 63;
    const bool replace = e.key != key || (e.flags >> 2) != age || depth >= e.depth - 3 || bound == B_EXACT;
    if (!replace) return;
    if (e.key == key && m == 0) m = e.move;
    e.key = key;
    e.move = m;
    e.score = (std::int16_t)toTT(score, ply);
    e.depth = (std::int8_t)depth;
    e.flags = (std::uint8_t)(bound | (age << 2));
}

bool isDraw(const Position& p) {
    if (p.halfmove >= 100) return true;
    if (insufficientMaterial(p)) return true;
    const int n = (int)gHist.size();
    const int lim = std::min(p.halfmove, n - 1);
    for (int k = 2; k <= lim; k += 2)
        if (gHist[n - 1 - k] == p.key) return true;
    return false;
}

inline bool hasNonPawn(const Position& p, int c) {
    return (p.bb[c][KNIGHT] | p.bb[c][BISHOP] | p.bb[c][ROOK] | p.bb[c][QUEEN]) != 0;
}

inline void histUpdate(int& h, int bonus) {
    h += bonus - h * std::abs(bonus) / 16384;
}

// Move ordering score (higher is searched first).
int orderScore(const Position& p, Move m, Move ttMove, int ply) {
    if (m == ttMove && m != 0) return 10000000;
    const int from = mFrom(m), to = mTo(m), promo = mPromo(m);
    const bool ep = isEpMove(p, m);
    const bool capture = p.pc[to] != EMPTY || ep;
    if (capture) {
        const int victim = ep ? PAWN : p.pc[to] % 6;
        const int attacker = p.pc[from] % 6;
        const int s = see(p, m);
        if (s >= 0) return 5000000 + victim * 100 - attacker + (promo ? 50000 : 0);
        return -2000000 + s;
    }
    if (promo) return promo == QUEEN ? 4900000 : 1000 + promo;
    if (m == gKillers[ply][0]) return 4000000;
    if (m == gKillers[ply][1]) return 3990000;
    return gHistory[p.side][from][to];
}

int qsearch(Position& p, int alpha, int beta, int ply, int qd) {
    if ((++gNodes & 1023) == 0) checkTime();
    if (gStop) return 0;
    if (ply >= MAX_PLY - 1) return evaluate(p);
    const int c = p.side;
    const bool inCheck = attacked(p, kingSq(p, c), c ^ 1);
    int best;
    if (!inCheck) {
        best = evaluate(p);
        if (best >= beta) return best;
        if (best > alpha) alpha = best;
    } else {
        if (qd >= 4) return evaluate(p);
        best = -INF;
    }

    MoveList ml;
    genMoves(p, ml, !inCheck);
    int scores[256];
    for (int i = 0; i < ml.n; ++i) {
        const Move m = ml.mv[i];
        scores[i] = inCheck ? orderScore(p, m, 0, ply) : 0;
        if (!inCheck) {
            const int to = mTo(m);
            const int victim = isEpMove(p, m) ? PAWN : (p.pc[to] == EMPTY ? -1 : p.pc[to] % 6);
            scores[i] = (victim >= 0 ? victim * 10 : 0) - p.pc[mFrom(m)] % 6 + (mPromo(m) ? 500 : 0);
        }
    }

    int moves = 0;
    for (int i = 0; i < ml.n; ++i) {
        int bi = i;
        for (int j = i + 1; j < ml.n; ++j)
            if (scores[j] > scores[bi]) bi = j;
        if (bi != i) {
            std::swap(ml.mv[i], ml.mv[bi]);
            std::swap(scores[i], scores[bi]);
        }
        const Move m = ml.mv[i];
        if (!inCheck) {
            const int to = mTo(m);
            const int gainV = isEpMove(p, m) ? SEE_VAL[PAWN]
                              : (p.pc[to] != EMPTY ? SEE_VAL[p.pc[to] % 6] : 0);
            if (mPromo(m) == 0) {
                if (best + gainV + 200 < alpha) continue;  // delta pruning
                if (see(p, m) < 0) continue;
            }
        }
        Undo u;
        doMove(p, m, u);
        if (!kingSafe(p, c)) {
            undoMove(p, m, u);
            continue;
        }
        ++moves;
        const int score = -qsearch(p, -beta, -alpha, ply + 1, qd + (inCheck ? 1 : 0));
        undoMove(p, m, u);
        if (gStop) return 0;
        if (score > best) {
            best = score;
            if (score > alpha) {
                alpha = score;
                if (alpha >= beta) break;
            }
        }
    }
    if (inCheck && moves == 0) return -MATE + ply;
    return best;
}

int negamax(Position& p, int depth, int alpha, int beta, int ply, bool allowNull, Move excluded = 0) {
    if ((++gNodes & 1023) == 0) checkTime();
    if (gStop) return 0;
    if (ply >= MAX_PLY - 1) return evaluate(p);
    const bool root = ply == 0;
    if (!root) {
        if (isDraw(p)) return 0;
        alpha = std::max(alpha, -MATE + ply);
        beta = std::min(beta, MATE - ply - 1);
        if (alpha >= beta) return alpha;
    }
    const bool pv = beta - alpha > 1;
    const int c = p.side;
    const bool inCheck = attacked(p, kingSq(p, c), c ^ 1);
    if (inCheck) depth++;
    if (depth <= 0) return qsearch(p, alpha, beta, ply, 0);

    const U64 key = p.key;
    TTEntry& tte = gTT[key & TT_MASK];
    Move ttMove = 0;
    if (tte.key == key) {
        ttMove = tte.move;
        if (!root && excluded == 0 && tte.depth >= depth) {
            const int s = fromTT(tte.score, ply);
            const int bound = tte.flags & 3;
            if (bound == B_EXACT || (bound == B_LOWER && s >= beta) || (bound == B_UPPER && s <= alpha))
                return s;
        }
    }

    // Singular extension: if the hash move beats every alternative by a margin,
    // verify with a reduced search that excludes it; extend it when that fails.
    int seExt = 0;
    if (!root && excluded == 0 && depth >= 8 && ttMove != 0 && tte.key == key &&
        tte.depth >= depth - 3 && (tte.flags & 3) != B_UPPER) {
        const int sTT = fromTT(tte.score, ply);
        if (std::abs(sTT) < MATE_BOUND) {
            const int sBeta = sTT - depth * 2;
            const int sScore = negamax(p, (depth - 1) / 2, sBeta - 1, sBeta, ply, false, ttMove);
            if (gStop) return 0;
            if (sScore < sBeta) seExt = 1;
        }
    }

    const int staticEval = inCheck ? 0 : evaluate(p);
    if (!pv && !inCheck && !root && std::abs(beta) < MATE_BOUND) {
        if (depth <= 6 && staticEval - 75 * depth >= beta) return staticEval;
        if (allowNull && depth >= 3 && staticEval >= beta && hasNonPawn(p, c)) {
            const int R = 3 + depth / 4 + std::min(3, (staticEval - beta) / 180);
            Undo u;
            doNull(p, u);
            gHist.push_back(p.key);
            const int v = -negamax(p, depth - 1 - R, -beta, -beta + 1, ply + 1, false);
            gHist.pop_back();
            undoNull(p, u);
            if (gStop) return 0;
            if (v >= beta) return v >= MATE_BOUND ? beta : v;
        }
    }

    MoveList ml;
    genMoves(p, ml, false);
    int scores[256];
    for (int i = 0; i < ml.n; ++i) scores[i] = orderScore(p, ml.mv[i], ttMove, ply);

    int bestScore = -INF;
    Move bestMove = 0;
    int moveCount = 0;
    const int origAlpha = alpha;
    Move quiets[64];
    int nq = 0;

    for (int i = 0; i < ml.n; ++i) {
        int bi = i;
        for (int j = i + 1; j < ml.n; ++j)
            if (scores[j] > scores[bi]) bi = j;
        if (bi != i) {
            std::swap(ml.mv[i], ml.mv[bi]);
            std::swap(scores[i], scores[bi]);
        }
        const Move m = ml.mv[i];
        if (root && m == gExclude && gExclude != 0) continue;
        if (m == excluded) continue;

        const int from = mFrom(m), to = mTo(m);
        const bool promo = mPromo(m) != 0;
        const bool capture = p.pc[to] != EMPTY || isEpMove(p, m);
        const bool quiet = !capture && !promo;

        if (!root && bestScore > -MATE_BOUND && !inCheck) {
            if (quiet && !pv) {
                if (depth <= 3 && staticEval + 120 * depth <= alpha) continue;  // futility
                if (depth <= 4 && moveCount >= 4 + depth * depth) continue;     // late-move pruning
            }
            if (capture && !promo && depth <= 5 && see(p, m) < -60 * depth) continue;
        }

        Undo u;
        doMove(p, m, u);
        if (!kingSafe(p, c)) {
            undoMove(p, m, u);
            continue;
        }
        ++moveCount;
        gHist.push_back(p.key);
        const bool givesCheck = attacked(p, kingSq(p, p.side), p.side ^ 1);
        const int newDepth = depth - 1 + ((seExt && m == ttMove) ? 1 : 0);
        int score;
        if (moveCount == 1) {
            score = -negamax(p, newDepth, -beta, -alpha, ply + 1, true);
        } else {
            int R = 0;
            if (depth >= 3 && quiet && !inCheck && !givesCheck) {
                R = T.lmr[std::min(depth, 63)][std::min(moveCount, 63)];
                if (!pv) R++;
                if (m == gKillers[ply][0] || m == gKillers[ply][1]) R--;
                R = std::clamp(R, 0, std::max(0, newDepth - 1));
            }
            score = -negamax(p, newDepth - R, -alpha - 1, -alpha, ply + 1, true);
            if (score > alpha && R > 0) score = -negamax(p, newDepth, -alpha - 1, -alpha, ply + 1, true);
            if (score > alpha && score < beta) score = -negamax(p, newDepth, -beta, -alpha, ply + 1, true);
        }
        gHist.pop_back();
        undoMove(p, m, u);
        if (gStop) return 0;

        if (score > bestScore) {
            bestScore = score;
            bestMove = m;
        }
        if (score > alpha) {
            alpha = score;
            if (root) gRootBest = m;
            if (alpha >= beta) {
                if (quiet) {
                    if (gKillers[ply][0] != m) {
                        gKillers[ply][1] = gKillers[ply][0];
                        gKillers[ply][0] = m;
                    }
                    const int bonus = std::min(depth * depth, 1600);
                    histUpdate(gHistory[p.side][from][to], bonus);
                    for (int q = 0; q < nq; ++q)
                        histUpdate(gHistory[p.side][mFrom(quiets[q])][mTo(quiets[q])], -bonus);
                }
                break;
            }
        }
        if (quiet && nq < 64) quiets[nq++] = m;
    }

    if (moveCount == 0) return inCheck ? -MATE + ply : 0;
    const int bound = bestScore >= beta ? B_LOWER : (bestScore > origAlpha ? B_EXACT : B_UPPER);
    if (!excluded) ttStore(key, bestMove, bestScore, depth, bound, ply);
    return bestScore;
}

// Legal moves of p (side to move). Used for root filtering and perft.
void legalMoves(Position& p, std::vector<Move>& out) {
    out.clear();
    MoveList ml;
    genMoves(p, ml, false);
    for (int i = 0; i < ml.n; ++i) {
        Undo u;
        doMove(p, ml.mv[i], u);
        if (kingSafe(p, p.side ^ 1)) out.push_back(ml.mv[i]);
        undoMove(p, ml.mv[i], u);
    }
}

inline double msSince(Clock::time_point t0) {
    return std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
}

Move think(Position& p, double budgetMs, Move exclude) {
    const auto start = Clock::now();
    gDeadline = start + std::chrono::microseconds((long long)(budgetMs * 1000.0));
    gNodes = 0;
    gStop = false;
    gExclude = exclude;
    gAge = (std::uint8_t)((gAge + 1) & 63);

    std::vector<Move> legal;
    legalMoves(p, legal);
    if (legal.empty()) return 0;
    if (legal.size() == 1) return legal[0];

    Move best = legal[0];
    for (Move m : legal)
        if (m != exclude) {
            best = m;
            break;
        }

    int prevScore = 0;
    for (int depth = 1; depth <= 64; ++depth) {
        gCurDepth = depth;
        const auto iterStart = Clock::now();
        int alpha = -INF, beta = INF, delta = 24;
        if (depth >= 5) {
            alpha = std::max(-INF, prevScore - delta);
            beta = std::min(INF, prevScore + delta);
        }
        int score = 0;
        while (true) {
            gRootBest = 0;
            score = negamax(p, depth, alpha, beta, 0, true);
            if (gStop) break;
            if (score <= alpha) {
                alpha = (alpha <= -INF + delta) ? -INF : score - delta;
            } else if (score >= beta) {
                beta = (beta >= INF - delta) ? INF : score + delta;
            } else {
                break;
            }
            delta += delta / 2 + 4;
        }
        if (gStop) break;
        if (gRootBest) best = gRootBest;
        prevScore = score;

        const double iterMs = msSince(iterStart);
        const double elapsed = msSince(start);
        if (gDebug) {
            std::fprintf(stderr, "depth %2d score %6d nodes %10llu time %7.1f ms pv %s\n",
                         depth, score, (unsigned long long)gNodes, elapsed, uciOf(best).c_str());
        }
        if (score >= MATE_BOUND && MATE - score <= depth) break;  // mate proven at this depth
        if (elapsed + iterMs * 2.5 > budgetMs) break;
    }
    return best;
}

// -----------------------------------------------------------------------------
// Time budget: per-move wall budget, capped so that the whole process stays
// below its CPU limit (sandbox RLIMIT_CPU). A game can last up to 400 plies.
// -----------------------------------------------------------------------------
double computeBudgetMs(int ply) {
    double limitS = 120.0;
    rlimit rl{};
    if (getrlimit(RLIMIT_CPU, &rl) == 0 && rl.rlim_cur != RLIM_INFINITY)
        limitS = (double)rl.rlim_cur;
    timespec ts{};
    clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts);
    const double usedMs = (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
    // Typical games end well before 200 plies, so budget for that; past 200 plies,
    // account for the worst case (400 plies) so the total CPU stays under the limit.
    const int p0 = std::max(0, ply);
    const double movesLeft = p0 < 200 ? std::max(4.0, (200.0 - p0) / 2.0 + 4.0)
                                      : std::max(2.0, (400.0 - p0) / 2.0 + 2.0);
    const double allowance = (0.85 * limitS * 1000.0 - usedMs) / movesLeft;
    return std::max(20.0, std::min(gBudgetMs, allowance));
}

// -----------------------------------------------------------------------------
// Minimal JSON reader for the protocol messages.
// -----------------------------------------------------------------------------
struct JV {
    enum Kind { Null, Bool, Num, Str, Arr, Obj } k = Null;
    bool b = false;
    double n = 0;
    std::string s;
    std::vector<JV> arr;
    std::vector<std::string> keys;
    std::vector<JV> vals;
    const JV* get(const char* key) const {
        for (std::size_t i = 0; i < keys.size(); ++i)
            if (keys[i] == key) return &vals[i];
        return nullptr;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string& src) : s_(src) {}
    bool parse(JV& out) {
        skipWs();
        if (!value(out)) return false;
        skipWs();
        return i_ == s_.size();
    }

private:
    const std::string& s_;
    std::size_t i_ = 0;

    void skipWs() {
        while (i_ < s_.size() && std::isspace((unsigned char)s_[i_])) ++i_;
    }
    bool lit(const char* w) {
        const std::size_t n = std::strlen(w);
        if (s_.compare(i_, n, w) == 0) {
            i_ += n;
            return true;
        }
        return false;
    }
    bool value(JV& v) {
        skipWs();
        if (i_ >= s_.size()) return false;
        const char c = s_[i_];
        if (c == '{') return object(v);
        if (c == '[') return array(v);
        if (c == '"') {
            v.k = JV::Str;
            return str(v.s);
        }
        if (c == 't') {
            v.k = JV::Bool;
            v.b = true;
            return lit("true");
        }
        if (c == 'f') {
            v.k = JV::Bool;
            v.b = false;
            return lit("false");
        }
        if (c == 'n') {
            v.k = JV::Null;
            return lit("null");
        }
        return number(v);
    }
    bool str(std::string& out) {
        ++i_;  // opening quote
        out.clear();
        while (i_ < s_.size()) {
            const char c = s_[i_++];
            if (c == '"') return true;
            if (c != '\\') {
                out += c;
                continue;
            }
            if (i_ >= s_.size()) return false;
            const char e = s_[i_++];
            switch (e) {
                case '"': out += '"'; break;
                case '\\': out += '\\'; break;
                case '/': out += '/'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'u': {
                    if (i_ + 4 > s_.size()) return false;
                    const unsigned long cp = std::strtoul(s_.substr(i_, 4).c_str(), nullptr, 16);
                    i_ += 4;
                    out += cp < 0x80 ? (char)cp : '?';
                    break;
                }
                default: return false;
            }
        }
        return false;
    }
    bool number(JV& v) {
        const std::size_t st = i_;
        while (i_ < s_.size() && (std::isdigit((unsigned char)s_[i_]) || s_[i_] == '-' || s_[i_] == '+' ||
                                  s_[i_] == '.' || s_[i_] == 'e' || s_[i_] == 'E'))
            ++i_;
        if (i_ == st) return false;
        v.k = JV::Num;
        v.n = std::strtod(s_.substr(st, i_ - st).c_str(), nullptr);
        return true;
    }
    bool array(JV& v) {
        v.k = JV::Arr;
        ++i_;
        skipWs();
        if (i_ < s_.size() && s_[i_] == ']') {
            ++i_;
            return true;
        }
        while (true) {
            JV item;
            if (!value(item)) return false;
            v.arr.push_back(std::move(item));
            skipWs();
            if (i_ >= s_.size()) return false;
            if (s_[i_] == ',') {
                ++i_;
                continue;
            }
            if (s_[i_] == ']') {
                ++i_;
                return true;
            }
            return false;
        }
    }
    bool object(JV& v) {
        v.k = JV::Obj;
        ++i_;
        skipWs();
        if (i_ < s_.size() && s_[i_] == '}') {
            ++i_;
            return true;
        }
        while (true) {
            skipWs();
            if (i_ >= s_.size() || s_[i_] != '"') return false;
            std::string key;
            if (!str(key)) return false;
            skipWs();
            if (i_ >= s_.size() || s_[i_] != ':') return false;
            ++i_;
            JV item;
            if (!value(item)) return false;
            v.keys.push_back(key);
            v.vals.push_back(std::move(item));
            skipWs();
            if (i_ >= s_.size()) return false;
            if (s_[i_] == ',') {
                ++i_;
                continue;
            }
            if (s_[i_] == '}') {
                ++i_;
                return true;
            }
            return false;
        }
    }
};

std::string getStr(const JV& msg, const char* key) {
    const JV* v = msg.get(key);
    return (v && v->k == JV::Str) ? v->s : std::string();
}
std::vector<std::string> getStrArr(const JV& msg, const char* key) {
    std::vector<std::string> out;
    const JV* v = msg.get(key);
    if (v && v->k == JV::Arr)
        for (const JV& x : v->arr)
            if (x.k == JV::Str) out.push_back(x.s);
    return out;
}

std::string sanFallback(const std::vector<std::string>& legal) {
    // Always a legal move from the runner's own list.
    if (legal.empty()) return "{\"type\":\"move\",\"san\":\"\"}";
    return "{\"type\":\"move\",\"san\":\"" + legal[0] + "\"}";
}

std::string moveJson(Move m) {
    std::string s = "{\"type\":\"move\",\"from\":\"" + sqName(mFrom(m)) + "\",\"to\":\"" + sqName(mTo(m)) + "\"";
    if (mPromo(m)) s += std::string(",\"promotion\":\"") + "nbrq"[mPromo(m) - 1] + "\"";
    s += "}";
    return s;
}

// Per-game bookkeeping that survives across choose() calls (the process lives
// for one game). Needed for repetition and the 50-move clock, because the
// battle runner's FEN has no halfmove field.
bool gHave = false;
int gLastPly = -1;
U64 gLastRootKey = 0;
int gLastRootClock = 0;
Move gLastSent = 0;
bool gPushed = false;
int gLastPostCount = 0;
U64 gLastPostPawns[2] = {0, 0};
int gLastPostClock = 0;

std::string handleChoose(const JV& msg) {
    const std::string fen = getStr(msg, "fen");
    const std::string turn = getStr(msg, "turn");
    const JV* plyV = msg.get("ply");
    const int ply = (plyV && plyV->k == JV::Num) ? (int)plyV->n : -1;
    const JV* errV = msg.get("error");
    const bool retry = errV && errV->k != JV::Null;
    const std::vector<std::string> legalSan = getStrArr(msg, "legal_moves");

    Position p;
    int fenHalf = -1;
    if (!parseFen(fen, p, fenHalf)) {
        std::fprintf(stderr, "bad fen: %s\n", fen.c_str());
        return sanFallback(legalSan);
    }
    if (turn == "white" || turn == "w") {
        if (p.side != WHITE) { p.side = WHITE; p.key ^= Z.side; }
    } else if (turn == "black" || turn == "b") {
        if (p.side != BLACK) { p.side = BLACK; p.key ^= Z.side; }
    }

    const bool newGame = ply <= 0 || !gHave || ply < gLastPly;
    const bool sameRoot = !newGame && p.key == gLastRootKey;
    if (newGame) {
        gHist.clear();
        gPushed = false;
    }
    if (fenHalf >= 0) {
        p.halfmove = fenHalf;
    } else if (newGame) {
        p.halfmove = 0;
    } else if (retry && sameRoot) {
        p.halfmove = gLastRootClock;
    } else {
        const int pieces = popcnt(p.all);
        const bool irreversible = pieces != gLastPostCount || (p.bb[WHITE][PAWN] != gLastPostPawns[WHITE]) ||
                                  (p.bb[BLACK][PAWN] != gLastPostPawns[BLACK]);
        p.halfmove = irreversible ? 0 : gLastPostClock + 1;
    }

    if (retry && sameRoot && gPushed && !gHist.empty()) {  // drop the rejected move's position
        gHist.pop_back();
        gPushed = false;
    }
    if (gHist.empty() || gHist.back() != p.key) gHist.push_back(p.key);

    const Move exclude = (retry && sameRoot) ? gLastSent : 0;
    const double budget = computeBudgetMs(ply);
    if (gDebug) std::fprintf(stderr, "ply %d budget %.0f ms\n", ply, budget);
    const Move best = think(p, budget, exclude);
    if (best == 0) return sanFallback(legalSan);

    // Diagnostics only: our legal count should match the runner's list.
    if (gDebug && legalSan.size() > 0) {
        std::vector<Move> mine;
        legalMoves(p, mine);
        if (mine.size() != legalSan.size())
            std::fprintf(stderr, "legal-count mismatch: engine %zu runner %zu\n", mine.size(), legalSan.size());
    }

    Position after = p;
    Undo u;
    doMove(after, best, u);
    gHist.push_back(after.key);
    gPushed = true;
    gHave = true;
    gLastPly = ply;
    gLastRootKey = p.key;
    gLastRootClock = p.halfmove;
    gLastSent = best;
    gLastPostCount = popcnt(after.all);
    gLastPostPawns[WHITE] = after.bb[WHITE][PAWN];
    gLastPostPawns[BLACK] = after.bb[BLACK][PAWN];
    gLastPostClock = after.halfmove;
    return moveJson(best);
}

int runProtocol() {
    std::string line;
    while (std::getline(std::cin, line)) {
        JV msg;
        JsonParser jp(line);
        if (!jp.parse(msg) || msg.k != JV::Obj) {
            std::fprintf(stderr, "ignored non-JSON line\n");
            continue;
        }
        const std::string type = getStr(msg, "type");
        if (type == "quit") break;
        if (type != "choose") continue;
        std::string out;
        try {
            out = handleChoose(msg);
        } catch (const std::exception& e) {
            std::fprintf(stderr, "engine exception: %s\n", e.what());
            out = sanFallback(getStrArr(msg, "legal_moves"));
        }
        std::fwrite(out.data(), 1, out.size(), stdout);
        std::fputc('\n', stdout);
        std::fflush(stdout);
    }
    return 0;
}

// -----------------------------------------------------------------------------
// Developer modes
// -----------------------------------------------------------------------------
U64 perft(Position& p, int depth) {
    if (depth == 0) return 1;
    MoveList ml;
    genMoves(p, ml, false);
    U64 n = 0;
    for (int i = 0; i < ml.n; ++i) {
        Undo u;
        const Move m = ml.mv[i];
        doMove(p, m, u);
        if (kingSafe(p, p.side ^ 1)) {
            if (gCheckKeys && p.key != computeKey(p)) {
                std::fprintf(stderr, "zobrist mismatch after %s\n", uciOf(m).c_str());
                std::exit(2);
            }
            n += perft(p, depth - 1);
        }
        undoMove(p, m, u);
    }
    return n;
}

}  // namespace

int main(int argc, char** argv) {
    initTables();
    gTT.assign((std::size_t)1 << TT_BITS, TTEntry{});
    gHist.reserve(1024);

    const std::string mode = argc > 1 ? argv[1] : "";
    if (mode == "perft" || mode == "divide") {
        if (argc < 4) return 1;
        const int depth = std::atoi(argv[2]);
        gCheckKeys = argc > 4 && std::string(argv[4]) == "-k";
        Position p;
        int h;
        if (!parseFen(argv[3], p, h)) {
            std::fprintf(stderr, "bad fen\n");
            return 1;
        }
        if (mode == "perft") {
            std::printf("%llu\n", (unsigned long long)perft(p, depth));
        } else {
            U64 total = 0;
            MoveList ml;
            genMoves(p, ml, false);
            for (int i = 0; i < ml.n; ++i) {
                Undo u;
                doMove(p, ml.mv[i], u);
                if (kingSafe(p, p.side ^ 1)) {
                    const U64 n = depth > 1 ? perft(p, depth - 1) : 1;
                    total += n;
                    std::printf("%s: %llu\n", uciOf(ml.mv[i]).c_str(), (unsigned long long)n);
                }
                undoMove(p, ml.mv[i], u);
            }
            std::printf("total: %llu\n", (unsigned long long)total);
        }
        return 0;
    }
    if (mode == "moves") {
        std::string line;
        while (std::getline(std::cin, line)) {
            Position p;
            int h;
            if (!parseFen(line, p, h)) {
                std::printf("ERR\n");
                continue;
            }
            std::vector<Move> legal;
            legalMoves(p, legal);
            std::string out;
            for (Move m : legal) {
                if (!out.empty()) out += ' ';
                out += uciOf(m);
            }
            std::printf("%s\n", out.c_str());
        }
        return 0;
    }
    if (mode == "eval") {  // reads FENs per line, prints static evaluation (side to move POV)
        std::string line;
        while (std::getline(std::cin, line)) {
            Position p;
            int h;
            if (!parseFen(line, p, h)) {
                std::printf("ERR\n");
                continue;
            }
            std::printf("%d\n", evaluate(p));
        }
        return 0;
    }
    if (mode == "search") {
        if (argc < 4) return 1;
        const double ms = std::atof(argv[2]);
        gDebug = true;
        Position p;
        int h;
        if (!parseFen(argv[3], p, h)) {
            std::fprintf(stderr, "bad fen\n");
            return 1;
        }
        gHist.clear();
        gHist.push_back(p.key);
        const Move m = think(p, ms, 0);
        std::printf("bestmove %s nodes %llu\n", uciOf(m).c_str(), (unsigned long long)gNodes);
        return 0;
    }

    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--debug") == 0) gDebug = true;
        if (std::strcmp(argv[i], "--budget-ms") == 0 && i + 1 < argc) gBudgetMs = std::atof(argv[++i]);
    }
    return runProtocol();
}
