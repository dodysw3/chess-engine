// Search: iterative deepening with aspiration windows, principal variation
// search over a transposition table, null-move and reverse-futility pruning,
// late-move reductions, killer and history heuristics, check extensions, and
// a quiescence search with SEE pruning.
//
// Time control is deterministic: the primary limit is a node budget, so the
// same position always yields the same move. The wall-clock limits are only a
// safety net against a slow machine and should not normally trigger.

import { MoveList, Position, mvCap, mvFrom, mvPromo, mvTo } from "./board.ts";
import { evaluate, evaluateLazy } from "./eval.ts";
import { EXACT, LOWER, TT, UPPER } from "./tt.ts";
import { INF, KING, MATE, MATE_BOUND, MAX_PLY, PAWN, VAL } from "./tables.ts";

export interface SearchLimits {
  maxDepth: number;
  nodes: number; // soft node budget; no new iteration starts beyond it
  hardMs: number; // abort the search after this many ms (safety net; keeps the choice node-based)
  exclude: number; // root move to skip (0 = none), used after an illegal-move retry
}

export interface SearchResult {
  move: number; // 0 when there is no legal move
  score: number;
  depth: number; // last fully completed iteration
  nodes: number;
}

// Late-move reduction table, indexed [depth * 64 + moveNumber].
const LMR = new Int32Array(64 * 64);
for (let d = 1; d < 64; d++) {
  for (let m = 1; m < 64; m++) {
    LMR[d * 64 + m] = Math.floor(0.75 + Math.log(d) * Math.log(m) / 2.25);
  }
}

const HISTORY_MAX = 16384;

// Draw score: a small contempt keeps the engine from welcoming repetitions when
// the position is equal. Repetition is not a rule in chess/verifier.py (it has no
// threefold rule), so repetition is only a search heuristic here: it stops the
// engine from cycling when neither side makes progress.
const CONTEMPT = 10;

const SEEN_SIZE = 4096; // slots for root positions seen in one game (open addressing)
const SEEN_PROBES = 8;

function toTT(score: number, ply: number): number {
  if (score >= MATE_BOUND) return score + ply;
  if (score <= -MATE_BOUND) return score - ply;
  return score;
}

function fromTT(score: number, ply: number): number {
  if (score >= MATE_BOUND) return score - ply;
  if (score <= -MATE_BOUND) return score + ply;
  return score;
}

export class Searcher {
  readonly tt = new TT(20);
  private pos!: Position;
  private rootSide = 0;
  // Root positions seen earlier in this game (always with the same side to move).
  private readonly seenLo = new Int32Array(SEEN_SIZE);
  private readonly seenHi = new Int32Array(SEEN_SIZE);
  private readonly seenUsed = new Uint8Array(SEEN_SIZE);
  private nodes = 0;
  private abortNodes = Infinity;
  private hardDeadline = Infinity;
  private stopped = false;
  private readonly lists: MoveList[] = [];
  private readonly rootList = new MoveList();
  private readonly rootScores = new Int32Array(256);
  private rootBest = 0;
  private readonly killers = new Int32Array(MAX_PLY * 2);
  private readonly quietBuf = new Int32Array(MAX_PLY * 64);
  private readonly history = new Int32Array(2 * 128 * 128);

  constructor() {
    for (let i = 0; i < MAX_PLY + 8; i++) this.lists.push(new MoveList());
  }

  // Forgets the game history (call when a new game starts).
  resetGame(): void {
    this.seenUsed.fill(0);
  }

  private addSeen(lo: number, hi: number): void {
    const i = lo & (SEEN_SIZE - 1);
    for (let k = 0; k < SEEN_PROBES; k++) {
      const j = (i + k) & (SEEN_SIZE - 1);
      if (!this.seenUsed[j]) {
        this.seenUsed[j] = 1;
        this.seenLo[j] = lo;
        this.seenHi[j] = hi;
        return;
      }
      if (this.seenLo[j] === lo && this.seenHi[j] === hi) return;
    }
    this.seenLo[i] = lo; // table region full: overwrite (loses only the oldest-looking entry)
    this.seenHi[i] = hi;
  }

  private hasSeen(lo: number, hi: number): boolean {
    const i = lo & (SEEN_SIZE - 1);
    for (let k = 0; k < SEEN_PROBES; k++) {
      const j = (i + k) & (SEEN_SIZE - 1);
      if (!this.seenUsed[j]) return false;
      if (this.seenLo[j] === lo && this.seenHi[j] === hi) return true;
    }
    return false;
  }

  think(pos: Position, lim: SearchLimits): SearchResult {
    this.pos = pos;
    this.nodes = 0;
    this.stopped = false;
    this.rootSide = pos.stm;
    this.addSeen(pos.hashLo, pos.hashHi);
    const t0 = performance.now();
    this.hardDeadline = t0 + lim.hardMs;
    this.abortNodes = lim.nodes; // exact node cap, so a move never runs past the budget
    this.tt.newSearch();

    // Root move list: legal moves, minus the excluded one when retrying.
    const list = this.rootList;
    pos.genMoves(list, false);
    const us = pos.stm;
    let n = 0;
    for (let i = 0; i < list.n; i++) {
      const m = list.m[i];
      pos.makeMove(m);
      const legal = !pos.isAttacked(pos.kingSq[us], us ^ 1);
      pos.unmakeMove(m);
      if (legal && m !== lim.exclude) list.m[n++] = m;
    }
    list.n = n;
    if (n === 0) return { move: 0, score: 0, depth: 0, nodes: 0 };
    this.scoreMoves(list, 0, 0);
    for (let i = 0; i < n; i++) this.rootScores[i] = list.s[i];
    this.sortRoot();
    if (n === 1) return { move: list.m[0], score: 0, depth: 0, nodes: 0 };

    let bestMove = list.m[0];
    let bestScore = 0;
    let completed = 0;
    let prev = 0;
    let stable = 0;
    let lastIterNodes = 0;

    for (let depth = 1; depth <= lim.maxDepth; depth++) {
      const iterStart = this.nodes;
      const score = this.aspirate(depth, prev);
      if (this.stopped) break;

      prev = score;
      bestScore = score;
      completed = depth;
      if (this.rootBest !== bestMove) stable = 0;
      else stable++;
      bestMove = this.rootBest;
      this.sortRoot();

      lastIterNodes = this.nodes - iterStart;
      // A mate found at distance p plies is proven shortest once the search has reached depth p.
      if (Math.abs(score) >= MATE_BOUND && depth >= MATE - Math.abs(score)) break;
      // Stop if the next iteration (about 2.5x the last one) would overrun the node budget.
      // Only node counts decide this: a wall-clock test would make the move depend on machine load.
      if (this.nodes + 2.5 * lastIterNodes > lim.nodes) break;
      if (depth >= 8 && stable >= 4 && this.nodes * 3 > lim.nodes) break; // move is settled
    }

    return { move: bestMove, score: bestScore, depth: completed, nodes: this.nodes };
  }

  // Root search with an aspiration window around the previous score.
  private aspirate(depth: number, prev: number): number {
    if (depth < 5) return this.searchRoot(depth, -INF, INF);
    let delta = 25;
    let lo = Math.max(-INF, prev - delta);
    let hi = Math.min(INF, prev + delta);
    for (;;) {
      const score = this.searchRoot(depth, lo, hi);
      if (this.stopped) return score;
      if (score <= lo && lo > -INF) {
        delta *= 2;
        lo = Math.max(-INF, prev - delta);
        continue;
      }
      if (score >= hi && hi < INF) {
        delta *= 2;
        hi = Math.min(INF, prev + delta);
        continue;
      }
      return score;
    }
  }

  private searchRoot(depth: number, alpha0: number, beta: number): number {
    const pos = this.pos;
    const list = this.rootList;
    const us = pos.stm;
    const them = us ^ 1;
    let alpha = alpha0;
    let best = -INF;
    for (let i = 0; i < list.n; i++) {
      const m = list.m[i];
      const isCap = mvCap(m) !== 0;
      pos.makeMove(m);
      const givesCheck = pos.isAttacked(pos.kingSq[them], us);
      let score: number;
      if (i === 0) {
        score = -this.search(depth - 1, -beta, -alpha, 1, true);
      } else {
        // Root reductions only from depth 6: a quiet mate-in-two must not be hidden
        // behind a reduced search that stops in quiescence (which sees captures only).
        let r = 0;
        if (depth >= 6 && i >= 3 && !isCap && !givesCheck) {
          r = LMR[Math.min(depth, 63) * 64 + Math.min(i + 1, 63)];
          if (r > depth - 2) r = depth - 2;
          if (r < 0) r = 0;
        }
        score = -this.search(depth - 1 - r, -alpha - 1, -alpha, 1, true);
        if (score > alpha && r > 0) score = -this.search(depth - 1, -alpha - 1, -alpha, 1, true);
        if (score > alpha && score < beta) score = -this.search(depth - 1, -beta, -alpha, 1, true);
      }
      pos.unmakeMove(m);
      if (this.stopped) return 0;
      this.rootScores[i] = score;
      if (score > best) best = score;
      if (score > alpha) {
        alpha = score;
        this.rootBest = m;
        if (alpha >= beta) break;
      }
    }
    return best;
  }

  // Sorts the root list best-first by the scores of the last iteration (stable).
  private sortRoot(): void {
    const list = this.rootList;
    const sc = this.rootScores;
    for (let i = 1; i < list.n; i++) {
      const m = list.m[i];
      const s = sc[i];
      let j = i - 1;
      while (j >= 0 && sc[j] < s) {
        list.m[j + 1] = list.m[j];
        sc[j + 1] = sc[j];
        j--;
      }
      list.m[j + 1] = m;
      sc[j + 1] = s;
    }
  }

  private scoreMoves(list: MoveList, ply: number, ttMove: number): void {
    const pos = this.pos;
    const b = pos.board;
    const us = pos.stm;
    const k0 = this.killers[ply * 2];
    const k1 = this.killers[ply * 2 + 1];
    for (let i = 0; i < list.n; i++) {
      const m = list.m[i];
      let s: number;
      const cap = mvCap(m);
      const promo = mvPromo(m);
      if (m === ttMove) {
        s = 2000000;
      } else if (cap !== 0) {
        const attacker = VAL[b[mvFrom(m)] & 7];
        const victim = VAL[cap & 7];
        s = 1000000 + victim * 8 - (attacker >> 3);
        if (attacker > victim) {
          const see = pos.see(m);
          if (see < 0) s = 300000 + see;
        }
      } else if (promo !== 0) {
        s = 900000 + promo;
      } else if (m === k0) {
        s = 800000;
      } else if (m === k1) {
        s = 790000;
      } else {
        s = this.history[(us << 14) | (mvFrom(m) << 7) | mvTo(m)];
      }
      list.s[i] = s;
    }
  }

  private pickNext(list: MoveList, i: number): number {
    let best = i;
    let bs = list.s[i];
    for (let j = i + 1; j < list.n; j++) {
      if (list.s[j] > bs) {
        bs = list.s[j];
        best = j;
      }
    }
    if (best !== i) {
      const tm = list.m[i];
      list.m[i] = list.m[best];
      list.m[best] = tm;
      const ts = list.s[i];
      list.s[i] = list.s[best];
      list.s[best] = ts;
    }
    return list.m[i];
  }

  private hasNonPawnPieces(side: number): boolean {
    const b = this.pos.board;
    const base = side << 3;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq];
      if (p !== 0 && (p & 8) === base) {
        const t = p & 7;
        if (t !== PAWN && t !== KING) return true;
      }
    }
    return false;
  }

  private addKiller(ply: number, m: number): void {
    if (this.killers[ply * 2] !== m) {
      this.killers[ply * 2 + 1] = this.killers[ply * 2];
      this.killers[ply * 2] = m;
    }
  }

  private bumpHistory(side: number, from: number, to: number, bonus: number): void {
    const idx = (side << 14) | (from << 7) | to;
    const h = this.history[idx];
    const b = bonus > HISTORY_MAX ? HISTORY_MAX : bonus;
    this.history[idx] = h + b - Math.trunc((h * Math.abs(b)) / HISTORY_MAX);
  }

  private drawScore(pos: Position): number {
    return pos.stm === this.rootSide ? -CONTEMPT : CONTEMPT;
  }

  // True if the current position already occurred on this path (same side to
  // move, since only even distances are compared) or earlier in the game.
  private isRepetition(pos: Position): boolean {
    const sp = pos.sp;
    const lim = Math.min(sp, pos.halfmove); // no repeat across an irreversible move
    for (let d = 2; d <= lim; d += 2) {
      const i = sp - d;
      if (pos.stLo[i] === pos.hashLo && pos.stHi[i] === pos.hashHi) return true;
    }
    return pos.stm === this.rootSide && this.hasSeen(pos.hashLo, pos.hashHi);
  }

  private search(depth0: number, alpha0: number, beta0: number, ply: number, allowNull: boolean): number {
    const pos = this.pos;
    this.nodes++;
    if ((this.nodes & 1023) === 0 && performance.now() > this.hardDeadline) this.stopped = true;
    if (this.nodes > this.abortNodes) this.stopped = true;
    if (this.stopped) return 0;

    let depth = depth0;
    let alpha = alpha0;
    let beta = beta0;
    const us = pos.stm;
    const them = us ^ 1;
    const inCheck = pos.isAttacked(pos.kingSq[us], them);

    if (ply > 0) {
      if (this.isRepetition(pos)) return this.drawScore(pos);
      if (!inCheck) {
        if (pos.halfmove >= 100) return this.drawScore(pos); // 50-move rule
        if (pos.phase <= 2 && pos.insufficientMaterial()) return this.drawScore(pos);
      }
      // Mate-distance pruning.
      if (alpha < -MATE + ply) alpha = -MATE + ply;
      if (beta > MATE - ply - 1) beta = MATE - ply - 1;
      if (alpha >= beta) return alpha;
    }

    if (inCheck) depth++; // check extension
    if (depth <= 0) return this.qsearch(alpha, beta, ply);
    if (ply >= MAX_PLY - 1) return evaluate(pos);

    const isPV = beta - alpha > 1;
    const lo0 = pos.hashLo;
    const hi0 = pos.hashHi;

    let ttMove = 0;
    const ti = this.tt.probe(lo0, hi0);
    if (ti >= 0) {
      ttMove = this.tt.move[ti];
      if (ply > 0 && this.tt.depth[ti] >= depth) {
        const s = fromTT(this.tt.score[ti], ply);
        const bd = this.tt.bound[ti];
        if (bd === EXACT || (bd === LOWER && s >= beta) || (bd === UPPER && s <= alpha)) {
          if (!isPV || bd === EXACT) return s;
        }
      }
    }

    const staticEval = inCheck ? 0 : evaluate(pos);

    // Reverse futility and null-move pruning return a bound instead of searching, which
    // can hide mating nets. They are disabled in low-material positions where those occur.
    if (!isPV && !inCheck && pos.phase > 8) {
      // Reverse futility pruning.
      if (depth <= 6 && staticEval - 80 * depth >= beta) return staticEval;
      // Null-move pruning.
      if (allowNull && depth >= 3 && staticEval >= beta && this.hasNonPawnPieces(us)) {
        const r = 3 + (depth >> 2) + (staticEval - beta > 300 ? 1 : 0);
        pos.makeNull();
        const s = -this.search(depth - 1 - r, -beta, -beta + 1, ply + 1, false);
        pos.unmakeNull();
        if (this.stopped) return 0;
        if (s >= beta) return s >= MATE_BOUND ? beta : s;
      }
    }

    // Internal iterative deepening: find a move to try first when there is none.
    if (ttMove === 0 && isPV && depth >= 6) {
      this.search(depth - 2, alpha, beta, ply, false);
      if (this.stopped) return 0;
      const t2 = this.tt.probe(lo0, hi0);
      if (t2 >= 0) ttMove = this.tt.move[t2];
    }

    const list = this.lists[ply];
    pos.genMoves(list, false);
    this.scoreMoves(list, ply, ttMove);

    let best = -INF;
    let bestMove = 0;
    let moveCount = 0;
    let qn = 0;
    const qBase = ply * 64;
    const origAlpha = alpha;

    for (let i = 0; i < list.n; i++) {
      const m = this.pickNext(list, i);
      const from = mvFrom(m);
      const to = mvTo(m);
      const cap = mvCap(m);
      const promo = mvPromo(m);
      const isCap = cap !== 0;
      const quiet = !isCap && promo === 0;

      // Pruning only once a legal move has been searched (best is set), so the
      // mate/stalemate detection below stays correct. SEE is read before the move.
      const prunable = !isPV && !inCheck && best > -MATE_BOUND;
      const losingCapture = prunable && isCap && promo === 0 && depth <= 4 && pos.see(m) < -90 * depth;

      pos.makeMove(m);
      if (pos.isAttacked(pos.kingSq[us], them)) {
        pos.unmakeMove(m);
        continue;
      }
      moveCount++;
      const givesCheck = pos.isAttacked(pos.kingSq[them], us);

      // Checking moves are never pruned, so forced mates stay visible.
      if (prunable && !givesCheck) {
        if (losingCapture ||
          (quiet && depth <= 4 && i >= 3 + depth * depth) || // late-move pruning
          (quiet && depth <= 3 && staticEval + 130 * depth <= alpha)) { // futility pruning
          pos.unmakeMove(m);
          continue;
        }
      }

      const newDepth = depth - 1;
      let score: number;
      if (moveCount === 1) {
        score = -this.search(newDepth, -beta, -alpha, ply + 1, true);
      } else {
        let r = 0;
        if (depth >= 3 && quiet && !givesCheck && !inCheck) {
          r = LMR[Math.min(depth, 63) * 64 + Math.min(moveCount, 63)];
          if (isPV) r--;
          const h = this.history[(us << 14) | (from << 7) | to];
          if (h > 0) r--;
          else if (h < 0) r++;
          if (r < 0) r = 0;
          if (r > newDepth - 1) r = newDepth - 1;
        }
        score = -this.search(newDepth - r, -alpha - 1, -alpha, ply + 1, true);
        if (score > alpha && r > 0) score = -this.search(newDepth, -alpha - 1, -alpha, ply + 1, true);
        if (score > alpha && score < beta) score = -this.search(newDepth, -beta, -alpha, ply + 1, true);
      }
      pos.unmakeMove(m);
      if (this.stopped) return 0;

      if (score > best) {
        best = score;
        bestMove = m;
        if (score > alpha) {
          alpha = score;
          if (alpha >= beta) {
            if (quiet) {
              this.addKiller(ply, m);
              this.bumpHistory(us, from, to, depth * depth);
              for (let k = 0; k < qn; k++) {
                const q = this.quietBuf[qBase + k];
                this.bumpHistory(us, mvFrom(q), mvTo(q), -depth * depth);
              }
            }
            break;
          }
        }
      }
      if (quiet && qn < 64) this.quietBuf[qBase + qn++] = m;
    }

    if (moveCount === 0) return inCheck ? -MATE + ply : 0;

    const bound = best >= beta ? LOWER : best > origAlpha ? EXACT : UPPER;
    this.tt.store(lo0, hi0, depth > 127 ? 127 : depth, bound, toTT(best, ply), bestMove);
    return best;
  }

  private qsearch(alpha0: number, beta: number, ply: number): number {
    const pos = this.pos;
    this.nodes++;
    if ((this.nodes & 1023) === 0 && performance.now() > this.hardDeadline) this.stopped = true;
    if (this.nodes > this.abortNodes) this.stopped = true;
    if (this.stopped) return 0;
    if (ply >= MAX_PLY - 1) return evaluateLazy(pos);

    const us = pos.stm;
    const them = us ^ 1;
    const inCheck = pos.isAttacked(pos.kingSq[us], them);
    let alpha = alpha0;
    let best: number;
    if (!inCheck) {
      best = evaluateLazy(pos);
      if (best >= beta) return best;
      if (best > alpha) alpha = best;
    } else {
      best = -INF;
    }

    const list = this.lists[ply];
    pos.genMoves(list, !inCheck);
    const b = pos.board;
    for (let i = 0; i < list.n; i++) {
      const m = list.m[i];
      const cap = mvCap(m);
      list.s[i] = cap !== 0 ? 1000000 + VAL[cap & 7] * 8 - (VAL[b[mvFrom(m)] & 7] >> 3) : 0;
    }

    let moveCount = 0;
    for (let i = 0; i < list.n; i++) {
      const m = this.pickNext(list, i);
      const cap = mvCap(m);
      const promo = mvPromo(m);
      if (!inCheck && promo === 0) {
        // Delta pruning: even winning the captured piece cannot reach alpha.
        if (best + VAL[cap & 7] + 200 <= alpha) continue;
        if (pos.see(m) < 0) continue;
      }
      pos.makeMove(m);
      if (pos.isAttacked(pos.kingSq[us], them)) {
        pos.unmakeMove(m);
        continue;
      }
      moveCount++;
      const score = -this.qsearch(-beta, -alpha, ply + 1);
      pos.unmakeMove(m);
      if (this.stopped) return 0;
      if (score > best) {
        best = score;
        if (score > alpha) {
          alpha = score;
          if (alpha >= beta) return best;
        }
      }
    }
    if (inCheck && moveCount === 0) return -MATE + ply;
    return best;
  }
}
