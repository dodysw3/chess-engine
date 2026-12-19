/** Alpha-beta search: iterative deepening, PVS, TT, null move, LMR, killers/history, qsearch. */
public final class Search {
    static final int MATE = 32000, INF = 32767, MATE_BOUND = MATE - 1000;
    static final int MAX_PLY = 120, MAX_MOVES = 256;
    static final int TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3;

    final Board b;
    long nodes;
    long hardEnd;
    boolean aborted;
    int seldepth;

    // real-game keys before the root ( repetition detection)
    final long[] histKeys;
    int histLen;

    // transposition table
    static final int TT_BITS = 20;
    static final int TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
    final long[] ttKey = new long[TT_SIZE];
    final int[] ttMove = new int[TT_SIZE];
    final short[] ttScore = new short[TT_SIZE];
    final byte[] ttDepth = new byte[TT_SIZE];
    final byte[] ttFlag = new byte[TT_SIZE];
    final byte[] ttGen = new byte[TT_SIZE];
    int gen;

    final int[] ms = new int[MAX_PLY * MAX_MOVES * 2];
    final int[] sc = new int[MAX_PLY * MAX_MOVES * 2];
    final long[] sk = new long[MAX_PLY + 4];            // key at each search ply
    final int[] stackMove = new int[MAX_PLY + 4];      // move made to arrive at ply
    final int[] staticEval = new int[MAX_PLY + 4];
    final int[][] killer = new int[MAX_PLY + 4][2];
    final int[][] history = new int[12][64];
    final int[] counterMove = new int[12 * 64];
    final int[] quietTried = new int[MAX_PLY * MAX_MOVES];
    final int[] gain = new int[34];
    final int[] rootMoves = new int[MAX_MOVES];
    final int[] rootScores = new int[MAX_MOVES];
    int rootCount;

    Search(Board board, long[] historyKeys) {
        this.b = board;
        this.histKeys = historyKeys;
    }

    static int ttIndex(long key) { return (int) ((key ^ (key >>> 29) ^ (key >>> 47)) & TT_MASK); }

    void newSearch() {
        nodes = 0;
        aborted = false;
        seldepth = 0;
        for (int[] k : killer) { k[0] = 0; k[1] = 0; }
        for (int[] h : history) java.util.Arrays.fill(h, 0);
        java.util.Arrays.fill(counterMove, 0);
        gen = (gen + 1) & 63;
    }

    /** Twofold repetition within the game/search, or the fifty-move rule. */
    boolean isDraw(int ply) {
        if (b.halfmove >= 100) return true;
        long key = b.key;
        int v = 2;
        while (v <= b.halfmove && v <= ply + histLen) {
            int idx = ply - v;
            long k = idx >= 0 ? sk[idx] : histKeys[histLen + idx];
            if (k == key) return true;
            v += 2;
        }
        return false;
    }

    void checkTime() {
        if (System.nanoTime() >= hardEnd) aborted = true;
    }

    // -- static exchange evaluation -------------------------------------------
    long attackersTo(int sq, long occ) {
        return (Att.PAWN_W[sq] & b.bb[Board.BP]) | (Att.PAWN_B[sq] & b.bb[Board.WP])
                | Att.KNIGHT[sq] & (b.bb[Board.WN] | b.bb[Board.BN])
                | Att.KING[sq] & (b.bb[Board.WK] | b.bb[Board.BK])
                | Att.rookAtt(sq, occ) & (b.bb[Board.WR] | b.bb[Board.BR] | b.bb[Board.WQ] | b.bb[Board.BQ])
                | Att.bishopAtt(sq, occ) & (b.bb[Board.WB] | b.bb[Board.BB] | b.bb[Board.WQ] | b.bb[Board.BQ]);
    }

    /** SEE of a capture from the mover's point of view. */
    int see(int m) {
        int to = Board.mTo(m), from = Board.mFrom(m);
        int captured = Board.mCap(m);
        int[] gain = this.gain;
        gain[0] = Board.mFlag(m) == Board.F_EP ? 100 : captured == Board.EMPTY ? 0 : Eval.VAL[captured];
        long occ = b.occ();
        long attackers = attackersTo(to, occ) ^ (1L << from);
        occ ^= 1L << from;
        long removed = 1L << from;
        int cur = Board.mPiece(m), side = b.stm, d = 0;
        while (true) {
            side ^= 1;
            long sidePieces = (side == Board.WHITE ? b.occW : b.occB) & ~removed;
            if ((attackers & sidePieces) == 0) break;
            int base = side == Board.WHITE ? 0 : 6;
            int attacker = -1, attSq = -1;
            for (int t = Board.WP; t <= Board.WK; t++) {
                long c = attackers & sidePieces & b.bb[base + t];
                if (c != 0) { attacker = base + t; attSq = Long.numberOfTrailingZeros(c); break; }
            }
            if (attacker < 0) break;
            if (attacker == base + Board.WK) {
                // the king may only recapture if no enemy piece guards the square afterwards
                if ((attackers & (side == Board.WHITE ? b.occB : b.occW) & ~removed) != 0) break;
            }
            d++;
            gain[d] = Eval.VAL[cur] - gain[d - 1];
            cur = attacker;
            long bit = 1L << attSq;
            attackers = (attackers ^ bit) | b.rediscovered(to, occ ^ bit);
            occ ^= bit;
            removed |= bit;
        }
        while (d > 0) {
            if (-gain[d] > gain[d - 1]) gain[d - 1] = -gain[d];
            d--;
        }
        return gain[0];
    }

    // -- move ordering ----------------------------------------------------------
    int scoreMoves(int ply, int ttMove, boolean capturesOnly, boolean inCheck) {
        int base = ply * MAX_MOVES * 2;
        int n = b.genMoves(ms, base, capturesOnly);
        int prev = stackMove[ply];
        int counter = prev != 0 ? counterMove[Board.mPiece(prev) * 64 + Board.mTo(prev)] : 0;
        for (int i = 0; i < n; i++) {
            int m = ms[base + i], s;
            if (m == ttMove) s = 2_000_000_000;
            else if (Board.mIsCapture(m)) {
                int mvv = 10 * (Board.mFlag(m) == Board.F_EP ? 100 : Eval.VAL[Board.mCap(m)]) - Eval.VAL[Board.mPiece(m)] / 10;
                s = see(m) >= 0 ? 1_000_000_000 + mvv : 500_000_000 + mvv;
            } else if (Board.mIsPromo(m)) {
                s = 1_000_000_000 + Eval.VAL[Board.mPromo(m)] + 10 * history[Board.mPiece(m)][Board.mTo(m)];
            } else if (inCheck && capturesOnly) {
                s = 800_000_000 + history[Board.mPiece(m)][Board.mTo(m)];
            } else if (m == killer[ply][0]) {
                s = 900_000_001;
            } else if (m == killer[ply][1]) {
                s = 900_000_000;
            } else {
                s = 600_000_000 + history[Board.mPiece(m)][Board.mTo(m)];
                if (m == counter) s += 1_500_000;
            }
            sc[base + i] = s;
        }
        return n;
    }

    /** Selection: swap the best remaining move into position i. */
    int pick(int base, int i, int n) {
        int best = i, bs = sc[base + i];
        for (int j = i + 1; j < n; j++) if (sc[base + j] > bs) { bs = sc[base + j]; best = j; }
        int m = ms[base + best];
        ms[base + best] = ms[base + i];
        ms[base + i] = m;
        sc[base + best] = sc[base + i];
        sc[base + i] = bs;
        return m;
    }

    void updateCutoffs(int ply, int m, int depth) {
        int d = depth * depth + 1;
        int p = Board.mPiece(m), t = Board.mTo(m);
        history[p][t] += d;
        if (history[p][t] > 400_000) for (int[] h : history) java.util.Arrays.fill(h, 0);
        if (killer[ply][0] != m) { killer[ply][1] = killer[ply][0]; killer[ply][0] = m; }
        int prev = stackMove[ply];
        if (prev != 0) counterMove[Board.mPiece(prev) * 64 + Board.mTo(prev)] = m;
    }

    // -- transposition table ------------------------------------------------------
    void ttStore(long key, int depth, int flag, int score, int move, int ply) {
        int i = ttIndex(key);
        int s = score;
        if (s > MATE_BOUND) s += ply;
        else if (s < -MATE_BOUND) s -= ply;
        if (ttKey[i] != key || depth + 1 > (ttDepth[i] & 0x7F) || ttGen[i] != gen || flag == TT_EXACT) {
            ttKey[i] = key;
            ttDepth[i] = (byte) (depth < 0 ? 0 : depth);
            ttFlag[i] = (byte) flag;
            ttScore[i] = (short) s;
            ttMove[i] = move;
            ttGen[i] = (byte) gen;
        }
    }

    // -- quiescence -----------------------------------------------------------------
    int qsearch(int ply, int alpha, int beta) {
        if (aborted) return 0;
        nodes++;
        if ((nodes & 2047) == 0) checkTime();
        if (aborted) return 0;
        if (ply > seldepth) seldepth = ply;
        boolean inCh = b.inCheck();
        int best;
        if (!inCh) {
            if (isDraw(ply)) return 0;
            best = Eval.evaluate(b);
            if (best >= beta) return best;
            if (best > alpha) alpha = best;
            if (ply >= MAX_PLY - 1) return best;
        } else {
            best = -INF;
            if (ply >= MAX_PLY - 1) return 0;
        }
        int base = ply * MAX_MOVES * 2;
        int n = scoreMoves(ply, 0, !inCh, inCh);
        int legal = 0;
        for (int i = 0; i < n; i++) {
            int m = pick(base, i, n);
            boolean capture = Board.mIsCapture(m);
            if (!inCh) {
                if (!capture) break;   // quiets sorted after captures
                int victim = Board.mFlag(m) == Board.F_EP ? Board.WP : Board.mCap(m);   // en passant: no captured piece recorded
                if (Board.mPromo(m) == 0 && best + Eval.VAL[victim] + 150 <= alpha) continue;
                if (see(m) < 0) continue;
            }
            b.make(m);
            if (b.attacked(b.stm == Board.WHITE ? b.kb : b.kw, b.stm)) { b.unmake(m); continue; }
            legal++;
            sk[ply + 1] = b.key;
            stackMove[ply + 1] = m;
            int s = -qsearch(ply + 1, -beta, -alpha);
            b.unmake(m);
            if (aborted) return 0;
            if (s > best) {
                best = s;
                if (s > alpha) {
                    alpha = s;
                    if (alpha >= beta) break;
                }
            }
        }
        if (inCh && legal == 0) return -MATE + ply;
        return best;
    }

    // -- main search -----------------------------------------------------------------
    int ab(int ply, int depth, int alpha, int beta, boolean pv, boolean cut) {
        if (aborted) return 0;
        if (ply > 0) {
            if (isDraw(ply)) return 0;
            alpha = Math.max(alpha, -MATE + ply);
            beta = Math.min(beta, MATE - ply - 1);
            if (alpha >= beta) return alpha;
        }
        boolean inCh = b.inCheck();
        if (depth <= 0 && !inCh) return qsearch(ply, alpha, beta);
        if (ply >= MAX_PLY - 1) return inCh ? 0 : Eval.evaluate(b);
        nodes++;
        if ((nodes & 2047) == 0) checkTime();
        if (aborted) return 0;
        if (ply > seldepth) seldepth = ply;
        if (depth <= 0) depth = 1;   // check evasion

        long key = b.key;
        int ti = ttIndex(key);
        int ttMove = 0;
        if (ttKey[ti] == key) {
            ttMove = this.ttMove[ti];
            if (!pv && (ttDepth[ti] & 0x7F) >= depth) {
                int s = ttScore[ti];
                if (s > MATE_BOUND) s -= ply;
                else if (s < -MATE_BOUND) s += ply;
                int f = ttFlag[ti];
                if (f == TT_EXACT || (f == TT_LOWER && s >= beta) || (f == TT_UPPER && s <= alpha)) return s;
            }
        }
        if (!pv && !inCh) {
            int eval = staticEval[ply] = Eval.evaluate(b);
            // reverse futility pruning
            if (depth <= 7 && eval - 85 * depth >= beta && Math.abs(beta) < MATE_BOUND) return eval;
            // null move pruning (not right after a pawn move: too many zugzwang positions)
            int prevPiece = Board.mPiece(stackMove[ply]);
            boolean pawnReply = stackMove[ply] != 0 && prevPiece % 6 == Board.WP;
            if (depth >= 3 && eval >= beta && ply > 0 && !pawnReply) {
                b.makeNull();
                int r = 2 + depth / 5 + (eval - beta > 220 ? 1 : 0);
                int s = -ab(ply + 1, depth - 1 - r, -beta, -beta + 1, false, !cut);
                b.unmakeNull();
                if (aborted) return 0;
                if (s >= beta) return s > MATE_BOUND ? beta : s;
            }
        } else if (pv && depth >= 7 && ttMove == 0) {
            depth--;   // internal iterative reduction
        }

        int base = ply * MAX_MOVES * 2;
        int n = scoreMoves(ply, ttMove, false, inCh);
        int best = -INF, bestMove = 0, searched = 0, quiets = 0;
        int oldAlpha = alpha;
        for (int i = 0; i < n; i++) {
            int m = pick(base, i, n);
            boolean capture = Board.mIsCapture(m), promo = Board.mIsPromo(m);
            b.make(m);
            if (b.attacked(b.stm == Board.WHITE ? b.kb : b.kw, b.stm)) { b.unmake(m); continue; }
            boolean givesCheck = b.inCheck();
            boolean quiet = !capture && !promo;
            if (searched > 0 && !pv && !inCh) {
                // move-count pruning
                if (quiet && !givesCheck && depth <= 4 && searched >= 5 + depth * depth) { b.unmake(m); continue; }
                // futility pruning
                if (quiet && !givesCheck && depth <= 7 && staticEval[ply] + 90 + 110 * depth <= alpha) { b.unmake(m); continue; }
                // SEE pruning
                if (!givesCheck && depth <= 5 && (quiet ? see(m) < -10 * depth : !promo && see(m) < -20 * depth * depth)) {
                    b.unmake(m);
                    continue;
                }
            }
            int newDepth = depth - 1 + (givesCheck && depth <= 16 ? 1 : 0);
            int r = 0;
            if (depth >= 3 && searched >= 3 && quiet && !inCh && !givesCheck) {
                r = 1 + (searched > 7 ? 1 : 0) + (depth > 8 ? 1 : 0);
                if (cut) r++;
                if (m == killer[ply][0] || m == killer[ply][1]) r--;
                if (r < 0) r = 0;
            }
            sk[ply + 1] = b.key;
            stackMove[ply + 1] = m;
            int s;
            if (searched == 0) {
                s = -ab(ply + 1, newDepth, -beta, -alpha, pv, false);
            } else {
                s = -ab(ply + 1, newDepth - r, -(alpha + 1), -alpha, false, true);
                if (s > alpha && r > 0 && !aborted) s = -ab(ply + 1, newDepth, -(alpha + 1), -alpha, false, !cut);
                if (s > alpha && s < beta && !aborted) s = -ab(ply + 1, newDepth, -beta, -alpha, true, false);
            }
            b.unmake(m);
            if (aborted) return 0;
            searched++;
            if (quiet) quietTried[ply * MAX_MOVES + quiets++] = m;
            if (s > best) {
                best = s;
                bestMove = m;
                if (s > alpha) {
                    alpha = s;
                    if (alpha >= beta) {
                        if (quiet) {
                            updateCutoffs(ply, m, depth);
                            int pen = depth * depth;
                            for (int q = 0; q < quiets - 1; q++) {
                                int x = quietTried[ply * MAX_MOVES + q];
                                history[Board.mPiece(x)][Board.mTo(x)] -= pen;
                            }
                        }
                        break;
                    }
                }
            }
        }
        if (searched == 0) return inCh ? -MATE + ply : 0;
        int flag = best >= beta ? TT_LOWER : best > oldAlpha ? TT_EXACT : TT_UPPER;
        ttStore(key, depth, flag, best, bestMove, ply);
        return best;
    }

    // -- root --------------------------------------------------------------------------
    /** Searches the root position; returns the best move (0 if none). */
    public int think(long timeLimitNs) {
        hardEnd = System.nanoTime() + timeLimitNs;
        newSearch();
        int[] legal = new int[MAX_MOVES];
        rootCount = b.genLegal(legal);
        if (rootCount == 0) return 0;
        if (rootCount == 1) return legal[0];
        System.arraycopy(legal, 0, rootMoves, 0, rootCount);
        java.util.Arrays.fill(rootScores, 0, rootCount, 0);
        sk[0] = b.key;
        stackMove[0] = 0;
        int bestMove = rootMoves[0], bestScore = 0, completed = 0;
        long start = System.nanoTime();
        for (int depth = 1; depth <= 64; depth++) {
            int alpha = -INF, beta = INF;
            if (depth >= 5) { alpha = bestScore - 28; beta = bestScore + 28; }
            int iterBest = 0, iterScore = -INF;
            while (true) {
                iterScore = -INF;
                iterBest = 0;
                int a = alpha;
                int legalHere = 0;
                for (int i = 0; i < rootCount; i++) {
                    int m = rootMoves[i];
                    b.make(m);
                    if (b.attacked(b.stm == Board.WHITE ? b.kb : b.kw, b.stm)) { b.unmake(m); continue; }
                    legalHere++;
                    sk[1] = b.key;
                    stackMove[1] = m;
                    int s;
                    if (legalHere == 1) {
                        s = -ab(1, depth - 1, -beta, -a, true, false);
                    } else {
                        s = -ab(1, depth - 1, -(a + 1), -a, false, true);
                        if (s > a && s < beta && !aborted) s = -ab(1, depth - 1, -beta, -a, true, false);
                    }
                    b.unmake(m);
                    if (aborted) break;
                    if (s > iterScore) {
                        iterScore = s;
                        iterBest = m;
                        rootScores[i] = s;
                    }
                    if (s > a) {
                        a = s;
                        if (a >= beta) break;
                    }
                }
                if (aborted) break;
                if (iterScore <= alpha && alpha > -INF) { alpha = -INF; continue; }
                if (iterScore >= beta && beta < INF) { beta = INF; continue; }
                break;
            }
            if (aborted) break;
            if (iterBest != 0) {
                bestMove = iterBest;
                bestScore = iterScore;
                completed = depth;
                // stable ordering of root moves by this iteration's scores
                for (int i = 1; i < rootCount; i++) {
                    int m = rootMoves[i], s = rootScores[i], j = i - 1;
                    while (j >= 0 && rootScores[j] < s) { rootMoves[j + 1] = rootMoves[j]; rootScores[j + 1] = rootScores[j]; j--; }
                    rootMoves[j + 1] = m;
                    rootScores[j + 1] = s;
                }
            }
            long elapsed = System.nanoTime() - start;
            if (elapsed > timeLimitNs * 45 / 100) break;
            if (Math.abs(bestScore) > MATE_BOUND && depth >= MATE - Math.abs(bestScore)) break;
            if (b.halfmove + depth >= 100) break;
        }
        lastScore = bestScore;
        lastDepth = completed;
        lastNodes = nodes;
        return bestMove;
    }

    int lastScore, lastDepth;
    long lastNodes;
}
