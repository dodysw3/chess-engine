import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** A standalone Java chess searcher. Squares use the 0x88 mailbox layout. */
public final class Engine {
    private static final int INF = 32000;
    private static final int MATE = 30000;
    private static final int MAX_PLY = 128;
    private static final int[] VALUE = {0, 100, 325, 335, 510, 950, 20000};
    private static final int[] KNIGHT = {31, 33, 14, 18, -14, -18, -31, -33};
    private static final int[] BISHOP = {15, 17, -15, -17};
    private static final int[] ROOK = {1, -1, 16, -16};
    private static final int[] KING = {1, -1, 16, -16, 15, 17, -15, -17};
    private static final long[][] Z_PIECE = new long[13][128];
    private static final long[] Z_CASTLE = new long[16];
    private static final long[] Z_EP = new long[8];
    private static final long Z_SIDE;
    private static final int[] CASTLE_MASK = new int[128];

    static {
        long seed = 0x6a09e667f3bcc909L;
        for (int p = 1; p <= 12; p++) for (int s = 0; s < 128; s++) if ((s & 0x88) == 0) {
            seed = splitMix(seed); Z_PIECE[p][s] = seed;
        }
        for (int i = 0; i < 16; i++) { seed = splitMix(seed); Z_CASTLE[i] = seed; }
        for (int i = 0; i < 8; i++) { seed = splitMix(seed); Z_EP[i] = seed; }
        seed = splitMix(seed); Z_SIDE = seed;
        Arrays.fill(CASTLE_MASK, 15);
        CASTLE_MASK[4] = 12;       // e1: lose white rights
        CASTLE_MASK[0] = 13;       // a1: lose white queenside
        CASTLE_MASK[7] = 14;       // h1: lose white kingside
        CASTLE_MASK[116] = 3;      // e8: lose black rights
        CASTLE_MASK[112] = 7;      // a8: lose black queenside
        CASTLE_MASK[119] = 11;     // h8: lose black kingside
    }

    private static long splitMix(long x) {
        x += 0x9e3779b97f4a7c15L;
        long z = x;
        z = (z ^ (z >>> 30)) * 0xbf58476d1ce4e5b9L;
        z = (z ^ (z >>> 27)) * 0x94d049bb133111ebL;
        return z ^ (z >>> 31);
    }

    private static int pack(int from, int to, int promotion) {
        return (from << 14) | (to << 7) | promotion;
    }
    private static int from(int move) { return move >>> 14; }
    private static int to(int move) { return (move >>> 7) & 127; }
    private static int promotion(int move) { return move & 7; }
    private static int color(int piece) { return piece > 6 ? 1 : 0; }
    private static int type(int piece) { return piece > 6 ? piece - 6 : piece; }
    private static int piece(int side, int type) { return type + (side == 1 ? 6 : 0); }
    private static boolean valid(int sq) { return (sq & 0x88) == 0; }
    private static int epFile(int ep) { return ep < 0 ? -1 : ep & 7; }

    private static final class Position {
        final int[] board = new int[128];
        int side, rights, ep = -1, halfmove, fullmove;
        int kingW, kingB;
        long key;
        final long[] oldKey = new long[MAX_PLY];
        final int[] oldRights = new int[MAX_PLY], oldEp = new int[MAX_PLY];
        final int[] oldHalf = new int[MAX_PLY], oldKingW = new int[MAX_PLY], oldKingB = new int[MAX_PLY];
        final int[] oldCaptured = new int[MAX_PLY], oldCapSq = new int[MAX_PLY], oldMover = new int[MAX_PLY];
        final boolean[] nullMove = new boolean[MAX_PLY];

        Position(String fen) {
            String[] f = fen.trim().split("\\s+");
            if (f.length < 4) throw new IllegalArgumentException("bad FEN");
            String[] ranks = f[0].split("/");
            if (ranks.length != 8) throw new IllegalArgumentException("bad FEN board");
            for (int row = 0; row < 8; row++) {
                int file = 0, rank = 7 - row;
                for (int i = 0; i < ranks[row].length(); i++) {
                    char c = ranks[row].charAt(i);
                    if (c >= '1' && c <= '8') file += c - '0';
                    else {
                        int p = charPiece(c);
                        if (p == 0 || file >= 8) throw new IllegalArgumentException("bad FEN piece");
                        int sq = rank * 16 + file++;
                        board[sq] = p;
                        if (p == 6) kingW = sq;
                        if (p == 12) kingB = sq;
                    }
                }
                if (file != 8) throw new IllegalArgumentException("bad FEN rank");
            }
            side = f[1].equals("b") ? 1 : 0;
            rights = 0;
            if (f[2].contains("K")) rights |= 1;
            if (f[2].contains("Q")) rights |= 2;
            if (f[2].contains("k")) rights |= 4;
            if (f[2].contains("q")) rights |= 8;
            if (!f[3].equals("-")) ep = parseSquare(f[3]);
            halfmove = f.length > 4 ? parseInt(f[4], 0) : 0;
            fullmove = f.length > 5 ? parseInt(f[5], 1) : 1;
            key = Z_CASTLE[rights];
            for (int sq = 0; sq < 128; sq++) if (valid(sq) && board[sq] != 0) key ^= Z_PIECE[board[sq]][sq];
            if (ep >= 0) key ^= Z_EP[epFile(ep)];
            if (side == 1) key ^= Z_SIDE;
        }

        private static int parseInt(String s, int fallback) {
            try { return Integer.parseInt(s); } catch (Exception e) { return fallback; }
        }

        void make(int move, int ply) {
            int a = from(move), b = to(move), promo = promotion(move), mover = board[a];
            int oldEpSquare = ep, capturedSquare = b;
            oldKey[ply] = key; oldRights[ply] = rights; oldEp[ply] = ep;
            oldHalf[ply] = halfmove; oldKingW[ply] = kingW; oldKingB[ply] = kingB;
            oldMover[ply] = mover; nullMove[ply] = false;
            if (type(mover) == 1 && b == ep && board[b] == 0 && (a & 7) != (b & 7))
                capturedSquare = b + (side == 0 ? -16 : 16);
            int captured = board[capturedSquare];
            oldCaptured[ply] = captured; oldCapSq[ply] = capturedSquare;

            if (ep >= 0) key ^= Z_EP[epFile(ep)];
            key ^= Z_CASTLE[rights];
            key ^= Z_PIECE[mover][a];
            if (captured != 0) key ^= Z_PIECE[captured][capturedSquare];
            int moved = promo == 0 ? mover : piece(side, promo);
            board[a] = 0;
            if (capturedSquare != b) board[capturedSquare] = 0;
            board[b] = moved;
            key ^= Z_PIECE[moved][b];
            if (type(mover) == 6) {
                if (side == 0) kingW = b; else kingB = b;
                if (Math.abs(b - a) == 2) {
                    int rookFrom = b > a ? a + 3 : a - 4;
                    int rookTo = b > a ? a + 1 : a - 1;
                    int rook = board[rookFrom];
                    board[rookFrom] = 0; board[rookTo] = rook;
                    if (rook != 0) { key ^= Z_PIECE[rook][rookFrom]; key ^= Z_PIECE[rook][rookTo]; }
                }
            }
            rights &= CASTLE_MASK[a]; rights &= CASTLE_MASK[b];
            halfmove = (type(mover) == 1 || captured != 0) ? 0 : halfmove + 1;
            ep = -1;
            if (type(mover) == 1 && Math.abs(b - a) == 32) ep = (a + b) >>> 1;
            key ^= Z_CASTLE[rights];
            if (ep >= 0) key ^= Z_EP[epFile(ep)];
            side ^= 1; key ^= Z_SIDE;
            if (side == 0) fullmove++;
        }

        void unmake(int move, int ply) {
            int a = from(move), b = to(move), mover = oldMover[ply];
            side ^= 1;
            int moved = board[b];
            board[b] = 0;
            board[a] = mover;
            if (type(mover) == 6 && Math.abs(b - a) == 2) {
                int rookFrom = b > a ? a + 3 : a - 4;
                int rookTo = b > a ? a + 1 : a - 1;
                board[rookFrom] = board[rookTo]; board[rookTo] = 0;
            }
            if (oldCaptured[ply] != 0) board[oldCapSq[ply]] = oldCaptured[ply];
            rights = oldRights[ply]; ep = oldEp[ply]; halfmove = oldHalf[ply];
            kingW = oldKingW[ply]; kingB = oldKingB[ply]; key = oldKey[ply];
            if (side == 1) fullmove--;
        }

        void makeNull(int ply) {
            oldKey[ply] = key; oldEp[ply] = ep; oldHalf[ply] = halfmove;
            nullMove[ply] = true;
            if (ep >= 0) key ^= Z_EP[epFile(ep)];
            ep = -1; side ^= 1; key ^= Z_SIDE; halfmove++;
        }

        void unmakeNull(int ply) {
            side ^= 1; ep = oldEp[ply]; halfmove = oldHalf[ply]; key = oldKey[ply];
        }

        boolean inCheck(int who) { return attacked(who == 0 ? kingW : kingB, who ^ 1); }

        boolean attacked(int square, int bySide) {
            int pawn = piece(bySide, 1);
            int a = bySide == 0 ? square - 15 : square + 15;
            int b = bySide == 0 ? square - 17 : square + 17;
            if (valid(a) && board[a] == pawn) return true;
            if (valid(b) && board[b] == pawn) return true;
            int knight = piece(bySide, 2);
            for (int d : KNIGHT) { int s = square + d; if (valid(s) && board[s] == knight) return true; }
            int king = piece(bySide, 6);
            for (int d : KING) { int s = square + d; if (valid(s) && board[s] == king) return true; }
            for (int d : BISHOP) {
                for (int s = square + d; valid(s); s += d) {
                    int p = board[s];
                    if (p != 0) { if (color(p) == bySide && (type(p) == 3 || type(p) == 5)) return true; break; }
                }
            }
            for (int d : ROOK) {
                for (int s = square + d; valid(s); s += d) {
                    int p = board[s];
                    if (p != 0) { if (color(p) == bySide && (type(p) == 4 || type(p) == 5)) return true; break; }
                }
            }
            return false;
        }

        int generate(int[] out) {
            int n = 0, us = side, enemy = side ^ 1;
            for (int sq = 0; sq < 128; sq++) {
                if (!valid(sq)) { sq += 7; continue; }
                int p = board[sq];
                if (p == 0 || color(p) != us) continue;
                int t = type(p), file = sq & 7;
                if (t == 1) {
                    int step = us == 0 ? 16 : -16, startRank = us == 0 ? 1 : 6;
                    int lastRank = us == 0 ? 7 : 0, one = sq + step;
                    if (valid(one) && board[one] == 0) {
                        if ((one >>> 4) == lastRank) n = addPromotions(out, n, sq, one);
                        else {
                            out[n++] = pack(sq, one, 0);
                            int two = one + step;
                            if ((sq >>> 4) == startRank && board[two] == 0) out[n++] = pack(sq, two, 0);
                        }
                    }
                    int[] caps = us == 0 ? new int[]{15, 17} : new int[]{-15, -17};
                    for (int d : caps) {
                        int dst = sq + d;
                        if (!valid(dst) || Math.abs((dst & 7) - file) != 1) continue;
                        if ((board[dst] != 0 && color(board[dst]) == enemy) || dst == ep) {
                            if ((dst >>> 4) == lastRank) n = addPromotions(out, n, sq, dst);
                            else out[n++] = pack(sq, dst, 0);
                        }
                    }
                } else if (t == 2) {
                    for (int d : KNIGHT) { int dst = sq + d; if (valid(dst) && (board[dst] == 0 || color(board[dst]) != us)) out[n++] = pack(sq, dst, 0); }
                } else if (t == 6) {
                    for (int d : KING) { int dst = sq + d; if (valid(dst) && (board[dst] == 0 || color(board[dst]) != us)) out[n++] = pack(sq, dst, 0); }
                    int home = us == 0 ? 4 : 116;
                    if (sq == home && !inCheck(us)) {
                        int kingBit = us == 0 ? 1 : 4, queenBit = us == 0 ? 2 : 8;
                        int rook = piece(us, 4);
                        if ((rights & kingBit) != 0 && board[home + 3] == rook && board[home + 1] == 0 && board[home + 2] == 0
                                && !attacked(home + 1, enemy) && !attacked(home + 2, enemy)) out[n++] = pack(home, home + 2, 0);
                        if ((rights & queenBit) != 0 && board[home - 4] == rook && board[home - 1] == 0 && board[home - 2] == 0 && board[home - 3] == 0
                                && !attacked(home - 1, enemy) && !attacked(home - 2, enemy)) out[n++] = pack(home, home - 2, 0);
                    }
                } else {
                    int[] dirs = t == 3 ? BISHOP : t == 4 ? ROOK : KING;
                    int count = t == 5 ? 8 : dirs.length;
                    for (int i = 0; i < count; i++) {
                        int d = dirs[i];
                        for (int dst = sq + d; valid(dst); dst += d) {
                            if (board[dst] == 0) out[n++] = pack(sq, dst, 0);
                            else { if (color(board[dst]) != us) out[n++] = pack(sq, dst, 0); break; }
                        }
                    }
                }
            }
            return n;
        }

        private int addPromotions(int[] out, int n, int from, int to) {
            out[n++] = pack(from, to, 4); // queen
            out[n++] = pack(from, to, 3); // rook
            out[n++] = pack(from, to, 2); // bishop
            out[n++] = pack(from, to, 1); // knight
            return n;
        }

        int staticExchange(int move) {
            int victim = board[to(move)];
            if (type(board[from(move)]) == 1 && to(move) == ep && victim == 0) victim = piece(side ^ 1, 1);
            int gain = victim == 0 ? 0 : VALUE[type(victim)];
            int promo = promotion(move);
            if (promo != 0) gain += VALUE[promo] - VALUE[1];
            return gain - VALUE[type(board[from(move)])] / 12;
        }

        int evaluate() {
            int mg = 0, eg = 0, phase = 0;
            int[] pawnCount = new int[2 * 8];
            int[] bishopCount = new int[2];
            for (int sq = 0; sq < 128; sq++) {
                if (!valid(sq)) { sq += 7; continue; }
                int p = board[sq]; if (p == 0) continue;
                int c = color(p), t = type(p), file = sq & 7, rawRank = sq >>> 4;
                int rank = c == 0 ? rawRank : 7 - rawRank;
                int center = 7 - Math.abs(file * 2 - 7) - Math.abs(rawRank * 2 - 7);
                int sign = c == 0 ? 1 : -1;
                int material = VALUE[t];
                int pstMg = 0, pstEg = 0;
                switch (t) {
                    case 1:
                        pawnCount[c * 8 + file]++;
                        pstMg = rank * 7 + center * 2;
                        pstEg = rank * 12 + center;
                        break;
                    case 2:
                        pstMg = center * 8 - 18; pstEg = center * 5 - 8; phase += 1; break;
                    case 3:
                        pstMg = center * 5 + rank * 2; pstEg = center * 4 + rank; phase += 1; bishopCount[c]++; break;
                    case 4:
                        pstMg = rank * 2 + (rank == 6 ? 10 : 0); pstEg = center * 2; phase += 2; break;
                    case 5:
                        pstMg = center * 2; pstEg = center * 3; phase += 4; break;
                    case 6:
                        pstMg = -center * 7 - rank * 2; pstEg = center * 9;
                        break;
                }
                mg += sign * (material + pstMg);
                eg += sign * (material + pstEg);
            }
            phase = Math.min(24, phase);
            for (int c = 0; c < 2; c++) {
                int sign = c == 0 ? 1 : -1;
                int total = 0;
                for (int f = 0; f < 8; f++) total += pawnCount[c * 8 + f];
                mg += sign * Math.max(0, total - 8) * -7;
                eg += sign * Math.max(0, total - 8) * -10;
                for (int f = 0; f < 8; f++) {
                    int count = pawnCount[c * 8 + f];
                    if (count > 1) { mg -= sign * (count - 1) * 13; eg -= sign * (count - 1) * 18; }
                    if (count == 0) continue;
                    boolean neighbor = (f > 0 && pawnCount[c * 8 + f - 1] > 0) || (f < 7 && pawnCount[c * 8 + f + 1] > 0);
                    if (!neighbor) { mg -= sign * count * 10; eg -= sign * count * 12; }
                }
                if (bishopCount[c] >= 2) { mg += sign * 30; eg += sign * 42; }
            }
            // Passed-pawn bonuses and rook file activity.
            for (int sq = 0; sq < 128; sq++) {
                if (!valid(sq)) { sq += 7; continue; }
                int p = board[sq]; if (p == 0) continue;
                int t = type(p), c = color(p), f = sq & 7, r = sq >>> 4, sign = c == 0 ? 1 : -1;
                if (t == 1) {
                    boolean passed = true;
                    int step = c == 0 ? 16 : -16;
                    for (int ff = Math.max(0, f - 1); ff <= Math.min(7, f + 1) && passed; ff++) {
                        for (int rr = r + (c == 0 ? 1 : -1); rr >= 0 && rr < 8; rr += (c == 0 ? 1 : -1)) {
                            if (board[rr * 16 + ff] == piece(c ^ 1, 1)) { passed = false; break; }
                        }
                    }
                    if (passed) {
                        int advance = c == 0 ? r : 7 - r;
                        mg += sign * (advance * advance * 3 + 5);
                        eg += sign * (advance * advance * 7 + 8);
                    }
                } else if (t == 4) {
                    boolean own = false, enemy = false;
                    for (int rr = 0; rr < 8; rr++) {
                        int q = board[rr * 16 + f];
                        if (q != 0 && type(q) == 1) { if (color(q) == c) own = true; else enemy = true; }
                    }
                    if (!own) { mg += sign * (enemy ? 8 : 15); eg += sign * (enemy ? 10 : 20); }
                }
            }
            // King shelter and immediate danger are phase-sensitive.
            for (int c = 0; c < 2; c++) {
                int ks = c == 0 ? kingW : kingB, f = ks & 7, r = ks >>> 4, sign = c == 0 ? 1 : -1;
                int shieldRank = r + (c == 0 ? 1 : -1);
                int shelter = 0;
                if (shieldRank >= 0 && shieldRank < 8) for (int ff = Math.max(0, f - 1); ff <= Math.min(7, f + 1); ff++) {
                    if (board[shieldRank * 16 + ff] == piece(c, 1)) shelter += 1;
                }
                int danger = 0;
                for (int dr = -1; dr <= 1; dr++) for (int df = -1; df <= 1; df++) {
                    int rr = r + dr, ff = f + df;
                    if (rr >= 0 && rr < 8 && ff >= 0 && ff < 8 && attacked(rr * 16 + ff, c ^ 1)) danger++;
                }
                mg += sign * (shelter * 12 - danger * 8);
                eg += sign * (shelter * 3 - danger * 3);
            }
            int score = (mg * phase + eg * (24 - phase)) / 24;
            // Small pseudo-mobility term rewards active minor/major pieces.
            int mobility = 0;
            for (int sq = 0; sq < 128; sq++) {
                if (!valid(sq)) { sq += 7; continue; }
                int p = board[sq]; if (p == 0) continue;
                int t = type(p), c = color(p), m = 0;
                if (t == 2) {
                    for (int d : KNIGHT) { int dst = sq + d; if (valid(dst) && (board[dst] == 0 || color(board[dst]) != c)) m++; }
                } else if (t == 3 || t == 4 || t == 5) {
                    int[] dirs = t == 3 ? BISHOP : t == 4 ? ROOK : KING;
                    int num = t == 5 ? 8 : dirs.length;
                    for (int i = 0; i < num; i++) for (int dst = sq + dirs[i]; valid(dst); dst += dirs[i]) {
                        if (board[dst] == 0) m++;
                        else { if (color(board[dst]) != c) m++; break; }
                    }
                }
                int weight = t == 2 ? 4 : t == 3 ? 3 : 2;
                mobility += (c == 0 ? 1 : -1) * m * weight;
            }
            score += mobility;
            return (side == 0 ? score : -score) + 10;
        }
    }

    private static int charPiece(char c) {
        switch (c) {
            case 'P': return 1; case 'N': return 2; case 'B': return 3; case 'R': return 4; case 'Q': return 5; case 'K': return 6;
            case 'p': return 7; case 'n': return 8; case 'b': return 9; case 'r': return 10; case 'q': return 11; case 'k': return 12;
            default: return 0;
        }
    }
    private static int parseSquare(String s) {
        if (s.length() != 2) throw new IllegalArgumentException("bad square");
        return (s.charAt(1) - '1') * 16 + s.charAt(0) - 'a';
    }
    private static String squareName(int sq) { return "" + (char)('a' + (sq & 7)) + (char)('1' + (sq >>> 4)); }
    private static String moveName(int move) {
        String s = squareName(from(move)) + squareName(to(move));
        int p = promotion(move);
        if (p != 0) s += p == 1 ? "n" : p == 2 ? "b" : p == 3 ? "r" : "q";
        return s;
    }
    private static int parseMove(String s) {
        if (s.length() < 4) return 0;
        int promo = 0;
        if (s.length() > 4) {
            char c = Character.toLowerCase(s.charAt(4));
            promo = c == 'n' ? 1 : c == 'b' ? 2 : c == 'r' ? 3 : c == 'q' ? 4 : 0;
        }
        return pack(parseSquare(s.substring(0, 2)), parseSquare(s.substring(2, 4)), promo);
    }

    private static final class StopSearch extends RuntimeException {
        private static final long serialVersionUID = 1L;
    }

    private static final class Searcher {
        final Position pos;
        final long[] ttKey = new long[1 << 19];
        final int[] ttMove = new int[1 << 19], ttScore = new int[1 << 19];
        final byte[] ttDepth = new byte[1 << 19], ttFlag = new byte[1 << 19];
        final int[][] moves = new int[MAX_PLY][256];
        final int[][] moveScores = new int[MAX_PLY][256];
        final int[][] killers = new int[MAX_PLY][2];
        final int[][][] history = new int[2][128][128];
        final long[] path = new long[MAX_PLY];
        long deadline, nodes;
        int maxDepth;
        int rootBest;

        Searcher(Position p, int maxDepth) { pos = p; this.maxDepth = maxDepth; Arrays.fill(ttDepth, (byte)-1); }

        void timeCheck() {
            if (System.nanoTime() >= deadline) throw new StopSearch();
        }

        int searchRoot(int[] rootMoves, int count, int depth, int alpha, int beta) {
            int originalAlpha = alpha, best = rootMoves[0], bestScore = -INF;
            int tt = ttMove[(int)(pos.key & (ttMove.length - 1))];
            for (int i = 0; i < count; i++) {
                int m = rootMoves[i];
                moves[0][i] = m;
                moveScores[0][i] = moveScore(m, tt, 0);
            }
            path[0] = pos.key;
            int legalSeen = 0;
            for (int i = 0; i < count; i++) {
                select(moves[0], moveScores[0], i, count);
                int m = moves[0][i];
                pos.make(m, 0);
                if (pos.inCheck(pos.side ^ 1)) { pos.unmake(m, 0); continue; }
                legalSeen++;
                int score;
                try {
                    if (legalSeen == 1) score = -search(depth - 1, -beta, -alpha, 1, true);
                    else {
                        score = -search(depth - 1, -alpha - 1, -alpha, 1, true);
                        if (score > alpha && score < beta) score = -search(depth - 1, -beta, -alpha, 1, true);
                    }
                } finally { pos.unmake(m, 0); }
                if (score > bestScore) { bestScore = score; best = m; }
                if (score > alpha) alpha = score;
                if (alpha >= beta) break;
                timeCheck();
            }
            if (legalSeen == 0) return 0;
            rootBest = best;
            int idx = (int)(pos.key & (ttMove.length - 1));
            ttKey[idx] = pos.key; ttMove[idx] = best; ttScore[idx] = toTT(bestScore, 0);
            ttDepth[idx] = (byte)depth; ttFlag[idx] = (byte)(bestScore <= originalAlpha ? 2 : bestScore >= beta ? 1 : 0);
            return bestScore;
        }

        int search(int depth, int alpha, int beta, int ply, boolean allowNull) {
            nodes++;
            if ((nodes & 255) == 0 && System.nanoTime() >= deadline) throw new StopSearch();
            if (ply >= MAX_PLY - 2) return pos.evaluate();
            path[ply] = pos.key;
            if (isRepetition(ply)) return 0;
            boolean check = pos.inCheck(pos.side);
            if (pos.halfmove >= 100) return 0;
            if (depth <= 0) return quiescence(alpha, beta, ply, 0);
            if (check) depth++;

            int originalAlpha = alpha;
            int idx = (int)(pos.key & (ttMove.length - 1));
            int hashMove = 0;
            if (ttDepth[idx] >= 0 && ttKey[idx] == pos.key) {
                hashMove = ttMove[idx];
                int value = fromTT(ttScore[idx], ply);
                if (ttDepth[idx] >= depth) {
                    if (ttFlag[idx] == 0) return value;
                    if (ttFlag[idx] == 1 && value >= beta) return value;
                    if (ttFlag[idx] == 2 && value <= alpha) return value;
                }
            }
            int staticEval = pos.evaluate();
            if (!check && depth <= 3 && staticEval - (95 * depth) >= beta) return staticEval - 95 * depth;

            if (allowNull && !check && depth >= 3 && staticEval >= beta && hasNonPawnMaterial(pos.side)) {
                pos.makeNull(ply);
                int score;
                try { score = -search(depth - 1 - (depth >= 6 ? 3 : 2), -beta, -beta + 1, ply + 1, false); }
                finally { pos.unmakeNull(ply); }
                if (score >= beta) return score;
            }

            int[] list = moves[ply];
            int count = pos.generate(list);
            for (int i = 0; i < count; i++) moveScores[ply][i] = moveScore(list[i], hashMove, ply);
            int legal = 0, bestMove = 0, bestScore = -INF;
            for (int i = 0; i < count; i++) {
                select(list, moveScores[ply], i, count);
                int m = list[i], a = from(m), b = to(m), mover = pos.board[a];
                boolean tactical = pos.board[b] != 0 || (type(mover) == 1 && b == pos.ep) || promotion(m) != 0;
                int see = tactical ? pos.staticExchange(m) : 0;
                if (!check && depth <= 3 && legal > 0 && !tactical && staticEval + 120 * depth < alpha) continue;
                if (!check && tactical && see < -120 * depth && depth <= 3) continue;
                pos.make(m, ply);
                if (pos.inCheck(pos.side ^ 1)) { pos.unmake(m, ply); continue; }
                legal++;
                int score;
                int reduction = 0;
                if (!check && depth >= 3 && legal >= 4 && !tactical && type(mover) != 6) {
                    reduction = 1 + (depth >= 6 && legal >= 10 ? 1 : 0) + (legal >= 20 ? 1 : 0);
                    reduction = Math.min(reduction, depth - 2);
                }
                try {
                    if (legal == 1) score = -search(depth - 1, -beta, -alpha, ply + 1, true);
                    else {
                        score = -search(depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, true);
                        if (score > alpha && reduction > 0) score = -search(depth - 1, -alpha - 1, -alpha, ply + 1, true);
                        if (score > alpha && score < beta) score = -search(depth - 1, -beta, -alpha, ply + 1, true);
                    }
                } finally { pos.unmake(m, ply); }
                if (score > bestScore) { bestScore = score; bestMove = m; }
                if (score > alpha) {
                    alpha = score;
                    if (!tactical) updateQuiet(m, ply, depth);
                } else if (!tactical) {
                    int h = history[pos.side][a][b] - depth * depth;
                    history[pos.side][a][b] = Math.max(-20000, h);
                }
                if (alpha >= beta) break;
            }
            if (legal == 0) return check ? -MATE + ply : 0;
            int flag = bestScore <= originalAlpha ? 2 : bestScore >= beta ? 1 : 0;
            if (ttDepth[idx] < depth || ttKey[idx] != pos.key) {
                ttKey[idx] = pos.key; ttMove[idx] = bestMove; ttScore[idx] = toTT(bestScore, ply);
                ttDepth[idx] = (byte)Math.min(127, depth); ttFlag[idx] = (byte)flag;
            }
            return bestScore;
        }

        int quiescence(int alpha, int beta, int ply, int qply) {
            nodes++;
            if ((nodes & 255) == 0 && System.nanoTime() >= deadline) throw new StopSearch();
            if (ply >= MAX_PLY - 2 || qply >= 20) return pos.evaluate();
            boolean check = pos.inCheck(pos.side);
            int stand = pos.evaluate();
            if (!check) {
                if (stand >= beta) return stand;
                if (stand > alpha) alpha = stand;
            }
            int[] list = moves[ply];
            int count = pos.generate(list);
            for (int i = 0; i < count; i++) moveScores[ply][i] = moveScore(list[i], 0, ply);
            int legal = 0, searched = 0;
            for (int i = 0; i < count; i++) {
                select(list, moveScores[ply], i, count);
                int m = list[i], a = from(m), b = to(m), mover = pos.board[a];
                boolean tactical = pos.board[b] != 0 || (type(mover) == 1 && b == pos.ep) || promotion(m) != 0;
                if (!check && !tactical) continue;
                if (!check && promotion(m) == 0 && pos.staticExchange(m) < -100) continue;
                pos.make(m, ply);
                if (pos.inCheck(pos.side ^ 1)) { pos.unmake(m, ply); continue; }
                legal++;
                int score;
                try { score = -quiescence(-beta, -alpha, ply + 1, qply + 1); }
                finally { pos.unmake(m, ply); }
                searched++;
                if (score >= beta) return score;
                if (score > alpha) alpha = score;
            }
            if (check && legal == 0) return -MATE + ply;
            return check && searched == 0 ? -MATE + ply : alpha;
        }

        boolean isRepetition(int ply) {
            for (int i = ply - 2; i >= 0 && i >= ply - pos.halfmove; i -= 2)
                if (path[i] == pos.key) return true;
            return false;
        }

        boolean hasNonPawnMaterial(int side) {
            for (int sq = 0; sq < 128; sq++) if (valid(sq) && pos.board[sq] != 0 && color(pos.board[sq]) == side && type(pos.board[sq]) >= 2 && type(pos.board[sq]) <= 5) return true;
            return false;
        }

        int moveScore(int m, int hashMove, int ply) {
            if (m == hashMove && m != 0) return 2_000_000;
            int a = from(m), b = to(m), p = pos.board[a], captured = pos.board[b];
            if (type(p) == 1 && b == pos.ep && captured == 0) captured = piece(pos.side ^ 1, 1);
            if (captured != 0 || promotion(m) != 0) {
                int victimValue = captured == 0 ? 0 : VALUE[type(captured)];
                return 1_000_000 + victimValue * 16 - VALUE[type(p)] + (promotion(m) == 0 ? 0 : VALUE[promotion(m)]);
            }
            if (ply < MAX_PLY && killers[ply][0] == m) return 900_000;
            if (ply < MAX_PLY && killers[ply][1] == m) return 850_000;
            return history[pos.side][a][b];
        }

        void updateQuiet(int m, int ply, int depth) {
            int a = from(m), b = to(m), side = pos.side;
            int h = history[side][a][b] + depth * depth * 3;
            history[side][a][b] = Math.min(20000, h);
            if (ply < MAX_PLY && killers[ply][0] != m) {
                killers[ply][1] = killers[ply][0]; killers[ply][0] = m;
            }
        }

        void select(int[] list, int[] scores, int at, int count) {
            int best = at;
            for (int i = at + 1; i < count; i++) if (scores[i] > scores[best]) best = i;
            if (best != at) {
                int m = list[at]; list[at] = list[best]; list[best] = m;
                int s = scores[at]; scores[at] = scores[best]; scores[best] = s;
            }
        }

        int toTT(int score, int ply) { return score > MATE - 1000 ? score + ply : score < -MATE + 1000 ? score - ply : score; }
        int fromTT(int score, int ply) { return score > MATE - 1000 ? score - ply : score < -MATE + 1000 ? score + ply : score; }

        String choose(String fen, String rootLine, int timeMs) {
            List<String> allowedText = new ArrayList<>();
            for (String s : rootLine.split(",")) if (!s.isEmpty()) allowedText.add(s);
            if (allowedText.isEmpty()) return "";
            Set<Integer> allowed = new HashSet<>();
            int fallback = 0;
            for (String s : allowedText) { int m = parseMove(s); if (m != 0) { allowed.add(m); if (fallback == 0) fallback = m; } }
            if (fallback == 0) return allowedText.get(0);
            int[] pseudo = moves[0];
            int n = pos.generate(pseudo), count = 0;
            int[] roots = new int[256];
            for (int i = 0; i < n; i++) {
                int m = pseudo[i];
                if (!allowed.contains(m)) continue;
                pos.make(m, 0);
                boolean legal = !pos.inCheck(pos.side ^ 1);
                pos.unmake(m, 0);
                if (legal) roots[count++] = m;
            }
            if (count == 0) return allowedText.get(0);
            rootBest = roots[0];
            deadline = System.nanoTime() + timeMs * 1_000_000L;
            path[0] = pos.key;
            int completed = 0, previous = 0;
            for (int depth = 1; depth <= maxDepth; depth++) {
                try {
                    int alpha = depth >= 3 ? previous - 45 : -INF;
                    int beta = depth >= 3 ? previous + 45 : INF;
                    int score = searchRoot(roots, count, depth, alpha, beta);
                    if (score <= alpha || score >= beta) score = searchRoot(roots, count, depth, -INF, INF);
                    previous = score; completed = depth;
                } catch (StopSearch stop) { break; }
            }
            return moveName(rootBest);
        }
    }

    private static String handle(String line, int timeMs, int maxDepth) {
        int tab = line.indexOf('\t');
        if (tab < 0) return "";
        String fen = line.substring(0, tab), root = line.substring(tab + 1);
        try {
            Position p = new Position(fen);
            Searcher search = new Searcher(p, maxDepth);
            return search.choose(fen, root, timeMs);
        } catch (Throwable e) {
            String first = root.split(",", 2)[0];
            return first;
        }
    }

    public static void main(String[] args) throws Exception {
        int timeMs = args.length > 0 ? Integer.parseInt(args[0]) : 700;
        int maxDepth = args.length > 1 ? Integer.parseInt(args[1]) : 64;
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
        String line;
        while ((line = in.readLine()) != null) {
            String result = handle(line, Math.max(20, Math.min(850, timeMs)), Math.max(1, Math.min(100, maxDepth)));
            System.out.println(result);
            System.out.flush();
        }
    }
}
