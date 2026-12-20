/**
 * glm-5.3-flash-max-ts — TypeScript chess engine.
 *
 * Speaks the repo's JSON-lines protocol on stdin/stdout (one object per line):
 *   in:  {"type":"choose","fen":...,"turn":"white|black","legal_moves":[SAN...],"ply":N,"error":null}
 *   out: {"type":"move","from":"e2","to":"e4"}   (or {"type":"move","san":...} as fallback)
 *
 * Board: 0x88. Search: iterative deepening, aspiration windows, PVS, transposition
 * table, null-move pruning, LMR, futility/LMP, SEE-pruned captures, quiescence
 * with check evasions, killer/history ordering, repetition scoring.
 * Eval: tapered material+PST with pawn-structure, rook-file, bishop-pair,
 * king-shield, outpost and mop-up terms.
 *
 * Time: per-move budget (--budget-ms, default 820) with a game-long CPU taper
 * so total process CPU stays under the sandbox's 120 s rlimit even in
 * 400-ply games. Reply path: {"from","to"} so no SAN string matching is needed;
 * if anything goes wrong we answer with the first given SAN, which is always legal.
 *
 * Debug modes: --perft <depth> [fen], --bench [ms-per-pos], --search <ms> [fen]
 */

// ---------------------------------------------------------------------------
// Constants & small helpers
// ---------------------------------------------------------------------------

const EMPTY = 0;
const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const WHITE = 0, BLACK = 1;

const MATE = 30000;
const MATE_BOUND = 29000;
const INF = 32000;
const MAX_PLY = 96;
const MAX_UNDO = 1400;

const F_EP = 1 << 24, F_CASTLE = 2 << 24, F_DPUSH = 4 << 24;
const FLAG_MASK = 7 << 24;

function mFrom(m: number): number { return m & 127; }
function mTo(m: number): number { return (m >>> 8) & 127; }
function mPiece(m: number): number { return (m >>> 16) & 15; }
function mPromo(m: number): number { return (m >>> 20) & 7; }
function encMove(from: number, to: number, piece: number, promo: number, flags: number): number {
  return from | (to << 8) | (piece << 16) | (promo << 20) | flags;
}

function sqName(sq: number): string {
  return String.fromCharCode(97 + (sq & 7)) + String.fromCharCode(49 + (sq >> 4));
}

// Material values (mg used for ordering/SEE, both tapered in eval)
const MAT_MG = new Int32Array(16); // index by piece id
const MAT_EG = new Int32Array(16);
const MG_VAL = [0, 100, 322, 332, 510, 1010, 0];
const EG_VAL = [0, 118, 300, 312, 540, 1010, 0];
for (let c = 0; c < 2; c++) {
  for (let t = 1; t <= 6; t++) {
    MAT_MG[(c << 3) | t] = MG_VAL[t];
    MAT_EG[(c << 3) | t] = EG_VAL[t];
  }
}

const KNIGHT_OFFS = new Int32Array([33, 31, 18, 14, -33, -31, -18, -14]);
const KING_OFFS = new Int32Array([17, 16, 15, 1, -17, -16, -15, -1]);
const BISHOP_DIRS = new Int32Array([17, 15, -15, -17]);
const ROOK_DIRS = new Int32Array([16, 1, -1, -16]);

// Castling rights bits
const CR_WK = 1, CR_WQ = 2, CR_BK = 4, CR_BQ = 8;
const CASTLE_MASK = new Int32Array(128).fill(15);
CASTLE_MASK[0] = 15 & ~CR_WQ;
CASTLE_MASK[7] = 15 & ~CR_WK;
CASTLE_MASK[4] = 15 & ~(CR_WK | CR_WQ);
CASTLE_MASK[112] = 15 & ~CR_BQ;
CASTLE_MASK[119] = 15 & ~CR_BK;
CASTLE_MASK[116] = 15 & ~(CR_BK | CR_BQ);

// King-to-king chebyshev distance and center-distance tables
const KDIST = new Int8Array(128 * 128);
const CENTERNESS = new Int8Array(128); // min(f,7-f)+min(r,7-r), 0..6 (bigger = more central)
for (let s1 = 0; s1 < 128; s1++) {
  if (s1 & 0x88) continue;
  const f1 = s1 & 7, r1 = s1 >> 4;
  CENTERNESS[s1] = Math.min(f1, 7 - f1) + Math.min(r1, 7 - r1);
  for (let s2 = 0; s2 < 128; s2++) {
    if (s2 & 0x88) continue;
    const dr = Math.abs((s1 >> 4) - (s2 >> 4));
    const df = Math.abs((s1 & 7) - (s2 & 7));
    KDIST[s1 * 128 + s2] = Math.max(dr, df);
  }
}

// ---------------------------------------------------------------------------
// Zobrist hashing (deterministic xorshift32; hash kept as two 32-bit halves)
// ---------------------------------------------------------------------------

let _zs = 0x9e3779b9 | 0;
function rnd32(): number {
  let x = _zs;
  x ^= x << 13; x |= 0;
  x ^= x >>> 17;
  x ^= x << 5; x |= 0;
  _zs = x | 0;
  return x | 0;
}

const Z_PIECE_LO = new Int32Array(16 * 128);
const Z_PIECE_HI = new Int32Array(16 * 128);
const Z_CASTLE_LO = new Int32Array(16);
const Z_CASTLE_HI = new Int32Array(16);
const Z_EP_LO = new Int32Array(8);
const Z_EP_HI = new Int32Array(8);
const Z_SIDE_LO = rnd32();
const Z_SIDE_HI = rnd32();
for (let i = 0; i < 16 * 128; i++) { Z_PIECE_LO[i] = rnd32(); Z_PIECE_HI[i] = rnd32(); }
for (let i = 0; i < 16; i++) { Z_CASTLE_LO[i] = rnd32(); Z_CASTLE_HI[i] = rnd32(); }
for (let i = 0; i < 8; i++) { Z_EP_LO[i] = rnd32(); Z_EP_HI[i] = rnd32(); }

// ---------------------------------------------------------------------------
// Piece-square tables (white perspective, index 0 = a8 ... 63 = h1)
// ---------------------------------------------------------------------------

const P_MG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  34, 36, 38, 42, 42, 38, 36, 34,
  14, 18, 22, 28, 28, 22, 18, 14,
  4, 10, 14, 24, 24, 14, 10, 4,
  2, 6, 10, 18, 18, 10, 6, 2,
  2, -2, -4, 6, 6, -4, -2, 2,
  8, 14, 14, -16, -16, 14, 14, 8,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const P_EG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  70, 70, 70, 70, 70, 70, 70, 70,
  34, 36, 38, 40, 40, 38, 36, 34,
  16, 20, 26, 32, 32, 26, 20, 16,
  8, 12, 18, 26, 26, 18, 12, 8,
  4, 6, 10, 16, 16, 10, 6, 4,
  2, 4, 4, 8, 8, 4, 4, 2,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const N_MG = [
  -60, -32, -20, -14, -14, -20, -32, -60,
  -28, -8, 2, 8, 8, 2, -8, -28,
  -12, 8, 18, 24, 24, 18, 8, -12,
  -8, 10, 24, 30, 30, 24, 10, -8,
  -8, 8, 22, 28, 28, 22, 8, -8,
  -12, 4, 16, 20, 20, 16, 4, -12,
  -20, -6, 4, 10, 10, 4, -6, -20,
  -48, -24, -14, -8, -8, -14, -24, -48,
];
const N_EG = [
  -40, -22, -14, -10, -10, -14, -22, -40,
  -20, -6, 2, 6, 6, 2, -6, -20,
  -8, 6, 14, 18, 18, 14, 6, -8,
  -6, 8, 18, 22, 22, 18, 8, -6,
  -6, 6, 16, 20, 20, 16, 6, -6,
  -10, 4, 12, 16, 16, 12, 4, -10,
  -16, -4, 2, 8, 8, 2, -4, -16,
  -34, -18, -10, -6, -6, -10, -18, -34,
];
const B_MG = [
  -18, -8, -8, -8, -8, -8, -8, -18,
  -6, 0, 2, 4, 4, 2, 0, -6,
  -2, 6, 10, 14, 14, 10, 6, -2,
  -2, 6, 12, 16, 16, 12, 6, -2,
  -2, 6, 12, 16, 16, 12, 6, -2,
  -4, 6, 10, 12, 12, 10, 6, -4,
  -6, 2, 6, 8, 8, 6, 2, -6,
  -10, -4, -4, 0, 0, -4, -4, -10,
];
const B_EG = [
  -14, -6, -6, -6, -6, -6, -6, -14,
  -4, 2, 4, 6, 6, 4, 2, -4,
  0, 8, 14, 18, 18, 14, 8, 0,
  0, 8, 14, 18, 18, 14, 8, 0,
  0, 8, 14, 18, 18, 14, 8, 0,
  -2, 6, 12, 16, 16, 12, 6, -2,
  -6, 0, 4, 8, 8, 4, 0, -6,
  -10, -6, -4, -2, -2, -4, -6, -10,
];
const R_MG = [
  6, 8, 10, 12, 12, 10, 8, 6,
  18, 22, 26, 30, 30, 26, 22, 18,
  4, 6, 8, 10, 10, 8, 6, 4,
  0, 2, 4, 6, 6, 4, 2, 0,
  -2, 0, 2, 4, 4, 2, 0, -2,
  -4, -2, 0, 2, 2, 0, -2, -4,
  -6, -4, -2, 0, 0, -2, -4, -6,
  -6, -4, 0, 6, 6, 0, -4, -6,
];
const R_EG = [
  4, 4, 4, 4, 4, 4, 4, 4,
  8, 8, 8, 8, 8, 8, 8, 8,
  2, 2, 3, 3, 3, 3, 2, 2,
  0, 0, 1, 1, 1, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0,
  -2, -2, -2, -2, -2, -2, -2, -2,
  -4, -4, -2, 0, 0, -2, -4, -4,
];
const Q_MG = [
  -20, -10, -4, 0, 0, -4, -10, -20,
  -8, 0, 6, 10, 10, 6, 0, -8,
  -4, 4, 10, 14, 14, 10, 4, -4,
  -2, 4, 10, 14, 14, 10, 4, -2,
  -2, 2, 8, 12, 12, 8, 2, -2,
  -4, 0, 6, 8, 8, 6, 0, -4,
  -8, -4, 0, 2, 2, 0, -4, -8,
  -12, -8, -4, 0, 0, -4, -8, -12,
];
const Q_EG = [
  -30, -18, -10, -4, -4, -10, -18, -30,
  -16, -6, 2, 8, 8, 2, -6, -16,
  -8, 2, 10, 16, 16, 10, 2, -8,
  -4, 4, 12, 18, 18, 12, 4, -4,
  -4, 4, 12, 18, 18, 12, 4, -4,
  -8, 2, 10, 16, 16, 10, 2, -8,
  -16, -6, 2, 8, 8, 2, -6, -16,
  -30, -18, -10, -4, -4, -10, -18, -30,
];
const K_MG = [
  -70, -60, -50, -40, -40, -50, -60, -70,
  -50, -40, -30, -22, -22, -30, -40, -50,
  -32, -22, -12, -6, -6, -12, -22, -32,
  -20, -10, 0, 6, 6, 0, -10, -20,
  -10, 6, 14, 20, 20, 14, 6, -10,
  -4, 16, 26, 34, 34, 26, 16, -4,
  10, 26, 36, 44, 44, 36, 26, 10,
  14, 30, 40, 50, 50, 40, 30, 14,
];
const K_EG = [
  -52, -32, -22, -14, -14, -22, -32, -52,
  -32, -18, -8, -2, -2, -8, -18, -32,
  -20, -6, 4, 10, 10, 4, -6, -20,
  -12, 2, 12, 18, 18, 12, 2, -12,
  -12, 2, 12, 18, 18, 12, 2, -12,
  -20, -6, 4, 10, 10, 4, -6, -20,
  -32, -18, -8, -2, -2, -8, -18, -32,
  -52, -32, -22, -14, -14, -22, -32, -52,
];

// Flattened per-piece PSTs: PSTMG[piece*64 + i], piece = full id (1..14)
const PSTMG = new Int32Array(16 * 64);
const PSTEG = new Int32Array(16 * 64);
{
  const tablesMG = [null, P_MG, N_MG, B_MG, R_MG, Q_MG, K_MG];
  const tablesEG = [null, P_EG, N_EG, B_EG, R_EG, Q_EG, K_EG];
  for (let t = 1; t <= 6; t++) {
    for (let i = 0; i < 64; i++) {
      // white reads with IDX_W (a8-first), black with IDX_B (rank-idx); both map
      // directly into the same white-perspective table — no extra mirroring here
      PSTMG[((0 << 3) | t) * 64 + i] = tablesMG[t][i];
      PSTMG[((1 << 3) | t) * 64 + i] = tablesMG[t][i];
      PSTEG[((0 << 3) | t) * 64 + i] = tablesEG[t][i];
      PSTEG[((1 << 3) | t) * 64 + i] = tablesEG[t][i];
    }
  }
}
// 0x88 square -> 64-index for white/black PST lookup
const IDX_W = new Int32Array(128);
const IDX_B = new Int32Array(128);
for (let sq = 0; sq < 128; sq++) {
  if (sq & 0x88) continue;
  IDX_W[sq] = ((7 - (sq >> 4)) << 3) | (sq & 7);
  IDX_B[sq] = ((sq >> 4) << 3) | (sq & 7);
}

// Passed-pawn bonuses by relative rank (0..7)
const PASSED_MG = [0, 2, 6, 14, 24, 40, 64, 0];
const PASSED_EG = [0, 8, 18, 32, 52, 84, 124, 0];

// ---------------------------------------------------------------------------
// Position state (module-level, single-threaded)
// ---------------------------------------------------------------------------

const board = new Int8Array(128);
let side = WHITE;
let castle = 0;          // castling rights bitmask
let ep = -1;             // en-passant target square or -1
const kingSq = new Int32Array(2);

let hLo = 0, hHi = 0;    // zobrist hash halves
let mgW = 0, mgB = 0, egW = 0, egB = 0;  // incremental material+PST (positive per color)
const cntP = new Int32Array(16);         // piece counts by piece id
const npmS = new Int32Array(2);          // non-pawn material (mg values) per color

// Pawn structure incrementals (per color*8+file)
const pawnCnt = new Int32Array(16);
const pawnMin = new Int32Array(16);      // absolute rank of least-advanced pawn (-1 none)
const pawnMax = new Int32Array(16);      // absolute rank of most-advanced pawn (-1 none)
const pawnMask = new Int32Array(2);      // bit f set if color has a pawn on file f

function pawnAdd(c: number, sq: number): void {
  const f = sq & 7, r = sq >> 4, i = (c << 3) | f;
  pawnCnt[i]++;
  pawnMask[c] |= 1 << f;
  if (pawnCnt[i] === 1) { pawnMin[i] = r; pawnMax[i] = r; }
  else { if (r < pawnMin[i]) pawnMin[i] = r; if (r > pawnMax[i]) pawnMax[i] = r; }
}
function pawnRemove(c: number, sq: number): void {
  const f = sq & 7, r = sq >> 4, i = (c << 3) | f;
  pawnCnt[i]--;
  if (pawnCnt[i] === 0) { pawnMask[c] &= ~(1 << f); pawnMin[i] = -1; pawnMax[i] = -1; }
  else if (r === pawnMin[i] || r === pawnMax[i]) {
    // rescan the file column
    let lo = 8, hi = -1;
    const pp = c === WHITE ? 1 : 9;
    for (let rr = 0; rr < 8; rr++) if (board[(rr << 4) | f] === pp) { if (rr < lo) lo = rr; if (rr > hi) hi = rr; }
    pawnMin[i] = lo === 8 ? -1 : lo;
    pawnMax[i] = hi;
  }
}

function scoreAdd(p: number, sq: number): void {
  const c = p >> 3, t = p & 7;
  const idx = c === WHITE ? IDX_W[sq] : IDX_B[sq];
  if (c === WHITE) { mgW += MAT_MG[p] + PSTMG[p * 64 + idx]; egW += MAT_EG[p] + PSTEG[p * 64 + idx]; }
  else { mgB += MAT_MG[p] + PSTMG[p * 64 + idx]; egB += MAT_EG[p] + PSTEG[p * 64 + idx]; }
  if (t === PAWN) pawnAdd(c, sq);
  else { cntP[p]++; npmS[c] += MAT_MG[p]; }
}
function scoreRemove(p: number, sq: number): void {
  const c = p >> 3, t = p & 7;
  const idx = c === WHITE ? IDX_W[sq] : IDX_B[sq];
  if (c === WHITE) { mgW -= MAT_MG[p] + PSTMG[p * 64 + idx]; egW -= MAT_EG[p] + PSTEG[p * 64 + idx]; }
  else { mgB -= MAT_MG[p] + PSTMG[p * 64 + idx]; egB -= MAT_EG[p] + PSTEG[p * 64 + idx]; }
  if (t === PAWN) pawnRemove(c, sq);
  else { cntP[p]--; npmS[c] -= MAT_MG[p]; }
}

function xorPiece(p: number, sq: number): void {
  const i = p * 128 + sq;
  hLo ^= Z_PIECE_LO[i]; hHi ^= Z_PIECE_HI[i];
}

// ---------------------------------------------------------------------------
// FEN
// ---------------------------------------------------------------------------

const CHAR_PIECE = new Int8Array(128);
CHAR_PIECE[80] = 1;  CHAR_PIECE[78] = 2;  CHAR_PIECE[66] = 3;  CHAR_PIECE[82] = 4;  CHAR_PIECE[81] = 5;  CHAR_PIECE[75] = 6;   // P N B R Q K
CHAR_PIECE[112] = 9; CHAR_PIECE[110] = 10; CHAR_PIECE[98] = 11; CHAR_PIECE[114] = 12; CHAR_PIECE[113] = 13; CHAR_PIECE[107] = 14; // p n b r q k

function setFen(fen: string): void {
  board.fill(0);
  const parts = fen.trim().split(/\s+/);
  const rows = parts[0].split("/");
  for (let r = 0; r < 8; r++) {
    const rank = 7 - r, row = rows[r];
    let f = 0;
    for (let k = 0; k < row.length; k++) {
      const ch = row.charCodeAt(k);
      if (ch >= 49 && ch <= 56) { f += ch - 48; continue; } // digit 1..8
      board[(rank << 4) | f] = CHAR_PIECE[ch];
      f++;
    }
  }
  side = parts[1] === "black" || parts[1] === "b" ? BLACK : WHITE;
  castle = 0;
  const cstr = parts[2] || "-";
  if (cstr.includes("K")) castle |= CR_WK;
  if (cstr.includes("Q")) castle |= CR_WQ;
  if (cstr.includes("k")) castle |= CR_BK;
  if (cstr.includes("q")) castle |= CR_BQ;
  const eps = parts[3] || "-";
  ep = eps && eps !== "-" && eps.length >= 2 ? ((eps.charCodeAt(1) - 49) << 4) | (eps.charCodeAt(0) - 97) : -1;

  // recompute incrementals
  cntP.fill(0); npmS[0] = 0; npmS[1] = 0;
  pawnCnt.fill(0); pawnMin.fill(-1); pawnMax.fill(-1); pawnMask[0] = 0; pawnMask[1] = 0;
  mgW = 0; mgB = 0; egW = 0; egB = 0;
  hLo = 0; hHi = 0;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (p === 0) continue;
    if ((p & 7) === KING) kingSq[p >> 3] = sq;
    scoreAdd(p, sq);  // cntP/npm/pawn-arrays + mg/eg scores
    xorPiece(p, sq);
  }
  hLo ^= Z_CASTLE_LO[castle]; hHi ^= Z_CASTLE_HI[castle];
  if (ep >= 0) { hLo ^= Z_EP_LO[ep & 7]; hHi ^= Z_EP_HI[ep & 7]; }
  if (side === BLACK) { hLo ^= Z_SIDE_LO; hHi ^= Z_SIDE_HI; }
}

// ---------------------------------------------------------------------------
// Attack detection
// ---------------------------------------------------------------------------

function isAttacked(sq: number, by: number): boolean {
  const base = by << 3;
  // pawns
  if (by === WHITE) {
    let t = sq - 15; if (!(t & 0x88) && board[t] === 1) return true;
    t = sq - 17; if (!(t & 0x88) && board[t] === 1) return true;
  } else {
    let t = sq + 15; if (!(t & 0x88) && board[t] === 9) return true;
    t = sq + 17; if (!(t & 0x88) && board[t] === 9) return true;
  }
  // knights
  const kn = base | KNIGHT;
  for (let i = 0; i < 8; i++) {
    const t = sq + KNIGHT_OFFS[i];
    if (!(t & 0x88) && board[t] === kn) return true;
  }
  // king
  const kg = base | KING;
  for (let i = 0; i < 8; i++) {
    const t = sq + KING_OFFS[i];
    if (!(t & 0x88) && board[t] === kg) return true;
  }
  // diagonals
  const bq = base | BISHOP, qq = base | QUEEN;
  for (let i = 0; i < 4; i++) {
    const d = BISHOP_DIRS[i];
    let t = sq + d;
    while (!(t & 0x88)) {
      const p = board[t];
      if (p !== 0) { if (p === bq || p === qq) return true; break; }
      t += d;
    }
  }
  // orthogonal
  const rq = base | ROOK;
  for (let i = 0; i < 4; i++) {
    const d = ROOK_DIRS[i];
    let t = sq + d;
    while (!(t & 0x88)) {
      const p = board[t];
      if (p !== 0) { if (p === rq || p === qq) return true; break; }
      t += d;
    }
  }
  return false;
}

function inCheck(s: number): boolean {
  return isAttacked(kingSq[s], s ^ 1);
}

// ---------------------------------------------------------------------------
// Move generation (pseudo-legal; legality via make + king-attack test)
// ---------------------------------------------------------------------------

const MOVES = new Int32Array(MAX_PLY * 256);
const MSCORE = new Int32Array(MAX_PLY * 256);
const MCNT = new Int32Array(MAX_PLY + 4);

function genMoves(ply: number, capsOnly: boolean): void {
  const base = ply << 8;
  let n = base;
  const us = side, them = us ^ 1;
  const fwd = us === WHITE ? 16 : -16;
  const promoRank = us === WHITE ? 7 : 0;
  const startRank = us === WHITE ? 1 : 6;

  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (p === 0 || (p >> 3) !== us) continue;
    const t = p & 7;

    if (t === PAWN) {
      const to = sq + fwd;
      if (!(to & 0x88)) {
        if (board[to] === 0) {
          if ((to >> 4) === promoRank) {
            MOVES[n++] = encMove(sq, to, p, QUEEN, 0);
            if (!capsOnly) {
              MOVES[n++] = encMove(sq, to, p, ROOK, 0);
              MOVES[n++] = encMove(sq, to, p, BISHOP, 0);
              MOVES[n++] = encMove(sq, to, p, KNIGHT, 0);
            }
          } else if (!capsOnly) {
            MOVES[n++] = encMove(sq, to, p, 0, 0);
            if ((sq >> 4) === startRank) {
              const to2 = to + fwd;
              if (board[to2] === 0) MOVES[n++] = encMove(sq, to2, p, 0, F_DPUSH);
            }
          }
          // capsOnly: quiet non-promotion pushes are not tactical — skip
        }
      }
      for (let k = 0; k < 2; k++) {
        const ct = sq + (k === 0 ? fwd - 1 : fwd + 1);
        if (ct & 0x88) continue;
        const tp = board[ct];
        if (tp !== 0 && (tp >> 3) === them) {
          if ((ct >> 4) === promoRank) {
            MOVES[n++] = encMove(sq, ct, p, QUEEN, 0);
            MOVES[n++] = encMove(sq, ct, p, ROOK, 0);
            MOVES[n++] = encMove(sq, ct, p, BISHOP, 0);
            MOVES[n++] = encMove(sq, ct, p, KNIGHT, 0);
          } else {
            MOVES[n++] = encMove(sq, ct, p, 0, 0);
          }
        } else if (tp === 0 && ct === ep && ep >= 0) {
          MOVES[n++] = encMove(sq, ct, p, 0, F_EP);
        }
      }
      continue;
    }

    if (t === KNIGHT || t === KING) {
      const offs = t === KNIGHT ? KNIGHT_OFFS : KING_OFFS;
      for (let i = 0; i < 8; i++) {
        const to = sq + offs[i];
        if (to & 0x88) continue;
        const tp = board[to];
        if (tp === 0) { if (!capsOnly) MOVES[n++] = encMove(sq, to, p, 0, 0); }
        else if ((tp >> 3) === them) MOVES[n++] = encMove(sq, to, p, 0, 0);
      }
      continue;
    }

    // sliders
    const dirs = t === BISHOP ? BISHOP_DIRS : t === ROOK ? ROOK_DIRS : KING_OFFS; // queen = all 8
    const nd = dirs.length;
    for (let i = 0; i < nd; i++) {
      const d = dirs[i];
      let to = sq + d;
      while (!(to & 0x88)) {
        const tp = board[to];
        if (tp === 0) {
          if (!capsOnly) MOVES[n++] = encMove(sq, to, p, 0, 0);
        } else {
          if ((tp >> 3) === them) MOVES[n++] = encMove(sq, to, p, 0, 0);
          break;
        }
        to += d;
      }
    }
  }

  // castling
  if (!capsOnly) {
    if (us === WHITE) {
      if ((castle & CR_WK) !== 0 && board[5] === 0 && board[6] === 0 && board[7] === 4 &&
        !isAttacked(4, BLACK) && !isAttacked(5, BLACK) && !isAttacked(6, BLACK)) {
        MOVES[n++] = encMove(4, 6, 6, 0, F_CASTLE);
      }
      if ((castle & CR_WQ) !== 0 && board[3] === 0 && board[2] === 0 && board[1] === 0 && board[0] === 4 &&
        !isAttacked(4, BLACK) && !isAttacked(3, BLACK) && !isAttacked(2, BLACK)) {
        MOVES[n++] = encMove(4, 2, 6, 0, F_CASTLE);
      }
    } else {
      if ((castle & CR_BK) !== 0 && board[117] === 0 && board[118] === 0 && board[119] === 12 &&
        !isAttacked(116, WHITE) && !isAttacked(117, WHITE) && !isAttacked(118, WHITE)) {
        MOVES[n++] = encMove(116, 118, 14, 0, F_CASTLE);
      }
      if ((castle & CR_BQ) !== 0 && board[115] === 0 && board[114] === 0 && board[113] === 0 && board[112] === 12 &&
        !isAttacked(116, WHITE) && !isAttacked(115, WHITE) && !isAttacked(114, WHITE)) {
        MOVES[n++] = encMove(116, 114, 14, 0, F_CASTLE);
      }
    }
  }
  MCNT[ply] = n - base;
}

// ---------------------------------------------------------------------------
// Undo stack
// ---------------------------------------------------------------------------

const U_MV = new Int32Array(MAX_UNDO);
const U_CASTLE = new Int32Array(MAX_UNDO);
const U_EP = new Int32Array(MAX_UNDO);
const U_HLO = new Int32Array(MAX_UNDO);
const U_HHI = new Int32Array(MAX_UNDO);
const U_CAP = new Int32Array(MAX_UNDO);
let uTop = 0;

function makeNull(): void {
  U_MV[uTop] = 0;
  U_CASTLE[uTop] = castle;
  U_EP[uTop] = ep;
  U_HLO[uTop] = hLo; U_HHI[uTop] = hHi;
  uTop++;
  if (ep >= 0) { hLo ^= Z_EP_LO[ep & 7]; hHi ^= Z_EP_HI[ep & 7]; }
  ep = -1;
  hLo ^= Z_SIDE_LO; hHi ^= Z_SIDE_HI;
  side ^= 1;
}
function unmakeNull(): void {
  uTop--;
  castle = U_CASTLE[uTop];
  ep = U_EP[uTop];
  hLo = U_HLO[uTop]; hHi = U_HHI[uTop];
  side ^= 1;
}

function make(mv: number): void {
  const from = mFrom(mv), to = mTo(mv);
  const pc = mPiece(mv), promo = mPromo(mv);
  const flags = mv & FLAG_MASK;
  const us = side, them = us ^ 1;

  // captured piece id (read-only, before any mutation)
  const captured = (flags & F_EP) !== 0
    ? board[to - (us === WHITE ? 16 : -16)]
    : board[to];

  U_MV[uTop] = mv;
  U_CASTLE[uTop] = castle;
  U_EP[uTop] = ep;
  U_HLO[uTop] = hLo; U_HHI[uTop] = hHi;
  U_CAP[uTop] = captured;
  uTop++;

  if (ep >= 0) { hLo ^= Z_EP_LO[ep & 7]; hHi ^= Z_EP_HI[ep & 7]; }

  if ((flags & F_EP) !== 0) {
    const capSq = to - (us === WHITE ? 16 : -16);
    board[capSq] = 0;
    scoreRemove(captured, capSq);
    xorPiece(captured, capSq);
  } else if (captured !== 0) {
    board[to] = 0;
    scoreRemove(captured, to);
    xorPiece(captured, to);
  }

  board[from] = 0;
  scoreRemove(pc, from);
  xorPiece(pc, from);

  const np = promo !== 0 ? (promo | (us << 3)) : pc;
  board[to] = np;
  scoreAdd(np, to); // handles cntP/npm (non-pawn) or pawn-array updates itself
  xorPiece(np, to);

  if ((pc & 7) === KING) {
    kingSq[us] = to;
    if ((flags & F_CASTLE) !== 0) {
      let rf = 0, rt = 0, rk = 0;
      if (to === 6) { rf = 7; rt = 5; rk = 4; }
      else if (to === 2) { rf = 0; rt = 3; rk = 4; }
      else if (to === 118) { rf = 119; rt = 117; rk = 12; }
      else { rf = 112; rt = 115; rk = 12; }
      board[rf] = 0;
      board[rt] = rk;
      scoreRemove(rk, rf); scoreAdd(rk, rt);
      xorPiece(rk, rf); xorPiece(rk, rt);
    }
  }

  const nc = castle & CASTLE_MASK[from] & CASTLE_MASK[to];
  if (nc !== castle) {
    hLo ^= Z_CASTLE_LO[castle] ^ Z_CASTLE_LO[nc];
    hHi ^= Z_CASTLE_HI[castle] ^ Z_CASTLE_HI[nc];
    castle = nc;
  }

  if ((flags & F_DPUSH) !== 0) {
    ep = from + (us === WHITE ? 16 : -16);
    hLo ^= Z_EP_LO[ep & 7]; hHi ^= Z_EP_HI[ep & 7];
  } else {
    ep = -1;
  }

  hLo ^= Z_SIDE_LO; hHi ^= Z_SIDE_HI;
  side = them;
}

function unmake(): void {
  uTop--;
  const mv = U_MV[uTop];
  castle = U_CASTLE[uTop];
  ep = U_EP[uTop];
  hLo = U_HLO[uTop]; hHi = U_HHI[uTop];
  // mg/eg scores are NOT restored here — the scoreRemove/scoreAdd ops below are
  // the exact mirror image of make()'s ops and keep the incrementals balanced
  if (mv === 0) { side ^= 1; return; } // null move

  const from = mFrom(mv), to = mTo(mv);
  const pc = mPiece(mv);
  const flags = mv & FLAG_MASK;
  const us = side ^ 1;
  side = us;

  // castle rook back (board squares only; scores/hash restored from the stack)
  if ((flags & F_CASTLE) !== 0) {
    let rf: number, rt: number;
    if (to === 6) { rf = 7; rt = 5; }
    else if (to === 2) { rf = 0; rt = 3; }
    else if (to === 118) { rf = 119; rt = 117; }
    else { rf = 112; rt = 115; }
    const rk = board[rt];
    board[rt] = 0;
    scoreRemove(rk, rt);
    board[rf] = rk;
    scoreAdd(rk, rf);
  }

  const np = board[to];
  board[from] = pc;
  board[to] = 0;
  scoreRemove(np, to);  // mirrors scoreAdd(np, to) in make (cntP/npm/pawn arrays)
  scoreAdd(pc, from);   // mirrors scoreRemove(pc, from)

  if ((flags & F_EP) !== 0) {
    const capSq = to - (us === WHITE ? 16 : -16);
    const captured = us === WHITE ? 9 : 1;
    board[capSq] = captured;
    scoreAdd(captured, capSq);
  } else {
    const captured = U_CAP[uTop];
    if (captured !== 0) {
      board[to] = captured;
      scoreAdd(captured, to);
    }
  }

  if ((pc & 7) === KING) kingSq[us] = from;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

const TEMPO = 10;

function evaluate(): number {
  // bare-kings-ish draw
  if (pawnMask[0] === 0 && pawnMask[1] === 0 && npmS[0] === 0 && npmS[1] === 0) return 0;

  // game phase 0..24 from non-pawn material
  let pts = 0;
  for (let t = KNIGHT; t <= QUEEN; t++) {
    pts += (cntP[(0 << 3) | t] + cntP[(1 << 3) | t]) * (t === QUEEN ? 4 : t === ROOK ? 2 : 1);
  }
  const phase = pts > 24 ? 24 : pts;

  let mg = mgW - mgB;
  let eg = egW - egB;

  for (let c = 0; c < 2; c++) {
    const sgn = c === WHITE ? 1 : -1;
    const opp = c ^ 1;
    const oppMask = pawnMask[opp];
    const oppBase = opp << 3;
    const myBase = c << 3;

    // bishop pair
    if (cntP[(c << 3) | BISHOP] >= 2) { mg += sgn * 24; eg += sgn * 42; }

    // pawns per file
    const myMask = pawnMask[c];
    for (let f = 0; f < 8; f++) {
      if ((myMask & (1 << f)) === 0) continue;
      const i = myBase | f;
      const cnt = pawnCnt[i];
      const topR = pawnMax[i], botR = pawnMin[i];
      // for white, most advanced = max rank; for black, most advanced = min rank
      const advR = c === WHITE ? topR : botR;
      const rel = c === WHITE ? advR : 7 - advR;

      if (cnt > 1) { mg -= sgn * 8 * (cnt - 1); eg -= sgn * 16 * (cnt - 1); }
      const lf = f > 0 ? f - 1 : -1, rf = f < 7 ? f + 1 : -1;
      const neigh = (lf >= 0 ? ((myMask >> lf) & 1) : 0) | (rf >= 0 ? ((myMask >> rf) & 1) : 0);
      if (neigh === 0) { mg -= sgn * 10 * cnt; eg -= sgn * 14 * cnt; }

      // passed: no enemy pawn ahead on f-1..f+1
      let passed = true;
      for (let g = (lf >= 0 ? lf : f); g <= (rf >= 0 ? rf : f); g++) {
        if (c === WHITE) {
          const em = pawnMax[oppBase | g];
          if (em > advR) { passed = false; break; }
        } else {
          const em = pawnMin[oppBase | g];
          if (em >= 0 && em < advR) { passed = false; break; }
        }
      }
      if (passed) {
        mg += sgn * PASSED_MG[rel];
        eg += sgn * PASSED_EG[rel];
        // unstoppable-ish passer: opponent has no pawns to stop or trade for it
        if (oppMask === 0) {
          mg += sgn * PASSED_MG[rel];
          eg += sgn * (PASSED_EG[rel] + rel * rel * 4);
        }
        // protected passer: own pawn directly behind on an adjacent file
        const rr = c === WHITE ? advR - 1 : advR + 1;
        if (rr >= 0 && rr < 8) {
          const pp = c === WHITE ? 1 : 9;
          let prot = false;
          if (f > 0 && board[(rr << 4) | (f - 1)] === pp) prot = true;
          else if (f < 7 && board[(rr << 4) | (f + 1)] === pp) prot = true;
          if (prot) { mg += sgn * 6; eg += sgn * 10; }
        }
      }
    }

    // pieces: rook files, knight outposts (single board scan for R/N)
    const myRook = (c << 3) | ROOK, myKnight = (c << 3) | KNIGHT;
    if (cntP[myRook] + cntP[myKnight] === 0) continue;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const p = board[sq];
      if (p !== myRook && p !== myKnight) continue;
      const f = sq & 7, r = sq >> 4;
      if (p === myRook) {
        const own = (myMask >> f) & 1;
        const enemy = (oppMask >> f) & 1;
        if (own === 0 && enemy === 0) { mg += sgn * 24; eg += sgn * 8; }
        else if (own === 0) { mg += sgn * 10; eg += sgn * 4; }
        const rel = c === WHITE ? r : 7 - r;
        if (rel === 6) { mg += sgn * 10; eg += sgn * 18; }
      } else {
        // knight outpost: ranks 3..6 (rel), defended by own pawn, not attackable by enemy pawn
        const rel = c === WHITE ? r : 7 - r;
        if (rel >= 3 && rel <= 6) {
          const pp = c === WHITE ? 1 : 9;
          const defR = c === WHITE ? r - 1 : r + 1;
          let defended = false;
          if (defR >= 0 && defR < 8) {
            if (f > 0 && board[(defR << 4) | (f - 1)] === pp) defended = true;
            else if (f < 7 && board[(defR << 4) | (f + 1)] === pp) defended = true;
          }
          if (defended) {
            // safe from enemy pawns? enemy pawn on f-1/f+1 one rank ahead-ish: use pawn files:
            const lf = f > 0 ? f - 1 : -1, rf = f < 7 ? f + 1 : -1;
            let safe = true;
            // enemy pawn that could kick: pawn on adjacent file at rel rank r+1 (from enemy perspective ahead)
            const eRank = c === WHITE ? r + 1 : r - 1;
            if (eRank >= 0 && eRank < 8) {
              const ep2 = opp === WHITE ? 1 : 9;
              if (f > 0 && board[(eRank << 4) | (f - 1)] === ep2) safe = false;
              if (f < 7 && board[(eRank << 4) | (f + 1)] === ep2) safe = false;
            }
            if (safe) { mg += sgn * 8; eg += sgn * 12; }
          }
        }
      }
    }

    // king pawn shield (mg only)
    const ks = kingSq[c], kf = ks & 7;
    const kRel = c === WHITE ? ks >> 4 : 7 - (ks >> 4);
    let shield = 0;
    for (let g = Math.max(0, kf - 1); g <= Math.min(7, kf + 1); g++) {
      if ((myMask & (1 << g)) === 0) { shield -= 12; continue; }
      const topRel = c === WHITE ? pawnMax[myBase | g] : 7 - pawnMin[myBase | g];
      if (topRel >= 1 && topRel <= 2) shield += 10;
    }
    mg += sgn * shield;
  }

  // mop-up: opponent reduced to lone king / minor with no pawns, we are clearly ahead
  {
    const wStrong = pawnMask[1] === 0 && npmS[1] <= 700 && (mgW - mgB) >= 400;
    const bStrong = pawnMask[0] === 0 && npmS[0] <= 700 && (mgB - mgW) >= 400;
    if (wStrong) eg += 10 * CENTERNESS[kingSq[1]] + 6 * (12 - KDIST[kingSq[0] * 128 + kingSq[1]]);
    else if (bStrong) eg -= 10 * CENTERNESS[kingSq[0]] + 6 * (12 - KDIST[kingSq[0] * 128 + kingSq[1]]);
  }

  let score = ((mg * phase + eg * (24 - phase)) / 24) | 0;
  score += side === WHITE ? TEMPO : -TEMPO;
  return side === WHITE ? score : -score;
}

// ---------------------------------------------------------------------------
// SEE (static exchange evaluation) — recursive negamax over the capture tree
// ---------------------------------------------------------------------------

let seeTo = 0;

// Best continuation value (from `by`'s perspective) of capturing on seeTo.
// A side always has the option to stop, so the value is max(0, capVal - reply).
function seeRec(by: number): number {
  const attSq = leastValuableAttacker(seeTo, by);
  if (attSq < 0) return 0;
  const attPiece = board[attSq];
  // a king may only capture an undefended piece
  if ((attPiece & 7) === KING && leastValuableAttacker(seeTo, by ^ 1) >= 0) return 0;
  const captured = board[seeTo];
  const capVal = MAT_MG[captured & 7];
  board[attSq] = 0;
  board[seeTo] = attPiece;
  const cont = seeRec(by ^ 1);
  board[attSq] = attPiece;
  board[seeTo] = captured;
  const r = capVal - cont;
  return r > 0 ? r : 0;
}

function see(mv: number): number {
  const to = mTo(mv), from = mFrom(mv);
  const moving = board[from];
  const promo = mPromo(mv);
  const epFlag = (mv & F_EP) !== 0;

  let capSq = to;
  let victim = board[to];
  if (epFlag) {
    capSq = to - (side === WHITE ? 16 : -16);
    victim = board[capSq];
  }
  let gain = victim !== 0 ? MAT_MG[victim & 7] : 0;
  if (promo !== 0) gain += MAT_MG[promo] - MAT_MG[PAWN];

  // play the capture (seeRec then treats `to` as the exchange square)
  board[from] = 0;
  if (epFlag) board[capSq] = 0;
  board[to] = promo !== 0 ? (promo | (side << 3)) : moving;
  seeTo = to;
  const cont = seeRec(side ^ 1);

  // restore
  board[from] = moving;
  if (epFlag) {
    board[to] = 0;
    board[capSq] = victim;
  } else {
    board[to] = victim;
  }
  return gain - cont;
}

// find square of least valuable attacker of sq by color `by`, or -1
function leastValuableAttacker(sq: number, by: number): number {
  const base = by << 3;
  // pawn
  const pawn = base | PAWN;
  if (by === WHITE) {
    let t = sq - 15; if (!(t & 0x88) && board[t] === pawn) return t;
    t = sq - 17; if (!(t & 0x88) && board[t] === pawn) return t;
  } else {
    let t = sq + 15; if (!(t & 0x88) && board[t] === pawn) return t;
    t = sq + 17; if (!(t & 0x88) && board[t] === pawn) return t;
  }
  // knight
  const kn = base | KNIGHT;
  for (let i = 0; i < 8; i++) {
    const t = sq + KNIGHT_OFFS[i];
    if (!(t & 0x88) && board[t] === kn) return t;
  }
  // bishop (then queen remembered)
  const bq = base | BISHOP, qq = base | QUEEN, rq = base | ROOK;
  let queenSq = -1;
  for (let i = 0; i < 4; i++) {
    const d = BISHOP_DIRS[i];
    let t = sq + d;
    while (!(t & 0x88)) {
      const p = board[t];
      if (p !== 0) {
        if (p === bq) return t;
        if (p === qq && queenSq < 0) queenSq = t;
        break;
      }
      t += d;
    }
  }
  // rook
  for (let i = 0; i < 4; i++) {
    const d = ROOK_DIRS[i];
    let t = sq + d;
    while (!(t & 0x88)) {
      const p = board[t];
      if (p !== 0) {
        if (p === rq) return t;
        if (p === qq && queenSq < 0) queenSq = t;
        break;
      }
      t += d;
    }
  }
  if (queenSq >= 0) return queenSq;
  // king
  const kg = base | KING;
  for (let i = 0; i < 8; i++) {
    const t = sq + KING_OFFS[i];
    if (!(t & 0x88) && board[t] === kg) return t;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Transposition table
// ---------------------------------------------------------------------------

const TT_BITS = 21;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = TT_SIZE - 1;
const ttH = new Int32Array(TT_SIZE);
const ttM = new Int32Array(TT_SIZE);
const ttS = new Int32Array(TT_SIZE);
const ttDF = new Int32Array(TT_SIZE); // depth | flag<<6 | age<<9
let ttAge = 0;

const FLAG_EXACT = 0, FLAG_LOWER = 1, FLAG_UPPER = 2;

function ttProbe(lo: number, hi: number): number {
  const i = lo & TT_MASK;
  if (ttH[i] === (hi === 0 ? 0x5a5a5aa5 | 0 : hi)) return i;
  return -1;
}
function ttStore(lo: number, hi: number, mv: number, score: number, depth: number, flag: number): void {
  const i = lo & TT_MASK;
  const dFlag = ttDF[i];
  const eAge = dFlag >> 9;
  const eDepth = dFlag & 63;
  if (ttH[i] !== 0 && eAge === ttAge && eDepth > depth) return; // keep deeper entry
  ttH[i] = hi === 0 ? (0x5a5a5aa5 | 0) : hi;
  ttM[i] = mv;
  ttS[i] = score;
  ttDF[i] = depth | (flag << 6) | (ttAge << 9);
}

// ---------------------------------------------------------------------------
// Search state
// ---------------------------------------------------------------------------

let NODES = 0;
let STOP = false;
let DEADLINE = 0;
let SEARCH_START = 0;
const killers = new Int32Array((MAX_PLY + 4) * 2);
const history = new Int32Array(16 * 128);

// debug switches (env): 1 disables the feature, for bisecting search bugs
const NO_NULL = process.env.CHESS_NO_NULL === "1";
const NO_LMR = process.env.CHESS_NO_LMR === "1";
const NO_TT = process.env.CHESS_NO_TT === "1";
const NO_TTCUT = process.env.CHESS_NO_TTCUT === "1"; // keep ttMove ordering, skip cutoffs
const NO_PRUNE = process.env.CHESS_NO_PRUNE === "1"; // futility + LMP + SEE-capture pruning
const NO_ASP = process.env.CHESS_NO_ASP === "1";
const MAX_DEPTH_ENV = parseInt(process.env.CHESS_MAX_DEPTH || "60", 10);
const DBG_ITER = process.env.CHESS_DEBUG_ITER === "1";
const DBG_ROOT = process.env.CHESS_DEBUG_ROOT === "1";
const DBG_QS = process.env.CHESS_DEBUG_QS === "1";

function checkTime(): void {
  if ((NODES & 2047) === 0 && performance.now() >= DEADLINE) STOP = true;
}

function isRepetition(ply: number): boolean {
  const curLo = hLo, curHi = hHi;
  let k = uTop - 3;
  let scanned = 0;
  while (k >= 0 && scanned < 24) {
    if (U_HLO[k] === curLo && U_HHI[k] === curHi) return true;
    k -= 2; scanned++;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Quiescence
// ---------------------------------------------------------------------------

function qsearch(alpha: number, beta: number, ply: number, pv: boolean): number {
  NODES++;
  checkTime();
  if (STOP) return alpha;
  if (ply >= MAX_PLY - 2) return evaluate();
  if (isRepetition(ply)) return 0;

  const chk = inCheck(side);

  if (!chk) {
    const stand = evaluate();
    if (DBG_QS && NODES < 40) {
      process.stderr.write(`  qs ply=${ply} a=${alpha} b=${beta} stand=${stand} chk=${chk}\n`);
    }
    if (stand >= beta) return stand;
    if (stand > alpha) alpha = stand;
    if (ply >= MAX_PLY - 2) return stand;

    genMoves(ply, true);
    const base = ply << 8, n = MCNT[ply];
    if (DBG_QS && NODES < 40) {
      const names: string[] = [];
      for (let q = 0; q < n; q++) {
        const mm = MOVES[base + q];
        names.push(sqName(mFrom(mm)) + sqName(mTo(mm)));
      }
      process.stderr.write(`  qs caps ply=${ply} n=${n} [${names.join(",")}] side=${side}\n`);
    }
    // score captures: MVV-LVA
    for (let i = 0; i < n; i++) {
      const m = MOVES[base + i];
      const to = mTo(m);
      let v = board[to];
      if ((m & F_EP) !== 0) v = side === WHITE ? 9 : 1;
      MSCORE[base + i] = (v !== 0 ? MAT_MG[v & 7] * 8 : 0) - (mPiece(m) & 7) + (mPromo(m) === QUEEN ? 8000 : 0);
    }
    let best = stand;
    for (let i = 0; i < n; i++) {
      if (STOP) break;
      // selection pick
      let bi = i;
      let bs = MSCORE[base + i];
      for (let j = i + 1; j < n; j++) if (MSCORE[base + j] > bs) { bs = MSCORE[base + j]; bi = j; }
      if (bi !== i) {
        const tm = MOVES[base + i]; MOVES[base + i] = MOVES[base + bi]; MOVES[base + bi] = tm;
        const ts = MSCORE[base + i]; MSCORE[base + i] = MSCORE[base + bi]; MSCORE[base + bi] = ts;
      }
      const m = MOVES[base + i];
      const to = mTo(m);
      let victimVal = 0;
      const vic = board[to];
      if (vic !== 0) victimVal = MAT_MG[vic & 7];
      else if ((m & F_EP) !== 0) victimVal = 100;
      // delta pruning
      if (!pv && stand + victimVal + 200 <= alpha && mPromo(m) !== QUEEN) continue;
      // SEE pruning
      if (!pv && see(m) < 0) continue;
      make(m);
      if (inCheck(side ^ 1)) { unmake(); continue; }
      const v = -qsearch(-beta, -alpha, ply + 1, false);
      unmake();
      if (STOP) return best;
      if (v > best) {
        best = v;
        if (v > alpha) {
          alpha = v;
          if (v >= beta) return v;
        }
      }
    }
    return best;
  }

  // in check: search all evasions (generation order; no stand-pat)
  genMoves(ply, false);
  const base = ply << 8, n = MCNT[ply];
  let best = -INF;
  let legal = 0;
  for (let i = 0; i < n; i++) {
    if (STOP) break;
    const m = MOVES[base + i];
    make(m);
    if (inCheck(side ^ 1)) { unmake(); continue; }
    legal++;
    const v = -qsearch(-beta, -alpha, ply + 1, pv);
    unmake();
    if (STOP) return best === -INF ? alpha : best;
    if (v > best) {
      best = v;
      if (v > alpha) {
        alpha = v;
        if (v >= beta) return v;
      }
    }
  }
  if (legal === 0) return -MATE + ply;
  return best;
}

// ---------------------------------------------------------------------------
// Main search
// ---------------------------------------------------------------------------

function search(depth: number, alpha: number, beta: number, ply: number, pv: boolean, nullOk: boolean): number {
  NODES++;
  checkTime();
  if (STOP) return alpha;
  if (ply >= MAX_PLY - 2) return evaluate();
  if (isRepetition(ply)) return 0;

  // mate distance pruning
  let a = alpha, b = beta;
  if (a < -MATE + ply) a = -MATE + ply;
  if (b > MATE - ply - 1) b = MATE - ply - 1;
  if (a >= b) return a;

  const us = side;
  const chk = inCheck(us);
  if (chk && ply < MAX_PLY - 8) depth++; // check extension

  // TT probe
  let ttMv = 0;
  const ti = NO_TT ? -1 : ttProbe(hLo, hHi);
  if (ti >= 0) {
    ttMv = ttM[ti];
    if (!NO_TTCUT && !pv && (ttDF[ti] & 63) >= depth) {
      let s = ttS[ti];
      if (s > MATE_BOUND) s -= ply;
      else if (s < -MATE_BOUND) s += ply;
      const flag = (ttDF[ti] >> 6) & 3;
      if (flag === FLAG_EXACT) return s;
      if (flag === FLAG_LOWER && s >= b) return s;
      if (flag === FLAG_UPPER && s <= a) return s;
    }
  }

  if (depth <= 0) return qsearch(a, b, ply, pv);

  const origAlpha = a;
  const staticEval = chk ? -MATE : evaluate();

  // null move pruning
  if (!NO_NULL && !chk && nullOk && depth >= 3 && !pv && npmS[us] > 600 && staticEval >= b - 40) {
    const r = depth >= 6 ? 3 : 2;
    makeNull();
    const v = -search(depth - 1 - r, -b, -b + 1, ply + 1, false, false);
    unmakeNull();
    if (STOP) return a;
    if (v >= b) {
      return v > MATE_BOUND ? b : (v < -MATE_BOUND ? b : v);
    }
  }

  // futility flag (quiet pruning at shallow depth)
  const futility = !chk && !pv && depth <= 3 && staticEval + 95 + 95 * depth <= a;
  // LMP limit
  const lmpLimit = 4 + depth * depth + (staticEval >= a ? depth : 0);
  let quiets = 0;

  // IID at PV nodes without hash move
  if (pv && ttMv === 0 && depth >= 5 && !chk) {
    search(depth - 2, a, b, ply, true, false);
    const ti2 = ttProbe(hLo, hHi);
    if (ti2 >= 0) ttMv = ttM[ti2];
  }

  genMoves(ply, false);
  const base = ply << 8, n = MCNT[ply];

  // order
  for (let i = 0; i < n; i++) {
    const m = MOVES[base + i];
    let s: number;
    if (m === ttMv) s = 1 << 28;
    else {
      const to = mTo(m);
      const promo = mPromo(m);
      const vic = board[to];
      const isCap = vic !== 0 || (m & F_EP) !== 0;
      if (promo !== 0 && promo !== QUEEN && !isCap) s = 500000 + MAT_MG[promo];
      else if (promo === QUEEN) s = 1 << 26;
      else if (isCap) s = (1 << 26) - 400000 + (vic !== 0 ? MAT_MG[vic & 7] * 8 : 100) - ((mPiece(m) & 7) << 3);
      else if (m === killers[ply * 2]) s = 800000;
      else if (m === killers[ply * 2 + 1]) s = 780000;
      else s = history[mPiece(m) * 128 + to];
      if (s > (1 << 27)) s = 1 << 27;
    }
    MSCORE[base + i] = s;
  }

  let best = -INF;
  let bestMv = 0;
  let legal = 0;

  for (let i = 0; i < n; i++) {
    if (STOP) break;
    // selection sort pick
    let bi = i, bs = MSCORE[base + i];
    for (let j = i + 1; j < n; j++) if (MSCORE[base + j] > bs) { bs = MSCORE[base + j]; bi = j; }
    if (bi !== i) {
      const tm = MOVES[base + i]; MOVES[base + i] = MOVES[base + bi]; MOVES[base + bi] = tm;
      const ts = MSCORE[base + i]; MSCORE[base + i] = MSCORE[base + bi]; MSCORE[base + bi] = ts;
    }
    const m = MOVES[base + i];
    const to = mTo(m);
    const vic = board[to];
    const isCap = vic !== 0 || (m & F_EP) !== 0;
    const promo = mPromo(m);
    const quiet = !isCap && promo === 0;

    // pruning BEFORE make: quiets via futility/LMP, captures via SEE.
    // (see() reads the pre-move board; calling it after make() corrupts both
    // the exchange values and, for ep captures, the board itself)
    if (!NO_PRUNE && !pv && !chk && legal > 0) {
      if (quiet) {
        if (futility) continue;
        if (depth <= 5 && quiets >= lmpLimit) continue;
      } else {
        if (depth <= 4 && see(m) < 0) continue;
      }
    }

    make(m);
    if (inCheck(us)) { unmake(); continue; }
    const givesCheck = inCheck(side);
    legal++;

    let nd = depth - 1;
    if (givesCheck && nd < 1) nd = 1;

    let v: number;
    if (legal === 1) {
      v = -search(nd, -b, -a, ply + 1, pv, true);
    } else {
      let r = 0;
      if (!NO_LMR && quiet && !givesCheck && !chk && depth >= 3 && legal >= 4) {
        r = 1 + (legal >= 8 ? 1 : 0) + (depth >= 7 ? 1 : 0);
        const hv = history[mPiece(m) * 128 + to];
        if (hv < -1000) r++;
        if (r > 3) r = 3;
        if (r >= nd) r = nd - 1;
      }
      v = -search(nd - r, -a - 1, -a, ply + 1, false, true);
      if (!STOP && v > a && r > 0) v = -search(nd, -a - 1, -a, ply + 1, false, true);
      if (!STOP && v > a && v < b) v = -search(nd, -b, -v, ply + 1, pv, true);
    }
    unmake();
    if (STOP) break;

    if (quiet) quiets++;

    if (v > best) {
      best = v;
      bestMv = m;
      if (v > a) {
        a = v;
        if (v >= b) {
          if (quiet) {
            if (killers[ply * 2] !== m) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = m; }
            const hi = mPiece(m) * 128 + to;
            history[hi] += depth * depth;
            if (history[hi] > (1 << 18)) for (let k = 0; k < history.length; k++) history[k] >>= 1;
          }
          break;
        }
      }
    }
  }

  if (legal === 0) return chk ? -MATE + ply : 0;
  if (STOP && best === -INF) return a;

  // TT store
  if (!STOP && !NO_TT) {
    let flag = FLAG_EXACT;
    if (best >= b) flag = FLAG_LOWER;
    else if (best <= origAlpha) flag = FLAG_UPPER;
    let s = best;
    if (s > MATE_BOUND) s += ply;
    else if (s < -MATE_BOUND) s -= ply;
    ttStore(hLo, hHi, bestMv, s, depth, flag);
  }
  return best;
}

// ---------------------------------------------------------------------------
// Opening book (deterministic mainlines, validated against our own movegen)
// ---------------------------------------------------------------------------

// Each line is a sequence of from-to[-promo] tokens replayed from the start
// position at load time; every position along the line maps to the next move.
// A line that does not replay cleanly is dropped with a warning.
const BOOK_LINES: string[] = [
  // Italian (shared by both colors)
  "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 c2c3 g8f6 d2d3 d7d6 e1g1 e8g8",
  // Ruy Lopez, Berlin (black's 4th)
  "e2e4 e7e5 g1f3 b8c6 f1b5 g8f6 e1g1 f6e4",
  // Najdorf, English attack
  "e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 c1e3 e7e6 f2f3 b7b5 d1d2 f8e7",
  // vs ...Nc6 Sicilian
  "e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g8f6 b1c3 d7d6 c1g5 e7e6 d1d2 f8e7 e1c1 e8g8",
  // French, Steinitz
  "e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 e4e5 f6d7 f2f4 c7c5 g1f3 b8c6",
  // Caro-Kann classical
  "e2e4 c7c6 d2d4 d7d5 b1c3 d5e4 c3e4 c8f5 e4g3 f5g6 h2h4 h7h6 g1f3 b8d7 h4h5 g6h7",
  // Scandinavian
  "e2e4 d7d5 e4d5 d8d5 b1c3 d5a5 d2d4 g8f6 g1f3 c7c6 f1c4 c8f5 e1g1 e7e6",
  // Pirc/Modern
  "e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 g1f3 f8g7 f1e2 e8g8 e1g1",
  // Alekhine
  "e2e4 g8f6 e4e5 f6d5 d2d4 d7d6 g1f3 g7g6 f1c4 d5b6 c4b3 f8g7",
  // QGD (both colors)
  "d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 g1f3 f8e7 c1g5 e8g8 e2e3 b7b6",
  // Slav
  "d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 e7e6 e2e3 b8d7 f1e2 f8e7 e1g1 e8g8",
  // Nimzo-Indian, classical
  "d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8 f1d3 d7d5 g1f3 c7c5 e1g1 b8c6",
  // King's Indian, classical
  "d2d4 g8f6 c2c4 g7g6 b1c3 f8g7 e2e4 d7d6 g1f3 e8g8 f1e2 e7e5 e1g1 b8c6 d4d5 c6e7",
  // Dutch, Leningrad-ish
  "d2d4 f7f5 g2g3 g8f6 f1g2 e7e6 g1f3 f8e7 e1g1 e8g8 c2c4 d7d6 b1c3 d8e8",
  // Grünfeld exchange
  "d2d4 g8f6 c2c4 g7g6 b1c3 d7d5 c4d5 f6d5 e2e4 d5c3 b2c3 f8g7",
  // English, closed (black side)
  "c2c4 e7e5 b1c3 g8f6 g1f3 d7d6 d2d3 g7g6 g2g3 f8g7 f1g2 e8g8 e1g1",
  // vs 1.Nf3 (transposes QGD-ish)
  "g1f3 d7d5 d2d4 g8f6 c2c4 e7e6 b1c3 f8e7",
  // vs 1.g3
  "g2g3 d7d5 g1f3 g8f6 f1g2 e7e6 e1g1 f8e7 d2d3 e8g8",
  // vs 1.b3
  "b2b3 d7d5 c1b2 g8f6 g1f3 e7e6 e2e3 f8e7 f1e2 e8g8",
];

const bookMap = new Map<string, number>();

// positions are keyed without the ep component: the server omits ep from the
// FEN when no capture is possible, while our internal positions always set it
// after a double push — normalizing keeps lookups stable across both forms
function bookKey(): string {
  let lo = hLo, hi = hHi;
  if (ep >= 0) { lo ^= Z_EP_LO[ep & 7]; hi ^= Z_EP_HI[ep & 7]; }
  return lo + ":" + hi;
}

function buildBook(): void {
  for (const line of BOOK_LINES) {
    let ok = true;
    const tokens = line.split(/\s+/);
    const moves: number[] = [];
    let ti = 0;
    setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    for (const tok of tokens) {
      const from = (tok.charCodeAt(1) - 49) * 16 + (tok.charCodeAt(0) - 97);
      const to = (tok.charCodeAt(3) - 49) * 16 + (tok.charCodeAt(2) - 97);
      const promoCh = tok.length > 4 ? tok[4] : "";
      genMoves(0, false);
      const n = MCNT[0];
      let found = 0;
      for (let i = 0; i < n; i++) {
        const m = MOVES[i];
        if (mFrom(m) === from && mTo(m) === to) {
          const pr = mPromo(m);
          const wantPr = promoCh ? "pnbrqk".indexOf(promoCh) + 1 : 0;
          if ((pr === 0 && !promoCh) || (pr !== 0 && promoCh && pr === wantPr)) { found = m; }
          break;
        }
      }
      if (found === 0) {
        process.stderr.write(`[glm-5.3-flash-max-ts] book line skipped at token ${ti} (${tok}): ` + line + "\n");
        ok = false;
        break;
      }
      moves.push(found);
      make(found);
      ti++;
    }
    if (!ok) {
      continue;
    }
    // record hash -> move for every position along the line
    setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    for (let i = 0; i < moves.length; i++) {
      const key = bookKey();
      if (!bookMap.has(key)) bookMap.set(key, moves[i]);
      make(moves[i]);
    }
  }
  if (bookMap.size > 0) {
    process.stderr.write("[glm-5.3-flash-max-ts] book: " + bookMap.size + " positions\n");
  }
}

// ---------------------------------------------------------------------------
// Root / iterative deepening
// ---------------------------------------------------------------------------

const RMV = new Int32Array(256);
const RS = new Int32Array(256);
let rootN = 0;
let rootBest = 0;
let rootBestScore = -INF;
let partialBest = 0;
let partialBestScore = -INF;

function searchRoot(depth: number, a0: number, b0: number): number {
  let a = a0;
  let bestSc = -INF;
  let bestMv = 0;
  for (let i = 0; i < rootN; i++) {
    const mv = RMV[i];
    make(mv);
    if (DBG_ROOT && i === 0) {
      process.stderr.write(`  sr entry nodes=${NODES} STOP=${STOP} depth=${depth}\n`);
    }
    let v: number;
    if (i === 0) {
      v = -search(depth - 1, -b0, -a, 1, true, true);
    } else {
      v = -search(depth - 1, -a - 1, -a, 1, false, true);
      if (!STOP && v > a && v < b0) v = -search(depth - 1, -b0, -v, 1, true, true);
    }
    unmake();
    if (DBG_ROOT && i < 6) {
      process.stderr.write(`  sr d=${depth} i=${i} ${sqName(mFrom(mv))}${sqName(mTo(mv))} v=${v} nodes=${NODES} STOP=${STOP}\n`);
    }
    if (STOP) break;
    RS[i] = v;
    if (v > bestSc) {
      bestSc = v;
      bestMv = mv;
      if (v > a) {
        a = v;
        if (v >= b0) break;
      }
    }
    if (v > partialBestScore) { partialBestScore = v; partialBest = mv; }
  }
  if (!STOP && bestMv !== 0) {
    rootBest = bestMv;
    rootBestScore = bestSc;
    // reorder by score (insertion sort desc)
    for (let i = 1; i < rootN; i++) {
      const mv = RMV[i], sc = RS[i];
      let j = i - 1;
      while (j >= 0 && RS[j] < sc) { RMV[j + 1] = RMV[j]; RS[j + 1] = RS[j]; j--; }
      RMV[j + 1] = mv; RS[j + 1] = sc;
    }
  }
  return bestSc;
}

function think(budgetMs: number): number {
  SEARCH_START = performance.now();
  DEADLINE = SEARCH_START + budgetMs;
  STOP = false;
  NODES = 0;
  ttAge = (ttAge + 1) & 1023;

  // generate legal root moves
  rootN = 0;
  genMoves(0, false);
  const n0 = MCNT[0];
  for (let i = 0; i < n0; i++) {
    const m = MOVES[i];
    make(m);
    if (inCheck(side ^ 1)) { unmake(); continue; }
    unmake();
    RMV[rootN++] = m;
    RS[rootN - 1] = 0;
  }
  if (rootN === 0) return 0;
  if (rootN === 1) return RMV[0];

  // opening book (positions validated at load, so the move is legal here)
  const bm = bookMap.get(bookKey());
  if (bm !== undefined) {
    for (let i = 0; i < rootN; i++) if (RMV[i] === bm) return bm;
  }

  partialBest = 0; partialBestScore = -INF;
  rootBest = RMV[0]; rootBestScore = -INF;

  let prev = 0;
  for (let d = 1; d <= MAX_DEPTH_ENV; d++) {
    let a = -INF, b = INF;
    if (!NO_ASP && d >= 4 && Math.abs(prev) < MATE_BOUND) { a = prev - 24; b = prev + 24; }
    let score = -INF;
    for (let widen = 0; widen < 6; widen++) {
      score = searchRoot(d, a, b);
      if (STOP) break;
      if (score <= a && a > -INF) { a = Math.max(-INF, a - (48 << widen)); continue; }
      if (score >= b && b < INF) { b = Math.min(INF, b + (48 << widen)); continue; }
      break;
    }
    if (STOP) {
      // adopt partial-iteration best if it beat the last completed best
      if (partialBest !== 0 && partialBestScore > rootBestScore) rootBest = partialBest;
      break;
    }
    if (DBG_ITER) {
      process.stderr.write(`iter d=${d} score=${score} best=${rootBest >= 0 ? sqName(mFrom(rootBest)) + sqName(mTo(rootBest)) : "-"} nodes=${NODES}\n`);
    }
    if (rootBest !== 0) prev = score;
    const elapsed = performance.now() - SEARCH_START;
    if (elapsed > budgetMs * 0.55 && d >= 5) break;
    if (score > MATE_BOUND && d >= MATE - score) break;
    if (elapsed >= budgetMs) break;
  }
  return rootBest;
}

// ---------------------------------------------------------------------------
// Perft (debug)
// ---------------------------------------------------------------------------

function perft(depth: number, ply: number): number {
  if (depth === 0) return 1;
  genMoves(ply, false);
  const base = ply << 8, n = MCNT[ply];
  let nodes = 0;
  for (let i = 0; i < n; i++) {
    const m = MOVES[base + i];
    make(m);
    if (inCheck(side ^ 1)) { unmake(); continue; }
    nodes += depth === 1 ? 1 : perft(depth - 1, ply + 1);
    unmake();
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Protocol + time budget
// ---------------------------------------------------------------------------

let myMoves = 0;
let baseBudget = 820;
let cpuTotalMs = 95000;
let cpuBase = 0;
let effBudget = 0;      // wall-clock-adaptive budget (shrinks if the machine is loaded)
let lastWall = 0;

function computeBudget(): number {
  let used = 0;
  try {
    const cu = process.cpuUsage();
    used = (cu.user + cu.system) / 1000;
  } catch { used = 0; }
  used -= cpuBase;
  if (used < 0) used = 0;

  // adapt to machine load: if the last move took far longer than budgeted
  // (concurrent games on the host), shrink; recover slowly when fast again
  if (effBudget === 0) effBudget = baseBudget;
  if (lastWall > effBudget * 1.15) {
    effBudget = Math.max(300, Math.floor((effBudget * 1.15 / lastWall) * effBudget));
  } else if (lastWall > 0 && effBudget < baseBudget) {
    effBudget = Math.min(baseBudget, effBudget + 20);
  }

  const left = cpuTotalMs - used;
  const expected = Math.max(16, 100 - myMoves);
  let b = Math.min(effBudget, left / expected);
  if (b < 100) b = 100;
  return Math.floor(b);
}

function reply(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function legalFallback(legal: string[]): Record<string, unknown> | null {
  if (legal && legal.length > 0) return { type: "move", san: legal[0] };
  return null;
}

function moveToReply(mv: number): Record<string, unknown> {
  const r: Record<string, unknown> = { type: "move", from: sqName(mFrom(mv)), to: sqName(mTo(mv)) };
  const promo = mPromo(mv);
  if (promo !== 0) r["promotion"] = "pnbrqk"[promo - 1];
  return r;
}

function handleChoose(req: {
  fen: string;
  turn?: string;
  legal_moves?: string[];
  ply?: number;
  error?: unknown;
}): void {
  const legal = Array.isArray(req.legal_moves) ? req.legal_moves : [];
  try {
    if (req.error) {
      // our previous move was rejected — play the first given SAN (always legal)
      const fb = legalFallback(legal);
      if (fb) { reply(fb); return; }
      reply({ type: "move", san: "0000" });
      return;
    }
    myMoves++;
    setFen(req.fen);
    const budget = computeBudget();
    const t0 = performance.now();
    const mv = think(budget);
    lastWall = performance.now() - t0;
    if (mv === 0) {
      const fb = legalFallback(legal);
      if (fb) { reply(fb); return; }
      reply({ type: "resign" });
      return;
    }
    reply(moveToReply(mv));
  } catch (e) {
    process.stderr.write("[glm-5.3-flash-max-ts] error: " + String(e) + "\n");
    const fb = legalFallback(legal);
    if (fb) { reply(fb); return; }
  }
}

function main(): void {
  const args = process.argv.slice(2);

  // debug modes
  if (args[0] === "--perft") {
    const depth = parseInt(args[1] || "1", 10);
    if (args[2]) setFen(args[2]);
    else setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    const t0 = performance.now();
    const nodes = perft(depth, 0);
    const dt = performance.now() - t0;
    process.stdout.write(`perft ${depth}: ${nodes} (${((nodes / dt) / 1000).toFixed(2)} Mnps, ${dt.toFixed(0)} ms)\n`);
    return;
  }
  if (args[0] === "--hashcheck") {
    // walk a game tree, compare incremental hash/scores vs full recompute
    let checked = 0, bad = 0;
    const fens = args[1]
      ? [args[1]]
      : [
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
        "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -",
        "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -",
        "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
        "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
        "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
      ];
    function recompute(): { lo: number; hi: number; mgW: number; mgB: number; egW: number; egB: number } {
      // rebuild from scratch via a FEN roundtrip is awkward; use a second full scan
      let lo = 0, hi = 0, mw = 0, mb = 0, ew = 0, eb = 0;
      for (let sq = 0; sq < 128; sq++) {
        if (sq & 0x88) continue;
        const p = board[sq];
        if (p === 0) continue;
        const i = p * 128 + sq;
        lo ^= Z_PIECE_LO[i]; hi ^= Z_PIECE_HI[i];
        const idx = (p >> 3) === WHITE ? IDX_W[sq] : IDX_B[sq];
        const mgv = MAT_MG[p] + PSTMG[p * 64 + idx];
        const egv = MAT_EG[p] + PSTEG[p * 64 + idx];
        if ((p >> 3) === WHITE) { mw += mgv; ew += egv; } else { mb += mgv; eb += egv; }
      }
      lo ^= Z_CASTLE_LO[castle]; hi ^= Z_CASTLE_HI[castle];
      if (ep >= 0) { lo ^= Z_EP_LO[ep & 7]; hi ^= Z_EP_HI[ep & 7]; }
      if (side === BLACK) { lo ^= Z_SIDE_LO; hi ^= Z_SIDE_HI; }
      return { lo, hi, mgW: mw, mgB: mb, egW: ew, egB: eb };
    }
    function walk(depth: number, ply: number): void {
      const snap = recompute();
      if (snap.lo !== hLo || snap.hi !== hHi || snap.mgW !== mgW || snap.mgB !== mgB || snap.egW !== egW || snap.egB !== egB) {
        bad++;
        if (bad <= 5) {
          process.stderr.write(`MISMATCH depth=${depth} ply=${ply}\n`);
          process.stderr.write(`  inc  lo=${hLo} hi=${hHi} mgW=${mgW} mgB=${mgB} egW=${egW} egB=${egB}\n`);
          process.stderr.write(`  full lo=${snap.lo} hi=${snap.hi} mgW=${snap.mgW} mgB=${snap.mgB} egW=${snap.egW} egB=${snap.egB}\n`);
        }
      }
      checked++;
      if (depth === 0) return;
      genMoves(ply, false);
      const base = ply << 8, n = MCNT[ply];
      for (let i = 0; i < n && i < 4; i++) { // first 4 moves per node keeps the walk small
        const m = MOVES[base + i];
        make(m);
        if (inCheck(side ^ 1)) { unmake(); continue; }
        // also verify null-move hash handling
        makeNull();
        walk(depth - 1, ply + 2);
        unmakeNull();
        walk(depth - 1, ply + 1);
        unmake();
        const snap2 = recompute();
        if (snap2.lo !== hLo || snap2.hi !== hHi) { bad++; if (bad <= 5) process.stderr.write(`POST-UNMAKE HASH MISMATCH depth=${depth}\n`); }
      }
    }
    for (const fen of fens) {
      setFen(fen);
      walk(4, 0);
    }
    process.stdout.write(`hashcheck: ${checked} nodes checked, ${bad} mismatches\n`);
    return;
  }
  if (args[0] === "--divide") {
    const depth = parseInt(args[1] || "1", 10);
    if (args[2]) setFen(args[2]);
    else setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    genMoves(0, false);
    const n = MCNT[0];
    let total = 0;
    for (let i = 0; i < n; i++) {
      const m = MOVES[i];
      make(m);
      if (inCheck(side ^ 1)) { unmake(); continue; }
      const sub = depth <= 1 ? 1 : perft(depth - 1, 1);
      unmake();
      total += sub;
      process.stdout.write(`${sqName(mFrom(m))}${sqName(mTo(m))}${mPromo(m) ? "=" + "pnbrqk"[mPromo(m) - 1] : ""}: ${sub}\n`);
    }
    process.stdout.write(`total ${total}\n`);
    return;
  }
  if (args[0] === "--search") {
    const ms = parseInt(args[1] || "500", 10);
    if (args[2]) setFen(args[2]);
    else setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    const mv = think(ms);
    process.stdout.write(`best ${sqName(mFrom(mv))}${sqName(mTo(mv))} score ${rootBestScore} nodes ${NODES}\n`);
    return;
  }
  if (args[0] === "--eval") {
    const fen = args[1] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";
    setFen(fen);
    const e1 = evaluate();
    // build color-mirrored FEN
    const parts = fen.trim().split(/\s+/);
    const rows = parts[0].split("/").reverse().map((r: string) =>
      r.split("").map((c: string) => {
        const u = c.toUpperCase();
        return c === "-" ? c : (c === u ? c.toLowerCase() : u);
      }).join(""));
    const cs = parts[2] === "-" ? "-" : parts[2].split("").map((c) => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()).join("");
    const ep = parts[3] && parts[3] !== "-" ? parts[3][0] + String(9 - parseInt(parts[3][1], 10)) : "-";
    const turn2 = parts[1][0] === "w" ? "b" : "w";
    const fen2 = rows.join("/") + " " + turn2 + " " + cs + " " + ep;
    setFen(fen2);
    const e2 = evaluate();
    setFen(fen);
    process.stdout.write(`eval ${e1} | mirrored ${e2} (expect e1 == e2 within tempo) | fen2 ${fen2}\n`);
    return;
  }
  if (args[0] === "--bench") {
    const ms = parseInt(args[1] || "300", 10);
    const positions = [
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
      "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq -",
      "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - -",
      "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
      "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
      "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
    ];
    let totN = 0, totT = 0;
    for (const fen of positions) {
      setFen(fen);
      const t0 = performance.now();
      think(ms);
      const dt = performance.now() - t0;
      totN += NODES; totT += dt;
      process.stdout.write(`fen ${fen.slice(0, 24)}... nodes ${NODES} nps ${(NODES / dt * 1000 / 1000).toFixed(0)}k best ${rootBest >= 0 ? sqName(mFrom(rootBest)) + sqName(mTo(rootBest)) : "-"}\n`);
    }
    process.stdout.write(`total: ${totN} nodes, ${(totN / totT * 1000 / 1000).toFixed(0)}k nps\n`);
    return;
  }

  // protocol mode
  cpuBase = 0;
  try { cpuBase = (process.cpuUsage().user + process.cpuUsage().system) / 1000; } catch { cpuBase = 0; }
  buildBook();
  process.stderr.write("[glm-5.3-flash-max-ts] ready\n");
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d: string) => {
    buf += d;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length === 0 || line[0] !== "{") continue;
      let obj: any = null;
      try { obj = JSON.parse(line); } catch { continue; }
      if (!obj || obj.type !== "choose") continue;
      handleChoose(obj);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

main();
