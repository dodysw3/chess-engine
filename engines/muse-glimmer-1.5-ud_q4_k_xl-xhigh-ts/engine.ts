// muse~glimmer-1.5-ud_q4_k_xl-xhigh-ts — TypeScript chess engine.
// JSON-lines external engine (see ENGINES.md): reads {"type":"choose",...}
// requests on stdin, replies {"type":"move",...} on stdout.
// Search: iterative-deepening negamax alpha-beta, transposition table,
// null-move pruning, late-move reductions, killer/history ordering,
// check extensions, quiescence search. Eval: tapered piece-square tables
// + pawn structure + bishop pair. Written from scratch.
//
// Usage: bun engine.ts [--budget-ms N] [--selftest] [--perft DEPTH [FEN]]

const VERSION = "1.0.0";

// Piece codes: 1=P 2=N 3=B 4=R 5=Q 6=K (white); +8 for black.
const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;
const isWhite = (p: number) => p > 0 && p < 8;
const isBlack = (p: number) => p > 8 && p < 15;
const ptype = (p: number) => (p > 8 ? p - 8 : p);
const VAL = [0, 100, 320, 330, 500, 900, 0, 0, 0, 100, 320, 330, 500, 900, 0];
const PROMO_LETTER = ["", "", "n", "b", "r", "q", ""]; // by piece type

// Move flags.
const F_DOUBLE = 1, F_EP = 2, F_CK = 4, F_CQ = 8;
const mFrom = (m: number) => m & 63;
const mTo = (m: number) => (m >> 6) & 63;
const mPromo = (m: number) => (m >> 12) & 7;
const mFlag = (m: number) => m >> 16;
const makeMove = (f: number, t: number, promo = 0, flag = 0) =>
  f | (t << 6) | (promo << 12) | (flag << 16);
const sqName = (sq: number) => "abcdefgh"[sq & 7] + (8 - (sq >> 3));

// ---------------- Piece-square tables (index 0 = a8 .. 63 = h1) ----------
const PST_P_MG = [
  0, 0, 0, 0, 0, 0, 0, 0,
  50, 50, 50, 50, 50, 50, 50, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
  5, 5, 10, 25, 25, 10, 5, 5,
  0, 0, 0, 20, 20, 0, 0, 0,
  5, -5, -10, 0, 0, -10, -5, 5,
  5, 10, 10, -20, -20, 10, 10, 5,
  0, 0, 0, 0, 0, 0, 0, 0,
];
const PST_N = [
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -30, 5, 15, 20, 20, 15, 5, -30,
  -30, 0, 15, 20, 20, 15, 0, -30,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -40, -20, 0, 5, 5, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50,
];
const PST_B = [
  -20, -10, -10, -10, -10, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 10, 10, 5, 0, -10,
  -10, 5, 5, 10, 10, 5, 5, -10,
  -10, 0, 10, 10, 10, 10, 0, -10,
  -10, 10, 10, 10, 10, 10, 10, -10,
  -10, 5, 0, 0, 0, 0, 5, -10,
  -20, -10, -10, -10, -10, -10, -10, -20,
];
const PST_R = [
  0, 0, 0, 0, 0, 0, 0, 0,
  5, 10, 10, 10, 10, 10, 10, 5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  0, 0, 0, 5, 5, 0, 0, 0,
];
const PST_Q = [
  -20, -10, -10, -5, -5, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -5, 0, 5, 5, 5, 5, 0, -5,
  0, 0, 5, 5, 5, 5, 0, -5,
  -10, 5, 5, 5, 5, 5, 0, -10,
  -10, 0, 5, 0, 0, 0, 0, -10,
  -20, -10, -10, -5, -5, -10, -10, -20,
];
const PST_K_MG = [
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -20, -30, -30, -40, -40, -30, -30, -20,
  -10, -20, -20, -20, -20, -20, -20, -10,
  20, 20, 0, 0, 0, 0, 20, 20,
  20, 30, 10, 0, 0, 10, 30, 20,
];
const PST_K_EG = [
  -50, -40, -30, -20, -20, -30, -40, -50,
  -30, -20, -10, 0, 0, -10, -20, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -30, 0, 0, 0, 0, -30, -30,
  -50, -30, -30, -30, -30, -30, -30, -50,
];
// PST[type][sq], white perspective (0=a8). Black mirrored vertically (^56).
const PST_MG: Int16Array[] = [];
const PST_EG: Int16Array[] = [];
for (const t of [0, 1, 2, 3, 4, 5, 6]) { PST_MG.push(new Int16Array(64)); PST_EG.push(new Int16Array(64)); }
PST_MG[P].set(PST_P_MG); PST_EG[P].set(PST_P_MG);
PST_MG[N].set(PST_N); PST_EG[N].set(PST_N);
PST_MG[B].set(PST_B); PST_EG[B].set(PST_B);
PST_MG[R].set(PST_R); PST_EG[R].set(PST_R);
PST_MG[Q].set(PST_Q); PST_EG[Q].set(PST_Q);
PST_MG[K].set(PST_K_MG); PST_EG[K].set(PST_K_EG);

// ---------------- Zobrist ----------------
const Z: Uint32Array[] = []; // Z[pieceCode-1][sq]
{
  let s = 0x9e3779b9 >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s; };
  for (let c = 0; c < 14; c++) { const a = new Uint32Array(64); for (let i = 0; i < 64; i++) a[i] = rnd(); Z.push(a); }
}
const Z_CASTLE = new Uint32Array(16);
const Z_EP = new Uint32Array(8);
const Z_SIDE = 0x1234567;
{
  let s = 0x85ebca6b >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s; };
  for (let i = 0; i < 16; i++) Z_CASTLE[i] = rnd();
  for (let i = 0; i < 8; i++) Z_EP[i] = rnd();
}
const zIdx = (code: number) => code - 1; // codes 1..6, 9..14 -> 0..5, 8..13

// ---------------- Board state ----------------
const board = new Int8Array(64);
let sideWhite = true; // side to move
let castling = 0;     // 1=K 2=Q 4=k 8=q
let ep = -1;          // ep target square or -1
let halfmove = 0;
let kingSq = [60, 4]; // [white, black]
let hash = 0;
// Non-pawn material per side (for null-move gating).
const nonPawnMat = [0, 0];

const CASTLE_MASK = new Uint8Array(64);
CASTLE_MASK[60] = 0b0011; CASTLE_MASK[0] = 0b1000; CASTLE_MASK[7] = 0b0100;
CASTLE_MASK[4] = 0b1100; CASTLE_MASK[56] = 0b0010; CASTLE_MASK[63] = 0b0001;

function computeHash(): number {
  let h = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq];
    if (p !== 0) h ^= Z[zIdx(p)][sq];
  }
  h ^= Z_CASTLE[castling];
  if (ep >= 0) h ^= Z_EP[ep & 7];
  if (!sideWhite) h ^= Z_SIDE;
  return h >>> 0;
}

function parseFen(fen: string) {
  const parts = fen.trim().split(/\s+/);
  board.fill(0);
  const rows = parts[0].split("/");
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of rows[r]) {
      if (ch >= "1" && ch <= "8") { f += +ch; continue; }
      const t = "pnbrqk".indexOf(ch.toLowerCase()) + 1;
      board[r * 8 + f] = ch === ch.toUpperCase() ? t : t + 8;
      f++;
    }
  }
  sideWhite = parts[1] === "w" || parts[1] === "white";
  castling = 0;
  if (parts[2] && parts[2] !== "-") {
    if (parts[2].includes("K")) castling |= 1;
    if (parts[2].includes("Q")) castling |= 2;
    if (parts[2].includes("k")) castling |= 4;
    if (parts[2].includes("q")) castling |= 8;
  }
  ep = parts[3] && parts[3] !== "-" ? (parts[3].charCodeAt(0) - 97) + (8 - +parts[3][1]) * 8 : -1;
  halfmove = parts[4] ? parseInt(parts[4], 10) || 0 : 0;
  kingSq = [60, 4];
  nonPawnMat[0] = nonPawnMat[1] = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq];
    if (p === K) kingSq[0] = sq; else if (p === K + 8) kingSq[1] = sq;
    if (p !== 0 && ptype(p) > P) nonPawnMat[isWhite(p) ? 0 : 1] += VAL[p];
  }
  hash = computeHash();
}

// ---------------- Attack detection ----------------
const KNIGHT_DF = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
const KING_DF = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
const KNIGHT_D = [-17, -15, -10, -6, 6, 10, 15, 17];
const KING_D = [-9, -8, -7, -1, 1, 7, 8, 9];
const ORTHO = [-8, -1, 1, 8];
const DIAG = [-9, -7, 7, 9];

function attacked(sq: number, byWhite: boolean): boolean {
  const f = sq & 7;
  // Pawns: a white pawn attacks from sq+7 (file-1) and sq+9 (file+1).
  if (byWhite) {
    if (f > 0 && sq + 7 < 64 && board[sq + 7] === P) return true;
    if (f < 7 && sq + 9 < 64 && board[sq + 9] === P) return true;
  } else {
    if (f > 0 && sq - 9 >= 0 && board[sq - 9] === P + 8) return true;
    if (f < 7 && sq - 7 >= 0 && board[sq - 7] === P + 8) return true;
  }
  const knight = byWhite ? N : N + 8;
  const r = sq >> 3;
  for (const [dr, df] of KNIGHT_DF) {
    const nr = r + dr, nf = f + df;
    if (nr < 0 || nr > 7 || nf < 0 || nf > 7) continue;
    if (board[nr * 8 + nf] === knight) return true;
  }
  const king = byWhite ? K : K + 8;
  for (const [dr, df] of KING_DF) {
    const nr = r + dr, nf = f + df;
    if (nr < 0 || nr > 7 || nf < 0 || nf > 7) continue;
    if (board[nr * 8 + nf] === king) return true;
  }
  const rook = byWhite ? R : R + 8, bishop = byWhite ? B : B + 8, queen = byWhite ? Q : Q + 8;
  for (const d of ORTHO) {
    let t = sq + d;
    while (t >= 0 && t < 64) {
      if (d === -1 && (t & 7) === 7) break;
      if (d === 1 && (t & 7) === 0) break;
      const p = board[t];
      if (p !== 0) { if (p === rook || p === queen) return true; break; }
      t += d;
    }
  }
  for (const d of DIAG) {
    let t = sq + d;
    while (t >= 0 && t < 64) {
      if (d === -9 && (t & 7) === 7) break;
      if (d === -7 && (t & 7) === 0) break;
      if (d === 7 && (t & 7) === 7) break;
      if (d === 9 && (t & 7) === 0) break;
      const p = board[t];
      if (p !== 0) { if (p === bishop || p === queen) return true; break; }
      t += d;
    }
  }
  return false;
}
const inCheck = () => attacked(kingSq[sideWhite ? 0 : 1], !sideWhite);
// After make(), sideWhite has flipped: test the mover's king for legality.
const moverInCheck = () => attacked(kingSq[sideWhite ? 1 : 0], sideWhite);

// ---------------- Pseudo-legal generation ----------------
function genPseudo(out: Int32Array): number {
  let n = 0;
  const white = sideWhite;
  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq];
    if (p === 0 || (white ? !isWhite(p) : !isBlack(p))) continue;
    const t = ptype(p), f = sq & 7;
    if (t === P) {
      const dir = white ? -8 : 8;
      const startRow = white ? 6 : 1;
      const lastRow = white ? 0 : 7;
      const one = sq + dir;
      if (one >= 0 && one < 64 && board[one] === 0) {
        if ((one >> 3) === lastRow) {
          for (const pr of [Q, R, B, N]) out[n++] = makeMove(sq, one, pr);
        } else {
          out[n++] = makeMove(sq, one);
          const two = sq + 2 * dir;
          if ((sq >> 3) === startRow && board[two] === 0) out[n++] = makeMove(sq, two, 0, F_DOUBLE);
        }
      }
      for (const df of [-1, 1]) {
        if (f + df < 0 || f + df > 7) continue;
        const to = sq + dir + df;
        if (to < 0 || to > 63) continue;
        const tp = board[to];
        if (tp !== 0 && (white ? isBlack(tp) : isWhite(tp))) {
          if ((to >> 3) === lastRow) {
            for (const pr of [Q, R, B, N]) out[n++] = makeMove(sq, to, pr);
          } else out[n++] = makeMove(sq, to);
        } else if (to === ep) {
          out[n++] = makeMove(sq, to, 0, F_EP);
        }
      }
    } else if (t === N || t === K) {
      const r = sq >> 3;
      for (const [dr, df] of t === N ? KNIGHT_DF : KING_DF) {
        const nr = r + dr, nf = f + df;
        if (nr < 0 || nr > 7 || nf < 0 || nf > 7) continue;
        const to = nr * 8 + nf, tp = board[to];
        if (tp === 0 || (white ? isBlack(tp) : isWhite(tp))) out[n++] = makeMove(sq, to);
      }
    } else {
      const dirs = t === B ? DIAG : t === R ? ORTHO : [...ORTHO, ...DIAG];
      for (const d of dirs) {
        let to = sq + d;
        while (to >= 0 && to < 64) {
          if (d === -1 && (to & 7) === 7) break;
          if (d === 1 && (to & 7) === 0) break;
          if (d === -9 && (to & 7) === 7) break;
          if (d === -7 && (to & 7) === 0) break;
          if (d === 7 && (to & 7) === 7) break;
          if (d === 9 && (to & 7) === 0) break;
          const tp = board[to];
          if (tp === 0) out[n++] = makeMove(sq, to);
          else { if (white ? isBlack(tp) : isWhite(tp)) out[n++] = makeMove(sq, to); break; }
          to += d;
        }
      }
    }
  }
  // Castling.
  if (white) {
    if ((castling & 1) && board[60] === K && board[61] === 0 && board[62] === 0 && board[63] === R
        && !attacked(60, false) && !attacked(61, false) && !attacked(62, false))
      out[n++] = makeMove(60, 62, 0, F_CK);
    if ((castling & 2) && board[60] === K && board[59] === 0 && board[58] === 0 && board[57] === 0 && board[56] === R
        && !attacked(60, false) && !attacked(59, false) && !attacked(58, false))
      out[n++] = makeMove(60, 58, 0, F_CQ);
  } else {
    if ((castling & 4) && board[4] === K + 8 && board[5] === 0 && board[6] === 0 && board[7] === R + 8
        && !attacked(4, true) && !attacked(5, true) && !attacked(6, true))
      out[n++] = makeMove(4, 6, 0, F_CK);
    if ((castling & 8) && board[4] === K + 8 && board[3] === 0 && board[2] === 0 && board[1] === 0 && board[0] === R + 8
        && !attacked(4, true) && !attacked(3, true) && !attacked(2, true))
      out[n++] = makeMove(4, 2, 0, F_CQ);
  }
  return n;
}
// ---------------- Make / unmake ----------------
const U_CAP = new Int8Array(1024), U_CASTLE = new Int16Array(1024),
  U_EP = new Int16Array(1024), U_HALF = new Int16Array(1024),
  U_HASH = new Uint32Array(1024);
let uPly = 0;

function make(m: number) {
  const from = mFrom(m), to = mTo(m), promo = mPromo(m), flag = mFlag(m);
  const us = sideWhite ? 0 : 1, them = 1 - us;
  const piece = board[from];
  U_CAP[uPly] = 0; U_CASTLE[uPly] = castling; U_EP[uPly] = ep;
  U_HALF[uPly] = halfmove; U_HASH[uPly] = hash; uPly++;
  let captured = 0;
  if (flag === F_EP) captured = board[to + (us === 0 ? 8 : -8)];
  else captured = board[to];
  U_CAP[uPly - 1] = captured;
  hash ^= Z[zIdx(piece)][from];
  if (captured !== 0) {
    if (flag === F_EP) { board[to + (us === 0 ? 8 : -8)] = 0; hash ^= Z[zIdx(captured)][to + (us === 0 ? 8 : -8)]; }
    else hash ^= Z[zIdx(captured)][to];
    if (ptype(captured) > P) nonPawnMat[them] -= VAL[captured];
  }
  const placed = promo ? (us === 0 ? promo : promo + 8) : piece;
  board[from] = 0; board[to] = placed;
  hash ^= Z[zIdx(placed)][to];
  if (promo && promo > P) nonPawnMat[us] += VAL[placed];
  if (flag === F_CK) {
    const rf = us === 0 ? 63 : 7, rt = us === 0 ? 61 : 5;
    const rook = board[rf]; board[rf] = 0; board[rt] = rook;
    hash ^= Z[zIdx(rook)][rf] ^ Z[zIdx(rook)][rt];
  } else if (flag === F_CQ) {
    const rf = us === 0 ? 56 : 0, rt = us === 0 ? 59 : 3;
    const rook = board[rf]; board[rf] = 0; board[rt] = rook;
    hash ^= Z[zIdx(rook)][rf] ^ Z[zIdx(rook)][rt];
  }
  if (ptype(piece) === K) kingSq[us] = to;
  if (ptype(piece) === P || captured !== 0) halfmove = 0; else halfmove++;
  const newCastle = castling & ~(CASTLE_MASK[from] | CASTLE_MASK[to]);
  if (newCastle !== castling) { hash ^= Z_CASTLE[castling] ^ Z_CASTLE[newCastle]; castling = newCastle; }
  const newEp = flag === F_DOUBLE ? (from + to) >> 1 : -1;
  if (newEp !== ep) {
    if (ep >= 0) hash ^= Z_EP[ep & 7];
    if (newEp >= 0) hash ^= Z_EP[newEp & 7];
    ep = newEp;
  }
  hash ^= Z_SIDE;
  sideWhite = !sideWhite;
}

function unmake(m: number) {
  sideWhite = !sideWhite;
  uPly--; const us = sideWhite ? 0 : 1, them = 1 - us;
  const from = mFrom(m), to = mTo(m), promo = mPromo(m), flag = mFlag(m);
  const placed = board[to];
  const piece = promo ? (us === 0 ? P : P + 8) : placed;
  board[from] = piece; board[to] = 0;
  if (ptype(piece) === K) kingSq[us] = from;
  const captured = U_CAP[uPly];
  if (flag === F_EP) board[to + (us === 0 ? 8 : -8)] = captured;
  else board[to] = captured;
  if (flag === F_CK) {
    const rf = us === 0 ? 63 : 7, rt = us === 0 ? 61 : 5;
    board[rf] = board[rt]; board[rt] = 0;
  } else if (flag === F_CQ) {
    const rf = us === 0 ? 56 : 0, rt = us === 0 ? 59 : 3;
    board[rf] = board[rt]; board[rt] = 0;
  }
  castling = U_CASTLE[uPly]; ep = U_EP[uPly]; halfmove = U_HALF[uPly];
  if (promo && promo > P) nonPawnMat[us] -= VAL[placed];
  if (captured !== 0 && ptype(captured) > P) nonPawnMat[them] += VAL[captured];
  hash = U_HASH[uPly];
}

// ---------------- Evaluation (white-positive, then flipped) ----------------
function evaluate(): number {
  let phase = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq]; if (p === 0) continue;
    const t = ptype(p);
    phase += t === N || t === B ? 1 : t === R ? 2 : t === Q ? 4 : 0;
  }
  if (phase > 24) phase = 24;
  let score = 0;
  const bishops = [0, 0];
  // Per-file pawn counts / extremes, in fixed scratch arrays (no allocation).
  const wCnt = new Int8Array(8), bCnt = new Int8Array(8);
  const wMax = new Int8Array(8).fill(0), wMin = new Int8Array(8).fill(9);
  const bMax = new Int8Array(8).fill(0), bMin = new Int8Array(8).fill(9);
  const wPawns = new Int8Array(16), bPawns = new Int8Array(16); let wPn = 0, bPn = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq]; if (p === 0) continue;
    const t = ptype(p), w = isWhite(p);
    const idx = w ? sq : sq ^ 56;
    const pst = (PST_MG[t][idx] * phase + PST_EG[t][idx] * (24 - phase)) / 24;
    score += (w ? 1 : -1) * (VAL[p] + pst);
    if (t === B) bishops[w ? 0 : 1]++;
    else if (t === P) {
      const f = sq & 7, r = 8 - (sq >> 3);
      if (w) { wCnt[f]++; if (r > wMax[f]) wMax[f] = r; if (r < wMin[f]) wMin[f] = r; wPawns[wPn++] = f * 8 + r; }
      else { bCnt[f]++; if (r > bMax[f]) bMax[f] = r; if (r < bMin[f]) bMin[f] = r; bPawns[bPn++] = f * 8 + r; }
    }
  }
  if (bishops[0] >= 2) score += 25;
  if (bishops[1] >= 2) score -= 25;
  // Pawn structure: passed / isolated / doubled.
  const passedBonus = [0, 0, 0, 8, 16, 28, 44, 0]; // by rank 1..8
  for (let i = 0; i < wPn; i++) { const enc = wPawns[i], f = enc >> 3, r = enc & 7; if (r > bMax[f]) score += passedBonus[r] || 0; }
  for (let i = 0; i < bPn; i++) { const enc = bPawns[i], f = enc >> 3, r = enc & 7; if (r < wMin[f]) score -= passedBonus[9 - r] || 0; }
  for (let f = 0; f < 8; f++) {
    if (wCnt[f] > 1) score -= (wCnt[f] - 1) * 10;
    if (bCnt[f] > 1) score += (bCnt[f] - 1) * 10;
    const isoW = wCnt[f] > 0 && (f === 0 || wCnt[f - 1] === 0) && (f === 7 || wCnt[f + 1] === 0);
    const isoB = bCnt[f] > 0 && (f === 0 || bCnt[f - 1] === 0) && (f === 7 || bCnt[f + 1] === 0);
    if (isoW) score -= 12 * wCnt[f];
    if (isoB) score += 12 * bCnt[f];
  }
  return sideWhite ? score : -score;
}
// ---------------- Search ----------------
const INF = 1000000, MATE = 900000;
const TT_EXACT = 0, TT_LOWER = 1, TT_UPPER = 2;
interface TTEntry { depth: number; flag: number; score: number; best: number; }
const tt = new Map<number, TTEntry>();
const genBuf: Int32Array[] = Array.from({ length: 256 }, () => new Int32Array(256));
const qBuf: Int32Array[] = Array.from({ length: 128 }, () => new Int32Array(256));
const killers: Int32Array[] = Array.from({ length: 256 }, () => new Int32Array(2));
const history = new Int32Array(2 * 64 * 64);
let nodes = 0, deadline = 0, stopped = false;

const isCapture = (m: number) => board[mTo(m)] !== 0 || mFlag(m) === F_EP;
function captureScore(m: number): number {
  const victim = mFlag(m) === F_EP ? (sideWhite ? P : P + 8) : board[mTo(m)];
  const attacker = board[mFrom(m)];
  return 10000 + VAL[victim] * 10 - (VAL[attacker] >> 4);
}
function orderMoves(buf: Int32Array, n: number, ttMove: number, ply: number): void {
  const scores = new Int32Array(n);
  const us = sideWhite ? 0 : 1;
  for (let i = 0; i < n; i++) {
    const m = buf[i];
    if (m === ttMove) scores[i] = 2000000;
    else if (isCapture(m)) scores[i] = captureScore(m);
    else if (mPromo(m)) scores[i] = 9000 + VAL[mPromo(m)];
    else if (killers[ply][0] === m) scores[i] = 8000;
    else if (killers[ply][1] === m) scores[i] = 7000;
    else scores[i] = history[((us * 64) + mFrom(m)) * 64 + mTo(m)];
  }
  // Insertion sort (n is small, preserves alignment via scores array).
  for (let i = 1; i < n; i++) {
    const mv = buf[i], sc = scores[i]; let j = i - 1;
    while (j >= 0 && scores[j] < sc) { buf[j + 1] = buf[j]; scores[j + 1] = scores[j]; j--; }
    buf[j + 1] = mv; scores[j + 1] = sc;
  }
}

function qsearch(alpha: number, beta: number, ply: number): number {
  if ((nodes & 2047) === 0 && Date.now() > deadline) { stopped = true; return 0; }
  nodes++;
  if (ply > 120) return evaluate();
  const check = inCheck();
  if (!check) {
    const stand = evaluate();
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;
  }
  const buf = qBuf[Math.min(ply, qBuf.length - 1)];
  const n = genPseudo(buf);
  const legal: number[] = [];
  for (let i = 0; i < n; i++) {
    const m = buf[i];
    if (!check && !isCapture(m) && !mPromo(m)) continue;
    make(m);
    if (!moverInCheck()) legal.push(m);
    unmake(m);
  }
  legal.sort((a, b) => {
    const sa = isCapture(a) ? captureScore(a) : mPromo(a) ? 9000 + VAL[mPromo(a)] : 0;
    const sb = isCapture(b) ? captureScore(b) : mPromo(b) ? 9000 + VAL[mPromo(b)] : 0;
    return sb - sa;
  });
  for (const m of legal) {
    if (!check && isCapture(m)) {
      const victim = mFlag(m) === F_EP ? (sideWhite ? P : P + 8) : board[mTo(m)];
      if (!mPromo(m) && evaluate() + VAL[victim] - (VAL[board[mFrom(m)]] >> 2) + 120 < alpha) continue;
    }
    make(m);
    const s = -qsearch(-beta, -alpha, ply + 1);
    unmake(m);
    if (stopped) return 0;
    if (s >= beta) return beta;
    if (s > alpha) alpha = s;
  }
  if (legal.length === 0) return check ? -MATE + ply : alpha;
  return alpha;
}

function negamax(alpha: number, beta: number, depth: number, ply: number, nulls: number): number {
  if ((nodes & 2047) === 0 && Date.now() > deadline) { stopped = true; return 0; }
  if (depth <= 0) return qsearch(alpha, beta, ply);
  nodes++;
  if (ply > 128) return evaluate();
  if (alpha < -MATE + ply) alpha = -MATE + ply;
  if (beta > MATE - ply) beta = MATE - ply;
  if (alpha >= beta) return alpha;
  const alpha0 = alpha, beta0 = beta;
  const check = inCheck();
  const effDepth = check ? depth + 1 : depth;
  const entry = tt.get(hash);
  let ttMove = 0;
  if (entry) {
    ttMove = entry.best;
    if (entry.depth >= depth && !check) {
      let s = entry.score;
      if (s > MATE - 1000) s -= ply; else if (s < -MATE + 1000) s += ply;
      if (entry.flag === TT_EXACT) return s;
      if (entry.flag === TT_LOWER && s >= beta) return s;
      if (entry.flag === TT_UPPER && s <= alpha) return s;
    }
  }
  // Null-move pruning: flip side only (no piece moves).
  if (!check && depth >= 3 && nulls === 0 && nonPawnMat[sideWhite ? 0 : 1] > 0 && (beta - alpha) <= 2) {
    const savedEp = ep; ep = -1;
    hash ^= Z_SIDE; if (savedEp >= 0) hash ^= Z_EP[savedEp & 7];
    sideWhite = !sideWhite;
    const s = -negamax(-beta, -beta + 1, depth - 3, ply + 1, 1);
    sideWhite = !sideWhite; hash ^= Z_SIDE;
    if (savedEp >= 0) { ep = savedEp; hash ^= Z_EP[ep & 7]; }
    if (stopped) return 0;
    if (s >= beta) return beta;
  }
  const buf = genBuf[ply];
  const n = genPseudo(buf);
  // Build legal move list in-place: test each, keep survivors at front.
  let legalN = 0;
  for (let i = 0; i < n; i++) {
    const m = buf[i]; make(m);
    if (!moverInCheck()) buf[legalN++] = m;
    unmake(m);
  }
  if (legalN === 0) return check ? -MATE + ply : 0;
  orderMoves(buf, legalN, ttMove, ply);
  let best = -INF, bestMove = 0;
  let staticEval = 0, haveStatic = false;
  for (let i = 0; i < legalN; i++) {
    const m = buf[i];
    const quiet = !isCapture(m) && !mPromo(m);
    if (depth <= 2 && !check && i >= 4 && quiet && alpha < MATE - 1000) {
      if (!haveStatic) { staticEval = evaluate(); haveStatic = true; }
      if (staticEval + 120 * depth <= alpha) continue;
    }
    let s: number;
    if (i === 0) {
      make(m); s = -negamax(-beta, -alpha, effDepth - 1, ply + 1, 0); unmake(m);
    } else if (depth >= 3 && quiet && !check && m !== ttMove && i >= 3) {
      const r = i >= 8 ? 2 : 1;
      make(m); s = -negamax(-alpha - 1, -alpha, effDepth - 1 - r, ply + 1, 0); unmake(m);
      if (stopped) return 0;
      if (s > alpha) { make(m); s = -negamax(-beta, -alpha, effDepth - 1, ply + 1, 0); unmake(m); }
    } else {
      make(m); s = -negamax(-beta, -alpha, effDepth - 1, ply + 1, 0); unmake(m);
    }
    if (stopped) return 0;
    if (s > best) { best = s; bestMove = m; }
    if (s > alpha) {
      alpha = s;
      if (quiet) {
        if (killers[ply][0] !== m) { killers[ply][1] = killers[ply][0]; killers[ply][0] = m; }
        const us = sideWhite ? 0 : 1;
        const h = ((us * 64) + mFrom(m)) * 64 + mTo(m);
        history[h] = Math.min(32767, history[h] + depth * depth);
      }
    }
    if (alpha >= beta) break;
  }
  if (tt.size > 2000000) tt.clear();
  const flag = best >= beta0 ? TT_LOWER : best <= alpha0 ? TT_UPPER : TT_EXACT;
  tt.set(hash, { depth, flag, score: best + (best > MATE - 1000 ? ply : best < -MATE + 1000 ? -ply : 0), best: bestMove });
  return best;
}
// ---------------- Root ----------------
function legalMovesList(): number[] {
  const buf = genBuf[0];
  const n = genPseudo(buf);
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    make(buf[i]);
    if (!moverInCheck()) out.push(buf[i]);
    unmake(buf[i]);
  }
  return out;
}

function searchRoot(budgetMs: number): number {
  const legal = legalMovesList();
  if (legal.length === 0) return 0;
  if (legal.length === 1) return legal[0];
  for (const k of killers) { k[0] = 0; k[1] = 0; }
  nodes = 0; stopped = false;
  deadline = Date.now() + budgetMs;
  let best = legal[0];
  for (let depth = 1; ; depth++) {
    if (Date.now() > deadline) break;
    let alpha = -INF, beta = INF, curBest = best, curScore = -INF;
    const buf = genBuf[0];
    buf.set(legal);
    orderMoves(buf, legal.length, best, 0);
    for (let i = 0; i < legal.length; i++) {
      const m = buf[i];
      make(m);
      const s = -negamax(-beta, -alpha, depth - 1, 1, 0);
      unmake(m);
      if (stopped) break;
      if (s > curScore) { curScore = s; curBest = m; }
      if (s > alpha) alpha = s;
    }
    if (stopped) break;
    best = curBest;
    const ordered = legal.slice();
    legal.length = 0;
    for (let i = 0; i < ordered.length; i++) legal.push(buf[i]);
    if (Date.now() > deadline) break;
  }
  return best;
}

function chooseMove(fen: string, budgetMs: number): number {
  parseFen(fen);
  return searchRoot(budgetMs);
}
function toResponse(m: number): Record<string, unknown> {
  const r: Record<string, unknown> = { type: "move", from: sqName(mFrom(m)), to: sqName(mTo(m)) };
  const pr = mPromo(m);
  if (pr) r.promotion = PROMO_LETTER[pr];
  return r;
}

// ---------------- Perft (self-test) ----------------
function perft(depth: number): number {
  if (depth === 0) return 1;
  const buf = genBuf[Math.min(uPly, genBuf.length - 1)];
  const n = genPseudo(buf);
  let total = 0;
  for (let i = 0; i < n; i++) {
    make(buf[i]);
    if (!moverInCheck()) total += perft(depth - 1);
    unmake(buf[i]);
  }
  return total;
}

// ---------------- Main ----------------
const args = process.argv.slice(2);
let budgetMs = 800;
const bi = args.indexOf("--budget-ms");
if (bi >= 0 && args[bi + 1]) budgetMs = Math.max(50, parseInt(args[bi + 1], 10) || 800);
if (args.includes("--selftest")) {
  parseFen(args[args.indexOf("--selftest") + 1] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
  const t0 = Date.now();
  const m = searchRoot(2000);
  console.error(`selftest: best=${sqName(mFrom(m))}${sqName(mTo(m))} nodes=${nodes} ms=${Date.now() - t0} eval=${evaluate()}`);
  process.exit(0);
}
const pi = args.indexOf("--perft");
if (pi >= 0) {
  const fen = args[pi + 2] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  parseFen(fen);
  const t0 = Date.now();
  console.log(`perft(${args[pi + 1]}) = ${perft(parseInt(args[pi + 1], 10))} in ${Date.now() - t0}ms`);
  process.exit(0);
}
if (args.includes("--divide")) {
  const di = args.indexOf("--divide");
  parseFen(args[di + 2] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
  const buf = genBuf[0]; const n = genPseudo(buf);
  let tot = 0;
  for (let i = 0; i < n; i++) {
    make(buf[i]);
    if (!moverInCheck()) { const c = perft(parseInt(args[di + 1], 10) - 1); tot += c; console.log(`${sqName(mFrom(buf[i]))}${sqName(mTo(buf[i]))}${mPromo(buf[i]) ? "=" + PROMO_LETTER[mPromo(buf[i])] : ""} ${c}`); }
    unmake(buf[i]);
  }
  console.log(`total ${tot}`);
  process.exit(0);
}
if (args.includes("--moves")) {
  parseFen(args[args.indexOf("--moves") + 1] || "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
  for (const m of legalMovesList()) console.log(`${sqName(mFrom(m))}${sqName(mTo(m))}${mPromo(m) ? "=" + PROMO_LETTER[mPromo(m)] : ""}${mFlag(m) ? " f" + mFlag(m) : ""}`);
  process.exit(0);
}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  let req: any;
  try { req = JSON.parse(line); } catch { return; }
  if (!req || req.type !== "choose" || !Array.isArray(req.legal_moves) || req.legal_moves.length === 0) return;
  try {
    const m = chooseMove(String(req.fen), budgetMs);
    if (m) process.stdout.write(JSON.stringify(toResponse(m)) + "\n");
    else process.stdout.write(JSON.stringify({ type: "move", san: req.legal_moves[0] }) + "\n");
  } catch (e) {
    // Safety net: always answer with a move from the given legal list.
    process.stderr.write(`[muse~glimmer] error: ${(e as Error).message}\n`);
    process.stdout.write(JSON.stringify({ type: "move", san: req.legal_moves[0] }) + "\n");
  }
});
