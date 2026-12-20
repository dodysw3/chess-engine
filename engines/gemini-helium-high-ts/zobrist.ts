// Deterministic 64-bit Zobrist hashing implemented as split (lo, hi) Uint32 pairs.
// Zero BigInt allocations -> runs purely in CPU registers in V8 and JSC.

function createPrng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    // Mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

const rand = createPrng(0x20261220);

// Index: piece * 64 + sq64 (piece in 0..15, though only 1..6 and 9..14 used)
export const Z_PIECE_LO = new Uint32Array(16 * 64);
export const Z_PIECE_HI = new Uint32Array(16 * 64);

// Side to move (applied when black to move)
export const Z_SIDE_LO = rand();
export const Z_SIDE_HI = rand();

// Castling rights (0..15)
export const Z_CASTLE_LO = new Uint32Array(16);
export const Z_CASTLE_HI = new Uint32Array(16);

// En passant file (0..7 = a..h, 8 = none)
export const Z_EP_LO = new Uint32Array(9);
export const Z_EP_HI = new Uint32Array(9);

for (let i = 0; i < 16 * 64; i++) {
  Z_PIECE_LO[i] = rand();
  Z_PIECE_HI[i] = rand();
}
for (let i = 0; i < 16; i++) {
  Z_CASTLE_LO[i] = rand();
  Z_CASTLE_HI[i] = rand();
}
for (let i = 0; i < 8; i++) {
  Z_EP_LO[i] = rand();
  Z_EP_HI[i] = rand();
}
Z_EP_LO[8] = 0;
Z_EP_HI[8] = 0;
