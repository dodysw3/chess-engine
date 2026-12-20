#!/usr/bin/env node
'use strict';
// qwen4-ub-iq4_xs-high-js — GM-track chess engine, plain JavaScript (node).
// JSON-lines protocol: reads {"type":"choose",...} on stdin, replies
// {"type":"move",from,to[,promotion]} on stdout.

// ---------- config ----------
let BUDGET_MS = 900;
{
  const i = process.argv.indexOf('--budget-ms');
  if (i > 0) BUDGET_MS = Math.max(50, parseInt(process.argv[i + 1], 10) || 900);
}
const MAX_PLY = 64;
const TT_BITS = 22;                 // 4M entries
const TT_SIZE = 1 << TT_BITS;
const MATE = 100000;
const INF = 1000000;

// ---------- pieces ----------
// 1=P 2=N 3=B 4=R 5=Q 6=K ; white +0, black +8
const EMPTY = 0;
const isW = p => p < 8;
const isB = p => p >= 8;
const ptyp = p => p & 7;

// ---------- 0x88 board ----------
const board = new Int8Array(128);
let side = 0;            // 0 white, 1 black
let castle = 0;          // 1 K, 2 Q, 4 k, 8 q
let epSq = -1;           // 0x88 square or -1
let halfmove = 0;
let fullmove = 1;

const sq64 = s => ((s >> 4) << 3) | (s & 7);
const fileOf = s => s & 15;
const rankOf = s => s >> 4;          // 0 = rank 8

// ---------- Zobrist ----------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(0xC0FFEE ^ 0x5EED);
const zLo = new Int32Array(13 * 128 + 16 + 8 + 1);
const zHi = new Int32Array(13 * 128 + 16 + 8 + 1);
for (let i = 0; i < zLo.length; i++) {
  zLo[i] = (rnd() * 4294967296) | 0;
  zHi[i] = (rnd() * 4294967296) | 0;
}
const ZSIDE = 13 * 128;
const ZCAST = ZSIDE + 1;      // 16 slots
const ZEP = ZCAST + 16;       // 8 slots
let hLo = 0, hHi = 0;
function zPiece(p, s) { const i = p * 128 + s; return [zLo[i], zHi[i]]; }
function rehash() {
  hLo = 0; hHi = 0;
  for (let s = 0; s < 128; s++) {
    if ((s & 0x88) === 0 && board[s]) {
      const [a, b] = zPiece(board[s], s);
      hLo ^= a; hHi ^= b;
    }
  }
  if (side) { hLo ^= zLo[ZSIDE]; hHi ^= zHi[ZSIDE]; }
  hLo ^= zLo[ZCAST + castle]; hHi ^= zHi[ZCAST + castle];
  if (epSq >= 0) { const f = fileOf(epSq); hLo ^= zLo[ZEP + f]; hHi ^= zHi[ZEP + f]; }
}

// ---------- TT ----------
const ttKeyLo = new Int32Array(TT_SIZE);
const ttKeyHi = new Int32Array(TT_SIZE);
const ttScore = new Int32Array(TT_SIZE);
const ttMove = new Int32Array(TT_SIZE);
const ttMeta = new Uint8Array(TT_SIZE);   // depth | flag<<7  (flag 0=exact,1=lower,2=upper)

// ---------- moves ----------
// enc: from | to<<7 | promo<<14 | flag<<17 ; flag 1=ep 2=castleK 3=castleQ 4=double
const F_EP = 1, F_CK = 2, F_CQ = 3, F_DBL = 4;
const mFrom = m => m & 127;
const mTo = m => (m >>> 7) & 127;
const mPromo = m => (m >>> 14) & 7;
const mFlag = m => (m >>> 17);

const moveStack = [];       // undo records
const histStack = [];       // position hashes for repetition
let histTop = 0;

function pushUndo(u) { moveStack.push(u); }

function makeMove(m) {
  const f = mFrom(m), t = mTo(m), fl = mFlag(m), pr = mPromo(m);
  const u = { cap: 0, capSq: -1, ep: epSq, castle: castle, half: halfmove, hLo: hLo, hHi: hHi };
  const pc = board[f];
  board[f] = EMPTY;
  if (fl === F_EP) {
    const cs = side === 0 ? t + 16 : t - 16;
    u.cap = board[cs]; u.capSq = cs;
    board[cs] = EMPTY;
    const [a, b] = zPiece(u.cap, cs); hLo ^= a; hHi ^= b;
  } else if (board[t]) {
    u.cap = board[t]; u.capSq = t;
    const [a, b] = zPiece(board[t], t); hLo ^= a; hHi ^= b;
  }
  board[t] = pr ? (side === 0 ? pr : pr + 8) : pc;
  const [a1, b1] = zPiece(pc, f); hLo ^= a1; hHi ^= b1;
  const [a2, b2] = zPiece(board[t], t); hLo ^= a2; hHi ^= b2;
  if (fl === F_CK || fl === F_CQ) {
    const hr = side === 0 ? 119 : 7;        // h-file home square
    const ar = side === 0 ? 112 : 0;        // a-file home square
    if (fl === F_CK) {
      const rp = board[hr + (side === 0 ? 0 : 0)]; // rook at h
      board[hr] = EMPTY; board[hr - 2] = rp;
      const [a, b] = zPiece(rp, hr); hLo ^= a; hHi ^= b;
      const [a2, b2] = zPiece(rp, hr - 2); hLo ^= a2; hHi ^= b2;
    } else {
      const rp = board[ar];
      board[ar] = EMPTY; board[ar + 3] = rp;
      const [a, b] = zPiece(rp, ar); hLo ^= a; hHi ^= b;
      const [a2, b2] = zPiece(rp, ar + 3); hLo ^= a2; hHi ^= b2;
    }
  }
  // castling rights
  const oldC = castle;
  if (pc === 6) castle &= side === 0 ? ~3 : ~12;
  if (f === 119 || t === 119) castle &= ~1;   // h1
  if (f === 112 || t === 112) castle &= ~2;   // a1
  if (f === 7 || t === 7) castle &= ~4;       // h8
  if (f === 0 || t === 0) castle &= ~8;       // a8
  if (oldC !== castle) { hLo ^= zLo[ZCAST + oldC]; hHi ^= zHi[ZCAST + oldC]; hLo ^= zLo[ZCAST + castle]; hHi ^= zHi[ZCAST + castle]; }
  // ep square
  if (epSq >= 0) { const f0 = fileOf(epSq); hLo ^= zLo[ZEP + f0]; hHi ^= zHi[ZEP + f0]; }
  epSq = fl === F_DBL ? (f + t) >> 1 : -1;
  if (epSq >= 0) { const f0 = fileOf(epSq); hLo ^= zLo[ZEP + f0]; hHi ^= zHi[ZEP + f0]; }
  // side
  hLo ^= zLo[ZSIDE]; hHi ^= zHi[ZSIDE];
  side ^= 1;
  halfmove = (u.cap || ptyp(pc) === 1) ? 0 : halfmove + 1;
  if (side === 0) fullmove++;
  pushUndo(u);
  histStack[histTop++] = [hLo, hHi];
}

function unmakeMove(m) {
  histTop--;
  const u = moveStack.pop();
  side ^= 1;
  if (side === 0) fullmove--;
  const f = mFrom(m), t = mTo(m), fl = mFlag(m), pr = mPromo(m);
  const pc = board[t];
  board[f] = pr ? (side === 0 ? 1 : 9) : pc;
  board[t] = u.cap;
  if (u.capSq >= 0) board[u.capSq] = u.cap;
  if (fl === F_CK || fl === F_CQ) {
    const hr = side === 0 ? 119 : 7;
    const ar = side === 0 ? 112 : 0;
    if (fl === F_CK) { board[hr] = board[hr - 2]; board[hr - 2] = EMPTY; }
    else { board[ar] = board[ar + 3]; board[ar + 3] = EMPTY; }
  }
  epSq = u.ep; castle = u.castle; halfmove = u.half;
  hLo = u.hLo; hHi = u.hHi;
}

// ---------- attack detection ----------
const N_OFF = [33, 31, 18, 14, -33, -31, -18, -14];
const B_OFF = [17, 15, -17, -15];
const R_OFF = [16, -16, 1, -1];
const K_OFF = [17, 15, -17, -15, 16, -16, 1, -1];

function attacked(s, byWhite) {
  // pawns
  const pd = byWhite ? 17 : -17; // white pawn at s+pd attacks s? white pawn moves -16; attacks s from s+16±1
  if (board[s + (byWhite ? 15 : -15)] === (byWhite ? 1 : 9)) return true;
  if (board[s + (byWhite ? 17 : -17)] === (byWhite ? 1 : 9)) return true;
  const n = byWhite ? 2 : 10, b = byWhite ? 3 : 11, r = byWhite ? 4 : 12, q = byWhite ? 5 : 13, k = byWhite ? 6 : 14;
  for (let i = 0; i < 8; i++) {
    const o = N_OFF[i];
    if ((s + o) & 0x88) continue;
    if (board[s + o] === n) return true;
  }
  for (let i = 0; i < 8; i++) {
    const o = K_OFF[i];
    if ((s + o) & 0x88) continue;
    if (board[s + o] === k) return true;
  }
  for (let i = 0; i < 4; i++) {
    const o = B_OFF[i];
    let t = s + o;
    while (!(t & 0x88)) {
      const p = board[t];
      if (p) { if (p === b || p === q) return true; break; }
      t += o;
    }
  }
  for (let i = 0; i < 4; i++) {
    const o = R_OFF[i];
    let t = s + o;
    while (!(t & 0x88)) {
      const p = board[t];
      if (p) { if (p === r || p === q) return true; break; }
      t += o;
    }
  }
  return false;
}
const kingSq = w => { const p = w ? 6 : 14; for (let s = 0; s < 128; s++) if ((s & 0x88) === 0 && board[s] === p) return s; return -1; };

// ---------- move generation ----------
function genMoves(out, capsOnly) {
  let n = 0;
  const us = side, them = side ^ 1;
  const up = us === 0 ? 1 : 9;
  for (let s = 0; s < 128; s++) {
    if ((s & 0x88)) continue;
    const p = board[s];
    if (!p || (p < 8) !== (us === 0)) continue;
    const t = ptyp(p);
    if (t === 1) {
      const dir = us === 0 ? -16 : 16;
      const startR = us === 0 ? 6 : 1;
      const promoR = us === 0 ? 0 : 7;
      const f1 = s + dir;
      if (!(f1 & 0x88) && !board[f1]) {
        if (rankOf(f1) === promoR) {
          if (!capsOnly) { out[n++] = s | (f1 << 7) | (5 << 14); out[n++] = s | (f1 << 7) | (4 << 14); out[n++] = s | (f1 << 7) | (3 << 14); out[n++] = s | (f1 << 7) | (2 << 14); }
          else out[n++] = s | (f1 << 7) | (5 << 14);
        } else if (!capsOnly) {
          out[n++] = s | (f1 << 7);
          const f2 = s + dir * 2;
          if (rankOf(s) === startR && !board[f2]) out[n++] = s | (f2 << 7) | (F_DBL << 17);
        }
        if (capsOnly) { /* no quiet pushes */ }
      }
      for (const d of [-1, 1]) {
        const c = s + dir + d;
        if (c & 0x88) continue;
        const q = board[c];
        if (q && (q < 8) !== (us === 0)) {
          if (rankOf(c) === promoR) { out[n++] = s | (c << 7) | (5 << 14); if (!capsOnly) { out[n++] = s | (c << 7) | (4 << 14); out[n++] = s | (c << 7) | (3 << 14); out[n++] = s | (c << 7) | (2 << 14); } }
          else out[n++] = s | (c << 7);
        } else if (c === epSq && !q) {
          out[n++] = s | (c << 7) | (F_EP << 17);
        }
      }
    } else if (t === 2 || t === 6) {
      const offs = t === 2 ? N_OFF : K_OFF;
      const len = t === 2 ? 8 : 8;
      for (let i = 0; i < len; i++) {
        const c = s + offs[i];
        if (c & 0x88) continue;
        const q = board[c];
        if (q && (q < 8) === (us === 0)) continue;
        if (capsOnly && !q) continue;
        out[n++] = s | (c << 7);
      }
      if (t === 6 && !capsOnly) {
        // castling
        if (us === 0) {
          if ((castle & 1) && !board[117] && !board[118] && !attacked(116, 0) && !attacked(117, 0) && !attacked(118, 0)) out[n++] = 116 | (118 << 7) | (F_CK << 17);
          if ((castle & 2) && !board[115] && !board[114] && !board[113] && !attacked(116, 0) && !attacked(115, 0) && !attacked(114, 0)) out[n++] = 116 | (114 << 7) | (F_CQ << 17);
        } else {
          if ((castle & 4) && !board[5] && !board[6] && !attacked(4, 1) && !attacked(5, 1) && !attacked(6, 1)) out[n++] = 4 | (6 << 7) | (F_CK << 17);
          if ((castle & 8) && !board[3] && !board[2] && !board[1] && !attacked(4, 1) && !attacked(3, 1) && !attacked(2, 1)) out[n++] = 4 | (2 << 7) | (F_CQ << 17);
        }
      }
    } else {
      const offs = t === 4 ? R_OFF : t === 3 ? B_OFF : K_OFF;   // rook/queen/bishop rays
      const len = offs.length;
      for (let i = 0; i < len; i++) {
        const o = offs[i];
        let c = s + o;
        while (!(c & 0x88)) {
          const q = board[c];
          if (q) { if ((q < 8) !== (us === 0)) out[n++] = s | (c << 7); break; }
          if (!capsOnly) out[n++] = s | (c << 7);
          c += o;
        }
      }
    }
  }
  return n;
}

// ---------- eval ----------
// PSTs indexed sq64 (0=a8..63=h1), white view; black mirrors via 56^s
const PST_P_M = [0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10, 5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5, 5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0];
const PST_P_E = [0,0,0,0,0,0,0,0, 80,80,80,80,80,80,80,80, 50,50,50,50,50,50,50,50, 25,25,25,25,25,25,25,25, 10,10,10,10,10,10,10,10, 10,10,10,10,10,10,10,10, 20,20,20,20,20,20,20,20, 0,0,0,0,0,0,0,0];
const PST_N_M = [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30, -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30, -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50];
const PST_N_E = [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,5,10,10,5,0,-30, -30,5,10,15,15,10,5,-30, -30,0,10,15,15,10,0,-30, -30,5,10,15,15,10,5,-30, -40,-20,0,0,0,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50];
const PST_B_M = [-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10, -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10, -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20];
const PST_B_E = [-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -10,5,5,5,5,5,5,-10, -10,0,5,5,5,5,0,-10, -10,0,5,5,5,5,0,-10, -10,0,0,0,0,0,0,-10, -20,-10,-10,-10,-10,-10,-10,-20];
const PST_R_M = [0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0];
const PST_R_E = [-5,0,0,-5,-5,-5,0,-5, -25,0,5,10,10,5,0,-25, -25,0,5,10,10,5,0,-25, -25,0,5,10,10,5,0,-25, -25,0,5,10,10,5,0,-25, -25,0,5,10,10,5,0,-25, -25,0,5,10,10,5,0,-25, 0,0,0,0,0,0,0,0];
const PST_Q_M = [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20];
const PST_Q_E = [-30,-20,-20,-20,-20,-20,-20,-30, -20,-10,-10,-10,-10,-10,-10,-20, -20,-10,-10,-10,-10,-10,-10,-20, -20,-10,-10,-10,-10,-10,-10,-20, -10,-10,-10,-10,-10,-10,-10,-10, 0,-10,-10,-10,-10,-10,-10,0, 0,-10,-10,-10,-10,-10,-10,0, 0,0,-20,-20,-20,-20,0,0];
const PST_K_M = [-30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10, 20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20];
const PST_K_E = [-50,-40,-30,-20,-20,-30,-40,-50, -30,-20,-10,0,0,-10,-20,-30, -30,-10,20,30,30,20,-10,-30, -30,-10,30,40,40,30,-10,-30, -30,-10,30,40,40,30,-10,-30, -30,-10,20,30,30,20,-10,-30, -30,-30,0,0,0,0,-30,-30, -50,-30,-30,-30,-30,-30,-30,-50];
const PST_M = [null, PST_P_M, PST_N_M, PST_B_M, PST_R_M, PST_Q_M, PST_K_M];
const PST_E = [null, PST_P_E, PST_N_E, PST_B_E, PST_R_E, PST_Q_E, PST_K_E];
const VAL = [0, 100, 320, 330, 500, 900, 0];
const PHASE_MG = [0, 0, 1, 1, 2, 4, 0];

function evaluate() {
  let mg = 0, eg = 0, phase = 0;
  let wp = 0, bp = 0;             // pawn bitmaps per file (8-bit masks)
  let wPawnFiles = 0, bPawnFiles = 0;
  const wkS = kingSq(0), bkS = kingSq(1);
  const wkF = fileOf(wkS), wkR = rankOf(wkS);
  const bkF = fileOf(bkS), bkR = rankOf(bkS);
  let wBish = 0, bBish = 0;
  // collect pawn files & material
  for (let s = 0; s < 128; s++) {
    if (s & 0x88) continue;
    const p = board[s];
    if (!p) continue;
    const t = ptyp(p);
    if (t === 1) { if (isW(p)) wPawnFiles |= 1 << fileOf(s); else bPawnFiles |= 1 << fileOf(s); }
    if (t === 3) { if (isW(p)) wBish++; else bBish++; }
    phase += PHASE_MG[t];
  }
  phase = Math.min(phase, 24);
  const mgW = 1 - phase / 24, egW = phase / 24;
  let score = 0;
  // pieces
  for (let s = 0; s < 128; s++) {
    if (s & 0x88) continue;
    const p = board[s];
    if (!p) continue;
    const t = ptyp(p);
    const idx = isW(p) ? sq64(s) : ((7 - rankOf(s)) * 8 + fileOf(s));
    const v = VAL[t];
    if (isW(p)) {
      mg += v + PST_M[t][idx]; eg += v + PST_E[t][idx];
    } else {
      mg -= v + PST_M[t][idx]; eg -= v + PST_E[t][idx];
    }
  }
  // pawn structure
  for (let f = 0; f < 8; f++) {
    const wm = (wPawnFiles >> f) & 1, bm = (bPawnFiles >> f) & 1;
    if (wm && !bm) {
      // white passed? check black pawns on adjacent files ahead
      let passed = true;
      for (const g of [f - 1, f, f + 1]) {
        if (g < 0 || g > 7) continue;
        if ((bPawnFiles >> g) & 1) { passed = false; break; }
      }
      if (passed) {
        for (let s = 0; s < 128; s++) {
          if ((s & 0x88) === 0 && board[s] === 1 && fileOf(s) === f) {
            const r = 7 - rankOf(s); // 1..6
            const bonus = [0, 5, 10, 20, 40, 70, 120][r];
            mg += bonus; eg += bonus * 2;
          }
        }
      }
    }
    if (bm && !wm) {
      let passed = true;
      for (const g of [f - 1, f, f + 1]) {
        if (g < 0 || g > 7) continue;
        if ((wPawnFiles >> g) & 1) { passed = false; break; }
      }
      if (passed) {
        for (let s = 0; s < 128; s++) {
          if ((s & 0x88) === 0 && board[s] === 9 && fileOf(s) === f) {
            const r = rankOf(s); // 1..6 from black side
            const bonus = [0, 5, 10, 20, 40, 70, 120][r];
            mg -= bonus; eg -= bonus * 2;
          }
        }
      }
    }
    // doubled / isolated
    if (wm) {
      let cnt = 0;
      for (let s = 0; s < 128; s++) if ((s & 0x88) === 0 && board[s] === 1 && fileOf(s) === f) cnt++;
      if (cnt > 1) mg -= 10 * (cnt - 1), eg -= 15 * (cnt - 1);
      if (!(f > 0 && ((wPawnFiles >> (f - 1)) & 1)) && !(f < 7 && ((wPawnFiles >> (f + 1)) & 1))) mg -= 12, eg -= 18;
    }
    if (bm) {
      let cnt = 0;
      for (let s = 0; s < 128; s++) if ((s & 0x88) === 0 && board[s] === 9 && fileOf(s) === f) cnt++;
      if (cnt > 1) mg += 10 * (cnt - 1), eg += 15 * (cnt - 1);
      if (!(f > 0 && ((bPawnFiles >> (f - 1)) & 1)) && !(f < 7 && ((bPawnFiles >> (f + 1)) & 1))) mg += 12, eg += 18;
    }
  }
  // bishop pair
  if (wBish >= 2) { mg += 30; eg += 45; }
  if (bBish >= 2) { mg -= 30; eg -= 45; }
  // rooks on open/semi-open files, 7th rank
  for (let s = 0; s < 128; s++) {
    if (s & 0x88) continue;
    const p = board[s];
    if (ptyp(p) !== 4) continue;
    const f = fileOf(s);
    if (isW(p)) {
      const wFile = (wPawnFiles >> f) & 1, bFile = (bPawnFiles >> f) & 1;
      if (!wFile && !bFile) { mg += 14; eg += 8; }
      else if (!wFile) { mg += 7; eg += 4; }
      if (rankOf(s) === 1 && bkR === 0) { mg += 12; eg += 10; }
    } else {
      const wFile = (wPawnFiles >> f) & 1, bFile = (bPawnFiles >> f) & 1;
      if (!bFile && !wFile) { mg -= 14; eg -= 8; }
      else if (!bFile) { mg -= 7; eg -= 4; }
      if (rankOf(s) === 6 && wkR === 7) { mg -= 12; eg -= 10; }
    }
  }
  // king pawn shield (midgame only)
  if (mgW > 0.4) {
    for (const [kf, kr, files] of [[wkF, wkR, wPawnFiles], [bkF, bkR, bPawnFiles]]) {
      let shield = 0;
      for (const g of [kf - 1, kf, kf + 1]) {
        if (g < 0 || g > 7) continue;
        if ((files >> g) & 1) {
          // find pawn rank
          for (let s = 0; s < 128; s++) {
            if ((s & 0x88) === 0 && board[s] === (files === wPawnFiles ? 1 : 9) && fileOf(s) === g) {
              const d = Math.abs((files === wPawnFiles ? 6 - rankOf(s) : rankOf(s)) - kr);
              shield += 8 - d * 2;
            }
          }
        }
      }
      const b = Math.max(0, shield - 8);
      if (files === wPawnFiles) mg -= b * 3; else mg += b * 3;
    }
  }
  // king pursuit endgame (lone king vs pawns)
  if (phase <= 4) {
    // count non-king material
    let wMat = 0, bMat = 0;
    for (let s = 0; s < 128; s++) {
      if (s & 0x88) continue;
      const p = board[s];
      if (!p || ptyp(p) === 6) continue;
      if (isW(p)) wMat += VAL[ptyp(p)]; else bMat += VAL[ptyp(p)];
    }
    if (wMat > 0 && bMat === 0) {
      // white winning: push black king away, march pawn
      const dist = Math.abs(wkF - bkF) + Math.abs(wkR - bkR);
      eg += 20 + dist * 6;
    } else if (bMat > 0 && wMat === 0) {
      const dist = Math.abs(wkF - bkF) + Math.abs(wkR - bkR);
      eg -= 20 + dist * 6;
    }
  }
  score = Math.round(mg * mgW + eg * egW);
  return side === 0 ? score : -score;
}

// ---------- search ----------
let nodes = 0;
let deadline = 0;
let stopped = false;
const killers = [];   // [ply][2]
const hist = new Int32Array(128 * 128);
for (let i = 0; i < 128; i++) killers.push([0, 0]);

function timeCheck() {
  if ((nodes & 2047) === 0 && Date.now() > deadline) stopped = true;
  return stopped;
}

function qsearch(alpha, beta, ply) {
  nodes++;
  if (ply > 40) return alpha;
  if (timeCheck()) return alpha;
  let stand = evaluate();
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  const inCheck = attacked(kingSq(side), side === 0 ? 1 : 0);
  const caps = [];
  let n;
  if (inCheck) { n = genMoves(caps, false); }
  else n = genMoves(caps, true);
  // order captures MVV-LVA
  let best = stand;
  for (let i = 0; i < n; i++) {
    const m = caps[i];
    const t = mTo(m);
    const victim = board[t] ? VAL[ptyp(board[t])] : 100;
    const capVal = mFlag(m) === F_EP ? 100 : victim;
    if (!inCheck && stand + capVal + 180 < alpha) continue; // delta prune
    makeMove(m);
    if (inCheck && attacked(kingSq(side), side === 0 ? 1 : 0)) { unmakeMove(m); continue; }
    const s = -qsearch(-beta, -alpha, ply + 1);
    unmakeMove(m);
    if (stopped) return best;
    if (s >= beta) return beta;
    if (s > best) best = s;
  }
  return best;
}

function search(depth, alpha, beta, ply, canNull) {
  nodes++;
  if (ply >= 120) return evaluate();
  if (timeCheck()) return alpha;
  const inCheck = attacked(kingSq(side), side === 0 ? 1 : 0);
  if (inCheck) depth++;
  if (halfmove >= 100) return 0;
  // repetition (same side to move: every 2 plies back)
  for (let i = histTop - 3, c = 0; i >= 0 && c < 8; i -= 2, c++) {
    if (histStack[i][0] === hLo && histStack[i][1] === hHi) return 0;
  }
  if (depth <= 0) return qsearch(alpha, beta, ply);
  const idx = (hLo >>> 0) % TT_SIZE; // use lo
  const ttEntry = ttMeta[idx];
  const ttMoveM = ttMove[idx];
  let ttScoreV = 0, ttFlag = 0, ttDepth = 0;
  if (ttEntry !== 0 || ttKeyLo[idx] === hLo) {
    if (ttKeyLo[idx] === hLo && ttKeyHi[idx] === hHi) {
      ttFlag = ttEntry >> 7; ttDepth = ttEntry & 127; ttScoreV = ttScore[idx];
      if (ttDepth >= depth && !inCheck) {
        if (ttFlag === 0) return ttScoreV;
        if (ttFlag === 1 && ttScoreV >= beta) return ttScoreV;
        if (ttFlag === 2 && ttScoreV <= alpha) return ttScoreV;
      }
    }
  }
  // null move
  if (canNull && !inCheck && depth >= 3 && beta < MATE - 100) {
    const evalV = evaluate();
    if (evalV >= beta) {
      const s = nullMove(depth, alpha, beta, ply);
      if (s >= beta) return beta;
    }
  }
  const moves = [];
  const n = genMoves(moves, false);
  // order
  let bestScore = -INF, bestMove = 0;
  let flag = 2;
  const alphaOrig = alpha;
  const sc = new Array(n);
  for (let i = 0; i < n; i++) sc[i] = 0;
  for (let i = 0; i < n; i++) {
    const m = moves[i];
    if (m === ttMoveM) sc[i] = 1e9;
    else {
      const t = mTo(m);
      if (board[t]) sc[i] = 1e6 + VAL[ptyp(board[t])] * 16 - VAL[ptyp(board[mFrom(m)])];
      else if (mFlag(m) === F_EP) sc[i] = 1e6;
      else if (mPromo(m)) sc[i] = 9e5 + VAL[mPromo(m)];
      else if (killers[ply][0] === m) sc[i] = 8e5;
      else if (killers[ply][1] === m) sc[i] = 7e5;
      else sc[i] = hist[mFrom(m) * 128 + mTo(m)];
    }
  }
  if (process.env.ENGINE_DEBUG && depth === 1) console.error('  loop n=' + n);
  for (let i = 0; i < n; i++) {
    // pick best untried
    let bi = -1;
    for (let j = 0; j < n; j++) if (sc[j] > -1 && (bi === -1 || sc[j] > sc[bi])) bi = j;
    if (bi === -1) break;
    const m = moves[bi];
    const mScore = sc[bi];
    sc[bi] = -1;
    const isCap = board[mTo(m)] || mFlag(m) === F_EP;
    // LMR
    let reduction = 0;
    if (depth >= 3 && !isCap && !inCheck && i > 2 && mScore >= 0) {
      reduction = 1 + (i > 6 ? 1 : 0);
    }
    makeMove(m);
    if (attacked(kingSq(side === 1), side === 0)) { if (process.env.ENGINE_DEBUG && depth === 1) console.error('    filt m=' + m); unmakeMove(m); continue; }
    let s;
    const doNull = !isCap && !inCheck;
    if (reduction > 0) {
      s = -search(depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, doNull);
      if (s > alpha && !stopped) s = -search(depth - 1, -beta, -alpha, ply + 1, doNull);
    } else {
      s = -search(depth - 1, -beta, -alpha, ply + 1, doNull);
    }
    unmakeMove(m);
    if (process.env.ENGINE_DEBUG && depth === 1) console.error('    mv m=' + m + ' s=' + s);
    if (stopped) return bestScore > -INF ? bestScore : alpha;
    if (s > bestScore) { bestScore = s; bestMove = m; }
    if (s > alpha) {
      alpha = s; flag = 0;
      if (s >= beta) {
        flag = 1;
        if (!isCap) { killers[ply][1] = killers[ply][0]; killers[ply][0] = m; }
        hist[mFrom(m) * 128 + mTo(m)] += depth * depth;
        break;
      }
    }
  }
  if (process.env.ENGINE_DEBUG && depth === 1) console.error('  child d1 n=' + n + ' best=' + bestScore);
  if (bestScore <= alphaOrig) flag = 2;
  // store TT
  if (ttKeyLo[idx] !== hLo || ttKeyHi[idx] !== hHi || (ttMeta[idx] & 127) <= depth) {
    ttKeyLo[idx] = hLo; ttKeyHi[idx] = hHi;
    ttScore[idx] = bestScore;
    ttMove[idx] = bestMove;
    ttMeta[idx] = (depth & 127) | (flag << 7);
  }
  return bestScore;
}

function nullMove(depth, alpha, beta, ply) {
  // side to move
  hLo ^= zLo[ZSIDE]; hHi ^= zHi[ZSIDE];
  side ^= 1;
  const s = -search(depth - 1 - 2, -beta, -beta + 1, ply + 1, false);
  side ^= 1;
  hLo ^= zLo[ZSIDE]; hHi ^= zHi[ZSIDE];
  return s;
}

// patch search's null block: rewrite by re-defining search with nullMove
// (JS hoisting: search references nullMove defined below — fine.)

// ---------- FEN ----------
function parseFEN(fen) {
  board.fill(0);
  const parts = fen.split(' ');
  let r = 0, c = 0;
  for (const ch of parts[0]) {
    if (ch === '/') { r++; c = 0; }
    else if (ch >= '0' && ch <= '9') c += +ch;
    else {
      board[r * 16 + c] = ch === ch.toUpperCase() ? ' PNBRQK'.indexOf(ch) : ' pnbrqk'.indexOf(ch) + 8;
      c++;
    }
  }
  side = parts[1][0] === 'b' ? 1 : 0;
  castle = 0;
  if (parts[2].includes('K')) castle |= 1;
  if (parts[2].includes('Q')) castle |= 2;
  if (parts[2].includes('k')) castle |= 4;
  if (parts[2].includes('q')) castle |= 8;
  epSq = parts[3] !== '-' ? (8 - +parts[3][1]) * 16 + (parts[3].charCodeAt(0) - 97) : -1;
  halfmove = parts[4] ? +parts[4] : 0;
  fullmove = parts[5] ? +parts[5] : 1;
  rehash();
}

// ---------- root ----------
function choose(fen) {
  parseFEN(fen);
  nodes = 0; stopped = false;
  hist.fill(0);
  const deadlineNow = Date.now() + BUDGET_MS;
  deadline = deadlineNow;
  const moves = [];
  const n = genMoves(moves, false);
  // filter legal
  const legal = [];
  for (let i = 0; i < n; i++) {
    const m = moves[i];
    makeMove(m);
    const ok = !attacked(kingSq(side === 1), side === 0);
    unmakeMove(m);
    if (ok) legal.push(m);
  }
  if (legal.length === 0) return null;
  if (legal.length === 1) return legal[0];
  let best = legal[0], bestScore = -INF;
  // iterative deepening
  for (let d = 1; d <= MAX_PLY; d++) {
    let alpha = -INF, beta = INF;
    let curBest = 0, curScore = -INF;
    // order: previous best first
    legal.sort((a, b) => (a === best ? -1 : b === best ? 1 : 0));
    for (const m of legal) {
      makeMove(m);
      const s = -search(d - 1, -beta, -alpha, 1, true);
      unmakeMove(m);
      if (stopped) break;
      if (process.env.ENGINE_DEBUG) console.error('  root m=' + m + ' s=' + s);
      if (s > curScore) { curScore = s; curBest = m; }
      if (s > alpha) alpha = s;
    }
    if (process.env.ENGINE_DEBUG) console.error('ID d=' + d + ' score=' + curScore + ' nodes=' + nodes + ' stopped=' + stopped + ' now=' + (Date.now() - deadlineNow));
    if (!stopped && curBest) { best = curBest; bestScore = curScore; }
    if (stopped) break;
    if (Math.abs(bestScore) > MATE - 1000) break;
    if (Date.now() > deadlineNow - 20) break;
  }
  if (process.env.ENGINE_DEBUG) console.error('BEST m=' + best + ' side0=' + (side === 0));
  return best;
}

// ---------- protocol ----------
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    if (req.type !== 'choose') continue;
    const m = choose(req.fen);
    if (!m) { process.stdout.write(JSON.stringify({ type: 'move', san: req.legal_moves[0] }) + '\n'); continue; }
    const out = { type: 'move', from: sqAlgebra(mFrom(m)), to: sqAlgebra(mTo(m)) };
    if (process.env.ENGINE_DEBUG) console.error('DBG', req.fen, req.turn, JSON.stringify(out));
    if (mPromo(m)) out.promotion = 'qbrn'[5 - mPromo(m)];
    process.stdout.write(JSON.stringify(out) + '\n');
  }
});
function sqAlgebra(s) { return 'abcdefgh'[fileOf(s)] + (8 - rankOf(s)); }

process.on('uncaughtException', e => { console.error('CRASH', e && e.stack); process.exit(1); });
// perft debug mode
if (process.argv[2] === '--perft') {
  const d = parseInt(process.argv[3], 10);
  parseFEN(process.argv[4] || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  function perft(d) {
    if (d === 0) return 1;
    const moves = [];
    const n = genMoves(moves, false);
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      const m = moves[i];
      makeMove(m);
      if (!attacked(kingSq(side === 1), side === 0)) cnt += perft(d - 1);
      unmakeMove(m);
    }
    return cnt;
  }
  console.log(perft(d));
}