// claude-opus-5.5-med-ts — TypeScript chess engine (JSON-lines protocol).
// 0x88 board, PVS alpha-beta with TT, null move, LMR, futility/LMP, SEE,
// quiescence, tapered PeSTO-based evaluation with pawn structure, mobility
// and king safety. Written from scratch.

// ---------------------------------------------------------------- constants
const WHITE = 0, BLACK = 1;
const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const FLAG_EP = 1, FLAG_CASTLE = 2, FLAG_DOUBLE = 3;
const MAX_PLY = 128;
const INF = 32700, MATE = 32000, MATE_BOUND = 31000;
const SEE_VAL = [0, 100, 320, 330, 500, 900, 20000, 0];
const PHASE_INC = [0, 0, 1, 1, 2, 4, 0, 0];

const N_DIRS = [33, 31, 18, 14, -33, -31, -18, -14];
const B_DIRS = [15, 17, -15, -17];
const R_DIRS = [1, -1, 16, -16];
const K_DIRS = [1, -1, 16, -16, 15, 17, -15, -17];

const SQ64 = new Int32Array(64);
for (let i = 0; i < 64; i++) SQ64[i] = ((i >> 3) << 4) | (i & 7);

// ---------------------------------------------------------------- PeSTO tables (a8 first)
const MG_VAL = [0, 82, 337, 365, 477, 1025, 0];
const EG_VAL = [0, 94, 281, 297, 512, 936, 0];
const MG_T: number[][] = [[],
  [0,0,0,0,0,0,0,0, 98,134,61,95,68,126,34,-11, -6,7,26,31,65,56,25,-20, -14,13,6,21,23,12,17,-23,
   -27,-2,-5,12,17,6,10,-25, -26,-4,-4,-10,3,3,33,-12, -35,-1,-20,-23,-15,24,38,-22, 0,0,0,0,0,0,0,0],
  [-167,-89,-34,-49,61,-97,-15,-107, -73,-41,72,36,23,62,7,-17, -47,60,37,65,84,129,73,44, -9,17,19,53,37,69,18,22,
   -13,4,16,13,28,19,21,-8, -23,-9,12,10,19,17,25,-16, -29,-53,-12,-3,-1,18,-14,-19, -105,-21,-58,-33,-17,-28,-19,-23],
  [-29,4,-82,-37,-25,-42,7,-8, -26,16,-18,-13,30,59,18,-47, -16,37,43,40,35,50,37,-2, -4,5,19,50,37,37,7,-2,
   -6,13,13,26,34,12,10,4, 0,15,15,15,14,27,18,10, 4,15,16,0,7,21,33,1, -33,-3,-14,-21,-13,-12,-39,-21],
  [32,42,32,51,63,9,31,43, 27,32,58,62,80,67,26,44, -5,19,26,36,17,45,61,16, -24,-11,7,26,24,35,-8,-20,
   -36,-26,-12,-1,9,-7,6,-23, -45,-25,-16,-17,3,0,-5,-33, -44,-16,-20,-9,-1,11,-6,-71, -19,-13,1,17,16,7,-37,-26],
  [-28,0,29,12,59,44,43,45, -24,-39,-5,1,-16,57,28,54, -13,-17,7,8,29,56,47,57, -27,-27,-16,-16,-1,17,-2,1,
   -9,-26,-9,-10,-2,-4,3,-3, -14,2,-11,-2,-5,2,14,5, -35,-8,11,2,8,15,-3,1, -1,-18,-9,10,-15,-25,-31,-50],
  [-65,23,16,-15,-56,-34,2,13, 29,-1,-20,-7,-8,-4,-38,-29, -9,24,2,-16,-20,6,22,-22, -17,-20,-12,-27,-30,-25,-14,-36,
   -49,-1,-27,-39,-46,-44,-33,-51, -14,-14,-22,-46,-44,-30,-15,-27, 1,7,-8,-64,-43,-16,9,8, -15,36,12,-54,8,-28,24,14],
];
const EG_T: number[][] = [[],
  [0,0,0,0,0,0,0,0, 178,173,158,134,147,132,165,187, 94,100,85,67,56,53,82,84, 32,24,13,5,-2,4,17,17,
   13,9,-3,-7,-7,-8,3,-1, 4,7,-6,1,0,-5,-1,-8, 13,8,8,10,13,0,2,-7, 0,0,0,0,0,0,0,0],
  [-58,-38,-13,-28,-31,-27,-63,-99, -25,-8,-25,-2,-9,-25,-24,-52, -24,-20,10,9,-1,-9,-19,-41, -17,3,22,22,22,11,8,-18,
   -18,-6,16,25,16,17,4,-18, -23,-3,-1,15,10,-3,-20,-22, -42,-20,-10,-5,-2,-20,-23,-44, -29,-51,-23,-15,-22,-18,-50,-64],
  [-14,-21,-11,-8,-7,-9,-17,-24, -8,-4,7,-12,-3,-13,-4,-14, 2,-8,0,-1,-2,6,0,4, -3,9,12,9,14,10,3,2,
   -6,3,13,19,7,10,-3,-9, -12,-3,8,10,13,3,-7,-15, -14,-18,-7,-1,4,-9,-15,-27, -23,-9,-23,-5,-9,-16,-5,-17],
  [13,10,18,15,12,12,8,5, 11,13,13,11,-3,3,8,3, 7,7,7,5,4,-3,-5,-3, 4,3,13,1,2,1,-1,2,
   3,5,8,4,-5,-6,-8,-11, -4,0,-5,-1,-7,-12,-8,-16, -6,-6,0,2,-9,-9,-11,-3, -9,2,3,-1,-5,-13,4,-20],
  [-9,22,22,27,27,19,10,20, -17,20,32,41,58,25,30,0, -20,6,9,49,47,35,19,9, 3,22,24,45,57,40,57,36,
   -18,28,19,47,31,34,39,23, -16,-27,15,6,9,17,10,5, -22,-23,-30,-16,-16,-23,-36,-32, -33,-28,-22,-43,-5,-32,-20,-41],
  [-74,-35,-18,-18,-11,15,4,-17, -12,17,14,17,17,38,23,11, 10,17,23,15,20,45,44,13, -8,22,24,27,26,33,26,3,
   -18,-4,21,24,27,23,9,-11, -19,-3,11,21,23,16,7,-9, -27,-11,4,13,14,4,-5,-17, -53,-34,-21,-11,-28,-14,-24,-43],
];

const PST_MG = new Int32Array(16 * 128);
const PST_EG = new Int32Array(16 * 128);
for (let t = 1; t <= 6; t++) {
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const sq = r * 16 + f;
    const wi = (7 - r) * 8 + f, bi = r * 8 + f;
    PST_MG[t * 128 + sq] = MG_VAL[t] + MG_T[t][wi];
    PST_EG[t * 128 + sq] = EG_VAL[t] + EG_T[t][wi];
    PST_MG[(t | 8) * 128 + sq] = MG_VAL[t] + MG_T[t][bi];
    PST_EG[(t | 8) * 128 + sq] = EG_VAL[t] + EG_T[t][bi];
  }
}

// ---------------------------------------------------------------- zobrist
let rngState = 0x9e3779b9 | 0;
function rnd32(): number {
  rngState ^= rngState << 13; rngState ^= rngState >>> 17; rngState ^= rngState << 5;
  return rngState | 0;
}
const Z_LO = new Int32Array(16 * 128), Z_HI = new Int32Array(16 * 128);
for (let i = 0; i < 16 * 128; i++) { Z_LO[i] = rnd32(); Z_HI[i] = rnd32(); }
const ZC_LO = new Int32Array(16), ZC_HI = new Int32Array(16);
for (let i = 0; i < 16; i++) { ZC_LO[i] = rnd32(); ZC_HI[i] = rnd32(); }
const ZE_LO = new Int32Array(128), ZE_HI = new Int32Array(128);
for (let i = 0; i < 128; i++) { ZE_LO[i] = rnd32(); ZE_HI[i] = rnd32(); }
const ZS_LO = rnd32(), ZS_HI = rnd32();

const CASTLE_MASK = new Int32Array(128).fill(15);
CASTLE_MASK[4] = 15 & ~3; CASTLE_MASK[0] = 15 & ~2; CASTLE_MASK[7] = 15 & ~1;
CASTLE_MASK[116] = 15 & ~12; CASTLE_MASK[112] = 15 & ~8; CASTLE_MASK[119] = 15 & ~4;

// ---------------------------------------------------------------- position state
const board = new Int8Array(128);
let side = WHITE, castle = 0, ep = -1, epHash = -1, halfmove = 0;
let hashLo = 0, hashHi = 0, phase = 0;
const kingSq = new Int32Array(2);
const mgS = new Int32Array(2), egS = new Int32Array(2);
const pieceCount = new Int32Array(16);

const HIST_MAX = 1024;
let hply = 0;
const stMove = new Int32Array(HIST_MAX), stCap = new Int32Array(HIST_MAX);
const stCastle = new Int32Array(HIST_MAX), stEp = new Int32Array(HIST_MAX), stEpHash = new Int32Array(HIST_MAX);
const stHalf = new Int32Array(HIST_MAX), stLo = new Int32Array(HIST_MAX), stHi = new Int32Array(HIST_MAX);
const stMg0 = new Int32Array(HIST_MAX), stMg1 = new Int32Array(HIST_MAX);
const stEg0 = new Int32Array(HIST_MAX), stEg1 = new Int32Array(HIST_MAX), stPh = new Int32Array(HIST_MAX);

function addPiece(p: number, sq: number) {
  board[sq] = p;
  const i = p * 128 + sq, c = p >> 3;
  hashLo ^= Z_LO[i]; hashHi ^= Z_HI[i];
  mgS[c] += PST_MG[i]; egS[c] += PST_EG[i];
  phase += PHASE_INC[p & 7];
  pieceCount[p]++;
  if ((p & 7) === KING) kingSq[c] = sq;
}
function removePiece(sq: number) {
  const p = board[sq];
  board[sq] = 0;
  const i = p * 128 + sq, c = p >> 3;
  hashLo ^= Z_LO[i]; hashHi ^= Z_HI[i];
  mgS[c] -= PST_MG[i]; egS[c] -= PST_EG[i];
  phase -= PHASE_INC[p & 7];
  pieceCount[p]--;
}

function isAttacked(sq: number, by: number): boolean {
  // pawns
  if (by === WHITE) {
    let s = sq - 15; if (!(s & 0x88) && board[s] === PAWN) return true;
    s = sq - 17; if (!(s & 0x88) && board[s] === PAWN) return true;
  } else {
    let s = sq + 15; if (!(s & 0x88) && board[s] === (PAWN | 8)) return true;
    s = sq + 17; if (!(s & 0x88) && board[s] === (PAWN | 8)) return true;
  }
  const cb = by << 3;
  const kn = KNIGHT | cb, kg = KING | cb, bi = BISHOP | cb, rk = ROOK | cb, qn = QUEEN | cb;
  for (let i = 0; i < 8; i++) {
    const s = sq + N_DIRS[i];
    if (!(s & 0x88) && board[s] === kn) return true;
  }
  for (let i = 0; i < 8; i++) {
    const s = sq + K_DIRS[i];
    if (!(s & 0x88) && board[s] === kg) return true;
  }
  for (let i = 0; i < 4; i++) {
    const d = B_DIRS[i];
    let s = sq + d;
    while (!(s & 0x88)) {
      const p = board[s];
      if (p) { if (p === bi || p === qn) return true; break; }
      s += d;
    }
  }
  for (let i = 0; i < 4; i++) {
    const d = R_DIRS[i];
    let s = sq + d;
    while (!(s & 0x88)) {
      const p = board[s];
      if (p) { if (p === rk || p === qn) return true; break; }
      s += d;
    }
  }
  return false;
}

function inCheck(): boolean { return isAttacked(kingSq[side], side ^ 1); }

function epCapturable(epSq: number, capturer: number): boolean {
  // is there a pawn of `capturer` that could capture onto epSq?
  if (capturer === WHITE) {
    let s = epSq - 15; if (!(s & 0x88) && board[s] === PAWN) return true;
    s = epSq - 17; if (!(s & 0x88) && board[s] === PAWN) return true;
  } else {
    let s = epSq + 15; if (!(s & 0x88) && board[s] === (PAWN | 8)) return true;
    s = epSq + 17; if (!(s & 0x88) && board[s] === (PAWN | 8)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- moves
// m = from | to<<7 | promo<<14 | flag<<17
function mFrom(m: number) { return m & 127; }
function mTo(m: number) { return (m >> 7) & 127; }
function mPromo(m: number) { return (m >> 14) & 7; }
function mFlag(m: number) { return m >> 17; }
function mk(from: number, to: number, promo: number, flag: number) { return from | (to << 7) | (promo << 14) | (flag << 17); }

function makeMove(m: number): boolean {
  const from = m & 127, to = (m >> 7) & 127, promo = (m >> 14) & 7, flag = m >> 17;
  const us = side;
  const h = hply;
  stMove[h] = m; stCastle[h] = castle; stEp[h] = ep; stEpHash[h] = epHash; stHalf[h] = halfmove;
  stLo[h] = hashLo; stHi[h] = hashHi; stMg0[h] = mgS[0]; stMg1[h] = mgS[1];
  stEg0[h] = egS[0]; stEg1[h] = egS[1]; stPh[h] = phase;

  const p = board[from];
  let cap = 0;
  if (epHash !== -1) { hashLo ^= ZE_LO[epHash]; hashHi ^= ZE_HI[epHash]; epHash = -1; }
  if (flag === FLAG_EP) {
    const cs = us === WHITE ? to - 16 : to + 16;
    cap = board[cs]; removePiece(cs);
  } else if (board[to]) {
    cap = board[to]; removePiece(to);
  }
  removePiece(from);
  addPiece(promo ? (promo | (us << 3)) : p, to);
  if (flag === FLAG_CASTLE) {
    if (to === 6) { removePiece(7); addPiece(ROOK, 5); }
    else if (to === 2) { removePiece(0); addPiece(ROOK, 3); }
    else if (to === 118) { removePiece(119); addPiece(ROOK | 8, 117); }
    else { removePiece(112); addPiece(ROOK | 8, 115); }
  }
  hashLo ^= ZC_LO[castle]; hashHi ^= ZC_HI[castle];
  castle &= CASTLE_MASK[from] & CASTLE_MASK[to];
  hashLo ^= ZC_LO[castle]; hashHi ^= ZC_HI[castle];
  ep = -1;
  if (flag === FLAG_DOUBLE) {
    ep = (from + to) >> 1;
    if (epCapturable(ep, us ^ 1)) { epHash = ep; hashLo ^= ZE_LO[ep]; hashHi ^= ZE_HI[ep]; }
  }
  halfmove = (cap || (p & 7) === PAWN) ? 0 : halfmove + 1;
  side = us ^ 1;
  hashLo ^= ZS_LO; hashHi ^= ZS_HI;
  stCap[h] = cap;
  hply = h + 1;
  if (isAttacked(kingSq[us], side)) { unmakeMove(); return false; }
  return true;
}

function unmakeMove() {
  const h = --hply;
  const m = stMove[h];
  side ^= 1;
  const us = side;
  const from = m & 127, to = (m >> 7) & 127, promo = (m >> 14) & 7, flag = m >> 17;
  const moved = board[to];
  const orig = promo ? (PAWN | (us << 3)) : moved;
  if (promo) { pieceCount[moved]--; pieceCount[orig]++; }
  board[from] = orig; board[to] = 0;
  if ((orig & 7) === KING) kingSq[us] = from;
  if (flag === FLAG_CASTLE) {
    if (to === 6) { board[5] = 0; board[7] = ROOK; }
    else if (to === 2) { board[3] = 0; board[0] = ROOK; }
    else if (to === 118) { board[117] = 0; board[119] = ROOK | 8; }
    else { board[115] = 0; board[112] = ROOK | 8; }
  }
  const cap = stCap[h];
  if (cap) {
    if (flag === FLAG_EP) board[us === WHITE ? to - 16 : to + 16] = cap;
    else board[to] = cap;
    pieceCount[cap]++;
  }
  castle = stCastle[h]; ep = stEp[h]; epHash = stEpHash[h]; halfmove = stHalf[h];
  hashLo = stLo[h]; hashHi = stHi[h]; mgS[0] = stMg0[h]; mgS[1] = stMg1[h];
  egS[0] = stEg0[h]; egS[1] = stEg1[h]; phase = stPh[h];
}

function makeNull() {
  const h = hply;
  stMove[h] = 0; stCastle[h] = castle; stEp[h] = ep; stEpHash[h] = epHash; stHalf[h] = halfmove;
  stLo[h] = hashLo; stHi[h] = hashHi; stCap[h] = 0;
  if (epHash !== -1) { hashLo ^= ZE_LO[epHash]; hashHi ^= ZE_HI[epHash]; epHash = -1; }
  ep = -1;
  halfmove = 0;
  side ^= 1;
  hashLo ^= ZS_LO; hashHi ^= ZS_HI;
  hply = h + 1;
}
function unmakeNull() {
  const h = --hply;
  side ^= 1;
  castle = stCastle[h]; ep = stEp[h]; epHash = stEpHash[h]; halfmove = stHalf[h];
  hashLo = stLo[h]; hashHi = stHi[h];
}

const moveBuf = new Int32Array(256 * (MAX_PLY + 8));
const scoreBuf = new Int32Array(256 * (MAX_PLY + 8));

function genMoves(start: number, capsOnly: boolean): number {
  let n = start;
  const us = side, them = us ^ 1;
  for (let i = 0; i < 64; i++) {
    const sq = SQ64[i];
    const p = board[sq];
    if (!p || (p >> 3) !== us) continue;
    const t = p & 7;
    if (t === PAWN) {
      const fwd = us === WHITE ? 16 : -16;
      const r = sq >> 4;
      const to = sq + fwd;
      const promoting = us === WHITE ? r === 6 : r === 1;
      if (promoting) {
        if (!board[to]) {
          moveBuf[n++] = mk(sq, to, QUEEN, 0);
          if (!capsOnly) { moveBuf[n++] = mk(sq, to, KNIGHT, 0); moveBuf[n++] = mk(sq, to, ROOK, 0); moveBuf[n++] = mk(sq, to, BISHOP, 0); }
        }
        for (let k = -1; k <= 1; k += 2) {
          const t2 = to + k;
          if (t2 & 0x88) continue;
          const q = board[t2];
          if (q && (q >> 3) === them) {
            moveBuf[n++] = mk(sq, t2, QUEEN, 0);
            if (!capsOnly) { moveBuf[n++] = mk(sq, t2, KNIGHT, 0); moveBuf[n++] = mk(sq, t2, ROOK, 0); moveBuf[n++] = mk(sq, t2, BISHOP, 0); }
          }
        }
      } else {
        if (!capsOnly && !board[to]) {
          moveBuf[n++] = mk(sq, to, 0, 0);
          if ((us === WHITE ? r === 1 : r === 6) && !board[to + fwd]) moveBuf[n++] = mk(sq, to + fwd, 0, FLAG_DOUBLE);
        }
        for (let k = -1; k <= 1; k += 2) {
          const t2 = to + k;
          if (t2 & 0x88) continue;
          const q = board[t2];
          if (q && (q >> 3) === them) moveBuf[n++] = mk(sq, t2, 0, 0);
          else if (t2 === ep) moveBuf[n++] = mk(sq, t2, 0, FLAG_EP);
        }
      }
    } else if (t === KNIGHT || t === KING) {
      const dirs = t === KNIGHT ? N_DIRS : K_DIRS;
      for (let k = 0; k < 8; k++) {
        const to = sq + dirs[k];
        if (to & 0x88) continue;
        const q = board[to];
        if (q) { if ((q >> 3) === them) moveBuf[n++] = mk(sq, to, 0, 0); }
        else if (!capsOnly) moveBuf[n++] = mk(sq, to, 0, 0);
      }
      if (t === KING && !capsOnly) {
        if (us === WHITE && sq === 4) {
          if ((castle & 1) && !board[5] && !board[6] && board[7] === ROOK && !isAttacked(4, BLACK) && !isAttacked(5, BLACK)) moveBuf[n++] = mk(4, 6, 0, FLAG_CASTLE);
          if ((castle & 2) && !board[3] && !board[2] && !board[1] && board[0] === ROOK && !isAttacked(4, BLACK) && !isAttacked(3, BLACK)) moveBuf[n++] = mk(4, 2, 0, FLAG_CASTLE);
        } else if (us === BLACK && sq === 116) {
          if ((castle & 4) && !board[117] && !board[118] && board[119] === (ROOK | 8) && !isAttacked(116, WHITE) && !isAttacked(117, WHITE)) moveBuf[n++] = mk(116, 118, 0, FLAG_CASTLE);
          if ((castle & 8) && !board[115] && !board[114] && !board[113] && board[112] === (ROOK | 8) && !isAttacked(116, WHITE) && !isAttacked(115, WHITE)) moveBuf[n++] = mk(116, 114, 0, FLAG_CASTLE);
        }
      }
    } else {
      const dirs = t === BISHOP ? B_DIRS : t === ROOK ? R_DIRS : K_DIRS;
      const nd = dirs.length;
      for (let k = 0; k < nd; k++) {
        const d = dirs[k];
        let to = sq + d;
        while (!(to & 0x88)) {
          const q = board[to];
          if (q) { if ((q >> 3) === them) moveBuf[n++] = mk(sq, to, 0, 0); break; }
          if (!capsOnly) moveBuf[n++] = mk(sq, to, 0, 0);
          to += d;
        }
      }
    }
  }
  return n;
}

// ---------------------------------------------------------------- SEE
const seeGain = new Int32Array(40);
const seeRemoved = new Int32Array(40);
const seeRemovedP = new Int32Array(40);

function leastAttacker(sq: number, c: number): number {
  if (c === WHITE) {
    let s = sq - 15; if (!(s & 0x88) && board[s] === PAWN) return s;
    s = sq - 17; if (!(s & 0x88) && board[s] === PAWN) return s;
  } else {
    let s = sq + 15; if (!(s & 0x88) && board[s] === (PAWN | 8)) return s;
    s = sq + 17; if (!(s & 0x88) && board[s] === (PAWN | 8)) return s;
  }
  const cb = c << 3;
  for (let i = 0; i < 8; i++) { const s = sq + N_DIRS[i]; if (!(s & 0x88) && board[s] === (KNIGHT | cb)) return s; }
  let best = -1, bestV = 99999;
  for (let i = 0; i < 4; i++) {
    const d = B_DIRS[i]; let s = sq + d;
    while (!(s & 0x88)) {
      const p = board[s];
      if (p) {
        if ((p >> 3) === c) { const t = p & 7; if ((t === BISHOP || t === QUEEN) && SEE_VAL[t] < bestV) { bestV = SEE_VAL[t]; best = s; } }
        break;
      }
      s += d;
    }
  }
  if (bestV <= SEE_VAL[BISHOP]) return best;
  for (let i = 0; i < 4; i++) {
    const d = R_DIRS[i]; let s = sq + d;
    while (!(s & 0x88)) {
      const p = board[s];
      if (p) {
        if ((p >> 3) === c) { const t = p & 7; if ((t === ROOK || t === QUEEN) && SEE_VAL[t] < bestV) { bestV = SEE_VAL[t]; best = s; } }
        break;
      }
      s += d;
    }
  }
  if (best >= 0) return best;
  for (let i = 0; i < 8; i++) { const s = sq + K_DIRS[i]; if (!(s & 0x88) && board[s] === (KING | cb)) return s; }
  return -1;
}

function see(m: number): number {
  const from = m & 127, to = (m >> 7) & 127, flag = m >> 17;
  const attacker = board[from];
  let nrem = 0;
  let victimV = flag === FLAG_EP ? SEE_VAL[PAWN] : SEE_VAL[board[to] & 7];
  seeGain[0] = victimV;
  // remove initial attacker
  seeRemoved[nrem] = from; seeRemovedP[nrem++] = attacker; board[from] = 0;
  if (flag === FLAG_EP) { const cs = (attacker >> 3) === WHITE ? to - 16 : to + 16; seeRemoved[nrem] = cs; seeRemovedP[nrem++] = board[cs]; board[cs] = 0; }
  let curV = SEE_VAL[attacker & 7];
  let c = (attacker >> 3) ^ 1;
  let d = 0;
  while (d < 36) {
    const s = leastAttacker(to, c);
    if (s < 0) break;
    d++;
    seeGain[d] = curV - seeGain[d - 1];
    if (Math.max(-seeGain[d - 1], seeGain[d]) < 0) break;
    curV = SEE_VAL[board[s] & 7];
    seeRemoved[nrem] = s; seeRemovedP[nrem++] = board[s]; board[s] = 0;
    c ^= 1;
  }
  while (--d > 0) seeGain[d - 1] = -Math.max(-seeGain[d - 1], seeGain[d]);
  for (let i = nrem - 1; i >= 0; i--) board[seeRemoved[i]] = seeRemovedP[i];
  return seeGain[0];
}

// ---------------------------------------------------------------- evaluation
const PASSED_MG = [0, 0, 5, 10, 20, 35, 60, 0];
const PASSED_EG = [0, 5, 10, 25, 45, 75, 120, 0];
const PASSED_KDIST = [0, 0, 0, 1, 2, 3, 5, 0];
const MOB_MG = [0, 0, 4, 5, 2, 1, 0];
const MOB_EG = [0, 0, 4, 5, 4, 2, 0];
const MOB_BASE = [0, 0, 4, 6, 6, 12, 0];
const KATT_W = [0, 0, 2, 2, 3, 5, 0];

const wPawnCnt = new Int32Array(10), bPawnCnt = new Int32Array(10);
const wPawnMin = new Int32Array(10), wPawnMax = new Int32Array(10);
const bPawnMin = new Int32Array(10), bPawnMax = new Int32Array(10);
const zone = new Int8Array(128); // bit0: white king zone, bit1: black king zone

function cheb(a: number, b: number): number {
  return Math.max(Math.abs((a >> 4) - (b >> 4)), Math.abs((a & 7) - (b & 7)));
}
function centerDist(s: number): number {
  const r = s >> 4, f = s & 7;
  return Math.max(3 - r, r - 4, 0) + Math.max(3 - f, f - 4, 0);
}

function markZone(k: number, bit: number) {
  for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
    const s = k + dr * 16 + df;
    if (!(s & 0x88)) zone[s] |= bit;
  }
}
function clearZone(k: number) {
  for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
    const s = k + dr * 16 + df;
    if (!(s & 0x88)) zone[s] = 0;
  }
}

const EC_BITS = 18, EC_MASK = (1 << EC_BITS) - 1;
const ecKey = new Int32Array(1 << EC_BITS), ecLo = new Int32Array(1 << EC_BITS), ecVal = new Int32Array(1 << EC_BITS);
function evaluate(): number {
  const ei = (hashLo >>> 7) & EC_MASK;
  if (ecKey[ei] === hashHi && ecLo[ei] === hashLo) return ecVal[ei];
  const v = evaluateFull();
  ecKey[ei] = hashHi; ecLo[ei] = hashLo; ecVal[ei] = v;
  return v;
}

function evaluateFull(): number {
  let mg = mgS[0] - mgS[1];
  let eg = egS[0] - egS[1];
  const wk = kingSq[0], bk = kingSq[1];

  // material bookkeeping
  const wN = pieceCount[KNIGHT], wB = pieceCount[BISHOP], wR = pieceCount[ROOK], wQ = pieceCount[QUEEN], wP = pieceCount[PAWN];
  const bN = pieceCount[KNIGHT | 8], bB = pieceCount[BISHOP | 8], bR = pieceCount[ROOK | 8], bQ = pieceCount[QUEEN | 8], bP = pieceCount[PAWN | 8];
  const wNP = wN * 320 + wB * 330 + wR * 500 + wQ * 900;
  const bNP = bN * 320 + bB * 330 + bR * 500 + bQ * 900;

  // insufficient material
  if (wP === 0 && bP === 0) {
    if (wNP <= 330 && bNP <= 330) return 0;
    if (wQ === 0 && bQ === 0 && wR === 0 && bR === 0 && wB === 0 && bB === 0 && wNP <= 640 && bNP === 0) return 0; // KNN v K
    if (wQ === 0 && bQ === 0 && wR === 0 && bR === 0 && wN === 0 && bN === 0 && wB === 0 && bB === 0) return 0;
  }

  if (wB >= 2) { mg += 30; eg += 50; }
  if (bB >= 2) { mg -= 30; eg -= 50; }

  // pawn file info
  for (let f = 0; f < 10; f++) { wPawnCnt[f] = 0; bPawnCnt[f] = 0; wPawnMin[f] = 8; wPawnMax[f] = -1; bPawnMin[f] = 8; bPawnMax[f] = -1; }
  for (let i = 0; i < 64; i++) {
    const sq = SQ64[i]; const p = board[sq];
    if (p === PAWN) { const f = (sq & 7) + 1, r = sq >> 4; wPawnCnt[f]++; if (r < wPawnMin[f]) wPawnMin[f] = r; if (r > wPawnMax[f]) wPawnMax[f] = r; }
    else if (p === (PAWN | 8)) { const f = (sq & 7) + 1, r = sq >> 4; bPawnCnt[f]++; if (r < bPawnMin[f]) bPawnMin[f] = r; if (r > bPawnMax[f]) bPawnMax[f] = r; }
  }

  markZone(wk, 1); markZone(bk, 2);
  let wAttUnits = 0, wAttCnt = 0, bAttUnits = 0, bAttCnt = 0; // attacks ON white king / black king

  for (let i = 0; i < 64; i++) {
    const sq = SQ64[i]; const p = board[sq];
    if (!p) continue;
    const t = p & 7, c = p >> 3;
    const sign = c === WHITE ? 1 : -1;
    const r = sq >> 4, f = sq & 7, fi = f + 1;
    if (t === PAWN) {
      if (c === WHITE) {
        if (wPawnCnt[fi] > 1 && r !== wPawnMax[fi]) { mg -= 10; eg -= 20; }
        if (wPawnCnt[fi - 1] === 0 && wPawnCnt[fi + 1] === 0) { mg -= 10; eg -= 15; }
        if (bPawnMax[fi - 1] <= r && bPawnMax[fi] <= r && bPawnMax[fi + 1] <= r && r >= wPawnMax[fi]) {
          // passed
          const rr = r;
          mg += PASSED_MG[rr]; let e = PASSED_EG[rr];
          const ahead = sq + 16;
          if (board[ahead]) e >>= 1;
          e += (cheb(bk, ahead) * 5 - cheb(wk, ahead) * 2) * PASSED_KDIST[rr];
          if (bNP === 0) {
            const promoSq = 112 + f;
            const dist = 7 - rr;
            if (Math.min(5, dist) < cheb(bk, promoSq) - (side === BLACK ? 1 : 0)) e += 400;
          }
          eg += e;
        }
      } else {
        if (bPawnCnt[fi] > 1 && r !== bPawnMin[fi]) { mg += 10; eg += 20; }
        if (bPawnCnt[fi - 1] === 0 && bPawnCnt[fi + 1] === 0) { mg += 10; eg += 15; }
        if (wPawnMin[fi - 1] >= r && wPawnMin[fi] >= r && wPawnMin[fi + 1] >= r && r <= bPawnMin[fi]) {
          const rr = 7 - r;
          mg -= PASSED_MG[rr]; let e = PASSED_EG[rr];
          const ahead = sq - 16;
          if (board[ahead]) e >>= 1;
          e += (cheb(wk, ahead) * 5 - cheb(bk, ahead) * 2) * PASSED_KDIST[rr];
          if (wNP === 0) {
            const promoSq = f;
            const dist = 7 - rr;
            if (Math.min(5, dist) < cheb(wk, promoSq) - (side === WHITE ? 1 : 0)) e += 400;
          }
          eg -= e;
        }
      }
      continue;
    }
    if (t === KING) continue;
    // mobility & king attacks
    const them = c ^ 1;
    const enemyZoneBit = c === WHITE ? 2 : 1;
    let mob = 0, hits = 0;
    if (t === KNIGHT) {
      for (let k = 0; k < 8; k++) {
        const s = sq + N_DIRS[k];
        if (s & 0x88) continue;
        const q = board[s];
        if (q && (q >> 3) === c) continue;
        if (zone[s] & enemyZoneBit) hits++;
        // exclude squares attacked by enemy pawns
        if (them === BLACK) {
          const a = s + 15, b = s + 17;
          if ((!(a & 0x88) && board[a] === (PAWN | 8)) || (!(b & 0x88) && board[b] === (PAWN | 8))) continue;
        } else {
          const a = s - 15, b = s - 17;
          if ((!(a & 0x88) && board[a] === PAWN) || (!(b & 0x88) && board[b] === PAWN)) continue;
        }
        mob++;
      }
    } else {
      const dirs = t === BISHOP ? B_DIRS : t === ROOK ? R_DIRS : K_DIRS;
      const nd = dirs.length;
      for (let k = 0; k < nd; k++) {
        const d = dirs[k];
        let s = sq + d;
        while (!(s & 0x88)) {
          const q = board[s];
          if (zone[s] & enemyZoneBit) hits++;
          if (q) { if ((q >> 3) !== c) mob++; break; }
          mob++;
          s += d;
        }
      }
      if (t === ROOK) {
        const own = c === WHITE ? wPawnCnt[fi] : bPawnCnt[fi];
        const opp = c === WHITE ? bPawnCnt[fi] : wPawnCnt[fi];
        if (own === 0) {
          if (opp === 0) { mg += 25 * sign; eg += 10 * sign; }
          else { mg += 12 * sign; eg += 5 * sign; }
        }
        // rook on 7th
        if ((c === WHITE && r === 6) || (c === BLACK && r === 1)) { mg += 10 * sign; eg += 20 * sign; }
      }
    }
    mg += sign * MOB_MG[t] * (mob - MOB_BASE[t]);
    eg += sign * MOB_EG[t] * (mob - MOB_BASE[t]);
    if (hits) {
      if (c === WHITE) { bAttUnits += KATT_W[t] * hits; bAttCnt++; }
      else { wAttUnits += KATT_W[t] * hits; wAttCnt++; }
    }
  }
  clearZone(wk); clearZone(bk);

  // king safety (middlegame)
  if (bAttCnt >= 2 && wQ > 0) { const u = Math.min(bAttUnits, 30); mg += (u * u) >> 1; }
  if (wAttCnt >= 2 && bQ > 0) { const u = Math.min(wAttUnits, 30); mg -= (u * u) >> 1; }
  // pawn shield
  mg += shield(wk, WHITE) - shield(bk, BLACK);

  // mop-up for decisive material edges without pawns on the losing side
  if (phase <= 8) {
    const matDiff = (wNP + wP * 100) - (bNP + bP * 100);
    if (matDiff >= 400 && bP === 0 && bNP <= 330) eg += 10 * centerDist(bk) + 4 * (14 - (Math.abs((wk >> 4) - (bk >> 4)) + Math.abs((wk & 7) - (bk & 7))));
    else if (matDiff <= -400 && wP === 0 && wNP <= 330) eg -= 10 * centerDist(wk) + 4 * (14 - (Math.abs((wk >> 4) - (bk >> 4)) + Math.abs((wk & 7) - (bk & 7))));
  }

  const ph = phase > 24 ? 24 : phase;
  let score = ((mg * ph + eg * (24 - ph)) / 24) | 0;

  // drawish scaling
  if (score > 0 && wP === 0 && wNP - bNP <= 350) score = wNP >= 640 && bNP === 0 ? score : score >> 2;
  else if (score < 0 && bP === 0 && bNP - wNP <= 350) score = bNP >= 640 && wNP === 0 ? score : score >> 2;
  // opposite-coloured bishops endgame
  if (wB === 1 && bB === 1 && wNP === 330 && bNP === 330) {
    let wbc = 0, bbc = 0;
    for (let i = 0; i < 64; i++) { const s = SQ64[i]; const p = board[s]; if (p === BISHOP) wbc = ((s >> 4) + (s & 7)) & 1; else if (p === (BISHOP | 8)) bbc = ((s >> 4) + (s & 7)) & 1; }
    if (wbc !== bbc) score = score >> 1;
  }

  score += side === WHITE ? 10 : -10;
  return side === WHITE ? score : -score;
}

function shield(k: number, c: number): number {
  const r = k >> 4, f = k & 7;
  if (c === WHITE ? r > 1 : r < 6) return -10; // king left the back ranks
  let pen = 0;
  const fwd = c === WHITE ? 16 : -16;
  const own = c === WHITE ? PAWN : (PAWN | 8);
  for (let df = -1; df <= 1; df++) {
    const ff = f + df;
    if (ff < 0 || ff > 7) continue;
    const s1 = k + df + fwd, s2 = s1 + fwd;
    if (board[s1] === own) { }
    else if (!(s2 & 0x88) && board[s2] === own) pen -= 10;
    else {
      pen -= 25;
      const cnt = c === WHITE ? wPawnCnt[ff + 1] : bPawnCnt[ff + 1];
      if (cnt === 0) pen -= 15;
    }
  }
  return pen;
}

// ---------------------------------------------------------------- transposition table
const TT_BITS = 22;
const TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1;
const ttKey = new Int32Array(TT_SIZE);
const ttMove = new Int32Array(TT_SIZE);
const ttScore = new Int16Array(TT_SIZE);
const ttEval = new Int16Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE);
const ttFlag = new Uint8Array(TT_SIZE); // low 2 bits: bound, high bits: age
const TT_EXACT = 1, TT_LOWER = 2, TT_UPPER = 3;
let ttAge = 0;

function ttStore(depth: number, flag: number, score: number, move: number, ev: number, ply: number) {
  const i = hashLo & TT_MASK;
  const sameKey = ttKey[i] === hashHi;
  const oldAge = ttFlag[i] >> 2;
  if (!sameKey && oldAge === ttAge && ttDepth[i] > depth + 2 && flag !== TT_EXACT) return;
  if (score > MATE_BOUND) score += ply; else if (score < -MATE_BOUND) score -= ply;
  if (move || !sameKey) ttMove[i] = move;
  ttKey[i] = hashHi;
  ttScore[i] = score;
  ttEval[i] = ev;
  ttDepth[i] = depth;
  ttFlag[i] = flag | (ttAge << 2);
}

// ---------------------------------------------------------------- search state
let nodes = 0, stopped = false, hardDeadline = 0, softDeadline = 0;
const killers = new Int32Array(MAX_PLY * 2);
const history = new Int32Array(16 * 128);
const counterMove = new Int32Array(16 * 128);
const evalStack = new Int32Array(MAX_PLY + 4);
const pvTable = new Int32Array(MAX_PLY * MAX_PLY);
const pvLen = new Int32Array(MAX_PLY);
const LMR = new Int32Array(64 * 64);
for (let d = 1; d < 64; d++) for (let m = 1; m < 64; m++) LMR[d * 64 + m] = Math.floor(0.75 + Math.log(d) * Math.log(m) / 2.25);
let rootBest = 0, rootScore = 0;
let rootHply = 0;
let rootSide = WHITE;
const CONTEMPT = 15;
function drawScore(): number { return side === rootSide ? -CONTEMPT : CONTEMPT; }

function now(): number { return performance.now(); }

function isRepetition(): boolean {
  const lim = Math.max(0, hply - halfmove);
  for (let i = hply - 2; i >= lim; i -= 2) {
    if (stLo[i] === hashLo && stHi[i] === hashHi) return true;
  }
  return false;
}

function hasNonPawn(c: number): boolean {
  const cb = c << 3;
  return pieceCount[KNIGHT | cb] + pieceCount[BISHOP | cb] + pieceCount[ROOK | cb] + pieceCount[QUEEN | cb] > 0;
}

function updateHistory(idx: number, bonus: number) {
  const h = history[idx];
  history[idx] = h + bonus - ((h * Math.abs(bonus)) >> 14);
}

function scoreMoves(start: number, end: number, ttm: number, ply: number, prevMove: number) {
  const k1 = killers[ply * 2], k2 = killers[ply * 2 + 1];
  let cm = 0;
  if (prevMove) { const pt = (prevMove >> 7) & 127; cm = counterMove[board[pt] * 128 + pt]; }
  for (let i = start; i < end; i++) {
    const m = moveBuf[i];
    if (m === ttm) { scoreBuf[i] = 4000000; continue; }
    const to = (m >> 7) & 127, from = m & 127, promo = (m >> 14) & 7;
    const victim = board[to] & 7;
    if (victim || (m >> 17) === FLAG_EP || promo) {
      const vv = promo === QUEEN ? 900 + SEE_VAL[victim] : SEE_VAL[victim || PAWN];
      const av = SEE_VAL[board[from] & 7];
      if (promo && promo !== QUEEN) { scoreBuf[i] = -200000 + promo; continue; }
      if (av <= vv || promo === QUEEN) scoreBuf[i] = 3000000 + vv * 16 - (av >> 4);
      else {
        const s = see(m);
        scoreBuf[i] = s >= 0 ? 3000000 + vv * 16 - (av >> 4) : -100000 + s;
      }
    } else if (m === k1) scoreBuf[i] = 2000000;
    else if (m === k2) scoreBuf[i] = 1900000;
    else if (m === cm) scoreBuf[i] = 1800000;
    else scoreBuf[i] = history[board[from] * 128 + to];
  }
}

function pickMove(i: number, end: number): number {
  let best = i, bs = scoreBuf[i];
  for (let j = i + 1; j < end; j++) if (scoreBuf[j] > bs) { bs = scoreBuf[j]; best = j; }
  if (best !== i) {
    const tm = moveBuf[i]; moveBuf[i] = moveBuf[best]; moveBuf[best] = tm;
    const ts = scoreBuf[i]; scoreBuf[i] = scoreBuf[best]; scoreBuf[best] = ts;
  }
  return moveBuf[i];
}

function checkTime() {
  if ((nodes & 1023) === 0 && now() >= hardDeadline) stopped = true;
}

function qsearch(alpha: number, beta: number, ply: number): number {
  nodes++;
  checkTime();
  if (stopped) return 0;
  pvLen[ply] = ply;
  if (ply >= MAX_PLY - 1) return evaluate();
  if (halfmove >= 100 || isRepetition()) return drawScore();

  const chk = inCheck();
  let best = -INF;
  let standPat = -INF;
  // TT probe
  const ti = hashLo & TT_MASK;
  let ttm = 0;
  if (ttKey[ti] === hashHi) {
    ttm = ttMove[ti];
    let s = ttScore[ti];
    if (s > MATE_BOUND) s -= ply; else if (s < -MATE_BOUND) s += ply;
    const fl = ttFlag[ti] & 3;
    if (fl === TT_EXACT || (fl === TT_LOWER && s >= beta) || (fl === TT_UPPER && s <= alpha)) return s;
  }
  if (!chk) {
    standPat = evaluate();
    if (standPat >= beta) return standPat;
    if (standPat > alpha) alpha = standPat;
    best = standPat;
  }
  const start = ply * 256;
  const end = genMoves(start, !chk);
  scoreMoves(start, end, ttm, ply, 0);
  let legal = 0;
  const origAlpha = alpha;
  let bestMove = 0;
  for (let i = start; i < end; i++) {
    const m = pickMove(i, end);
    if (!chk) {
      if (scoreBuf[i] < 0) continue; // losing captures / underpromotions
      const victim = board[(m >> 7) & 127] & 7;
      const promo = (m >> 14) & 7;
      if (!promo && standPat + SEE_VAL[victim || PAWN] + 200 <= alpha && phase > 4) continue; // delta pruning
    }
    if (!makeMove(m)) continue;
    legal++;
    const score = -qsearch(-beta, -alpha, ply + 1);
    unmakeMove();
    if (stopped) return 0;
    if (score > best) {
      best = score;
      if (score > alpha) {
        alpha = score; bestMove = m;
        if (score >= beta) break;
      }
    }
  }
  if (chk && legal === 0) return -MATE + ply;
  if (best >= beta) ttStore(0, TT_LOWER, best, bestMove, 0, ply);
  else if (best <= origAlpha) ttStore(0, TT_UPPER, best, 0, 0, ply);
  return best;
}

function search(depth: number, alpha: number, beta: number, ply: number, doNull: boolean, excluded: number): number {
  const isPV = beta - alpha > 1;
  const root = ply === 0;
  pvLen[ply] = ply;

  if (!root) {
    if (halfmove >= 100 || isRepetition()) return drawScore();
    // mate distance pruning
    const ma = Math.max(alpha, -MATE + ply), mb = Math.min(beta, MATE - ply - 1);
    if (ma >= mb) return ma;
    alpha = ma; beta = mb;
  }
  if (ply >= MAX_PLY - 2) return evaluate();

  const chk = inCheck();
  if (chk) depth++;
  if (depth <= 0) return qsearch(alpha, beta, ply);

  nodes++;
  checkTime();
  if (stopped) return 0;

  // TT probe
  const ti = hashLo & TT_MASK;
  let ttm = 0, ttHit = false, ttS = 0, ttD = -1, ttFl = 0;
  if (excluded === 0 && ttKey[ti] === hashHi) {
    ttHit = true;
    ttm = ttMove[ti];
    ttS = ttScore[ti];
    if (ttS > MATE_BOUND) ttS -= ply; else if (ttS < -MATE_BOUND) ttS += ply;
    ttD = ttDepth[ti];
    ttFl = ttFlag[ti] & 3;
    if (!isPV && ttD >= depth) {
      if (ttFl === TT_EXACT || (ttFl === TT_LOWER && ttS >= beta) || (ttFl === TT_UPPER && ttS <= alpha)) return ttS;
    }
  }

  let staticEval: number;
  if (chk) staticEval = -INF;
  else {
    staticEval = evaluate();
    if (ttHit && ((ttFl === TT_LOWER && ttS > staticEval) || (ttFl === TT_UPPER && ttS < staticEval) || ttFl === TT_EXACT)) {
      if (Math.abs(ttS) < MATE_BOUND) staticEval = ttS;
    }
  }
  evalStack[ply] = staticEval;
  const improving = !chk && ply >= 2 && staticEval > evalStack[ply - 2];

  if (!isPV && !chk && excluded === 0) {
    // reverse futility pruning
    if (depth <= 7 && staticEval - (improving ? 70 : 90) * depth >= beta && Math.abs(beta) < MATE_BOUND) return staticEval;
    // razoring
    if (depth <= 3 && staticEval + 250 * depth <= alpha) {
      const q = qsearch(alpha, alpha + 1, ply);
      if (q <= alpha) return q;
    }
    // null move
    if (doNull && depth >= 3 && staticEval >= beta && hasNonPawn(side)) {
      const R = 3 + (depth >> 2) + Math.min(3, ((staticEval - beta) / 200) | 0);
      makeNull();
      const s = -search(depth - 1 - R, -beta, -beta + 1, ply + 1, false, 0);
      unmakeNull();
      if (stopped) return 0;
      if (s >= beta) return s > MATE_BOUND ? beta : s;
    }
  }

  // internal iterative reduction
  if (depth >= 4 && !ttm && excluded === 0) depth--;

  const start = ply * 256;
  const end = genMoves(start, false);
  const prevMove = hply > 0 ? stMove[hply - 1] : 0;
  scoreMoves(start, end, ttm, ply, prevMove);

  let best = -INF, bestMove = 0, legal = 0, quietsTried = 0;
  const origAlpha = alpha;
  let nQuiet = 0;
  const quietList = quietScratch[ply];

  for (let i = start; i < end; i++) {
    const m = pickMove(i, end);
    if (m === excluded) continue;
    const from = m & 127, to = (m >> 7) & 127;
    const isCap = board[to] !== 0 || (m >> 17) === FLAG_EP;
    const promo = (m >> 14) & 7;
    const quiet = !isCap && !promo;
    const moverIdx = board[from] * 128 + to;

    // pre-move pruning for late moves
    if (!root && best > -MATE_BOUND && legal > 0) {
      if (quiet) {
        if (!chk && !isPV && depth <= 8 && quietsTried >= (3 + depth * depth) / (improving ? 1 : 2)) continue;
        if (!chk && depth <= 8 && staticEval + 90 + 90 * depth <= alpha && scoreBuf[i] < 1800000) {
          // futility (checks re-tested below)
          if (!makeMove(m)) continue;
          const gives = inCheck();
          unmakeMove();
          if (!gives) continue;
        }
        if (!chk && depth <= 6 && scoreBuf[i] < 1800000 && history[moverIdx] < -1000 * depth) {
          // poor history quiets at shallow depth
          if (see(m) < -50 * depth) continue;
        }
      } else if (depth <= 6 && scoreBuf[i] < 0) {
        if (see(m) < -90 * depth) continue;
      }
    }

    // singular extension
    let ext = 0;
    if (!root && m === ttm && depth >= 8 && excluded === 0 && ttD >= depth - 3 && (ttFl === TT_LOWER || ttFl === TT_EXACT) && Math.abs(ttS) < MATE_BOUND) {
      const sBeta = ttS - 2 * depth;
      const s = search((depth - 1) >> 1, sBeta - 1, sBeta, ply, false, m);
      if (stopped) return 0;
      if (s < sBeta) ext = 1;
      else if (sBeta >= beta) return sBeta; // multi-cut
      // restore move ordering buffers clobbered by the nested search at the same ply
      genRestore(start, end, i, m);
    }

    if (!makeMove(m)) continue;
    legal++;
    if (quiet) { quietsTried++; if (nQuiet < 64) quietList[nQuiet++] = m; }
    const givesCheck = inCheck();

    let score: number;
    const newDepth = depth - 1 + ext;
    if (legal === 1) {
      score = -search(newDepth, -beta, -alpha, ply + 1, true, 0);
    } else {
      let r = 0;
      if (depth >= 3 && legal > (isPV ? 3 : 2) && (quiet || scoreBuf[i] < 0)) {
        r = LMR[Math.min(depth, 63) * 64 + Math.min(legal, 63)];
        if (!isPV) r++;
        if (!improving) r++;
        if (givesCheck || chk) r--;
        if (scoreBuf[i] >= 1800000) r--;
        if (quiet) r -= Math.max(-2, Math.min(2, (history[moverIdx] / 4000) | 0));
        if (r < 0) r = 0;
        if (r > newDepth - 1) r = newDepth - 1;
        if (r < 0) r = 0;
      }
      score = -search(newDepth - r, -alpha - 1, -alpha, ply + 1, true, 0);
      if (r > 0 && score > alpha) score = -search(newDepth, -alpha - 1, -alpha, ply + 1, true, 0);
      if (score > alpha && score < beta) score = -search(newDepth, -beta, -alpha, ply + 1, true, 0);
    }
    unmakeMove();
    if (stopped) return 0;

    if (score > best) {
      best = score;
      if (score > alpha) {
        alpha = score;
        bestMove = m;
        // pv
        pvTable[ply * MAX_PLY + ply] = m;
        for (let j = ply + 1; j < pvLen[ply + 1]; j++) pvTable[ply * MAX_PLY + j] = pvTable[(ply + 1) * MAX_PLY + j];
        pvLen[ply] = Math.max(pvLen[ply + 1], ply + 1);
        if (root) { rootBest = m; rootScore = score; }
        if (score >= beta) {
          if (quiet) {
            if (killers[ply * 2] !== m) { killers[ply * 2 + 1] = killers[ply * 2]; killers[ply * 2] = m; }
            const bonus = Math.min(1600, depth * depth * 16);
            for (let q = 0; q < nQuiet; q++) {
              const qm = quietList[q];
              const qi = board[qm & 127] * 128 + ((qm >> 7) & 127);
              updateHistory(qi, qm === m ? bonus : -bonus);
            }
            if (prevMove) { const pt = (prevMove >> 7) & 127; counterMove[board[pt] * 128 + pt] = m; }
          }
          break;
        }
      }
    }
  }

  if (legal === 0) {
    if (excluded) return alpha;
    return chk ? -MATE + ply : 0;
  }
  if (excluded === 0) {
    const fl = best >= beta ? TT_LOWER : best > origAlpha ? TT_EXACT : TT_UPPER;
    ttStore(depth, fl, best, bestMove, chk ? 0 : staticEval, ply);
  }
  return best;
}

const quietScratch: Int32Array[] = [];
for (let i = 0; i < MAX_PLY + 2; i++) quietScratch.push(new Int32Array(64));

// After a nested (singular) search at the same ply the move-buffer region was
// overwritten. The TT move is always searched first (index `start`), so
// regenerate the list, put the TT move first and re-score the rest.
function genRestore(start: number, _end: number, _i: number, m: number) {
  const n = genMoves(start, false);
  for (let j = start; j < n; j++) if (moveBuf[j] === m) { moveBuf[j] = moveBuf[start]; moveBuf[start] = m; break; }
  scoreMoves(start + 1, n, -1, (start / 256) | 0, hply > 0 ? stMove[hply - 1] : 0);
  scoreBuf[start] = 4000000;
}

// ---------------------------------------------------------------- root / iterative deepening
function searchRoot(budgetMs: number, maxDepth: number, log: boolean): number {
  const t0 = now();
  hardDeadline = t0 + budgetMs;
  softDeadline = t0 + budgetMs * 0.55;
  stopped = false;
  nodes = 0;
  ttAge = (ttAge + 1) & 63;
  killers.fill(0);
  for (let i = 0; i < history.length; i++) history[i] = history[i] >> 1;
  rootHply = hply;
  rootSide = side;

  // legal root moves
  const end = genMoves(0, false);
  const legalMoves: number[] = [];
  for (let i = 0; i < end; i++) { const m = moveBuf[i]; if (makeMove(m)) { unmakeMove(); legalMoves.push(m); } }
  if (legalMoves.length === 0) return 0;
  if (legalMoves.length === 1) return legalMoves[0];

  let bestMove = legalMoves[0];
  let prevScore = 0;
  let stableCount = 0;
  for (let depth = 1; depth <= maxDepth; depth++) {
    rootBest = 0;
    let score: number;
    let window = 20;
    let alpha = -INF, beta = INF;
    if (depth >= 5) { alpha = prevScore - window; beta = prevScore + window; }
    while (true) {
      score = search(depth, alpha, beta, 0, false, 0);
      if (stopped) break;
      if (score <= alpha) { beta = (alpha + beta) >> 1; alpha = Math.max(-INF, score - window); window *= 2; }
      else if (score >= beta) { beta = Math.min(INF, score + window); window *= 2; if (rootBest) bestMove = rootBest; }
      else break;
      if (window > 1000) { alpha = -INF; beta = INF; }
    }
    if (stopped) {
      // a move that improved alpha in the partial iteration is trustworthy
      if (rootBest && rootScore > prevScore - 50) bestMove = rootBest;
      break;
    }
    if (rootBest) {
      if (rootBest === bestMove) stableCount++; else stableCount = 0;
      bestMove = rootBest;
    }
    prevScore = score;
    if (log) {
      const pv: string[] = [];
      for (let j = 0; j < pvLen[0]; j++) pv.push(moveToUci(pvTable[j]));
      process.stderr.write(`depth ${depth} score ${score} nodes ${nodes} time ${(now() - t0).toFixed(0)} pv ${pv.join(" ")}\n`);
    }
    if (Math.abs(score) > MATE_BOUND && depth > 8) break;
    const el = now() - t0;
    let soft = budgetMs * 0.55;
    if (stableCount >= 4) soft = budgetMs * 0.3;
    if (el >= soft) break;
  }
  return bestMove;
}

// ---------------------------------------------------------------- FEN / notation
const FILES = "abcdefgh";
function sqName(sq: number): string { return FILES[sq & 7] + String((sq >> 4) + 1); }
function moveToUci(m: number): string {
  const p = mPromo(m);
  return sqName(mFrom(m)) + sqName(mTo(m)) + (p ? " nbrq"[p - 1] : "");
}
const PIECE_CHARS: Record<string, number> = { P: PAWN, N: KNIGHT, B: BISHOP, R: ROOK, Q: QUEEN, K: KING };

function loadFen(fen: string): number {
  const parts = fen.trim().split(/\s+/);
  board.fill(0); pieceCount.fill(0);
  mgS[0] = mgS[1] = egS[0] = egS[1] = 0; phase = 0; hashLo = 0; hashHi = 0;
  let r = 7, f = 0;
  for (const ch of parts[0]) {
    if (ch === "/") { r--; f = 0; }
    else if (ch >= "1" && ch <= "8") f += ch.charCodeAt(0) - 48;
    else {
      const up = ch.toUpperCase();
      const t = PIECE_CHARS[up];
      if (t) addPiece(t | (ch === up ? 0 : 8), r * 16 + f);
      f++;
    }
  }
  side = (parts[1] || "w") === "b" ? BLACK : WHITE;
  if (side === BLACK) { hashLo ^= ZS_LO; hashHi ^= ZS_HI; }
  castle = 0;
  const cs = parts[2] || "-";
  if (cs.includes("K") && board[4] === KING && board[7] === ROOK) castle |= 1;
  if (cs.includes("Q") && board[4] === KING && board[0] === ROOK) castle |= 2;
  if (cs.includes("k") && board[116] === (KING | 8) && board[119] === (ROOK | 8)) castle |= 4;
  if (cs.includes("q") && board[116] === (KING | 8) && board[112] === (ROOK | 8)) castle |= 8;
  hashLo ^= ZC_LO[castle]; hashHi ^= ZC_HI[castle];
  ep = -1; epHash = -1;
  const es = parts[3] || "-";
  if (es !== "-" && es.length === 2) {
    ep = (es.charCodeAt(1) - 49) * 16 + (es.charCodeAt(0) - 97);
    if (epCapturable(ep, side)) { epHash = ep; hashLo ^= ZE_LO[ep]; hashHi ^= ZE_HI[ep]; }
  }
  const hm = parseInt(parts[4] || "0", 10);
  halfmove = isNaN(hm) ? 0 : hm;
  hply = 0;
  return side;
}

function legalList(): number[] {
  const base = 256 * (MAX_PLY + 2);
  const end = genMoves(base, false);
  const out: number[] = [];
  for (let i = base; i < end; i++) { const m = moveBuf[i]; if (makeMove(m)) { unmakeMove(); out.push(m); } }
  return out;
}

function toSan(m: number, legal: number[]): string {
  const from = mFrom(m), to = mTo(m), promo = mPromo(m), flag = mFlag(m);
  const p = board[from] & 7;
  let s: string;
  if (flag === FLAG_CASTLE) s = (to & 7) === 6 ? "O-O" : "O-O-O";
  else {
    const cap = board[to] !== 0 || flag === FLAG_EP;
    if (p === PAWN) {
      s = cap ? FILES[from & 7] + "x" + sqName(to) : sqName(to);
      if (promo) s += "=" + " NBRQ"[promo];
    } else {
      s = "  NBRQK"[p];
      let sameFile = false, sameRank = false, amb = false;
      for (const o of legal) {
        if (o === m || mTo(o) !== to || mFrom(o) === from || (board[mFrom(o)] & 7) !== p) continue;
        amb = true;
        if ((mFrom(o) & 7) === (from & 7)) sameFile = true;
        if ((mFrom(o) >> 4) === (from >> 4)) sameRank = true;
      }
      if (amb) {
        if (!sameFile) s += FILES[from & 7];
        else if (!sameRank) s += String((from >> 4) + 1);
        else s += sqName(from);
      }
      if (cap) s += "x";
      s += sqName(to);
    }
  }
  return s;
}

// ---------------------------------------------------------------- perft (testing)
function perft(depth: number, ply: number): number {
  if (depth === 0) return 1;
  const start = ply * 256;
  const end = genMoves(start, false);
  let n = 0;
  for (let i = start; i < end; i++) {
    if (!makeMove(moveBuf[i])) continue;
    n += perft(depth - 1, ply + 1);
    unmakeMove();
  }
  return n;
}

// ---------------------------------------------------------------- game-level bookkeeping
// Keep hashes of earlier positions of the current game so the search can see
// repetitions. Histories are cut whenever pawns/material change (irreversible).
let gameLo: number[] = [], gameHi: number[] = [];
let lastPly = -10;
let postLo = 0, postHi = 0, postSig = "";

function signature(): string {
  // pawn placement + piece counts + castling: equal iff the move between could be reversible
  let s = String(castle) + ":";
  for (let i = 0; i < 16; i++) s += pieceCount[i] + ",";
  for (let i = 0; i < 64; i++) { const p = board[SQ64[i]]; if ((p & 7) === PAWN) s += i + (p >> 3) * 64 + ";"; }
  return s;
}

function cpuSeconds(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1e6;
}

const CPU_CAP = 100; // sandbox gives 120 CPU-seconds per process (one game)
const MAX_MOVE_MS = Number(process.env.CHESS_MOVE_MS || 780);

let firstCall = true;
function budgetFor(): number {
  if (firstCall) { firstCall = false; return Math.min(MAX_MOVE_MS, 450); } // process start-up eats into the 1 s limit
  const used = cpuSeconds();
  const remain = CPU_CAP - used;
  let b = Math.min(MAX_MOVE_MS, (remain * 1000) / 30);
  if (b < 30) b = 30;
  return b;
}

interface Req { type: string; fen: string; turn: string; legal_moves: string[]; ply: number; error?: string | null }

function strip(s: string): string { return s.replace(/[+#!?]/g, ""); }

function handle(req: Req): Record<string, string> {
  const legalSan = req.legal_moves || [];
  loadFen(req.fen);
  // fen side may be missing — trust `turn`
  const want = req.turn === "black" ? BLACK : WHITE;
  if (want !== side) { side = want; hashLo ^= ZS_LO; hashHi ^= ZS_HI; }
  const sig = signature();
  const ply = typeof req.ply === "number" ? req.ply : 0;

  if (ply === lastPly + 2 && postSig) {
    if (postSig === sig) { gameLo.push(postLo); gameHi.push(postHi); }
    else { gameLo = []; gameHi = []; }
  } else if (ply !== lastPly) {
    gameLo = []; gameHi = [];
  }
  if (gameLo.length > 600) { gameLo = gameLo.slice(-300); gameHi = gameHi.slice(-300); }

  // install game history below the root
  const n = gameLo.length;
  const curLo = hashLo, curHi = hashHi;
  for (let i = 0; i < n; i++) { stLo[i] = gameLo[i]; stHi[i] = gameHi[i]; stMove[i] = 0; }
  hply = n;
  if (halfmove < n) halfmove = n;

  const legal = legalList();
  const sanOf = new Map<string, number>();
  for (const m of legal) sanOf.set(toSan(m, legal), m);
  const legalSet = new Map<string, string>();
  for (const s of legalSan) legalSet.set(strip(s), s);
  if (legalSet.size && legalSet.size !== sanOf.size) process.stderr.write(`warn: legal mismatch ${legalSet.size} vs ${sanOf.size}\n`);

  let chosen = 0;
  if (!req.error && legal.length) {
    chosen = searchRoot(budgetFor(), 100, !!process.env.CHESS_LOG);
  }
  let out: Record<string, string> | null = null;
  if (chosen) {
    const san = toSan(chosen, legal);
    if (legalSet.has(san)) out = { san: legalSet.get(san)! };
    else if (!legalSet.size) {
      out = { from: sqName(mFrom(chosen)), to: sqName(mTo(chosen)) };
      if (mPromo(chosen)) out.promotion = " nbrq"[mPromo(chosen)];
    }
  }
  if (!out) {
    // fallback: first legal SAN we understand, else first given
    let pick = legalSan[0];
    for (const s of legalSan) if (sanOf.has(strip(s))) { pick = s; break; }
    if (req.error && legalSan.length > 1) {
      // previous answer was rejected: avoid repeating our search choice
      const idx = Math.min(legalSan.length - 1, 1);
      pick = legalSan[idx];
    }
    out = { san: pick };
    for (const [k, m] of sanOf) if (legalSet.get(k) === pick) { chosen = m; break; }
  }

  // record root, and the post-move position for the next call
  hply = 0;
  if (chosen && makeMove(chosen)) {
    const after = signature();
    postLo = hashLo; postHi = hashHi; postSig = after;
    unmakeMove();
    if (after === sig) { gameLo.push(curLo); gameHi.push(curHi); }
    else { gameLo = []; gameHi = []; }
  } else { postSig = ""; }
  lastPly = ply;
  return out;
}

// ---------------------------------------------------------------- main
function main() {
  const args = process.argv.slice(2);
  if (args[0] === "perft") {
    loadFen(args[1] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
    const d = parseInt(args[2] || "4", 10);
    const t0 = now();
    console.log(`perft ${d} = ${perft(d, 0)} (${(now() - t0).toFixed(0)} ms)`);
    return;
  }
  if (args[0] === "bench") {
    const fens = [
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
      "r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4",
      "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
      "2rq1rk1/pp1bppbp/2np1np1/8/3NP3/1BN1BP2/PPPQ2PP/2KR3R b - - 0 1",
      "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
      "r1b2rk1/2q1bppp/p2p1n2/np2p3/3PP3/5N1P/PPBN1PP1/R1BQR1K1 w - - 0 1",
    ];
    const d = parseInt(args[1] || "12", 10);
    let tn = 0; const t0 = now();
    for (const f of fens) {
      loadFen(f); ttKey.fill(0); history.fill(0);
      const m = searchRoot(1e9, d, false);
      tn += nodes;
      console.log(f.split(" ")[0].slice(0, 20), moveToUci(m), nodes);
    }
    const el = now() - t0;
    console.log(`total nodes ${tn} time ${el.toFixed(0)} nps ${(tn / el * 1000).toFixed(0)}`);
    return;
  }
  if (args[0] === "go") {
    loadFen(args[1] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
    const ms = parseInt(args[2] || "1000", 10);
    const m = searchRoot(ms, 100, true);
    console.log("bestmove " + moveToUci(m));
    return;
  }
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req: Req;
      try { req = JSON.parse(line); } catch { process.stderr.write("bad json\n"); continue; }
      if (req.type !== "choose") continue;
      let out: Record<string, string>;
      try { out = handle(req); }
      catch (e) {
        process.stderr.write("error: " + String(e) + "\n");
        out = { san: (req.legal_moves || [""])[0] };
      }
      process.stdout.write(JSON.stringify({ type: "move", ...out }) + "\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

main();
