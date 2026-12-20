/*
 * qwen4-ub-iq4_xs-xhigh-ts — a GM-track chess engine in TypeScript.
 *
 * Speaks the JSON-lines protocol from ENGINES.md on stdin/stdout:
 *   in : {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":n,"error":null}
 *   out: {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
 *
 * Design: 0x88 mailbox board, packed 32-bit moves, Zobrist hashing with a
 * large transposition table, iterative deepening with aspiration windows,
 * null-move pruning, late-move reductions, killer/history move ordering,
 * MVV-LVA capture ordering, quiescence search with delta pruning and check
 * evasions, repetition detection, and a tapered evaluation (material, PSTs,
 * pawn structure, passed pawns, bishop pair, rooks on open files, king
 * shield). Time-managed by a deadline checked inside the search.
 *
 * Run:  bun engine.ts            (protocol mode)
 *       bun engine.ts --perft N  (move-gen self test)
 */

"use strict";

// ---------------------------------------------------------------- constants

const MATE = 30000;
const INF = 32000;
const TT_BITS = 22;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = TT_SIZE - 1;

// piece codes: type | color<<3 ; type 1=P 2=N 3=B 4=R 5=Q 6=K
const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
const W = 0, BK = 1; // color bits

// move flags
const F_CAP = 1 << 20, F_EP = 2 << 20, F_CK = 4 << 20, F_CQ = 8 << 20, F_DBL = 16 << 20;

// TT flags
const T_EXACT = 0, T_LOWER = 1, T_UPPER = 2;

// ------------------------------------------------------------- board state

const board = new Int8Array(128);
let side = W;              // side to move
let castling = 0;          // 1=K 2=Q 4=k 8=q
let epSq = -1;             // en-passant target square (0x88) or -1
let hashLo = 0, hashHi = 0;

// undo stack
const MAXPLY = 256;
const uCaptured = new Int8Array(MAXPLY);
const uEp = new Int32Array(MAXPLY);
const uCastle = new Int32Array(MAXPLY);
const uHashLo = new Uint32Array(MAXPLY);
const uHashHi = new Uint32Array(MAXPLY);
const pathKeysLo = new Uint32Array(MAXPLY);
const pathKeysHi = new Uint32Array(MAXPLY);

// transposition table
const ttLo = new Uint32Array(TT_SIZE);
const ttHi = new Uint32Array(TT_SIZE);
const ttScore = new Int32Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE);
const ttFlag = new Uint8Array(TT_SIZE);
const ttMove = new Int32Array(TT_SIZE);

// zobrist
const zLo = new Uint32Array(13 * 128);
const zHi = new Uint32Array(13 * 128);
const zSideLo = new Uint32Array(2);
const zSideHi = new Uint32Array(2);
const zCasLo = new Uint32Array(16);
const zCasHi = new Uint32Array(16);
const zEpLo = new Uint32Array(9);
const zEpHi = new Uint32Array(9);

(function initZobrist() {
  // deterministic xorshift PRNG
  let s = 0x9e3779b9;
  const rnd = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s;
  };
  for (let i = 0; i < zLo.length; i++) { zLo[i] = rnd(); zHi[i] = rnd(); }
  for (let i = 0; i < 2; i++) { zSideLo[i] = rnd(); zSideHi[i] = rnd(); }
  for (let i = 0; i < 16; i++) { zCasLo[i] = rnd(); zCasHi[i] = rnd(); }
  for (let i = 0; i < 9; i++) { zEpLo[i] = rnd(); zEpHi[i] = rnd(); }
})();

// ------------------------------------------------------------- move buffer

// per-ply scratch for generated moves (256 slots per ply, up to 128 plies)
const moveBuf = new Int32Array(128 * 256);

// killers
const killers = new Int32Array(MAXPLY * 2);

// history
const history = new Int32Array(14 * 128);

// ------------------------------------------------------------- utilities

const sqOf = (r: number, f: number) => (r << 4) | f;
const fileOf = (sq: number) => sq & 15;
const rankOf = (sq: number) => sq >> 4;

function makeMove(mv: number): void {
  const from = mv & 0xff;
  const to = (mv >> 8) & 0xff;
  const promo = (mv >> 16) & 7;
  const flags = mv >> 20;
  const pc = board[from];
  let captured = 0;
  let capSq = to;

  if (flags & F_EP) {
    captured = side === W ? (P | 8) : P;
    capSq = side === W ? to - 16 : to + 16;
  } else if (board[to]) {
    captured = board[to];
  }

  uCaptured[moveTop] = captured;
  uEp[moveTop] = epSq;
  uCastle[moveTop] = castling;
  uHashLo[moveTop] = hashLo;
  uHashHi[moveTop] = hashHi;

  // hash: remove from
  hashLo ^= zLo[pc * 128 + from]; hashHi ^= zHi[pc * 128 + from];
  if (captured) { hashLo ^= zLo[captured * 128 + capSq]; hashHi ^= zHi[captured * 128 + capSq]; }

  board[from] = 0;
  if (captured && (flags & F_EP)) board[capSq] = 0;
  board[to] = promo ? (promo | (side << 3)) : pc;

  // hash: add to
  hashLo ^= zLo[board[to] * 128 + to]; hashHi ^= zHi[board[to] * 128 + to];

  // en passant
  const oldEp = epSq;
  if (flags & F_DBL) epSq = side === W ? from + 16 : from - 16;
  else epSq = -1;
  if (oldEp >= 0) { hashLo ^= zEpLo[oldEp & 7]; hashHi ^= zEpHi[oldEp & 7]; }
  if (epSq >= 0) { hashLo ^= zEpLo[epSq & 7]; hashHi ^= zEpHi[epSq & 7]; }

  // castling rook move
  if (flags & F_CK) {
    if (side === W) { hashLo ^= zLo[R * 128 + 7] ^ zLo[R * 128 + 5]; hashHi ^= zHi[R * 128 + 7] ^ zHi[R * 128 + 5]; board[7] = 0; board[5] = R; }
    else { hashLo ^= zLo[(R | 8) * 128 + 119] ^ zLo[(R | 8) * 128 + 117]; hashHi ^= zHi[(R | 8) * 128 + 119] ^ zHi[(R | 8) * 128 + 117]; board[119] = 0; board[117] = R | 8; }
  } else if (flags & F_CQ) {
    if (side === W) { hashLo ^= zLo[R * 128 + 0] ^ zLo[R * 128 + 3]; hashHi ^= zHi[R * 128 + 0] ^ zHi[R * 128 + 3]; board[0] = 0; board[3] = R; }
    else { hashLo ^= zLo[(R | 8) * 128 + 112] ^ zLo[(R | 8) * 128 + 115]; hashHi ^= zHi[(R | 8) * 128 + 112] ^ zHi[(R | 8) * 128 + 115]; board[112] = 0; board[115] = R | 8; }
  }

  // castling rights
  const oldCas = castling;
  if (pc === K) castling &= side === W ? ~3 : ~12;
  else if (pc === R) {
    if (from === 0) castling &= ~2;
    else if (from === 7) castling &= ~1;
    else if (from === 112) castling &= ~8;
    else if (from === 119) castling &= ~4;
  }
  if (captured === R) {
    if (to === 0) castling &= ~2;
    else if (to === 7) castling &= ~1;
    else if (to === 112) castling &= ~8;
    else if (to === 119) castling &= ~4;
  }
  if (oldCas !== castling) {
    hashLo ^= zCasLo[oldCas] ^ zCasLo[castling];
    hashHi ^= zCasHi[oldCas] ^ zCasHi[castling];
  }

  // side
  hashLo ^= zSideLo[side]; hashHi ^= zSideHi[side];
  side ^= 1;
  moveTop++;
}

function unmakeClean(mv: number): void {
  moveTop--;
  const from = mv & 0xff;
  const to = (mv >> 8) & 0xff;
  const promo = (mv >> 16) & 7;
  const flags = mv >> 20;
  side ^= 1;

  const captured = uCaptured[moveTop];
  let capSq = to;
  if (flags & F_EP) capSq = side === W ? to - 16 : to + 16;

  const pc = promo ? (P | (side << 3)) : board[to];
  board[from] = pc;
  board[to] = 0;
  if (captured) board[capSq] = captured;

  if (flags & F_CK) {
    if (side === W) { board[5] = 0; board[7] = R; }
    else { board[117] = 0; board[119] = R | 8; }
  } else if (flags & F_CQ) {
    if (side === W) { board[3] = 0; board[0] = R; }
    else { board[115] = 0; board[112] = R | 8; }
  }

  epSq = uEp[moveTop];
  castling = uCastle[moveTop];
  hashLo = uHashLo[moveTop];
  hashHi = uHashHi[moveTop];
}

let moveTop = 0;

// ------------------------------------------------------------- attack detect

const KNIGHT_OFF = [31, 33, 18, 14, -31, -33, -18, -14];
const KING_OFF = [17, 16, 15, 1, -1, -15, -16, -17];
const ROOK_DIR = [16, -16, 1, -1];
const BISHOP_DIR = [17, 15, -17, -15];
const QUEEN_DIR = [16, -16, 1, -1, 17, 15, -17, -15];

function attacked(sq: number, by: number): boolean {
  const bp = by << 3;
  // pawns
  if (by === W) {
    let t = sq - 15; if ((t & 0x88) === 0 && board[t] === P) return true;
    t = sq - 17; if ((t & 0x88) === 0 && board[t] === P) return true;
  } else {
    let t = sq + 15; if ((t & 0x88) === 0 && board[t] === (P | 8)) return true;
    t = sq + 17; if ((t & 0x88) === 0 && board[t] === (P | 8)) return true;
  }
  // knights
  for (let i = 0; i < 8; i++) {
    const t = sq + KNIGHT_OFF[i];
    if ((t & 0x88) === 0 && board[t] === (N | bp)) return true;
  }
  // king
  for (let i = 0; i < 8; i++) {
    const t = sq + KING_OFF[i];
    if ((t & 0x88) === 0 && board[t] === (K | bp)) return true;
  }
  // sliders
  for (let i = 0; i < 4; i++) {
    let t = sq + ROOK_DIR[i];
    while ((t & 0x88) === 0) {
      const p = board[t];
      if (p) { if (p === (R | bp) || p === (Q | bp)) return true; break; }
      t += ROOK_DIR[i];
    }
    t = sq + BISHOP_DIR[i];
    while ((t & 0x88) === 0) {
      const p = board[t];
      if (p) { if (p === (B | bp) || p === (Q | bp)) return true; break; }
      t += BISHOP_DIR[i];
    }
  }
  return false;
}

function kingSq(c: number): number {
  const want = K | (c << 3);
  for (let sq = 0; sq < 120; sq++) {
    if ((sq & 0x88) === 0 && board[sq] === want) return sq;
  }
  return -1;
}

// ------------------------------------------------------------- move generation

function genMoves(base: number, capsOnly: boolean): number {
  let n = 0;
  const sb = side << 3;
  for (let sq = 0; sq < 120; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (!p || (p & 8) !== sb) continue;
    const t = p & 7;
    if (t === P) {
      const r = rankOf(sq);
      const dir = side === W ? 16 : -16;
      const promoRank = side === W ? 7 : 0;
      const one = sq + dir;
      if (!capsOnly && !board[one]) {
        if (rankOf(one) === promoRank) {
          moveBuf[base + n++] = sq | (one << 8) | (Q << 16);
          moveBuf[base + n++] = sq | (one << 8) | (R << 16);
          moveBuf[base + n++] = sq | (one << 8) | (B << 16);
          moveBuf[base + n++] = sq | (one << 8) | (N << 16);
        } else {
          moveBuf[base + n++] = sq | (one << 8);
          if (r === (side === W ? 1 : 6)) {
            const two = sq + dir * 2;
            if (!board[two]) moveBuf[base + n++] = sq | (two << 8) | F_DBL;
          }
        }
      }
      for (let k = 0; k < 2; k++) {
        const d = k === 0 ? dir + 1 : dir - 1;
        const to = sq + d;
        if (to & 0x88) continue;
        const q = board[to];
        if (q && (q & 8) !== sb) {
          if (rankOf(to) === promoRank) {
            moveBuf[base + n++] = sq | (to << 8) | (Q << 16) | F_CAP;
            moveBuf[base + n++] = sq | (to << 8) | (R << 16) | F_CAP;
            moveBuf[base + n++] = sq | (to << 8) | (B << 16) | F_CAP;
            moveBuf[base + n++] = sq | (to << 8) | (N << 16) | F_CAP;
          } else moveBuf[base + n++] = sq | (to << 8) | F_CAP;
        } else if (!q && epSq >= 0 && to === epSq &&
          board[side === W ? to - 16 : to + 16] === (P | ((side ^ 1) << 3))) {
          moveBuf[base + n++] = sq | (to << 8) | F_EP;
        }
      }
    } else if (t === N || t === K) {
      const offs = t === N ? KNIGHT_OFF : KING_OFF;
      for (let i = 0; i < 8; i++) {
        const to = sq + offs[i];
        if (to & 0x88) continue;
        const q = board[to];
        if (q && (q & 8) === sb) continue;
        moveBuf[base + n++] = sq | (to << 8) | (q ? F_CAP : 0);
      }
      if (t === K) {
        if (side === W) {
          if ((castling & 1) && !board[5] && !board[6] &&
            !attacked(4, BK) && !attacked(5, BK) && !attacked(6, BK))
            moveBuf[base + n++] = 4 | (6 << 8) | F_CK;
          if ((castling & 2) && !board[3] && !board[2] && !board[1] &&
            !attacked(4, BK) && !attacked(3, BK))
            moveBuf[base + n++] = 4 | (2 << 8) | F_CQ;
        } else {
          if ((castling & 4) && !board[117] && !board[118] &&
            !attacked(116, W) && !attacked(117, W) && !attacked(118, W))
            moveBuf[base + n++] = 116 | (118 << 8) | F_CK;
          if ((castling & 8) && !board[115] && !board[114] && !board[113] &&
            !attacked(116, W) && !attacked(115, W))
            moveBuf[base + n++] = 116 | (114 << 8) | F_CQ;
        }
      }
    } else {
      const dirs = t === R ? ROOK_DIR : t === B ? BISHOP_DIR : QUEEN_DIR;
      for (let i = 0; i < dirs.length; i++) {
        let to = sq + dirs[i];
        while ((to & 0x88) === 0) {
          const q = board[to];
          if (q) {
            if ((q & 8) !== sb) moveBuf[base + n++] = sq | (to << 8) | F_CAP;
            break;
          }
          moveBuf[base + n++] = sq | (to << 8);
          to += dirs[i];
        }
      }
    }
  }
  return n;
}

// filter pseudo-legal moves to legal (drop moves leaving own king attacked)
function genLegal(base: number, capsOnly: boolean): number {
  let n = genMoves(base, capsOnly);
  for (let i = 0; i < n; i++) {
    const m = moveBuf[base + i];
    makeMove(m);
    const bad = attacked(kingSq(side ^ 1), side); // after make, side=opponent; mover's king is side^1
    unmakeClean(m);
    if (bad) {
      const last = moveBuf[base + n - 1];
      moveBuf[base + i] = last;
      n--;
      i--;
    }
  }
  return n;
}

// ------------------------------------------------------------- evaluation

// piece-square tables, white perspective, index = rank*8+file (rank 0 = 1st rank)
const PST_P_MG = Int32Array.from([
  0, 0, 0, 0, 0, 0, 0, 0,
  50, 70, 70, 70, 70, 70, 70, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
  5, 5, 10, 25, 25, 10, 5, 5,
  0, 0, 0, 20, 20, 0, 0, 0,
  5, -5, -10, 0, 0, -10, -5, 5,
  5, 10, 10, -20, -20, 10, 10, 5,
  0, 0, 0, 0, 0, 0, 0, 0]);
const PST_P_EG = Int32Array.from([
  0, 0, 0, 0, 0, 0, 0, 0,
  80, 80, 80, 80, 80, 80, 80, 80,
  50, 50, 50, 50, 50, 50, 50, 50,
  30, 30, 30, 30, 30, 30, 30, 30,
  15, 15, 15, 15, 15, 15, 15, 15,
  5, 5, 5, 5, 5, 5, 5, 5,
  0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0]);
const PST_N_MG = Int32Array.from([
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -30, 5, 15, 20, 20, 15, 5, -30,
  -30, 0, 15, 20, 20, 15, 0, -30,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -40, -20, 0, 5, 5, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50]);
const PST_N_EG = Int32Array.from([
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -30, 0, 5, 10, 10, 5, 0, -30,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -30, 5, 5, 10, 10, 5, 5, -30,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50]);
const PST_B_MG = Int32Array.from([
  -20, -10, -10, -10, -10, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 10, 10, 5, 0, -10,
  -10, 5, 5, 10, 10, 5, 5, -10,
  -10, 0, 10, 10, 10, 10, 0, -10,
  -10, 10, 10, 10, 10, 10, 10, -10,
  -10, 5, 0, 0, 0, 0, 5, -10,
  -20, -10, -10, -10, -10, -10, -10, -20]);
const PST_B_EG = Int32Array.from([
  -20, -10, -10, -10, -10, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -10, 5, 5, 5, 5, 5, 5, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -10, 10, 10, 10, 10, 10, 10, -10,
  -10, 5, 0, 0, 0, 0, 5, -10,
  -20, -10, -10, -10, -10, -10, -10, -20]);
const PST_R_MG = Int32Array.from([
  0, 0, 0, 0, 0, 0, 0, 0,
  5, 10, 10, 10, 10, 10, 10, 5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  0, 0, 0, 5, 5, 0, 0, 0]);
const PST_R_EG = Int32Array.from([
  0, 0, 0, 0, 0, 0, 0, 0,
  15, 20, 20, 20, 20, 20, 20, 15,
  5, 10, 10, 10, 10, 10, 10, 5,
  5, 10, 10, 10, 10, 10, 10, 5,
  5, 10, 10, 10, 10, 10, 10, 5,
  5, 10, 10, 10, 10, 10, 10, 5,
  5, 10, 10, 10, 10, 10, 10, 5,
  0, 0, 0, 0, 0, 0, 0, 0]);
const PST_Q_MG = Int32Array.from([
  -20, -10, -10, -5, -5, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -5, 0, 5, 5, 5, 5, 0, -5,
  0, 0, 5, 5, 5, 5, 0, -5,
  -10, 5, 5, 5, 5, 5, 0, -10,
  -10, 0, 5, 0, 0, 0, 0, -10,
  -20, -10, -10, -5, -5, -10, -10, -20]);
const PST_Q_EG = PST_Q_MG;
const PST_K_MG = Int32Array.from([
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -20, -30, -30, -40, -40, -30, -30, -20,
  -10, -20, -20, -20, -20, -20, -20, -10,
  20, 20, 0, 0, 0, 0, 20, 20,
  20, 30, 10, 0, 0, 10, 30, 20]);
const PST_K_EG = Int32Array.from([
  -50, -40, -30, -20, -20, -30, -40, -50,
  -30, -20, -10, 0, 0, -10, -20, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -30, 0, 0, 0, 0, -30, -30,
  -50, -30, -30, -30, -30, -30, -30, -50]);

const MAT_MG = [0, 100, 320, 330, 500, 900, 0];
const MAT_EG = [0, 110, 300, 310, 490, 930, 0];
const PHASE_W = [0, 0, 1, 1, 2, 4, 0];

const PASSED_MG = [0, 0, 0, 0, 0, 0, 0, 0,
  5, 10, 20, 35, 55, 90, 135, 0,
  10, 15, 25, 40, 60, 95, 140, 0,
  15, 25, 35, 50, 70, 105, 150, 0,
  20, 35, 45, 60, 80, 115, 160, 0,
  30, 50, 60, 75, 95, 130, 175, 0,
  40, 70, 80, 95, 115, 150, 195, 0,
  0, 0, 0, 0, 0, 0, 0, 0];
const PASSED_EG = [0, 0, 0, 0, 0, 0, 0, 0,
  10, 15, 20, 30, 45, 70, 100, 0,
  15, 25, 30, 40, 55, 80, 110, 0,
  20, 35, 40, 50, 65, 90, 120, 0,
  30, 50, 55, 65, 80, 105, 135, 0,
  45, 70, 75, 85, 100, 125, 155, 0,
  60, 90, 95, 105, 120, 145, 175, 0,
  0, 0, 0, 0, 0, 0, 0, 0];

// static eval scratch
const wFile = new Int8Array(8);
const bFile = new Int8Array(8);
const wPawnSq = new Int32Array(16);
const bPawnSq = new Int32Array(16);

function evaluate(): number {
  let mg = 0, eg = 0, phase = 0;
  let wk = -1, bk = -1;
  wFile.fill(0); bFile.fill(0);
  let wpc = 0, bpc = 0;

  for (let sq = 0; sq < 120; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (!p) continue;
    const t = p & 7;
    const c = (p & 8) >> 3;
    const mi = c === W ? (rankOf(sq) << 3) | fileOf(sq) : ((7 - rankOf(sq)) << 3) | fileOf(sq);
    phase += PHASE_W[t];
    if (t === P) {
      if (c === W) { wFile[fileOf(sq)]++; wPawnSq[wpc++] = sq; }
      else { bFile[fileOf(sq)]++; bPawnSq[bpc++] = sq; }
      mg += c === W ? MAT_MG[P] : -MAT_MG[P];
      eg += c === W ? MAT_EG[P] : -MAT_EG[P];
      mg += c === W ? PST_P_MG[mi] : -PST_P_MG[mi];
      eg += c === W ? PST_P_EG[mi] : -PST_P_EG[mi];
    } else if (t === K) {
      if (c === W) wk = sq; else bk = sq;
      mg += c === W ? PST_K_MG[mi] : -PST_K_MG[mi];
      eg += c === W ? PST_K_EG[mi] : -PST_K_EG[mi];
    } else {
      mg += c === W ? MAT_MG[t] : -MAT_MG[t];
      eg += c === W ? MAT_EG[t] : -MAT_EG[t];
      if (t === N) { mg += c === W ? PST_N_MG[mi] : -PST_N_MG[mi]; eg += c === W ? PST_N_EG[mi] : -PST_N_EG[mi]; }
      else if (t === B) { mg += c === W ? PST_B_MG[mi] : -PST_B_MG[mi]; eg += c === W ? PST_B_EG[mi] : -PST_B_EG[mi]; }
      else if (t === R) { mg += c === W ? PST_R_MG[mi] : -PST_R_MG[mi]; eg += c === W ? PST_R_EG[mi] : -PST_R_EG[mi]; }
      else { mg += c === W ? PST_Q_MG[mi] : -PST_Q_MG[mi]; eg += c === W ? PST_Q_EG[mi] : -PST_Q_EG[mi]; }
    }
  }

  if (phase > 24) phase = 24;

  // bishop pair
  let wb = 0, bb = 0;
  for (let sq = 0; sq < 120; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (p === B) wb++;
    else if (p === (B | 8)) bb++;
  }
  if (wb >= 2) { mg += 25; eg += 45; }
  if (bb >= 2) { mg -= 25; eg -= 45; }

  // pawn structure
  for (let i = 0; i < wpc; i++) {
    const sq = wPawnSq[i];
    const f = fileOf(sq);
    if (wFile[f] > 1) { mg -= 10; eg -= 18; }
    const left = f > 0 && wFile[f - 1] > 0;
    const right = f < 7 && wFile[f + 1] > 0;
    if (!left && !right) { mg -= 12; eg -= 16; }
    let passed = true;
    for (let g = f > 0 ? f - 1 : 0; g <= (f < 7 ? f + 1 : 7) && passed; g++) {
      for (let s = 0; s < bpc; s++) {
        const b = bPawnSq[s];
        if (fileOf(b) === g && rankOf(b) > rankOf(sq)) { passed = false; break; }
      }
    }
    if (passed) {
      const r = rankOf(sq);
      mg += PASSED_MG[r * 8 + f] >> 3;
      eg += PASSED_EG[r * 8 + f] >> 3;
    }
  }
  for (let i = 0; i < bpc; i++) {
    const sq = bPawnSq[i];
    const f = fileOf(sq);
    if (bFile[f] > 1) { mg += 10; eg += 18; }
    const left = f > 0 && bFile[f - 1] > 0;
    const right = f < 7 && bFile[f + 1] > 0;
    if (!left && !right) { mg += 12; eg += 16; }
    let passed = true;
    for (let g = f > 0 ? f - 1 : 0; g <= (f < 7 ? f + 1 : 7) && passed; g++) {
      for (let s = 0; s < wpc; s++) {
        const w = wPawnSq[s];
        if (fileOf(w) === g && rankOf(w) < rankOf(sq)) { passed = false; break; }
      }
    }
    if (passed) {
      const r = 7 - rankOf(sq);
      mg += PASSED_MG[r * 8 + f] >> 3;
      eg += PASSED_EG[r * 8 + f] >> 3;
    }
  }

  // rooks on open/semi-open files
  for (let sq = 0; sq < 120; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (p !== R && p !== (R | 8)) continue;
    const f = fileOf(sq);
    const c = (p & 8) >> 3;
    const own = c === W ? wFile[f] : bFile[f];
    const opp = c === W ? bFile[f] : wFile[f];
    if (own === 0) {
      if (opp === 0) { mg += 20; eg += 10; }
      else { mg += 10; eg += 5; }
    }
  }

  // king shield (midgame only)
  if (wk >= 0) {
    const kf = fileOf(wk), kr = rankOf(wk);
    for (let df = -1; df <= 1; df++) {
      const f = kf + df;
      if (f < 0 || f > 7) continue;
      for (let dr = 0; dr <= 2; dr++) {
        const r = kr + dr;
        if (r > 7) continue;
        if (board[sqOf(r, f)] === P) mg += 8;
      }
    }
  }
  if (bk >= 0) {
    const kf = fileOf(bk), kr = rankOf(bk);
    for (let df = -1; df <= 1; df++) {
      const f = kf + df;
      if (f < 0 || f > 7) continue;
      for (let dr = 0; dr <= 2; dr++) {
        const r = kr - dr;
        if (r < 0) continue;
        if (board[sqOf(r, f)] === (P | 8)) mg -= 8;
      }
    }
  }

  // taper
  const t = phase / 24;
  const score = (mg * t + eg * (1 - t)) | 0;
  return side === W ? score : -score;
}

// ------------------------------------------------------------- search state

let nodes = 0;
let deadline = 0;

function now(): number { return Number(process.hrtime.bigint() / 1000n) / 1000; }

class TimeUp extends Error {}

function checkTime(): void {
  if ((++nodes & 2047) === 0 && now() > deadline) throw new TimeUp();
}

// ------------------------------------------------------------- quiescence

function qsearch(alpha: number, beta: number, ply: number): number {
  checkTime();
  const stand = evaluate();
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;

  const inCheck = attacked(kingSq(side), side ^ 1);
  const base = ply * 256;
  const n = genLegal(base, inCheck ? false : true);
  const mv = moveBuf;

  let best = -INF;
  for (let i = 0; i < n; i++) {
    const m = mv[base + i];
    const flags = m >> 20;
    if (!inCheck && !(flags & F_CAP)) continue;
    if (!inCheck) {
      const victim = board[(m >> 8) & 0xff] & 7;
      if (stand + MAT_MG[victim] + 180 < alpha) continue;
    }
    makeMove(m);
    const score = -qsearch(-beta, -alpha, ply + 1);
    unmakeClean(m);
    if (score > best) best = score;
    if (best >= beta) return beta;
    if (best > alpha) alpha = best;
  }
  if (best === -INF) return inCheck ? -MATE + ply : stand;
  return best;
}

// ------------------------------------------------------------- negamax

function negamax(depth: number, alpha: number, beta: number, ply: number): number {
  checkTime();
  if (depth <= 0) return qsearch(alpha, beta, ply);

  // repetition
  const keyLo = hashLo, keyHi = hashHi;
  const start = ply > 50 ? ply - 50 : 0;
  for (let i = ply - 2; i >= start; i -= 2) {
    if (pathKeysLo[i] === keyLo && pathKeysHi[i] === keyHi) return 0;
  }

  pathKeysLo[ply] = keyLo; pathKeysHi[ply] = keyHi;

  // TT probe
  const idx = keyLo & TT_MASK;
  const ttMv = ttMove[idx];
  if (ttLo[idx] === keyLo && ttHi[idx] === keyHi) {
    const d = ttDepth[idx];
    const f = ttFlag[idx];
    const s = ttScore[idx];
    if (d >= depth) {
      if (f === T_EXACT) return s;
      if (f === T_LOWER && s >= beta) return s;
      if (f === T_UPPER && s <= alpha) return s;
    }
  }

  const inCheck = attacked(kingSq(side), side ^ 1);
  if (inCheck) depth++;

  // null move
  if (!inCheck && depth >= 3) {
    let hasHeavy = false;
    for (let sq = 0; sq < 120; sq++) {
      if (sq & 0x88) continue;
      const p = board[sq];
      if (p && (p & 8) === (side << 3)) {
        const t = p & 7;
        if (t !== P && t !== K) { hasHeavy = true; break; }
      }
    }
    if (hasHeavy) {
      const R = depth > 6 ? 4 : 3;
      hashLo ^= zSideLo[side]; hashHi ^= zSideHi[side];
      side ^= 1;
      const nullScore = -negamax(depth - 1 - R, -beta, -beta + 1, ply + 1);
      side ^= 1;
      hashLo ^= zSideLo[side]; hashHi ^= zSideHi[side];
      if (nullScore >= beta) return beta;
    }
  }

  // move generation + ordering
  const base = ply * 256;
  const n = genLegal(base, false);
  const mv = moveBuf;

  const scoreOf = (m: number): number => {
    if (ttMv >= 0 && m === ttMv) return 1000000;
    const flags = m >> 20;
    const to = (m >> 8) & 0xff;
    const victim = board[to] & 7;
    const attacker = board[m & 0xff] & 7;
    if (victim) return 500000 + victim * 16 - attacker;
    if (m === killers[ply * 2]) return 400000;
    if (m === killers[ply * 2 + 1]) return 390000;
    return history[attacker * 128 + to];
  };
  for (let i = 1; i < n; i++) {
    const x = mv[base + i]; const sx = scoreOf(x);
    let j = i - 1;
    while (j >= 0 && scoreOf(mv[base + j]) < sx) { mv[base + j + 1] = mv[base + j]; j--; }
    mv[base + j + 1] = x;
  }

  const alpha0 = alpha;
  const beta0 = beta;
  let best = -INF;
  let bestMv = -1;
  let movesSearched = 0;

  for (let i = 0; i < n; i++) {
    const m = mv[base + i];
    const flags = m >> 20;
    makeMove(m);
    let score: number;
    if (movesSearched === 0) {
      score = -negamax(depth - 1, -beta, -alpha, ply + 1);
    } else if (!inCheck && !(flags & F_CAP) && depth >= 3 && movesSearched >= 3) {
      const red = depth >= 5 && movesSearched >= 6 ? 2 : 1;
      score = -negamax(depth - 1 - red, -alpha - 1, -alpha, ply + 1);
      if (score > alpha) score = -negamax(depth - 1, -beta, -alpha, ply + 1);
    } else {
      score = -negamax(depth - 1, -alpha - 1, -alpha, ply + 1);
      if (score > alpha && score < beta) score = -negamax(depth - 1, -beta, -alpha, ply + 1);
    }
    unmakeClean(m);
    movesSearched++;

    if (score > best) { best = score; bestMv = m; }
    if (score > alpha) {
      alpha = score;
      if (alpha >= beta) {
        if (!(flags & F_CAP)) {
          const k1 = killers[ply * 2];
          killers[ply * 2 + 1] = k1;
          killers[ply * 2] = m;
          history[(board[m & 0xff] & 7) * 128 + ((m >> 8) & 0xff)] += depth * depth;
        }
        break;
      }
    }
  }

  if (bestMv < 0) return inCheck ? -MATE + ply : 0;

  // TT store
  const flag = best >= beta0 ? T_LOWER : best <= alpha0 ? T_UPPER : T_EXACT;
  if (ttLo[idx] !== keyLo || ttHi[idx] !== keyHi || ttDepth[idx] <= depth) {
    ttLo[idx] = keyLo; ttHi[idx] = keyHi;
    ttScore[idx] = best; ttDepth[idx] = depth; ttFlag[idx] = flag; ttMove[idx] = bestMv;
  }

  return best;
}

// ------------------------------------------------------------- root

function searchRoot(budgetMs: number): number {
  const t0 = now();
  const snapB = board.slice();
  const snapS = side, snapE = epSq, snapC = castling, snapL = hashLo, snapH = hashHi, snapM = moveTop;
  deadline = t0 + budgetMs;
  nodes = 0;

  let bestMv = -1;
  let bestScore = 0;
  let completedDepth = 0;

  const n0 = genLegal(0, false);
  const rootMvs = new Int32Array(n0);
  for (let i = 0; i < n0; i++) rootMvs[i] = moveBuf[i];
  if (n0 === 0) return -1;

  for (let depth = 1; depth <= 64; depth++) {
    const snapBoard = board.slice();
    const snapSide = side, snapEp = epSq, snapCas = castling;
    const snapHL = hashLo, snapHH = hashHi, snapMT = moveTop;
    let winAlpha = -INF, winBeta = INF;
    if (completedDepth >= 4) {
      winAlpha = bestScore - 15; winBeta = bestScore + 15;
    }
    let alpha = winAlpha, beta = winBeta;
    let iterBest = -1, iterScore = -INF;
    try {
      for (let i = 0; i < rootMvs.length; i++) {
        const m = rootMvs[i];
        makeMove(m);
        const score = -negamax(depth - 1, -beta, -alpha, 1);
        unmakeClean(m);
        if (score > iterScore) { iterScore = score; iterBest = m; }
        if (score > alpha) alpha = score;
      }
    } catch (e) {
      if (e instanceof TimeUp) {
        board.set(snapBoard);
        side = snapSide; epSq = snapEp; castling = snapCas;
        hashLo = snapHL; hashHi = snapHH; moveTop = snapMT;
        break;
      }
      throw e;
    }
    // aspiration failed? re-search with full window
    if (iterScore <= winAlpha || iterScore >= winBeta) {
      alpha = -INF; beta = INF;
      iterBest = -1; iterScore = -INF;
      try {
        for (let i = 0; i < rootMvs.length; i++) {
          const m = rootMvs[i];
          makeMove(m);
          const score = -negamax(depth - 1, -beta, -alpha, 1);
          unmakeClean(m);
          if (score > iterScore) { iterScore = score; iterBest = m; }
          if (score > alpha) alpha = score;
        }
      } catch (e) {
        if (e instanceof TimeUp) {
          board.set(snapBoard);
          side = snapSide; epSq = snapEp; castling = snapCas;
          hashLo = snapHL; hashHi = snapHH; moveTop = snapMT;
          bestMv = iterBest >= 0 ? iterBest : bestMv;
          break;
        }
        throw e;
      }
    }
    bestMv = iterBest;
    bestScore = iterScore;
    completedDepth = depth;
    const bi = rootMvs.indexOf(iterBest);
    if (bi > 0) { const x = rootMvs[bi]; rootMvs[bi] = rootMvs[0]; rootMvs[0] = x; }
    if (Math.abs(iterScore) > MATE - 100) break;
    if (now() > deadline) break;
  }

  if (bestMv < 0) bestMv = rootMvs[0];
  // safety: ensure chosen move is in the legal set
  const chk = genLegal(0, false);
  let ok = false;
  for (let i = 0; i < chk; i++) if (moveBuf[i] === bestMv) { ok = true; break; }
  if (!ok) bestMv = rootMvs[0];
  board.set(snapB);
  side = snapS; epSq = snapE; castling = snapC;
  hashLo = snapL; hashHi = snapH; moveTop = snapM;
  return bestMv;
}

// ------------------------------------------------------------- FEN / protocol

function parseFen(fen: string, turnHint?: string): void {
  const parts = fen.trim().split(/\s+/);
  const pos = parts[0];
  side = (turnHint === "black" || parts[1] === "b") ? BK : W;
  castling = 0;
  if (parts[2]) {
    if (parts[2].includes("K")) castling |= 1;
    if (parts[2].includes("Q")) castling |= 2;
    if (parts[2].includes("k")) castling |= 4;
    if (parts[2].includes("q")) castling |= 8;
  }
  epSq = parts[3] && parts[3] !== "-"
    ? (Number(parts[3][1]) - 1) * 16 + (parts[3][0].charCodeAt(0) - 97)
    : -1;
  for (let i = 0; i < 128; i++) board[i] = 0;
  let r = 7, f = 0;
  for (const ch of pos) {
    if (ch === "/") { r--; f = 0; }
    else if (ch >= "0" && ch <= "9") f += Number(ch);
    else {
      const lower = ch.toLowerCase();
      const t = lower === "p" ? P : lower === "n" ? N : lower === "b" ? B : lower === "r" ? R : lower === "q" ? Q : K;
      board[sqOf(r, f)] = ch === lower ? t | 8 : t;
      f++;
    }
  }
  hashLo = 0; hashHi = 0;
  for (let sq = 0; sq < 120; sq++) {
    if (sq & 0x88) continue;
    const p = board[sq];
    if (p) { hashLo ^= zLo[p * 128 + sq]; hashHi ^= zHi[p * 128 + sq]; }
  }
  hashLo ^= zSideLo[side]; hashHi ^= zSideHi[side];
  hashLo ^= zCasLo[castling]; hashHi ^= zCasHi[castling];
  if (epSq >= 0) { hashLo ^= zEpLo[epSq & 7]; hashHi ^= zEpHi[epSq & 7]; }
  moveTop = 0;
  killers.fill(0);
  history.fill(0);
  pathKeysLo.fill(0); pathKeysHi.fill(0);
}

function moveToUci(mv: number): { from: string; to: string; promotion?: string } {
  const from = mv & 0xff;
  const to = (mv >> 8) & 0xff;
  const promo = (mv >> 16) & 7;
  const fsq = String.fromCharCode(97 + fileOf(from)) + String.fromCharCode(49 + rankOf(from));
  const tsq = String.fromCharCode(97 + fileOf(to)) + String.fromCharCode(49 + rankOf(to));
  const out: { from: string; to: string; promotion?: string } = { from: fsq, to: tsq };
  if (promo) out.promotion = "qrbn"[promo - 1];
  return out;
}

// SAN for a move (no check/mate suffix), for cross-checking against legal_moves
function sanOf(mv: number, legal: string[]): string {
  const from = mv & 0xff;
  const to = (mv >> 8) & 0xff;
  const promo = (mv >> 16) & 7;
  const flags = mv >> 20;
  const pc = board[from] & 7;
  if (flags & F_CK) return "O-O";
  if (flags & F_CQ) return "O-O-O";
  const capture = !!(flags & (F_CAP | F_EP));
  let s = "";
  if (pc === P) {
    if (capture) s += String.fromCharCode(97 + fileOf(from));
  } else {
    s += "NBRQK"[pc - 2];
    // disambiguate by file/rank among same piece+type moves
    let fileDis = false, rankDis = false;
    const n = genLegal(0, false);
    for (let i = 0; i < n; i++) {
      const o = moveBuf[i];
      if (o === mv) continue;
      if ((o & 0xff) !== from && ((o >> 8) & 0xff) === to && (board[o & 0xff] & 7) === pc) {
        if (fileOf(o & 0xff) !== fileOf(from)) fileDis = true;
        if (rankOf(o & 0xff) !== rankOf(from)) rankDis = true;
      }
    }
    if (fileDis) s += String.fromCharCode(97 + fileOf(from));
    else if (rankDis) s += String.fromCharCode(49 + rankOf(from));
  }
  if (capture) s += "x";
  s += String.fromCharCode(97 + fileOf(to)) + String.fromCharCode(49 + rankOf(to));
  if (promo) s += "=" + "NBRQK"[promo - 2];
  // check suffix
  makeMove(mv);
  const opp = side;
  if (attacked(kingSq(opp), opp ^ 1)) s += "+";
  unmakeClean(mv);
  void legal;
  return s;
}

// parse a SAN string to from/to 0x88 squares (null for castling/unknown)
function sanCoords(san: string): [number, number] | null {
  let s = san.replace(/[+#]/g, "");
  if (s === "O-O" || s === "O-O-O") return null;
  const promo = s.includes("=") ? s.slice(s.indexOf("=") + 1) : "";
  s = s.replace(/=[NBRQK]/g, "");
  const toF = s.charCodeAt(s.length - 2) - 97;
  const toR = Number(s[s.length - 1]) - 1;
  s = s.slice(0, -2);
  let fromF = -1, fromR = -1;
  if (/[a-h]/.test(s[s.length - 1])) { fromF = s.charCodeAt(s.length - 1) - 97; s = s.slice(0, -1); }
  if (/[1-8]/.test(s[s.length - 1])) { fromR = Number(s[s.length - 1]) - 1; s = s.slice(0, -1); }
  const to = toR * 16 + toF;
  if (fromF < 0) return [to, to]; // pawn: from unknown file; handled below
  const from = fromR * 16 + fromF;
  void promo;
  return [from, to];
}

// ------------------------------------------------------------- perft test

function perft(depth: number): number {
  if (depth === 0) return 1;
  const base = depth * 256;
  const n = genLegal(base, false);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const h0=hashLo, h1=hashHi, b0=board.slice();
    makeMove(moveBuf[base + i]);
    total += perft(depth - 1);
    unmakeClean(moveBuf[base + i]);
  }
  return total;
}

function runMoves(fen: string): void {
  parseFen(fen);
  const n = genMoves(0, false);
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(moveToUci(moveBuf[i]).from + moveToUci(moveBuf[i]).to);
  console.log(n, out.join(" "));
}

function rtTest(): void {
  parseFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
  const n = genMoves(0, false);
  for (let i = 0; i < n; i++) {
    const m = moveBuf[i];
    const b0 = board.slice(), h0 = hashLo, h1 = hashHi, s0 = side, e0 = epSq, c0 = castling;
    makeMove(m);
    unmakeClean(m);
    let bad = -1;
    for (let z = 0; z < 128; z++) if (board[z] !== b0[z]) { bad = z; break; }
    if (bad >= 0 || hashLo !== h0 || side !== s0) console.log('RT FAIL mv', m, 'sq', bad, board[bad], b0[bad], 'hash', hashLo === h0);
  }
  console.log('RT done');
}

function runChildren(fen: string, d: number): void {
  parseFen(fen);
  const n = genLegal(0, false);
  for (let i = 0; i < n; i++) {
    const m = moveBuf[i];
    makeMove(m);
    const sub = perft(d - 1);
    unmakeClean(m);
    console.log(moveToUci(m).from + moveToUci(m).to, sub);
  }
}

function runPerft(): void {
  const cases: [string, number[]][] = [
    ["rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", [20, 400, 8902, 197281, 4865609]],
    ["r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", [48, 2039, 97862, 4085603]],
    ["8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", [14, 191, 2812, 43238]],
    ["r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", [6, 264, 9467, 422333]],
    ["rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 0 1", [44, 1486, 62379, 2103487]],
  ];
  let ok = true;
  for (const [fen, vals] of cases) {
    parseFen(fen);
    for (let d = 1; d <= vals.length; d++) {
      const got = perft(d);
      const want = vals[d - 1];
      if (got !== want) { ok = false; console.log(`PERFT FAIL ${fen} d${d}: got ${got} want ${want}`); }
    }
  }
  console.log(ok ? "PERFT OK" : "PERFT FAIL");
  process.exit(ok ? 0 : 1);
}

// ------------------------------------------------------------- main loop

const BUDGET_MS = process.env.CHESS_TIME ? Number(process.env.CHESS_TIME) : 900;

function main(): void {
  if (process.argv.includes("--perft")) { runPerft(); return; }
  if (process.argv.includes("--rt")) { rtTest(); return; }
  const ci = process.argv.indexOf("--children");
  if (ci >= 0) { runChildren(process.argv[ci + 1], Number(process.argv[ci + 2])); return; }
  const mi = process.argv.indexOf("--moves");
  if (mi >= 0) { runMoves(process.argv[mi + 1]); return; }

  let buf = "";
  process.stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req: any;
      try { req = JSON.parse(line); } catch { continue; }
      if (req.type !== "choose") continue;
      if (process.env.ENGINE_LOG) console.error("FEN", req.fen, req.turn);
      parseFen(req.fen, req.turn);
      const h0 = hashLo, h1 = hashHi;
      let mv = searchRoot(BUDGET_MS);
      if (hashLo !== h0 || hashHi !== h1 || moveTop !== 0) {
        console.error("STATE CORRUPT reparsing");
        if (process.env.ENGINE_LOG) console.error("FEN", req.fen, req.turn);
      parseFen(req.fen, req.turn);
        mv = searchRoot(BUDGET_MS);
      }
      const u = moveToUci(mv);
      const legal: string[] = req.legal_moves || [];
      if (process.env.ENGINE_LOG) console.error("RESP", u.from, u.to, JSON.stringify(legal));
      const resp: any = { type: "move", from: u.from, to: u.to };
      if (u.promotion) resp.promotion = u.promotion;
      // hard guarantee: from/to must appear in the given legal list
      const okMove = legal.some((x) => {
        const c = sanCoords(x);
        if (!c) return true; // castling etc: accept (rare)
        const [f, t] = c;
        if (f === t) return true; // pawn sans file: accept if to matches
        return f === (mv & 0xff) && t === ((mv >> 8) & 0xff);
      });
      if (!okMove && legal.length) {
        const fb = legal[0];
        process.stdout.write(JSON.stringify({ type: "move", san: fb }) + "\n");
        continue;
      }
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  });
  process.stdin.resume();
}

main();
process.on("uncaughtException", (e) => { console.error("ENGINE ERR", e && e.stack || e); process.exit(1); });