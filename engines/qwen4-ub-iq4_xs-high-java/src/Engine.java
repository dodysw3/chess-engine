import java.io.*;
import java.util.*;

/**
 * qwen4-ub-iq4_xs-high-java — Java chess engine, JSON-lines protocol.
 *
 * Board: 64-array, index 0 = a8 ... 63 = h1. Pieces: +1..+6 white P N B R Q K,
 * negative black. Rules mirror the corrected shared verifier: en passant
 * captures the pawn on the origin rank / destination file, castling requires
 * the rook present and both start and transit squares unattacked, castling
 * rights update on king/rook moves and rook captures on home squares.
 */
public class Engine {

    static final int WHITE = 0, BLACK = 1;
    static final int PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
    static final int MATE = 1000000, INF = 10000000;

    // move packing: from(6) | to(6) | promo(3) | flag(2); flag 1=ep 2=castle-k 3=castle-q
    static final int F_EP = 1, F_CK = 2, F_CQ = 3;

    int[] bd = new int[64];
    int side;          // 0 white, 1 black
    int castle;        // 1 K, 2 Q, 4 k, 8 q
    int epSq = -1;
    int halfmove;

    // undo stack
    int[] uCap = new int[1024], uCastle = new int[1024], uEp = new int[1024], uHalf = new int[1024];
    int undoTop;

    // Zobrist
    long[][] zPiece = new long[64][13];
    long[] zSide = new long[2];
    long[] zCastle = new long[16];
    long[] zEp = new long[8];
    long hash;

    // TT
    int TT_BITS = 20, TT_SIZE = 1 << 20;
    long[] ttKey = new long[TT_SIZE];
    int[] ttMove = new int[TT_SIZE];
    int[] ttScore = new int[TT_SIZE];
    byte[] ttDepth = new byte[TT_SIZE];
    byte[] ttFlag = new byte[TT_SIZE]; // 0 exact, 1 lower, 2 upper

    // search state
    long deadline;
    boolean aborted;
    int nodes;
    int[] killers = new int[128];
    int[] hist = new int[13 * 64];

    static final int[] KNIGHT_D = {16, 19, 21, 12, -12, -19, -21, -16}; // not used directly
    static final int[][] N_OFF = {{2, 1}, {1, 2}, {-1, 2}, {-2, 1}, {-2, -1}, {-1, -2}, {1, -2}, {2, -1}};
    static final int[][] B_DIR = {{-1, -1}, {-1, 1}, {1, -1}, {1, 1}};
    static final int[][] R_DIR = {{-1, 0}, {1, 0}, {0, -1}, {0, 1}};

    // ---------- FEN ----------
    void parseFen(String fen) {
        String[] p = fen.trim().split("\\s+");
        Arrays.fill(bd, 0);
        int i = 0;
        for (char ch : p[0].toCharArray()) {
            if (ch == '/') continue;
            if (Character.isDigit(ch)) { i += ch - '0'; continue; }
            bd[i++] = pieceChar(ch);
        }
        side = p.length > 1 && p[1].startsWith("b") ? BLACK : WHITE;
        castle = 0;
        String cr = p.length > 3 ? p[3] : "KQkq";
        if (cr.contains("K")) castle |= 1;
        if (cr.contains("Q")) castle |= 2;
        if (cr.contains("k")) castle |= 4;
        if (cr.contains("q")) castle |= 8;
        epSq = -1;
        if (p.length > 4 && p[4].length() == 2 && !p[4].equals("-")) epSq = sqIndex(p[4]);
        halfmove = p.length > 5 ? Integer.parseInt(p[5]) : 0;
        computeHash();
        undoTop = 0;
    }

    static int pieceChar(char c) {
        switch (c) {
            case 'P': return PAWN; case 'N': return KNIGHT; case 'B': return BISHOP;
            case 'R': return ROOK; case 'Q': return QUEEN; case 'K': return KING;
            case 'p': return -PAWN; case 'n': return -KNIGHT; case 'b': return -BISHOP;
            case 'r': return -ROOK; case 'q': return -QUEEN; case 'k': return -KING;
        }
        return 0;
    }

    static int sqIndex(String s) {
        return (8 - (s.charAt(1) - '0')) * 8 + (s.charAt(0) - 'a');
    }

    void computeHash() {
        hash = 0;
        for (int i = 0; i < 64; i++) if (bd[i] != 0) hash ^= zPiece[i][bd[i] + 6];
        if (side == BLACK) hash ^= zSide[1];
        hash ^= zCastle[castle];
        if (epSq >= 0) hash ^= zEp[epSq % 8];
    }

    // ---------- make / undo ----------
    void make(int m) {
        int from = m & 63, to = (m >>> 6) & 63, promo = (m >>> 12) & 7, flag = (m >>> 15) & 3;
        uCap[undoTop] = 0; uCastle[undoTop] = castle; uEp[undoTop] = epSq; uHalf[undoTop] = halfmove;
        hash ^= zPiece[from][bd[from] + 6];
        int cap = bd[to];
        if (flag == F_EP) {
            int capSq = (from / 8) * 8 + (to % 8);
            cap = bd[capSq];
            uCap[undoTop] = cap;
            bd[capSq] = 0;
            hash ^= zPiece[capSq][cap + 6];
        } else if (cap != 0) {
            uCap[undoTop] = cap;
            hash ^= zPiece[to][cap + 6];
        }
        int pc = bd[from];
        bd[from] = 0;
        bd[to] = promo != 0 ? (side == WHITE ? promo : -promo) : pc;
        hash ^= zPiece[to][bd[to] + 6];
        // castling rights
        if (pc == KING) castle &= side == WHITE ? ~3 : ~12;
        if (from == 56 || to == 56) castle &= ~2;
        if (from == 63 || to == 63) castle &= ~1;
        if (from == 0 || to == 0) castle &= ~8;
        if (from == 7 || to == 7) castle &= ~4;
        hash ^= zCastle[castle];
        // rook shift for castling
        if (flag == F_CK) {
            int r = side == WHITE ? 63 : 7;
            hash ^= zPiece[to + 1][bd[to + 1] + 6];
            bd[to - 1] = bd[r]; bd[r] = 0;
            hash ^= zPiece[to - 1][bd[to - 1] + 6];
        } else if (flag == F_CQ) {
            int r = side == WHITE ? 56 : 0;
            hash ^= zPiece[to - 2][bd[to - 2] + 6];
            bd[to + 1] = bd[r]; bd[r] = 0;
            hash ^= zPiece[to + 1][bd[to + 1] + 6];
        }
        // ep target
        int newEp = -1;
        if (Math.abs(pc) == PAWN && Math.abs(to - from) == 16) newEp = (from + to) / 2;
        if (epSq >= 0) hash ^= zEp[epSq % 8];
        epSq = newEp;
        if (epSq >= 0) hash ^= zEp[epSq % 8];
        halfmove = (Math.abs(pc) == PAWN || cap != 0) ? 0 : halfmove + 1;
        hash ^= zSide[side];
        side ^= 1;
        undoTop++;
    }

    void undo(int m) {
        undoTop--;
        int from = m & 63, to = (m >>> 6) & 63, promo = (m >>> 12) & 7, flag = (m >>> 15) & 3;
        side ^= 1;
        hash ^= zSide[side];
        epSq = uEp[undoTop];
        if (epSq >= 0) hash ^= zEp[epSq % 8];
        castle = uCastle[undoTop];
        hash ^= zCastle[castle];
        halfmove = uHalf[undoTop];
        int pc = promo != 0 ? (side == WHITE ? PAWN : -PAWN) : bd[to];
        bd[to] = 0;
        bd[from] = pc;
        hash ^= zPiece[to][pc + 6];
        hash ^= zPiece[from][pc + 6];
        if (flag == F_CK) {
            int r = side == WHITE ? 63 : 7;
            hash ^= zPiece[to - 1][bd[to - 1] + 6];
            bd[r] = bd[to - 1];
            bd[to - 1] = 0;
            hash ^= zPiece[r][bd[r] + 6];
        } else if (flag == F_CQ) {
            int r = side == WHITE ? 56 : 0;
            hash ^= zPiece[to + 1][bd[to + 1] + 6];
            bd[r] = bd[to + 1];
            bd[to + 1] = 0;
            hash ^= zPiece[r][bd[r] + 6];
        }
        if (uCap[undoTop] != 0) {
            int capSq = flag == F_EP ? (from / 8) * 8 + (to % 8) : to;
            bd[capSq] = uCap[undoTop];
            hash ^= zPiece[capSq][uCap[undoTop] + 6];
        }
    }

    // ---------- attacks ----------
    boolean attacked(int sq, boolean byWhite) {
        int r = sq / 8, c = sq % 8;
        // pawns
        int dr = byWhite ? 1 : -1;
        if (r + dr >= 0 && r + dr < 8) {
            if (c > 0 && bd[(r + dr) * 8 + c - 1] == (byWhite ? PAWN : -PAWN)) return true;
            if (c < 7 && bd[(r + dr) * 8 + c + 1] == (byWhite ? PAWN : -PAWN)) return true;
        }
        // knights
        for (int[] o : N_OFF) {
            int rr = r + o[0], cc = c + o[1];
            if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && bd[rr * 8 + cc] == (byWhite ? KNIGHT : -KNIGHT)) return true;
        }
        // king
        for (int dr2 = -1; dr2 <= 1; dr2++) for (int dc = -1; dc <= 1; dc++) {
            if (dr2 == 0 && dc == 0) continue;
            int rr = r + dr2, cc = c + dc;
            if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && bd[rr * 8 + cc] == (byWhite ? KING : -KING)) return true;
        }
        // sliders
        for (int[] d : B_DIR) {
            int rr = r + d[0], cc = c + d[1];
            while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) {
                int p = bd[rr * 8 + cc];
                if (p != 0) {
                    if (p == (byWhite ? BISHOP : -BISHOP) || p == (byWhite ? QUEEN : -QUEEN)) return true;
                    break;
                }
                rr += d[0]; cc += d[1];
            }
        }
        for (int[] d : R_DIR) {
            int rr = r + d[0], cc = c + d[1];
            while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) {
                int p = bd[rr * 8 + cc];
                if (p != 0) {
                    if (p == (byWhite ? ROOK : -ROOK) || p == (byWhite ? QUEEN : -QUEEN)) return true;
                    break;
                }
                rr += d[0]; cc += d[1];
            }
        }
        return false;
    }

    int kingSq(boolean white) {
        int k = white ? KING : -KING;
        for (int i = 0; i < 64; i++) if (bd[i] == k) return i;
        return -1;
    }

    // ---------- move generation ----------
    int[] mvBuf = new int[128];

    int genMoves() {
        int n = 0;
        int us = side, them = 1 - side;
        int pUp = us == WHITE ? 1 : -1;
        for (int from = 0; from < 64; from++) {
            int p = bd[from];
            if (p == 0 || (p > 0) != (us == WHITE)) continue;
            int r = from / 8, c = from % 8;
            int u = Math.abs(p);
            if (u == PAWN) {
                int d = us == WHITE ? -1 : 1;
                int last = us == WHITE ? 0 : 7;
                int start = us == WHITE ? 6 : 1;
                int rr = r + d;
                if (rr >= 0 && rr < 8 && bd[rr * 8 + c] == 0) {
                    int to = rr * 8 + c;
                    if (rr == last) {
                        for (int pr = QUEEN; pr >= KNIGHT; pr--) mvBuf[n++] = from | (to << 6) | (pr << 12);
                    } else {
                        mvBuf[n++] = from | (to << 6);
                        if (r == start && bd[(r + 2 * d) * 8 + c] == 0) mvBuf[n++] = from | ((r + 2 * d) * 8 + c) << 6;
                    }
                }
                for (int dc = -1; dc <= 1; dc += 2) {
                    int cc = c + dc;
                    if (cc < 0 || cc > 7) continue;
                    rr = r + d;
                    if (rr < 0 || rr > 7) continue;
                    int to = rr * 8 + cc;
                    int q = bd[to];
                    if (q != 0 && (q > 0) != (us == WHITE)) {
                        if (rr == last) {
                            for (int pr = QUEEN; pr >= KNIGHT; pr--) mvBuf[n++] = from | (to << 6) | (pr << 12);
                        } else mvBuf[n++] = from | (to << 6);
                    } else if (q == 0 && to == epSq) {
                        mvBuf[n++] = from | (to << 6) | (F_EP << 15);
                    }
                }
            } else if (u == KNIGHT) {
                for (int[] o : N_OFF) {
                    int rr = r + o[0], cc = c + o[1];
                    if (rr < 0 || rr > 7 || cc < 0 || cc > 7) continue;
                    int to = rr * 8 + cc;
                    int q = bd[to];
                    if (q == 0 || (q > 0) != (us == WHITE)) mvBuf[n++] = from | (to << 6);
                }
            } else if (u == KING) {
                for (int dr = -1; dr <= 1; dr++) for (int dc = -1; dc <= 1; dc++) {
                    if (dr == 0 && dc == 0) continue;
                    int rr = r + dr, cc = c + dc;
                    if (rr < 0 || rr > 7 || cc < 0 || cc > 7) continue;
                    int to = rr * 8 + cc;
                    int q = bd[to];
                    if (q == 0 || (q > 0) != (us == WHITE)) mvBuf[n++] = from | (to << 6);
                }
                // castling: rook present, path empty, king not in check, transit not attacked
                int home = us == WHITE ? 60 : 4;
                int rook = us == WHITE ? ROOK : -ROOK;
                if (from == home && !attacked(home, us == BLACK)) {
                    if ((us == WHITE ? castle & 1 : castle & 4) != 0
                            && bd[home + 3] == rook && bd[home + 1] == 0 && bd[home + 2] == 0
                            && !attacked(home + 1, us == BLACK) && !attacked(home + 2, us == BLACK))
                        mvBuf[n++] = home | ((home + 2) << 6) | (F_CK << 15);
                    if ((us == WHITE ? castle & 2 : castle & 8) != 0
                            && bd[home - 4] == rook && bd[home - 1] == 0 && bd[home - 2] == 0 && bd[home - 3] == 0
                            && !attacked(home - 1, us == BLACK) && !attacked(home - 2, us == BLACK))
                        mvBuf[n++] = home | ((home - 2) << 6) | (F_CQ << 15);
                }
            } else {
                int[][] dirs = u == BISHOP ? B_DIR : u == ROOK ? R_DIR : new int[][]{
                        {-1, -1}, {-1, 1}, {1, -1}, {1, 1}, {-1, 0}, {1, 0}, {0, -1}, {0, 1}};
                for (int[] d : dirs) {
                    int rr = r + d[0], cc = c + d[1];
                    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) {
                        int to = rr * 8 + cc;
                        int q = bd[to];
                        if (q == 0) mvBuf[n++] = from | (to << 6);
                        else {
                            if ((q > 0) != (us == WHITE)) mvBuf[n++] = from | (to << 6);
                            break;
                        }
                        rr += d[0]; cc += d[1];
                    }
                }
            }
        }
        return n;
    }

    // legal move list (filtered)
    int[] legBuf = new int[128];

    int genLegal() {
        int n = genMoves(), k = 0;
        for (int i = 0; i < n; i++) {
            int m = mvBuf[i];
            make(m);
            if (!attacked(kingSq(side == WHITE), side == BLACK))
                legBuf[k++] = m;
            undo(m);
        }
        return k;
    }

    // ---------- eval ----------
    static final int[] PST_P = {
            0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10,
            5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5,
            5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0};
    static final int[] PST_N = {
            -50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40,
            -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30,
            -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30,
            -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50};
    static final int[] PST_B = {
            -20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10,
            -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10,
            -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10,
            -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20};
    static final int[] PST_R = {
            0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5,
            -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5,
            -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0};
    static final int[] PST_Q = {
            -20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10,
            -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5,
            -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20};
    static final int[] PST_K = {
            -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
            -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30,
            -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10,
            20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20};
    static final int[] PST_K_END = {
            -50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30,
            -30,-10,20,30,30,20,-10,-30, -30,-10,30,40,40,30,-10,-30,
            -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30,
            -30,-30,0,0,0,0,-30,-30, -50,-30,-30,-30,-30,-30,-30,-50};

    static final int VAL[] = {0, 100, 320, 330, 500, 900, 20000};

    int evaluate() {
        int phase = 0;
        for (int i = 0; i < 64; i++) {
            int p = bd[i];
            if (p == 0) continue;
            int u = Math.abs(p);
            if (u == KNIGHT || u == BISHOP) phase += 1;
            else if (u == ROOK) phase += 2;
            else if (u == QUEEN) phase += 4;
        }
        int endgame = phase <= 4 ? 1 : 0;
        int score = 0;
        int[] wPawn = new int[8], bPawn = new int[8];
        int wb = 0, bb = 0;
        for (int i = 0; i < 64; i++) {
            int p = bd[i];
            if (p == 0) continue;
            int u = Math.abs(p);
            int idx = p > 0 ? i : (i ^ 56);
            int v = VAL[u];
            if (u == KING) v += endgame == 1 ? PST_K_END[idx] : PST_K[idx];
            else v += (u == PAWN ? PST_P : u == KNIGHT ? PST_N : u == BISHOP ? PST_B : u == ROOK ? PST_R : PST_Q)[idx];
            score += p > 0 ? v : -v;
            if (u == PAWN) { if (p > 0) wPawn[i % 8]++; else bPawn[i % 8]++; }
            if (u == BISHOP) { if (p > 0) wb++; else bb++; }
        }
        for (int f = 0; f < 8; f++) {
            if (wPawn[f] > 1) score -= 12 * (wPawn[f] - 1);
            if (bPawn[f] > 1) score += 12 * (bPawn[f] - 1);
            if (wPawn[f] > 0 && (f == 0 || wPawn[f - 1] == 0) && (f == 7 || wPawn[f + 1] == 0)) score -= 14;
            if (bPawn[f] > 0 && (f == 0 || bPawn[f - 1] == 0) && (f == 7 || bPawn[f + 1] == 0)) score += 14;
        }
        if (wb >= 2) score += 30;
        if (bb >= 2) score -= 30;
        return side == WHITE ? score : -score;
    }

    // ---------- search ----------
    int quiesce(int alpha, int beta) {
        nodes++;
        if ((nodes & 2047) == 0 && System.nanoTime() > deadline) { aborted = true; return 0; }
        int stand = evaluate();
        if (stand >= beta) return beta;
        if (stand > alpha) alpha = stand;
        int n = genMoves(), k = 0;
        for (int i = 0; i < n; i++) {
            int m = mvBuf[i];
            int to = (m >>> 6) & 63;
            if (bd[to] != 0 || ((m >>> 12) & 7) != 0 || ((m >>> 15) & 3) == F_EP) mvBuf[k++] = m;
        }
        int[] qm = Arrays.copyOf(mvBuf, k);
        for (int i = 0; i < k; i++) {
            int m = qm[i];
            int capVal = bd[(m >>> 6) & 63] != 0 ? VAL[Math.abs(bd[(m >>> 6) & 63])] : 100;
            if (stand + capVal + 150 < alpha) continue; // delta pruning
            make(m);
            int s = -quiesce(-beta, -alpha);
            undo(m);
            if (aborted) return 0;
            if (s >= beta) return beta;
            if (s > alpha) alpha = s;
        }
        return alpha;
    }

    int search(int depth, int alpha, int beta, int ply) {
        nodes++;
        if ((nodes & 2047) == 0 && System.nanoTime() > deadline) { aborted = true; return 0; }
        int mask = TT_SIZE - 1;
        int ti = (int) (hash & mask);
        int ttm = 0;
        int origAlpha = alpha, origBeta = beta;
        if (ttKey[ti] == hash) {
            ttm = ttMove[ti];
            if (ttDepth[ti] >= depth) {
                int s = ttScore[ti];
                if (s > MATE - 1000) s += ply; else if (s < -MATE + 1000) s -= ply;
                if (ttFlag[ti] == 0) return s;
                if (ttFlag[ti] == 1 && s >= beta) return s;
                if (ttFlag[ti] == 2 && s <= alpha) return s;
            }
        }
        if (depth <= 0) return quiesce(alpha, beta);
        boolean inCheck = attacked(kingSq(side == WHITE), side == BLACK);
        if (inCheck) depth++; // check extension
        int n = genMoves();
        int best = -INF, moves = 0;
        int bestM = 0;
        // order: tt move, captures MVV-LVA, killers, history
        int[] ord = new int[n];
        int[] ordSc = new int[n];
        for (int i = 0; i < n; i++) {
            int m = mvBuf[i];
            int sc = 0;
            if (m == ttm) sc = 1000000;
            else {
                int to = (m >>> 6) & 63;
                if (bd[to] != 0) sc = 100000 + 10 * VAL[Math.abs(bd[to])] - VAL[Math.abs(bd[m & 63])];
                else if (m == killers[ply]) sc = 90000;
                else sc = hist[(m & 63) * 13 + Math.abs(bd[m & 63])];
            }
            ord[i] = m; ordSc[i] = sc;
        }
        // simple selection sort by score desc
        for (int i = 0; i < n; i++) for (int j = i + 1; j < n; j++)
            if (ordSc[j] > ordSc[i]) { int t = ord[i]; ord[i] = ord[j]; ord[j] = t; t = ordSc[i]; ordSc[i] = ordSc[j]; ordSc[j] = t; }
        for (int i = 0; i < n; i++) {
            int m = ord[i];
            make(m);
            if (attacked(kingSq(side == WHITE), side == BLACK)) { undo(m); continue; }
            moves++;
            int s = -search(depth - 1, -beta, -alpha, ply + 1);
            undo(m);
            if (aborted) return 0;
            if (s > best) { best = s; bestM = m; }
            if (s > alpha) alpha = s;
            if (alpha >= beta) {
                if (bd[(m >>> 6) & 63] == 0) {
                    killers[ply] = m;
                    hist[(m & 63) * 13 + Math.abs(bd[m & 63])] += depth * depth;
                }
                break;
            }
        }
        if (moves == 0) return inCheck ? -MATE + ply : 0;
        if (ttDepth[ti] < depth || ttKey[ti] != hash) {
            ttKey[ti] = hash; ttMove[ti] = bestM;
            ttScore[ti] = best > MATE - 1000 ? best - ply : best < -MATE + 1000 ? best + ply : best;
            ttDepth[ti] = (byte) depth;
            ttFlag[ti] = (byte) (best >= origBeta ? 1 : best <= origAlpha ? 2 : 0);
        }
        return best;
    }

    // ---------- root ----------
    String choose(String fen, String turn, List<String> sans) {
        parseFen(fen);
        int n = genLegal();
        // parse each SAN to a move by matching from/to/promo
        int[] rootMoves = new int[n];
        int rn = 0;
        for (String san : sans) {
            int[] mm = parseSan(san);
            if (mm == null) continue;
            for (int i = 0; i < n; i++) {
                int m = legBuf[i];
                if ((m & 63) == mm[0] && ((m >>> 6) & 63) == mm[1] && ((m >>> 12) & 7) == mm[2]) {
                    rootMoves[rn++] = m;
                    break;
                }
            }
        }
        if (rn == 0) return sans.get(0);
        // iterative deepening
        int best = rootMoves[0];
        long t0 = System.nanoTime();
        deadline = t0 + budgetNs;
        int[] scores = new int[rn];
        for (int d = 1; d <= 64; d++) {
            aborted = false;
            int alpha = -INF, beta = INF;
            int localBest = 0, localScore = -INF;
            for (int i = 0; i < rn; i++) {
                int m = rootMoves[i];
                make(m);
                int s = -search(d - 1, -beta, -alpha, 1);
                undo(m);
                if (aborted) break;
                scores[i] = s;
                if (s > localScore) { localScore = s; localBest = m; }
                if (s > alpha) alpha = s;
            }
            if (!aborted) {
                best = localBest;
                // reorder root for next iteration
                Integer[] idx = new Integer[rn];
                for (int i = 0; i < rn; i++) idx[i] = i;
                Arrays.sort(idx, (a, b) -> scores[b] - scores[a]);
                int[] tm = new int[rn];
                for (int i = 0; i < rn; i++) tm[i] = rootMoves[idx[i]];
                rootMoves = tm;
                if (localScore > MATE - 1000) break;
            } else if (localBest != 0 && d > 1) {
                // keep partial result only if it improved
                best = localBest;
            }
            if (System.nanoTime() > deadline) break;
        }
        // render SAN
        return moveToSan(best);
    }

    long budgetNs = 900_000_000L;

    // parse SAN -> {from,to,promo}; castling encoded via from/to of king
    int[] parseSan(String s) {
        s = s.trim();
        if (s.endsWith("+") || s.endsWith("#")) s = s.substring(0, s.length() - 1);
        if (s.equals("O-O") || s.equals("0-0")) return new int[]{side == WHITE ? 60 : 4, (side == WHITE ? 62 : 6), 0};
        if (s.equals("O-O-O") || s.equals("0-0-0")) return new int[]{side == WHITE ? 60 : 4, (side == WHITE ? 58 : 2), 0};
        int i = 0;
        int promo = 0;
        int ei = s.indexOf('=');
        if (ei >= 0) { promo = pieceChar(s.charAt(ei + 1)); s = s.substring(0, ei); }
        if (s.length() < 2) return null;
        int to = (8 - (s.charAt(s.length() - 1) - '0')) * 8 + (s.charAt(s.length() - 2) - 'a');
        String pre = s.substring(0, s.length() - 2);
        int piece = 0, file = -1, rank = -1;
        if (!pre.isEmpty()) {
            char c0 = pre.charAt(0);
            if (c0 >= 'N' && c0 <= 'K') { piece = pieceChar(c0); pre = pre.substring(1); }
            if (!pre.isEmpty()) {
                char c = pre.charAt(0);
                if (c >= 'a' && c <= 'h') file = c - 'a';
                else if (c >= '1' && c <= '8') rank = c - '1';
            }
        }
        // match against legal moves
        int n = genLegal();
        for (int k = 0; k < n; k++) {
            int m = legBuf[k];
            int from = m & 63;
            if (((m >>> 6) & 63) != to) continue;
            int pc = bd[from];
            if (Math.abs(pc) != (piece != 0 ? piece : PAWN)) continue;
            if (promo != 0 && ((m >>> 12) & 7) != promo) continue;
            if (file >= 0 && from % 8 != file) continue;
            if (rank >= 0 && from / 8 != rank) continue;
            return new int[]{from, to, promo};
        }
        return null;
    }

    String moveToSan(int m) {
        int from = m & 63, to = (m >>> 6) & 63, promo = (m >>> 12) & 7, flag = (m >>> 15) & 3;
        String f = sqName(from), t = sqName(to);
        if (flag == F_CK) return "O-O";
        if (flag == F_CQ) return "O-O-O";
        int pc = bd[from];
        int u = Math.abs(pc);
        StringBuilder sb = new StringBuilder();
        if (u == PAWN) {
            if (bd[to] != 0 || flag == F_EP) sb.append((char) ('a' + from % 8)).append('x');
        } else {
            sb.append(u == KNIGHT ? 'N' : u == BISHOP ? 'B' : u == ROOK ? 'R' : u == QUEEN ? 'Q' : 'K');
            // disambiguation
            int n = genLegal();
            boolean need = false;
            for (int k = 0; k < n; k++) {
                int mm = legBuf[k];
                if (mm == m) continue;
                if (((mm >>> 6) & 63) == to && Math.abs(bd[mm & 63]) == u) { need = true; break; }
            }
            if (need) {
                boolean fileClash = false, rankClash = false;
                for (int k = 0; k < n; k++) {
                    int mm = legBuf[k];
                    if (mm == m || ((mm >>> 6) & 63) != to || Math.abs(bd[mm & 63]) != u) continue;
                    if (mm % 8 == from % 8) fileClash = true;
                    if (mm / 8 == from / 8) rankClash = true;
                }
                if (!fileClash) sb.append((char) ('a' + from % 8));
                else if (!rankClash) sb.append((char) ('1' + from / 8));
                else sb.append(f);
            }
            if (bd[to] != 0) sb.append('x');
        }
        sb.append(t);
        if (promo != 0) sb.append('=').append(promo == QUEEN ? 'Q' : promo == ROOK ? 'R' : promo == BISHOP ? 'B' : 'N');
        return sb.toString();
    }

    static String sqName(int i) {
        return "" + (char) ('a' + i % 8) + (char) ('1' + (7 - i / 8));
    }

    // ---------- protocol ----------
    public static void main(String[] args) throws Exception {
        Engine e = new Engine();
        Random rnd = new Random(12345);
        for (int i = 0; i < 64; i++) for (int j = 0; j < 13; j++) e.zPiece[i][j] = rnd.nextLong();
        for (int i = 0; i < 2; i++) e.zSide[i] = rnd.nextLong();
        for (int i = 0; i < 16; i++) e.zCastle[i] = rnd.nextLong();
        for (int i = 0; i < 8; i++) e.zEp[i] = rnd.nextLong();
        for (String a : args) {
            if (a.startsWith("--budget-ms")) { /* handled below */ }
        }
        long budget = 900;
        for (int i = 0; i < args.length; i++) {
            if (args[i].equals("--budget-ms") && i + 1 < args.length) budget = Long.parseLong(args[i + 1]);
        }
        e.budgetNs = budget * 1_000_000L;
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
        StringBuilder out = new StringBuilder();
        String line;
        while ((line = in.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            try {
                String fen = jsonStr(line, "fen");
                String turn = jsonStr(line, "turn");
                List<String> sans = jsonArr(line, "legal_moves");
                String san = e.choose(fen, turn, sans);
                System.out.println("{\"type\":\"move\",\"san\":\"" + san + "\"}");
            } catch (Exception ex) {
                ex.printStackTrace();
                System.out.println("{\"type\":\"move\",\"san\":\"" + fallback(line) + "\"}");
            }
            System.out.flush();
        }
    }

    static String jsonStr(String s, String key) {
        int i = s.indexOf("\"" + key + "\"");
        if (i < 0) return null;
        i = s.indexOf(':', i) + 1;
        while (s.charAt(i) == ' ') i++;
        int a = s.indexOf('"', i);
        int b = s.indexOf('"', a + 1);
        return s.substring(a + 1, b);
    }

    static List<String> jsonArr(String s, String key) {
        List<String> out = new ArrayList<>();
        int i = s.indexOf("\"" + key + "\"");
        if (i < 0) return out;
        i = s.indexOf('[', i);
        int j = i + 1;
        while (j < s.length() && s.charAt(j) != ']') {
            if (s.charAt(j) == '"') {
                int a = j + 1, b = s.indexOf('"', a);
                out.add(s.substring(a, b));
                j = b + 1;
            } else j++;
        }
        return out;
    }

    static String fallback(String line) {
        List<String> sans = jsonArr(line, "legal_moves");
        return sans.isEmpty() ? "e4" : sans.get(0);
    }
}