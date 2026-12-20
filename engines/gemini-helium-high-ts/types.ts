// Core constants, piece encodings, 0x88 helpers, and packed 32-bit move format.
// Uses pure erasable TypeScript syntax so Node v22+/v26 and Bun run directly.

export const WHITE = 0;
export const BLACK = 1;

export const EMPTY = 0;
export const PAWN = 1;
export const KNIGHT = 2;
export const BISHOP = 3;
export const ROOK = 4;
export const QUEEN = 5;
export const KING = 6;

// Piece codes: side in bit 3 (0 = white, 8 = black), type in bits 0..2 (1..6)
export const W_PAWN = 1;
export const W_KNIGHT = 2;
export const W_BISHOP = 3;
export const W_ROOK = 4;
export const W_QUEEN = 5;
export const W_KING = 6;

export const B_PAWN = 9;
export const B_KNIGHT = 10;
export const B_BISHOP = 11;
export const B_ROOK = 12;
export const B_QUEEN = 13;
export const B_KING = 14;

export const CASTLE_WK = 1;
export const CASTLE_WQ = 2;
export const CASTLE_BK = 4;
export const CASTLE_BQ = 8;

// Move flags (2 bits, stored at bits 17..18)
export const FLAG_NORMAL = 0;
export const FLAG_EP = 1;
export const FLAG_CASTLE = 2;
export const FLAG_DOUBLE_PUSH = 3;

// Packed move layout (23 bits, fits comfortably in signed 32-bit SMI):
// bits  0..6  : from square (0x88, 0..127)
// bits  7..13 : to square (0x88, 0..127)
// bits 14..16 : promotion piece type (0, KNIGHT..QUEEN)
// bits 17..18 : flags (NORMAL, EP, CASTLE, DOUBLE_PUSH)
// bits 19..22 : captured piece code (0..14)
export function encodeMove(
  from: number,
  to: number,
  promo = 0,
  flag = FLAG_NORMAL,
  captured = 0,
): number {
  return from | (to << 7) | (promo << 14) | (flag << 17) | (captured << 19);
}

export function moveFrom(m: number): number {
  return m & 0x7f;
}
export function moveTo(m: number): number {
  return (m >>> 7) & 0x7f;
}
export function movePromo(m: number): number {
  return (m >>> 14) & 0x7;
}
export function moveFlag(m: number): number {
  return (m >>> 17) & 0x3;
}
export function moveCaptured(m: number): number {
  return (m >>> 19) & 0xf;
}

// Piece helpers
export function pieceType(p: number): number {
  return p & 7;
}
export function pieceColor(p: number): number {
  return p >>> 3;
}
export function makePiece(color: number, type: number): number {
  return (color << 3) | type;
}

// 0x88 square helpers: rank 0 = rank 1, rank 7 = rank 8; file 0 = a, file 7 = h
export function makeSq(rank: number, file: number): number {
  return (rank << 4) | file;
}
export function sqRank(sq: number): number {
  return sq >>> 4;
}
export function sqFile(sq: number): number {
  return sq & 7;
}
export function sqTo64(sq: number): number {
  return ((sq >>> 4) << 3) | (sq & 7);
}
export function sq64To88(sq64: number): number {
  return ((sq64 >>> 3) << 4) | (sq64 & 7);
}
export function onBoard(sq: number): boolean {
  return (sq & 0x88) === 0;
}

export const FILE_CHARS = "abcdefgh";
export const PROMO_CHARS = ["", "", "n", "b", "r", "q", ""];
export const PIECE_CHARS = ".PNBRQK..pnbrqk.";

export function sqName(sq: number): string {
  return FILE_CHARS[sq & 7] + String((sq >>> 4) + 1);
}

export function parseSq(s: string): number {
  if (s.length < 2) return -1;
  const f = s.charCodeAt(0) - 97;
  const r = s.charCodeAt(1) - 49;
  if (f < 0 || f > 7 || r < 0 || r > 7) return -1;
  return (r << 4) | f;
}

export function charToPiece(ch: string): number {
  switch (ch) {
    case "P": return W_PAWN;
    case "N": return W_KNIGHT;
    case "B": return W_BISHOP;
    case "R": return W_ROOK;
    case "Q": return W_QUEEN;
    case "K": return W_KING;
    case "p": return B_PAWN;
    case "n": return B_KNIGHT;
    case "b": return B_BISHOP;
    case "r": return B_ROOK;
    case "q": return B_QUEEN;
    case "k": return B_KING;
    default: return EMPTY;
  }
}

// Named squares (0x88)
export const SQ_A1 = 0x00, SQ_B1 = 0x01, SQ_C1 = 0x02, SQ_D1 = 0x03;
export const SQ_E1 = 0x04, SQ_F1 = 0x05, SQ_G1 = 0x06, SQ_H1 = 0x07;
export const SQ_A8 = 0x70, SQ_B8 = 0x71, SQ_C8 = 0x72, SQ_D8 = 0x73;
export const SQ_E8 = 0x74, SQ_F8 = 0x75, SQ_G8 = 0x76, SQ_H8 = 0x77;

export const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

// Standard piece values for SEE / MVV-LVA / futility
export const SEE_VALUES = new Int32Array([0, 100, 325, 335, 500, 975, 20000]);

// Direction offsets in 0x88
export const KNIGHT_DIRS = new Int8Array([-33, -31, -18, -14, 14, 18, 31, 33]);
export const BISHOP_DIRS = new Int8Array([-17, -15, 15, 17]);
export const ROOK_DIRS = new Int8Array([-16, -1, 1, 16]);
export const KING_DIRS = new Int8Array([-17, -16, -15, -1, 1, 15, 16, 17]);

// Precomputed 0x88 attack capability table indexed by (to - from + 128).
// Bit flags: 1=knight, 2=bishop, 4=rook, 8=king, 16=white pawn attack, 32=black pawn attack
export const ATK_KNIGHT = 1;
export const ATK_BISHOP = 2;
export const ATK_ROOK = 4;
export const ATK_KING = 8;
export const ATK_WP = 16;
export const ATK_BP = 32;

export const ATTACK_MASK = new Uint8Array(256);
export const ATTACK_STEP = new Int8Array(256);

// Initialize attack tables
(function initAttackTables() {
  for (let i = 0; i < KNIGHT_DIRS.length; i++) {
    ATTACK_MASK[KNIGHT_DIRS[i] + 128] |= ATK_KNIGHT;
  }
  for (let i = 0; i < KING_DIRS.length; i++) {
    ATTACK_MASK[KING_DIRS[i] + 128] |= ATK_KING;
  }
  // White pawns attack +15, +17 (from attacker to target: target - attacker = 15 or 17)
  ATTACK_MASK[15 + 128] |= ATK_WP;
  ATTACK_MASK[17 + 128] |= ATK_WP;
  // Black pawns attack -15, -17
  ATTACK_MASK[-15 + 128] |= ATK_BP;
  ATTACK_MASK[-17 + 128] |= ATK_BP;

  for (let d = 0; d < BISHOP_DIRS.length; d++) {
    const step = BISHOP_DIRS[d];
    for (let k = 1; k < 8; k++) {
      const diff = step * k;
      if (diff >= -127 && diff <= 127) {
        ATTACK_MASK[diff + 128] |= ATK_BISHOP;
        ATTACK_STEP[diff + 128] = step;
      }
    }
  }
  for (let d = 0; d < ROOK_DIRS.length; d++) {
    const step = ROOK_DIRS[d];
    for (let k = 1; k < 8; k++) {
      const diff = step * k;
      if (diff >= -127 && diff <= 127) {
        ATTACK_MASK[diff + 128] |= ATK_ROOK;
        ATTACK_STEP[diff + 128] = step;
      }
    }
  }
})();

// Castling rights mask updated on every move: rights &= CASTLE_MASK[sq64]
export const CASTLE_MASK = new Uint8Array(64);
CASTLE_MASK.fill(15);
CASTLE_MASK[0] = 15 ^ CASTLE_WQ; // a1
CASTLE_MASK[4] = 15 ^ (CASTLE_WK | CASTLE_WQ); // e1
CASTLE_MASK[7] = 15 ^ CASTLE_WK; // h1
CASTLE_MASK[56] = 15 ^ CASTLE_BQ; // a8
CASTLE_MASK[60] = 15 ^ (CASTLE_BK | CASTLE_BQ); // e8
CASTLE_MASK[63] = 15 ^ CASTLE_BK; // h8

export const INF = 32000;
export const MATE_SCORE = 30000;
export const MATE_THRESHOLD = 29000;
export const MAX_PLY = 128;
export const MAX_MOVES = 256;
