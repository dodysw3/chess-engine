// glm-5.4-low-ts — alpha-beta chess engine speaking the repo's JSON-lines protocol.
//
//   -> {"type":"choose","fen":..,"turn":"white"|"black","legal_moves":[..],"ply":n,"error":null}
//   <- {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
//
// 0x88 board, iterative deepening with PVS, transposition table, null move,
// LMR, futility/LMP pruning, SEE-pruned quiescence, tapered evaluation.
//
// Debug modes:  ./engine --perft <depth> [fen]     ./engine --bench     ./engine --search <ms> [fen]

// ---------------------------------------------------------------- constants

const WP = 1, WN = 2, WB = 3, WR = 4, WQ = 5, WK = 6;
const BP = 9, BN = 10, BB = 11, BR = 12, BQ = 13, BK = 14;

const INF = 30000, MATE = 29000, MATE_BOUND = 27000;
const MAXPLY = 128;

const VALMG = [0, 90, 310, 330, 500, 950, 0];
const VALEG = [0, 110, 300, 320, 540, 1000, 0];
const SEEV = [0, 100, 320, 330, 500, 950, 20000];
const PHV = [0, 0, 1, 1, 2, 4, 0];

// piece-square tables, written visually (rank 8 first, file a first)
const T = {
  pawnMg: [
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, -5, -10, 0, 0, -10, -5, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0],
  pawnEg: [
    0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0,
    20, 20, 30, 40, 40, 30, 20, 20,
    10, 10, 20, 30, 30, 20, 10, 10,
    5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0,
    5, 5, 5, -10, -10, 5, 5, 5,
    0, 0, 0, 0, 0, 0, 0, 0],
  knightMg: [
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50],
  knightEg: [
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 0, 0, 0, -20, -40,
    -30, 0, 10, 15, 15, 10, 0, -30,
    -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30,
    -30, 5, 10, 15, 15, 10, 5, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50],
  bishopMg: [
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10,
    -10, 10, 10, 10, 10, 10, 10, -10,
    -10, 5, 0, 0, 0, 0, 5, -10,
    -20, -10, -10, -10, -10, -10, -10, -20],
  bishopEg: [
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 5, 10, 10, 5, 0, -10,
    -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -20, -10, -10, -10, -10, -10, -10, -20],
  rookMg: [
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0],
  rookEg: [
    0, 0, 0, 0, 0, 0, 0, 0,
    5, 10, 10, 10, 10, 10, 10, 5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5,
    0, 0, 0, 5, 5, 0, 0, 0],
  queenMg: [
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20],
  queenEg: [
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5,
    0, 0, 5, 5, 5, 5, 0, -5,
    -10, 5, 5, 5, 5, 5, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20],
  kingMg: [
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 30, 10, 0, 0, 10, 30, 20],
  kingEg: [
    -50, -40, -30, -20, -20, -30, -40, -50,
    -30, -20, -10, 0, 0, -10, -20, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 30, 40, 40, 30, -10, -30,
    -30, -10, 20, 30, 30, 20, -10, -30,
    -30, -30, 0, 0, 0, 0, -30, -30,
    -50, -30, -30, -30, -30, -30, -30, -50],
};

const PASMG = [0, 5, 10, 20, 35, 60, 100, 0];
const PASEG = [0, 10, 20, 40, 70, 120, 200, 0];

const SQS = new Int32Array(64);
const CASTMASK = new Int32Array(128).fill(15);
{
  let k = 0;
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) SQS[k++] = r * 16 + f;
  CASTMASK[4] = 12; CASTMASK[7] = 14; CASTMASK[0] = 13;
  CASTMASK[116] = 3; CASTMASK[119] = 11; CASTMASK[112] = 7;
}

// combined PST per piece code and 0x88 square: index (pc << 7) | sq
const PSTMG = new Int32Array(16 * 128);
const PSTEG = new Int32Array(16 * 128);
{
  const tabs: number[][][] = [
    [], [T.pawnMg, T.pawnEg], [T.knightMg, T.knightEg], [T.bishopMg, T.bishopEg],
    [T.rookMg, T.rookEg], [T.queenMg, T.queenEg], [T.kingMg, T.kingEg],
  ];
  for (let t = 1; t <= 6; t++) {
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      const sq = r * 16 + f, vis = (7 - r) * 8 + f;
      PSTMG[(t << 7) | sq] = VALMG[t] + tabs[t][0][vis];
      PSTEG[(t << 7) | sq] = VALEG[t] + tabs[t][1][vis];
      const bsq = sq ^ 0x70;
      PSTMG[((t | 8) << 7) | bsq] = VALMG[t] + tabs[t][0][vis];
      PSTEG[((t | 8) << 7) | bsq] = VALEG[t] + tabs[t][1][vis];
    }
  }
}

const KN_D = new Int32Array([33, 31, 18, 14, -14, -18, -31, -33]);
const KI_D = new Int32Array([17, 16, 15, 1, -1, -15, -16, -17]);
const B_D = new Int32Array([17, 15, -15, -17]);
const R_D = new Int32Array([16, 1, -1, -16]);
const Q_D = new Int32Array([17, 16, 15, 1, -1, -15, -16, -17]);
const DIRS = [new Int32Array(0), new Int32Array(0), KN_D, B_D, R_D, Q_D, KI_D];

// zobrist keys, xorshift32 so runs are deterministic
const ZL = new Int32Array(2080), ZH = new Int32Array(2080);
{
  let s = 0x9e3779b9 | 0;
  for (let i = 0; i < 2080; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    ZL[i] = s;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    ZH[i] = s;
  }
}
const Z_SIDE = 2072, Z_CAST = 2048, Z_EP = 2064;

// ---------------------------------------------------------------- position

const board = new Int8Array(128);
let side = 0;            // 0 white, 1 black
let castling = 0;        // 1 K, 2 Q, 4 k, 8 q
let ep = -1;             // en passant target square
let halfmove = 0;
const kingSq = new Int32Array(2);
const npm = new Int32Array(2);   // non-pawn material per side
let hLo = 0, hHi = 0;    // zobrist key
let posMg = 0, posEg = 0;        // material + PST, white positive
let phase = 0;

function addPiece(sq: number, pc: number): void {
  board[sq] = pc;
  const i = (pc << 7) | sq;
  hLo ^= ZL[i]; hHi ^= ZH[i];
  const t = pc & 7;
  if (pc < 8) { posMg += PSTMG[i]; posEg += PSTEG[i]; npm[0] += PHV[t] ? VALMG[t] : 0; }
  else { posMg -= PSTMG[i]; posEg -= PSTEG[i]; npm[1] += PHV[t] ? VALMG[t] : 0; }
  phase += PHV[t];
  if (pc === WK) kingSq[0] = sq; else if (pc === BK) kingSq[1] = sq;
}

function removePiece(sq: number, pc: number): void {
  board[sq] = 0;
  const i = (pc << 7) | sq;
  hLo ^= ZL[i]; hHi ^= ZH[i];
  const t = pc & 7;
  if (pc < 8) { posMg -= PSTMG[i]; posEg -= PSTEG[i]; npm[0] -= PHV[t] ? VALMG[t] : 0; }
  else { posMg += PSTMG[i]; posEg += PSTEG[i]; npm[1] -= PHV[t] ? VALMG[t] : 0; }
  phase -= PHV[t];
}

function setPosition(fen: string): boolean {
  board.fill(0); posMg = 0; posEg = 0; phase = 0; npm[0] = 0; npm[1] = 0;
  hLo = 0; hHi = 0; castling = 0; ep = -1; halfmove = 0;
  const parts = fen.trim().split(/\s+/);
  const rows = parts[0].split('/');
  for (let r = 0; r < 8 && r < rows.length; r++) {
    let f = 0;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '8') { f += ch.charCodeAt(0) - 48; continue; }
      const w = ' PNBRQK'.indexOf(ch), b = ' pnbrqk'.indexOf(ch);
      if (w > 0) addPiece((7 - r) * 16 + f, w);
      else if (b > 0) addPiece((7 - r) * 16 + f, b | 8);
      f++;
    }
  }
  side = (parts[1] === 'b' || parts[1] === 'black') ? 1 : 0;
  if (parts[2] && parts[2] !== '-') {
    if (parts[2].includes('K')) castling |= 1;
    if (parts[2].includes('Q')) castling |= 2;
    if (parts[2].includes('k')) castling |= 4;
    if (parts[2].includes('q')) castling |= 8;
  }
  if (parts[3] && parts[3] !== '-') {
    const sq = (parts[3].charCodeAt(1) - 49) * 16 + (parts[3].charCodeAt(0) - 97);
    if (!(sq & 0x88)) ep = sq;
  }
  let hasClock = false;
  if (parts[4] !== undefined) { halfmove = parseInt(parts[4], 10) | 0; hasClock = true; }
  hLo ^= ZL[Z_CAST + castling]; hHi ^= ZH[Z_CAST + castling];
  if (ep >= 0) { hLo ^= ZL[Z_EP + (ep & 7)]; hHi ^= ZH[Z_EP + (ep & 7)]; }
  if (side === 1) { hLo ^= ZL[Z_SIDE]; hHi ^= ZH[Z_SIDE]; }
  return hasClock;
}

function attacked(sq: number, by: number): boolean {
  const b = board;
  // pawns
  if (by === 0) {
    let t = sq - 15; if (!(t & 0x88) && b[t] === WP) return true;
    t = sq - 17; if (!(t & 0x88) && b[t] === WP) return true;
  } else {
    let t = sq + 15; if (!(t & 0x88) && b[t] === BP) return true;
    t = sq + 17; if (!(t & 0x88) && b[t] === BP) return true;
  }
  const kn = by === 0 ? WN : BN, kg = by === 0 ? WK : BK;
  const bi = by === 0 ? WB : BB, ro = by === 0 ? WR : BR, qu = by === 0 ? WQ : BQ;
  for (let j = 0; j < 8; j++) {
    const t = sq + KN_D[j];
    if (!(t & 0x88) && b[t] === kn) return true;
  }
  for (let j = 0; j < 4; j++) {
    const d = B_D[j];
    for (let t = sq + d; !(t & 0x88); t += d) {
      const c = b[t];
      if (c === 0) continue;
      if (c === bi || c === qu) return true;
      break;
    }
  }
  for (let j = 0; j < 4; j++) {
    const d = R_D[j];
    for (let t = sq + d; !(t & 0x88); t += d) {
      const c = b[t];
      if (c === 0) continue;
      if (c === ro || c === qu) return true;
      break;
    }
  }
  for (let j = 0; j < 8; j++) {
    const t = sq + KI_D[j];
    if (!(t & 0x88) && b[t] === kg) return true;
  }
  return false;
}

// move: from | to<<7 | piece<<14 | captured<<18 | promo<<22 | flags<<26
// flags: 1 = capture, 2 = en passant, 4 = castle, 8 = double push, 16 = promotion
const moveBuf = new Int32Array(MAXPLY * 256);
const scoreBuf = new Int32Array(MAXPLY * 256);

function genMoves(p: number, capsOnly: boolean): number {
  const b = board, us = side, them = us ^ 1;
  const base = p << 8, mb = moveBuf;
  let n = 0;
  const fwd = us === 0 ? 16 : -16;
  const pawn = us === 0 ? WP : BP, epPawn = us === 0 ? BP : WP;
  const onLast = us === 0
    ? (to: number) => to >= 112
    : (to: number) => to < 16;
  const promoPc = us === 0 ? [5, 2, 4, 3] : [13, 10, 12, 11];
  for (let k = 0; k < 64; k++) {
    const from = SQS[k];
    const pc = b[from];
    if (pc === 0 || (pc >>> 3) !== us) continue;
    const t = pc & 7;
    if (t === 1) {
      const to = from + fwd;
      if (b[to] === 0) {
        if (onLast(to)) {
          const lim = capsOnly ? 1 : 4;
          for (let q = 0; q < lim; q++) mb[base + n++] = from | (to << 7) | (pc << 14) | (promoPc[q] << 22) | (16 << 26);
        } else if (!capsOnly) {
          mb[base + n++] = from | (to << 7) | (pc << 14);
          if ((us === 0 ? from < 32 : from >= 96) && b[to + fwd] === 0)
            mb[base + n++] = from | ((to + fwd) << 7) | (pc << 14) | (8 << 26);
        }
      }
      for (let dd = 0; dd < 2; dd++) {
        const to = from + fwd + (dd === 0 ? 1 : -1);
        if (to & 0x88) continue;
        const c = b[to];
        if (c !== 0) {
          if ((c >>> 3) !== them) continue;
          if (onLast(to)) {
            const lim = capsOnly ? 1 : 4;
            for (let q = 0; q < lim; q++) mb[base + n++] = from | (to << 7) | (pc << 14) | (c << 18) | (promoPc[q] << 22) | (16 << 26);
          } else mb[base + n++] = from | (to << 7) | (pc << 14) | (c << 18) | (1 << 26);
        } else if (to === ep) {
          mb[base + n++] = from | (to << 7) | (pc << 14) | (epPawn << 18) | (2 << 26);
        }
      }
    } else if (t === 2 || t === 6) {
      const dirs = t === 2 ? KN_D : KI_D;
      for (let j = 0; j < 8; j++) {
        const to = from + dirs[j];
        if (to & 0x88) continue;
        const c = b[to];
        if (c === 0) { if (!capsOnly) mb[base + n++] = from | (to << 7) | (pc << 14); }
        else if ((c >>> 3) === them) mb[base + n++] = from | (to << 7) | (pc << 14) | (c << 18) | (1 << 26);
      }
      if (t === 6 && !capsOnly) {
        if (us === 0 && from === 4) {
          if ((castling & 1) && b[5] === 0 && b[6] === 0 &&
              !attacked(4, 1) && !attacked(5, 1) && !attacked(6, 1))
            mb[base + n++] = 4 | (6 << 7) | (pc << 14) | (4 << 26);
          if ((castling & 2) && b[3] === 0 && b[2] === 0 && b[1] === 0 &&
              !attacked(4, 1) && !attacked(3, 1) && !attacked(2, 1))
            mb[base + n++] = 4 | (2 << 7) | (pc << 14) | (4 << 26);
        } else if (us === 1 && from === 116) {
          if ((castling & 4) && b[117] === 0 && b[118] === 0 &&
              !attacked(116, 0) && !attacked(117, 0) && !attacked(118, 0))
            mb[base + n++] = 116 | (118 << 7) | (pc << 14) | (4 << 26);
          if ((castling & 8) && b[115] === 0 && b[114] === 0 && b[113] === 0 &&
              !attacked(116, 0) && !attacked(115, 0) && !attacked(114, 0))
            mb[base + n++] = 116 | (114 << 7) | (pc << 14) | (4 << 26);
        }
      }
    } else {
      const dirs = t === 3 ? B_D : t === 4 ? R_D : Q_D;
      const nd = t === 5 ? 8 : 4;
      for (let j = 0; j < nd; j++) {
        const d = dirs[j];
        for (let to = from + d; !(to & 0x88); to += d) {
          const c = b[to];
          if (c === 0) { if (!capsOnly) mb[base + n++] = from | (to << 7) | (pc << 14); }
          else {
            if ((c >>> 3) === them) mb[base + n++] = from | (to << 7) | (pc << 14) | (c << 18) | (1 << 26);
            break;
          }
        }
      }
    }
  }
  return n;
}

// ---------------------------------------------------------------- make / unmake

const uHashL = new Int32Array(MAXPLY), uHashH = new Int32Array(MAXPLY);
const uCast = new Int32Array(MAXPLY), uEp = new Int32Array(MAXPLY), uHalf = new Int32Array(MAXPLY);

function make(m: number, p: number): void {
  const from = m & 127, to = (m >> 7) & 127, pc = (m >> 14) & 15;
  const cap = (m >> 18) & 15, promo = (m >> 22) & 15, flags = m >>> 26;
  uHashL[p] = hLo; uHashH[p] = hHi; uCast[p] = castling; uEp[p] = ep; uHalf[p] = halfmove;
  if (cap) removePiece((flags & 2) ? (side === 0 ? to - 16 : to + 16) : to, cap);
  if (promo) { removePiece(from, pc); addPiece(to, promo); }
  else { removePiece(from, pc); addPiece(to, pc); }
  if (flags & 4) {
    const rook = side === 0 ? WR : BR;
    if (to > from) { removePiece(to + 1, rook); addPiece(to - 1, rook); }
    else { removePiece(to - 2, rook); addPiece(to + 1, rook); }
  }
  if (ep >= 0) { const i = Z_EP + (ep & 7); hLo ^= ZL[i]; hHi ^= ZH[i]; }
  ep = (flags & 8) ? (side === 0 ? from + 16 : from - 16) : -1;
  if (ep >= 0) { const i = Z_EP + (ep & 7); hLo ^= ZL[i]; hHi ^= ZH[i]; }
  const c2 = castling & CASTMASK[from] & CASTMASK[to];
  if (c2 !== castling) {
    hLo ^= ZL[Z_CAST + castling]; hHi ^= ZH[Z_CAST + castling];
    castling = c2;
    hLo ^= ZL[Z_CAST + castling]; hHi ^= ZH[Z_CAST + castling];
  }
  halfmove = (cap || (pc & 7) === 1) ? 0 : halfmove + 1;
  side ^= 1; hLo ^= ZL[Z_SIDE]; hHi ^= ZH[Z_SIDE];
}

function unmake(m: number, p: number): void {
  side ^= 1;
  const from = m & 127, to = (m >> 7) & 127, pc = (m >> 14) & 15;
  const cap = (m >> 18) & 15, promo = (m >> 22) & 15, flags = m >>> 26;
  if (flags & 4) {
    const rook = side === 0 ? WR : BR;
    if (to > from) { removePiece(to - 1, rook); addPiece(to + 1, rook); }
    else { removePiece(to + 1, rook); addPiece(to - 2, rook); }
  }
  if (promo) { removePiece(to, promo); addPiece(from, pc); }
  else { removePiece(to, pc); addPiece(from, pc); }
  if (cap) addPiece((flags & 2) ? (side === 0 ? to - 16 : to + 16) : to, cap);
  castling = uCast[p]; ep = uEp[p]; halfmove = uHalf[p];
  hLo = uHashL[p]; hHi = uHashH[p];
}

function makeNull(p: number): void {
  uHashL[p] = hLo; uHashH[p] = hHi; uEp[p] = ep; uHalf[p] = halfmove;
  if (ep >= 0) { const i = Z_EP + (ep & 7); hLo ^= ZL[i]; hHi ^= ZH[i]; }
  ep = -1; halfmove = 0;
  side ^= 1; hLo ^= ZL[Z_SIDE]; hHi ^= ZH[Z_SIDE];
}

function unmakeNull(p: number): void {
  side ^= 1; ep = uEp[p]; halfmove = uHalf[p];
  hLo = uHashL[p]; hHi = uHashH[p];
}

// ---------------------------------------------------------------- SEE

const seeGain = new Int32Array(64), seeSqs = new Int32Array(64), seePcs = new Int32Array(64);

function leastAttacker(to: number, s: number): number {
  const b = board, fwd = s === 0 ? -16 : 16;
  const pawn = s === 0 ? WP : BP;
  let t = to + fwd - 1;
  if (!(t & 0x88) && b[t] === pawn) return t;
  t = to + fwd + 1;
  if (!(t & 0x88) && b[t] === pawn) return t;
  const kn = s === 0 ? WN : BN, bi = s === 0 ? WB : BB;
  const ro = s === 0 ? WR : BR, qu = s === 0 ? WQ : BQ, kg = s === 0 ? WK : BK;
  for (let j = 0; j < 8; j++) { t = to + KN_D[j]; if (!(t & 0x88) && b[t] === kn) return t; }
  for (let j = 0; j < 4; j++) {
    const d = B_D[j];
    for (t = to + d; !(t & 0x88); t += d) {
      const c = b[t];
      if (c === 0) continue;
      if (c === bi || c === qu) return t;
      break;
    }
  }
  for (let j = 0; j < 4; j++) {
    const d = R_D[j];
    for (t = to + d; !(t & 0x88); t += d) {
      const c = b[t];
      if (c === 0) continue;
      if (c === ro || c === qu) return t;
      break;
    }
  }
  for (let j = 0; j < 8; j++) { t = to + KI_D[j]; if (!(t & 0x88) && b[t] === kg) return t; }
  return -1;
}

/** static exchange evaluation: true when the move does not lose material */
function seeGe(m: number): boolean {
  const to = (m >> 7) & 127;
  let from = m & 127;
  const flags = m >>> 26;
  const cap = (m >> 18) & 15;
  const csq = (flags & 2) ? (side === 0 ? to - 16 : to + 16) : to;
  seeGain[0] = cap ? SEEV[cap & 7] : 0;
  let toPiece = board[from], s = side, d = 0, n = 0;
  const toOrig = board[csq];
  board[csq] = 0;
  seeSqs[n] = from; seePcs[n] = toPiece; n++; board[from] = 0;
  for (;;) {
    d++;
    seeGain[d] = SEEV[toPiece & 7] - seeGain[d - 1];
    s ^= 1;
    from = leastAttacker(to, s);
    if (from < 0) break;
    toPiece = board[from];
    seeSqs[n] = from; seePcs[n] = toPiece; n++; board[from] = 0;
  }
  board[csq] = toOrig;
  for (let i = 0; i < n; i++) board[seeSqs[i]] = seePcs[i];
  while (--d) seeGain[d - 1] = -Math.max(-seeGain[d - 1], seeGain[d]);
  return seeGain[0] >= 0;
}

// ---------------------------------------------------------------- evaluation

const wpf = new Int32Array(8), bpf = new Int32Array(8);
const wMax = new Int32Array(8), bMin = new Int32Array(8);

function evalFast(): number {
  const ph = phase > 24 ? 24 : phase;
  const s = ((posMg * ph + posEg * (24 - ph)) / 24) | 0;
  return side === 0 ? s + 12 : -s + 12;
}

function evaluate(): number {
  wpf.fill(0); bpf.fill(0); wMax.fill(-1); bMin.fill(8);
  for (let k = 0; k < 64; k++) {
    const sq = SQS[k], pc = board[sq];
    if (pc === WP) { const f = sq & 7, r = sq >> 4; wpf[f]++; if (r > wMax[f]) wMax[f] = r; }
    else if (pc === BP) { const f = sq & 7, r = sq >> 4; bpf[f]++; if (r < bMin[f]) bMin[f] = r; }
  }
  const wk = kingSq[0], bk = kingSq[1];
  const wkf = wk & 7, wkr = wk >> 4, bkf = bk & 7, bkr = bk >> 4;
  let wB = 0, bB = 0, mgW = 0, egW = 0, mgB = 0, egB = 0;
  for (let k = 0; k < 64; k++) {
    const sq = SQS[k], pc = board[sq];
    if (pc === 0) continue;
    const t = pc & 7, f = sq & 7, r = sq >> 4;
    if (t === 1) {
      if (pc === WP) {
        if (wpf[f] > 1) { mgW -= 12; egW -= 18; }
        if ((f === 0 || wpf[f - 1] === 0) && (f === 7 || wpf[f + 1] === 0)) { mgW -= 12; egW -= 12; }
        if (f === 0 || bMin[f - 1] > r) {
          if (f === 7 || bMin[f + 1] > r) {
            if (bMin[f] > r) {
              const pf = f * 16 + 7, de = Math.max(Math.abs((bk & 7) - f), 7 - (bk >> 4));
              const dO = Math.max(Math.abs(wkf - f), 7 - wkr);
              mgW += PASMG[r]; egW += PASEG[r] + 5 * (de - dO);
            }
          }
        }
      } else {
        if (bpf[f] > 1) { mgB -= 12; egB -= 18; }
        if ((f === 0 || bpf[f - 1] === 0) && (f === 7 || bpf[f + 1] === 0)) { mgB -= 12; egB -= 12; }
        if (f === 0 || wMax[f - 1] < r) {
          if (f === 7 || wMax[f + 1] < r) {
            if (wMax[f] < r) {
              const de = Math.max(Math.abs((wk & 7) - f), wk >> 4);
              const dO = Math.max(Math.abs(bkf - f), bkr);
              mgB += PASMG[7 - r]; egB += PASEG[7 - r] + 5 * (de - dO);
            }
          }
        }
      }
    } else if (t === 2) {
      let c = 0;
      for (let j = 0; j < 8; j++) { const to = sq + KN_D[j]; if (!(to & 0x88) && (board[to] >>> 3) !== (pc >>> 3)) c++; }
      if (pc === WN) { mgW += 4 * c; egW += 4 * c; } else { mgB += 4 * c; egB += 4 * c; }
    } else if (t === 3) {
      if (pc === WB) wB++; else bB++;
      let c = 0;
      for (let j = 0; j < 4; j++) {
        const d = B_D[j];
        for (let to = sq + d; !(to & 0x88); to += d) { const q = board[to]; if (q !== 0) { if ((q >>> 3) !== (pc >>> 3)) c++; break; } c++; }
      }
      if (pc === WB) { mgW += 3 * c; egW += 3 * c; } else { mgB += 3 * c; egB += 3 * c; }
    } else if (t === 4) {
      if (pc === WR) {
        if (wpf[f] === 0) { if (bpf[f] === 0) { mgW += 22; egW += 12; } else { mgW += 10; egW += 5; } }
        if (r === 6) { mgW += 12; egW += 20; }
        let c = 0;
        for (let j = 0; j < 4; j++) {
          const d = R_D[j];
          for (let to = sq + d; !(to & 0x88); to += d) { const q = board[to]; if (q !== 0) { if ((q >>> 3) !== (pc >>> 3)) c++; break; } c++; }
        }
        mgW += 2 * c; egW += 2 * c;
      } else {
        if (bpf[f] === 0) { if (wpf[f] === 0) { mgB += 22; egB += 12; } else { mgB += 10; egB += 5; } }
        if (r === 1) { mgB += 12; egB += 20; }
        let c = 0;
        for (let j = 0; j < 4; j++) {
          const d = R_D[j];
          for (let to = sq + d; !(to & 0x88); to += d) { const q = board[to]; if (q !== 0) { if ((q >>> 3) !== (pc >>> 3)) c++; break; } c++; }
        }
        mgB += 2 * c; egB += 2 * c;
      }
    } else if (t === 5) {
      let c = 0;
      for (let j = 0; j < 8; j++) {
        const d = Q_D[j];
        for (let to = sq + d; !(to & 0x88); to += d) { const q = board[to]; if (q !== 0) { if ((q >>> 3) !== (pc >>> 3)) c++; break; } c++; }
      }
      if (pc === WQ) { mgW += c; egW += 2 * c; } else { mgB += c; egB += 2 * c; }
    }
  }
  if (wB >= 2) { mgW += 22; egW += 35; }
  if (bB >= 2) { mgB += 22; egB += 35; }
  // king shield and open files near the king (middlegame)
  if (wkr <= 1) {
    for (let ff = wkf - 1; ff <= wkf + 1; ff++) {
      if (ff < 0 || ff > 7) continue;
      const s1 = (wkr + 1) * 16 + ff;
      if (board[s1] === WP) mgW += 10;
      else if (board[s1 + 16] === WP) mgW += 4;
      else mgW -= 12;
      if (wpf[ff] === 0) mgW -= ff === wkf ? 18 : 10;
    }
  }
  if (bkr >= 6) {
    for (let ff = bkf - 1; ff <= bkf + 1; ff++) {
      if (ff < 0 || ff > 7) continue;
      const s1 = (bkr - 1) * 16 + ff;
      if (board[s1] === BP) mgB += 10;
      else if (board[s1 - 16] === BP) mgB += 4;
      else mgB -= 12;
      if (bpf[ff] === 0) mgB -= ff === bkf ? 18 : 10;
    }
  }
  const ph = phase > 24 ? 24 : phase;
  const sMg = posMg + mgW - mgB, sEg = posEg + egW - egB;
  const s = ((sMg * ph + sEg * (24 - ph)) / 24) | 0;
  return side === 0 ? s + 12 : -s + 12;
}

// ---------------------------------------------------------------- transposition table

const TT_BITS = 20;                       // buckets; two entries each
const TT_MASK = (1 << TT_BITS) - 1;
const ttKey = new Int32Array(2 << TT_BITS);
const ttMoveArr = new Int32Array(2 << TT_BITS);
const ttScoreArr = new Int16Array(2 << TT_BITS);
const ttDepthArr = new Int8Array(2 << TT_BITS);
const ttFlagArr = new Uint8Array(2 << TT_BITS);   // 0 empty, 1 upper, 2 lower, 3 exact
const ttAgeArr = new Uint8Array(2 << TT_BITS);
let ttAge = 1;

const F_UPPER = 1, F_LOWER = 2, F_EXACT = 3;

function ttProbe(ply: number, depth: number, alpha: number, beta: number): number {
  // returns a usable score, or NaN; sets ttMove
  const i0 = (hLo & TT_MASK) * 2;
  for (let k = 0; k < 2; k++) {
    const i = i0 + k;
    if (ttFlagArr[i] === 0 || ttKey[i] !== hHi) continue;
    ttMove = ttMoveArr[i];
    if (ttDepthArr[i] >= depth) {
      let s = ttScoreArr[i];
      if (s > MATE_BOUND) s -= ply; else if (s < -MATE_BOUND) s += ply;
      const fl = ttFlagArr[i];
      if (fl === F_EXACT || (fl === F_LOWER && s >= beta) || (fl === F_UPPER && s <= alpha)) return s;
    }
    return NaN;
  }
  return NaN;
}

function ttStore(ply: number, depth: number, score: number, flag: number, m: number): void {
  let s = score;
  if (s > MATE_BOUND) s += ply; else if (s < -MATE_BOUND) s -= ply;
  const i0 = (hLo & TT_MASK) * 2;
  let idx = -1;
  for (let k = 0; k < 2; k++) {
    const i = i0 + k;
    if (ttFlagArr[i] !== 0 && ttKey[i] === hHi) { idx = i; break; }
  }
  if (idx < 0) {
    const a = i0, b = i0 + 1;
    if (ttFlagArr[a] === 0 || ttAgeArr[a] !== ttAge) idx = a;
    else if (ttFlagArr[b] === 0 || ttAgeArr[b] !== ttAge) idx = b;
    else idx = ttDepthArr[a] <= ttDepthArr[b] ? a : b;
  }
  ttKey[idx] = hHi; ttMoveArr[idx] = m; ttScoreArr[idx] = s; ttDepthArr[idx] = depth;
  ttFlagArr[idx] = flag; ttAgeArr[idx] = ttAge;
}

// ---------------------------------------------------------------- search state

let ttMove = 0;
let nodes = 0;
let stopped = false;
let hardDeadline = 0;
const killers = new Int32Array(MAXPLY * 2);
const history = new Int32Array(128 * 128);
const histLo = new Int32Array(1024), histHi = new Int32Array(1024);
let histBase = 0;
let rootBest = 0;

function checkTime(): void {
  if (Date.now() >= hardDeadline) stopped = true;
}

function isRep(ply: number): boolean {
  if (halfmove < 4) return false;
  const cur = histBase + ply;
  for (let i = cur - 4; i >= cur - halfmove; i -= 2)
    if (histLo[i] === hLo && histHi[i] === hHi) return true;
  return false;
}

function scoreMoves(p: number, n: number, ttm: number): void {
  const base = p << 8, k1 = killers[p << 1], k2 = killers[(p << 1) + 1];
  for (let i = 0; i < n; i++) {
    const m = moveBuf[base + i];
    if (m === ttm) { scoreBuf[base + i] = 3000000; continue; }
    const cap = (m >> 18) & 15, promo = (m >> 22) & 15;
    let sc: number;
    if (cap || promo) {
      let v = cap ? SEEV[cap & 7] : 0;
      if (promo) v += SEEV[promo & 7] - 100;
      const a = SEEV[(m >> 14) & 7];
      sc = seeGe(m) ? 2000000 + v * 16 - a : 100000 + v * 16 - a;
    } else if (m === k1) sc = 1500000;
    else if (m === k2) sc = 1490000;
    else sc = history[(m & 127) * 128 + ((m >> 7) & 127)];
    scoreBuf[base + i] = sc;
  }
}

function qsearch(alpha: number, beta: number, ply: number): number {
  nodes++;
  if ((nodes & 1023) === 0) checkTime();
  if (stopped) return 0;
  const us = side, them = us ^ 1;
  const inChk = attacked(kingSq[us], them);
  if (ply >= MAXPLY - 1) return evaluate();

  ttMove = 0;
  const tts = ttProbe(ply, 0, alpha, beta);
  if (tts === tts) return tts;

  let best = -INF;
  if (!inChk) {
    best = evalFast();
    if (best >= beta) return best;
    if (best > alpha) alpha = best;
  }
  const n = genMoves(ply, !inChk);
  const base = ply << 8;
  scoreMoves(ply, n, ttMove);
  for (let i = 0; i < n; i++) {
    let bi = i, bs = scoreBuf[base + i];
    for (let j = i + 1; j < n; j++) { const s = scoreBuf[base + j]; if (s > bs) { bs = s; bi = j; } }
    if (bi !== i) {
      const tm = moveBuf[base + bi]; moveBuf[base + bi] = moveBuf[base + i]; moveBuf[base + i] = tm;
      scoreBuf[base + bi] = scoreBuf[base + i]; scoreBuf[base + i] = bs;
    }
    const m = moveBuf[base + i];
    if (!inChk) {
      if (bs < 200000) continue;                      // losing capture
      if (best > -INF && !(m === ttMove)) {
        const cap = (m >> 18) & 15;
        let gain = cap ? SEEV[cap & 7] : 0;
        if ((m >> 22) & 15) gain += 800;
        if (best + gain + 180 <= alpha) continue;     // delta pruning
      }
    }
    make(m, ply);
    if (attacked(kingSq[us], them)) { unmake(m, ply); continue; }
    histLo[histBase + ply + 1] = hLo; histHi[histBase + ply + 1] = hHi;
    const s = -qsearch(-beta, -alpha, ply + 1);
    unmake(m, ply);
    if (stopped) return 0;
    if (s > best) {
      best = s;
      if (s > alpha) {
        alpha = s;
        if (alpha >= beta) break;
      }
    }
  }
  if (best === -INF) return -MATE + ply;             // checkmated
  if (inChk && best > alpha && best < beta) ttStore(ply, 0, best, F_EXACT, 0);
  return best;
}

function ab(depth: number, alpha: number, beta: number, isPV: boolean, ply: number, canNull: boolean): number {
  if (stopped) return 0;
  nodes++;
  if ((nodes & 1023) === 0) checkTime();
  const us = side, them = us ^ 1;
  const inChk = attacked(kingSq[us], them);
  if (inChk && depth < MAXPLY - 2) depth++;
  if (depth <= 0 || ply >= MAXPLY - 1) return qsearch(alpha, beta, ply);

  if (alpha < -MATE + ply) alpha = -MATE + ply;
  if (beta > MATE - ply - 1) beta = MATE - ply - 1;
  if (alpha >= beta) return alpha;

  if (isRep(ply) || halfmove >= 100) return 0;

  ttMove = 0;
  const tts = ttProbe(ply, depth, alpha, beta);
  if (tts === tts) return tts;

  let ev = 0, haveEv = false;

  // reverse futility pruning
  if (!isPV && !inChk && depth <= 7) {
    ev = evaluate(); haveEv = true;
    if (ev - 70 * depth >= beta && beta < MATE_BOUND && ev < MATE_BOUND) return ev;
  }

  // null move pruning
  if (canNull && !inChk && depth >= 3 && npm[us] > 0) {
    if (!haveEv) { ev = evaluate(); haveEv = true; }
    if (ev >= beta) {
      const R = 2 + (depth >> 3) + (ev - beta > 150 ? 1 : 0);
      makeNull(ply);
      histLo[histBase + ply + 1] = hLo; histHi[histBase + ply + 1] = hHi;
      let s = -ab(depth - 1 - R, -beta, -beta + 1, false, ply + 1, false);
      unmakeNull(ply);
      if (stopped) return 0;
      if (s >= beta) return s > MATE_BOUND ? beta : s;
    }
  }

  const n = genMoves(ply, false);
  const base = ply << 8;
  scoreMoves(ply, n, ttMove);

  let pruning = false;
  if (!isPV && !inChk && depth <= 6 && alpha > -MATE_BOUND + 200) {
    if (!haveEv) { ev = evaluate(); haveEv = true; }
    pruning = ev + 90 + 110 * depth <= alpha;
  }

  let best = -INF, bestMove = 0, legal = 0, raised = false;
  const alphaOrig = alpha;
  const k1 = killers[ply << 1], k2 = killers[(ply << 1) + 1];
  for (let i = 0; i < n; i++) {
    let bi = i, bs = scoreBuf[base + i];
    for (let j = i + 1; j < n; j++) { const s = scoreBuf[base + j]; if (s > bs) { bs = s; bi = j; } }
    if (bi !== i) {
      const tm = moveBuf[base + bi]; moveBuf[base + bi] = moveBuf[base + i]; moveBuf[base + i] = tm;
      scoreBuf[base + bi] = scoreBuf[base + i]; scoreBuf[base + i] = bs;
    }
    const m = moveBuf[base + i];
    const quiet = ((m >> 18) & 15) === 0 && ((m >> 22) & 15) === 0;

    if (pruning && best > -INF && !raised) {
      if (quiet) {
        if (ev + 160 + 120 * depth <= alpha) continue;
        if (depth <= 3 && i >= 4 + depth * depth * 2) continue;
      } else if (bs < 200000) continue;
    }

    make(m, ply);
    if (attacked(kingSq[us], them)) { unmake(m, ply); continue; }
    legal++;
    histLo[histBase + ply + 1] = hLo; histHi[histBase + ply + 1] = hHi;

    let s: number;
    if (legal === 1) {
      s = -ab(depth - 1, -beta, -alpha, isPV, ply + 1, true);
    } else {
      let r = 0;
      if (depth >= 3 && legal > 3 && quiet && !inChk) {
        r = (0.5 + Math.log(depth) * Math.log(legal) / 2.2) | 0;
        if (m === k1 || m === k2) r--;
        if (!isPV) r++;
        if (r >= depth - 1) r = depth - 2;
        if (r < 0) r = 0;
      }
      s = -ab(depth - 1 - r, -alpha - 1, -alpha, false, ply + 1, true);
      if (r > 0 && s > alpha && !stopped) s = -ab(depth - 1, -alpha - 1, -alpha, false, ply + 1, true);
      if (s > alpha && s < beta && !stopped) s = -ab(depth - 1, -beta, -alpha, true, ply + 1, true);
    }
    unmake(m, ply);
    if (stopped) return 0;
    if (s > best) {
      best = s; bestMove = m;
      if (s > alpha) {
        raised = true; alpha = s;
        if (alpha >= beta) {
          if (quiet) {
            if (k1 !== m) { killers[(ply << 1) + 1] = k1; killers[ply << 1] = m; }
            const hi = (m & 127) * 128 + ((m >> 7) & 127);
            history[hi] += depth * depth;
          }
          break;
        }
      }
    }
  }
  if (legal === 0) return inChk ? -MATE + ply : 0;
  const flag = !raised ? F_UPPER : (best >= beta ? F_LOWER : F_EXACT);
  ttStore(ply, depth, best, flag, bestMove);
  return best;
}

// ---------------------------------------------------------------- root

const rootScore = new Int32Array(256);
let rootN = 0;

function rootSearch(depth: number, alpha: number, beta: number): number {
  let best = -INF;
  const us = side;
  for (let i = 0; i < rootN; i++) {
    let bi = i, bs = rootScore[i];
    for (let j = i + 1; j < rootN; j++) { const s = rootScore[j]; if (s > bs) { bs = s; bi = j; } }
    if (bi !== i) {
      const tm = moveBuf[bi]; moveBuf[bi] = moveBuf[i]; moveBuf[i] = tm;
      rootScore[bi] = rootScore[i]; rootScore[i] = bs;
    }
    const m = moveBuf[i];
    make(m, 0);
    let s: number;
    if (i === 0) {
      s = -ab(depth - 1, -beta, -alpha, true, 1, true);
    } else {
      s = -ab(depth - 1, -alpha - 1, -alpha, false, 1, true);
      if (s > alpha && s < beta && !stopped) s = -ab(depth - 1, -beta, -alpha, true, 1, true);
    }
    unmake(m, 0);
    if (stopped) return best;
    rootScore[i] = s;
    if (s > best) {
      best = s;
      if (s > alpha) {
        alpha = s; rootBest = m;
        if (alpha >= beta) break;
      }
    }
  }
  return best;
}

/** searches the current position; returns the best move (0 when there is none) */
function search(budgetMs: number): number {
  stopped = false; nodes = 0; ttAge = (ttAge + 1) & 255 || 1;
  killers.fill(0);
  for (let i = 0; i < history.length; i++) history[i] >>= 1;
  const start = Date.now();
  hardDeadline = start + budgetMs;

  const pseudo = genMoves(0, false);
  rootN = 0;
  for (let i = 0; i < pseudo; i++) {
    const m = moveBuf[i];
    make(m, 0);
    const ok = !attacked(kingSq[side ^ 1], side);
    unmake(m, 0);
    if (ok) moveBuf[rootN++] = m;
  }
  if (rootN === 0) return 0;
  histLo[histBase] = hLo; histHi[histBase] = hHi;
  if (rootN === 1) return moveBuf[0];

  ttMove = 0;
  ttProbe(0, -1, -INF, INF);
  scoreMoves(0, rootN, ttMove);
  for (let i = 0; i < rootN; i++) rootScore[i] = scoreBuf[i];
  rootBest = moveBuf[0];

  let prevScore = 0, depth = 1;
  const soft = budgetMs * 0.45;
  for (; depth < MAXPLY - 2; depth++) {
    let alpha = -INF, beta = INF, delta = 25;
    if (depth >= 5 && Math.abs(prevScore) < MATE_BOUND) { alpha = prevScore - delta; beta = prevScore + delta; }
    let score = prevScore;
    for (;;) {
      score = rootSearch(depth, alpha, beta);
      if (stopped) break;
      if (score <= alpha) {
        beta = (alpha + beta) >> 1;
        alpha = Math.max(-INF, score - delta);
        delta = Math.min(delta * 3, 1000);
      } else if (score >= beta) {
        beta = Math.min(INF, score + delta);
        delta = Math.min(delta * 3, 1000);
      } else break;
    }
    if (stopped) break;
    prevScore = score;
    if (Date.now() - start > soft) break;
    if (Math.abs(score) > MATE_BOUND && depth >= Math.abs(MATE - score)) break;
  }
  lastDepth = depth; lastScore = prevScore;
  return rootBest;
}
let lastDepth = 0, lastScore = 0;

// ---------------------------------------------------------------- perft / bench

function perft(depth: number, ply: number): number {
  if (depth === 0) return 1;
  const n = genMoves(ply, false), us = side;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    const m = moveBuf[(ply << 8) + i];
    make(m, ply);
    if (!attacked(kingSq[us], us ^ 1)) cnt += depth === 1 ? 1 : perft(depth - 1, ply + 1);
    unmake(m, ply);
  }
  return cnt;
}

// ---------------------------------------------------------------- game tracking

// The runner's FEN carries no move clock, so the halfmove clock and the game's
// position history (for repetition detection) are tracked across requests.
const gameLo = new Int32Array(1024), gameHi = new Int32Array(1024);
let gameN = 0;
let predBoard: Int8Array | null = null;
let predHalf = 0;
let lastReqHalf = 0;
let totalThinkMs = 0;

function pushGame(): void {
  if (gameN >= 1024) return;
  gameLo[gameN] = hLo; gameHi[gameN] = hHi;
  gameN++;
}

function algebraic(sq: number): string {
  return 'abcdefgh'[sq & 7] + String((sq >> 4) + 1);
}

function choose(fen: string, budgetMs: number): Record<string, string> | null {
  const t0 = Date.now();
  const hasClock = setPosition(fen);

  if (gameN > 0 && gameLo[gameN - 1] === hLo && gameHi[gameN - 1] === hHi) {
    halfmove = lastReqHalf;                // same position re-requested (retry)
  } else {
    if (!hasClock && predBoard !== null) {
      // infer the opponent's move from the difference with our predicted board
      let zeroing = false, c1 = 0, c2 = 0;
      for (let k = 0; k < 64; k++) {
        const sq = SQS[k], a = predBoard[sq], b = board[sq];
        if (a !== 0) c1++;
        if (b !== 0) c2++;
        if (a !== b && ((a & 7) === 1 || (b & 7) === 1)) zeroing = true;
      }
      if (c1 !== c2) zeroing = true;
      halfmove = zeroing ? 0 : predHalf + 1;
    } else if (!hasClock) {
      halfmove = 0;
    }
    pushGame();
    lastReqHalf = halfmove;
  }
  histBase = gameN;
  for (let i = 0; i < gameN; i++) { histLo[i] = gameLo[i]; histHi[i] = gameHi[i]; }

  let budget = budgetMs;
  if (totalThinkMs > 70000) budget = Math.min(budget, 300);
  if (totalThinkMs > 95000) budget = Math.min(budget, 100);

  const m = search(budget);
  totalThinkMs += Date.now() - t0;
  if (m === 0) return null;

  // remember the position after our move so the next request can be diffed
  make(m, 0);
  predBoard = new Int8Array(board);
  predHalf = halfmove;
  pushGame();

  const out: Record<string, string> = { type: 'move', from: algebraic(m & 127), to: algebraic((m >> 7) & 127) };
  const promo = ((m >> 22) & 15) & 7;
  if (promo) out.promotion = ' nbrq'[promo];
  return out;
}

// ---------------------------------------------------------------- main

const argv = process.argv.slice(2);
const budgetArg = argv.indexOf('--budget-ms');
const budgetMs = budgetArg >= 0 ? parseInt(argv[budgetArg + 1], 10) : 820;

function debugMain(): void {
  if (argv[0] === '--perft') {
    const depth = parseInt(argv[1] || '4', 10);
    const fen = argv[2] || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    setPosition(fen);
    const t = Date.now();
    let total = 0;
    for (let d = 1; d <= depth; d++) { total = perft(d, 0); console.log(`perft(${d}) = ${total}`); }
    console.log(`${Date.now() - t} ms`);
    return;
  }
  if (argv[0] === '--bench' || argv[0] === '--search') {
    const ms = parseInt(argv[1] || '1000', 10);
    const fen = argv[2] || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    setPosition(fen);
    const t = Date.now();
    const m = search(ms);
    const el = Date.now() - t;
    console.log(`${algebraic(m & 127)}${algebraic((m >> 7) & 127)} depth ${lastDepth} score ${lastScore} nodes ${nodes} ${(nodes * 1000 / el / 1000).toFixed(0)}k nps ${el} ms`);
    return;
  }
  console.error('unknown debug option');
}

if (argv.length > 0) {
  debugMain();
} else {
  const budgetArg = argv.indexOf('--budget-ms');
  let line = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    line += chunk;
    let nl = line.indexOf('\n');
    while (nl >= 0) {
      const req = line.slice(0, nl);
      line = line.slice(nl + 1);
      nl = line.indexOf('\n');
      handleLine(req);
    }
  });
  process.stdin.on('end', () => process.exit(0));
}

function handleLine(req: string): void {
  const trimmed = req.trim();
  if (!trimmed) return;
  let msg: any;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.type !== 'choose') return;
  const legal: string[] = Array.isArray(msg.legal_moves) ? msg.legal_moves : [];
  let out: any = null;
  if (msg.error && legal.length > 0) {
    out = { type: 'move', san: legal[0] };
  } else {
    try {
      out = choose(String(msg.fen), budgetMs);
    } catch (e) {
      console.error('search failed: ' + (e as Error).message);
    }
    if (out === null && legal.length > 0) out = { type: 'move', san: legal[0] };
  }
  if (out === null) return;
  process.stdout.write(JSON.stringify(out) + '\n');
}
