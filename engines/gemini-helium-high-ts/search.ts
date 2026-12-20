// Modern GM-level Alpha-Beta / PVS search engine with:
//   - Flat TypedArray Transposition Table (2-way bucket replace-by-depth+age)
//   - Iterative Deepening + Aspiration Windows
//   - Null Move Pruning (with verification at high depth)
//   - Reverse Futility Pruning, Razoring, ProbCut, Internal Iterative Reduction
//   - Singular Extensions + Multi-Cut + Check Extensions
//   - Late Move Reductions (log-table + PV/improving/history/cutNode adjustments)
//   - Late Move Pruning, Futility Pruning, Main-search & Q-search SEE Pruning
//   - Pawn Correction History (residual eval learning)
//   - Butterfly + Continuation (1-ply) + Capture History with Gravity & Malus
//   - Killers + Countermoves + MVV-LVA + SEE move ordering
//   - Zero heap allocations inside recursion (preallocated per-ply move/score buffers)

import {
  BLACK,
  EMPTY,
  FLAG_EP,
  KING,
  MAX_MOVES,
  MAX_PLY,
  PAWN,
  QUEEN,
  SEE_VALUES,
  WHITE,
} from "./types.ts";
import { Board } from "./board.ts";
import { evaluate } from "./eval.ts";

const INF = 32000;
const MATE_SCORE = 30000;
const MATE_THRESHOLD = 29000;

// Transposition Table bounds
const TT_NONE = 0;
const TT_EXACT = 1;
const TT_LOWER = 2;
const TT_UPPER = 3;

// 2-way bucketed TT: 1 << 19 buckets * 2 slots = 1,048,576 entries (~18 MB total)
const TT_BUCKETS = 1 << 19;
const TT_BUCKET_MASK = TT_BUCKETS - 1;
const TT_SIZE = TT_BUCKETS * 2;

// History constants
const MAX_HIST = 16384;
const CORR_SIZE = 1 << 14;
const CORR_MASK = CORR_SIZE - 1;

// Precomputed LMR table [depth 0..63][moveCount 0..63]
const LMR_TABLE = new Int8Array(64 * 64);
for (let d = 1; d < 64; d++) {
  for (let m = 1; m < 64; m++) {
    LMR_TABLE[d * 64 + m] = Math.max(0, Math.floor(0.75 + (Math.log(d) * Math.log(m)) / 2.25));
  }
}

// Late Move Pruning thresholds [improving 0/1][depth 0..7]
const LMP_NOT_IMP = new Int8Array([0, 3, 5, 9, 15, 22, 32, 45]);
const LMP_IMP = new Int8Array([0, 5, 8, 14, 24, 36, 52, 72]);

function scoreToTT(score: number, ply: number): number {
  if (score > MATE_THRESHOLD) return score + ply;
  if (score < -MATE_THRESHOLD) return score - ply;
  return score;
}

function scoreFromTT(score: number, ply: number): number {
  if (score > MATE_THRESHOLD) return score - ply;
  if (score < -MATE_THRESHOLD) return score + ply;
  return score;
}

function sqTo64Fast(s: number): number {
  return ((s >>> 4) << 3) | (s & 7);
}

export interface SearchResult {
  bestMove: number;
  score: number;
  depth: number;
  nodes: number;
  elapsedMs: number;
  pv: number[];
}

export interface SearchOptions {
  maxDepth?: number;
  hardBudgetMs?: number;
  softBudgetMs?: number;
  excludeMoves?: Set<number>;
}

export class Searcher {
  // Transposition Table (flat typed arrays, zero GC)
  private readonly ttKeyHi = new Uint32Array(TT_SIZE);
  private readonly ttMove = new Int32Array(TT_SIZE);
  private readonly ttScore = new Int16Array(TT_SIZE);
  private readonly ttEval = new Int16Array(TT_SIZE);
  private readonly ttDepth = new Int8Array(TT_SIZE);
  private readonly ttMeta = new Uint8Array(TT_SIZE); // bits 0..1 bound, bits 2..7 age
  private ttGen = 0;

  // Heuristics (persisted across moves inside one game, decayed smoothly)
  private readonly butterfly = new Int16Array(2 * 64 * 64);
  private readonly contHist = new Int16Array(16 * 64 * 16 * 64); // 2 MB: [prevPiece][prevTo][piece][to]
  private readonly capHist = new Int16Array(16 * 64 * 8); // [piece][to][capturedType]
  private readonly pawnCorr = new Int16Array(2 * CORR_SIZE); // residual eval correction
  private readonly killers = new Int32Array(MAX_PLY * 2);
  private readonly counterMoves = new Int32Array(16 * 64); // [prevPiece][prevTo]

  // Per-ply search stacks (zero allocations inside search)
  private readonly plyMoves = new Int32Array(MAX_PLY * MAX_MOVES);
  private readonly plyScores = new Int32Array(MAX_PLY * MAX_MOVES);
  private readonly quietTriedBuf = new Int32Array(MAX_PLY * MAX_MOVES);
  private readonly capTriedBuf = new Int32Array(MAX_PLY * MAX_MOVES);
  private readonly staticEvalStack = new Int16Array(MAX_PLY);
  private readonly excludedMove = new Int32Array(MAX_PLY);
  private readonly pvTable = new Int32Array(MAX_PLY * MAX_PLY);
  private readonly pvLen = new Int16Array(MAX_PLY);

  // Counters & time control
  nodes = 0;
  private startMs = 0;
  private hardDeadlineMs = 0;
  private aborted = false;
  private selDepth = 0;
  private rootBestMove = 0;
  private rootBestScore = -INF;
  private rootCompletedDepth = 0;
  private rootExclude: Set<number> | null = null;
  private contempt = 0;

  reset(): void {
    this.ttKeyHi.fill(0);
    this.ttMove.fill(0);
    this.ttScore.fill(0);
    this.ttEval.fill(0);
    this.ttDepth.fill(0);
    this.ttMeta.fill(0);
    this.ttGen = 0;
    this.butterfly.fill(0);
    this.contHist.fill(0);
    this.capHist.fill(0);
    this.pawnCorr.fill(0);
    this.killers.fill(0);
    this.counterMoves.fill(0);
  }

  newSearch(): void {
    this.ttGen = (this.ttGen + 1) & 63;
    this.killers.fill(0);
    // Gentle decay of history tables between moves so recent tactics stay prioritized
    for (let i = 0; i < this.butterfly.length; i++) this.butterfly[i] = this.butterfly[i] >> 1;
    for (let i = 0; i < this.capHist.length; i++) this.capHist[i] = this.capHist[i] >> 1;
  }

  private checkTime(): void {
    if (performance.now() >= this.hardDeadlineMs) {
      this.aborted = true;
    }
  }

  // ---- TT Probe / Store (2-way bucket) ----
  private ttProbeIdx(hashLo: number, hashHi: number): number {
    const base = (hashLo & TT_BUCKET_MASK) << 1;
    if (this.ttKeyHi[base] === hashHi && (this.ttMeta[base] & 3) !== TT_NONE) return base;
    if (this.ttKeyHi[base + 1] === hashHi && (this.ttMeta[base + 1] & 3) !== TT_NONE) return base + 1;
    return -1;
  }

  private ttStore(
    hashLo: number,
    hashHi: number,
    depth: number,
    score: number,
    staticEval: number,
    bound: number,
    move: number,
  ): void {
    const base = (hashLo & TT_BUCKET_MASK) << 1;
    const s0 = base;
    const s1 = base + 1;

    // Update matching slot if present
    let slot: number;
    if (this.ttKeyHi[s0] === hashHi && (this.ttMeta[s0] & 3) !== TT_NONE) {
      slot = s0;
      if (move === 0) move = this.ttMove[s0];
      if (
        bound !== TT_EXACT &&
        depth < this.ttDepth[s0] - 2 &&
        (this.ttMeta[s0] >>> 2) === this.ttGen
      ) {
        if (move !== 0 && this.ttMove[s0] === 0) this.ttMove[s0] = move;
        return;
      }
    } else if (this.ttKeyHi[s1] === hashHi && (this.ttMeta[s1] & 3) !== TT_NONE) {
      slot = s1;
      if (move === 0) move = this.ttMove[s1];
      if (
        bound !== TT_EXACT &&
        depth < this.ttDepth[s1] - 2 &&
        (this.ttMeta[s1] >>> 2) === this.ttGen
      ) {
        if (move !== 0 && this.ttMove[s1] === 0) this.ttMove[s1] = move;
        return;
      }
    } else {
      // Pick victim slot using depth - age penalty
      const age0 = (this.ttGen - (this.ttMeta[s0] >>> 2)) & 63;
      const age1 = (this.ttGen - (this.ttMeta[s1] >>> 2)) & 63;
      const val0 = (this.ttMeta[s0] & 3) === TT_NONE ? -999 : this.ttDepth[s0] - age0 * 2;
      const val1 = (this.ttMeta[s1] & 3) === TT_NONE ? -999 : this.ttDepth[s1] - age1 * 2;
      slot = val0 <= val1 ? s0 : s1;
    }

    this.ttKeyHi[slot] = hashHi;
    this.ttMove[slot] = move;
    this.ttScore[slot] = score;
    this.ttEval[slot] = staticEval;
    this.ttDepth[slot] = depth;
    this.ttMeta[slot] = (bound & 3) | (this.ttGen << 2);
  }

  // ---- History helpers (with gravity) ----
  private updateButterfly(side: number, from64: number, to64: number, bonus: number): void {
    const idx = (side << 12) | (from64 << 6) | to64;
    const cur = this.butterfly[idx];
    const clamped = bonus > MAX_HIST ? MAX_HIST : bonus < -MAX_HIST ? -MAX_HIST : bonus;
    this.butterfly[idx] = cur + clamped - (((cur * Math.abs(clamped)) / MAX_HIST) | 0);
  }

  private updateContHist(prevPiece: number, prevTo64: number, piece: number, to64: number, bonus: number): void {
    if (prevPiece === 0) return;
    const idx = (((prevPiece << 6) | prevTo64) << 10) | (piece << 6) | to64;
    const cur = this.contHist[idx];
    const clamped = bonus > MAX_HIST ? MAX_HIST : bonus < -MAX_HIST ? -MAX_HIST : bonus;
    this.contHist[idx] = cur + clamped - (((cur * Math.abs(clamped)) / MAX_HIST) | 0);
  }

  private updateCapHist(piece: number, to64: number, capType: number, bonus: number): void {
    const idx = (((piece << 6) | to64) << 3) | capType;
    const cur = this.capHist[idx];
    const clamped = bonus > MAX_HIST ? MAX_HIST : bonus < -MAX_HIST ? -MAX_HIST : bonus;
    this.capHist[idx] = cur + clamped - (((cur * Math.abs(clamped)) / MAX_HIST) | 0);
  }

  private getQuietHistory(side: number, prevPiece: number, prevTo64: number, piece: number, from64: number, to64: number): number {
    let h = this.butterfly[(side << 12) | (from64 << 6) | to64];
    if (prevPiece !== 0) {
      h += this.contHist[(((prevPiece << 6) | prevTo64) << 10) | (piece << 6) | to64];
    }
    return h;
  }

  private updatePawnCorr(side: number, pawnHashLo: number, diff: number, depth: number): void {
    const idx = (side << 14) | (pawnHashLo & CORR_MASK);
    const weight = Math.min(depth * depth + 2 * depth, 128);
    const scaledDiff = Math.max(-256, Math.min(256, diff)) * 256;
    const cur = this.pawnCorr[idx];
    const next = ((cur * (256 - weight) + scaledDiff * weight) / 256) | 0;
    this.pawnCorr[idx] = next > 16384 ? 16384 : next < -16384 ? -16384 : next;
  }

  private correctEval(board: Board, rawEval: number): number {
    if (Math.abs(rawEval) >= MATE_THRESHOLD) return rawEval;
    const idx = (board.side << 14) | (board.pawnHashLo & CORR_MASK);
    const adj = rawEval + (this.pawnCorr[idx] >> 8);
    return adj >= MATE_THRESHOLD ? MATE_THRESHOLD - 1 : adj <= -MATE_THRESHOLD ? -MATE_THRESHOLD + 1 : adj;
  }

  // ---- Move scoring & incremental selection sort ----
  private scoreMoves(
    board: Board,
    offset: number,
    end: number,
    ply: number,
    ttMove: number,
    prevPiece: number,
    prevTo64: number,
    isQsearch: boolean,
  ): void {
    const side = board.side;
    const k1 = this.killers[ply * 2];
    const k2 = this.killers[ply * 2 + 1];
    const cm = prevPiece !== 0 ? this.counterMoves[(prevPiece << 6) | prevTo64] : 0;
    const sq = board.sq;
    const moves = this.plyMoves;
    const scores = this.plyScores;

    for (let i = offset; i < end; i++) {
      const m = moves[i];
      if (m === ttMove) {
        scores[i] = 10_000_000;
        continue;
      }
      const from = m & 0x7f;
      const to = (m >>> 7) & 0x7f;
      const promo = (m >>> 14) & 7;
      const flag = (m >>> 17) & 3;
      const cap = (m >>> 19) & 0xf;
      const piece = sq[from];
      const to64 = ((to >>> 4) << 3) | (to & 7);

      if (cap !== 0 || flag === FLAG_EP || promo !== 0) {
        const capType = flag === FLAG_EP ? PAWN : cap & 7;
        const attType = piece & 7;
        const mvvLva = SEE_VALUES[capType] * 16 - attType + (promo ? SEE_VALUES[promo] * 16 : 0);
        const capH = capType !== 0 ? this.capHist[(((piece << 6) | to64) << 3) | capType] : 0;
        if (promo >= QUEEN || promo === 0) {
          if (isQsearch || attType === PAWN || capType > attType) {
            // Fast path: winning captures (Px*, NxR, BxQ, promotions) skip SEE in move ordering!
            scores[i] = 2_000_000 + mvvLva + capH;
          } else {
            const seeVal = board.see(m);
            if (seeVal >= 0) {
              scores[i] = 2_000_000 + seeVal * 10 + mvvLva + capH;
            } else {
              scores[i] = -500_000 + seeVal * 10 + mvvLva;
            }
          }
        } else {
          // Underpromotion
          scores[i] = -600_000 + mvvLva;
        }
      } else if (m === k1) {
        scores[i] = 1_500_000;
      } else if (m === k2) {
        scores[i] = 1_400_000;
      } else if (m === cm) {
        scores[i] = 1_300_000;
      } else {
        const from64 = ((from >>> 4) << 3) | (from & 7);
        scores[i] = this.getQuietHistory(side, prevPiece, prevTo64, piece, from64, to64);
      }
    }
  }

  private pickBest(i: number, end: number): number {
    const moves = this.plyMoves;
    const scores = this.plyScores;
    let bestIdx = i;
    let bestScore = scores[i];
    for (let j = i + 1; j < end; j++) {
      const s = scores[j];
      if (s > bestScore) {
        bestScore = s;
        bestIdx = j;
      }
    }
    if (bestIdx !== i) {
      const tm = moves[i];
      moves[i] = moves[bestIdx];
      moves[bestIdx] = tm;
      scores[bestIdx] = scores[i];
      scores[i] = bestScore;
    }
    return moves[i];
  }

  // ---- Quiescence Search ----
  private qsearch(board: Board, alpha: number, beta: number, ply: number): number {
    if ((this.nodes & 2047) === 0) {
      this.checkTime();
      if (this.aborted) return 0;
    }
    this.nodes++;
    if (ply > this.selDepth) this.selDepth = ply;

    // Draw checks
    if (ply > 0 && (board.halfmove >= 100 || board.isRepetition() || board.isInsufficientMaterial())) {
      return 0;
    }
    if (ply >= MAX_PLY - 2) {
      return evaluate(board);
    }

    const inCheck = board.inCheck(board.side);
    const isPV = beta - alpha > 1;
    const origAlpha = alpha;

    // TT probe
    let ttMove = 0;
    const ttIdx = this.ttProbeIdx(board.hashLo, board.hashHi);
    let cachedEval = -INF;
    if (ttIdx >= 0) {
      ttMove = this.ttMove[ttIdx];
      cachedEval = this.ttEval[ttIdx];
      if (!isPV) {
        const bound = this.ttMeta[ttIdx] & 3;
        const tScore = scoreFromTT(this.ttScore[ttIdx], ply);
        if (
          bound === TT_EXACT ||
          (bound === TT_LOWER && tScore >= beta) ||
          (bound === TT_UPPER && tScore <= alpha)
        ) {
          return tScore;
        }
      }
    }

    let rawEval: number;
    let bestScore = -INF;
    if (!inCheck) {
      rawEval = cachedEval > -INF ? cachedEval : evaluate(board);
      const standPat = this.correctEval(board, rawEval);
      if (standPat >= beta) return standPat;
      if (standPat > alpha) alpha = standPat;
      bestScore = standPat;

      // Big delta pruning (unless side has a pawn on 7th rank)
      const p7Mask = board.side === WHITE ? (board.wPawnHi & 0x00ff0000) : (board.bPawnLo & 0x0000ff00);
      if (!isPV && standPat + 1025 < alpha && p7Mask === 0) {
        return alpha;
      }
    } else {
      rawEval = -INF;
    }

    const offset = ply * MAX_MOVES;
    // When in check, generate ALL moves (evasions); otherwise captures + queen promotions only
    const end = board.generateMoves(this.plyMoves, offset, !inCheck);
    this.scoreMoves(board, offset, end, ply, ttMove, 0, 0, true);

    let bestMove = 0;
    let legalMoves = 0;

    for (let i = offset; i < end; i++) {
      const m = this.pickBest(i, end);
      const promo = (m >>> 14) & 7;
      const cap = (m >>> 19) & 0xf;
      const flag = (m >>> 17) & 3;

      if (!inCheck) {
        // Skip underpromotions in qsearch
        if (promo !== 0 && promo < QUEEN) continue;

        // Per-capture delta pruning (keep checks & promotions!)
        const capType = flag === FLAG_EP ? PAWN : cap & 7;
        const canDeltaPrune = promo === 0 && bestScore > -MATE_THRESHOLD && bestScore + SEE_VALUES[capType] + 220 < alpha;
        if (canDeltaPrune) {
          if (!board.makeMove(m)) continue;
          const isChk = board.inCheck(board.side);
          if (!isChk) {
            board.unmakeMove();
            continue;
          }
          // Capture gives check: keep searching it!
          legalMoves++;
          const score = -this.qsearch(board, -beta, -alpha, ply + 1);
          board.unmakeMove();
          if (this.aborted) return 0;
          if (score > bestScore) {
            bestScore = score;
            bestMove = m;
            if (score > alpha) {
              alpha = score;
              if (score >= beta) {
                this.ttStore(board.hashLo, board.hashHi, 0, scoreToTT(bestScore, ply), rawEval > -INF ? rawEval : 0, TT_LOWER, bestMove);
                return bestScore;
              }
            }
          }
          continue;
        }

        // SEE pruning: skip losing captures in qsearch
        const attType = board.sq[m & 0x7f] & 7;
        if (attType !== PAWN && capType < attType && board.see(m) < 0) continue;
      }

      if (!board.makeMove(m)) continue;
      legalMoves++;

      const score = -this.qsearch(board, -beta, -alpha, ply + 1);
      board.unmakeMove();
      if (this.aborted) return 0;

      if (score > bestScore) {
        bestScore = score;
        bestMove = m;
        if (score > alpha) {
          alpha = score;
          if (score >= beta) {
            this.ttStore(
              board.hashLo,
              board.hashHi,
              0,
              scoreToTT(bestScore, ply),
              rawEval > -INF ? rawEval : 0,
              TT_LOWER,
              bestMove,
            );
            return bestScore;
          }
        }
      }
    }

    if (inCheck && legalMoves === 0) {
      return -MATE_SCORE + ply;
    }

    if (bestMove !== 0 || bestScore > -INF) {
      this.ttStore(
        board.hashLo,
        board.hashHi,
        0,
        scoreToTT(bestScore, ply),
        rawEval > -INF ? rawEval : 0,
        bestScore > origAlpha ? TT_EXACT : TT_UPPER,
        bestMove,
      );
    }
    return bestScore;
  }

  // ---- Main Alpha-Beta / PVS Search ----
  private search(
    board: Board,
    depth: number,
    alpha: number,
    beta: number,
    ply: number,
    doNull: boolean,
    cutNode: boolean,
  ): number {
    const pvBase = ply * MAX_PLY;
    this.pvLen[ply] = 0;

    if ((this.nodes & 2047) === 0) {
      this.checkTime();
      if (this.aborted) return 0;
    }

    const isRoot = ply === 0;
    const isPV = beta - alpha > 1;
    const excl = this.excludedMove[ply];

    // Check extension (bounded)
    const inCheck = board.inCheck(board.side);
    if (inCheck && depth < MAX_PLY - 4 && ply < MAX_PLY - 4) {
      depth++;
    }

    // Drop into quiescence search at leaf
    if (depth <= 0) {
      return this.qsearch(board, alpha, beta, ply);
    }

    this.nodes++;
    if (ply > this.selDepth) this.selDepth = ply;

    // Draw checks & mate-distance pruning
    if (!isRoot) {
      if (board.halfmove >= 100 || board.isRepetition() || board.isInsufficientMaterial()) {
        return this.contempt;
      }
      if (ply >= MAX_PLY - 2) {
        return evaluate(board);
      }
      const mAlpha = -MATE_SCORE + ply;
      const mBeta = MATE_SCORE - ply - 1;
      if (mAlpha > alpha) {
        alpha = mAlpha;
        if (alpha >= beta) return alpha;
      }
      if (mBeta < beta) {
        beta = mBeta;
        if (alpha >= beta) return beta;
      }
    }

    const origAlpha = alpha;

    // ---- 1. Transposition Table Probe ----
    let ttMove = 0;
    let ttScore = -INF;
    let ttDepth = -1;
    let ttBound = TT_NONE;
    let cachedEval = -INF;
    if (excl === 0) {
      const ttIdx = this.ttProbeIdx(board.hashLo, board.hashHi);
      if (ttIdx >= 0) {
        ttMove = this.ttMove[ttIdx];
        ttDepth = this.ttDepth[ttIdx];
        ttBound = this.ttMeta[ttIdx] & 3;
        ttScore = scoreFromTT(this.ttScore[ttIdx], ply);
        cachedEval = this.ttEval[ttIdx];

        if (!isPV && !isRoot && ttDepth >= depth) {
          if (
            ttBound === TT_EXACT ||
            (ttBound === TT_LOWER && ttScore >= beta) ||
            (ttBound === TT_UPPER && ttScore <= alpha)
          ) {
            return ttScore;
          }
        }
      }
    }

    // ---- 2. Static Evaluation & Improving Flag ----
    let rawEval: number;
    let evalScore: number;
    if (inCheck) {
      rawEval = -INF;
      evalScore = -INF;
      this.staticEvalStack[ply] = -INF;
    } else {
      rawEval = cachedEval > -INF ? cachedEval : evaluate(board);
      evalScore = this.correctEval(board, rawEval);
      this.staticEvalStack[ply] = evalScore;
    }

    const improving =
      !inCheck &&
      ply >= 2 &&
      this.staticEvalStack[ply - 2] > -INF &&
      evalScore > this.staticEvalStack[ply - 2];

    // ---- 3. Pre-move pruning (non-PV, non-check, non-excluded) ----
    let mateThreat = false;
    if (!isPV && !inCheck && excl === 0 && Math.abs(beta) < MATE_THRESHOLD) {
      // 3a. Reverse Futility Pruning (Static Null Move)
      if (depth <= 6) {
        const rfpMargin = 95 * depth - (improving ? 55 : 0);
        if (evalScore - rfpMargin >= beta) {
          return evalScore;
        }
      }

      // 3b. Razoring (conservative quadratic margin so mate/sac tactics are never razored away)
      if (depth <= 2 && evalScore + 480 + 260 * depth * depth <= alpha) {
        const qScore = this.qsearch(board, alpha, alpha + 1, ply);
        if (this.aborted) return 0;
        if (qScore <= alpha) return qScore;
      }

      // 3c. Null Move Pruning (with verification at high depth & TT fail-low guard)
      if (
        doNull &&
        depth >= 3 &&
        evalScore >= beta &&
        evalScore >= this.staticEvalStack[ply] &&
        board.nonPawnCount[board.side] > 0 &&
        !(ttBound === TT_UPPER && ttScore < beta)
      ) {
        const R = 3 + (depth >> 2) + Math.min(2, ((evalScore - beta) / 250) | 0);
        board.makeNullMove();
        const nScore = -this.search(board, depth - 1 - R, -beta, -beta + 1, ply + 1, false, !cutNode);
        board.unmakeNullMove();
        if (this.aborted) return 0;

        if (nScore >= beta) {
          // Guard against false mate scores from null move
          if (nScore >= MATE_THRESHOLD) return beta;
          if (depth < 12) return nScore;
          // Verification search at high depth to protect against zugzwang
          const vScore = this.search(board, depth - R, beta - 1, beta, ply, false, false);
          if (this.aborted) return 0;
          if (vScore >= beta) return vScore;
        } else if (nScore <= -MATE_THRESHOLD) {
          // Opponent has a mating threat — disable aggressive reductions/pruning!
          mateThreat = true;
        }
      }

      // 3d. ProbCut
      if (depth >= 5 && Math.abs(beta) < MATE_THRESHOLD) {
        const probBeta = beta + 195;
        if (evalScore >= probBeta - 200 && !(ttDepth >= depth - 3 && ttScore < probBeta)) {
          const pcOff = ply * MAX_MOVES;
          const pcEnd = board.generateMoves(this.plyMoves, pcOff, true);
          this.scoreMoves(board, pcOff, pcEnd, ply, ttMove, 0, 0, true);
          for (let i = pcOff; i < pcEnd; i++) {
            const m = this.pickBest(i, pcEnd);
            if (board.see(m) < probBeta - evalScore) continue;
            if (!board.makeMove(m)) continue;
            let pcScore = -this.qsearch(board, -probBeta, -probBeta + 1, ply + 1);
            if (!this.aborted && pcScore >= probBeta) {
              pcScore = -this.search(board, depth - 4, -probBeta, -probBeta + 1, ply + 1, true, !cutNode);
            }
            board.unmakeMove();
            if (this.aborted) return 0;
            if (pcScore >= probBeta) {
              this.ttStore(
                board.hashLo,
                board.hashHi,
                depth - 3,
                scoreToTT(pcScore, ply),
                rawEval,
                TT_LOWER,
                m,
              );
              return pcScore;
            }
          }
        }
      }
    }

    // Internal Iterative Reduction (IIR) when no TT move found at high depth
    if (depth >= 4 && ttMove === 0 && excl === 0) {
      depth--;
    }

    // Previous move info for countermove / continuation history
    const prevSp = board.sp - 1;
    const prevMove = prevSp >= 0 ? board.histMove[prevSp] : 0;
    const prevPiece = prevSp >= 0 ? board.histMovedPiece[prevSp] : 0;
    const prevTo64 = prevMove !== 0 ? sqTo64Fast((prevMove >>> 7) & 0x7f) : 0;

    // ---- 4. Generate and order moves ----
    const offset = ply * MAX_MOVES;
    const end = board.generateMoves(this.plyMoves, offset, false);
    this.scoreMoves(board, offset, end, ply, ttMove, prevPiece, prevTo64, false);

    // Clear killer slots for child ply
    if (ply + 1 < MAX_PLY) {
      this.killers[(ply + 1) * 2] = 0;
      this.killers[(ply + 1) * 2 + 1] = 0;
    }

    const side = board.side;
    const lmpLimit = improving ? LMP_IMP[depth < 7 ? depth : 7] : LMP_NOT_IMP[depth < 7 ? depth : 7];
    let bestScore = -INF;
    let bestMove = 0;
    let movesSearched = 0;

    // Track quiet & capture moves tried in flat pre-allocated buffers (zero GC!)
    const qtBase = ply * MAX_MOVES;
    const ctBase = ply * MAX_MOVES;
    let quietCount = 0;
    let capCount = 0;

    for (let i = offset; i < end; i++) {
      const m = this.pickBest(i, end);
      if (m === excl) continue;
      if (isRoot && this.rootExclude && this.rootExclude.has(m)) continue;

      const from = m & 0x7f;
      const to = (m >>> 7) & 0x7f;
      const promo = (m >>> 14) & 7;
      const flag = (m >>> 17) & 3;
      const cap = (m >>> 19) & 0xf;
      const piece = board.sq[from];
      const isCapture = cap !== 0 || flag === FLAG_EP;
      const isTactical = isCapture || promo !== 0;

      // Skip pawn pushes to 6th/7th rank from aggressive pruning
      const isAdvPawnPush =
        (piece & 7) === PAWN &&
        (side === WHITE ? (to >>> 4) >= 5 : (to >>> 4) <= 2);

      // Compute legality first so movesSearched & check status are accurate
      if (!board.makeMove(m)) continue;
      const givesCheck = board.inCheck(board.side);
      const isKiller = m === this.killers[ply * 2] || m === this.killers[ply * 2 + 1];

      // ---- 5. Move-level Pruning (after making move, undo cleanly if skipped) ----
      if (
        !isRoot &&
        !isPV &&
        !inCheck &&
        !mateThreat &&
        !givesCheck &&
        !isTactical &&
        !isAdvPawnPush &&
        bestScore > -MATE_THRESHOLD
      ) {
        // Late Move Pruning (LMP)
        if (depth <= 6 && movesSearched >= lmpLimit) {
          board.unmakeMove();
          continue;
        }
        // Futility Pruning
        if (depth <= 5 && evalScore + 130 * depth + (improving ? 50 : 0) <= alpha) {
          board.unmakeMove();
          continue;
        }
        // SEE Pruning for losing quiet moves at shallow depth
        if (depth <= 3 && movesSearched >= 3) {
          board.unmakeMove();
          if (board.see(m) < -95 * depth) continue;
          if (!board.makeMove(m)) continue;
        }
      } else if (
        !isRoot &&
        !isPV &&
        !inCheck &&
        !givesCheck &&
        isCapture &&
        promo === 0 &&
        depth <= 4 &&
        bestScore > -MATE_THRESHOLD &&
        movesSearched >= 1
      ) {
        // SEE pruning for blunder captures at shallow depth
        board.unmakeMove();
        if (board.see(m) < -95 * depth * depth) continue;
        if (!board.makeMove(m)) continue;
      }

      movesSearched++;

      // ---- 6. Extensions ----
      let ext = 0;
      if (
        !isRoot &&
        m === ttMove &&
        excl === 0 &&
        depth >= 7 &&
        ply < MAX_PLY - 6 &&
        ttDepth >= depth - 3 &&
        ttBound !== TT_UPPER &&
        Math.abs(ttScore) < MATE_THRESHOLD
      ) {
        // Undo momentarily to run excluded-move singular check at ply+1 (preserves move list at ply!)
        board.unmakeMove();
        const sBeta = ttScore - depth * 2;
        this.excludedMove[ply + 1] = m;
        const savedPvLen = this.pvLen[ply + 1];
        const sScore = this.search(board, (depth - 1) >> 1, sBeta - 1, sBeta, ply + 1, false, cutNode);
        this.excludedMove[ply + 1] = 0;
        this.pvLen[ply + 1] = savedPvLen;
        if (this.aborted) return 0;

        if (sScore < sBeta) {
          ext = 1;
        } else if (sBeta >= beta && !isPV) {
          // Multi-cut pruning
          return sBeta;
        }
        if (!board.makeMove(m)) continue;
      }

      const newDepth = depth - 1 + ext;

      // ---- 7. Late Move Reductions (LMR) + PVS ----
      let score: number;
      if (movesSearched === 1) {
        score = -this.search(board, newDepth, -beta, -alpha, ply + 1, true, false);
      } else {
        let R = 0;
        if (depth >= 3 && movesSearched >= (isRoot ? 6 : 3) && !isTactical && !mateThreat) {
          const ld = depth < 63 ? depth : 63;
          const lm = movesSearched < 63 ? movesSearched : 63;
          R = LMR_TABLE[ld * 64 + lm];
          if (isPV) R--;
          if (inCheck || givesCheck) R--;
          if (isKiller) R--;
          if (!improving) R++;
          if (cutNode) R++;
          const from64 = sqTo64Fast(from);
          const to64 = sqTo64Fast(to);
          const hist = this.getQuietHistory(side, prevPiece, prevTo64, piece, from64, to64);
          R -= (hist / 6000) | 0;
          if (isRoot && R > 2) R = 2;
          if (R < 0) R = 0;
          if (R > newDepth - 1) R = newDepth - 1;
        } else if (depth >= 4 && movesSearched >= 6 && isCapture && promo === 0 && !isPV && !givesCheck && !mateThreat) {
          R = 1;
        }

        // Zero-window scout (reduced if R > 0)
        score = -this.search(board, newDepth - R, -alpha - 1, -alpha, ply + 1, true, true);
        // Re-search at full depth if reduced search beat alpha
        if (!this.aborted && score > alpha && R > 0) {
          score = -this.search(board, newDepth, -alpha - 1, -alpha, ply + 1, true, !cutNode);
        }
        // Full-window re-search on PV fail-high
        if (!this.aborted && score > alpha && score < beta && isPV) {
          score = -this.search(board, newDepth, -beta, -alpha, ply + 1, true, false);
        }
      }

      board.unmakeMove();
      if (this.aborted) return 0;

      if (score > bestScore) {
        bestScore = score;
        bestMove = m;

        if (score > alpha) {
          alpha = score;

          // Update PV line
          this.pvTable[pvBase] = m;
          const childLen = this.pvLen[ply + 1];
          const childBase = (ply + 1) * MAX_PLY;
          for (let k = 0; k < childLen; k++) {
            this.pvTable[pvBase + 1 + k] = this.pvTable[childBase + k];
          }
          this.pvLen[ply] = 1 + childLen;

          if (isRoot) {
            this.rootBestMove = m;
            this.rootBestScore = score;
          }

          if (score >= beta) {
            // Update heuristics on beta cutoff
            const bonus = Math.min(2000, depth * depth * 16 + depth * 32);
            const to64 = sqTo64Fast(to);
            if (!isTactical) {
              // Killers
              if (this.killers[ply * 2] !== m) {
                this.killers[ply * 2 + 1] = this.killers[ply * 2];
                this.killers[ply * 2] = m;
              }
              // Countermove
              if (prevPiece !== 0) {
                this.counterMoves[(prevPiece << 6) | prevTo64] = m;
              }
              // Positive history bonus
              const from64 = sqTo64Fast(from);
              this.updateButterfly(side, from64, to64, bonus);
              this.updateContHist(prevPiece, prevTo64, piece, to64, bonus);
              // Malus for earlier quiet moves that failed to cut off
              for (let q = 0; q < quietCount; q++) {
                const qm = this.quietTriedBuf[qtBase + q];
                const qf = sqTo64Fast(qm & 0x7f);
                const qt = sqTo64Fast((qm >>> 7) & 0x7f);
                const qp = board.sq[qm & 0x7f];
                this.updateButterfly(side, qf, qt, -bonus);
                this.updateContHist(prevPiece, prevTo64, qp, qt, -bonus);
              }
            } else if (isCapture) {
              const capType = flag === FLAG_EP ? PAWN : cap & 7;
              this.updateCapHist(piece, to64, capType, bonus);
              for (let c = 0; c < capCount; c++) {
                const cm = this.capTriedBuf[ctBase + c];
                const cp = board.sq[cm & 0x7f];
                const ct = sqTo64Fast((cm >>> 7) & 0x7f);
                const cCapType = ((cm >>> 17) & 3) === FLAG_EP ? PAWN : ((cm >>> 19) & 0xf) & 7;
                this.updateCapHist(cp, ct, cCapType, -bonus);
              }
            }
            break;
          }
        }
      }

      if (!isTactical) {
        this.quietTriedBuf[qtBase + quietCount++] = m;
      } else if (isCapture) {
        this.capTriedBuf[ctBase + capCount++] = m;
      }
    }

    // Checkmate or stalemate
    if (movesSearched === 0) {
      if (excl !== 0) return alpha;
      return inCheck ? -MATE_SCORE + ply : 0;
    }

    // Store in TT & update pawn correction history
    if (excl === 0) {
      const bound = bestScore >= beta ? TT_LOWER : bestScore > origAlpha ? TT_EXACT : TT_UPPER;
      this.ttStore(
        board.hashLo,
        board.hashHi,
        depth,
        scoreToTT(bestScore, ply),
        rawEval > -INF ? rawEval : 0,
        bound,
        bestMove,
      );

      if (
        !inCheck &&
        (bestMove === 0 || ((bestMove >>> 19) & 0xf) === 0) &&
        Math.abs(bestScore) < MATE_THRESHOLD &&
        Math.abs(evalScore) < MATE_THRESHOLD &&
        (bound === TT_EXACT || (bound === TT_LOWER && bestScore > evalScore) || (bound === TT_UPPER && bestScore < evalScore))
      ) {
        this.updatePawnCorr(side, board.pawnHashLo, bestScore - evalScore, depth);
      }
    }

    return bestScore;
  }

  // ---- Iterative Deepening Root Entry Point ----
  findBestMove(board: Board, opts: SearchOptions = {}): SearchResult {
    this.startMs = performance.now();
    const maxDepth = opts.maxDepth ?? 64;
    const hardBudgetMs = opts.hardBudgetMs ?? 700;
    const softBudgetMs = opts.softBudgetMs ?? Math.floor(hardBudgetMs * 0.62);
    this.hardDeadlineMs = this.startMs + hardBudgetMs;
    this.aborted = false;
    this.nodes = 0;
    this.selDepth = 0;
    this.rootExclude = opts.excludeMoves ?? null;
    this.rootCompletedDepth = 0;

    this.newSearch();

    // Instant return when only 1 legal move exists (saves time and keeps speed sharp)
    const legal = board.generateLegalMoves();
    const candidates = this.rootExclude
      ? legal.filter((m) => !this.rootExclude!.has(m))
      : legal;
    if (candidates.length === 0) {
      return { bestMove: legal[0] ?? 0, score: 0, depth: 0, nodes: 0, elapsedMs: 0, pv: [] };
    }
    if (candidates.length === 1) {
      return {
        bestMove: candidates[0],
        score: 0,
        depth: 1,
        nodes: 1,
        elapsedMs: performance.now() - this.startMs,
        pv: [candidates[0]],
      };
    }

    // Small contempt when ahead in material isn't needed if eval is zero-centered; keep slight draw avoidance
    this.contempt = 0;

    let bestMove = candidates[0];
    let bestScore = 0;
    let bestPv: number[] = [bestMove];
    let stableCount = 0;
    let prevScore = 0;

    this.rootBestMove = bestMove;
    this.rootBestScore = -INF;

    for (let depth = 1; depth <= maxDepth; depth++) {
      let score: number;
      if (depth >= 4 && Math.abs(bestScore) < MATE_THRESHOLD - 100) {
        // Aspiration windows
        let delta = 18;
        let alpha = Math.max(-INF, bestScore - delta);
        let beta = Math.min(INF, bestScore + delta);
        while (true) {
          score = this.search(board, depth, alpha, beta, 0, true, false);
          if (this.aborted) break;
          if (score <= alpha) {
            beta = (alpha + beta) >> 1;
            alpha = Math.max(-INF, score - delta);
            delta = delta * 2;
            if (delta > 500) alpha = -INF;
          } else if (score >= beta) {
            beta = Math.min(INF, score + delta);
            delta = delta * 2;
            if (delta > 500) beta = INF;
          } else {
            break;
          }
        }
      } else {
        score = this.search(board, depth, -INF, INF, 0, true, false);
      }

      if (this.aborted) {
        // Keep depth-1 fallback if we somehow aborted before finishing depth 1
        if (this.rootCompletedDepth === 0 && this.rootBestMove !== 0) {
          bestMove = this.rootBestMove;
          bestScore = this.rootBestScore;
        }
        break;
      }

      this.rootCompletedDepth = depth;
      if (this.pvLen[0] > 0) {
        const pvMove = this.pvTable[0];
        if (pvMove === bestMove) stableCount++;
        else stableCount = 0;
        bestMove = pvMove;
        bestScore = score;
        bestPv = [];
        for (let i = 0; i < this.pvLen[0]; i++) bestPv.push(this.pvTable[i]);
      }

      const elapsed = performance.now() - this.startMs;

      // Early exit on forced mate found
      if (Math.abs(bestScore) >= MATE_THRESHOLD && depth >= 6) {
        const matePlies = MATE_SCORE - Math.abs(bestScore);
        if (depth >= matePlies + 2) break;
      }

      // Adaptive soft-deadline time management
      if (depth >= 5) {
        const scoreDrop = prevScore - bestScore;
        let targetMs = softBudgetMs;
        if (stableCount >= 4 && Math.abs(scoreDrop) < 20) {
          targetMs = Math.floor(softBudgetMs * 0.65);
        } else if (scoreDrop > 35 || stableCount === 0) {
          targetMs = Math.floor(hardBudgetMs * 0.88);
        }
        if (elapsed >= targetMs) break;
      }
      prevScore = bestScore;
    }

    return {
      bestMove,
      score: bestScore,
      depth: this.rootCompletedDepth,
      nodes: this.nodes,
      elapsedMs: performance.now() - this.startMs,
      pv: bestPv,
    };
  }
}
