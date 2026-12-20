/**
 * Iterative-deepening principal variation search with aspiration windows,
 * a transposition table, quiescence search (SEE pruned), null-move pruning,
 * late-move reductions, killer and history heuristics and a wall-clock budget.
 */
final class Search {
    static final int INF = 32000;
    static final int MATE = 31000;
    static final int MATE_BOUND = 30000;
    static final int MAX_PLY = 120;
    static final int EXACT = 1, LOWER = 2, UPPER = 3;
    static final int HIST_MAX = 200_000;

    private static final int[][] LMR = new int[64][64];

    static {
        for (int d = 1; d < 64; d++) {
            for (int m = 1; m < 64; m++) {
                LMR[d][m] = (int) (0.75 + Math.log(d) * Math.log(m) / 2.25);
            }
        }
    }

    private final Board b;
    private final TT tt;
    private final boolean debug;
    private long deadline;
    private long nodes;
    private boolean stopped;
    private boolean canStop;
    private final int[][] moves = new int[MAX_PLY + 2][256];
    private final int[][] scores = new int[MAX_PLY + 2][256];
    private final int[][] killers = new int[MAX_PLY + 2][2];
    private final int[][] hist = new int[64][64];
    private final int[] seeBuf = new int[40];
    private final int[] rootMv = new int[256];
    private final int[] rootSc = new int[256];
    private int nRoot;
    private int bestRoot;
    private int lastDepth;

    Search(Board b, TT tt, boolean debug) {
        this.b = b;
        this.tt = tt;
        this.debug = debug;
    }

    /**
     * Chooses a move among allowed[0..nAllowed) (encoded moves) within the budget.
     * Returns 0 only if no allowed move is legal.
     */
    int think(int[] allowed, int nAllowed, long budgetNs) {
        long start = System.nanoTime();
        deadline = start + budgetNs;
        nodes = 0;
        stopped = false;
        canStop = false;
        tt.newSearch();
        for (int[] k : killers) {
            k[0] = 0;
            k[1] = 0;
        }

        int[] gen = moves[0];
        int n = b.gen(gen, true);
        nRoot = 0;
        for (int i = 0; i < n; i++) {
            int m = gen[i];
            if (!contains(allowed, nAllowed, m)) continue;
            b.make(m);
            boolean legal = !b.inCheck(b.stm ^ 1);
            b.unmake();
            if (legal) rootMv[nRoot++] = m;
        }
        if (nRoot == 0) return 0;
        if (nRoot == 1) return rootMv[0];

        for (int i = 0; i < nRoot; i++) rootSc[i] = orderScore(rootMv[i], 0, 0);
        sortRoot();

        int bestMove = rootMv[0];
        int prev = 0;
        for (int depth = 1; depth < MAX_PLY - 2; depth++) {
            canStop = depth > 1;
            int delta = 25;
            int alpha = -INF, beta = INF;
            if (depth >= 5) {
                alpha = Math.max(-INF, prev - delta);
                beta = Math.min(INF, prev + delta);
            }
            int score;
            while (true) {
                score = searchRoot(alpha, beta, depth);
                if (stopped) break;
                if (score <= alpha) {
                    beta = (alpha + beta) / 2;
                    alpha = Math.max(-INF, score - delta);
                } else if (score >= beta) {
                    beta = Math.min(INF, score + delta);
                } else {
                    break;
                }
                delta += delta / 2;
            }
            // A timed-out iteration is discarded, so keep deepening until the hard deadline.
            if (stopped) break;
            bestMove = bestRoot;
            prev = score;
            lastDepth = depth;
            sortRoot();
            if (Math.abs(score) >= MATE_BOUND && depth >= 8) break;   // forced mate found and verified
        }
        if (debug) {
            System.err.printf("depth=%d nodes=%d ms=%d best=%s%n", lastDepth, nodes,
                    (System.nanoTime() - start) / 1_000_000, moveText(bestMove));
        }
        return bestMove;
    }

    private static boolean contains(int[] list, int n, int m) {
        for (int i = 0; i < n; i++) if (list[i] == m) return true;
        return false;
    }

    private static String moveText(int m) {
        String f = "" + (char) ('a' + (Board.from(m) & 7)) + (1 + (Board.from(m) >> 3));
        String t = "" + (char) ('a' + (Board.to(m) & 7)) + (1 + (Board.to(m) >> 3));
        return f + t;
    }

    private void sortRoot() {
        for (int i = 1; i < nRoot; i++) {
            int m = rootMv[i], s = rootSc[i];
            int j = i - 1;
            while (j >= 0 && rootSc[j] < s) {
                rootMv[j + 1] = rootMv[j];
                rootSc[j + 1] = rootSc[j];
                j--;
            }
            rootMv[j + 1] = m;
            rootSc[j + 1] = s;
        }
    }

    private int searchRoot(int alpha, int beta, int depth) {
        int best = -INF, bestM = rootMv[0];
        for (int i = 0; i < nRoot; i++) {
            int m = rootMv[i];
            b.make(m);
            int score;
            if (i == 0) {
                score = -negamax(-beta, -alpha, depth - 1, 1, true);
            } else {
                score = -negamax(-alpha - 1, -alpha, depth - 1, 1, true);
                if (score > alpha && score < beta) {
                    score = -negamax(-beta, -alpha, depth - 1, 1, true);
                }
            }
            b.unmake();
            if (stopped) return 0;
            rootSc[i] = score;
            if (score > best) {
                best = score;
                bestM = m;
                if (score > alpha) alpha = score;
                if (score >= beta) break;
            }
        }
        bestRoot = bestM;
        return best;
    }

    private void checkTime() {
        if (canStop && System.nanoTime() >= deadline) stopped = true;
    }

    private static int toTT(int s, int ply) {
        if (s >= MATE_BOUND) return s + ply;
        if (s <= -MATE_BOUND) return s - ply;
        return s;
    }

    private static int fromTT(int s, int ply) {
        if (s >= MATE_BOUND) return s - ply;
        if (s <= -MATE_BOUND) return s + ply;
        return s;
    }

    private int orderScore(int m, int ttMove, int ply) {
        if (m == ttMove) return 4_000_000;
        int from = Board.from(m), to = Board.to(m), fl = Board.flag(m), pr = Board.promo(m);
        if (pr != 0) return pr == Board.QUEEN ? 3_500_000 : -500_000;
        if (b.sq[to] != Board.NONE || fl == Board.F_EP) {
            int victim = fl == Board.F_EP ? Board.PAWN : b.sq[to] % 6;
            int attacker = b.sq[from] % 6;
            if (b.see(m, seeBuf) >= 0) return 3_000_000 + victim * 16 - attacker;
            return -1_000_000 + victim * 16 - attacker;
        }
        if (m == killers[ply][0]) return 2_000_000;
        if (m == killers[ply][1]) return 1_999_999;
        return hist[from][to];
    }

    private int mvvLva(int m) {
        int to = Board.to(m), fl = Board.flag(m), pr = Board.promo(m);
        if (pr == Board.QUEEN) return 100_000;
        int victim = fl == Board.F_EP ? Board.PAWN : b.sq[to] % 6;
        return victim * 16 - b.sq[Board.from(m)] % 6;
    }

    private void quietCutoff(int m, int ply, int depth, int[] mv, int upto) {
        if (killers[ply][0] != m) {
            killers[ply][1] = killers[ply][0];
            killers[ply][0] = m;
        }
        int bonus = depth * depth;
        bumpHistory(Board.from(m), Board.to(m), bonus);
        for (int j = 0; j < upto; j++) {
            int q = mv[j];
            if (!b.isCapture(q) && Board.promo(q) == 0) bumpHistory(Board.from(q), Board.to(q), -bonus);
        }
    }

    private void bumpHistory(int from, int to, int bonus) {
        int v = hist[from][to] + bonus;
        if (v > HIST_MAX) {
            for (int[] row : hist) for (int i = 0; i < 64; i++) row[i] /= 2;
            v = hist[from][to] + bonus;
        }
        hist[from][to] = Math.max(-HIST_MAX, Math.min(HIST_MAX, v));
    }

    private int negamax(int alpha, int beta, int depth, int ply, boolean allowNull) {
        if (stopped) return 0;
        if ((++nodes & 1023) == 0) {
            checkTime();
            if (stopped) return 0;
        }
        if (b.halfmove >= 100 || b.isRepetition() || b.insufficientMaterial()) return 0;
        alpha = Math.max(alpha, -MATE + ply);
        beta = Math.min(beta, MATE - ply - 1);
        if (alpha >= beta) return alpha;
        if (ply >= MAX_PLY - 1) return b.evaluate();

        final boolean pv = beta - alpha > 1;
        final boolean inCheck = b.inCheck(b.stm);
        if (inCheck) depth++;
        if (depth <= 0) return qsearch(alpha, beta, ply);

        final long key = b.key;
        int ttMove = 0;
        int ti = tt.find(key);
        if (ti >= 0) {
            ttMove = tt.move[ti];
            if (tt.depth[ti] >= depth) {
                int ts = fromTT(tt.score[ti], ply);
                int tf = tt.flag[ti];
                if (tf == EXACT || (tf == LOWER && ts >= beta) || (tf == UPPER && ts <= alpha)) return ts;
            }
        }

        final int eval = inCheck ? 0 : b.evaluate();
        if (!pv && !inCheck) {
            if (depth <= 6 && eval - 110 * depth >= beta) return eval;
            if (allowNull && depth >= 3 && eval >= beta && b.hasNonPawnMaterial(b.stm)) {
                int r = 3 + depth / 4 + Math.min(3, (eval - beta) / 180);
                b.makeNull();
                int s = -negamax(-beta, -beta + 1, depth - 1 - r, ply + 1, false);
                b.unmake();
                if (stopped) return 0;
                if (s >= beta) return s >= MATE_BOUND ? beta : s;
            }
        }
        if (ttMove == 0 && pv && depth >= 5) {
            negamax(alpha, beta, depth - 3, ply, false);
            if (stopped) return 0;
            ti = tt.find(key);
            if (ti >= 0) ttMove = tt.move[ti];
        }

        final int[] mv = moves[ply];
        final int[] sc = scores[ply];
        final int n = b.gen(mv, true);
        for (int i = 0; i < n; i++) sc[i] = orderScore(mv[i], ttMove, ply);

        int best = -INF, bestMove = 0, legal = 0;
        final int origAlpha = alpha;
        for (int i = 0; i < n; i++) {
            int bi = i;
            for (int j = i + 1; j < n; j++) if (sc[j] > sc[bi]) bi = j;
            if (bi != i) {
                int t = mv[i];
                mv[i] = mv[bi];
                mv[bi] = t;
                t = sc[i];
                sc[i] = sc[bi];
                sc[bi] = t;
            }
            final int m = mv[i];
            final boolean cap = b.isCapture(m);
            final boolean quiet = !cap && Board.promo(m) == 0;

            b.make(m);
            if (b.inCheck(b.stm ^ 1)) {
                b.unmake();
                continue;
            }
            legal++;
            final boolean givesCheck = b.inCheck(b.stm);
            final int nd = depth - 1;

            if (quiet && !pv && !inCheck && !givesCheck && depth <= 3 && legal > 1 && eval + 150 * depth <= alpha) {
                b.unmake();
                continue;
            }

            int score;
            if (legal == 1) {
                score = -negamax(-beta, -alpha, nd, ply + 1, true);
            } else {
                int r = 0;
                if (depth >= 3 && quiet && !inCheck && !givesCheck && legal > 3) {
                    r = LMR[Math.min(depth, 63)][Math.min(legal, 63)];
                    if (pv) r--;
                    r = Math.max(0, Math.min(r, nd - 1));
                }
                score = -negamax(-alpha - 1, -alpha, nd - r, ply + 1, true);
                if (score > alpha && r > 0) score = -negamax(-alpha - 1, -alpha, nd, ply + 1, true);
                if (score > alpha && score < beta) score = -negamax(-beta, -alpha, nd, ply + 1, true);
            }
            b.unmake();
            if (stopped) return 0;

            if (score > best) {
                best = score;
                bestMove = m;
                if (score > alpha) {
                    alpha = score;
                    if (alpha >= beta) {
                        if (quiet) quietCutoff(m, ply, depth, mv, i);
                        break;
                    }
                }
            }
        }

        if (legal == 0) return inCheck ? -MATE + ply : 0;
        int flag = best <= origAlpha ? UPPER : (best >= beta ? LOWER : EXACT);
        tt.store(key, bestMove, toTT(best, ply), Math.min(depth, 127), flag);
        return best;
    }

    private int qsearch(int alpha, int beta, int ply) {
        if (stopped) return 0;
        if ((++nodes & 1023) == 0) {
            checkTime();
            if (stopped) return 0;
        }
        if (ply >= MAX_PLY - 1) return b.evaluate();
        // In check there is no stand-pat: every evasion is searched (and no legal evasion is mate).
        final boolean inCheck = b.inCheck(b.stm);
        int best = -INF;
        if (!inCheck) {
            final int stand = b.evaluate();
            if (stand >= beta) return stand;
            if (stand > alpha) alpha = stand;
            best = stand;
        }
        final int standEval = inCheck ? 0 : best;
        int legalCount = 0;

        final int[] mv = moves[ply];
        final int[] sc = scores[ply];
        final int n = inCheck ? b.gen(mv, true) : b.gen(mv, false);
        for (int i = 0; i < n; i++) sc[i] = mvvLva(mv[i]);
        for (int i = 0; i < n; i++) {
            int bi = i;
            for (int j = i + 1; j < n; j++) if (sc[j] > sc[bi]) bi = j;
            if (bi != i) {
                int t = mv[i];
                mv[i] = mv[bi];
                mv[bi] = t;
                t = sc[i];
                sc[i] = sc[bi];
                sc[bi] = t;
            }
            final int m = mv[i];
            if (!inCheck && Board.promo(m) == 0) {
                int victim = Board.flag(m) == Board.F_EP ? Board.PAWN : b.sq[Board.to(m)] % 6;
                if (standEval + Board.SEE_VAL[victim] + 200 < alpha) continue;
                if (b.see(m, seeBuf) < 0) continue;
            }
            b.make(m);
            if (b.inCheck(b.stm ^ 1)) {
                b.unmake();
                continue;
            }
            legalCount++;
            int score = -qsearch(-beta, -alpha, ply + 1);
            b.unmake();
            if (stopped) return 0;
            if (score > best) {
                best = score;
                if (score > alpha) {
                    alpha = score;
                    if (score >= beta) return score;
                }
            }
        }
        if (inCheck && legalCount == 0) return -MATE + ply;
        return best;
    }

    /** Two-deep, always-replace-on-same-key transposition table. */
    static final class TT {
        private final int mask;
        final long[] key;
        final int[] move;
        final int[] score;
        final byte[] depth;
        final byte[] flag;
        private final byte[] gen;
        private byte curGen;

        TT(int bits) {
            int size = 1 << bits;
            mask = size - 1;
            key = new long[size];
            move = new int[size];
            score = new int[size];
            depth = new byte[size];
            flag = new byte[size];
            gen = new byte[size];
        }

        void newSearch() {
            curGen++;
        }

        private int index(long k) {
            return (int) (k ^ (k >>> 32)) & mask;
        }

        int find(long k) {
            int i = index(k);
            return key[i] == k && flag[i] != 0 ? i : -1;
        }

        void store(long k, int m, int s, int d, int f) {
            int i = index(k);
            if (key[i] != k && gen[i] == curGen && depth[i] > d) return;
            key[i] = k;
            move[i] = m;
            score[i] = s;
            depth[i] = (byte) d;
            flag[i] = (byte) f;
            gen[i] = curGen;
        }
    }
}
