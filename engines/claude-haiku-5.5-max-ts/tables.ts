// Shared constants: piece codes, 0x88 geometry, move encoding, piece-square
// tables and Zobrist keys. Pure data, built once at module load.
//
// Board layout (0x88): square = rank * 16 + file, a1 = 0, h1 = 7, a8 = 112.
// Piece code = (color << 3) | type; empty square = 0.

export const WHITE = 0;
export const BLACK = 1;

export const PAWN = 1;
export const KNIGHT = 2;
export const BISHOP = 3;
export const ROOK = 4;
export const QUEEN = 5;
export const KING = 6;

export const WP = 1;
export const WN = 2;
export const WB = 3;
export const WR = 4;
export const WQ = 5;
export const WK = 6;
export const BP = 9;
export const BN = 10;
export const BB = 11;
export const BR = 12;
export const BQ = 13;
export const BK = 14;

export const MAX_PLY = 128;
export const INF = 32700;
export const MATE = 32000;
export const MATE_BOUND = MATE - MAX_PLY; // |score| >= this is a mate score

// Move encoding: bits 0-6 from, 7-13 to, 14-17 captured piece code,
// 18-20 promotion piece type, 21-23 flags.
export const M_EP = 1 << 21;
export const M_CASTLE = 1 << 22;
export const M_DOUBLE = 1 << 23;

// Direction tables. DIRS[0..3] are orthogonal (rook), DIRS[4..7] diagonal (bishop).
export const DIRS = new Int32Array([1, -1, 16, -16, 15, -15, 17, -17]);
export const KNIGHT_OFFS = new Int32Array([33, 31, 18, 14, -33, -31, -18, -14]);
export const KING_OFFS = new Int32Array([1, -1, 16, -16, 15, -15, 17, -17]);

// Castling rights: 1 = white O-O, 2 = white O-O-O, 4 = black O-O, 8 = black O-O-O.
// CASTLE_MASK[sq] is ANDed in for any move touching sq (from or to).
export const CASTLE_MASK = new Uint8Array(128).fill(15);
CASTLE_MASK[0] = 13; // a1
CASTLE_MASK[4] = 12; // e1
CASTLE_MASK[7] = 14; // h1
CASTLE_MASK[112] = 7; // a8
CASTLE_MASK[116] = 3; // e8
CASTLE_MASK[119] = 11; // h8

// Game-phase weights (pawns and kings contribute nothing); total 24 = opening.
export const PHASE_W = new Int32Array([0, 0, 1, 1, 2, 4, 0]);
export const TOTAL_PHASE = 24;

// Generic piece values for move ordering and SEE (centipawns, middlegame).
export const VAL = new Int32Array([0, 100, 320, 330, 500, 950, 20000]);

const MAT_MG = [0, 100, 320, 330, 500, 950, 0];
const MAT_EG = [0, 115, 305, 330, 520, 930, 0];

// Piece-square tables, written from white's point of view with row 0 = rank 8.
const PAWN_MG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  50, 50, 50, 50, 50, 50, 50, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
  5, 5, 10, 25, 25, 10, 5, 5,
  0, 0, 0, 20, 20, 0, 0, 0,
  5, -5, -10, 0, 0, -10, -5, 5,
  5, 10, 10, -20, -20, 10, 10, 5,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const PAWN_EG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  80, 80, 80, 80, 80, 80, 80, 80,
  50, 50, 50, 50, 50, 50, 50, 50,
  30, 30, 30, 30, 30, 30, 30, 30,
  20, 20, 20, 20, 20, 20, 20, 20,
  10, 10, 10, 10, 10, 10, 10, 10,
  10, 10, 10, 10, 10, 10, 10, 10,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const KNIGHT_PST = [
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -30, 5, 15, 20, 20, 15, 5, -30,
  -30, 0, 15, 20, 20, 15, 0, -30,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -40, -20, 0, 5, 5, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50,
];
const BISHOP_PST = [
  -20, -10, -10, -10, -10, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 10, 10, 5, 0, -10,
  -10, 5, 5, 10, 10, 5, 5, -10,
  -10, 0, 10, 10, 10, 10, 0, -10,
  -10, 10, 10, 10, 10, 10, 10, -10,
  -10, 5, 0, 0, 0, 0, 5, -10,
  -20, -10, -10, -10, -10, -10, -10, -20,
];
const ROOK_PST = [
  0, 0, 0, 0, 0, 0, 0, 0,
  5, 10, 10, 10, 10, 10, 10, 5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  0, 0, 0, 5, 5, 0, 0, 0,
];
const QUEEN_PST = [
  -20, -10, -10, -5, -5, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -5, 0, 5, 5, 5, 5, 0, -5,
  0, 0, 5, 5, 5, 5, 0, -5,
  -10, 5, 5, 5, 5, 5, 0, -10,
  -10, 0, 5, 0, 0, 0, 0, -10,
  -20, -10, -10, -5, -5, -10, -10, -20,
];
const KING_MG_PST = [
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -20, -30, -30, -40, -40, -30, -30, -20,
  -10, -20, -20, -20, -20, -20, -20, -10,
  20, 20, 0, 0, 0, 0, 20, 20,
  20, 30, 10, 0, 0, 10, 30, 20,
];
const KING_EG_PST = [
  -50, -40, -30, -20, -20, -30, -40, -50,
  -30, -20, -10, 0, 0, -10, -20, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -30, 0, 0, 0, 0, -30, -30,
  -50, -30, -30, -30, -30, -30, -30, -50,
];

const TAB_MG: number[][] = [[], PAWN_MG, KNIGHT_PST, BISHOP_PST, ROOK_PST, QUEEN_PST, KING_MG_PST];
const TAB_EG: number[][] = [[], PAWN_EG, KNIGHT_PST, BISHOP_PST, ROOK_PST, QUEEN_PST, KING_EG_PST];

// PSQ[code * 128 + sq] = material + positional value, signed for white (+) / black (-).
export const PSQ_MG = new Int32Array(16 * 128);
export const PSQ_EG = new Int32Array(16 * 128);
for (let color = 0; color < 2; color++) {
  const sign = color === WHITE ? 1 : -1;
  for (let type = 1; type <= 6; type++) {
    const code = (color << 3) | type;
    for (let rank = 0; rank < 8; rank++) {
      for (let file = 0; file < 8; file++) {
        // Table row 0 is the side's far rank: rank 8 for white, rank 1 for black.
        const row = color === WHITE ? 7 - rank : rank;
        const idx = row * 8 + file;
        const sq = rank * 16 + file;
        PSQ_MG[code * 128 + sq] = sign * (MAT_MG[type] + TAB_MG[type][idx]);
        PSQ_EG[code * 128 + sq] = sign * (MAT_EG[type] + TAB_EG[type][idx]);
      }
    }
  }
}

// Zobrist keys, generated from a fixed seed so hashes are reproducible.
let zSeed = 0x2545f491;
function rand32(): number {
  zSeed = (zSeed + 0x9e3779b9) | 0;
  let z = zSeed;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) | 0;
}

export const Z_PIECE_LO = new Int32Array(16 * 128);
export const Z_PIECE_HI = new Int32Array(16 * 128);
for (let i = 0; i < 16 * 128; i++) {
  Z_PIECE_LO[i] = rand32();
  Z_PIECE_HI[i] = rand32();
}
export const Z_CASTLE_LO = new Int32Array(16);
export const Z_CASTLE_HI = new Int32Array(16);
for (let i = 0; i < 16; i++) {
  Z_CASTLE_LO[i] = rand32();
  Z_CASTLE_HI[i] = rand32();
}
export const Z_EP_LO = new Int32Array(8); // indexed by file
export const Z_EP_HI = new Int32Array(8);
for (let i = 0; i < 8; i++) {
  Z_EP_LO[i] = rand32();
  Z_EP_HI[i] = rand32();
}
export const Z_SIDE_LO = rand32();
export const Z_SIDE_HI = rand32();
