#!/usr/bin/env node
// qwen4-ub-iq4_xs-low-js — JS chess engine, JSON-lines protocol.
// 0x88 board, iterative deepening alpha-beta, TT, null-move, LMR,
// quiescence, tapered PST eval. Budget 900 ms/move.
'use strict';

const BUDGET_MS = process.env.BUDGET ? parseInt(process.env.BUDGET, 10) : 300;

// ---------- board ----------
// sq = rank*16 + file, rank 0 = rank 8 (a8 = 0). offboard iff (sq & 0x88) != 0.
const EMPTY = 0, PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const W = 0, B = 1;                 // side colors
const pc = (t, c) => t | (c << 3);  // packed piece
const ptype = p => p & 7;
const pcolor = p => p >> 3;

const KNIGHT_OFF = [-33, -31, -18, -14, 14, 18, 31, 33];
const BISHOP_OFF = [-15, -17, 15, 17];
const ROOK_OFF = [-16, 1, 16, -1];
const KING_OFF = [-17, -16, -15, -1, 1, 15, 16, 17];

// move: from | to<<7 | promo<<14 | flag<<17
const F_CAP = 1 << 17, F_EP = 2 << 17, F_DBL = 4 << 17, F_CK = 8 << 17, F_CQ = 16 << 17;

// ---------- state ----------
const S = {
  board: new Int8Array(128),
  side: W,
  castle: 0,          // bit0 wk, bit1 wq, bit2 bk, bit3 bq
  ep: -1,             // ep target square or -1
  half: 0,
  ply: 0,
};

// ---------- zobrist ----------
let seed = 0x9e3779b9;
function rnd32() {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return seed >>> 0;
}
const Z = {
  piece: new Uint32Array(16 * 128),
  side: rnd32(),
  castle: new Uint32Array(16),
  ep: new Uint32Array(8),
};
for (let i = 0; i < 16 * 128; i++) Z.piece[i] = rnd32();
for (let i = 0; i < 16; i++) Z.castle[i] = rnd32();
for (let i = 0; i < 8; i++) Z.ep[i] = rnd32();

function hash() {
  let h = 0;
  const b = S.board;
  for (let sq = 0; sq < 128; sq++) {
    if ((sq & 0x88) === 0 && b[sq]) h = (h ^ Z.piece[b[sq] * 128 + sq]) >>> 0;
  }
  if (S.side) h = (h ^ Z.side) >>> 0;
  h = (h ^ Z.castle[S.castle]) >>> 0;
  if (S.ep >= 0) h = (h ^ Z.ep[S.ep & 7]) >>> 0;
  return h >>> 0;
}

// ---------- FEN ----------
function parseFen(fen) {
  const parts = fen.trim().split(/\s+/);
  const b = S.board; b.fill(0);
  let sq = 0;
  for (const ch of parts[0]) {
    if (ch === '/') { sq = (sq >> 4) * 16 + 16; continue; }
    if (ch >= 'a') { b[sq] = pc(' pnbrqk'.indexOf(ch), B); sq++; }
    else if (ch >= 'A') { b[sq] = pc(' PNBRQK'.indexOf(ch), W); sq++; }
    else sq += ch - '0';
  }
  S.side = parts[1][0] === 'b' ? B : W;
  S.castle = 0;
  const cs = parts[2] || '-';
  if (cs.includes('K')) S.castle |= 1;
  if (cs.includes('Q')) S.castle |= 2;
  if (cs.includes('k')) S.castle |= 4;
  if (cs.includes('q')) S.castle |= 8;
  S.ep = (parts[3] && parts[3] !== '-') ? sqFromAlg(parts[3]) : -1;
  S.half = parts[4] ? parseInt(parts[4], 10) : 0;
  S.ply = parts[5] ? parseInt(parts[5], 10) : 0;
}
function sqFromAlg(s) {
  return (8 - (s.charCodeAt(1) - 48)) * 16 + (s.charCodeAt(0) - 97);
}
function algFromSq(sq) {
  return 'abcdefgh'[sq & 15] + (8 - (sq >> 4));
}

// ---------- attack detection ----------
function attacked(sq, by) {
  // pawns
  const pawn = pc(PAWN, by);
  if (by === W) {
    if (((sq + 15) & 0x88) === 0 && S.board[sq + 15] === pawn) return true;
    if (((sq + 17) & 0x88) === 0 && S.board[sq + 17] === pawn) return true;
  } else {
    if (((sq - 15) & 0x88) === 0 && S.board[sq - 15] === pawn) return true;
    if (((sq - 17) & 0x88) === 0 && S.board[sq - 17] === pawn) return true;
  }
  // knights
  const kn = pc(KNIGHT, by);
  for (const o of KNIGHT_OFF) {
    const t = sq + o;
    if ((t & 0x88) === 0 && S.board[t] === kn) return true;
  }
  // king
  const kg = pc(KING, by);
  for (const o of KING_OFF) {
    const t = sq + o;
    if ((t & 0x88) === 0 && S.board[t] === kg) return true;
  }
  // sliders
  const bq = pc(BISHOP, by), qq = pc(QUEEN, by);
  for (const o of BISHOP_OFF) {
    let t = sq + o;
    while ((t & 0x88) === 0) {
      const p = S.board[t];
      if (p) { if (p === bq || p === qq) return true; break; }
      t += o;
    }
  }
  const rq = pc(ROOK, by), qq2 = pc(QUEEN, by);
  for (const o of ROOK_OFF) {
    let t = sq + o;
    while ((t & 0x88) === 0) {
      const p = S.board[t];
      if (p) { if (p === rq || p === qq2) return true; break; }
      t += o;
    }
  }
  return false;
}
function kingSq(c) {
  const k = pc(KING, c);
  for (let sq = 0; sq < 128; sq++) {
    if ((sq & 0x88) === 0 && S.board[sq] === k) return sq;
  }
  return -1;
}

// ---------- make / unmake ----------
// undo: {cap, capSq, ep, castle, half}
function make(m) {
  const from = m & 127, to = (m >> 7) & 127, promo = (m >> 14) & 7, fl = m >> 17;
  const b = S.board;
  const u = { cap: 0, capSq: -1, ep: S.ep, castle: S.castle, half: S.half };
  const p = b[from];
  b[from] = 0;
  if (fl & F_EP) {
    const cs = to + (S.side === W ? 16 : -16);
    u.cap = b[cs]; u.capSq = cs; b[cs] = 0;
  } else if (b[to]) {
    u.cap = b[to]; u.capSq = to;
  }
  b[to] = promo ? pc(promo, S.side) : p;
  if (fl & F_CK) { // king-side castle
    const r = S.side === W ? 119 : 7;
    b[r - 2] = b[r]; b[r] = 0;
  } else if (fl & F_CQ) {
    const r = S.side === W ? 112 : 0;
    b[r + 3] = b[r]; b[r] = 0;
  }
  // castling rights
  if (ptype(p) === KING) {
    if (S.side === W) S.castle &= ~3; else S.castle &= ~12;
  }
  if (from === 119 || to === 119) S.castle &= ~1;
  if (from === 112 || to === 112) S.castle &= ~2;
  if (from === 7 || to === 7) S.castle &= ~4;
  if (from === 0 || to === 0) S.castle &= ~8;
  S.ep = (fl & F_DBL) ? (from + (S.side === W ? -16 : 16)) : -1;
  S.half = (ptype(p) === PAWN || u.cap) ? 0 : S.half + 1;
  S.side ^= 1;
  S.ply++;
  return u;
}
function unmake(m, u) {
  const from = m & 127, to = (m >> 7) & 127, promo = (m >> 14) & 7, fl = m >> 17;
  const b = S.board;
  S.side ^= 1; S.ply--;
  const p = promo ? pc(PAWN, S.side) : b[to];
  b[from] = promo ? pc(PAWN, S.side) : b[to];
  b[to] = 0;
  if (u.cap) b[u.capSq] = u.cap;
  if (fl & F_CK) {
    const r = S.side === W ? 119 : 7;
    b[r] = b[r - 2]; b[r - 2] = 0;
  } else if (fl & F_CQ) {
    const r = S.side === W ? 112 : 0;
    b[r] = b[r + 3]; b[r + 3] = 0;
  }
  S.ep = u.ep; S.castle = u.castle; S.half = u.half;
}

// ---------- move generation (pseudo-legal) ----------
const moves = [];
function genMoves(list) {
  list.length = 0;
  const b = S.board, us = S.side, them = us ^ 1;
  for (let sq = 0; sq < 128; sq++) {
    if ((sq & 0x88) !== 0) { sq += 7; continue; }
    const p = b[sq];
    if (!p || pcolor(p) !== us) continue;
    const t = ptype(p);
    if (t === PAWN) {
      const dir = us === W ? -16 : 16;
      const startR = us === W ? 6 : 1;
      const promoR = us === W ? 0 : 7;
      const one = sq + dir;
      if ((one & 0x88) === 0 && !b[one]) {
        if (one >> 4 === promoR) {
          list.push(sq | (one << 7) | (QUEEN << 14));
          list.push(sq | (one << 7) | (ROOK << 14));
          list.push(sq | (one << 7) | (BISHOP << 14));
          list.push(sq | (one << 7) | (KNIGHT << 14));
        } else {
          list.push(sq | (one << 7));
          if (sq >> 4 === startR) {
            const two = sq + dir * 2;
            if (!b[two]) list.push(sq | (two << 7) | F_DBL);
          }
        }
      }
      for (const d of [dir - 1, dir + 1]) {
        const to = sq + d;
        if ((to & 0x88) !== 0) continue;
        const q = b[to];
        if (q && pcolor(q) === them) {
          if (to >> 4 === promoR) {
            list.push(sq | (to << 7) | (QUEEN << 14) | F_CAP);
            list.push(sq | (to << 7) | (ROOK << 14) | F_CAP);
            list.push(sq | (to << 7) | (BISHOP << 14) | F_CAP);
            list.push(sq | (to << 7) | (KNIGHT << 14) | F_CAP);
          } else list.push(sq | (to << 7) | F_CAP);
        } else if (!q && to === S.ep) {
          list.push(sq | (to << 7) | F_EP);
        }
      }
    } else if (t === KNIGHT || t === KING) {
      const offs = t === KNIGHT ? KNIGHT_OFF : KING_OFF;
      for (const o of offs) {
        const to = sq + o;
        if ((to & 0x88) !== 0) continue;
        const q = b[to];
        if (!q) list.push(sq | (to << 7));
        else if (pcolor(q) === them) list.push(sq | (to << 7) | F_CAP);
      }
      if (t === KING) {
        // castling
        const ck = us === W ? 1 : 4, cq = us === W ? 2 : 8;
        const kr = us === W ? 116 : 4;
        if ((S.castle & ck) && !b[kr + 1] && !b[kr + 2] &&
            !attacked(kr, them) && !attacked(kr + 1, them) && !attacked(kr + 2, them))
          list.push(kr | ((kr + 2) << 7) | F_CK);
        if ((S.castle & cq) && !b[kr - 1] && !b[kr - 2] && !b[kr - 3] &&
            !attacked(kr, them) && !attacked(kr - 1, them) && !attacked(kr - 2, them))
          list.push(kr | ((kr - 2) << 7) | F_CQ);
      }
    } else {
      const offs = t === BISHOP ? BISHOP_OFF : t === ROOK ? ROOK_OFF :
        [-15, -17, 15, 17, -16, 1, 16, -1];
      for (const o of offs) {
        let to = sq + o;
        while ((to & 0x88) === 0) {
          const q = b[to];
          if (!q) list.push(sq | (to << 7));
          else { if (pcolor(q) === them) list.push(sq | (to << 7) | F_CAP); break; }
          to += o;
        }
      }
    }
  }
}

// ---------- evaluation ----------
const VAL = [0, 100, 320, 330, 500, 900, 0];
// PSTs, white perspective, index = sq (rank0 = 8th rank)
const PST = {
  pawn: [
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0,
  ],
  knight: [
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50,
  ],
  bishop: [
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20,
  ],
  rook: [
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0,
  ],
  queen: [
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20,
  ],
  kingMid: [
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20,
  ],
  kingEnd: [
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50,
  ],
};
const PST_ARR = [null, PST.pawn, PST.knight, PST.bishop, PST.rook, PST.queen, null];
const P64 = a => ((a >> 4) << 3) | (a & 15);

function evaluate() {
  const b = S.board;
  let matW = 0, matB = 0, phaseW = 0, phaseB = 0;
  let pawnFilesW = new Int8Array(8), pawnFilesB = new Int8Array(8);
  let pawnSqsW = [], pawnSqsB = [];
  let nBishW = 0, nBishB = 0;
  let scoreMid = 0, scoreEnd = 0;
  let wk = -1, bk = -1;

  for (let sq = 0; sq < 128; sq++) {
    if ((sq & 0x88) !== 0) { sq += 7; continue; }
    const p = b[sq];
    if (!p) continue;
    const t = ptype(p), c = pcolor(p);
    const idx = c === W ? sq : (sq ^ 112); // mirror rank for black
    if (t === KING) { if (c === W) wk = sq; else bk = sq; continue; }
    const v = VAL[t];
    if (c === W) { matW += v; phaseW += t === QUEEN ? 4 : t === ROOK ? 2 : t === BISHOP || t === KNIGHT ? 1 : 0; }
    else { matB += v; phaseB += t === QUEEN ? 4 : t === ROOK ? 2 : t === BISHOP || t === KNIGHT ? 1 : 0; }
    if (t === PAWN) {
      if (c === W) { pawnFilesW[sq & 15]++; pawnSqsW.push(sq); }
      else { pawnFilesB[sq & 15]++; pawnSqsB.push(sq); }
      scoreMid += (c === W ? 1 : -1) * PST.pawn[P64(idx)];
      scoreEnd += (c === W ? 1 : -1) * PST.pawn[P64(idx)];
    } else {
      scoreMid += (c === W ? 1 : -1) * PST_ARR[t][P64(idx)];
      scoreEnd += (c === W ? 1 : -1) * PST_ARR[t][P64(idx)];
    }
    if (t === BISHOP) { if (c === W) nBishW++; else nBishB++; }
  }
  // material
  scoreMid += matW - matB;
  scoreEnd += matW - matB;

  // kings
  scoreMid += (wk >= 0 ? PST.kingMid[P64(wk)] : 0) - (bk >= 0 ? PST.kingMid[P64(bk)] : 0);
  scoreEnd += (wk >= 0 ? PST.kingEnd[P64(wk)] : 0) - (bk >= 0 ? PST.kingEnd[P64(bk)] : 0);

  // bishop pair
  if (nBishW >= 2) { scoreMid += 30; scoreEnd += 50; }
  if (nBishB >= 2) { scoreMid -= 30; scoreEnd -= 50; }

  // pawn structure
  for (const sq of pawnSqsW) {
    const f = sq & 15, r = sq >> 4;
    if (pawnFilesW[f] > 1) { scoreMid -= 10; scoreEnd -= 14; }
    const left = f > 0 ? pawnFilesW[f - 1] : 0;
    const right = f < 7 ? pawnFilesW[f + 1] : 0;
    if (!left && !right) { scoreMid -= 12; scoreEnd -= 16; }
    // passed: no black pawns on same/adjacent files ahead (smaller rank index)
    let passed = true;
    for (let df = -1; df <= 1; df++) {
      const ff = f + df;
      if (ff < 0 || ff > 7) continue;
      for (let rr = 0; rr < r; rr++) {
        if (b[rr * 16 + ff] === pc(PAWN, B)) { passed = false; break; }
      }
      if (!passed) break;
    }
    if (passed) {
      const bonus = [0, 5, 10, 18, 30, 50, 80, 0][r === 0 ? 6 : 7 - r];
      scoreMid += bonus; scoreEnd += bonus * 2;
    }
  }
  for (const sq of pawnSqsB) {
    const f = sq & 15, r = sq >> 4;
    if (pawnFilesB[f] > 1) { scoreMid += 10; scoreEnd += 14; }
    const left = f > 0 ? pawnFilesB[f - 1] : 0;
    const right = f < 7 ? pawnFilesB[f + 1] : 0;
    if (!left && !right) { scoreMid += 12; scoreEnd += 16; }
    let passed = true;
    for (let df = -1; df <= 1; df++) {
      const ff = f + df;
      if (ff < 0 || ff > 7) continue;
      for (let rr = 7; rr > r; rr--) {
        if (b[rr * 16 + ff] === pc(PAWN, W)) { passed = false; break; }
      }
      if (!passed) break;
    }
    if (passed) {
      const bonus = [0, 5, 10, 18, 30, 50, 80, 0][r];
      scoreMid -= bonus; scoreEnd -= bonus * 2;
    }
  }

  // rooks on open/semi-open files
  for (let sq = 0; sq < 128; sq++) {
    if ((sq & 0x88) !== 0) { sq += 7; continue; }
    const p = b[sq];
    if (p !== pc(ROOK, W) && p !== pc(ROOK, B)) continue;
    const f = sq & 15;
    const wOn = pawnFilesW[f], bOn = pawnFilesB[f];
    if (pcolor(p) === W) {
      if (!wOn && !bOn) { scoreMid += 15; scoreEnd += 10; }
      else if (!wOn) { scoreMid += 8; scoreEnd += 5; }
    } else {
      if (!wOn && !bOn) { scoreMid -= 15; scoreEnd -= 10; }
      else if (!bOn) { scoreMid -= 8; scoreEnd -= 5; }
    }
  }

  // king pawn shield
  function shield(k, c) {
    if (k < 0) return 0;
    const f = k & 15, r = k >> 4;
    let s = 0;
    const dir = c === W ? -16 : 16;
    for (let df = -1; df <= 1; df++) {
      const ff = f + df;
      if (ff < 0 || ff > 7) continue;
      for (let dr = 1; dr <= 2; dr++) {
        const rr = r + (c === W ? -dr : dr);
        if (rr < 0 || rr > 7) continue;
        const q = b[rr * 16 + ff];
        if (q === pc(PAWN, c)) s += (dr === 1 ? 8 : 4);
      }
    }
    return s;
  }
  scoreMid += shield(wk, W) - shield(bk, B);
  scoreEnd += (shield(wk, W) - shield(bk, B)) >> 1;

  // mobility (knights + bishops + rooks + queens)
  let mobW = 0, mobB = 0;
  for (let sq = 0; sq < 128; sq++) {
    if ((sq & 0x88) !== 0) { sq += 7; continue; }
    const p = b[sq];
    if (!p) continue;
    const t = ptype(p), c = pcolor(p);
    let n = 0;
    if (t === KNIGHT) {
      for (const o of KNIGHT_OFF) {
        const to = sq + o;
        if ((to & 0x88) === 0 && !(b[to] && pcolor(b[to]) === c)) n++;
      }
      n *= 4;
    } else if (t === BISHOP || t === ROOK || t === QUEEN) {
      const offs = t === BISHOP ? BISHOP_OFF : t === ROOK ? ROOK_OFF :
        [-15, -17, 15, 17, -16, 1, 16, -1];
      for (const o of offs) {
        let to = sq + o;
        while ((to & 0x88) === 0) {
          if (b[to]) { if (pcolor(b[to]) !== c) n++; break; }
          n++; to += o;
        }
      }
      n *= t === QUEEN ? 1 : 2;
    }
    if (c === W) mobW += n; else mobB += n;
  }
  scoreMid += (mobW - mobB) >> 2;
  scoreEnd += (mobW - mobB) >> 1;

  // taper
  const phase = Math.min(24, phaseW + phaseB);
  const s = (scoreMid * phase + scoreEnd * (24 - phase)) / 24;
  return (S.side === W ? s : -s) + 10; // tempo
}

// ---------- transposition table ----------
const TT_BITS = 20, TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
const ttKey = new Uint32Array(TT_SIZE);
const ttVal = new Int32Array(TT_SIZE);
const ttDep = new Int8Array(TT_SIZE);
const ttFlg = new Uint8Array(TT_SIZE); // 0 none, 1 exact, 2 lower, 3 upper
const ttMv = new Int32Array(TT_SIZE);
const TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3;

// ---------- search ----------
const MATE = 100000, INF = 1000000;
let nodes = 0, deadline = 0, stopped = false;
const killers = [];   // [ply][2]
for (let i = 0; i < 128; i++) killers.push([0, 0]);
const hist = new Int32Array(128 * 128);
const keyHist = [];   // repetition detection

function now() { return Number(process.hrtime.bigint() / 1000n) / 1000; }

function quiesce(alpha, beta) {
  nodes++;
  if ((nodes & 1023) === 0 && now() > deadline) { stopped = true; }
  if (stopped) return alpha;
  let stand = evaluate();
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  genMoves(moves);
  // captures only, ordered MVV-LVA
  const caps = [];
  for (const m of moves) {
    if (m & (F_CAP | F_EP)) caps.push(m);
  }
  caps.sort((a, b) => {
    const va = ptype(S.board[(a >> 7) & 127]) || (a & (F_EP) ? PAWN : 0);
    const vb = ptype(S.board[(b >> 7) & 127]) || (b & (F_EP) ? PAWN : 0);
    return vb * 16 - va * 16;
  });
  for (const m of caps) {
    const victim = (m & F_EP) ? PAWN : ptype(S.board[(m >> 7) & 127]);
    if (stand + VAL[victim] + 200 < alpha) continue; // delta prune
    const u = make(m);
    const s = -quiesce(-beta, -alpha);
    unmake(m, u);
    if (stopped) return alpha;
    if (s >= beta) return beta;
    if (s > alpha) alpha = s;
  }
  return alpha;
}

function search(depth, alpha, beta, ply, canNull) {
  nodes++;
  if ((nodes & 1023) === 0 && now() > deadline) { stopped = true; }
  if (stopped) return alpha;

  // draw checks
  if (S.half >= 100) return 0;
  for (let i = keyHist.length - 2; i >= 0 && i >= keyHist.length - 8; i -= 2) {
    if (keyHist[i] === curKey) return 0;
  }

  const inCheck = attacked(kingSq(S.side), S.side ^ 1);
  if (inCheck && ply < 60) depth++; // check extension (capped)

  if (depth <= 0) return quiesce(alpha, beta);

  // TT probe
  const idx = curKey & TT_MASK;
  let ttMove = 0;
  if (ttKey[idx] === curKey) {
    ttMove = ttMv[idx];
    if (ttDep[idx] >= depth) {
      const v = ttVal[idx];
      const f = ttFlg[idx];
      if (f === TT_EXACT) return v;
      if (f === TT_LOWER && v >= beta) return v;
      if (f === TT_UPPER && v <= alpha) return v;
    }
  }

  // null move
  if (canNull && !inCheck && depth >= 3 && beta < MATE - 100) {
    const u = { ep: S.ep, castle: S.castle, half: S.half };
    S.ep = -1; S.side ^= 1; S.ply++;
    const s = -search(depth - 3, -beta, -beta + 1, ply + 1, false);
    S.side ^= 1; S.ply--; S.ep = u.ep; S.castle = u.castle; S.half = u.half;
    if (stopped) return alpha;
    if (s >= beta) return beta;
  }

  genMoves(moves);
  // order
  const scored = [];
  for (const m of moves) {
    let s = 0;
    if (m === ttMove) s = 1e6;
    else {
      const to = (m >> 7) & 127;
      if (m & (F_CAP | F_EP)) {
        s = 1e5 + (ptype(S.board[to]) || PAWN) * 16 - ptype(S.board[m & 127]);
      } else if (m === killers[ply][0]) s = 9e5;
      else if (m === killers[ply][1]) s = 8.5e5;
      else s = hist[(m & 127) * 128 + ((m >> 7) & 127)];
    }
    scored.push([s, m]);
  }
  scored.sort((a, b) => b[0] - a[0]);

  let best = -INF, bestM = 0, n = 0;
  const alpha0 = alpha;
  for (const [, m] of scored) {
    n++;
    const u = make(m);
    if (attacked(kingSq(S.side ^ 1), S.side)) { unmake(m, u); continue; }
    keyHist.push(curKey); curKey = hash();
    let s;
    if (n > 3 && depth >= 3 && !inCheck && !(m & (F_CAP | F_EP))) {
      const red = n > 6 && depth > 4 ? 2 : 1;
      s = -search(depth - 1 - red, -alpha - 1, -alpha, ply + 1, true);
      if (s > alpha && !stopped) s = -search(depth - 1, -alpha - 1, -alpha, ply + 1, true);
    } else {
      s = -search(depth - 1, -beta, -alpha, ply + 1, true);
    }
    const key = curKey;
    keyHist.pop(); curKey = key;
    unmake(m, u);
    if (stopped) return alpha;
    if (s > best) { best = s; bestM = m; }
    if (s > alpha) alpha = s;
    if (alpha >= beta) {
      if (!(m & (F_CAP | F_EP))) {
        killers[ply][1] = killers[ply][0]; killers[ply][0] = m;
        hist[(m & 127) * 128 + ((m >> 7) & 127)] += depth * depth;
      }
      break;
    }
  }
  if (bestM === 0) {
    // no legal moves
    return inCheck ? -MATE + ply : 0;
  }
  // TT store
  const fl = best >= beta ? TT_LOWER : (best > alpha0 ? TT_EXACT : TT_UPPER);
  if (ttDep[idx] < depth || ttKey[idx] !== curKey) {
    ttKey[idx] = curKey; ttVal[idx] = best; ttDep[idx] = depth;
    ttFlg[idx] = fl; ttMv[idx] = bestM;
  }
  return best;
}

let curKey = 0;

function chooseMove(fen, legal) {
  parseFen(fen);
  curKey = hash();
  keyHist.length = 0;
  keyHist.push(curKey);
  hist.fill(0);
  for (const k of killers) { k[0] = 0; k[1] = 0; }
  deadline = now() + BUDGET_MS;
  stopped = false;
  genMoves(moves);
  let bestM = moves[0];
  for (let depth = 1; depth <= 64; depth++) {
    genMoves(moves);
    // root ordering: previous best first
    const scored = moves.map(m => [m === bestM ? 1e6 : 0, m]);
    scored.sort((a, b) => b[0] - a[0]);
    let alpha = -INF, beta = INF, localBest = 0, localScore = -INF;
    for (const [, m] of scored) {
      const u = make(m);
      if (attacked(kingSq(S.side ^ 1), S.side)) { unmake(m, u); continue; }
      keyHist.push(curKey); curKey = hash();
      const s = -search(depth - 1, -beta, -alpha, 1, true);
      keyHist.pop(); curKey = hash();
      unmake(m, u);
      if (stopped) break;
      if (s > localScore) { localScore = s; localBest = m; }
      if (s > alpha) alpha = s;
    }
    if (!stopped && localBest) bestM = localBest;
    if (stopped || now() > deadline) break;
  }
  return bestM;
}

// ---------- protocol ----------
function sqAlg(sq) { return algFromSq(sq); }

function handle(req) {
  const fen = req.fen, legal = req.legal_moves;
  if (!legal || !legal.length) { return null; }
  const m = chooseMove(fen, legal);
  const from = sqAlg(m & 127), to = sqAlg((m >> 7) & 127);
  const promo = (m >> 14) & 7;
  const out = { type: 'move', from, to };
  if (promo) out.promotion = 'qrbn'[5 - promo];
  return out;
}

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
    if (req.type === 'gen') {
      parseFen(req.fen);
      genMoves(moves);
      const out = [];
      for (const m of moves) {
        const u = make(m);
        const ok = !attacked(kingSq(S.side ^ 1), S.side);
        unmake(m, u);
        if (ok) out.push(algFromSq(m & 127) + algFromSq((m >> 7) & 127) + ((m >> 14) & 7 ? 'qrbn'[5 - ((m >> 14) & 7)] : ''));
      }
      process.stdout.write(JSON.stringify({ type: 'gen', moves: out }) + '\n');
      continue;
    }
    if (req.type !== 'choose') continue;
    let out;
    try { out = handle(req); } catch (e) { out = null; }
    if (!out) out = { type: 'move', from: 'a1', to: 'a1' }; // unreachable in active games
    process.stdout.write(JSON.stringify(out) + '\n');
  }
});