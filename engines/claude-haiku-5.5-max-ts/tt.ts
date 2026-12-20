// Transposition table: fixed-size, always-indexed by the low hash bits and
// verified with the full 64-bit key (two 32-bit halves).

export const EXACT = 1;
export const LOWER = 2; // score is a lower bound (fail-high)
export const UPPER = 3; // score is an upper bound (fail-low)

export class TT {
  readonly mask: number;
  readonly lo: Int32Array;
  readonly hi: Int32Array;
  readonly depth: Int8Array;
  readonly bound: Uint8Array; // 0 = empty slot
  readonly score: Int16Array;
  readonly move: Int32Array;
  readonly age: Uint8Array;
  private gen = 1;

  constructor(bits: number) {
    const size = 1 << bits;
    this.mask = size - 1;
    this.lo = new Int32Array(size);
    this.hi = new Int32Array(size);
    this.depth = new Int8Array(size);
    this.bound = new Uint8Array(size);
    this.score = new Int16Array(size);
    this.move = new Int32Array(size);
    this.age = new Uint8Array(size);
  }

  newSearch(): void {
    this.gen = this.gen >= 255 ? 1 : this.gen + 1;
  }

  // Index of the entry for this position, or -1.
  probe(lo: number, hi: number): number {
    const i = lo & this.mask;
    return this.bound[i] !== 0 && this.lo[i] === lo && this.hi[i] === hi ? i : -1;
  }

  store(lo: number, hi: number, depth: number, bound: number, score: number, move: number): void {
    const i = lo & this.mask;
    if (this.bound[i] !== 0 && this.lo[i] === lo && this.hi[i] === hi) {
      if (move === 0) move = this.move[i];
    } else if (this.bound[i] !== 0 && this.age[i] === this.gen && this.depth[i] > depth + 2) {
      // Keep a clearly deeper result from this same search.
      return;
    }
    this.lo[i] = lo;
    this.hi[i] = hi;
    this.depth[i] = depth;
    this.bound[i] = bound;
    this.score[i] = score;
    this.move[i] = move;
    this.age[i] = this.gen;
  }
}
