import java.util.Arrays;
import java.util.SplittableRandom;

/**
 * Bitboard chess position: pseudo-legal and legal move generation, make/unmake,
 * Zobrist hashing, incremental material/PST scores and the static evaluation.
 *
 * Squares: a1 = 0, b1 = 1, ..., h1 = 7, a8 = 56, ..., h8 = 63 (index = rank * 8 + file).
 * Pieces:  index = color * 6 + type, color WHITE = 0 / BLACK = 1,
 *          type PAWN..KING = 0..5, NONE = -1 for an empty square.
 * Moves:   int = from | to << 6 | flag << 12 | promo << 15, promo is 0 or a type in KNIGHT..QUEEN.
 */
final class Board {
    static final int WHITE = 0, BLACK = 1;
    static final int PAWN = 0, KNIGHT = 1, BISHOP = 2, ROOK = 3, QUEEN = 4, KING = 5;
    static final int NONE = -1;
    static final int W_ROOK = 3, B_ROOK = 9, W_KING = 5, B_KING = 11;
    static final int F_QUIET = 0, F_DOUBLE = 1, F_EP = 2, F_CASTLE = 3;

    static final long[] FILE = new long[8];
    static final long[] RANK = new long[8];
    static final long[] KNIGHT_ATT = new long[64];
    static final long[] KING_ATT = new long[64];
    static final long[][] PAWN_ATT = new long[2][64];
    static final long[][] RAY = new long[8][64];
    static final boolean[] POSITIVE = {true, false, true, false, true, true, false, false};
    static final int[] DF = {0, 0, 1, -1, 1, -1, 1, -1};
    static final int[] DR = {1, -1, 0, 0, 1, 1, -1, -1};
    private static final int[] KN_DF = {1, 2, 2, 1, -1, -2, -2, -1};
    private static final int[] KN_DR = {2, 1, -1, -2, -2, -1, 1, 2};
    private static final int[] KG_DF = {1, 1, 1, 0, 0, -1, -1, -1};
    private static final int[] KG_DR = {1, 0, -1, 1, -1, 1, 0, -1};

    static final int[] CASTLE_MASK = new int[64];
    static final long[][] Z_PIECE = new long[12][64];
    static final long[] Z_CASTLE = new long[16];
    static final long[] Z_EP = new long[8];
    static final long Z_SIDE;

    static final int[] PHASE = {0, 1, 1, 2, 4, 0};
    static final int[] MG_VAL = {82, 337, 365, 477, 1025, 0};
    static final int[] EG_VAL = {94, 281, 297, 512, 936, 0};
    /** Values used by SEE and delta pruning (king is huge so it is never a profitable capture target). */
    static final int[] SEE_VAL = {100, 320, 330, 500, 900, 20000};
    static final int TEMPO = 10;
    static final int[] PASS_MG = {0, 5, 10, 20, 35, 60, 100, 0};
    static final int[] PASS_EG = {0, 10, 20, 35, 60, 100, 160, 0};

    // Piece-square tables, written with rank 8 first (row 0 = a8 ... h8), from White's point of view.
    private static final int[] PAWN_MG_T = {
             0,   0,   0,   0,   0,   0,   0,   0,
            50,  50,  50,  50,  50,  50,  50,  50,
            10,  10,  20,  30,  30,  20,  10,  10,
             5,   5,  10,  25,  25,  10,   5,   5,
             0,   0,   0,  20,  20,   0,   0,   0,
             5,  -5, -10,   0,   0, -10,  -5,   5,
             5,  10,  10, -20, -20,  10,  10,   5,
             0,   0,   0,   0,   0,   0,   0,   0};
    private static final int[] PAWN_EG_T = {
             0,   0,   0,   0,   0,   0,   0,   0,
           120, 120, 120, 120, 120, 120, 120, 120,
            80,  80,  80,  80,  80,  80,  80,  80,
            50,  50,  50,  50,  50,  50,  50,  50,
            30,  30,  30,  30,  30,  30,  30,  30,
            15,  15,  15,  15,  15,  15,  15,  15,
             5,   5,   5,   5,   5,   5,   5,   5,
             0,   0,   0,   0,   0,   0,   0,   0};
    private static final int[] KNIGHT_T = {
            -50, -40, -30, -30, -30, -30, -40, -50,
            -40, -20,   0,   0,   0,   0, -20, -40,
            -30,   0,  10,  15,  15,  10,   0, -30,
            -30,   5,  15,  20,  20,  15,   5, -30,
            -30,   0,  15,  20,  20,  15,   0, -30,
            -30,   5,  10,  15,  15,  10,   5, -30,
            -40, -20,   0,   5,   5,   0, -20, -40,
            -50, -40, -30, -30, -30, -30, -40, -50};
    private static final int[] BISHOP_T = {
            -20, -10, -10, -10, -10, -10, -10, -20,
            -10,   0,   0,   0,   0,   0,   0, -10,
            -10,   0,   5,  10,  10,   5,   0, -10,
            -10,   5,   5,  10,  10,   5,   5, -10,
            -10,   0,  10,  10,  10,  10,   0, -10,
            -10,  10,  10,  10,  10,  10,  10, -10,
            -10,   5,   0,   0,   0,   0,   5, -10,
            -20, -10, -10, -10, -10, -10, -10, -20};
    private static final int[] ROOK_T = {
              0,   0,   0,   0,   0,   0,   0,   0,
              5,  10,  10,  10,  10,  10,  10,   5,
             -5,   0,   0,   0,   0,   0,   0,  -5,
             -5,   0,   0,   0,   0,   0,   0,  -5,
             -5,   0,   0,   0,   0,   0,   0,  -5,
             -5,   0,   0,   0,   0,   0,   0,  -5,
             -5,   0,   0,   0,   0,   0,   0,  -5,
              0,   0,   0,   5,   5,   0,   0,   0};
    private static final int[] QUEEN_T = {
            -20, -10, -10,  -5,  -5, -10, -10, -20,
            -10,   0,   0,   0,   0,   0,   0, -10,
            -10,   0,   5,   5,   5,   5,   0, -10,
             -5,   0,   5,   5,   5,   5,   0,  -5,
              0,   0,   5,   5,   5,   5,   0,  -5,
            -10,   5,   5,   5,   5,   5,   0, -10,
            -10,   0,   5,   0,   0,   0,   0, -10,
            -20, -10, -10,  -5,  -5, -10, -10, -20};
    private static final int[] KING_MG_T = {
            -30, -40, -40, -50, -50, -40, -40, -30,
            -30, -40, -40, -50, -50, -40, -40, -30,
            -30, -40, -40, -50, -50, -40, -40, -30,
            -30, -40, -40, -50, -50, -40, -40, -30,
            -20, -30, -30, -40, -40, -30, -30, -20,
            -10, -20, -20, -20, -20, -20, -20, -10,
             20,  20,   0,   0,   0,   0,  20,  20,
             20,  30,  10,   0,   0,  10,  30,  20};
    private static final int[] KING_EG_T = {
            -50, -40, -30, -20, -20, -30, -40, -50,
            -30, -20, -10,   0,   0, -10, -20, -30,
            -30, -10,  20,  30,  30,  20, -10, -30,
            -30, -10,  30,  40,  40,  30, -10, -30,
            -30, -10,  30,  40,  40,  30, -10, -30,
            -30, -10,  20,  30,  30,  20, -10, -30,
            -30, -30,   0,   0,   0,   0, -30, -30,
            -50, -30, -30, -30, -30, -30, -30, -50};

    static final int[][] PST_MG = {PAWN_MG_T, KNIGHT_T, BISHOP_T, ROOK_T, QUEEN_T, KING_MG_T};
    static final int[][] PST_EG = {PAWN_EG_T, KNIGHT_T, BISHOP_T, ROOK_T, QUEEN_T, KING_EG_T};
    static final int[][] PIECE_MG = new int[12][64];
    static final int[][] PIECE_EG = new int[12][64];

    /** Squares on the same or adjacent files that a pawn of colour c on s would need to be clear of enemy pawns. */
    static final long[][] PASSED = new long[2][64];
    /** Same file, strictly in front of s (from c's perspective). */
    static final long[][] AHEAD = new long[2][64];
    /** Pawn-shield squares: 3 files, 2 ranks in front of a king of colour c on s. */
    static final long[][] SHIELD = new long[2][64];
    static final long[] ADJ_FILES = new long[8];

    static {
        for (int f = 0; f < 8; f++) {
            long fm = 0;
            for (int r = 0; r < 8; r++) fm |= 1L << (r * 8 + f);
            FILE[f] = fm;
            RANK[f] = 0xFFL << (8 * f);
        }
        for (int s = 0; s < 64; s++) {
            int f = s & 7, r = s >> 3;
            for (int d = 0; d < 8; d++) {
                long m = 0;
                for (int ff = f + DF[d], rr = r + DR[d]; ff >= 0 && ff < 8 && rr >= 0 && rr < 8; ff += DF[d], rr += DR[d]) {
                    m |= 1L << (rr * 8 + ff);
                }
                RAY[d][s] = m;
            }
            long nm = 0, km = 0;
            for (int i = 0; i < 8; i++) {
                int ff = f + KN_DF[i], rr = r + KN_DR[i];
                if (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) nm |= 1L << (rr * 8 + ff);
                ff = f + KG_DF[i];
                rr = r + KG_DR[i];
                if (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) km |= 1L << (rr * 8 + ff);
            }
            KNIGHT_ATT[s] = nm;
            KING_ATT[s] = km;
            if (r < 7) {
                if (f > 0) PAWN_ATT[WHITE][s] |= 1L << (s + 7);
                if (f < 7) PAWN_ATT[WHITE][s] |= 1L << (s + 9);
            }
            if (r > 0) {
                if (f > 0) PAWN_ATT[BLACK][s] |= 1L << (s - 9);
                if (f < 7) PAWN_ATT[BLACK][s] |= 1L << (s - 7);
            }
            long fileSpan = 0;
            for (int ff = f - 1; ff <= f + 1; ff++) if (ff >= 0 && ff < 8) fileSpan |= FILE[ff];
            long ahead = 0, behind = 0;
            for (int rr = r + 1; rr < 8; rr++) ahead |= RANK[rr];
            for (int rr = 0; rr < r; rr++) behind |= RANK[rr];
            PASSED[WHITE][s] = fileSpan & ahead;
            PASSED[BLACK][s] = fileSpan & behind;
            AHEAD[WHITE][s] = FILE[f] & ahead;
            AHEAD[BLACK][s] = FILE[f] & behind;
            long shW = 0, shB = 0;
            for (int rr = r + 1; rr <= Math.min(7, r + 2); rr++)
                for (int ff = f - 1; ff <= f + 1; ff++)
                    if (ff >= 0 && ff < 8) shW |= 1L << (rr * 8 + ff);
            for (int rr = r - 1; rr >= Math.max(0, r - 2); rr--)
                for (int ff = f - 1; ff <= f + 1; ff++)
                    if (ff >= 0 && ff < 8) shB |= 1L << (rr * 8 + ff);
            SHIELD[WHITE][s] = shW;
            SHIELD[BLACK][s] = shB;
        }
        for (int f = 0; f < 8; f++) {
            ADJ_FILES[f] = (f > 0 ? FILE[f - 1] : 0) | (f < 7 ? FILE[f + 1] : 0);
        }

        Arrays.fill(CASTLE_MASK, 15);
        CASTLE_MASK[4] = 12;   // e1: white loses both rights
        CASTLE_MASK[0] = 13;   // a1: white queen side
        CASTLE_MASK[7] = 14;   // h1: white king side
        CASTLE_MASK[60] = 3;   // e8: black loses both rights
        CASTLE_MASK[56] = 7;   // a8: black queen side
        CASTLE_MASK[63] = 11;  // h8: black king side

        SplittableRandom rnd = new SplittableRandom(0x2545F4914F6CDD1DL);
        for (int p = 0; p < 12; p++) for (int s = 0; s < 64; s++) Z_PIECE[p][s] = rnd.nextLong();
        for (int i = 0; i < 16; i++) Z_CASTLE[i] = rnd.nextLong();
        for (int i = 0; i < 8; i++) Z_EP[i] = rnd.nextLong();
        Z_SIDE = rnd.nextLong();

        for (int t = 0; t < 6; t++) {
            for (int s = 0; s < 64; s++) {
                for (int c = 0; c < 2; c++) {
                    int idx = c == WHITE ? (s ^ 56) : s;
                    PIECE_MG[c * 6 + t][s] = MG_VAL[t] + PST_MG[t][idx];
                    PIECE_EG[c * 6 + t][s] = EG_VAL[t] + PST_EG[t][idx];
                }
            }
        }
    }

    // ---------------------------------------------------------------- attacks

    static long rayAttack(int d, int s, long occ) {
        long r = RAY[d][s];
        long blockers = r & occ;
        if (blockers == 0) return r;
        int t = POSITIVE[d] ? Long.numberOfTrailingZeros(blockers) : 63 - Long.numberOfLeadingZeros(blockers);
        return r ^ RAY[d][t];
    }

    static long bishopAtt(int s, long occ) {
        return rayAttack(4, s, occ) | rayAttack(5, s, occ) | rayAttack(6, s, occ) | rayAttack(7, s, occ);
    }

    static long rookAtt(int s, long occ) {
        return rayAttack(0, s, occ) | rayAttack(1, s, occ) | rayAttack(2, s, occ) | rayAttack(3, s, occ);
    }

    static long attacksOf(int type, int s, long occ) {
        switch (type) {
            case KNIGHT: return KNIGHT_ATT[s];
            case BISHOP: return bishopAtt(s, occ);
            case ROOK: return rookAtt(s, occ);
            case QUEEN: return bishopAtt(s, occ) | rookAtt(s, occ);
            default: return KING_ATT[s];
        }
    }

    static int mv(int from, int to, int flag, int promo) {
        return from | (to << 6) | (flag << 12) | (promo << 15);
    }

    static int from(int m) { return m & 63; }
    static int to(int m) { return (m >> 6) & 63; }
    static int flag(int m) { return (m >> 12) & 7; }
    static int promo(int m) { return (m >> 15) & 7; }

    // ---------------------------------------------------------------- state

    final long[] bb = new long[12];
    final long[] occ = new long[2];
    long occAll;
    final int[] sq = new int[64];
    int stm = WHITE;
    int castle;
    int ep = -1;
    int halfmove;
    int fullmove = 1;
    long key;
    final int[] mg = new int[2];
    final int[] eg = new int[2];
    int phase;

    private static final int MAX_UNDO = 1024;
    private final int[] uMove = new int[MAX_UNDO];
    private final int[] uCap = new int[MAX_UNDO];
    private final int[] uCastle = new int[MAX_UNDO];
    private final int[] uEp = new int[MAX_UNDO];
    private final int[] uHalf = new int[MAX_UNDO];
    private final long[] uKey = new long[MAX_UNDO];
    int sp;

    Board() {
        Arrays.fill(sq, NONE);
    }

    void setFen(String fen) {
        Arrays.fill(bb, 0);
        Arrays.fill(occ, 0);
        occAll = 0;
        Arrays.fill(sq, NONE);
        mg[0] = mg[1] = eg[0] = eg[1] = 0;
        phase = 0;
        key = 0;
        sp = 0;
        String[] f = fen.trim().split("\\s+");
        int row = 7, col = 0;
        for (char c : f[0].toCharArray()) {
            if (c == '/') {
                row--;
                col = 0;
            } else if (Character.isDigit(c)) {
                col += c - '0';
            } else {
                int color = Character.isUpperCase(c) ? WHITE : BLACK;
                putPiece(color * 6 + typeOf(Character.toLowerCase(c)), row * 8 + col);
                col++;
            }
        }
        stm = f.length > 1 && (f[1].equals("b") || f[1].equals("black")) ? BLACK : WHITE;
        castle = 0;
        if (f.length > 2) {
            if (f[2].indexOf('K') >= 0) castle |= 1;
            if (f[2].indexOf('Q') >= 0) castle |= 2;
            if (f[2].indexOf('k') >= 0) castle |= 4;
            if (f[2].indexOf('q') >= 0) castle |= 8;
        }
        ep = -1;
        if (f.length > 3 && f[3].length() == 2) {
            ep = (f[3].charAt(1) - '1') * 8 + (f[3].charAt(0) - 'a');
        }
        halfmove = f.length > 4 ? safeInt(f[4], 0) : 0;
        fullmove = f.length > 5 ? Math.max(1, safeInt(f[5], 1)) : 1;
        key ^= Z_CASTLE[castle];
        if (ep >= 0) key ^= Z_EP[ep & 7];
        if (stm == BLACK) key ^= Z_SIDE;
    }

    private static int safeInt(String s, int dflt) {
        try {
            return Integer.parseInt(s);
        } catch (NumberFormatException e) {
            return dflt;
        }
    }

    private static int typeOf(char c) {
        switch (c) {
            case 'p': return PAWN;
            case 'n': return KNIGHT;
            case 'b': return BISHOP;
            case 'r': return ROOK;
            case 'q': return QUEEN;
            default: return KING;
        }
    }

    void putPiece(int p, int s) {
        long b = 1L << s;
        int c = p / 6, t = p % 6;
        bb[p] |= b;
        occ[c] |= b;
        occAll |= b;
        sq[s] = p;
        key ^= Z_PIECE[p][s];
        mg[c] += PIECE_MG[p][s];
        eg[c] += PIECE_EG[p][s];
        phase += PHASE[t];
    }

    void removePiece(int p, int s) {
        long b = ~(1L << s);
        int c = p / 6, t = p % 6;
        bb[p] &= b;
        occ[c] &= b;
        occAll &= b;
        sq[s] = NONE;
        key ^= Z_PIECE[p][s];
        mg[c] -= PIECE_MG[p][s];
        eg[c] -= PIECE_EG[p][s];
        phase -= PHASE[t];
    }

    boolean isCapture(int m) {
        return sq[to(m)] != NONE || flag(m) == F_EP;
    }

    // ---------------------------------------------------------------- attacks / checks

    boolean attacked(int s, int by) {
        if ((PAWN_ATT[by ^ 1][s] & bb[by * 6 + PAWN]) != 0) return true;
        if ((KNIGHT_ATT[s] & bb[by * 6 + KNIGHT]) != 0) return true;
        if ((KING_ATT[s] & bb[by * 6 + KING]) != 0) return true;
        if ((bishopAtt(s, occAll) & (bb[by * 6 + BISHOP] | bb[by * 6 + QUEEN])) != 0) return true;
        return (rookAtt(s, occAll) & (bb[by * 6 + ROOK] | bb[by * 6 + QUEEN])) != 0;
    }

    /** Attackers of square s from both colours, for the occupancy occ (used by SEE). */
    long attackersTo(int s, long o) {
        long wp = bb[PAWN], bp = bb[6 + PAWN];
        return (PAWN_ATT[BLACK][s] & wp) | (PAWN_ATT[WHITE][s] & bp)
                | (KNIGHT_ATT[s] & (bb[KNIGHT] | bb[6 + KNIGHT]))
                | (KING_ATT[s] & (bb[KING] | bb[6 + KING]))
                | (bishopAtt(s, o) & (bb[BISHOP] | bb[6 + BISHOP] | bb[QUEEN] | bb[6 + QUEEN]))
                | (rookAtt(s, o) & (bb[ROOK] | bb[6 + ROOK] | bb[QUEEN] | bb[6 + QUEEN]));
    }

    boolean inCheck(int color) {
        long k = bb[color * 6 + KING];
        return k != 0 && attacked(Long.numberOfTrailingZeros(k), color ^ 1);
    }

    // ---------------------------------------------------------------- move generation

    /** Generates pseudo-legal moves into m (captures and promotions only if !quiets). Returns the count. */
    int gen(int[] m, boolean quiets) {
        int n = 0;
        final int us = stm, them = us ^ 1;
        final long ours = occ[us], theirs = occ[them], all = occAll, empty = ~all;
        final int dir = us == WHITE ? 8 : -8;
        final long promoRank = us == WHITE ? RANK[7] : RANK[0];
        final long startRank = us == WHITE ? RANK[1] : RANK[6];

        for (long p = bb[us * 6 + PAWN]; p != 0; p &= p - 1) {
            int from = Long.numberOfTrailingZeros(p);
            int to = from + dir;
            if ((all & (1L << to)) == 0) {
                if ((promoRank & (1L << to)) != 0) {
                    n = addPromos(m, n, from, to);
                } else if (quiets) {
                    m[n++] = mv(from, to, F_QUIET, 0);
                    int to2 = to + dir;
                    if ((startRank & (1L << from)) != 0 && (all & (1L << to2)) == 0) {
                        m[n++] = mv(from, to2, F_DOUBLE, 0);
                    }
                }
            }
            long caps = PAWN_ATT[us][from] & theirs;
            while (caps != 0) {
                int t = Long.numberOfTrailingZeros(caps);
                caps &= caps - 1;
                if ((promoRank & (1L << t)) != 0) n = addPromos(m, n, from, t);
                else m[n++] = mv(from, t, F_QUIET, 0);
            }
            if (ep >= 0 && (PAWN_ATT[us][from] & (1L << ep)) != 0) {
                m[n++] = mv(from, ep, F_EP, 0);
            }
        }

        for (int t = KNIGHT; t <= QUEEN; t++) {
            for (long p = bb[us * 6 + t]; p != 0; p &= p - 1) {
                int from = Long.numberOfTrailingZeros(p);
                long att = attacksOf(t, from, all) & ~ours;
                n = emit(m, n, from, att & theirs, att & empty, quiets);
            }
        }

        long kb = bb[us * 6 + KING];
        if (kb != 0) {
            int from = Long.numberOfTrailingZeros(kb);
            long att = KING_ATT[from] & ~ours;
            n = emit(m, n, from, att & theirs, att & empty, quiets);
            if (quiets) n = castles(m, n, us, from);
        }
        return n;
    }

    private static int emit(int[] m, int n, int from, long caps, long quietBits, boolean quiets) {
        for (long c = caps; c != 0; c &= c - 1) m[n++] = mv(from, Long.numberOfTrailingZeros(c), F_QUIET, 0);
        if (quiets) {
            for (long q = quietBits; q != 0; q &= q - 1) m[n++] = mv(from, Long.numberOfTrailingZeros(q), F_QUIET, 0);
        }
        return n;
    }

    private static int addPromos(int[] m, int n, int from, int to) {
        m[n++] = mv(from, to, F_QUIET, QUEEN);
        m[n++] = mv(from, to, F_QUIET, ROOK);
        m[n++] = mv(from, to, F_QUIET, BISHOP);
        m[n++] = mv(from, to, F_QUIET, KNIGHT);
        return n;
    }

    private int castles(int[] m, int n, int us, int ksq) {
        if (ksq != (us == WHITE ? 4 : 60)) return n;
        int them = us ^ 1;
        if (attacked(ksq, them)) return n;
        if (us == WHITE) {
            if ((castle & 1) != 0 && sq[7] == W_ROOK && (occAll & 0x60L) == 0 && !attacked(5, them)) {
                m[n++] = mv(4, 6, F_CASTLE, 0);
            }
            if ((castle & 2) != 0 && sq[0] == W_ROOK && (occAll & 0x0EL) == 0 && !attacked(3, them)) {
                m[n++] = mv(4, 2, F_CASTLE, 0);
            }
        } else {
            if ((castle & 4) != 0 && sq[63] == B_ROOK && (occAll & (0x60L << 56)) == 0 && !attacked(61, them)) {
                m[n++] = mv(60, 62, F_CASTLE, 0);
            }
            if ((castle & 8) != 0 && sq[56] == B_ROOK && (occAll & (0x0EL << 56)) == 0 && !attacked(59, them)) {
                m[n++] = mv(60, 58, F_CASTLE, 0);
            }
        }
        return n;
    }

    /** Fills out with the legal moves in the current position. Returns the count. */
    int legalMoves(int[] out) {
        int[] tmp = new int[256];
        int n = gen(tmp, true);
        int k = 0;
        for (int i = 0; i < n; i++) {
            make(tmp[i]);
            if (!inCheck(stm ^ 1)) out[k++] = tmp[i];
            unmake();
        }
        return k;
    }

    // ---------------------------------------------------------------- make / unmake

    void make(int m) {
        final int from = from(m), to = to(m), fl = flag(m), promo = promo(m);
        final int us = stm, them = us ^ 1;
        final int pc = sq[from];
        final int pt = pc % 6;
        int cap = sq[to];
        int capSq = to;
        if (fl == F_EP) {
            capSq = us == WHITE ? to - 8 : to + 8;
            cap = them * 6 + PAWN;
        }
        uMove[sp] = m;
        uCap[sp] = cap;
        uCastle[sp] = castle;
        uEp[sp] = ep;
        uHalf[sp] = halfmove;
        uKey[sp] = key;
        sp++;

        if (cap != NONE) removePiece(cap, capSq);
        removePiece(pc, from);
        putPiece(promo != 0 ? us * 6 + promo : pc, to);

        if (fl == F_CASTLE) {
            int rFrom, rTo;
            switch (to) {
                case 6: rFrom = 7; rTo = 5; break;
                case 2: rFrom = 0; rTo = 3; break;
                case 62: rFrom = 63; rTo = 61; break;
                default: rFrom = 56; rTo = 59; break;
            }
            int rk = us * 6 + ROOK;
            removePiece(rk, rFrom);
            putPiece(rk, rTo);
        }

        int oldCastle = castle;
        castle &= CASTLE_MASK[from] & CASTLE_MASK[to];
        if (castle != oldCastle) key ^= Z_CASTLE[oldCastle] ^ Z_CASTLE[castle];

        if (ep >= 0) key ^= Z_EP[ep & 7];
        ep = fl == F_DOUBLE ? (from + to) >> 1 : -1;
        if (ep >= 0) key ^= Z_EP[ep & 7];

        halfmove = (pt == PAWN || cap != NONE) ? 0 : halfmove + 1;
        if (us == BLACK) fullmove++;
        stm = them;
        key ^= Z_SIDE;
    }

    void unmake() {
        sp--;
        final int m = uMove[sp];
        if (m == 0) {
            // null move: nothing on the board changed
            stm ^= 1;
            ep = uEp[sp];
            halfmove = uHalf[sp];
            key = uKey[sp];
            return;
        }
        final int from = from(m), to = to(m), fl = flag(m), promo = promo(m);
        final int us = stm ^ 1;
        int placed = sq[to];
        removePiece(placed, to);
        putPiece(promo != 0 ? us * 6 + PAWN : placed, from);

        int cap = uCap[sp];
        if (fl == F_EP) {
            putPiece(cap, us == WHITE ? to - 8 : to + 8);
        } else if (cap != NONE) {
            putPiece(cap, to);
        }
        if (fl == F_CASTLE) {
            int rFrom, rTo;
            switch (to) {
                case 6: rFrom = 7; rTo = 5; break;
                case 2: rFrom = 0; rTo = 3; break;
                case 62: rFrom = 63; rTo = 61; break;
                default: rFrom = 56; rTo = 59; break;
            }
            int rk = us * 6 + ROOK;
            removePiece(rk, rTo);
            putPiece(rk, rFrom);
        }
        castle = uCastle[sp];
        ep = uEp[sp];
        halfmove = uHalf[sp];
        key = uKey[sp];
        if (us == BLACK) fullmove--;
        stm = us;
    }

    void makeNull() {
        uMove[sp] = 0;
        uCap[sp] = NONE;
        uCastle[sp] = castle;
        uEp[sp] = ep;
        uHalf[sp] = halfmove;
        uKey[sp] = key;
        sp++;
        if (ep >= 0) key ^= Z_EP[ep & 7];
        ep = -1;
        halfmove++;
        stm ^= 1;
        key ^= Z_SIDE;
    }

    /** True if the current position already occurred on the search path (two-fold is scored as a draw). */
    boolean isRepetition() {
        int lim = Math.max(0, sp - halfmove);
        for (int i = sp - 2; i >= lim; i -= 2) {
            if (uKey[i] == key) return true;
        }
        return false;
    }

    boolean insufficientMaterial() {
        if ((bb[PAWN] | bb[6 + PAWN] | bb[ROOK] | bb[6 + ROOK] | bb[QUEEN] | bb[6 + QUEEN]) != 0) return false;
        return Long.bitCount(bb[KNIGHT] | bb[BISHOP]) <= 1 && Long.bitCount(bb[6 + KNIGHT] | bb[6 + BISHOP]) <= 1;
    }

    boolean hasNonPawnMaterial(int c) {
        return (bb[c * 6 + KNIGHT] | bb[c * 6 + BISHOP] | bb[c * 6 + ROOK] | bb[c * 6 + QUEEN]) != 0;
    }

    /** Static exchange evaluation of a capture (or en-passant) move, in centipawns. */
    int see(int m, int[] gain) {
        final int from = from(m), to = to(m);
        final boolean enPassant = flag(m) == F_EP;
        long o = occAll ^ (1L << from);
        int capVal;
        if (enPassant) {
            capVal = SEE_VAL[PAWN];
            o ^= 1L << (stm == WHITE ? to - 8 : to + 8);
        } else {
            capVal = sq[to] == NONE ? 0 : SEE_VAL[sq[to] % 6];
        }
        gain[0] = capVal;
        int onTo = sq[from] % 6;
        int side = stm ^ 1;
        long att = attackersTo(to, o) & o;
        int d = 0;
        while (true) {
            long sideAtt = att & occ[side];
            if (sideAtt == 0) break;
            int t = PAWN;
            long bit = 0;
            for (t = PAWN; t <= KING; t++) {
                long x = sideAtt & bb[side * 6 + t];
                if (x != 0) {
                    bit = x & -x;
                    break;
                }
            }
            d++;
            gain[d] = SEE_VAL[onTo] - gain[d - 1];
            o ^= bit;
            onTo = t;
            att = attackersTo(to, o) & o;
            side ^= 1;
        }
        while (d > 0) {
            gain[d - 1] = -Math.max(-gain[d - 1], gain[d]);
            d--;
        }
        return gain[0];
    }

    // ---------------------------------------------------------------- evaluation

    /** Static evaluation from the side to move's point of view. */
    int evaluate() {
        if (insufficientMaterial()) return 0;
        int mgS = mg[WHITE] - mg[BLACK];
        int egS = eg[WHITE] - eg[BLACK];
        for (int c = WHITE; c <= BLACK; c++) {
            int sign = c == WHITE ? 1 : -1;
            long own = occ[c];
            long pawns = bb[c * 6 + PAWN], enemyPawns = bb[(c ^ 1) * 6 + PAWN];
            int mgT = 0, egT = 0;

            for (long p = pawns; p != 0; p &= p - 1) {
                int s = Long.numberOfTrailingZeros(p);
                int rel = c == WHITE ? (s >> 3) : 7 - (s >> 3);
                if ((PASSED[c][s] & enemyPawns) == 0) {
                    mgT += PASS_MG[rel];
                    egT += PASS_EG[rel];
                }
                if ((ADJ_FILES[s & 7] & pawns) == 0) {
                    mgT -= 12;
                    egT -= 16;
                }
                if ((AHEAD[c][s] & pawns) != 0) {
                    mgT -= 10;
                    egT -= 20;
                }
            }

            if (Long.bitCount(bb[c * 6 + BISHOP]) >= 2) {
                mgT += 30;
                egT += 50;
            }

            for (long r = bb[c * 6 + ROOK]; r != 0; r &= r - 1) {
                int f = Long.numberOfTrailingZeros(r) & 7;
                if ((FILE[f] & pawns) == 0) {
                    if ((FILE[f] & enemyPawns) == 0) {
                        mgT += 25;
                        egT += 12;
                    } else {
                        mgT += 12;
                        egT += 6;
                    }
                }
            }

            for (long n = bb[c * 6 + KNIGHT]; n != 0; n &= n - 1) {
                int cnt = Long.bitCount(KNIGHT_ATT[Long.numberOfTrailingZeros(n)] & ~own);
                mgT += (cnt - 4) * 4;
                egT += (cnt - 4) * 4;
            }
            for (long b = bb[c * 6 + BISHOP]; b != 0; b &= b - 1) {
                int cnt = Long.bitCount(bishopAtt(Long.numberOfTrailingZeros(b), occAll) & ~own);
                mgT += (cnt - 7) * 4;
                egT += (cnt - 7) * 5;
            }
            for (long r = bb[c * 6 + ROOK]; r != 0; r &= r - 1) {
                int cnt = Long.bitCount(rookAtt(Long.numberOfTrailingZeros(r), occAll) & ~own);
                mgT += (cnt - 7) * 2;
                egT += (cnt - 7) * 4;
            }
            for (long q = bb[c * 6 + QUEEN]; q != 0; q &= q - 1) {
                int s = Long.numberOfTrailingZeros(q);
                int cnt = Long.bitCount((bishopAtt(s, occAll) | rookAtt(s, occAll)) & ~own);
                mgT += (cnt - 14);
                egT += (cnt - 14) * 2;
            }

            long kb = bb[c * 6 + KING];
            if (kb != 0) {
                int ks = Long.numberOfTrailingZeros(kb);
                mgT += (Long.bitCount(pawns & SHIELD[c][ks]) - 3) * 12;
            }

            mgS += sign * mgT;
            egS += sign * egT;
        }
        int ph = Math.min(phase, 24);
        int score = (mgS * ph + egS * (24 - ph)) / 24;
        return (stm == WHITE ? score : -score) + TEMPO;
    }

}
