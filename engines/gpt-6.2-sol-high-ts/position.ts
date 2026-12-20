// 0x88: a1 = 0, a8 = 112. Colors are 0/1; board pieces encode color in bit 3.
export const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
export const CAPTURE = 1 << 17, EP = 1 << 18, CASTLE = 1 << 19;
export const MAX_PLY = 112, MAX_MOVES = 256;
export const KNIGHT = [-33, -31, -18, -14, 14, 18, 31, 33];
export const DIAG = [-17, -15, 15, 17], ORTH = [-16, -1, 1, 16];
export const ALL = [...DIAG, ...ORTH];
export const STEPS = [[], [], KNIGHT, DIAG, ORTH, ALL, ALL];
export const VALUE = [0, 100, 320, 340, 510, 960, 20000];
const PHASE = [0, 0, 1, 1, 2, 4, 0];
const NAMES = ' PNBRQK';
const PROMOTIONS = [Q, N, R, B];
export const mgTable = new Int16Array(16 * 128), egTable = new Int16Array(16 * 128);
export const distance = new Int8Array(128 * 128);
const mask = new Uint8Array(128).fill(15);
mask[0] &= ~2; mask[4] &= ~3; mask[7] &= ~1;
mask[112] &= ~8; mask[116] &= ~12; mask[119] &= ~4;

// Original tapered piece-square terms, in centipawns. Dynamic terms live in evaluate.ts.
for (let s = 0; s < 128; s++) {
    if (s & 0x88) continue;
    const f = s & 7, r = s >> 4;
    for (let t = 0; t < 128; t++) {
        distance[s * 128 + t] = Math.max(Math.abs(f - (t & 7)), Math.abs(r - (t >> 4)));
    }
    const cf = Math.min(f, 7 - f), cr = Math.min(r, 7 - r);
    const center = cf + cr, edge = Math.min(cf, cr);
    const diag = f === r || f + r === 7 ? 4 : 0;
    const mg = [0,
        100 + [0, -6, 0, 10, 19, 33, 62, 0][r] + cf * 4 + (r >= 2 && r <= 4 ? cf * 4 : 0)
            - (r === 1 && cf === 3 ? 13 : 0),
        323 + 11 * center + 4 * cr - (r === 0 ? 13 : 0) - (edge === 0 ? 14 : 0) - (r >= 6 ? 9 : 0) - 52,
        342 + 6 * center + diag - (r === 0 ? 12 : 0) - (edge === 0 ? 6 : 0) - 25,
        504 + 3 * cf + (r === 6 ? 15 : 0) + (r >= 2 ? 4 : 0),
        965 + 3 * center - (r >= 3 ? 9 : 0) - (r >= 5 ? 8 : 0),
        -7 * center - r * 12 + (r === 0 && (f === 6 || f === 2) ? 33 : 0)
            + (r === 0 && (f === 1 || f === 7) ? 14 : 0),
    ];
    const eg = [0,
        111 + [0, 0, 5, 14, 26, 45, 77, 0][r] + cf * 3,
        310 + 10 * center - (edge === 0 ? 11 : 0) - 36,
        339 + 5 * center + diag - 14,
        531 + 3 * center + (r === 6 ? 13 : 0),
        962 + 6 * center + 2 * r,
        11 * center + 4 * edge - 43,
    ];
    for (let p = P; p <= K; p++) {
        mgTable[p * 128 + s] = mg[p]; egTable[p * 128 + s] = eg[p];
        mgTable[(p + 8) * 128 + (s ^ 112)] = -mg[p];
        egTable[(p + 8) * 128 + (s ^ 112)] = -eg[p];
    }
}

// Two independent 32-bit keys give a cheap index and position lock.
let randomState = 0x6db9876d;
function randomWord(): number {
    let z = (randomState = (randomState + 0x9e3779b9) | 0);
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    return z ^ (z >>> 15);
}
const Z_SIDE = 2080, Z_RIGHTS = 2048, Z_EP = 2064;
const zLow = Int32Array.from({ length: 2081 }, randomWord);
const zHigh = Int32Array.from({ length: 2081 }, randomWord);
export function square(s: string): number { return (s.charCodeAt(0) - 97) + ((s.charCodeAt(1) - 49) << 4); }
export function coordinate(s: number): string { return 'abcdefgh'[s & 7] + ((s >> 4) + 1); }
export function uci(m: number): string {
    const p = (m >> 14) & 7;
    return coordinate(m & 127) + coordinate((m >> 7) & 127) + (p ? NAMES[p].toLowerCase() : '');
}

export class Position {
    readonly board = new Int8Array(128);
    readonly ids = new Uint8Array(128);
    readonly locations = new Int16Array(33).fill(-1);
    readonly end = new Int8Array([1, 17]);
    readonly kings = new Int16Array(2);
    readonly counts = new Int8Array(16);
    side = 0; rights = 0; ep = -1; halfmove = 0; ply = 0; nullFloor = 0;
    mg = 0; eg = 0; phase = 0;
    low = 0; high = 0; pawn = 0;
    readonly lowAt = new Int32Array(MAX_PLY);
    readonly highAt = new Int32Array(MAX_PLY);
    private readonly pawnAt = new Int32Array(MAX_PLY);
    // Per-ply state saved before making the move. No allocations during search.
    private readonly undoInfo = new Int32Array(MAX_PLY * 8);

    constructor(fen: string) {
        const parts = fen.trim().split(/\s+/);
        this.side = parts[1] === 'b' || parts[1] === 'black' ? 1 : 0;
        let rank = 7, file = 0;
        for (const ch of parts[0]) {
            if (ch === '/') { rank--; file = 0; continue; }
            if (ch >= '1' && ch <= '8') { file += Number(ch); continue; }
            const side = ch < 'a' ? 0 : 1, type = NAMES.indexOf(ch.toUpperCase());
            if (type < P || file > 7 || rank < 0 || this.end[side] >= 17 + side * 16) {
                throw new Error('Invalid FEN placement');
            }
            const sq = (rank << 4) + file++, id = this.end[side]++;
            this.ids[sq] = id; this.locations[id] = sq;
            this.add(sq, type | (side << 3));
            if (type === K) this.kings[side] = sq;
        }
        if (this.counts[K] !== 1 || this.counts[K + 8] !== 1) throw new Error('Missing king');
        for (let i = 0; i < 4; i++) if (parts[2]?.includes('KQkq'[i])) this.rights |= 1 << i;
        if (parts[3] && parts[3] !== '-') this.ep = this.canonicalEp(square(parts[3]), this.side);
        this.halfmove = Math.max(0, Number(parts[4]) | 0);
        this.xor(Z_RIGHTS + this.rights);
        if (this.side) this.xor(Z_SIDE);
        if (this.ep >= 0) this.xor(Z_EP + (this.ep & 7));
        this.record();
    }

    private canonicalEp(sq: number, side: number): number {
        if ((sq & 0x88) || (sq >> 4) !== (side ? 2 : 5)) return -1;
        const b = this.board, back = sq + (side ? 16 : -16);
        if (b[sq] || b[back] !== (P | ((side ^ 1) << 3))) return -1;
        const pawn = P | (side << 3), f = back & 7;
        const left = f > 0 && b[back - 1] === pawn ? back - 1 : -1;
        const right = f < 7 && b[back + 1] === pawn ? back + 1 : -1;
        if (left < 0 && right < 0) return -1;
        // An en passant square belongs in the repetition key only if a legal capture exists.
        const enemy = b[back];
        b[back] = 0; b[sq] = pawn;
        let legal = false;
        if (left >= 0) {
            b[left] = 0; legal = !this.attacked(this.kings[side], side ^ 1); b[left] = pawn;
        }
        if (!legal && right >= 0) {
            b[right] = 0; legal = !this.attacked(this.kings[side], side ^ 1); b[right] = pawn;
        }
        b[back] = enemy; b[sq] = 0;
        return legal ? sq : -1;
    }

    private xor(i: number): void { this.low ^= zLow[i]; this.high ^= zHigh[i]; }
    private record(): void {
        this.lowAt[this.ply] = this.low; this.highAt[this.ply] = this.high; this.pawnAt[this.ply] = this.pawn;
    }
    private add(sq: number, p: number): void {
        this.board[sq] = p;
        const i = (p << 7) + sq;
        this.xor(i); this.mg += mgTable[i]; this.eg += egTable[i];
        if ((p & 7) === P) this.pawn ^= zHigh[i];
        this.phase += PHASE[p & 7]; this.counts[p]++;
    }
    private remove(sq: number, p: number): void {
        this.board[sq] = 0;
        const i = (p << 7) + sq;
        this.xor(i); this.mg -= mgTable[i]; this.eg -= egTable[i];
        if ((p & 7) === P) this.pawn ^= zHigh[i];
        this.phase -= PHASE[p & 7]; this.counts[p]--;
    }
    private shift(from: number, to: number, p: number): void {
        const id = this.ids[from], i = (p << 7) + from, j = (p << 7) + to;
        this.ids[from] = 0; this.ids[to] = id; this.locations[id] = to;
        this.board[from] = 0; this.board[to] = p;
        this.low ^= zLow[i] ^ zLow[j]; this.high ^= zHigh[i] ^ zHigh[j];
        this.mg += mgTable[j] - mgTable[i]; this.eg += egTable[j] - egTable[i];
        if ((p & 7) === P) this.pawn ^= zHigh[i] ^ zHigh[j];
    }
    private save(): number {
        const i = this.ply * 8, u = this.undoInfo;
        u[i] = this.rights; u[i + 1] = this.ep; u[i + 2] = this.halfmove;
        u[i + 3] = this.mg; u[i + 4] = this.eg; u[i + 5] = this.phase;
        return i;
    }
    make(m: number): boolean {
        const from = m & 127, to = (m >> 7) & 127, promotion = (m >> 14) & 7;
        const side = this.side, b = this.board, ids = this.ids;
        const p = b[from], type = p & 7, capSq = (m & EP) ? to + (side ? 16 : -16) : to;
        const cap = b[capSq], i = this.save();
        this.undoInfo[i + 6] = cap; this.undoInfo[i + 7] = ids[capSq];
        if (cap) {
            this.locations[ids[capSq]] = -1; ids[capSq] = 0; this.remove(capSq, cap);
        }
        this.shift(from, to, p);
        if (promotion) { this.remove(to, p); this.add(to, promotion | (side << 3)); }
        if (type === K) {
            this.kings[side] = to;
            if (m & CASTLE) {
                const rook = to > from ? from + 3 : from - 4;
                this.shift(rook, (from + to) >> 1, R | (side << 3));
            }
        }
        const rights = this.rights & mask[from] & mask[to];
        if (rights !== this.rights) {
            this.xor(Z_RIGHTS + this.rights); this.xor(Z_RIGHTS + rights); this.rights = rights;
        }
        if (this.ep >= 0) this.xor(Z_EP + (this.ep & 7));
        this.side ^= 1; this.xor(Z_SIDE);
        this.ep = type === P && (to - from === 32 || from - to === 32)
            ? this.canonicalEp((to + from) >> 1, this.side) : -1;
        if (this.ep >= 0) this.xor(Z_EP + (this.ep & 7));
        this.halfmove = cap || type === P ? 0 : this.halfmove + 1;
        this.ply++; this.record();
        return !this.attacked(this.kings[side], this.side);
    }
    undo(m: number): void {
        this.side ^= 1;
        const side = this.side, b = this.board, ids = this.ids, loc = this.locations;
        const from = m & 127, to = (m >> 7) & 127, promotion = (m >> 14) & 7;
        const i = --this.ply * 8, u = this.undoInfo, cap = u[i + 6];
        const id = ids[to], p = b[to];
        ids[to] = 0; ids[from] = id; loc[id] = from;
        b[to] = 0; b[from] = p;
        if (promotion) { this.counts[p]--; this.counts[P | (side << 3)]++; b[from] = P | (side << 3); }
        if (cap) {
            const capSq = (m & EP) ? to + (side ? 16 : -16) : to, capId = u[i + 7];
            b[capSq] = cap; ids[capSq] = capId; loc[capId] = capSq; this.counts[cap]++;
        }
        if ((p & 7) === K) {
            this.kings[side] = from;
            if (m & CASTLE) {
                const rook = to > from ? from + 3 : from - 4, dest = (from + to) >> 1;
                const rookId = ids[dest];
                ids[rook] = rookId; ids[dest] = 0; loc[rookId] = rook; b[rook] = b[dest]; b[dest] = 0;
            }
        }
        this.restore(i);
    }
    private restore(i: number): void {
        const u = this.undoInfo;
        this.rights = u[i]; this.ep = u[i + 1]; this.halfmove = u[i + 2];
        this.mg = u[i + 3]; this.eg = u[i + 4]; this.phase = u[i + 5];
        this.low = this.lowAt[this.ply]; this.high = this.highAt[this.ply]; this.pawn = this.pawnAt[this.ply];
    }
    makeNull(): number {
        const floor = this.nullFloor;
        this.save();
        if (this.ep >= 0) this.xor(Z_EP + (this.ep & 7));
        this.ep = -1; this.side ^= 1; this.xor(Z_SIDE);
        this.nullFloor = ++this.ply + 1; this.record();
        return floor;
    }
    undoNull(floor: number): void {
        this.nullFloor = floor; this.side ^= 1; this.restore(--this.ply * 8);
    }

    attacked(sq: number, side: number): boolean {
        const b = this.board, c = side << 3;
        const ps = sq + (side ? 16 : -16), left = ps - 1, right = ps + 1, pawn = c | P;
        if ((!(left & 0x88) && b[left] === pawn) || (!(right & 0x88) && b[right] === pawn)) return true;
        for (let i = 0; i < 8; i++) {
            const to = sq + KNIGHT[i];
            if (!(to & 0x88) && b[to] === (c | N)) return true;
        }
        for (let i = 0; i < 8; i++) {
            const d = ALL[i];
            let to = sq + d;
            if (to & 0x88) continue;
            let p = b[to];
            if (p === (c | K)) return true;
            while (!p) {
                to += d;
                if (to & 0x88) break;
                p = b[to];
            }
            if (p === (c | Q) || p === (c | (i < 4 ? B : R))) return true;
        }
        return false;
    }
    inCheck(): boolean { return this.attacked(this.kings[this.side], this.side ^ 1); }

    generate(out: Int32Array, tactical: boolean, inCheck: boolean): number {
        const b = this.board, side = this.side, c = side << 3, d = side ? -16 : 16;
        const start = side ? 6 : 1, promotionRank = side ? 1 : 6;
        let n = 0;
        for (let id = 1 + side * 16; id < this.end[side]; id++) {
            const from = this.locations[id];
            if (from < 0) continue;
            const piece = b[from] & 7;
            if (piece === P) {
                const push = from + d, rank = from >> 4, promotes = rank === promotionRank;
                if (!(push & 0x88) && !b[push]) {
                    const move = from | (push << 7);
                    if (promotes) {
                        for (const p of PROMOTIONS) out[n++] = move | (p << 14);
                    } else if (!tactical) {
                        out[n++] = move;
                        if (rank === start && !b[push + d]) out[n++] = from | ((push + d) << 7);
                    }
                }
                for (let offset = -1; offset <= 1; offset += 2) {
                    const to = push + offset;
                    if (to & 0x88) continue;
                    const victim = b[to], move = from | (to << 7) | CAPTURE;
                    if (victim && ((victim ^ c) & 8) && (victim & 7) !== K) {
                        if (promotes) {
                            for (const p of PROMOTIONS) out[n++] = move | (p << 14);
                        } else out[n++] = move;
                    } else if (to === this.ep) out[n++] = move | EP;
                }
                continue;
            }
            const dirs = STEPS[piece], slider = piece >= B && piece <= Q;
            for (let i = 0; i < dirs.length; i++) {
                const step = dirs[i];
                for (let to = from + step; !(to & 0x88); to += step) {
                    const victim = b[to];
                    if (victim) {
                        if (((victim ^ c) & 8) && (victim & 7) !== K) out[n++] = from | (to << 7) | CAPTURE;
                        break;
                    }
                    if (!tactical) out[n++] = from | (to << 7);
                    if (!slider) break;
                }
            }
            if (piece === K && !tactical && !inCheck && from === (side ? 116 : 4)) {
                const rights = this.rights >> (side * 2), rook = R | c;
                if ((rights & 1) && !b[from + 1] && !b[from + 2] && b[from + 3] === rook
                    && !this.attacked(from + 1, side ^ 1)) out[n++] = from | ((from + 2) << 7) | CASTLE;
                if ((rights & 2) && !b[from - 1] && !b[from - 2] && !b[from - 3] && b[from - 4] === rook
                    && !this.attacked(from - 1, side ^ 1)) out[n++] = from | ((from - 2) << 7) | CASTLE;
            }
        }
        return n;
    }

    hasLegal(scratch: Int32Array, check: boolean): boolean {
        const n = this.generate(scratch, false, check);
        for (let i = 0; i < n; i++) {
            const m = scratch[i], legal = this.make(m);
            this.undo(m);
            if (legal) return true;
        }
        return false;
    }
    dead(): boolean {
        const c = this.counts;
        if (this.phase > 8 || c[P] || c[P + 8] || c[R] || c[R + 8] || c[Q] || c[Q + 8]) return false;
        const knights = c[N] + c[N + 8];
        if (knights) return knights === 1 && !c[B] && !c[B + 8];
        let color = -1;
        for (let i = 1; i < this.locations.length; i++) {
            const s = this.locations[i];
            if (s < 0 || (this.board[s] & 7) !== B) continue;
            const v = (s + (s >> 4)) & 1;
            if (color >= 0 && color !== v) return false;
            color = v;
        }
        return true;
    }
}

export function legalRoot(pos: Position): number[] {
    const out = new Int32Array(MAX_MOVES), result: number[] = [];
    const n = pos.generate(out, false, pos.inCheck());
    for (let i = 0; i < n; i++) {
        const m = out[i], legal = pos.make(m);
        pos.undo(m);
        if (legal) result.push(m);
    }
    return result;
}

// Decode the verifier's SAN using the actual legal moves (pins and ambiguity resolved).
export function bindSan(pos: Position, legal: number[], sans: readonly string[]): Map<number, string> {
    const result = new Map<number, string>();
    for (const san of sans) {
        const clean = san.replace(/[+#]+$/, '').replace(/0/g, 'O');
        if (clean === 'O-O' || clean === 'O-O-O') {
            const m = legal.find(m => (m & CASTLE) && (((m >> 7) & 127) > (m & 127)) === (clean === 'O-O'));
            if (m !== undefined) result.set(m, san);
            continue;
        }
        const match = /^(?:([NBRQK]))?([a-h])?([1-8])?(x)?([a-h][1-8])(?:=([NBRQ]))?$/.exec(clean);
        if (!match) continue;
        const type = match[1] ? NAMES.indexOf(match[1]) : P;
        const to = square(match[5]), promotion = match[6] ? NAMES.indexOf(match[6]) : 0;
        let found = 0;
        for (const m of legal) {
            const from = m & 127;
            if (((m >> 7) & 127) !== to || (pos.board[from] & 7) !== type || ((m >> 14) & 7) !== promotion
                || Boolean(m & CAPTURE) !== Boolean(match[4]) || (m & CASTLE)) continue;
            if (match[2] && (from & 7) !== match[2].charCodeAt(0) - 97) continue;
            if (match[3] && (from >> 4) !== Number(match[3]) - 1) continue;
            if (found) { found = 0; break; }
            found = m;
        }
        if (found) result.set(found, san);
    }
    return result;
}
