import { ALL, B, CAPTURE, CASTLE, EP, K, KNIGHT, MAX_MOVES, MAX_PLY, N, P, Q, R, VALUE, Position } from './position.ts';
import { Evaluator } from './evaluate.ts';

export const MATE = 30000;
const MATE_RANGE = MATE - MAX_PLY, INF = 31000;
const EXACT = 1, LOWER = 2, UPPER = 3;
const TT_SIZE = 1 << 17, TT_MASK = TT_SIZE - 2;
const ABORT = Symbol('search budget');
const TACTICAL = CAPTURE | (7 << 14);
const MOVE_HISTORY = 16 * 128, CONT_MASK = (1 << 16) - 1, EVAL_MASK = (1 << 15) - 1;
const LMR = new Uint8Array(72 * MAX_MOVES);
for (let d = 1; d < 72; d++) for (let n = 1; n < MAX_MOVES; n++) {
    LMR[d * MAX_MOVES + n] = Math.max(0, Math.floor(0.52 + Math.log(d) * Math.log(n) / 2.25));
}

class TranspositionTable {
    private readonly key = new Int32Array(TT_SIZE);
    private readonly lock = new Int32Array(TT_SIZE);
    private readonly data = new Int32Array(TT_SIZE); // generation, depth, bound
    readonly move = new Int32Array(TT_SIZE);
    private readonly score = new Int16Array(TT_SIZE);
    private generation = 0;

    nextRoot(): void {
        this.generation++;
        if (this.generation >= 0x200000) { this.generation = 1; this.data.fill(0); }
    }
    private hash(pos: Position): number {
        // Near the 50-move limit a difference in the clock can change the result.
        return pos.low ^ (pos.halfmove >= 80 ? Math.imul(0x45d9f3b, pos.halfmove) : 0);
    }
    probe(pos: Position): number {
        const h = this.hash(pos), slot = h & TT_MASK;
        if (this.data[slot] && this.key[slot] === h && this.lock[slot] === pos.high) return slot;
        if (this.data[slot + 1] && this.key[slot + 1] === h && this.lock[slot + 1] === pos.high) return slot + 1;
        return -1;
    }
    usable(index: number, depth: number): boolean {
        const m = this.data[index];
        return (m >>> 10) === this.generation && ((m >> 2) & 255) >= depth;
    }
    bound(index: number): number { return this.data[index] & 3; }
    value(index: number, ply: number): number {
        const value = this.score[index];
        return value >= MATE_RANGE ? value - ply : value <= -MATE_RANGE ? value + ply : value;
    }
    store(pos: Position, index: number, depth: number, ply: number, value: number, bound: number, move: number): void {
        const key = this.hash(pos);
        if (index < 0) {
            index = key & TT_MASK;
            const a = this.data[index], b = this.data[index + 1];
            const qa = ((a >> 2) & 255) - ((a >>> 10) === this.generation ? 0 : 12);
            const qb = ((b >> 2) & 255) - ((b >>> 10) === this.generation ? 0 : 12);
            if (a && (!b || qa > qb)) index++;
        } else {
            if (!move) move = this.move[index];
            if (bound !== EXACT && this.usable(index, depth + 4)) return;
        }
        this.key[index] = key; this.lock[index] = pos.high; this.move[index] = move;
        this.score[index] = value >= MATE_RANGE ? value + ply : value <= -MATE_RANGE ? value - ply : value;
        this.data[index] = (this.generation << 10) | (depth << 2) | bound;
    }
}

// Static exchange evaluation, used only where a nominally losing capture is plausible.
// It models discovered attacks on the exchange square and the legality of king captures.
class Exchange {
    private readonly removed = new Int16Array(32);
    private readonly pieces = new Int8Array(32);
    private readonly gain = new Int32Array(32);

    private least(b: Int8Array, target: number, color: number): number {
        const p = color | P, back = target + (color ? 16 : -16);
        if (!((back - 1) & 0x88) && b[back - 1] === p) return back - 1;
        if (!((back + 1) & 0x88) && b[back + 1] === p) return back + 1;
        for (let i = 0; i < 8; i++) {
            const s = target + KNIGHT[i];
            if (!(s & 0x88) && b[s] === (color | N)) return s;
        }
        let best = -1, bestType = 7;
        for (let i = 0; i < 8; i++) {
            const d = ALL[i];
            for (let s = target + d; !(s & 0x88); s += d) {
                const p = b[s];
                if (!p) continue;
                const type = p & 7;
                if ((p & 8) === color && type < bestType &&
                    (type === Q || type === (i < 4 ? B : R) || (type === K && s === target + d))) {
                    if (type === B) return s;
                    bestType = type; best = s;
                }
                break;
            }
        }
        return best;
    }

    value(pos: Position, m: number): number {
        const b = pos.board, from = m & 127, to = (m >> 7) & 127, type = b[from] & 7;
        const prom = (m >> 14) & 7, ep = Boolean(m & EP);
        const victim = ep ? P : b[to] & 7;
        if (!prom && VALUE[victim] >= VALUE[type]) return VALUE[victim] - VALUE[type];
        const removed = this.removed, pieces = this.pieces, gain = this.gain;
        let n = 0, depth = 0;
        let occupant = prom || type, color = (pos.side ^ 1) << 3;
        gain[0] = VALUE[victim] + (prom ? VALUE[prom] - VALUE[P] : 0);
        removed[n] = from; pieces[n++] = b[from]; b[from] = 0;
        if (ep) {
            const s = to + (color ? -16 : 16);
            removed[n] = s; pieces[n++] = b[s]; b[s] = 0;
        }
        while (occupant !== K && n < 31) {
            const s = this.least(b, to, color);
            if (s < 0) break;
            const p = b[s], r = p & 7;
            b[s] = 0;
            if (r === K && this.least(b, to, color ^ 8) >= 0) { b[s] = p; break; }
            removed[n] = s; pieces[n++] = p;
            const promotes = r === P && ((to >> 4) === (color ? 0 : 7));
            gain[depth + 1] = VALUE[occupant] - gain[depth] + (promotes ? VALUE[Q] - VALUE[P] : 0);
            depth++; occupant = promotes ? Q : r; color ^= 8;
        }
        while (n) { n--; b[removed[n]] = pieces[n]; }
        while (depth > 0) { gain[depth - 1] = -Math.max(-gain[depth - 1], gain[depth]); depth--; }
        return gain[0];
    }
}

export interface PastPosition { low: number; high: number }
export interface SearchResult { move: number; score: number; depth: number; nodes: number }
interface RootMove { move: number; score: number }

export class Search {
    private readonly evaluator = new Evaluator();
    private readonly tt = new TranspositionTable();
    private readonly exchange = new Exchange();
    private readonly moves = Array.from({ length: MAX_PLY }, () => new Int32Array(MAX_MOVES));
    private readonly scores = Array.from({ length: MAX_PLY }, () => new Int32Array(MAX_MOVES));
    private readonly exchanges = Array.from({ length: MAX_PLY }, () => new Int16Array(MAX_MOVES));
    private readonly killers = new Int32Array(MAX_PLY * 2);
    private readonly history = new Int16Array(MOVE_HISTORY);
    private readonly continuation = new Int16Array(CONT_MASK + 1);
    private readonly evalKey = new Int32Array(EVAL_MASK + 1);
    private readonly evalLock = new Int32Array(EVAL_MASK + 1);
    private readonly evalValues = new Int16Array(EVAL_MASK + 1);
    private readonly counter = new Int32Array(MOVE_HISTORY);
    private readonly path = new Int16Array(MAX_PLY);
    private readonly evalStack = new Int32Array(MAX_PLY);
    private past: (PastPosition | undefined)[] = [];
    private nodes = 0;
    private limit = 0;
    private deadline = 0;

    private visit(): void {
        if (++this.nodes > this.limit || ((this.nodes & 127) === 0 && performance.now() > this.deadline)) throw ABORT;
    }
    private repetition(pos: Position, ply: number): boolean {
        if (pos.halfmove < 4) return false;
        const low = pos.low, high = pos.high, min = ply - pos.halfmove;
        for (let i = ply - 2; i >= Math.max(0, min, pos.nullFloor); i -= 2) {
            if (pos.lowAt[i] === low && pos.highAt[i] === high) return true;
        }
        if (pos.nullFloor) return false;
        let hits = 0;
        for (let i = (ply & 1) ? -1 : -2; i >= Math.max(min, -this.past.length); i -= 2) {
            const past = this.past[-i - 1];
            if (past?.low === low && past.high === high && ++hits >= 2) return true;
        }
        return false;
    }

    private evaluate(pos: Position): number {
        const slot = pos.low & EVAL_MASK;
        if (this.evalKey[slot] === pos.low && this.evalLock[slot] === pos.high) return this.evalValues[slot];
        const value = this.evaluator.evaluate(pos);
        this.evalKey[slot] = pos.low; this.evalLock[slot] = pos.high; this.evalValues[slot] = value;
        return value;
    }
    private order(pos: Position, ply: number, n: number, ttMove: number, qsearch: boolean): void {
        const moves = this.moves[ply], scores = this.scores[ply], see = this.exchanges[ply], b = pos.board;
        const killer1 = this.killers[ply * 2], killer2 = this.killers[ply * 2 + 1];
        const previous = ply ? this.path[ply - 1] : 0, counter = this.counter[previous];
        const context = Math.imul(previous, 0x45d9f3b) & CONT_MASK;
        for (let i = 0; i < n; i++) {
            const m = moves[i], from = m & 127, to = (m >> 7) & 127;
            if (m === ttMove) { scores[i] = 2_000_000; see[i] = 0; continue; }
            if (m & TACTICAL) {
                const prom = (m >> 14) & 7, victim = (m & EP) ? P : b[to] & 7, piece = b[from] & 7;
                const raw = VALUE[victim] * 12 - VALUE[piece] + (prom ? VALUE[prom] * 9 : 0);
                const margin = prom ? 0 : this.exchange.value(pos, m);
                see[i] = margin;
                scores[i] = (margin >= 0 ? 1_000_000 : qsearch ? 0 : -150_000) + raw;
            } else if (m === killer1) scores[i] = 900_000;
            else if (m === killer2) scores[i] = 890_000;
            else if (m === counter) scores[i] = 880_000;
            else {
                const key = (b[from] << 7) + to;
                scores[i] = this.history[key] + this.continuation[context ^ key] + ((m & CASTLE) ? 140 : 0);
            }
        }
    }
    private pick(ply: number, start: number, end: number): number {
        const moves = this.moves[ply], scores = this.scores[ply];
        let best = start;
        for (let i = start + 1; i < end; i++) if (scores[i] > scores[best]) best = i;
        const chosen = moves[best], priority = scores[best], see = this.exchanges[ply], exchange = see[best];
        moves[best] = moves[start]; scores[best] = scores[start]; see[best] = see[start];
        moves[start] = chosen; scores[start] = priority; see[start] = exchange;
        return chosen;
    }
    private learn(pos: Position, m: number, ply: number, depth: number, toIndex: number): void {
        if (this.killers[ply * 2] !== m) {
            this.killers[ply * 2 + 1] = this.killers[ply * 2]; this.killers[ply * 2] = m;
        }
        const prev = ply ? this.path[ply - 1] : 0;
        if (prev) this.counter[prev] = m;
        const context = Math.imul(prev, 0x45d9f3b) & CONT_MASK;
        const bonus = Math.min(1600, 20 * depth * depth + 30), history = this.history, cont = this.continuation, b = pos.board;
        const key = (b[m & 127] << 7) + ((m >> 7) & 127), ck = context ^ key;
        history[key] += bonus - ((history[key] * bonus / 8192) | 0);
        cont[ck] += bonus - ((cont[ck] * bonus / 8192) | 0);
        for (let i = 0; i < toIndex; i++) {
            const other = this.moves[ply][i];
            if (other & TACTICAL) continue;
            const idx = (b[other & 127] << 7) + ((other >> 7) & 127);
            history[idx] -= bonus + ((history[idx] * bonus / 8192) | 0);
            const ci = context ^ idx;
            cont[ci] -= bonus + ((cont[ci] * bonus / 8192) | 0);
        }
    }

    private qsearch(pos: Position, alpha: number, beta: number, ply: number, check: boolean): number {
        this.visit();
        if (ply >= MAX_PLY - 2) return this.evaluate(pos);
        if (pos.dead() || this.repetition(pos, ply)) return 0;
        if (pos.halfmove >= 100 && !pos.nullFloor) {
            return check && !pos.hasLegal(this.moves[ply], true) ? -MATE + ply : 0;
        }
        const baseAlpha = alpha, entry = this.tt.probe(pos);
        if (entry >= 0 && this.tt.usable(entry, 0) && beta === alpha + 1) {
            const v = this.tt.value(entry, ply), b = this.tt.bound(entry);
            if (b === EXACT || (b === LOWER && v >= beta) || (b === UPPER && v <= alpha)) return v;
        }
        let best = check ? -MATE + ply : this.evaluate(pos), bestMove = 0;
        if (!check) {
            if (best >= beta) {
                // Stand-pat is not legal in stalemate. Probe in the positions where it is common.
                if (pos.phase <= 5 && !pos.hasLegal(this.moves[ply], false)) return 0;
                this.tt.store(pos, this.tt.probe(pos), 0, ply, best, LOWER, 0);
                return best;
            }
            if (best > alpha) alpha = best;
        }
        const moves = this.moves[ply], n = pos.generate(moves, !check, check), ttMove = entry >= 0 ? this.tt.move[entry] : 0;
        this.order(pos, ply, n, ttMove, true);
        let legalCount = 0;
        for (let i = 0; i < n; i++) {
            const m = this.pick(ply, i, n), from = m & 127, to = (m >> 7) & 127;
            const piece = pos.board[from], victim = (m & EP) ? P : pos.board[to] & 7;
            const skip = !check && !(m & (7 << 14)) && m !== ttMove && (this.exchanges[ply][i] < -60
                || (pos.phase > 4 && best + VALUE[victim] + 190 < alpha && alpha < MATE_RANGE));
            if (!pos.make(m)) { pos.undo(m); continue; }
            legalCount++;
            const givesCheck = pos.inCheck();
            if (skip && !givesCheck) { pos.undo(m); continue; }
            this.path[ply] = (piece << 7) + to;
            let score: number;
            try { score = -this.qsearch(pos, -beta, -alpha, ply + 1, givesCheck); }
            finally { pos.undo(m); }
            if (score > best) { best = score; bestMove = m; }
            if (score > alpha) alpha = score;
            if (alpha >= beta) break;
        }
        if (!check && !legalCount && pos.phase <= 5 && !pos.hasLegal(moves, false)) return 0;
        this.tt.store(pos, this.tt.probe(pos), 0, ply, best, best >= beta ? LOWER : best > baseAlpha ? EXACT : UPPER, bestMove);
        return best;
    }

    private negamax(pos: Position, depth: number, alpha: number, beta: number, ply: number,
        check: boolean, allowNull: boolean): number {
        const pv = beta > alpha + 1;
        if (check && depth > 0 && depth < 11 && ply < 24) depth++;
        if (depth <= 0) return this.qsearch(pos, alpha, beta, ply, check);
        this.visit();
        if (ply >= MAX_PLY - 2) return this.evaluate(pos);
        if (pos.dead() || this.repetition(pos, ply)) return 0;
        if (pos.halfmove >= 100 && !pos.nullFloor) {
            return check && !pos.hasLegal(this.moves[ply], true) ? -MATE + ply : 0;
        }
        alpha = Math.max(alpha, -MATE + ply);
        beta = Math.min(beta, MATE - ply - 1);
        if (alpha >= beta) return alpha;
        const oldAlpha = alpha, entry = this.tt.probe(pos), ttMove = entry >= 0 ? this.tt.move[entry] : 0;
        if (!pv && entry >= 0 && this.tt.usable(entry, depth)) {
            const v = this.tt.value(entry, ply), b = this.tt.bound(entry);
            if (b === EXACT || (b === LOWER && v >= beta) || (b === UPPER && v <= alpha)) return v;
        }
        const staticEval = check ? -INF : this.evaluate(pos);
        this.evalStack[ply] = staticEval;
        const improving = !check && ply > 2 && staticEval > this.evalStack[ply - 2];
        if (!pv && !check && Math.abs(beta) < MATE_RANGE && pos.phase > 4 && pos.halfmove < 80) {
            if (depth <= 6 && staticEval - (84 * depth + (improving ? 12 : 48)) >= beta) {
                return (staticEval + beta) >> 1;
            }
            if (depth <= 2 && staticEval + 180 * depth < alpha) {
                const score = this.qsearch(pos, alpha, beta, ply, false);
                if (score <= alpha) return score;
            }
            const c = pos.side << 3, counts = pos.counts;
            if (allowNull && depth >= 3 && depth <= 8 && staticEval >= beta + (depth < 5 ? 32 : 0)
                && (counts[c | Q] || counts[c | R] || counts[c | B] + counts[c | N] >= 2)) {
                const reduction = 3 + (depth >> 2) + Math.min(2, ((staticEval - beta) / 180) | 0);
                const floor = pos.makeNull();
                this.path[ply] = 0;
                let score: number;
                try { score = -this.negamax(pos, depth - reduction, -beta, 1 - beta, ply + 1, false, false); }
                finally { pos.undoNull(floor); }
                if (score >= beta) return Math.min(score, MATE_RANGE - 1);
            }
        }
        if (!ttMove && depth >= 5 && !check) depth--;
        const n = pos.generate(this.moves[ply], false, check);
        this.order(pos, ply, n, ttMove, false);
        let best = -INF, bestMove = 0, legalCount = 0, searched = 0, quiets = 0;
        for (let i = 0; i < n; i++) {
            const m = this.pick(ply, i, n), from = m & 127, to = (m >> 7) & 127;
            const piece = pos.board[from], quiet = !(m & TACTICAL), priority = this.scores[ply][i];
            const rr = pos.side ? 7 - (to >> 4) : to >> 4;
            const pawnThreat = (piece & 7) === P && rr >= 6;
            const mayPrune = !check && !pv && searched > 0 && best > -MATE_RANGE && m !== ttMove && pos.phase > 3;
            const weakQuiet = mayPrune && quiet && !pawnThreat && !(m & CASTLE) && priority < 880_000;
            const prune = (weakQuiet && ((depth <= 3 && quiets >= (improving ? 5 : 3) + depth * depth)
                || (depth <= 2 && staticEval + 105 * depth + 70 <= alpha && priority < 600)))
                || (mayPrune && !quiet && depth <= 4 && priority < 0 && this.exchanges[ply][i] < -85 * depth);
            if (!pos.make(m)) { pos.undo(m); continue; }
            legalCount++;
            const givesCheck = pos.inCheck();
            if (prune && !givesCheck) { pos.undo(m); continue; }
            if (quiet) quiets++;
            this.path[ply] = (piece << 7) + to;
            const next = depth - 1;
            let score: number;
            try {
                if (searched === 0) score = -this.negamax(pos, next, -beta, -alpha, ply + 1, givesCheck, true);
                else {
                    let reduction = 0;
                    if (depth >= 3 && searched >= (pv ? 3 : 2) && !check && !givesCheck && !pawnThreat
                        && (quiet || priority < 0) && !(m & CASTLE)) {
                        reduction = LMR[depth * MAX_MOVES + searched + 1] + (pv || improving ? 0 : 1);
                        if (priority >= 880_000 || priority > 1800) reduction--;
                        if (priority < -2500) reduction++;
                        reduction = Math.max(0, Math.min(next - 1, reduction));
                    }
                    score = -this.negamax(pos, next - reduction, -alpha - 1, -alpha, ply + 1, givesCheck, true);
                    if (reduction && score > alpha) score = -this.negamax(pos, next, -alpha - 1, -alpha, ply + 1, givesCheck, true);
                    if (pv && score > alpha && score < beta) score = -this.negamax(pos, next, -beta, -alpha, ply + 1, givesCheck, true);
                }
            } finally { pos.undo(m); }
            searched++;
            if (score > best) { best = score; bestMove = m; }
            if (score > alpha) alpha = score;
            if (alpha >= beta) {
                if (quiet) this.learn(pos, m, ply, depth, i);
                break;
            }
        }
        if (!legalCount) return check ? -MATE + ply : 0;
        this.tt.store(pos, this.tt.probe(pos), depth, ply, best, best >= beta ? LOWER : best > oldAlpha ? EXACT : UPPER, bestMove);
        return best;
    }

    private root(pos: Position, list: RootMove[], depth: number, alpha: number, beta: number): RootMove {
        let best = -INF, bestMove = list[0].move;
        for (let i = 0; i < list.length; i++) {
            const m = list[i].move, from = m & 127, to = (m >> 7) & 127;
            this.path[0] = (pos.board[from] << 7) + to;
            pos.make(m);
            let score: number;
            try {
                const check = pos.inCheck();
                if (i === 0) score = -this.negamax(pos, depth - 1, -beta, -alpha, 1, check, true);
                else {
                    score = -this.negamax(pos, depth - 1, -alpha - 1, -alpha, 1, check, true);
                    if (score > alpha && score < beta) score = -this.negamax(pos, depth - 1, -beta, -alpha, 1, check, true);
                }
            } finally { pos.undo(m); }
            list[i].score = score > alpha || i === 0 ? score : Math.min(score, alpha - 1);
            if (score > best) { best = score; bestMove = m; }
            if (score > alpha) alpha = score;
            if (alpha >= beta) break;
        }
        // Keep the best first even on aspiration fail-high (some siblings are unsearched).
        list.sort((a, b) => a === b ? 0 : a.move === bestMove ? -1 : b.move === bestMove ? 1 : b.score - a.score);
        return { move: bestMove, score: best };
    }

    choose(pos: Position, rootMoves: number[], past: (PastPosition | undefined)[],
        softNodes = 18_000, wallMs = 475, maxDepth = 64): SearchResult {
        this.nodes = 0;
        this.limit = Math.floor(softNodes * 1.6);
        this.deadline = performance.now() + wallMs;
        this.tt.nextRoot(); this.killers.fill(0); this.history.fill(0); this.counter.fill(0); this.continuation.fill(0);
        this.past = past;
        this.evalStack[0] = this.evaluate(pos);
        const entry = this.tt.probe(pos), ttMove = entry >= 0 ? this.tt.move[entry] : 0;
        this.moves[0].set(rootMoves); this.order(pos, 0, rootMoves.length, ttMove, false);
        const list: RootMove[] = rootMoves.map((move, i) => ({ move, score: this.scores[0][i] }));
        list.sort((a, b) => b.score - a.score);
        let result: RootMove = { move: list[0].move, score: 0 }, completed = 0, stable = 0;
        try {
            for (let d = 1; d <= maxDepth; d++) {
                let window = 31, alpha = d >= 5 ? result.score - window : -INF, beta = d >= 5 ? result.score + window : INF;
                let next: RootMove;
                for (;;) {
                    next = this.root(pos, list, d, alpha, beta);
                    if (next.score <= alpha) alpha = Math.max(-INF, alpha - window);
                    else if (next.score >= beta) beta = Math.min(INF, beta + window);
                    else break;
                    window = Math.min(INF, window * 2);
                }
                stable = result.move === next.move ? stable + 1 : 0;
                const swing = Math.abs(result.score - next.score);
                result = next; completed = d;
                this.tt.store(pos, this.tt.probe(pos), d, 0, result.score, EXACT, result.move);
                if (Math.abs(result.score) >= MATE_RANGE) break;
                const target = stable >= 2 && swing < 25 ? softNodes * 0.72 : softNodes;
                if (this.nodes >= target) break;
            }
        } catch (err) {
            if (err !== ABORT) throw err;
        }
        return { ...result, depth: completed, nodes: this.nodes };
    }
}
