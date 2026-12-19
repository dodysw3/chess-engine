import java.util.SplittableRandom;

/** Position: piece bitboards + mailbox, incremental zobrist key. a1 = 0, h8 = 63. */
public final class Board {
    static final int WP = 0, WN = 1, WB = 2, WR = 3, WQ = 4, WK = 5;
    static final int BP = 6, BN = 7, BB = 8, BR = 9, BQ = 10, BK = 11, EMPTY = 12;
    static final int WHITE = 0, BLACK = 1;
    static final int START_FEN_HALFMOVE = 0;

    // move encoding
    // bits 0-5 from, 6-11 to, 12-15 moving piece, 16-19 captured piece (EMPTY=12), 20-22 promo
    // (1=N..4=Q), 23-25 flag: 0 normal, 1 double push, 2 en passant, 3 castle
    static final int F_DOUBLE = 1, F_EP = 2, F_CASTLE = 3;
    static int move(int from, int to, int piece, int captured, int promo, int flag) {
        return from | to << 6 | piece << 12 | captured << 16 | promo << 20 | flag << 23;
    }
    static int mFrom(int m) { return m & 63; }
    static int mTo(int m) { return m >>> 6 & 63; }
    static int mPiece(int m) { return m >>> 12 & 15; }
    static int mCap(int m) { return m >>> 16 & 15; }
    static int mPromo(int m) { return m >>> 20 & 7; }
    static int mFlag(int m) { return m >>> 23 & 7; }
    static boolean mIsCapture(int m) { return mCap(m) != EMPTY || mFlag(m) == F_EP; }
    static boolean mIsQuiet(int m) { return mCap(m) == EMPTY && mPromo(m) == 0; }
    static boolean mIsPromo(int m) { return mPromo(m) != 0; }
    static boolean mIsCastle(int m) { return mFlag(m) == F_CASTLE; }

    static String moveStr(int m) {
        String s = Att.sqName(mFrom(m)) + Att.sqName(mTo(m));
        if (mPromo(m) != 0) s += " nbrq".charAt(mPromo(m));
        return s;
    }

    // -- zobrist ------------------------------------------------------------
    static final long[][] Z_PIECE = new long[13][64];
    static final long[] Z_CASTLE = new long[16], Z_EP = new long[8];
    static long Z_SIDE;
    static {
        SplittableRandom r = new SplittableRandom(0x5EED_12C4_F00DL);
        for (long[] a : Z_PIECE) for (int i = 0; i < 64; i++) a[i] = r.nextLong();
        for (int i = 0; i < 16; i++) Z_CASTLE[i] = r.nextLong();
        for (int i = 0; i < 8; i++) Z_EP[i] = r.nextLong();
        Z_SIDE = r.nextLong();
    }

    // -- state --------------------------------------------------------------
    final long[] bb = new long[12];
    final byte[] sq = new byte[64];
    long occW, occB;
    int stm, castling, ep = -1, halfmove, kw, kb;
    long key;
    int ply;                      // distance from the search root

    // undo stack
    static final int MAX_PLY = 128;
    final long[] uKey = new long[MAX_PLY + 2];
    final int[] uCastle = new int[MAX_PLY + 2], uEp = new int[MAX_PLY + 2], uHalf = new int[MAX_PLY + 2];

    // Rights lost when a move touches a square (bits: 1=K, 2=Q, 4=k, 8=q).
    // CASTLE_KEEP_STD follows the laws of chess (used by perft). CASTLE_KEEP_API mirrors the repo's
    // shared verifier, which owns the rules in battles and on the server: its table drops "Q" when a move
    // touches d2 and "q" on d1, and a king move drops only its kingside right.
    static final int[] CASTLE_KEEP_STD = new int[64], CASTLE_KEEP_API = new int[64];
    static int[] CASTLE_KEEP = CASTLE_KEEP_API;
    // The verifier also does not test the squares the king passes through, only that it is not in check.
    static boolean STRICT_CASTLING = false;
    static {
        java.util.Arrays.fill(CASTLE_KEEP_STD, 15);
        CASTLE_KEEP_STD[0] = 13;   // a1
        CASTLE_KEEP_STD[4] = 12;   // e1
        CASTLE_KEEP_STD[7] = 14;   // h1
        CASTLE_KEEP_STD[56] = 7;   // a8
        CASTLE_KEEP_STD[60] = 3;   // e8
        CASTLE_KEEP_STD[63] = 11;  // h8
        java.util.Arrays.fill(CASTLE_KEEP_API, 15);
        CASTLE_KEEP_API[0] = 13;   // a1: Q
        CASTLE_KEEP_API[3] = 7;    // d1: q   (verifier quirk)
        CASTLE_KEEP_API[4] = 14;   // e1: K only (verifier keeps Q)
        CASTLE_KEEP_API[7] = 14;   // h1: K
        CASTLE_KEEP_API[11] = 13;  // d2: Q   (verifier quirk)
        CASTLE_KEEP_API[56] = 7;   // a8: q
        CASTLE_KEEP_API[60] = 11;  // e8: k only (verifier keeps q)
        CASTLE_KEEP_API[63] = 11;  // h8: k
    }

    long occ() { return occW | occB; }
    int kingSq(int c) { return c == WHITE ? kw : kb; }

    boolean inCheck() {
        return attacked(stm == WHITE ? kw : kb, stm ^ 1);
    }

    /** Is `sqt` attacked by colour `by`? */
    boolean attacked(int sqt, int by) {
        long occ = occW | occB;
        int o = by == WHITE ? 0 : 6;  // piece base for that colour (WP=0 -> BP=6)
        if ((by == WHITE ? Att.PAWN_B[sqt] & bb[WP] : Att.PAWN_W[sqt] & bb[BP]) != 0) return true;
        if ((Att.KNIGHT[sqt] & bb[WN + o]) != 0) return true;
        if ((Att.KING[sqt] & bb[WK + o]) != 0) return true;
        if ((Att.rookAtt(sqt, occ) & (bb[WR + o] | bb[WQ + o])) != 0) return true;
        if ((Att.bishopAtt(sqt, occ) & (bb[WB + o] | bb[WQ + o])) != 0) return true;
        return false;
    }

    /** All sliders (both colours) of `to`, used for x-ray discovery in SEE. */
    long rediscovered(int to, long occ) {
        long bq = bb[WB] | bb[BB] | bb[WQ] | bb[BQ], rq = bb[WR] | bb[BR] | bb[WQ] | bb[BQ];
        return (Att.bishopAtt(to, occ) & bq) | (Att.rookAtt(to, occ) & rq);
    }

    // -- setup ----------------------------------------------------------------
    void clear() {
        java.util.Arrays.fill(bb, 0);
        java.util.Arrays.fill(sq, (byte) EMPTY);
        occW = occB = 0; castling = 0; ep = -1; halfmove = 0; key = 0; ply = 0;
    }

    static int pieceOf(char c) {
        switch (c) {
            case 'P': return WP; case 'N': return WN; case 'B': return WB;
            case 'R': return WR; case 'Q': return WQ; case 'K': return WK;
            case 'p': return BP; case 'n': return BN; case 'b': return BB;
            case 'r': return BR; case 'q': return BQ; case 'k': return BK;
            default: return EMPTY;
        }
    }

    void addPiece(int p, int s) {
        bb[p] |= 1L << s;
        sq[s] = (byte) p;
        if (p >= 6) occB |= 1L << s; else occW |= 1L << s;
        if (p == WK) kw = s;
        if (p == BK) kb = s;
    }

    void computeKey() {
        long k = 0;
        for (int p = 0; p < 12; p++) {
            long x = bb[p];
            while (x != 0) { int s = Long.numberOfTrailingZeros(x); k ^= Z_PIECE[p][s]; x &= x - 1; }
        }
        if (stm == BLACK) k ^= Z_SIDE;
        k ^= Z_CASTLE[castling];
        if (ep >= 0) k ^= Z_EP[ep & 7];
        key = k;
    }

    /** FEN with 4-6 fields; the side to move may be w/b or white/black. */
    void setFen(String fen) {
        clear();
        String[] parts = fen.trim().split("\\s+");
        int s = 56, f = 0;
        for (char c : parts[0].toCharArray()) {
            if (c == '/') { s -= 16; f = 0; }
            else if (c >= '1' && c <= '8') { f += c - '0'; s += c - '0'; }
            else addPiece(pieceOf(c), s++);
        }
        stm = (parts[1].charAt(0) == 'b') ? BLACK : WHITE;
        if (parts.length > 2) for (char c : parts[2].toCharArray()) {
            if (c == 'K') castling |= 1;
            else if (c == 'Q') castling |= 2;
            else if (c == 'k') castling |= 4;
            else if (c == 'q') castling |= 8;
        }
        if (parts.length > 3 && parts[3].charAt(0) != '-') {
            ep = (parts[3].charAt(1) - '1') * 8 + (parts[3].charAt(0) - 'a');
        }
        if (parts.length > 4) { try { halfmove = Integer.parseInt(parts[4]); } catch (NumberFormatException e) { halfmove = 0; } }
        computeKey();
    }

    void copyFrom(Board o) {
        System.arraycopy(o.bb, 0, bb, 0, 12);
        System.arraycopy(o.sq, 0, sq, 0, 64);
        occW = o.occW; occB = o.occB; stm = o.stm; castling = o.castling; ep = o.ep;
        halfmove = o.halfmove; kw = o.kw; kb = o.kb; key = o.key; ply = o.ply;
    }

    boolean samePos(Board o) {
        if (stm != o.stm || castling != o.castling || ep != o.ep || occW != o.occW || occB != o.occB) return false;
        for (int p = 0; p < 12; p++) if (bb[p] != o.bb[p]) return false;
        return true;
    }

    String placement() {
        StringBuilder sb = new StringBuilder();
        for (int r = 7; r >= 0; r--) {
            int e = 0;
            for (int f = 0; f < 8; f++) {
                int p = sq[r * 8 + f];
                if (p == EMPTY) e++;
                else { if (e > 0) { sb.append((char) ('0' + e)); e = 0; } sb.append("PNBRQKpnbrqk".charAt(p)); }
            }
            if (e > 0) sb.append((char) ('0' + e));
            if (r > 0) sb.append('/');
        }
        return sb.toString();
    }

    // -- make / unmake ---------------------------------------------------------
    void makeNull() {
        if (ep >= 0) key ^= Z_EP[ep & 7];
        uEp[ply] = ep; uKey[ply] = key; uHalf[ply] = halfmove;
        ep = -1; halfmove++; stm ^= 1; key ^= Z_SIDE; ply++;
    }

    void unmakeNull() {
        ply--; stm ^= 1; ep = uEp[ply]; key = uKey[ply]; halfmove = uHalf[ply];
    }

    void make(int m) {
        int from = mFrom(m), to = mTo(m), piece = mPiece(m), captured = mCap(m);
        int promo = mPromo(m), flag = mFlag(m);
        uKey[ply] = key; uCastle[ply] = castling; uEp[ply] = ep; uHalf[ply] = halfmove;
        long k = key ^ Z_SIDE;
        if (ep >= 0) k ^= Z_EP[ep & 7];
        long fromBB = 1L << from, toBB = 1L << to;

        if (flag == F_CASTLE) {
            int back = (to & 7) == 6 ? to + 1 : to - 2, rto = (to & 7) == 6 ? to - 1 : to + 1;
            int rook = piece == WK ? WR : BR;
            long rf = 1L << back, rt = 1L << rto;
            bb[rook] ^= rf | rt; sq[back] = EMPTY; sq[rto] = (byte) rook;
            k ^= Z_PIECE[rook][back] ^ Z_PIECE[rook][rto];
            if (piece == WK) { occW ^= rf | rt; kw = to; } else { occB ^= rf | rt; kb = to; }
            bb[piece] ^= fromBB | toBB; sq[from] = EMPTY; sq[to] = (byte) piece;
            k ^= Z_PIECE[piece][from] ^ Z_PIECE[piece][to];
            if (piece == WK) occW ^= fromBB | toBB; else occB ^= fromBB | toBB;
            halfmove++;
        } else if (flag == F_EP) {
            int capSq = to + (stm == WHITE ? -8 : 8);
            long capBB = 1L << capSq;
            int capPawn = stm == WHITE ? BP : WP;
            bb[capPawn] ^= capBB; sq[capSq] = EMPTY;
            if (stm == WHITE) occB ^= capBB; else occW ^= capBB;
            k ^= Z_PIECE[capPawn][capSq];
            bb[piece] ^= fromBB | toBB; sq[from] = EMPTY; sq[to] = (byte) piece;
            k ^= Z_PIECE[piece][from] ^ Z_PIECE[piece][to];
            if (stm == WHITE) occW ^= fromBB | toBB; else occB ^= fromBB | toBB;
            halfmove = 0;
        } else {
            if (captured != EMPTY) {
                long capBB = toBB;
                bb[captured] ^= capBB;
                if (captured >= 6) occB ^= capBB; else occW ^= capBB;
                k ^= Z_PIECE[captured][to];
                halfmove = 0;
            } else {
                if (piece == WP || piece == BP) halfmove = 0; else halfmove++;
            }
            bb[piece] ^= fromBB;
            sq[from] = EMPTY;
            if (promo != 0) {
                int pp = promo + (piece >= 6 ? 6 : 0);
                bb[pp] ^= toBB; sq[to] = (byte) pp;
                k ^= Z_PIECE[piece][from] ^ Z_PIECE[pp][to];
            } else {
                bb[piece] ^= toBB; sq[to] = (byte) piece;
                k ^= Z_PIECE[piece][from] ^ Z_PIECE[piece][to];
            }
            if (piece >= 6) occB ^= fromBB | toBB; else occW ^= fromBB | toBB;
            if (piece == WK) kw = to;
            if (piece == BK) kb = to;
        }
        k ^= Z_CASTLE[castling];
        castling &= CASTLE_KEEP[from] & CASTLE_KEEP[to];
        k ^= Z_CASTLE[castling];
        ep = -1;
        if (flag == F_DOUBLE) {
            // only record ep when an enemy pawn could capture: keeps keys canonical
            long side = Att.e(toBB) | Att.w(toBB);
            if ((side & bb[stm == WHITE ? BP : WP]) != 0) {
                ep = from + (stm == WHITE ? 8 : -8);
                k ^= Z_EP[ep & 7];
            }
        }
        stm ^= 1;
        key = k;
        ply++;
    }

    void unmake(int m) {
        ply--;
        stm ^= 1;
        int from = mFrom(m), to = mTo(m), piece = mPiece(m), captured = mCap(m);
        int promo = mPromo(m), flag = mFlag(m);
        long fromBB = 1L << from, toBB = 1L << to;
        if (flag == F_CASTLE) {
            int back = (to & 7) == 6 ? to + 1 : to - 2, rto = (to & 7) == 6 ? to - 1 : to + 1;
            int rook = piece == WK ? WR : BR;
            long rf = 1L << back, rt = 1L << rto;
            bb[rook] ^= rf | rt; sq[rto] = EMPTY; sq[back] = (byte) rook;
            if (piece == WK) { occW ^= rf | rt; kw = from; } else { occB ^= rf | rt; kb = from; }
            bb[piece] ^= fromBB | toBB; sq[to] = EMPTY; sq[from] = (byte) piece;
            if (piece == WK) occW ^= fromBB | toBB; else occB ^= fromBB | toBB;
        } else if (flag == F_EP) {
            int capSq = to + (stm == WHITE ? -8 : 8);
            int capPawn = stm == WHITE ? BP : WP;
            long capBB = 1L << capSq;
            bb[capPawn] ^= capBB; sq[capSq] = (byte) capPawn;
            if (stm == WHITE) occB ^= capBB; else occW ^= capBB;
            bb[piece] ^= fromBB | toBB; sq[to] = EMPTY; sq[from] = (byte) piece;
            if (stm == WHITE) occW ^= fromBB | toBB; else occB ^= fromBB | toBB;
        } else {
            bb[piece] ^= fromBB; sq[from] = (byte) piece;
            if (promo != 0) {
                int pp = promo + (piece >= 6 ? 6 : 0);
                bb[pp] ^= toBB;
            } else {
                bb[piece] ^= toBB;
            }
            if (captured != EMPTY) {
                sq[to] = (byte) captured; bb[captured] ^= toBB;
                if (captured >= 6) occB ^= toBB; else occW ^= toBB;
            } else sq[to] = EMPTY;
            if (piece >= 6) occB ^= fromBB | toBB; else occW ^= fromBB | toBB;
            if (piece == WK) kw = from;
            if (piece == BK) kb = from;
        }
        key = uKey[ply]; castling = uCastle[ply]; ep = uEp[ply]; halfmove = uHalf[ply];
    }

    // -- move generation -------------------------------------------------------
    /** Pseudo-legal moves (castling fully checked). Returns count. */
    int genMoves(int[] out, int idx, boolean capturesOnly) {
        int n = idx;
        int us = stm, them = us ^ 1;
        long own = us == WHITE ? occW : occB, opp = us == WHITE ? occB : occW;
        long occ = own | opp, empty = ~occ, targets = capturesOnly ? opp : ~own;
        int o = us == WHITE ? 0 : 6;
        long pawns = bb[WP + o], knights = bb[WN + o], bishops = bb[WB + o], rooks = bb[WR + o], queens = bb[WQ + o];
        int up = us == WHITE ? 8 : -8;

        if (!capturesOnly) {
            if ((castling & (us == WHITE ? 1 : 4)) != 0 && (occ & (us == WHITE ? 0x60L : 0x6000000000000000L)) == 0
                    && (us == WHITE ? (sq[4] == WK && sq[7] == WR) : (sq[60] == BK && sq[63] == BR))
                    && !attacked(us == WHITE ? 4 : 60, them)
                    && (!STRICT_CASTLING || (!attacked(us == WHITE ? 5 : 61, them) && !attacked(us == WHITE ? 6 : 62, them)))) {
                out[n++] = move(us == WHITE ? 4 : 60, us == WHITE ? 6 : 62, WK + o, EMPTY, 0, F_CASTLE);
            }
            if ((castling & (us == WHITE ? 2 : 8)) != 0 && (occ & (us == WHITE ? 0x0EL : 0x0E00000000000000L)) == 0
                    && (us == WHITE ? (sq[4] == WK && sq[0] == WR) : (sq[60] == BK && sq[56] == BR))
                    && !attacked(us == WHITE ? 4 : 60, them)
                    && (!STRICT_CASTLING || (!attacked(us == WHITE ? 3 : 59, them) && !attacked(us == WHITE ? 2 : 58, them)))) {
                out[n++] = move(us == WHITE ? 4 : 60, us == WHITE ? 2 : 58, WK + o, EMPTY, 0, F_CASTLE);
            }
        }

        // pawn pushes
        long one = us == WHITE ? Att.n(pawns) & empty : Att.s(pawns) & empty;
        long two = us == WHITE ? Att.n(one & 0xFF0000L) & empty : Att.s(one & 0x0000FF0000000000L) & empty;
        long promoRank = us == WHITE ? 0xFF00000000000000L : 0xFFL;
        long pushes = capturesOnly ? one & promoRank : one;
        while (pushes != 0) {
            int to = Long.numberOfTrailingZeros(pushes);
            if ((toBB(to) & promoRank) != 0) {
                for (int pr = 4; pr >= 1; pr--) out[n++] = move(to - up, to, WP + o, EMPTY, pr, 0);
            } else out[n++] = move(to - up, to, WP + o, EMPTY, 0, 0);
            pushes &= pushes - 1;
        }
        if (!capturesOnly) while (two != 0) {
            int to = Long.numberOfTrailingZeros(two);
            out[n++] = move(to - 2 * up, to, WP + o, EMPTY, 0, F_DOUBLE);
            two &= two - 1;
        }
        // pawn captures
        long capL = us == WHITE ? Att.nw(pawns) & opp : Att.se(pawns) & opp;
        long capR = us == WHITE ? Att.ne(pawns) & opp : Att.sw(pawns) & opp;
        while (capL != 0) {
            int to = Long.numberOfTrailingZeros(capL), from = us == WHITE ? to - 7 : to + 7;
            if ((toBB(to) & promoRank) != 0) {
                for (int pr = 4; pr >= 1; pr--) out[n++] = move(from, to, WP + o, sq[to], pr, 0);
            } else out[n++] = move(from, to, WP + o, sq[to], 0, 0);
            capL &= capL - 1;
        }
        while (capR != 0) {
            int to = Long.numberOfTrailingZeros(capR), from = us == WHITE ? to - 9 : to + 9;
            if ((toBB(to) & promoRank) != 0) {
                for (int pr = 4; pr >= 1; pr--) out[n++] = move(from, to, WP + o, sq[to], pr, 0);
            } else out[n++] = move(from, to, WP + o, sq[to], 0, 0);
            capR &= capR - 1;
        }
        if (ep >= 0) {
            long epAtt = us == WHITE ? Att.PAWN_B[ep] & pawns : Att.PAWN_W[ep] & pawns;
            while (epAtt != 0) {
                int from = Long.numberOfTrailingZeros(epAtt);
                out[n++] = move(from, ep, WP + o, EMPTY, 0, F_EP);
                epAtt &= epAtt - 1;
            }
        }

        long kt;
        while (knights != 0) {
            int from = Long.numberOfTrailingZeros(knights);
            kt = Att.KNIGHT[from] & targets;
            while (kt != 0) { int to = Long.numberOfTrailingZeros(kt); out[n++] = move(from, to, WN + o, sq[to], 0, 0); kt &= kt - 1; }
            knights &= knights - 1;
        }
        while (bishops != 0) {
            int from = Long.numberOfTrailingZeros(bishops);
            kt = Att.bishopAtt(from, occ) & targets;
            while (kt != 0) { int to = Long.numberOfTrailingZeros(kt); out[n++] = move(from, to, WB + o, sq[to], 0, 0); kt &= kt - 1; }
            bishops &= bishops - 1;
        }
        while (rooks != 0) {
            int from = Long.numberOfTrailingZeros(rooks);
            kt = Att.rookAtt(from, occ) & targets;
            while (kt != 0) { int to = Long.numberOfTrailingZeros(kt); out[n++] = move(from, to, WR + o, sq[to], 0, 0); kt &= kt - 1; }
            rooks &= rooks - 1;
        }
        while (queens != 0) {
            int from = Long.numberOfTrailingZeros(queens);
            kt = (Att.bishopAtt(from, occ) | Att.rookAtt(from, occ)) & targets;
            while (kt != 0) { int to = Long.numberOfTrailingZeros(kt); out[n++] = move(from, to, WQ + o, sq[to], 0, 0); kt &= kt - 1; }
            queens &= queens - 1;
        }
        int from = us == WHITE ? kw : kb;
        kt = Att.KING[from] & targets;
        while (kt != 0) { int to = Long.numberOfTrailingZeros(kt); out[n++] = move(from, to, WK + o, sq[to], 0, 0); kt &= kt - 1; }
        return n - idx;
    }

    static long toBB(int sq) { return 1L << sq; }

    /** Legal moves: make, test own king, unmake. */
    int genLegal(int[] out) {
        int n = genMoves(out, 0, false);
        int k = 0;
        for (int i = 0; i < n; i++) {
            int m = out[i];
            make(m);
            boolean ok = !attacked(stm == WHITE ? kb : kw, stm);
            unmake(m);
            if (ok) out[k++] = m;
        }
        return k;
    }

    boolean isLegal(int m) {
        int[] tmp = new int[256];
        int n = genMoves(tmp, 0, false);
        for (int i = 0; i < n; i++) if ((tmp[i] & 0x7F) == (m & 0x7F) && mPromo(tmp[i]) == mPromo(m)) {
            make(tmp[i]);
            boolean ok = !attacked(stm == WHITE ? kb : kw, stm);
            unmake(tmp[i]);
            return ok;
        }
        return false;
    }

    /** SAN without check/mate suffix. */
    String san(int m) {
        int from = mFrom(m), to = mTo(m), piece = mPiece(m), promo = mPromo(m);
        if (mFlag(m) == F_CASTLE) return (to & 7) == 6 ? "O-O" : "O-O-O";
        StringBuilder sb = new StringBuilder();
        boolean pawn = piece == WP || piece == BP;
        if (!pawn) {
            sb.append("PNBRQK".charAt(piece % 6));
            // disambiguate against other legal moves of the same piece type to the same square
            long same = bb[piece] ^ (1L << from), occ = occ();
            long cand;
            switch (piece % 6) {
                case WN: cand = Att.KNIGHT[to] & same; break;
                case WB: cand = Att.bishopAtt(to, occ) & same; break;
                case WR: cand = Att.rookAtt(to, occ) & same; break;
                case WQ: cand = (Att.bishopAtt(to, occ) | Att.rookAtt(to, occ)) & same; break;
                default: cand = 0;
            }
            int sameFile = 0, sameRank = 0, others = 0;
            while (cand != 0) {
                int c = Long.numberOfTrailingZeros(cand);
                cand &= cand - 1;
                int x = move(c, to, piece, sq[to], 0, 0);
                make(x);
                boolean legal = !attacked(stm == WHITE ? kb : kw, stm);
                unmake(x);
                if (!legal) continue;
                others++;
                if ((c & 7) == (from & 7)) sameFile++;
                if ((c >>> 3) == (from >>> 3)) sameRank++;
            }
            if (others > 0) {
                if (sameFile == 0) sb.append((char) ('a' + (from & 7)));
                else if (sameRank == 0) sb.append((char) ('1' + (from >>> 3)));
                else sb.append(Att.sqName(from));
            }
        }
        if (mIsCapture(m)) {
            if (pawn) sb.append((char) ('a' + (from & 7)));
            sb.append('x');
        }
        sb.append(Att.sqName(to));
        if (promo != 0) sb.append('=').append("PNBRQK".charAt(promo));
        return sb.toString();
    }

    // -- perft -----------------------------------------------------------------
    long perft(int d) {
        if (d == 0) return 1;
        int[] ms = new int[256];
        int n = genMoves(ms, 0, false);
        long cnt = 0;
        for (int i = 0; i < n; i++) {
            make(ms[i]);
            if (!attacked(stm == WHITE ? kb : kw, stm)) cnt += d == 1 ? 1 : perft(d - 1);
            unmake(ms[i]);
        }
        return cnt;
    }
}
