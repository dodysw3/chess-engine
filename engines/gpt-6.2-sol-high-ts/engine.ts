import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { MAX_MOVES, Position, bindSan, legalRoot } from './position.ts';
import { Search, type PastPosition, type SearchResult } from './search.ts';

export interface Request {
    type: 'choose';
    fen: string;
    turn: 'white' | 'black';
    legal_moves: string[];
    ply: number;
    error?: string | null;
}

const HISTORY = 104;

export class Engine {
    private readonly search = new Search();
    private readonly replyMoves = new Int32Array(MAX_MOVES);
    private past: (PastPosition | undefined)[] = [];
    private afterMove: Position | undefined;
    private lastPly = -1;
    lastSearch: SearchResult | undefined;

    private followsLastMove(pos: Position, ply: number): number | undefined {
        const old = this.afterMove;
        if (!old || ply !== this.lastPly + 2 || old.side === pos.side) return undefined;
        const moves = this.replyMoves, n = old.generate(moves, false, old.inCheck());
        for (let i = 0; i < n; i++) {
            const m = moves[i];
            const matches = old.make(m) && old.low === pos.low && old.high === pos.high;
            const halfmove = old.halfmove;
            old.undo(m);
            if (matches) return halfmove;
        }
        return undefined;
    }

    choose(request: Request): string {
        const { fen, legal_moves: sans, ply } = request;
        this.lastSearch = undefined;
        const mate = sans.find(s => s.endsWith('#'));
        const fallback = mate ?? sans[0];
        try {
            const pos = new Position(fen);
            const inferred = request.error ? undefined : this.followsLastMove(pos, ply);
            if (inferred === undefined) this.past = [];
            else if (fen.trim().split(/\s+/).length < 5) pos.halfmove = inferred;
            const legal = legalRoot(pos), bound = bindSan(pos, legal, sans);
            const candidates = legal.filter(m => bound.has(m));
            if (!candidates.length || (mate && !candidates.some(m => bound.get(m) === mate))) {
                this.afterMove = undefined;
                return fallback;
            }
            let move: number;
            if (mate) move = candidates.find(m => bound.get(m) === mate)!;
            else if (candidates.length === 1) move = candidates[0];
            else {
                this.lastSearch = this.search.choose(pos, candidates, this.past);
                move = this.lastSearch.move;
            }
            const before = { low: pos.low, high: pos.high };
            pos.make(move);
            this.past.unshift({ low: pos.low, high: pos.high }, before);
            if (this.past.length > HISTORY) this.past.length = HISTORY;
            this.afterMove = pos;
            this.lastPly = ply;
            return bound.get(move)!;
        } catch (error) {
            // Never synthesize an unchecked response if a dialect of FEN or SAN is unknown.
            this.afterMove = undefined;
            process.stderr.write(`gpt-6.2-sol-high-ts: ${String(error)}\n`);
            return fallback;
        }
    }
}

function main(): void {
    const engine = new Engine();
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    lines.on('line', line => {
        let request: Request;
        try { request = JSON.parse(line); } catch { return; }
        if (request?.type !== 'choose' || typeof request.fen !== 'string' || !Array.isArray(request.legal_moves)
            || !request.legal_moves.length || !request.legal_moves.every(s => typeof s === 'string')) return;
        process.stdout.write(JSON.stringify({ type: 'move', san: engine.choose(request) }) + '\n');
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
