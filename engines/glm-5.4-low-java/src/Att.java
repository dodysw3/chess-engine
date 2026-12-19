/** Attack tables: magic bitboards for sliders, lookup tables for leapers. */
public final class Att {
    static final long FILE_A = 0x0101010101010101L, FILE_H = 0x8080808080808080L;
    static final long NOT_A = ~FILE_A, NOT_H = ~FILE_H;

    static final long[] KNIGHT = new long[64], KING = new long[64];
    static final long[] PAWN_W = new long[64], PAWN_B = new long[64];

    static final int[] ROOK_BITS = {
12,11,11,11,
    11,11,11,12,
    11,10,10,10,
    10,10,10,11,
    11,10,10,10,
    10,10,10,11,
    11,10,10,10,
    10,10,10,11,
    11,10,10,10,
    10,10,10,11,
    11,10,10,10,
    10,10,10,11,
    11,10,10,10,
    10,10,10,11,
    12,11,11,11,
    11,11,11,12,
    };
    static final int[] BISHOP_BITS = {
6,5,5,5,
    5,5,5,6,
    5,5,5,5,
    5,5,5,5,
    5,5,7,7,
    7,7,5,5,
    5,5,7,9,
    9,7,5,5,
    5,5,7,9,
    9,7,5,5,
    5,5,7,7,
    7,7,5,5,
    5,5,5,5,
    5,5,5,5,
    6,5,5,5,
    5,5,5,6,
    };
    static final long[] ROOK_MAGIC = {
0x0D80104000800020L,0x4240100240006000L,0x0C80082000100480L,0x1A00081044620040L,
        0x1001000840801020L,0x0200100401020008L,0x0180048002000500L,0x418010C080012100L,
        0xAE22002040820102L,0x0101804000802000L,0x5A12002088120040L,0x05E900100021000AL,
        0x0000800400800801L,0x8000808004000200L,0x0022000200010408L,0x4212000082010044L,
        0x2000248000884000L,0x001000C008412008L,0x0020010029001040L,0x0202090010002104L,
        0x0498018008800400L,0x2005010002488400L,0x8080840002012810L,0x3808620000A04104L,
        0x0400400280048024L,0xA101002600428200L,0x0008441100200300L,0x0000630300100048L,
        0x0100040080080080L,0x4040020080040080L,0x4004700400020198L,0x0050004200010084L,
        0x08C0008024800054L,0x8450802000804008L,0x0060008020801004L,0x0130080080801000L,
        0x00A0800800800400L,0x0442000401010008L,0x28020A5034000108L,0x0400208402000041L,
        0x6028400080248001L,0x20002001D0014000L,0x0920001000808020L,0x28020012400A0020L,
        0x00040E86008A0020L,0x1004020004008080L,0x01A2611810040042L,0x1100310080420004L,
        0x4000800040002080L,0x0080200040100040L,0x00B0040020080020L,0x9000090020100100L,
        0x0020100801000500L,0x1002009108440200L,0x0801013002082400L,0x100004004100A200L,
        0x2081004080002015L,0x0100804020110202L,0x4028400811002001L,0x8152201000080501L,
        0x1041000408001023L,0x2002000488100102L,0x0002500821020084L,0x0000010400C08622L,
    };
    static final long[] BISHOP_MAGIC = {
0x00900C0908142108L,0x8021040408802023L,0x1112280E00208081L,0x8004410220404040L,
        0x0014050430040020L,0x0148410820800040L,0x0602128420388010L,0x0000402430021002L,
        0x0200900202084210L,0x1420426218110500L,0x0004080081020800L,0x0000040404840040L,
        0x0102040420802140L,0x0000010108400020L,0x880041860320A150L,0x0200410041042020L,
        0x0004002008028828L,0x8102004444484200L,0x028402C040420040L,0x0604200802002440L,
        0x0D01001820080000L,0x0046000040422040L,0x800D101208011400L,0x4112800200940120L,
        0x0864400420821400L,0x0010240882042450L,0x0004100402002040L,0xA44981800802009AL,
        0x00A1010094104000L,0x8088044002044200L,0x00480210C0820100L,0x004F0204B020A400L,
        0x510420A001088282L,0x0111043114125000L,0x0001040200410804L,0x0000020080080080L,
        0x00C0010101181040L,0x0C50220810408040L,0x00100C0042008A10L,0x0018006500204100L,
        0x2002502220528800L,0x00228C0402302100L,0x280A020082001044L,0x010008104400A020L,
        0xC0800C8810103A00L,0x0110411000229300L,0x0250212214000080L,0x010EC28401001081L,
        0x001A48029010D400L,0x0141004202201C46L,0x0000110280D00820L,0x0000200020880004L,
        0x1004004110410021L,0x0011882008408800L,0x001010300080A101L,0x0050121254002040L,
        0x0010802828040420L,0x00001202091C0300L,0x1208840022211005L,0x0100120008840400L,
        0x0082400110202204L,0x0002040882888200L,0x0068421001191102L,0x0022041832040020L,
    };

    static final long[] ROOK_MASK = new long[64], BISHOP_MASK = new long[64];
    static final int[] ROOK_OFF = new int[65], BISHOP_OFF = new int[65];
    static final long[] ROOK_ATT, BISHOP_ATT;

    static {
        int[][] ROOK_D = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}};
        int[][] BISHOP_D = {{1, 1}, {1, -1}, {-1, 1}, {-1, -1}};
        int rsize = 0, bsize = 0;
        for (int s = 0; s < 64; s++) {
            int r = s >>> 3, f = s & 7;
            ROOK_MASK[s] = mask(s, ROOK_D);
            BISHOP_MASK[s] = mask(s, BISHOP_D);
            for (int dr = -2; dr <= 2; dr++) for (int df = -2; df <= 2; df++) {
                if (dr * dr + df * df == 5 && inside(r + dr, f + df))
                    KNIGHT[s] |= 1L << ((r + dr) * 8 + f + df);
                if (dr * dr + df * df <= 2 && (dr != 0 || df != 0) && inside(r + dr, f + df))
                    KING[s] |= 1L << ((r + dr) * 8 + f + df);
            }
            if (r < 7) {
                if (f > 0) PAWN_W[s] |= 1L << (s + 7);
                if (f < 7) PAWN_W[s] |= 1L << (s + 9);
            }
            if (r > 0) {
                if (f > 0) PAWN_B[s] |= 1L << (s - 9);
                if (f < 7) PAWN_B[s] |= 1L << (s - 7);
            }
            ROOK_OFF[s] = rsize;
            rsize += 1 << ROOK_BITS[s];
            BISHOP_OFF[s] = bsize;
            bsize += 1 << BISHOP_BITS[s];
        }
        ROOK_OFF[64] = rsize;
        BISHOP_OFF[64] = bsize;
        ROOK_ATT = new long[rsize];
        BISHOP_ATT = new long[bsize];
        for (int s = 0; s < 64; s++) {
            fill(s, ROOK_MASK[s], ROOK_MAGIC[s], ROOK_BITS[s], ROOK_ATT, ROOK_OFF[s], ROOK_D);
            fill(s, BISHOP_MASK[s], BISHOP_MAGIC[s], BISHOP_BITS[s], BISHOP_ATT, BISHOP_OFF[s], BISHOP_D);
        }
    }

    static boolean inside(int r, int f) { return r >= 0 && r < 8 && f >= 0 && f < 8; }

    /** Relevant occupancy: ray squares, minus the last square of each ray. */
    static long mask(int sq, int[][] dirs) {
        long m = 0;
        int r = sq >>> 3, f = sq & 7;
        for (int[] d : dirs) {
            int rr = r + d[0], ff = f + d[1];
            for (;;) {
                int nr = rr + d[0], nf = ff + d[1];
                if (!inside(nr, nf)) break;
                m |= 1L << (rr * 8 + ff);
                rr = nr; ff = nf;
            }
        }
        return m;
    }

    static void fill(int sq, long mask, long magic, int bits, long[] table, int off, int[][] dirs) {
        long sub = 0;
        do {
            int idx = (int) (((sub * magic) >>> (64 - bits)) & ((1L << bits) - 1));
            table[off + idx] = slide(sq, sub, dirs);
            sub = (sub - mask) & mask;
        } while (sub != 0);
    }

    /** Reference slider attacks (init only). */
    static long slide(int sq, long occ, int[][] dirs) {
        long a = 0;
        int r = sq >>> 3, f = sq & 7;
        for (int[] d : dirs) {
            int rr = r + d[0], ff = f + d[1];
            while (inside(rr, ff)) {
                int s = rr * 8 + ff;
                a |= 1L << s;
                if ((occ >>> s & 1) != 0) break;
                rr += d[0]; ff += d[1];
            }
        }
        return a;
    }

    static long rookAtt(int sq, long occ) {
        return ROOK_ATT[ROOK_OFF[sq] + (int) (((occ & ROOK_MASK[sq]) * ROOK_MAGIC[sq]) >>> (64 - ROOK_BITS[sq]))];
    }

    static long bishopAtt(int sq, long occ) {
        return BISHOP_ATT[BISHOP_OFF[sq] + (int) (((occ & BISHOP_MASK[sq]) * BISHOP_MAGIC[sq]) >>> (64 - BISHOP_BITS[sq]))];
    }

    // -- shifts (mask before shifting: java long shifts wrap at 64 bits) ------
    static long n(long x) { return x << 8; }
    static long s(long x) { return x >>> 8; }
    static long ne(long x) { return (x & NOT_H) << 9; }
    static long nw(long x) { return (x & NOT_A) << 7; }
    static long se(long x) { return (x & NOT_H) >>> 7; }
    static long sw(long x) { return (x & NOT_A) >>> 9; }
    static long e(long x) { return (x & NOT_H) << 1; }
    static long w(long x) { return (x & NOT_A) >>> 1; }

    static String sqName(int sq) {
        return "" + (char) ('a' + (sq & 7)) + (char) ('1' + (sq >>> 3));
    }
}
