/*
 * claude-haiku-5.5-xhigh-ts — standalone chess engine (TypeScript / Bun).
 *
 * Speaks the external JSON-lines protocol from ENGINES.md:
 *   <- {"type":"choose","fen","turn","legal_moves":[SAN...],"ply","error"}
 *   -> {"type":"move","san": <one entry copied verbatim from legal_moves>}
 *
 * Everything lives in this file (rules, search, evaluation); only Node/Bun
 * builtins are imported. Rules follow chess/verifier.py: the game is drawn by
 * the 50-move rule (halfmove >= 100) and by insufficient material.
 *
 * Board: 0x88 mailbox. Square = rank*16 + file (a1 = 0, h8 = 119).
 * Piece code = type | (color << 3), type 1..6 = P N B R Q K, color 0 = white.
 * Move word = from | to<<8 | piece<<16 | captured<<20 | promo<<24 | flags<<27.
 */
import * as readline from "node:readline";

// ============================================================================
// Basic constants
// ============================================================================
const WHITE = 0;
const BLACK = 1;
const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const WROOK = ROOK, BROOK = ROOK | 8;

const FLAG_EP = 1, FLAG_CASTLE = 2, FLAG_DOUBLE = 4;
const CASTLE_WK = 1, CASTLE_WQ = 2, CASTLE_BK = 4, CASTLE_BQ = 8;

const INF = 32000;
const MATE = 30000;
const MATE_BOUND = 29000;
const MAX_PLY = 128;
const MAX_DEPTH = 64;
const QPLY_MAX = 8;
const STACK = 512;
const TEMPO = 10;

/** Per-move wall-clock budget. Keep well under the 1 s protocol limit. */
const BUDGET_MS = 700;

const DEBUG = !!process.env.CHESS_ENGINE_DEBUG;

const KN_OFF = [33, 31, 18, 14, -33, -31, -18, -14];
const KG_OFF = [16, -16, 1, -1, 17, 15, -17, -15];
const BI_OFF = [17, 15, -17, -15];
const RO_OFF = [16, -16, 1, -1];
const ALL8 = [17, 15, -17, -15, 16, -16, 1, -1];
const PROMOS = [QUEEN, ROOK, BISHOP, KNIGHT];

const LETTER = ["", "", "N", "B", "R", "Q", "K"];

const PIECE_OF_CHAR: Record<string, number> = {
  P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6,
  p: 9, n: 10, b: 11, r: 12, q: 13, k: 14,
};

// ============================================================================
// Zobrist hashing (two 32-bit halves => 64-bit key)
// ============================================================================
let rngState = 0x2545f491;
function nextRand(): number {
  rngState = (rngState + 0x9e3779b9) | 0;
  let z = rngState;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
  return (z ^ (z >>> 16)) | 0;
}
const ZP_HI = new Int32Array(16 * 128);
const ZP_LO = new Int32Array(16 * 128);
for (let i = 0; i < 16 * 128; i++) {
  ZP_HI[i] = nextRand();
  ZP_LO[i] = nextRand();
}
const ZS_HI = nextRand();
const ZS_LO = nextRand();
const ZC_HI = new Int32Array(16);
const ZC_LO = new Int32Array(16);
for (let i = 0; i < 16; i++) {
  ZC_HI[i] = nextRand();
  ZC_LO[i] = nextRand();
}
const ZE_HI = new Int32Array(128);
const ZE_LO = new Int32Array(128);
for (let i = 0; i < 128; i++) {
  ZE_HI[i] = nextRand();
  ZE_LO[i] = nextRand();
}

// Castling-rights mask per square: rights are cleared when a piece moves
// from or to that square.
const CASTLE_MASK = new Uint8Array(128).fill(15);
CASTLE_MASK[0] = 15 & ~CASTLE_WQ;
CASTLE_MASK[7] = 15 & ~CASTLE_WK;
CASTLE_MASK[4] = 15 & ~(CASTLE_WK | CASTLE_WQ);
CASTLE_MASK[112] = 15 & ~CASTLE_BQ;
CASTLE_MASK[119] = 15 & ~CASTLE_BK;
CASTLE_MASK[116] = 15 & ~(CASTLE_BK | CASTLE_BQ);

// ============================================================================
// Position
// ============================================================================
export class Position {
  readonly b = new Uint8Array(128);
  stm = WHITE;
  cast = 0;
  ep = -1;
  half = 0;
  readonly ksq = new Int32Array(2);
  hi = 0;
  lo = 0;
  sp = 0;
  readonly sCast = new Uint8Array(STACK);
  readonly sEp = new Int16Array(STACK);
  readonly sHalf = new Int32Array(STACK);
  readonly sHi = new Int32Array(STACK);
  readonly sLo = new Int32Array(STACK);
}

export function sqFromName(s: string): number {
  const f = s.charCodeAt(0) - 97;
  const r = s.charCodeAt(1) - 49;
  if (f < 0 || f > 7 || r < 0 || r > 7) return -1;
  return r * 16 + f;
}

export function sqName(sq: number): string {
  return String.fromCharCode(97 + (sq & 7)) + String((sq >> 4) + 1);
}

function computeHash(p: Position): void {
  let hi = 0, lo = 0;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) continue;
    const pc = p.b[sq];
    if (pc) {
      const k = pc * 128 + sq;
      hi ^= ZP_HI[k];
      lo ^= ZP_LO[k];
    }
  }
  if (p.stm === BLACK) { hi ^= ZS_HI; lo ^= ZS_LO; }
  hi ^= ZC_HI[p.cast];
  lo ^= ZC_LO[p.cast];
  if (p.ep >= 0) { hi ^= ZE_HI[p.ep]; lo ^= ZE_LO[p.ep]; }
  p.hi = hi;
  p.lo = lo;
}

export function setFen(p: Position, fen: string, turn?: string): void {
  const parts = fen.trim().split(/\s+/);
  p.b.fill(0);
  p.ksq[0] = 0;
  p.ksq[1] = 0;
  let r = 7, f = 0;
  for (const ch of parts[0]) {
    if (ch === "/") { r--; f = 0; continue; }
    const code = ch.charCodeAt(0);
    if (code >= 49 && code <= 56) { f += code - 48; continue; }
    const pc = PIECE_OF_CHAR[ch];
    if (pc === undefined || r < 0 || f > 7) throw new Error(`bad FEN: ${fen}`);
    const sq = r * 16 + f;
    p.b[sq] = pc;
    if ((pc & 7) === KING) p.ksq[pc >> 3] = sq;
    f++;
  }
  const side = turn !== undefined ? turn : (parts[1] ?? "w");
  p.stm = side === "black" || side === "b" ? BLACK : WHITE;
  const c = parts[2] ?? "-";
  p.cast = (c.includes("K") ? CASTLE_WK : 0) | (c.includes("Q") ? CASTLE_WQ : 0) |
    (c.includes("k") ? CASTLE_BK : 0) | (c.includes("q") ? CASTLE_BQ : 0);
  const e = parts[3] ?? "-";
  p.ep = e.length === 2 ? sqFromName(e) : -1;
  p.half = parseInt(parts[4] ?? "0", 10) || 0;
  p.sp = 0;
  computeHash(p);
}

// ============================================================================
// Attacks
// ============================================================================
/** Is square `sq` attacked by any piece of color `by`? */
export function attacked(p: Position, sq: number, by: number): boolean {
  const b = p.b;
  const cb = by << 3;
  let t: number;
  if (by === WHITE) {
    t = sq - 17; if (!(t & 0x88) && b[t] === (PAWN | cb)) return true;
    t = sq - 15; if (!(t & 0x88) && b[t] === (PAWN | cb)) return true;
  } else {
    t = sq + 17; if (!(t & 0x88) && b[t] === (PAWN | cb)) return true;
    t = sq + 15; if (!(t & 0x88) && b[t] === (PAWN | cb)) return true;
  }
  for (let i = 0; i < 8; i++) {
    t = sq + KN_OFF[i];
    if (!(t & 0x88) && b[t] === (KNIGHT | cb)) return true;
  }
  for (let i = 0; i < 8; i++) {
    t = sq + KG_OFF[i];
    if (!(t & 0x88) && b[t] === (KING | cb)) return true;
  }
  for (let i = 0; i < 4; i++) {
    const d = BI_OFF[i];
    t = sq + d;
    while (!(t & 0x88)) {
      const q = b[t];
      if (q) {
        if (q === (BISHOP | cb) || q === (QUEEN | cb)) return true;
        break;
      }
      t += d;
    }
  }
  for (let i = 0; i < 4; i++) {
    const d = RO_OFF[i];
    t = sq + d;
    while (!(t & 0x88)) {
      const q = b[t];
      if (q) {
        if (q === (ROOK | cb) || q === (QUEEN | cb)) return true;
        break;
      }
      t += d;
    }
  }
  return false;
}

// ============================================================================
// Move generation
// ============================================================================
function pack(from: number, to: number, pc: number, cap: number, promo: number, flags: number): number {
  return from | (to << 8) | (pc << 16) | (cap << 20) | (promo << 24) | (flags << 27);
}

const MOVES = new Int32Array(MAX_PLY * 256);
const SCORES = new Int32Array(MAX_PLY * 256);

/** Pseudo-legal moves (or captures/promotions only) written at MOVES[base..]; returns their count. */
function genMoves(p: Position, base: number, capsOnly: boolean): number {
  const b = p.b;
  const us = p.stm;
  const ub = us << 3;
  const them = us ^ 1;
  const tb = them << 3;
  const fwd = us === WHITE ? 16 : -16;
  const startRank = us === WHITE ? 1 : 6;
  const promoRank = us === WHITE ? 7 : 0;
  let n = base;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) { sq += 7; continue; }
    const pc = b[sq];
    if (pc === 0 || (pc & 8) !== ub) continue;
    const t = pc & 7;
    if (t === PAWN) {
      const one = sq + fwd;
      if (!(one & 0x88) && b[one] === 0) {
        if ((one >> 4) === promoRank) {
          for (let k = 0; k < 4; k++) MOVES[n++] = pack(sq, one, pc, 0, PROMOS[k], 0);
        } else if (!capsOnly) {
          MOVES[n++] = pack(sq, one, pc, 0, 0, 0);
          if ((sq >> 4) === startRank) {
            const two = one + fwd;
            if (b[two] === 0) MOVES[n++] = pack(sq, two, pc, 0, 0, FLAG_DOUBLE);
          }
        }
      }
      for (let k = 0; k < 2; k++) {
        const to = k === 0 ? sq + fwd - 1 : sq + fwd + 1;
        if (to & 0x88) continue;
        const tp = b[to];
        if (tp !== 0) {
          if ((tp & 8) === ub) continue;
          if ((to >> 4) === promoRank) {
            for (let j = 0; j < 4; j++) MOVES[n++] = pack(sq, to, pc, tp, PROMOS[j], 0);
          } else {
            MOVES[n++] = pack(sq, to, pc, tp, 0, 0);
          }
        } else if (to === p.ep && b[to - fwd] === (PAWN | tb)) {
          MOVES[n++] = pack(sq, to, pc, PAWN | tb, 0, FLAG_EP);
        }
      }
    } else if (t === KNIGHT) {
      for (let i = 0; i < 8; i++) {
        const to = sq + KN_OFF[i];
        if (to & 0x88) continue;
        const tp = b[to];
        if (tp === 0) {
          if (!capsOnly) MOVES[n++] = pack(sq, to, pc, 0, 0, 0);
        } else if ((tp & 8) !== ub) {
          MOVES[n++] = pack(sq, to, pc, tp, 0, 0);
        }
      }
    } else if (t === KING) {
      for (let i = 0; i < 8; i++) {
        const to = sq + KG_OFF[i];
        if (to & 0x88) continue;
        const tp = b[to];
        if (tp === 0) {
          if (!capsOnly) MOVES[n++] = pack(sq, to, pc, 0, 0, 0);
        } else if ((tp & 8) !== ub) {
          MOVES[n++] = pack(sq, to, pc, tp, 0, 0);
        }
      }
      if (!capsOnly) {
        if (us === WHITE && sq === 4) {
          if ((p.cast & CASTLE_WK) && b[5] === 0 && b[6] === 0 && b[7] === WROOK &&
            !attacked(p, 4, BLACK) && !attacked(p, 5, BLACK) && !attacked(p, 6, BLACK)) {
            MOVES[n++] = pack(4, 6, pc, 0, 0, FLAG_CASTLE);
          }
          if ((p.cast & CASTLE_WQ) && b[1] === 0 && b[2] === 0 && b[3] === 0 && b[0] === WROOK &&
            !attacked(p, 4, BLACK) && !attacked(p, 3, BLACK) && !attacked(p, 2, BLACK)) {
            MOVES[n++] = pack(4, 2, pc, 0, 0, FLAG_CASTLE);
          }
        } else if (us === BLACK && sq === 116) {
          if ((p.cast & CASTLE_BK) && b[117] === 0 && b[118] === 0 && b[119] === BROOK &&
            !attacked(p, 116, WHITE) && !attacked(p, 117, WHITE) && !attacked(p, 118, WHITE)) {
            MOVES[n++] = pack(116, 118, pc, 0, 0, FLAG_CASTLE);
          }
          if ((p.cast & CASTLE_BQ) && b[113] === 0 && b[114] === 0 && b[115] === 0 && b[112] === BROOK &&
            !attacked(p, 116, WHITE) && !attacked(p, 115, WHITE) && !attacked(p, 114, WHITE)) {
            MOVES[n++] = pack(116, 114, pc, 0, 0, FLAG_CASTLE);
          }
        }
      }
    } else {
      const dirs = t === BISHOP ? BI_OFF : t === ROOK ? RO_OFF : ALL8;
      const nd = dirs.length;
      for (let i = 0; i < nd; i++) {
        const d = dirs[i];
        let to = sq + d;
        while (!(to & 0x88)) {
          const tp = b[to];
          if (tp === 0) {
            if (!capsOnly) MOVES[n++] = pack(sq, to, pc, 0, 0, 0);
          } else {
            if ((tp & 8) !== ub) MOVES[n++] = pack(sq, to, pc, tp, 0, 0);
            break;
          }
          to += d;
        }
      }
    }
  }
  return n - base; // number of moves written at MOVES[base..]
}

/** All strictly legal moves of the side to move. */
export function generateLegal(p: Position): number[] {
  const n = genMoves(p, 0, false);
  const us = p.stm;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const m = MOVES[i];
    makeMove(p, m);
    const ok = !attacked(p, p.ksq[us], p.stm);
    unmakeMove(p, m);
    if (ok) out.push(m);
  }
  return out;
}

// ============================================================================
// Make / unmake
// ============================================================================
export function makeMove(p: Position, m: number): void {
  const from = m & 255, to = (m >>> 8) & 255;
  const pc = (m >>> 16) & 15, cap = (m >>> 20) & 15;
  const promo = (m >>> 24) & 7, flags = (m >>> 27) & 7;
  const us = p.stm;
  const b = p.b;
  const sp = p.sp++;
  p.sCast[sp] = p.cast;
  p.sEp[sp] = p.ep;
  p.sHalf[sp] = p.half;
  p.sHi[sp] = p.hi;
  p.sLo[sp] = p.lo;
  let hi = p.hi, lo = p.lo;
  if (p.ep >= 0) { hi ^= ZE_HI[p.ep]; lo ^= ZE_LO[p.ep]; }
  if (cap) {
    const csq = (flags & FLAG_EP) ? (us === WHITE ? to - 16 : to + 16) : to;
    b[csq] = 0;
    const k = cap * 128 + csq;
    hi ^= ZP_HI[k]; lo ^= ZP_LO[k];
  }
  b[from] = 0;
  {
    const k = pc * 128 + from;
    hi ^= ZP_HI[k]; lo ^= ZP_LO[k];
  }
  const np = promo ? (promo | (us << 3)) : pc;
  b[to] = np;
  {
    const k = np * 128 + to;
    hi ^= ZP_HI[k]; lo ^= ZP_LO[k];
  }
  if (flags & FLAG_CASTLE) {
    let rf: number, rt: number;
    if (to === 6) { rf = 7; rt = 5; }
    else if (to === 2) { rf = 0; rt = 3; }
    else if (to === 118) { rf = 119; rt = 117; }
    else { rf = 112; rt = 115; }
    const rook = b[rf];
    b[rf] = 0;
    b[rt] = rook;
    let k = rook * 128 + rf;
    hi ^= ZP_HI[k]; lo ^= ZP_LO[k];
    k = rook * 128 + rt;
    hi ^= ZP_HI[k]; lo ^= ZP_LO[k];
  }
  if ((pc & 7) === KING) p.ksq[us] = to;
  const oc = p.cast;
  const nc = oc & CASTLE_MASK[from] & CASTLE_MASK[to];
  if (nc !== oc) {
    hi ^= ZC_HI[oc] ^ ZC_HI[nc];
    lo ^= ZC_LO[oc] ^ ZC_LO[nc];
    p.cast = nc;
  }
  const nep = ((pc & 7) === PAWN && (flags & FLAG_DOUBLE)) ? (from + to) >> 1 : -1;
  p.ep = nep;
  if (nep >= 0) { hi ^= ZE_HI[nep]; lo ^= ZE_LO[nep]; }
  p.half = ((pc & 7) === PAWN || cap) ? 0 : p.half + 1;
  p.stm = us ^ 1;
  hi ^= ZS_HI;
  lo ^= ZS_LO;
  p.hi = hi;
  p.lo = lo;
}

export function unmakeMove(p: Position, m: number): void {
  const from = m & 255, to = (m >>> 8) & 255;
  const pc = (m >>> 16) & 15, cap = (m >>> 20) & 15, flags = (m >>> 27) & 7;
  const us = p.stm ^ 1;
  p.stm = us;
  const sp = --p.sp;
  p.cast = p.sCast[sp];
  p.ep = p.sEp[sp];
  p.half = p.sHalf[sp];
  p.hi = p.sHi[sp];
  p.lo = p.sLo[sp];
  const b = p.b;
  b[from] = pc;
  b[to] = 0;
  if (cap) {
    const csq = (flags & FLAG_EP) ? (us === WHITE ? to - 16 : to + 16) : to;
    b[csq] = cap;
  }
  if (flags & FLAG_CASTLE) {
    let rf: number, rt: number;
    if (to === 6) { rf = 7; rt = 5; }
    else if (to === 2) { rf = 0; rt = 3; }
    else if (to === 118) { rf = 119; rt = 117; }
    else { rf = 112; rt = 115; }
    b[rf] = b[rt];
    b[rt] = 0;
  }
  if ((pc & 7) === KING) p.ksq[us] = from;
}

function makeNull(p: Position): void {
  const sp = p.sp++;
  p.sCast[sp] = p.cast;
  p.sEp[sp] = p.ep;
  p.sHalf[sp] = p.half;
  p.sHi[sp] = p.hi;
  p.sLo[sp] = p.lo;
  let hi = p.hi, lo = p.lo;
  if (p.ep >= 0) { hi ^= ZE_HI[p.ep]; lo ^= ZE_LO[p.ep]; p.ep = -1; }
  hi ^= ZS_HI;
  lo ^= ZS_LO;
  p.stm ^= 1;
  p.hi = hi;
  p.lo = lo;
}

function unmakeNull(p: Position): void {
  const sp = --p.sp;
  p.stm ^= 1;
  p.cast = p.sCast[sp];
  p.ep = p.sEp[sp];
  p.half = p.sHalf[sp];
  p.hi = p.sHi[sp];
  p.lo = p.sLo[sp];
}

// ============================================================================
// Static exchange evaluation
// ============================================================================
const SEE_VAL = [0, 100, 320, 330, 500, 900, 20000];
const removed = new Uint8Array(128);

/** Least valuable attacker of `side` on `to` (ignoring squares in `removed`). */
function leastAttacker(p: Position, to: number, side: number): number {
  const b = p.b;
  const cb = side << 3;
  let t: number;
  if (side === WHITE) {
    t = to - 17; if (!(t & 0x88) && !removed[t] && b[t] === (PAWN | cb)) return t;
    t = to - 15; if (!(t & 0x88) && !removed[t] && b[t] === (PAWN | cb)) return t;
  } else {
    t = to + 17; if (!(t & 0x88) && !removed[t] && b[t] === (PAWN | cb)) return t;
    t = to + 15; if (!(t & 0x88) && !removed[t] && b[t] === (PAWN | cb)) return t;
  }
  for (let i = 0; i < 8; i++) {
    t = to + KN_OFF[i];
    if (!(t & 0x88) && !removed[t] && b[t] === (KNIGHT | cb)) return t;
  }
  for (let i = 0; i < 4; i++) {
    const d = BI_OFF[i];
    t = to + d;
    while (!(t & 0x88)) {
      if (!removed[t]) {
        const q = b[t];
        if (q) {
          if (q === (BISHOP | cb)) return t;
          break;
        }
      }
      t += d;
    }
  }
  for (let i = 0; i < 4; i++) {
    const d = RO_OFF[i];
    t = to + d;
    while (!(t & 0x88)) {
      if (!removed[t]) {
        const q = b[t];
        if (q) {
          if (q === (ROOK | cb)) return t;
          break;
        }
      }
      t += d;
    }
  }
  for (let i = 0; i < 4; i++) {
    const d = BI_OFF[i];
    t = to + d;
    while (!(t & 0x88)) {
      if (!removed[t]) {
        const q = b[t];
        if (q) {
          if (q === (QUEEN | cb)) return t;
          break;
        }
      }
      t += d;
    }
  }
  for (let i = 0; i < 4; i++) {
    const d = RO_OFF[i];
    t = to + d;
    while (!(t & 0x88)) {
      if (!removed[t]) {
        const q = b[t];
        if (q) {
          if (q === (QUEEN | cb)) return t;
          break;
        }
      }
      t += d;
    }
  }
  for (let i = 0; i < 8; i++) {
    t = to + KG_OFF[i];
    if (!(t & 0x88) && !removed[t] && b[t] === (KING | cb)) return t;
  }
  return -1;
}

function seeRec(p: Position, to: number, side: number, lastVal: number): number {
  const a = leastAttacker(p, to, side);
  if (a < 0) return 0;
  const at = p.b[a] & 7;
  removed[a] = 1;
  if (at === KING && leastAttacker(p, to, side ^ 1) >= 0) {
    removed[a] = 0;
    return 0; // king may not recapture into an attacked square
  }
  const g = lastVal - seeRec(p, to, side ^ 1, SEE_VAL[at]);
  removed[a] = 0;
  return g > 0 ? g : 0;
}

/** Material swing of a capture (or 0 for en passant, treated as equal trade). */
export function see(p: Position, m: number): number {
  const from = m & 255, to = (m >>> 8) & 255;
  const pc = (m >>> 16) & 15, cap = (m >>> 20) & 15, flags = (m >>> 27) & 7;
  if (flags & FLAG_EP) return 0;
  const cv = cap ? SEE_VAL[cap & 7] : 0;
  removed[from] = 1;
  const g = cv - seeRec(p, to, (pc >> 3) ^ 1, SEE_VAL[pc & 7]);
  removed[from] = 0;
  return g;
}

// ============================================================================
// Evaluation
// ============================================================================
const MAT_MG = [0, 82, 337, 365, 477, 1025, 0];
const MAT_EG = [0, 94, 281, 297, 512, 936, 0];
const PHASE = [0, 0, 1, 1, 2, 4, 0];

const PAWN_MG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  98, 134, 61, 95, 68, 126, 34, -11,
  -6, 7, 26, 31, 65, 56, 25, -20,
  -14, 13, 6, 21, 23, 12, 17, -23,
  -27, -2, -5, 12, 17, 6, 10, -25,
  -26, -4, -4, -10, 3, 3, 33, -12,
  -35, -1, -20, -23, -15, 24, 38, -22,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const PAWN_EG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  178, 173, 158, 134, 147, 132, 165, 187,
  94, 100, 85, 67, 56, 53, 82, 84,
  32, 24, 13, 5, -2, 4, 17, 17,
  13, 9, -3, -7, -7, -8, 3, -1,
  4, 7, -6, 1, 0, -5, -1, -8,
  13, 8, 8, 10, 13, 0, 2, -7,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const KNIGHT_MG = [
  -167, -89, -34, -49, 61, -97, -15, -107,
  -73, -41, 72, 36, 23, 62, 7, -17,
  -47, 60, 37, 65, 84, 129, 73, 44,
  -9, 17, 19, 53, 37, 69, 18, 22,
  -13, 4, 16, 13, 28, 19, 21, -8,
  -23, -9, 12, 10, 19, 17, 25, -16,
  -29, -53, -12, -3, -1, 18, -14, -19,
  -105, -21, -58, -33, -17, -28, -19, -23,
];
const KNIGHT_EG = [
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 5, 5, 0, -20, -40,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -30, 0, 15, 20, 20, 15, 0, -30,
  -30, 5, 15, 20, 20, 15, 5, -30,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50,
];
const BISHOP_MG = [
  -29, 4, -82, -37, -25, -42, 7, -8,
  -26, 16, -18, -13, 30, 59, 18, -47,
  -16, 37, 43, 40, 35, 50, 37, -2,
  -4, 5, 19, 50, 37, 37, 7, -2,
  -6, 13, 13, 26, 34, 12, 10, 4,
  0, 15, 15, 15, 14, 27, 18, 10,
  4, 15, 16, 0, 7, 21, 33, 1,
  -33, -3, -14, -21, -13, -12, -39, -21,
];
const BISHOP_EG = [
  -14, -21, -11, -8, -7, -9, -17, -24,
  -8, -4, 7, -12, -3, -13, -4, -14,
  2, -8, 0, -1, -2, 6, 0, 4,
  -3, 9, 12, 9, 14, 10, 3, 2,
  -6, 3, 13, 19, 7, 10, -3, -9,
  -12, -3, 8, 10, 13, 3, -7, -15,
  -14, -18, -7, -1, 4, -9, -15, -27,
  -23, -9, -23, -5, -9, -16, -5, -17,
];
const ROOK_MG = [
  32, 42, 32, 51, 63, 9, 31, 43,
  27, 32, 58, 62, 80, 67, 26, 44,
  -5, 19, 26, 36, 17, 45, 61, 16,
  -24, -11, 7, 26, 24, 35, -8, -20,
  -36, -26, -12, -1, 9, -7, 6, -23,
  -45, -25, -16, -17, 3, 0, -5, -33,
  -44, -16, -20, -9, -1, 11, -6, -71,
  -19, -13, 1, 17, 16, 7, -37, -26,
];
const ROOK_EG = [
  13, 10, 18, 15, 12, 12, 8, 5,
  11, 13, 13, 11, -3, 3, 8, 3,
  7, 7, 7, 5, 4, -3, -5, -3,
  4, 3, 13, 1, 2, 1, -1, 2,
  3, 5, 8, 4, -5, -6, -8, -11,
  -4, 0, -5, -1, -7, -12, -8, -16,
  -6, -6, 0, 2, -9, -9, -11, -3,
  -9, 2, 3, -1, -5, -13, 4, -20,
];
const QUEEN_MG = [
  -28, 0, 29, 12, 59, 44, 43, 45,
  -24, -39, -5, 1, -16, 57, 28, 54,
  -13, -17, 7, 8, 29, 56, 47, 57,
  -27, -27, -16, -16, -1, 17, -2, 1,
  -9, -26, -9, -10, -2, -4, 3, -3,
  -14, 2, -11, -2, -5, 2, 14, 5,
  -35, -8, 11, 2, 8, 15, -3, 1,
  -1, -18, -9, 10, -15, -25, -31, -50,
];
const QUEEN_EG = [
  -9, 22, 22, 27, 27, 19, 10, 20,
  -17, 20, 32, 41, 58, 25, 30, 0,
  -20, 6, 9, 49, 47, 35, 19, 9,
  3, 22, 24, 45, 57, 40, 57, 36,
  -18, 28, 19, 47, 31, 34, 39, 23,
  -16, -27, 15, 6, 9, 17, 10, 5,
  -22, -23, -30, -16, -16, -23, -36, -32,
  -33, -28, -22, -43, -5, -32, -20, -41,
];
const KING_MG = [
  -65, 23, 16, -15, -56, -34, 2, 13,
  29, -1, -20, -7, -8, -4, -38, -29,
  -9, 24, 2, -16, -20, 6, 22, -22,
  -17, -20, -12, -27, -30, -25, -14, -36,
  -49, -1, -27, -39, -46, -44, -33, -51,
  -14, -14, -22, -46, -44, -30, -15, -27,
  1, 7, -8, -64, -43, -16, 9, 8,
  -15, 36, 12, -54, 8, -28, 24, 14,
];
const KING_EG = [
  -74, -35, -18, -18, -11, 15, 4, -17,
  -12, 17, 14, 17, 17, 38, 23, 11,
  10, 17, 23, 15, 20, 45, 44, 13,
  -8, 22, 24, 27, 26, 33, 26, 3,
  -18, -4, 21, 24, 27, 23, 9, -11,
  -19, -3, 11, 21, 23, 16, 7, -9,
  -27, -11, 4, 13, 14, 4, -5, -17,
  -53, -34, -21, -11, -28, -14, -24, -43,
];
const PST_MG: number[][] = [[], PAWN_MG, KNIGHT_MG, BISHOP_MG, ROOK_MG, QUEEN_MG, KING_MG];
const PST_EG: number[][] = [[], PAWN_EG, KNIGHT_EG, BISHOP_EG, ROOK_EG, QUEEN_EG, KING_EG];

// Per (piece code, square) tables: material + piece-square, from that piece's own side.
const TAB_MG = new Int32Array(16 * 128);
const TAB_EG = new Int32Array(16 * 128);
for (let t = 1; t <= 6; t++) {
  for (let c = 0; c < 2; c++) {
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        // PST rows are listed rank 8 first; black mirrors vertically.
        const idx = c === WHITE ? ((7 - r) << 3) | f : (r << 3) | f;
        const k = ((c << 3) | t) * 128 + (r << 4) + f;
        TAB_MG[k] = MAT_MG[t] + PST_MG[t][idx];
        TAB_EG[k] = MAT_EG[t] + PST_EG[t][idx];
      }
    }
  }
}

const PASS_MG = [0, 5, 10, 18, 32, 55, 90, 0];
const PASS_EG = [0, 10, 18, 32, 58, 95, 150, 0];

// Scratch space reused by evaluate().
const NPM = new Int32Array(2);        // non-pawn, non-king pieces per color
const MATC = new Int32Array(2);       // material per color (endgame values)
const PAWNC = new Int32Array(2);      // pawns per color
const BISHC = new Int32Array(2);      // bishops per color
const FILE_CNT = new Int32Array(16);  // [color*8 + file] pawn count
const PMAX = new Int32Array(16);      // [color*8 + file] most advanced pawn rank
const PMIN = new Int32Array(16);      // [color*8 + file] least advanced pawn rank
const PAWN_SQS = new Int32Array(32);
const ROOK_SQS = new Int32Array(16);

function slideCount(b: Uint8Array, sq: number, c: number, off: number[]): number {
  let n = 0;
  for (let i = 0; i < off.length; i++) {
    const d = off[i];
    let t = sq + d;
    while (!(t & 0x88)) {
      const q = b[t];
      if (!q) { n++; t += d; continue; }
      if ((q >> 3) !== c) n++;
      break;
    }
  }
  return n;
}

/** Static evaluation in centipawns, from the side to move's perspective. */
export function evaluate(p: Position): number {
  const b = p.b;
  let mg = 0, eg = 0, phase = 0;
  let nPawns = 0, nRooks = 0, nQueens = 0, nKnights = 0, nBishops = 0;
  let bishopParity = 0;
  let nPawnSq = 0, nRookSq = 0;
  NPM[0] = 0; NPM[1] = 0;
  MATC[0] = 0; MATC[1] = 0;
  PAWNC[0] = 0; PAWNC[1] = 0;
  BISHC[0] = 0; BISHC[1] = 0;
  FILE_CNT.fill(0);
  PMAX.fill(-1);
  PMIN.fill(8);

  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = (r << 4) | f;
      const pc = b[sq];
      if (pc === 0) continue;
      const c = pc >> 3;
      const t = pc & 7;
      const s = c === WHITE ? 1 : -1;
      mg += s * TAB_MG[(pc << 7) | sq];
      eg += s * TAB_EG[(pc << 7) | sq];
      phase += PHASE[t];
      if (t !== KING) MATC[c] += MAT_EG[t];
      switch (t) {
        case PAWN: {
          PAWN_SQS[nPawnSq++] = sq;
          const ci = (c << 3) | f;
          FILE_CNT[ci]++;
          if (r > PMAX[ci]) PMAX[ci] = r;
          if (r < PMIN[ci]) PMIN[ci] = r;
          PAWNC[c]++;
          nPawns++;
          break;
        }
        case KNIGHT: {
          let cnt = 0;
          for (let i = 0; i < 8; i++) {
            const to = sq + KN_OFF[i];
            if (to & 0x88) continue;
            const q = b[to];
            if (!q || (q >> 3) !== c) cnt++;
          }
          mg += s * (cnt - 4) * 4;
          eg += s * (cnt - 4) * 4;
          NPM[c]++;
          nKnights++;
          break;
        }
        case BISHOP: {
          const cnt = slideCount(b, sq, c, BI_OFF);
          mg += s * (cnt - 7) * 5;
          eg += s * (cnt - 7) * 5;
          NPM[c]++;
          nBishops++;
          BISHC[c]++;
          bishopParity |= 1 << ((r + f) & 1);
          break;
        }
        case ROOK: {
          const cnt = slideCount(b, sq, c, RO_OFF);
          mg += s * (cnt - 7) * 2;
          eg += s * (cnt - 7) * 3;
          NPM[c]++;
          nRooks++;
          ROOK_SQS[nRookSq++] = sq;
          break;
        }
        case QUEEN: {
          const cnt = slideCount(b, sq, c, BI_OFF) + slideCount(b, sq, c, RO_OFF);
          mg += s * (cnt - 14);
          eg += s * (cnt - 14) * 2;
          NPM[c]++;
          nQueens++;
          break;
        }
        default:
          break;
      }
    }
  }

  // Insufficient material (mirrors verifier.insufficient_material).
  if (nPawns === 0 && nRooks === 0 && nQueens === 0) {
    const minors = nKnights + nBishops;
    if (minors === 0) return 0;
    if (minors === 1 && nKnights === 1) return 0;
    if (nKnights === 0 && (bishopParity === 1 || bishopParity === 2)) return 0;
  }

  // Pawn structure: isolated and passed pawns.
  for (let i = 0; i < nPawnSq; i++) {
    const sq = PAWN_SQS[i];
    const c = b[sq] >> 3;
    const r = sq >> 4, f = sq & 7;
    const s = c === WHITE ? 1 : -1;
    const rel = c === WHITE ? r : 7 - r;
    const base = c << 3;
    const leftOk = f > 0 && FILE_CNT[base + f - 1] > 0;
    const rightOk = f < 7 && FILE_CNT[base + f + 1] > 0;
    if (!leftOk && !rightOk) { mg -= s * 12; eg -= s * 15; }
    const f0 = f > 0 ? f - 1 : 0;
    const f1 = f < 7 ? f + 1 : 7;
    let passed = true;
    if (c === WHITE) {
      for (let ff = f0; ff <= f1; ff++) if (PMAX[8 + ff] > r) { passed = false; break; }
    } else {
      for (let ff = f0; ff <= f1; ff++) if (PMIN[ff] < r) { passed = false; break; }
    }
    if (passed) { mg += s * PASS_MG[rel]; eg += s * PASS_EG[rel]; }
  }
  // Doubled pawns.
  for (let c = 0; c < 2; c++) {
    const s = c === WHITE ? 1 : -1;
    for (let f = 0; f < 8; f++) {
      const k = FILE_CNT[(c << 3) + f];
      if (k > 1) { mg -= s * (k - 1) * 10; eg -= s * (k - 1) * 20; }
    }
  }
  // Bishop pair.
  if (BISHC[WHITE] >= 2) { mg += 30; eg += 50; }
  if (BISHC[BLACK] >= 2) { mg -= 30; eg -= 50; }
  // Rooks on open / semi-open files and on the 7th rank.
  for (let i = 0; i < nRookSq; i++) {
    const sq = ROOK_SQS[i];
    const c = b[sq] >> 3;
    const r = sq >> 4, f = sq & 7;
    const s = c === WHITE ? 1 : -1;
    const own = FILE_CNT[(c << 3) + f];
    const opp = FILE_CNT[((c ^ 1) << 3) + f];
    if (own === 0) {
      if (opp === 0) { mg += s * 18; eg += s * 8; }
      else { mg += s * 9; eg += s * 4; }
    }
    const rel = c === WHITE ? r : 7 - r;
    if (rel === 6) { mg += s * 12; eg += s * 20; }
  }
  // King safety: pawn shield in front of a king that is still on its back rank.
  for (let c = 0; c < 2; c++) {
    const s = c === WHITE ? 1 : -1;
    const ks = p.ksq[c];
    const kr = ks >> 4, kf = ks & 7;
    const back = c === WHITE ? kr <= 1 : kr >= 6;
    if (!back) continue;
    const pawn = PAWN | (c << 3);
    const r1 = c === WHITE ? kr + 1 : kr - 1;
    const r2 = c === WHITE ? kr + 2 : kr - 2;
    let shield = 0;
    for (let df = -1; df <= 1; df++) {
      const ff = kf + df;
      if (ff < 0 || ff > 7) continue;
      if (b[(r1 << 4) | ff] === pawn) shield += 10;
      else if (b[(r2 << 4) | ff] === pawn) shield += 5;
    }
    mg += s * shield;
    if (FILE_CNT[(c << 3) + kf] === 0) mg -= s * 12;
  }
  // Mop-up: when clearly ahead without pawns to lose, drive the enemy king to
  // the edge and bring our king closer (endgame only, scaled by phase).
  const matDiff = MATC[WHITE] - MATC[BLACK];
  if (matDiff >= 200 || matDiff <= -200) {
    const win = matDiff > 0 ? WHITE : BLACK;
    const lose = win ^ 1;
    if (PAWNC[lose] === 0) {
      const lk = p.ksq[lose], wk = p.ksq[win];
      const lr = lk >> 4, lf = lk & 7;
      const wr = wk >> 4, wf = wk & 7;
      const cdist = Math.max(Math.abs(2 * lf - 7), Math.abs(2 * lr - 7));
      const kd = Math.max(Math.abs(lr - wr), Math.abs(lf - wf));
      const bonus = 5 * cdist + 4 * (14 - kd);
      eg += win === WHITE ? bonus : -bonus;
    }
  }

  const ph = phase > 24 ? 24 : phase;
  let score = ((mg * ph + eg * (24 - ph)) / 24) | 0;
  score = p.stm === WHITE ? score : -score;
  return score + TEMPO;
}

// ============================================================================
// Transposition table (persists across moves within one engine process)
// ============================================================================
const F_EXACT = 1, F_LOWER = 2, F_UPPER = 3;
const TT_BITS = 21;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = TT_SIZE - 1;
const ttHi = new Int32Array(TT_SIZE);
const ttLo = new Int32Array(TT_SIZE);
const ttMoveArr = new Int32Array(TT_SIZE);
const ttScore = new Int16Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE);
const ttFlag = new Uint8Array(TT_SIZE);
const ttAge = new Uint8Array(TT_SIZE);
let ttCurAge = 0;

function ttStore(hi: number, lo: number, depth: number, flag: number, score: number, move: number): void {
  const i = lo & TT_MASK;
  const same = ttHi[i] === hi && ttLo[i] === lo;
  if (!same && ttAge[i] === ttCurAge && ttDepth[i] > depth) return;
  if (same && move === 0) move = ttMoveArr[i];
  ttHi[i] = hi;
  ttLo[i] = lo;
  ttMoveArr[i] = move;
  ttScore[i] = score;
  ttDepth[i] = depth;
  ttFlag[i] = flag;
  ttAge[i] = ttCurAge;
}

function toTT(s: number, ply: number): number {
  return s >= MATE_BOUND ? s + ply : s <= -MATE_BOUND ? s - ply : s;
}
function fromTT(s: number, ply: number): number {
  return s >= MATE_BOUND ? s - ply : s <= -MATE_BOUND ? s + ply : s;
}

// ============================================================================
// Search
// ============================================================================
const LMR = new Int32Array(64 * 64);
for (let d = 1; d < 64; d++) {
  for (let m = 1; m < 64; m++) {
    LMR[d * 64 + m] = Math.floor(0.5 + Math.log(d) * Math.log(m) / 2.4);
  }
}
const LMP_LIMIT = [0, 5, 9, 15];

class Searcher {
  p: Position;
  nodes = 0;
  deadline = Infinity;
  stopped = false;
  rootMoves: number[] = [];
  rootScores: number[] = [];
  rootBest = 0;
  gameHi: number[] = [];
  gameLo: number[] = [];
  readonly pvLen = new Int32Array(MAX_PLY);
  readonly pv = new Int32Array(MAX_PLY * MAX_PLY);
  readonly killers = new Int32Array(MAX_PLY * 2);
  readonly hist = new Int32Array(2 * 128 * 128);

  constructor(p: Position) {
    this.p = p;
  }

  scoreMove(m: number, ttm: number, us: number, k1: number, k2: number): number {
    if (m === ttm) return 10000000;
    const cap = (m >>> 20) & 15;
    const promo = (m >>> 24) & 7;
    if (cap) {
      const sv = see(this.p, m);
      if (sv >= 0) return 8000000 + SEE_VAL[cap & 7] * 8 - ((m >>> 16) & 7);
      return -1000000 + sv;
    }
    if (promo) return 7000000 + promo;
    if (m === k1) return 6000000;
    if (m === k2) return 5900000;
    return this.hist[(us << 14) | ((m & 255) << 7) | ((m >>> 8) & 255)];
  }

  bumpHistory(us: number, m: number, delta: number): void {
    const idx = (us << 14) | ((m & 255) << 7) | ((m >>> 8) & 255);
    let v = this.hist[idx] + delta;
    if (v > 400000) v = 400000;
    else if (v < -400000) v = -400000;
    this.hist[idx] = v;
  }

  storeKiller(ply: number, m: number): void {
    if (this.killers[ply * 2] !== m) {
      this.killers[ply * 2 + 1] = this.killers[ply * 2];
      this.killers[ply * 2] = m;
    }
  }

  updatePV(ply: number, m: number): void {
    const row = ply * MAX_PLY;
    const child = (ply + 1) * MAX_PLY;
    this.pv[row] = m;
    const cl = this.pvLen[ply + 1];
    for (let i = 0; i < cl; i++) this.pv[row + 1 + i] = this.pv[child + i];
    this.pvLen[ply] = cl + 1;
  }

  /** Draw by repetition inside the current search path (same side to move). */
  isRepetition(): boolean {
    const p = this.p;
    const lim = p.sp - p.half;
    for (let i = p.sp - 2; i >= 0 && i >= lim; i -= 2) {
      if (p.sHi[i] === p.hi && p.sLo[i] === p.lo) return true;
    }
    return false;
  }

  /** Repetition against positions from earlier turns of this game. */
  isGameRepeat(): boolean {
    const hi = this.p.hi, lo = this.p.lo;
    for (let i = 0; i < this.gameHi.length; i++) {
      if (this.gameHi[i] === hi && this.gameLo[i] === lo) return true;
    }
    return false;
  }

  sortRoot(): void {
    const n = this.rootMoves.length;
    const idx: number[] = [];
    for (let i = 0; i < n; i++) idx.push(i);
    idx.sort((a, b) => (this.rootScores[b] - this.rootScores[a]) || (a - b));
    this.rootMoves = idx.map((i) => this.rootMoves[i]);
    this.rootScores = idx.map((i) => this.rootScores[i]);
  }

  iterate(cands: number[]): number {
    const p = this.p;
    const us = p.stm;
    this.rootMoves = cands.slice();
    this.rootScores = cands.map(() => -INF);
    const initial = new Map<number, number>();
    for (const m of this.rootMoves) initial.set(m, this.scoreMove(m, 0, us, 0, 0));
    this.rootMoves.sort((a, b) => (initial.get(b)! - initial.get(a)!) || (a - b));

    let best = this.rootMoves[0];
    let prev = 0;
    for (let depth = 1; depth <= MAX_DEPTH; depth++) {
      let delta = 24;
      let alpha = -INF, beta = INF;
      if (depth >= 5) {
        alpha = Math.max(-INF, prev - delta);
        beta = Math.min(INF, prev + delta);
      }
      let score = 0;
      for (;;) {
        score = this.rootSearch(depth, alpha, beta);
        if (this.stopped) break;
        if (score <= alpha) alpha = Math.max(-INF, score - delta);
        else if (score >= beta) beta = Math.min(INF, score + delta);
        else break;
        delta += delta >> 1;
      }
      if (this.stopped) break;
      best = this.rootBest;
      prev = score;
      this.sortRoot();
      if (DEBUG) {
        const pv: string[] = [];
        for (let i = 0; i < this.pvLen[0]; i++) pv.push(moveStr(this.pv[i]));
        console.error(`d${depth} score ${score} nodes ${this.nodes} best ${moveStr(best)} pv ${pv.join(" ")}`);
      }
      if (score >= MATE_BOUND && MATE - score <= depth) break;
    }
    return best;
  }

  rootSearch(depth: number, alpha: number, beta: number): number {
    const p = this.p;
    const moves = this.rootMoves;
    let best = -INF;
    this.rootBest = moves[0];
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      const quiet = ((m >>> 20) & 15) === 0 && ((m >>> 24) & 7) === 0;
      makeMove(p, m);
      let score: number;
      if (this.isGameRepeat()) {
        score = 0;
      } else if (i === 0) {
        score = -this.negamax(-beta, -alpha, depth - 1, 1, true);
      } else {
        let red = 0;
        if (depth >= 3 && i >= 4 && quiet) {
          red = LMR[Math.min(depth, 63) * 64 + Math.min(i + 1, 63)];
          if (red > depth - 2) red = depth - 2;
          if (red < 0) red = 0;
        }
        score = -this.negamax(-alpha - 1, -alpha, depth - 1 - red, 1, true);
        if (score > alpha && red > 0) score = -this.negamax(-alpha - 1, -alpha, depth - 1, 1, true);
        if (score > alpha && score < beta) score = -this.negamax(-beta, -alpha, depth - 1, 1, true);
      }
      unmakeMove(p, m);
      if (this.stopped) return 0;
      this.rootScores[i] = score;
      if (score > best) {
        best = score;
        this.rootBest = m;
        if (score > alpha) {
          alpha = score;
          this.updatePV(0, m);
        }
      }
      if (alpha >= beta) break;
    }
    return best;
  }

  negamax(alpha: number, beta: number, depth: number, ply: number, allowNull: boolean): number {
    const p = this.p;
    this.pvLen[ply] = 0;
    if ((++this.nodes & 1023) === 0 && performance.now() >= this.deadline) this.stopped = true;
    if (this.stopped) return 0;
    if (ply > 0) {
      if (p.half >= 100 || this.isRepetition()) return 0;
    }
    if (ply >= MAX_PLY - 4) return evaluate(p);

    const us = p.stm;
    const inCheck = attacked(p, p.ksq[us], us ^ 1);
    if (inCheck) depth++;
    if (depth <= 0) return this.qsearch(alpha, beta, ply, 0);

    const pvNode = beta - alpha > 1;
    if (ply > 0) {
      if (alpha < -MATE + ply) alpha = -MATE + ply;
      if (beta > MATE - ply - 1) beta = MATE - ply - 1;
      if (alpha >= beta) return alpha;
    }

    // Transposition table probe.
    const hi = p.hi, lo = p.lo;
    const ti = lo & TT_MASK;
    let ttm = 0;
    if (ttHi[ti] === hi && ttLo[ti] === lo) {
      ttm = ttMoveArr[ti];
      if (ttDepth[ti] >= depth && !pvNode) {
        const s = fromTT(ttScore[ti], ply);
        const fl = ttFlag[ti];
        if (fl === F_EXACT || (fl === F_LOWER && s >= beta) || (fl === F_UPPER && s <= alpha)) return s;
      }
    }

    let staticEval = 0;
    if (!inCheck) {
      staticEval = evaluate(p);
      // Reverse futility pruning.
      if (!pvNode && depth <= 6 && staticEval - 90 * depth >= beta && beta < MATE_BOUND) return staticEval;
      // Null-move pruning.
      if (!pvNode && allowNull && depth >= 3 && staticEval >= beta && NPM[us] > 0 && beta < MATE_BOUND) {
        const R = 3 + (depth >> 2) + Math.min(3, ((staticEval - beta) / 180) | 0);
        makeNull(p);
        const ns = -this.negamax(-beta, -beta + 1, depth - 1 - R, ply + 1, false);
        unmakeNull(p);
        if (this.stopped) return 0;
        if (ns >= beta) return ns >= MATE_BOUND ? beta : ns;
      }
    }
    if (!ttm && depth >= 4) depth--; // internal iterative reduction

    const base = ply * 256;
    const n = genMoves(p, base, false);
    const k1 = this.killers[ply * 2], k2 = this.killers[ply * 2 + 1];
    for (let i = 0; i < n; i++) SCORES[base + i] = this.scoreMove(MOVES[base + i], ttm, us, k1, k2);

    let best = -INF;
    let bestMove = 0;
    let legal = 0;
    const alphaOrig = alpha;
    for (let i = 0; i < n; i++) {
      // Selection: bring the best-scored remaining move to position i.
      let bi = i, bs = SCORES[base + i];
      for (let j = i + 1; j < n; j++) {
        const sc = SCORES[base + j];
        if (sc > bs) { bs = sc; bi = j; }
      }
      if (bi !== i) {
        const tm = MOVES[base + i]; MOVES[base + i] = MOVES[base + bi]; MOVES[base + bi] = tm;
        const ts = SCORES[base + i]; SCORES[base + i] = SCORES[base + bi]; SCORES[base + bi] = ts;
      }
      const m = MOVES[base + i];
      const cap = (m >>> 20) & 15, promo = (m >>> 24) & 7;
      const quiet = cap === 0 && promo === 0;

      makeMove(p, m);
      if (attacked(p, p.ksq[us], p.stm)) { unmakeMove(p, m); continue; }
      legal++;
      const givesCheck = attacked(p, p.ksq[p.stm], us);

      if (quiet && !pvNode && !inCheck && !givesCheck && legal > 1 && best > -MATE_BOUND) {
        if (depth <= 3 && staticEval + 100 + 110 * depth <= alpha) { unmakeMove(p, m); continue; } // futility
        if (depth <= 3 && legal > LMP_LIMIT[depth]) { unmakeMove(p, m); continue; }                 // late move pruning
      }

      const newDepth = depth - 1;
      let score: number;
      if (legal === 1) {
        score = -this.negamax(-beta, -alpha, newDepth, ply + 1, true);
      } else {
        let red = 0;
        if (depth >= 3 && legal >= 4 && quiet && !inCheck) {
          red = LMR[Math.min(depth, 63) * 64 + Math.min(legal, 63)];
          if (!pvNode) red++;
          if (givesCheck) red--;
          if (red < 0) red = 0;
          if (red > newDepth - 1) red = newDepth - 1;
          if (red < 0) red = 0;
        }
        score = -this.negamax(-alpha - 1, -alpha, newDepth - red, ply + 1, true);
        if (score > alpha && red > 0) score = -this.negamax(-alpha - 1, -alpha, newDepth, ply + 1, true);
        if (score > alpha && score < beta) score = -this.negamax(-beta, -alpha, newDepth, ply + 1, true);
      }
      unmakeMove(p, m);
      if (this.stopped) return 0;

      if (score > best) {
        best = score;
        bestMove = m;
        if (score > alpha) {
          alpha = score;
          this.updatePV(ply, m);
          if (alpha >= beta) {
            if (quiet) {
              this.storeKiller(ply, m);
              this.bumpHistory(us, m, depth * depth);
              for (let j = 0; j < i; j++) {
                const q = MOVES[base + j];
                if (((q >>> 20) & 15) === 0 && ((q >>> 24) & 7) === 0) this.bumpHistory(us, q, -depth * depth);
              }
            }
            break;
          }
        }
      }
    }

    if (legal === 0) return inCheck ? -MATE + ply : 0;
    const flag = best >= beta ? F_LOWER : (best > alphaOrig ? F_EXACT : F_UPPER);
    ttStore(hi, lo, depth, flag, toTT(best, ply), bestMove);
    return best;
  }

  qsearch(alpha: number, beta: number, ply: number, qply: number): number {
    const p = this.p;
    if ((++this.nodes & 1023) === 0 && performance.now() >= this.deadline) this.stopped = true;
    if (this.stopped) return 0;
    if (ply >= MAX_PLY - 4) return evaluate(p);

    const us = p.stm;
    const inCheck = attacked(p, p.ksq[us], us ^ 1);
    const base = ply * 256;
    let best: number;
    let stand = 0;
    let n: number;
    if (!inCheck) {
      stand = evaluate(p);
      if (stand >= beta) return stand;
      if (stand > alpha) alpha = stand;
      best = stand;
      n = genMoves(p, base, true);
    } else {
      if (qply >= QPLY_MAX) return evaluate(p);
      best = -INF;
      n = genMoves(p, base, false);
    }
    for (let i = 0; i < n; i++) {
      const m = MOVES[base + i];
      const cap = (m >>> 20) & 15, promo = (m >>> 24) & 7;
      if (cap) SCORES[base + i] = 10000 + SEE_VAL[cap & 7] - ((m >>> 16) & 7);
      else if (promo) SCORES[base + i] = 9000 + promo;
      else SCORES[base + i] = 0;
    }
    let legal = 0;
    for (let i = 0; i < n; i++) {
      let bi = i, bs = SCORES[base + i];
      for (let j = i + 1; j < n; j++) {
        const sc = SCORES[base + j];
        if (sc > bs) { bs = sc; bi = j; }
      }
      if (bi !== i) {
        const tm = MOVES[base + i]; MOVES[base + i] = MOVES[base + bi]; MOVES[base + bi] = tm;
        const ts = SCORES[base + i]; SCORES[base + i] = SCORES[base + bi]; SCORES[base + bi] = ts;
      }
      const m = MOVES[base + i];
      const cap = (m >>> 20) & 15, promo = (m >>> 24) & 7;
      if (!inCheck && cap && !promo) {
        if (stand + SEE_VAL[cap & 7] + 150 <= alpha) continue; // delta pruning
        if (see(p, m) < 0) continue;
      }
      makeMove(p, m);
      if (attacked(p, p.ksq[us], p.stm)) { unmakeMove(p, m); continue; }
      legal++;
      const score = -this.qsearch(-beta, -alpha, ply + 1, qply + 1);
      unmakeMove(p, m);
      if (this.stopped) return 0;
      if (score > best) {
        best = score;
        if (score > alpha) {
          alpha = score;
          if (score >= beta) return score;
        }
      }
    }
    if (inCheck && legal === 0) return -MATE + ply;
    return best;
  }
}

// ============================================================================
// Root helpers: legal-move list, SAN matching, move strings
// ============================================================================
function moveStr(m: number): string {
  const from = m & 255, to = (m >>> 8) & 255, promo = (m >>> 24) & 7;
  return sqName(from) + sqName(to) + (promo ? LETTER[promo].toLowerCase() : "");
}

function fileCh(sq: number): string {
  return String.fromCharCode(97 + (sq & 7));
}
function rankCh(sq: number): string {
  return String.fromCharCode(49 + (sq >> 4));
}

/** Standard SAN without check/mate suffix. `all` = every legal move in the position. */
export function sanOf(m: number, all: number[]): string {
  const from = m & 255, to = (m >>> 8) & 255;
  const pc = (m >>> 16) & 15, cap = (m >>> 20) & 15, promo = (m >>> 24) & 7;
  const t = pc & 7;
  if (t === KING && (to - from === 2 || from - to === 2)) return to > from ? "O-O" : "O-O-O";
  const dest = sqName(to);
  if (t === PAWN) {
    let s = cap ? fileCh(from) + "x" + dest : dest;
    if (promo) s += "=" + LETTER[promo];
    return s;
  }
  let s = LETTER[t];
  let amb = false, sameFile = false, sameRank = false;
  for (const o of all) {
    if (o === m) continue;
    if (((o >>> 8) & 255) !== to) continue;
    if ((((o >>> 16) & 15) & 7) !== t) continue;
    const of = o & 255;
    amb = true;
    if ((of & 7) === (from & 7)) sameFile = true;
    if ((of >> 4) === (from >> 4)) sameRank = true;
  }
  if (amb) {
    if (!sameFile) s += fileCh(from);
    else if (!sameRank) s += rankCh(from);
    else s += sqName(from);
  }
  if (cap) s += "x";
  return s + dest;
}

function stripMarks(s: string): string {
  return s.replace(/[+#!?]+$/, "");
}

/** Public so tests can drive the search directly: best move at a fixed budget. */
export function searchBest(p: Position, cands: number[], budgetMs: number,
  gameHi: number[] = [], gameLo: number[] = []): number {
  ttCurAge = (ttCurAge + 1) & 255;
  const s = new Searcher(p);
  s.gameHi = gameHi;
  s.gameLo = gameLo;
  s.deadline = performance.now() + budgetMs;
  return s.iterate(cands);
}

// ============================================================================
// Protocol
// ============================================================================
interface ChooseMsg {
  type: string;
  fen: string;
  turn?: string;
  legal_moves?: string[];
  ply?: number;
  error?: string | null;
}

const session = {
  lastPly: -1,
  lastFen: "",
  lastSan: "",
  lastDecisionHalf: 0,
  // Board signature (piece count + pawn squares) and 50-move clock right after our last move.
  afterOurSig: null as string | null,
  afterOurHalf: 0,
  gameHi: [] as number[],
  gameLo: [] as number[],
};
const POS = new Position();

/** Piece count plus pawn squares: changes exactly on captures and pawn moves. */
function boardSig(p: Position): string {
  let n = 0;
  const pawns: number[] = [];
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) continue;
    const pc = p.b[sq];
    if (pc) {
      n++;
      if ((pc & 7) === PAWN) pawns.push(sq);
    }
  }
  return n + ":" + pawns.join(",");
}

function fenHalfmove(fen: string): number {
  const f = fen.trim().split(/\s+/);
  return f.length >= 5 && /^\d+$/.test(f[4]) ? parseInt(f[4], 10) : 0;
}

export function chooseMove(msg: ChooseMsg): { type: "move"; san: string } {
  const legalSan: string[] = Array.isArray(msg.legal_moves) ? msg.legal_moves : [];
  const fallback = legalSan.length ? legalSan[0] : "";
  const turn = msg.turn === "black" ? "black" : "white";
  setFen(POS, String(msg.fen), turn);

  const ply = Number.isFinite(msg.ply) ? Number(msg.ply) : 0;
  const retry = !!msg.error && msg.fen === session.lastFen;
  if (!retry && ply <= session.lastPly) {
    // A new game started (ply went backwards): reset per-game state.
    session.gameHi = [];
    session.gameLo = [];
    session.afterOurSig = null;
  }
  session.lastPly = ply;
  if (retry) {
    // Our previous answer was rejected: forget the two positions it added.
    session.gameHi.length = Math.max(0, session.gameHi.length - 2);
    session.gameLo.length = Math.max(0, session.gameLo.length - 2);
    POS.half = session.lastDecisionHalf;
  } else if (session.afterOurSig !== null) {
    // Protocol FENs may omit the halfmove clock: derive it from the last move.
    const irreversible = boardSig(POS) !== session.afterOurSig;
    POS.half = irreversible ? 0 : session.afterOurHalf + 1;
  } else {
    POS.half = fenHalfmove(String(msg.fen));
  }
  session.lastDecisionHalf = POS.half;

  const legal = generateLegal(POS);
  const sans = legal.map((m) => sanOf(m, legal));
  const orig = new Map<string, string>();
  for (const s of legalSan) orig.set(stripMarks(s), s);

  let cIdx: number[] = [];
  for (let i = 0; i < legal.length; i++) if (orig.has(sans[i])) cIdx.push(i);
  if (msg.error && msg.fen === session.lastFen && cIdx.length > 1) {
    const kept = cIdx.filter((i) => sans[i] !== session.lastSan);
    if (kept.length) cIdx = kept;
  }
  if (cIdx.length === 0) return { type: "move", san: fallback };

  const cands = cIdx.map((i) => legal[i]);
  const chosen = cands.length === 1 ? cands[0] : searchBest(POS, cands, BUDGET_MS, session.gameHi, session.gameLo);
  const chosenSan = sans[legal.indexOf(chosen)];

  // Remember positions for repetition handling: before and after our move.
  session.gameHi.push(POS.hi);
  session.gameLo.push(POS.lo);
  makeMove(POS, chosen);
  session.gameHi.push(POS.hi);
  session.gameLo.push(POS.lo);
  session.afterOurSig = boardSig(POS);
  session.afterOurHalf = POS.half; // makeMove already applied the 50-move clock update
  unmakeMove(POS, chosen);
  session.lastFen = msg.fen;
  session.lastSan = chosenSan;

  return { type: "move", san: orig.get(chosenSan) ?? fallback };
}

function startProtocol(): void {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line: string) => {
    const s = line.trim();
    if (!s) return;
    let msg: ChooseMsg;
    try {
      msg = JSON.parse(s);
    } catch {
      return;
    }
    if (!msg || msg.type !== "choose") return;
    let reply: { type: "move"; san: string };
    try {
      reply = chooseMove(msg);
    } catch (e) {
      if (DEBUG) console.error("choose failed:", e);
      const lm = Array.isArray(msg.legal_moves) ? msg.legal_moves : [];
      reply = { type: "move", san: lm.length ? lm[0] : "" };
    }
    process.stdout.write(JSON.stringify(reply) + "\n");
  });
  rl.on("close", () => process.exit(0));
}

if (import.meta.main) startProtocol();
