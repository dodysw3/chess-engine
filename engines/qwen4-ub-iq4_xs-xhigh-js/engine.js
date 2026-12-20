"use strict";
// qwen4-ub-iq4_xs-xhigh-js — GM-track JavaScript chess engine.
// 0x88 board; alpha-beta + iterative deepening; transposition table;
// quiescence (delta-pruned); LMR; null-move; killer/history ordering;
// tapered piece-square + pawn-structure + king-shield evaluation.
// JSON-lines protocol on stdin/stdout.

const BUDGET_MS = process.env.BUDGET ? parseInt(process.env.BUDGET,10) : 1000;
const MATE = 100000;
const MAX_PLY = 256;
const TT_BITS = 22;
const TT_SIZE = 1 << TT_BITS;

const EMPTY = 0, PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const F_CAP = 1, F_EP = 2, F_CASTLE = 4, F_DOUBLE = 8;

const KNIGHT_OFF = [31, 33, 14, 18, -31, -33, -14, -18];
const KING_OFF = [15, 16, 17, 1, -1, -15, -16, -17];
const BISHOP_RAYS = [15, 17, -15, -17];
const ROOK_RAYS = [16, 1, -16, -1];
const QUEEN_RAYS = [15, 17, -15, -17, 16, 1, -16, -1];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sqName = (s) => String.fromCharCode(97 + (s & 15)) + ((s >> 4) + 1);
const onBoard = (s) => (s & 0x88) === 0;

// ---------------------------------------------------------------- Zobrist
const zA = new Uint32Array(16 * 128);
const zB = new Uint32Array(16 * 128);
const zSideA = new Uint32Array(1), zSideB = new Uint32Array(1);
const zCastA = new Uint32Array(16), zCastB = new Uint32Array(16);
const zEpA = new Uint32Array(8), zEpB = new Uint32Array(8);
{
  const rnd = mulberry32(0xC0FFEE ^ 20261219);
  for (let i = 0; i < zA.length; i++) { zA[i] = (rnd() * 4294967296) >>> 0; zB[i] = (rnd() * 4294967296) >>> 0; }
  zSideA[0] = (rnd() * 4294967296) >>> 0; zSideB[0] = (rnd() * 4294967296) >>> 0;
  for (let i = 0; i < 16; i++) { zCastA[i] = (rnd() * 4294967296) >>> 0; zCastB[i] = (rnd() * 4294967296) >>> 0; }
  for (let i = 0; i < 8; i++) { zEpA[i] = (rnd() * 4294967296) >>> 0; zEpB[i] = (rnd() * 4294967296) >>> 0; }
}

// ---------------------------------------------------------------- position
const board = new Int8Array(128);
let side = 0, castling = 0, epSq = -1, halfmove = 0, fullmove = 1;
let hashHi = 0, hashLo = 0;
const keyHistA = new Uint32Array(2048);
const keyHistB = new Uint32Array(2048);
let histLen = 0;

function setHash(hi, lo) { hashHi = hi >>> 0; hashLo = lo >>> 0; }
function xorHash(hi, lo) { hashHi = (hashHi ^ hi) >>> 0; hashLo = (hashLo ^ lo) >>> 0; }
function pushKey() { keyHistA[histLen] = hashHi; keyHistB[histLen] = hashLo; histLen++; }

function parseFen(fen) {
  const p = fen.trim().split(/\s+/);
  board.fill(0);
  const map = { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6 };
  let sq = 112;
  for (const ch of p[0]) {
    if (ch === "/") { sq -= 24; continue; }
    if (ch >= "1" && ch <= "8") { sq += (ch.charCodeAt(0) - 48); continue; }
    const c = ch.toLowerCase();
    const pc = map[c];
    board[sq] = ch === c.toUpperCase() ? pc : pc + 8;
    sq += 1;
  }
  side = p[1] === "b" ? 1 : 0;
  castling = 0;
  if (p[2]) {
    if (p[2].includes("K")) castling |= 1;
    if (p[2].includes("Q")) castling |= 2;
    if (p[2].includes("k")) castling |= 4;
    if (p[2].includes("q")) castling |= 8;
  }
  epSq = (p[3] && p[3] !== "-") ? (p[3].charCodeAt(0) - 97) + (p[3].charCodeAt(1) - 49) * 16 : -1;
  halfmove = p[4] ? parseInt(p[4], 10) : 0;
  fullmove = p[5] ? parseInt(p[5], 10) : 1;
  setHash(0, 0);
  for (let s = 0; s < 128; s++) if ((s & 0x88) === 0 && board[s]) xorHash(zA[board[s] * 128 + s], zB[board[s] * 128 + s]);
  if (side) xorHash(zSideA[0], zSideB[0]);
  xorHash(zCastA[castling], zCastB[castling]);
  if (epSq >= 0) xorHash(zEpA[epSq & 7], zEpB[epSq & 7]);
  histLen = 0; pushKey();
}

function attacked(sq, by) {
  if (by === 0) {
    if (onBoard(sq - 15) && board[sq - 15] === 1) return true;
    if (onBoard(sq - 17) && board[sq - 17] === 1) return true;
  } else {
    if (onBoard(sq + 15) && board[sq + 15] === 9) return true;
    if (onBoard(sq + 17) && board[sq + 17] === 9) return true;
  }
  for (const o of KNIGHT_OFF) { const t = sq + o; if (onBoard(t) && board[t] === by * 8 + 2) return true; }
  for (const o of KING_OFF) { const t = sq + o; if (onBoard(t) && board[t] === by * 8 + 6) return true; }
  for (const o of BISHOP_RAYS) { let t = sq + o; while (onBoard(t)) { const p = board[t]; if (p) { if (p === by * 8 + 3 || p === by * 8 + 5) return true; break; } t += o; } }
  for (const o of ROOK_RAYS) { let t = sq + o; while (onBoard(t)) { const p = board[t]; if (p) { if (p === by * 8 + 4 || p === by * 8 + 5) return true; break; } t += o; } }
  return false;
}
function kingSq(by) { for (let s = 0; s < 128; s++) if ((s & 0x88) === 0 && board[s] === by * 8 + 6) return s; return -1; }
const inCheck = (by) => attacked(kingSq(by), by ^ 1);

// ---------------------------------------------------------------- move gen
const moveStack = new Int32Array(MAX_PLY * 96);
function genMoves(ply, capsOnly) {
  const base = ply * 96;
  let n = 0;
  const us = side, them = side ^ 1;
  for (let s = 0; s < 128; s++) {
    if ((s & 0x88) !== 0) continue;
    const p = board[s];
    if (!p || (p >> 3) !== us) continue;
    const t = p & 7;
    if (t === PAWN) {
      const dir = us === 0 ? 16 : -16;
      const startRank = us === 0 ? 1 : 6;
      const one = s + dir;
      if (!capsOnly && onBoard(one) && !board[one]) {
        moveStack[base + n++] = s | (one << 7);
        if ((s >> 4) === startRank) moveStack[base + n++] = s | ((s + dir * 2) << 7) | (F_DOUBLE << 17);
      }
      for (const d of [dir - 1, dir + 1]) {
        const to = s + d;
        if (!onBoard(to)) continue;
        const cap = board[to];
        if (cap && (cap >> 3) === them) moveStack[base + n++] = s | (to << 7) | (F_CAP << 17);
        else if (to === epSq) moveStack[base + n++] = s | (to << 7) | ((F_CAP | F_EP) << 17);
      }
    } else if (t === KNIGHT || t === KING) {
      const offs = t === KNIGHT ? KNIGHT_OFF : KING_OFF;
      for (const o of offs) {
        const to = s + o;
        if (!onBoard(to)) continue;
        const cap = board[to];
        if (!cap) { if (!capsOnly) moveStack[base + n++] = s | (to << 7); }
        else if ((cap >> 3) === them) moveStack[base + n++] = s | (to << 7) | (F_CAP << 17);
      }
      if (t === KING && !capsOnly) {
        if (us === 0 && s === 4) {
          if ((castling & 1) && !board[5] && !board[6] && !attacked(4, 1) && !attacked(5, 1) && !attacked(6, 1)) moveStack[base + n++] = 4 | (6 << 7) | (F_CASTLE << 17);
          if ((castling & 2) && !board[3] && !board[2] && !board[1] && !attacked(4, 1) && !attacked(3, 1) && !attacked(2, 1)) moveStack[base + n++] = 4 | (2 << 7) | (F_CASTLE << 17);
        } else if (us === 1 && s === 116) {
          if ((castling & 4) && !board[117] && !board[118] && !attacked(116, 0) && !attacked(117, 0) && !attacked(118, 0)) moveStack[base + n++] = 116 | (118 << 7) | (F_CASTLE << 17);
          if ((castling & 8) && !board[115] && !board[114] && !board[113] && !attacked(116, 0) && !attacked(115, 0) && !attacked(114, 0)) moveStack[base + n++] = 116 | (114 << 7) | (F_CASTLE << 17);
        }
      }
    } else {
      const rays = t === BISHOP ? BISHOP_RAYS : t === ROOK ? ROOK_RAYS : QUEEN_RAYS;
      for (const o of rays) {
        let to = s + o;
        while (onBoard(to)) {
          const cap = board[to];
          if (cap) { if ((cap >> 3) === them) moveStack[base + n++] = s | (to << 7) | (F_CAP << 17); break; }
          if (!capsOnly) moveStack[base + n++] = s | (to << 7);
          to += o;
        }
      }
    }
  }
  // promotions (quiet + capture), appended after the loop
  {
    const dir = us === 0 ? 16 : -16;
    const lastRank = us === 0 ? 7 : 0;
    for (let f = 0; f < 8; f++) {
      const s = lastRank * 16 + f;
      const p = board[s];
      if (!p || (p >> 3) !== us || (p & 7) !== PAWN) continue;
      for (const d of [dir - 1, dir + 1]) {
        const to = s + d;
        if (!onBoard(to)) continue;
        const cap = board[to];
        const isCap = cap && (cap >> 3) === them;
        if (isCap || (!cap && !capsOnly)) {
          for (const pr of [QUEEN, ROOK, BISHOP, KNIGHT]) moveStack[base + n++] = s | (to << 7) | (pr << 14) | ((isCap ? F_CAP : 0) << 17);
        }
      }
      if (!capsOnly) {
        const one = s + dir;
        if (onBoard(one) && !board[one]) for (const pr of [QUEEN, ROOK, BISHOP, KNIGHT]) moveStack[base + n++] = s | (one << 7) | (pr << 14);
      }
    }
  }
  return n;
}

// ---------------------------------------------------------------- make/unmake
const undoCap = new Int32Array(MAX_PLY);
const undoEp = new Int32Array(MAX_PLY);
const undoCast = new Int32Array(MAX_PLY);
const undoHalf = new Int32Array(MAX_PLY);
const undoHi = new Int32Array(MAX_PLY);
const undoLo = new Int32Array(MAX_PLY);

function makeMove(m) {
  const from = m & 127, to = (m >> 7) & 127, promo = (m >> 14) & 7, flag = (m >> 17) & 15;
  undoCap[histLen] = board[to];
  undoEp[histLen] = epSq;
  undoCast[histLen] = castling;
  undoHalf[histLen] = halfmove;
  undoHi[histLen] = hashHi; undoLo[histLen] = hashLo;
  const p = board[from];
  const t = p & 7;
  board[from] = 0;
  if (flag & F_EP) {
    const capSq = side === 0 ? to - 16 : to + 16;
    const cp = board[capSq];
    board[capSq] = 0;
    xorHash(zA[cp * 128 + capSq], zB[cp * 128 + capSq]);
  } else if (board[to]) {
    xorHash(zA[board[to] * 128 + to], zB[board[to] * 128 + to]);
  }
  board[to] = promo ? (side === 0 ? promo : promo + 8) : p;
  xorHash(zA[p * 128 + from], zB[p * 128 + from]);
  xorHash(zA[board[to] * 128 + to], zB[board[to] * 128 + to]);
  if (epSq >= 0) xorHash(zEpA[epSq & 7], zEpB[epSq & 7]);
  epSq = (flag & F_DOUBLE) ? from + (side === 0 ? 16 : -16) : -1;
  if (epSq >= 0) xorHash(zEpA[epSq & 7], zEpB[epSq & 7]);
  let cm = 0;
  if (from === 4) cm |= 3; if (from === 0) cm |= 2; if (from === 7) cm |= 1;
  if (from === 116) cm |= 12; if (from === 112) cm |= 8; if (from === 119) cm |= 4;
  if (to === 4) cm |= 3; if (to === 0) cm |= 2; if (to === 7) cm |= 1;
  if (to === 116) cm |= 12; if (to === 112) cm |= 8; if (to === 119) cm |= 4;
  if (cm) { const old = castling; castling &= ~cm; xorHash(zCastA[old], zCastB[old]); xorHash(zCastA[castling], zCastB[castling]); }
  if (flag & F_CASTLE) {
    if (to === 6) { board[5] = board[7]; board[7] = 0; xorHash(zA[4 * 128 + 7], zB[4 * 128 + 7]); xorHash(zA[4 * 128 + 5], zB[4 * 128 + 5]); }
    if (to === 2) { board[3] = board[0]; board[0] = 0; xorHash(zA[4 * 128 + 0], zB[4 * 128 + 0]); xorHash(zA[4 * 128 + 3], zB[4 * 128 + 3]); }
    if (to === 118) { board[117] = board[119]; board[119] = 0; xorHash(zA[12 * 128 + 119], zB[12 * 128 + 119]); xorHash(zA[12 * 128 + 117], zB[12 * 128 + 117]); }
    if (to === 114) { board[115] = board[112]; board[112] = 0; xorHash(zA[12 * 128 + 112], zB[12 * 128 + 112]); xorHash(zA[12 * 128 + 115], zB[12 * 128 + 115]); }
  }
  halfmove = (t === PAWN || (flag & F_CAP)) ? 0 : halfmove + 1;
  if (side === 1) fullmove++;
  side ^= 1;
  xorHash(zSideA[0], zSideB[0]);
  pushKey();
}

function unmakeMove(m) {
  const from = m & 127, to = (m >> 7) & 127, promo = (m >> 14) & 7, flag = (m >> 17) & 15;
  histLen--;
  side ^= 1;
  const p = board[to];
  board[from] = promo ? (side === 0 ? promo : promo + 8) : p;
  board[to] = undoCap[histLen];
  if (flag & F_EP) board[side === 0 ? to - 16 : to + 16] = side === 0 ? 9 : 1;
  if (flag & F_CASTLE) {
    if (to === 6) { board[7] = board[5]; board[5] = 0; }
    if (to === 2) { board[0] = board[3]; board[3] = 0; }
    if (to === 118) { board[119] = board[117]; board[117] = 0; }
    if (to === 114) { board[112] = board[115]; board[115] = 0; }
  }
  epSq = undoEp[histLen];
  castling = undoCast[histLen];
  halfmove = undoHalf[histLen];
  if (side === 1) fullmove--;
  setHash(undoHi[histLen], undoLo[histLen]);
}

// ---------------------------------------------------------------- tables
const ttKeyA = new Uint32Array(TT_SIZE);
const ttKeyB = new Uint32Array(TT_SIZE);
const ttMove = new Int32Array(TT_SIZE);
const ttScore = new Int32Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE);
const ttFlag = new Uint8Array(TT_SIZE);
const killers = new Int32Array(MAX_PLY * 2);
const history = new Int32Array(16 * 128);
const scoreScratch = new Int32Array(MAX_PLY * 96);

// ---------------------------------------------------------------- evaluation
const PST = {
  1: { mg: [0,0,0,0,0,0,0,0, 5,10,10,-20,-20,10,10,5, 5,-5,-10,0,0,-10,-5,5, 0,0,0,20,20,0,0,0, 5,5,10,25,25,10,5,5, 10,10,20,30,30,20,10,10, 50,50,50,50,50,50,50,50, 0,0,0,0,0,0,0,0],
       eo: [0,0,0,0,0,0,0,0, 5,10,10,-20,-20,10,10,5, 5,-5,-10,0,0,-10,-5,5, 0,0,0,20,20,0,0,0, 5,5,10,25,25,10,5,5, 10,10,20,30,30,20,10,10, 50,50,50,50,50,50,50,50, 0,0,0,0,0,0,0,0] },
  2: { mg: [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,5,5,0,-20,-40, -30,5,15,20,20,15,5,-30, -30,0,20,25,25,20,0,-30, -30,5,20,25,25,20,5,-30, -30,0,15,20,20,15,0,-30, -40,-20,0,0,0,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50],
       eo: [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30, -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30, -40,-20,0,0,0,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50] },
  3: { mg: [-20,-10,-10,-10,-10,-10,-10,-20, -10,5,0,0,0,0,5,-10, -10,10,10,10,10,10,10,-10, -10,0,10,10,10,10,0,-10, -10,5,5,10,10,5,5,-10, -10,0,5,10,10,5,0,-10, -10,0,0,0,0,0,0,-10, -20,-10,-10,-10,-10,-10,-10,-20],
       eo: [-20,-10,-10,-10,-10,-10,-10,-20, -10,5,0,0,0,0,5,-10, -10,10,10,10,10,10,10,-10, -10,0,10,10,10,10,0,-10, -10,5,5,10,10,5,5,-10, -10,0,5,10,10,5,0,-10, -10,0,0,0,0,0,0,-10, -20,-10,-10,-10,-10,-10,-10,-20] },
  4: { mg: [0,0,0,5,5,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0],
       eo: [0,0,0,5,5,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,10,10,10,10,0,0] },
  5: { mg: [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20],
       eo: [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20] },
  6: { mg: [20,30,10,0,0,10,30,20, 20,20,0,0,0,0,20,20, -10,-20,-20,-20,-20,-20,-20,-10, -20,-30,-30,-40,-40,-30,-30,-20, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30],
       eo: [-50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30, -30,-10,20,30,30,20,-10,-30, -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30, -30,-10,20,30,30,20,-10,-30, -30,-10,0,0,0,0,-10,-30, -50,-30,-20,-10,-10,-20,-30,-50] }
};
const VAL = [0, 100, 320, 330, 520, 950, 0];
const PHASE = [0, 0, 1, 1, 2, 4, 0];

function evaluate() {
  let mg = 0, eo = 0, phase = 0, wB = 0, bB = 0;
  const wFile = new Int8Array(8), bFile = new Int8Array(8);
  for (let s = 0; s < 128; s++) {
    if ((s & 0x88) !== 0) continue;
    const p = board[s];
    if (!p) continue;
    const t = p & 7, us = (p & 8) === 0 ? 0 : 1;
    phase += PHASE[t];
    if (t === PAWN) { if (us === 0) wFile[s & 15]++; else bFile[s & 15]++; }
    else if (t === BISHOP) { if (us === 0) wB++; else bB++; }
  }
  if (phase > 24) phase = 24;
  const wk = kingSq(0), bk = kingSq(1);
  for (let s = 0; s < 128; s++) {
    if ((s & 0x88) !== 0) continue;
    const p = board[s];
    if (!p) continue;
    const t = p & 7, us = (p & 8) === 0 ? 0 : 1;
    const idx = (s >> 4) * 8 + (s & 15);
    const tab = PST[t];
    const sign = us === 0 ? 1 : -1;
    const mi = us === 0 ? idx : 63 - idx;
    mg += sign * (VAL[t] + tab.mg[mi]);
    eo += sign * (VAL[t] + tab.eo[mi]);
    if (t === PAWN) {
      const f = s & 15, r = s >> 4;
      if (us === 0) {
        if (wFile[f] > 1) { mg -= 8; eo -= 12; }
        if (!(f > 0 && wFile[f - 1]) && !(f < 7 && wFile[f + 1])) { mg -= 12; eo -= 16; }
        let passed = true;
        for (let df = -1; df <= 1 && passed; df++) { const ff = f + df; if (ff < 0 || ff > 7) continue; for (let rr = r + 1; rr < 8; rr++) if (board[rr * 16 + ff] === 9) { passed = false; break; } }
        if (passed) { const b = [0,5,10,20,40,70,110,0][r]; mg += b; eo += b + 20; }
      } else {
        if (bFile[f] > 1) { mg -= 8; eo -= 12; }
        if (!(f > 0 && bFile[f - 1]) && !(f < 7 && bFile[f + 1])) { mg -= 12; eo -= 16; }
        let passed = true;
        for (let df = -1; df <= 1 && passed; df++) { const ff = f + df; if (ff < 0 || ff > 7) continue; for (let rr = r - 1; rr >= 0; rr--) if (board[rr * 16 + ff] === 1) { passed = false; break; } }
        if (passed) { const b = [0,5,10,20,40,70,110,0][7 - r]; mg += b; eo += b + 20; }
      }
    } else if (t === ROOK) {
      const f = s & 15;
      const own = us === 0 ? wFile[f] : bFile[f];
      if (own === 0) { mg += 18; eo += 10; } else { mg += 8; eo += 4; }
    }
  }
  if (wB >= 2) { mg += 30; eo += 30; }
  if (bB >= 2) { mg -= 30; eo -= 30; }
  const shield = (k, us) => {
    const f = k & 15, r = k >> 4; let sc = 0;
    for (let df = -1; df <= 1; df++) { const ff = f + df; if (ff < 0 || ff > 7) continue; const rr = r + (us === 0 ? 1 : -1); if (rr >= 0 && rr < 8 && board[rr * 16 + ff] === (us === 0 ? 1 : 9)) sc += 8; }
    return sc;
  };
  mg += shield(wk, 0) - shield(bk, 1);
  eo += (shield(wk, 0) - shield(bk, 1)) >> 1;
  const score = (phase * mg + (24 - phase) * eo) / 24;
  return (side === 0 ? score : -score) + 10;
}

// ---------------------------------------------------------------- search
let nodes = 0, startTime = 0, timeUp = false;
function timeCheck() { if ((nodes & 2047) === 0 && performance.now() - startTime > BUDGET_MS) timeUp = true; return timeUp; }

function qsearch(alpha, beta, ply) {
  nodes++;
  if (timeCheck()) return 0;
  const stand = evaluate();
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  const chk = inCheck(side);
  const base = ply * 96;
  const n = genMoves(ply, !chk);
  if (n === 0) return chk ? -MATE + ply : 0;
  let evasions = 0;
  for (let i = 0; i < n; i++) {
    const m = moveStack[base + i];
    const flag = (m >> 17) & 15;
    if (!chk && !(flag & F_CAP)) continue;
    const to = (m >> 7) & 127;
    const cap = board[to];
    if (!chk && stand + (cap ? VAL[cap & 7] : 0) + 150 < alpha) continue;
    makeMove(m);
    if (chk && inCheck(side ^ 1)) { unmakeMove(m); continue; } // not a legal evasion
    evasions++;
    const sc = -qsearch(-beta, -alpha, ply + 1);
    unmakeMove(m);
    if (sc >= beta) return beta;
    if (sc > alpha) alpha = sc;
  }
  if (chk && evasions === 0) return -MATE + ply;
  return alpha;
}

function search(depth, alpha, beta, ply, canNull) {
  nodes++;
  if (timeCheck()) return 0;
  if (halfmove >= 100) return 0;
  {
    const lim = Math.min(halfmove, histLen - 2);
    for (let k = histLen - 2; k >= histLen - 2 - lim; k--) if (keyHistA[k] === hashHi && keyHistB[k] === hashLo) return 0;
  }
  const chk = inCheck(side);
  if (chk) depth++;
  if (depth <= 0) return qsearch(alpha, beta, ply);
  const idx = hashLo & (TT_SIZE - 1);
  let ttM = 0;
  if (ttKeyA[idx] === hashHi && ttKeyB[idx] === hashLo) {
    ttM = ttMove[idx];
    if (ply > 0 && ttDepth[idx] >= depth) {
      const s = ttScore[idx], f = ttFlag[idx];
      if (f === 1) return s;
      if (f === 2 && s >= beta) return s;
      if (f === 3 && s <= alpha) return s;
    }
  }
  const base = ply * 96;
  const n = genMoves(ply, false);
  if (n === 0) return chk ? -MATE + ply : 0;
  for (let i = 0; i < n; i++) {
    const m = moveStack[base + i];
    let sc = 0;
    if (m === ttM) sc = 1000000;
    else {
      const flag = (m >> 17) & 15;
      if (flag & F_CAP) { const to = (m >> 7) & 127; sc = 100000 + VAL[board[to] & 7] * 16 - VAL[board[m & 127] & 7]; }
      else if (m === killers[ply * 2]) sc = 90000;
      else if (m === killers[ply * 2 + 1]) sc = 89000;
      else sc = history[(board[m & 127] & 7) * 128 + ((m >> 7) & 127)];
    }
    scoreScratch[base + i] = sc;
  }
  let best = -1, bestScore = -1e9, flag = 3;
  const a0 = alpha;
  for (let i = 0; i < n; i++) {
    let bi = -1, bs = -2e9;
    for (let j = 0; j < n; j++) if (scoreScratch[base + j] > bs) { bs = scoreScratch[base + j]; bi = j; }
    if (bi < 0) break;
    const m = moveStack[base + bi];
    scoreScratch[base + bi] = -2e9;
    const cap = (m >> 17) & F_CAP;
    makeMove(m);
    if (inCheck(side ^ 1)) { unmakeMove(m); scoreScratch[base + bi] = -2e9; continue; }
    let sc;
    if (i === 0) sc = -search(depth - 1, -beta, -alpha, ply + 1, true);
    else {
      let red = 0;
      if (depth >= 3 && !cap && !chk && i >= 3) red = (i >= 6 && depth >= 5) ? 2 : 1;
      if (red) {
        sc = -search(depth - 1 - red, -alpha - 1, -alpha, ply + 1, false);
        if (sc > alpha) sc = -search(depth - 1, -beta, -alpha, ply + 1, true);
      } else sc = -search(depth - 1, -beta, -alpha, ply + 1, true);
    }
    unmakeMove(m);
    if (timeUp) return 0;
    if (sc > bestScore) { bestScore = sc; best = m; }
    if (sc > alpha) {
      alpha = sc; flag = 1;
      if (sc >= beta) {
        if (!cap) killers[ply * 2] = m;
        history[(board[m & 127] & 7) * 128 + ((m >> 7) & 127)] += depth * depth;
        flag = 2;
        break;
      }
    }
  }
  if (best < 0) return chk ? -MATE + ply : 0;
  if (alpha <= a0) flag = 3;
  if (ttKeyA[idx] !== hashHi || ttKeyB[idx] !== hashLo || ttDepth[idx] <= depth) {
    ttKeyA[idx] = hashHi; ttKeyB[idx] = hashLo;
    ttMove[idx] = best; ttScore[idx] = bestScore; ttDepth[idx] = depth; ttFlag[idx] = flag;
  }
  if (canNull && !chk && depth >= 3 && bestScore > 0) {
    const savedEp = epSq;
    if (epSq >= 0) xorHash(zEpA[epSq & 7], zEpB[epSq & 7]);
    epSq = -1; side ^= 1; xorHash(zSideA[0], zSideB[0]); pushKey();
    const sc = -search(depth - 3, -beta, -beta + 1, ply + 1, false);
    histLen--; side ^= 1; xorHash(zSideA[0], zSideB[0]);
    epSq = savedEp; if (epSq >= 0) xorHash(zEpA[epSq & 7], zEpB[epSq & 7]);
    if (sc >= beta) return beta;
  }
  return bestScore;
}

// ---------------------------------------------------------------- root
let rootBest = -1;
function rootSearch(depth, alpha, beta) {
  const n = genMoves(0, false);
  let best = -1, bestScore = -1e9;
  for (let i = 0; i < n; i++) {
    const m = moveStack[i];
    makeMove(m);
    if (inCheck(side ^ 1)) { unmakeMove(m); continue; }
    const sc = -search(depth - 1, -beta, -alpha, 1, true);
    unmakeMove(m);
    if (timeUp) { rootBest = best > 0 ? best : rootBest; return best > 0 ? bestScore : 0; }
    if (sc > bestScore) { bestScore = sc; best = m; }
    if (sc > alpha) alpha = sc;
  }
  rootBest = best;
  return bestScore;
}

function choose(fen, turn) {
  parseFen(fen);
  if (turn === "black") side = 1;
  startTime = performance.now();
  timeUp = false; nodes = 0;
  rootBest = -1;
  let bestScore = 0;
  for (let depth = 1; depth <= 40; depth++) {
    const prev = bestScore;
    let alpha = prev - 30, beta = prev + 30, sc;
    for (;;) {
      sc = rootSearch(depth, alpha, beta);
      if (timeUp) break;
      if (sc <= alpha) { if (sc < -MATE + 1000) break; alpha = prev - 120; continue; }
      if (sc >= beta) { if (sc > MATE - 1000) break; beta = prev + 120; continue; }
      break;
    }
    if (timeUp && depth > 1) break;
    bestScore = sc;
    if (rootBest > 0) { /* keep */ }
    if (Math.abs(bestScore) > MATE - 100) break;
  }
  const m = rootBest > 0 ? rootBest : 0;
  return { from: sqName(m & 127), to: sqName((m >> 7) & 127), promo: (m >> 14) & 7 };
}

// ---------------------------------------------------------------- protocol
function sanKey(san) {
  if (san === "O-O") return "g1||K";
  if (san === "O-O-O") return "c1||K";
  let s = san.replace(/[+#]/g, "");
  let promo = "";
  const eq = s.indexOf("=");
  if (eq >= 0) { promo = s[eq + 1]; s = s.slice(0, eq); }
  s = s.replace("x", "");
  const to = s.slice(-2);
  let piece = "P";
  const first = s[0];
  if (first >= "A" && first <= "Z" && "NBRQK".includes(first)) piece = first;
  return to + "|" + promo + "|" + piece;
}

const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, terminal: false });
process.stdout.on("error", () => {});
rl.on("line", (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type !== "choose") return;
  const res = choose(msg.fen, msg.turn);
  const legal = msg.legal_moves || [];
  const keys = new Set(legal.map(sanKey));
  const pieceOf = res.from;
  const myKey = res.to + "|" + (res.promo ? ["", "", "n", "b", "r", "q"][res.promo] : "") + "|" + pieceLetter(msg.fen, res.from);
  if (keys.has(myKey)) {
    const out = { type: "move", from: res.from, to: res.to };
    if (res.promo) out.promotion = ["", "", "n", "b", "r", "q"][res.promo];
    process.stdout.write(JSON.stringify(out) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "move", san: legal[0] }) + "\n");
  }
});

function pieceLetter(fen, from) {
  const p = fen.split(/\s+/)[0];
  let sq = 112;
  for (const ch of p) {
    if (ch === "/") { sq -= 24; continue; }
    if (ch >= "1" && ch <= "8") { sq += ch.charCodeAt(0) - 48; continue; }
    if (sqName(sq) === from) return ch.toUpperCase();
    sq += 1;
  }
  return "P";
}