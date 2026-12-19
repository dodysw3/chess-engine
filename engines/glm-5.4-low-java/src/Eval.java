/** Static evaluation: tapered middlegame/endgame, centipawns, side-to-move relative. */
public final class Eval {
    static final int[] VAL = {100, 320, 330, 500, 950, 0, 100, 320, 330, 500, 950, 0};

    // Tables are written in visual order (rank 8 first) for White.
    static final int[] PAWN_MG = {
        0, 0, 0, 0, 0, 0, 0, 0,
        90, 130, 60, 100, 70, 120, 40, -10,
        -6, 8, 26, 32, 64, 56, 24, -20,
        -14, 12, 6, 22, 24, 12, 16, -22,
        -26, -2, -6, 12, 17, 6, 10, -24,
        -26, -4, -4, -10, 3, 4, 32, -20,
        -34, -2, -20, -22, -14, 24, 36, -22,
        0, 0, 0, 0, 0, 0, 0, 0};
    static final int[] PAWN_EG = {
        0, 0, 0, 0, 0, 0, 0, 0,
        172, 176, 168, 168, 168, 168, 176, 172,
        98, 104, 104, 104, 104, 104, 104, 98,
        68, 76, 80, 80, 80, 80, 76, 68,
        48, 56, 60, 60, 60, 60, 56, 48,
        28, 32, 36, 36, 36, 36, 32, 28,
        12, 16, 18, 18, 18, 18, 16, 12,
        0, 0, 0, 0, 0, 0, 0, 0};
    static final int[] KNIGHT_MG = {
        -167, -89, -34, -49, 61, -97, -15, -107,
        -73, -41, 72, 36, 23, 62, 7, -17,
        -47, 60, 37, 65, 84, 129, 73, 44,
        -9, 17, 19, 53, 37, 69, 18, 22,
        -13, 4, 16, 13, 28, 19, 21, -8,
        -23, -9, 12, 10, 19, 17, 25, -16,
        -29, -53, -12, -3, -1, 18, -14, -19,
        -105, -21, -58, -33, -17, -28, -19, -23};
    static final int[] KNIGHT_EG = {
        -58, -38, -13, -28, -31, -27, -63, -99,
        -25, -8, -25, -2, -9, -25, -24, -52,
        -24, -20, 10, 9, -1, -9, -19, -41,
        -17, 3, 22, 22, 22, 11, 8, -18,
        -18, -6, 16, 25, 16, 17, 4, -18,
        -23, -3, -1, 15, 10, -3, -20, -22,
        -42, -20, -10, -5, -2, -20, -23, -44,
        -29, -51, -23, -15, -22, -18, -50, -64};
    static final int[] BISHOP_MG = {
        -29, 4, -82, -37, -25, -42, 7, -8,
        -26, 16, -18, -13, 30, 59, 18, -47,
        -16, 37, 43, 40, 35, 50, 37, -2,
        -4, 5, 19, 50, 37, 37, 7, -2,
        -6, 13, 13, 26, 34, 12, 10, 4,
        0, 15, 15, 15, 14, 27, 18, 10,
        4, 15, 16, 0, 7, 21, 33, 1,
        -33, -3, -14, -21, -13, -12, -39, -21};
    static final int[] BISHOP_EG = {
        -14, -21, -11, -8, -7, -9, -17, -24,
        -8, -4, 7, -12, -3, -13, -4, -14,
        2, -8, 0, -1, -2, 6, 0, 4,
        -3, 9, 12, 9, 14, 10, 3, 2,
        -6, 3, 13, 19, 7, 10, -3, -9,
        -12, -3, 8, 10, 13, 3, -7, -15,
        -14, -18, -7, -1, 4, -9, -15, -27,
        -23, -9, -23, -5, -9, -16, -5, -17};
    static final int[] ROOK_MG = {
        32, 42, 32, 51, 63, 9, 31, 43,
        27, 32, 58, 62, 80, 67, 26, 44,
        -5, 19, 26, 36, 17, 45, 61, 16,
        -24, -11, 7, 26, 24, 35, -8, -20,
        -36, -26, -12, -1, 9, -7, 6, -23,
        -36, -26, -12, -1, 9, -7, 6, -23,
        -36, -26, -12, -1, 9, -7, 6, -23,
        -33, -28, -20, -14, -10, -12, -19, -24};
    static final int[] ROOK_EG = {
        10, 10, 10, 10, 10, 10, 10, 10,
        22, 26, 28, 28, 28, 28, 26, 22,
        -4, -2, 0, 0, 0, 0, -2, -4,
        -4, -2, 0, 0, 0, 0, -2, -4,
        -4, -2, 0, 0, 0, 0, -2, -4,
        -4, -2, 0, 0, 0, 0, -2, -4,
        -4, -2, 0, 0, 0, 0, -2, -4,
        0, 0, 2, 4, 4, 2, 0, 0};
    static final int[] QUEEN_MG = {
        -28, 0, 29, 50, 59, 62, 0, 2,
        -15, -8, -8, -2, 8, -6, -10, -14,
        -20, -8, 6, 12, 12, 8, -8, -20,
        -18, -6, 10, 18, 18, 10, -6, -18,
        -12, -4, 10, 18, 18, 10, -4, -12,
        -12, -4, 10, 18, 18, 10, -4, -12,
        -12, -4, 10, 18, 18, 10, -4, -12,
        -20, -10, -6, -2, -2, -6, -10, -20};
    static final int[] QUEEN_EG = {
        -17, -12, -2, -3, -3, -2, -12, -17,
        -8, -4, 3, 6, 6, 3, -4, -8,
        -3, 2, 8, 10, 10, 8, 2, -3,
        -1, 4, 10, 12, 12, 10, 4, -1,
        -1, 4, 10, 12, 12, 10, 4, -1,
        -3, 2, 8, 10, 10, 8, 2, -3,
        -8, -4, 3, 6, 6, 3, -4, -8,
        -17, -12, -2, -3, -3, -2, -12, -17};
    static final int[] KING_MG = {
        -65, 23, 16, -15, -56, -34, 2, 13,
        -29, -41, -53, -26, -34, -17, -20, -12,
        -18, -5, -8, -14, -17, -14, -13, -4,
        -6, -3, -13, -13, -10, -9, -10, -7,
        -4, 7, -6, -8, -4, -2, -4, -5,
        21, -8, -14, -3, -5, -8, -9, -3,
        39, 17, 22, -12, 4, 10, 15, 30,
        13, 29, 6, -13, -9, -17, -17, -16};
    static final int[] KING_EG = {
        -53, -41, -33, -23, -29, -21, -17, -49,
        -32, -23, -14, -8, -5, -5, -11, -34,
        -21, -11, -2, 3, 3, 2, -9, -19,
        -13, -7, 1, 8, 8, 1, -7, -13,
        -9, -4, 5, 10, 10, 5, -4, -9,
        -7, -3, 2, 6, 6, 2, -3, -7,
        -5, 0, 4, 8, 8, 4, 0, -5,
        -9, -7, -4, -1, -1, -4, -7, -9};

    static final int[][] PST_MG = new int[6][64], PST_EG = new int[6][64];
    static final long[] FILE_BB = new long[8], FRONT_W = new long[64], FRONT_B = new long[64];
    static final int[] PASSED_MG = {0, 4, 8, 16, 30, 50, 76, 0};
    static final int[] PASSED_EG = {0, 10, 14, 22, 38, 62, 96, 0};
    static final int[] MOB_MG = {0, 4, 3, 2, 1, 0}, MOB_EG = {0, 4, 3, 4, 2, 0};

    static {
        for (int f = 0; f < 8; f++) for (int r = 0; r < 8; r++) FILE_BB[f] |= 1L << (r * 8 + f);
        for (int s = 0; s < 64; s++) {
            int r = s >>> 3, f = s & 7;
            long files = FILE_BB[f] | (f > 0 ? FILE_BB[f - 1] : 0) | (f < 7 ? FILE_BB[f + 1] : 0);
            for (int rr = r + 1; rr < 8; rr++) FRONT_W[s] |= files & (0xFFL << (rr * 8));
            for (int rr = r - 1; rr >= 0; rr--) FRONT_B[s] |= files & (0xFFL << (rr * 8));
            int v = (7 - r) * 8 + f;  // visual index of this square
            PST_MG[Board.WP][s] = PAWN_MG[v];   PST_EG[Board.WP][s] = PAWN_EG[v];
            PST_MG[Board.WN][s] = KNIGHT_MG[v]; PST_EG[Board.WN][s] = KNIGHT_EG[v];
            PST_MG[Board.WB][s] = BISHOP_MG[v]; PST_EG[Board.WB][s] = BISHOP_EG[v];
            PST_MG[Board.WR][s] = ROOK_MG[v];   PST_EG[Board.WR][s] = ROOK_EG[v];
            PST_MG[Board.WQ][s] = QUEEN_MG[v];  PST_EG[Board.WQ][s] = QUEEN_EG[v];
            PST_MG[Board.WK][s] = KING_MG[v];   PST_EG[Board.WK][s] = KING_EG[v];
        }
    }

    /** PST for a piece of colour-index base on square s (White tables mirrored for Black). */
    static int pst(int[][] t, int piece, int s) {
        return piece < 6 ? t[piece][s] : t[piece - 6][s ^ 56];
    }

    static long attacks(int piece, int s, long occ) {
        switch (piece % 6) {
            case Board.WN: return Att.KNIGHT[s];
            case Board.WB: return Att.bishopAtt(s, occ);
            case Board.WR: return Att.rookAtt(s, occ);
            case Board.WQ: return Att.bishopAtt(s, occ) | Att.rookAtt(s, occ);
            default: return Att.KING[s];
        }
    }

    public static int evaluate(Board b) {
        int mg = 0, eg = 0, phase = 0;
        long occ = b.occW | b.occB;
        for (int p = 0; p < 12; p++) {
            long x = b.bb[p];
            int t = p % 6;
            if (t != Board.WP) {
                int phaseW = t == Board.WN || t == Board.WB ? 1 : t == Board.WR ? 2 : t == Board.WQ ? 4 : 0;
                phase += phaseW * Long.bitCount(x);
            }
            long own = p < 6 ? b.occW : b.occB;
            while (x != 0) {
                int s = Long.numberOfTrailingZeros(x);
                x &= x - 1;
                int sgn = p < 6 ? 1 : -1;
                mg += sgn * (VAL[p] + pst(PST_MG, p, s));
                eg += sgn * (VAL[p] + pst(PST_EG, p, s));
                if (t >= Board.WN && t <= Board.WQ) {
                    int mob = Long.bitCount(attacks(p, s, occ) & ~own);
                    mg += sgn * MOB_MG[t] * mob;
                    eg += sgn * MOB_EG[t] * mob;
                }
            }
        }
        if (phase > 24) phase = 24;

        long wp = b.bb[Board.WP], bp = b.bb[Board.BP], allPawns = wp | bp;
        // isolated / doubled / passed pawns
        long x = wp;
        while (x != 0) {
            int s = Long.numberOfTrailingZeros(x);
            x &= x - 1;
            int f = s & 7;
            long sideFiles = (f > 0 ? FILE_BB[f - 1] : 0) | (f < 7 ? FILE_BB[f + 1] : 0);
            if ((wp & sideFiles) == 0) { mg -= 14; eg -= 10; }
            if (Long.bitCount(wp & FILE_BB[f]) > 1) { mg -= 9; eg -= 12; }
            if ((FRONT_W[s] & bp) == 0) { int r = s >>> 3; mg += PASSED_MG[r]; eg += PASSED_EG[r]; }
        }
        x = bp;
        while (x != 0) {
            int s = Long.numberOfTrailingZeros(x);
            x &= x - 1;
            int f = s & 7;
            long sideFiles = (f > 0 ? FILE_BB[f - 1] : 0) | (f < 7 ? FILE_BB[f + 1] : 0);
            if ((bp & sideFiles) == 0) { mg += 14; eg += 10; }
            if (Long.bitCount(bp & FILE_BB[f]) > 1) { mg += 9; eg += 12; }
            if ((FRONT_B[s] & wp) == 0) { int r = 7 - (s >>> 3); mg -= PASSED_MG[r]; eg -= PASSED_EG[r]; }
        }

        // rooks: open / semi-open files, seventh rank
        x = b.bb[Board.WR];
        while (x != 0) {
            int s = Long.numberOfTrailingZeros(x);
            x &= x - 1;
            long file = FILE_BB[s & 7];
            if ((allPawns & file) == 0) { mg += 22; eg += 12; }
            else if ((wp & file) == 0) { mg += 8; eg += 4; }
            if ((s >>> 3) == 6) { mg += 18; eg += 28; }
        }
        x = b.bb[Board.BR];
        while (x != 0) {
            int s = Long.numberOfTrailingZeros(x);
            x &= x - 1;
            long file = FILE_BB[s & 7];
            if ((allPawns & file) == 0) { mg -= 22; eg -= 12; }
            else if ((bp & file) == 0) { mg -= 8; eg -= 4; }
            if ((s >>> 3) == 1) { mg -= 18; eg -= 28; }
        }

        // bishop pair
        if (Long.bitCount(b.bb[Board.WB]) >= 2) { mg += 28; eg += 48; }
        if (Long.bitCount(b.bb[Board.BB]) >= 2) { mg -= 28; eg -= 48; }

        // king shelter (middlegame only)
        mg += shield(b.kw, wp, true);
        mg -= shield(b.kb, bp, false);

        int score = (mg * phase + eg * (24 - phase)) / 24 + 12;   // + tempo
        return b.stm == Board.WHITE ? score : -score;
    }

    static int shield(int k, long ownPawns, boolean white) {
        int r = k >>> 3, f = k & 7, s = 0;
        int front = white ? r + 1 : r - 1, back = white ? r + 2 : r - 2;
        if (front < 0 || front > 7) return 0;
        for (int ff = Math.max(0, f - 1); ff <= Math.min(7, f + 1); ff++) {
            if ((ownPawns & (1L << (front * 8 + ff))) != 0) s += 12;
            else if (back >= 0 && back < 8 && (ownPawns & (1L << (back * 8 + ff))) != 0) s += 4;
            else s -= 8;
        }
        return s;
    }
}
