// qwen4-ub-iq4_xs-high-ts — GM-level chess engine in TypeScript.
//
// Speaks the JSON-lines protocol from ENGINES.md:
//   in : {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":...,"error":...}
//   out: {"type":"move","from":"e2","to":"e4"[,"promotion":"q"]}
//
// Search: iterative deepening alpha-beta (PVS) + quiescence + TT + null move
// + check extensions + killer/history move ordering. Eval: tapered PSTs +
// pawn structure + bishop pair + rook files. Budget via --budget-ms or
// CHESS_BUDGET_MS (default 750 ms; the runner hard-caps at 1 s, and bun's
// startup eats part of that).

const MATE = 1000000;
const INF = 2000000;

// piece codes; a piece is code | side<<3 (side 0 = white, 1 = black)
const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const WHITE = 0, BLACK = 1;

// ---------- state ----------
const board = new Int8Array(64); // 0 = a8 ... 63 = h1
let side = WHITE;
let castleRights = 0; // K=1 Q=2 k=4 q=8
let epSquare = -1;
let halfmoveClock = 0;

// ---------- zobrist ----------
function xorshift32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s;
  };
}
const rnd = xorshift32(0x5eed1234);
const zrPiece = new Int32Array(16 * 64);
const zrSide = rnd();
const zrCastle = new Int32Array(16);
const zrEp = new Int32Array(8);
for (let i = 0; i < zrPiece.length; i++) zrPiece[i] = rnd();
for (let i = 0; i < 16; i++) zrCastle[i] = rnd();
for (let i = 0; i < 8; i++) zrEp[i] = rnd();

let hash = 0;
function computeHash(): number {
  let h = 0;
  for (let s = 0; s < 64; s++) {
    const p = board[s];
    if (p) h ^= zrPiece[(p << 6) | s];
  }
  if (side === BLACK) h ^= zrSide;
  h ^= zrCastle[castleRights];
  if (epSquare >= 0) h ^= zrEp[epSquare & 7];
  return h;
}

// ---------- attack tables ----------
const knightAtt: number[][] = [];
const kingAtt: number[][] = [];
{
  const kD = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
  const kD8 = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
  for (let s = 0; s < 64; s++) {
    const f = s & 7, r = s >> 3;
    const kn: number[] = [];
    for (const [df, dr] of kD) {
      const nf = f + df, nr = r + dr;
      if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) kn.push(nr * 8 + nf);
    }
    knightAtt.push(kn);
    const kg: number[] = [];
    for (const [df, dr] of kD8) {
      const nf = f + df, nr = r + dr;
      if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) kg.push(nr * 8 + nf);
    }
    kingAtt.push(kg);
  }
}
const ROAYES = [[-1, -1], [-1, 1], [1, -1], [1, 1]];   // bishop dirs (df, dr)
const ROAYS = [[-1, 0], [1, 0], [0, -1], [0, 1]];      // rook dirs

function isAttacked(sq: number, by: number): boolean {
  const f = sq & 7, r = sq >> 3;
  // pawns
  const pd = by === WHITE ? 1 : -1; // white pawns sit one rank "below" (higher index)
  for (const df of [-1, 1]) {
    const nf = f + df, nr = r + pd;
    if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const p = board[nr * 8 + nf];
      if (p === (PAWN | by << 3)) return true;
    }
  }
  for (const t of knightAtt[sq]) if (board[t] === (KNIGHT | by << 3)) return true;
  for (const t of kingAtt[sq]) if (board[t] === (KING | by << 3)) return true;
  for (const [df, dr] of ROAYES) {
    let nf = f + df, nr = r + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const p = board[nr * 8 + nf];
      if (p) {
        const c = p & 7;
        if ((p >> 3) === by && (c === BISHOP || c === QUEEN)) return true;
        break;
      }
      nf += df; nr += dr;
    }
  }
  for (const [df, dr] of ROAYS) {
    let nf = f + df, nr = r + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const p = board[nr * 8 + nf];
      if (p) {
        const c = p & 7;
        if ((p >> 3) === by && (c === ROOK || c === QUEEN)) return true;
        break;
      }
      nf += df; nr += dr;
    }
  }
  return false;
}

function kingSquare(c: number): number {
  const k = KING | c << 3;
  for (let s = 0; s < 64; s++) if (board[s] === k) return s;
  return -1;
}

// ---------- moves ----------
// move = from | to<<6 | promo<<12 | ep<<15 | castle<<16 (castle: 1=K, 2=Q)
function mv(from: number, to: number, promo = 0, ep = 0, castle = 0): number {
  return from | (to << 6) | (promo << 12) | (ep << 15) | (castle << 16);
}
const mFrom = (m: number) => m & 63;
const mTo = (m: number) => (m >> 6) & 63;
const mPromo = (m: number) => (m >> 12) & 7;
const mEp = (m: number) => (m >> 15) & 1;
const mCastle = (m: number) => (m >> 16) & 3;

interface Undo { captured: number; orig: number; ep: number; castle: number; half: number; }
const undoStack: Undo[] = [];

function makeMove(m: number): void {
  const from = mFrom(m), to = mTo(m);
  const captured = board[to];
  undoStack.push({ captured, orig: board[from], ep: epSquare, castle: castleRights, half: halfmoveClock });
  const p = board[from];
  board[from] = 0;
  board[to] = mPromo(m) ? (mPromo(m) | side << 3) : p;
  epSquare = mEp(m) ? to : -1; // ep capture lands on `to`; double push sets below
  if (!mEp(m) && (p & 7) === PAWN && Math.abs((to >> 3) - (from >> 3)) === 2) {
    epSquare = (from + to) >> 1; // skipped square
  }
  // castling rook move
  const c = mCastle(m);
  if (c === 1) { board[to - 1] = board[to + 1]; board[to + 1] = 0; }
  else if (c === 2) { board[to + 1] = board[to - 2]; board[to - 2] = 0; }
  // rights
  if ((p & 7) === KING) castleRights &= side === WHITE ? ~3 : ~12;
  if (from === 63 || to === 63) castleRights &= ~1;
  if (from === 56 || to === 56) castleRights &= ~2;
  if (from === 7 || to === 7) castleRights &= ~4;
  if (from === 0 || to === 0) castleRights &= ~8;
  if (captured) halfmoveClock = 0; else if ((p & 7) === PAWN) halfmoveClock = 0; else halfmoveClock++;
  // hash
  hash ^= zrPiece[(p << 6) | from];
  hash ^= zrPiece[(board[to] << 6) | to];
  if (captured) hash ^= zrPiece[(captured << 6) | to];
  hash ^= zrCastle[undoStack[undoStack.length - 1].castle] ^ zrCastle[castleRights];
  if (epSquare >= 0) hash ^= zrEp[epSquare & 7];
  hash ^= zrSide;
  side ^= 1;
}

function unmakeMove(m: number): void {
  const u = undoStack.pop()!;
  side ^= 1;
  const from = mFrom(m), to = mTo(m);
  board[from] = u.orig;
  board[to] = u.captured;
  const c = mCastle(m);
  if (c === 1) { board[to + 1] = board[to - 1]; board[to - 1] = 0; }
  else if (c === 2) { board[to - 2] = board[to + 1]; board[to + 1] = 0; }
  epSquare = u.ep;
  castleRights = u.castle;
  halfmoveClock = u.half;
  hash = computeHash(); // cheap enough at this node count; keeps TT exact
}

// ---------- move generation ----------
function genMoves(out: number[], capturesOnly: boolean): void {
  out.length = 0;
  const us = side, them = side ^ 1;
  const up = PAWN | us << 3, up2 = PAWN | them << 3;
  const dir = us === WHITE ? -8 : 8;
  const startRank = us === WHITE ? 6 : 1;
  const promoRank = us === WHITE ? 0 : 7;
  for (let s = 0; s < 64; s++) {
    const p = board[s];
    if (!p || (p >> 3) !== us) continue;
    const c = p & 7;
    if (c === PAWN) {
      const to = s + dir;
      if (!capturesOnly && to >= 0 && to < 64 && !board[to]) {
        if (to >> 3 === promoRank) { out.push(mv(s, to, QUEEN)); out.push(mv(s, to, KNIGHT)); }
        else {
          out.push(mv(s, to));
          const to2 = to + dir;
          if (s >> 3 === startRank && !board[to2]) out.push(mv(s, to2));
        }
      }
      for (const df of [-1, 1]) {
        const nf = (s & 7) + df;
        if (nf < 0 || nf > 7) continue;
        const t = to + df;
        if (t < 0 || t > 63) continue;
        const tp = board[t];
        if (tp && (tp >> 3) === them) {
          if (t >> 3 === promoRank) { out.push(mv(s, t, QUEEN)); out.push(mv(s, t, KNIGHT)); }
          else out.push(mv(s, t));
        } else if (!tp && epSquare >= 0 && t === epSquare) {
          out.push(mv(s, t, 0, 1));
        }
      }
    } else if (c === KNIGHT) {
      for (const t of knightAtt[s]) {
        const tp = board[t];
        if (!tp) { if (!capturesOnly) out.push(mv(s, t)); }
        else if ((tp >> 3) === them) out.push(mv(s, t));
      }
    } else if (c === KING) {
      for (const t of kingAtt[s]) {
        const tp = board[t];
        if (!tp) { if (!capturesOnly) out.push(mv(s, t)); }
        else if ((tp >> 3) === them) out.push(mv(s, t));
      }
      if (!capturesOnly) {
        // castling
        if (us === WHITE) {
          if ((castleRights & 1) && board[63] === (ROOK | WHITE << 3) && !board[61] && !board[62] &&
              !isAttacked(60, them) && !isAttacked(61, them) && !isAttacked(62, them))
            out.push(mv(60, 62, 0, 0, 1));
          if ((castleRights & 2) && board[56] === (ROOK | WHITE << 3) && !board[59] && !board[58] && !board[57] &&
              !isAttacked(60, them) && !isAttacked(59, them) && !isAttacked(58, them))
            out.push(mv(60, 58, 0, 0, 2));
        } else {
          if ((castleRights & 4) && board[7] === (ROOK | BLACK << 3) && !board[5] && !board[6] &&
              !isAttacked(4, them) && !isAttacked(5, them) && !isAttacked(6, them))
            out.push(mv(4, 6, 0, 0, 1));
          if ((castleRights & 8) && board[0] === (ROOK | BLACK << 3) && !board[3] && !board[2] && !board[1] &&
              !isAttacked(4, them) && !isAttacked(3, them) && !isAttacked(2, them))
            out.push(mv(4, 2, 0, 0, 2));
        }
      }
    } else {
      const dirs = c === BISHOP ? ROAYES : c === ROOK ? ROAYS : ROAYES.concat(ROAYS);
      for (const [df, dr] of dirs) {
        let nf = (s & 7) + df, nr = (s >> 3) + dr;
        while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
          const t = nr * 8 + nf;
          const tp = board[t];
          if (!tp) { if (!capturesOnly) out.push(mv(s, t)); }
          else { if ((tp >> 3) === them) out.push(mv(s, t)); break; }
          nf += df; nr += dr;
        }
      }
    }
  }
}

// ---------- evaluation ----------
const PST_PAWN = [
  0, 0, 0, 0, 0, 0, 0, 0,
  50, 50, 50, 50, 50, 50, 50, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
  5, 5, 10, 25, 25, 10, 5, 5,
  0, 0, 0, 20, 20, 0, 0, 0,
  5, -5, -10, 0, 0, -10, -5, 5,
  5, 10, 10, -20, -20, 10, 10, 5,
  0, 0, 0, 0, 0, 0, 0, 0];
const PST_KNIGHT = [
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -30, 5, 15, 20, 20, 15, 5, -30,
  -30, 0, 15, 20, 20, 15, 0, -30,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -40, -20, 0, 5, 5, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50];
const PST_BISHOP = [
  -20, -10, -10, -10, -10, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 10, 10, 5, 0, -10,
  -10, 5, 5, 10, 10, 5, 5, -10,
  -10, 0, 10, 10, 10, 10, 0, -10,
  -10, 10, 10, 10, 10, 10, 10, -10,
  -10, 5, 0, 0, 0, 0, 5, -10,
  -20, -10, -10, -10, -10, -10, -10, -20];
const PST_ROOK = [
  0, 0, 0, 0, 0, 0, 0, 0,
  5, 10, 10, 10, 10, 10, 10, 5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  0, 0, 0, 5, 5, 0, 0, 0];
const PST_QUEEN = [
  -20, -10, -10, -5, -5, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -5, 0, 5, 5, 5, 5, 0, -5,
  0, 0, 5, 5, 5, 5, 0, -5,
  -10, 5, 5, 5, 5, 5, 0, -10,
  -10, 0, 5, 0, 0, 0, 0, -10,
  -20, -10, -10, -5, -5, -10, -10, -20];
const PST_KING_MG = [
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -20, -30, -30, -40, -40, -30, -30, -20,
  -10, -20, -20, -20, -20, -20, -20, -10,
  20, 20, 0, 0, 0, 0, 20, 20,
  20, 30, 10, 0, 0, 10, 30, 20];
const PST_KING_EG = [
  -50, -40, -30, -20, -20, -30, -40, -50,
  -30, -20, -10, 0, 0, -10, -20, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 30, 40, 40, 30, -10, -30,
  -30, -10, 20, 30, 30, 20, -10, -30,
  -30, -30, 0, 0, 0, 0, -30, -30,
  -50, -30, -30, -30, -30, -30, -30, -50];

const VAL = [0, 100, 320, 330, 500, 900, 20000];

function evaluate(): number {
  let mg = 0, eg = 0, phase = 0;
  const pawnFiles = [new Int8Array(8), new Int8Array(8)]; // [side][file]
  const pawnSquares: number[][] = [[], []];
  for (let s = 0; s < 64; s++) {
    const p = board[s];
    if (!p) continue;
    const c = p & 7, sideOf = p >> 3;
    const idx = sideOf === WHITE ? s : s ^ 56;
    if (c === PAWN) { pawnFiles[sideOf][s & 7]++; pawnSquares[sideOf].push(s); continue; }
    phase += c === QUEEN ? 4 : c === ROOK ? 2 : 1;
    const v = VAL[c];
    if (sideOf === WHITE) {
      mg += v + (c === KING ? PST_KING_MG[idx] : c === PAWN ? 0 :
        c === KNIGHT ? PST_KNIGHT[idx] : c === BISHOP ? PST_BISHOP[idx] :
        c === ROOK ? PST_ROOK[idx] : PST_QUEEN[idx]);
      eg += v + (c === KING ? PST_KING_EG[idx] : c === KNIGHT ? PST_KNIGHT[idx] :
        c === BISHOP ? PST_BISHOP[idx] : c === ROOK ? PST_ROOK[idx] : PST_QUEEN[idx]);
    } else {
      mg -= v + (c === KING ? PST_KING_MG[idx] : c === KNIGHT ? PST_KNIGHT[idx] :
        c === BISHOP ? PST_BISHOP[idx] : c === ROOK ? PST_ROOK[idx] : PST_QUEEN[idx]);
      eg -= v + (c === KING ? PST_KING_EG[idx] : c === KNIGHT ? PST_KNIGHT[idx] :
        c === BISHOP ? PST_BISHOP[idx] : c === ROOK ? PST_ROOK[idx] : PST_QUEEN[idx]);
    }
  }
  // pawn structure
  for (const sd of [WHITE, BLACK]) {
    const sign = sd === WHITE ? 1 : -1;
    let bishops = 0;
    for (let s = 0; s < 64; s++) if (board[s] === (BISHOP | sd << 3)) bishops++;
    if (bishops >= 2) { mg += 30 * sign; eg += 45 * sign; }
    for (let f = 0; f < 8; f++) {
      const n = pawnFiles[sd][f];
      if (!n) continue;
      if (n > 1) { mg -= 12 * (n - 1) * sign; eg -= 18 * (n - 1) * sign; }
      let isolated = true;
      for (const df of [-1, 0, 1]) {
        const nf = f + df;
        if (nf >= 0 && nf < 8 && pawnFiles[sd][nf]) { isolated = false; break; }
      }
      if (isolated) { mg -= 12 * sign; eg -= 16 * sign; }
      // passed
      for (const s of pawnSquares[sd]) {
        if ((s & 7) !== f) continue;
        let blocked = false;
        for (const df of [-1, 0, 1]) {
          const nf = f + df;
          if (nf < 0 || nf > 7) continue;
          const ahead = sd === WHITE ? (r: number) => r < (s >> 3) : (r: number) => r > (s >> 3);
          for (let r = 0; r < 8; r++) {
            if (!ahead(r)) continue;
            const ep2 = board[r * 8 + nf];
            if (ep2 && (ep2 >> 3) !== sd && (ep2 & 7) === PAWN) { blocked = true; break; }
          }
          if (blocked) break;
        }
        if (!blocked) {
          const rank = sd === WHITE ? 7 - (s >> 3) : s >> 3;
          const bonus = [0, 8, 16, 30, 55, 90, 140, 0][rank];
          mg += bonus * sign; eg += (bonus + 20) * sign;
        }
      }
    }
  }
  // rooks on open/semi-open files
  for (let s = 0; s < 64; s++) {
    const p = board[s];
    if (!p || (p & 7) !== ROOK) continue;
    const sd = p >> 3, f = s & 7;
    if (!pawnFiles[sd][f]) {
      const semi = !pawnFiles[sd ^ 1][f];
      if (semi) { mg += 18 * (sd === WHITE ? 1 : -1); eg += 10 * (sd === WHITE ? 1 : -1); }
      else { mg += 30 * (sd === WHITE ? 1 : -1); eg += 16 * (sd === WHITE ? 1 : -1); }
    }
  }
  if (phase > 24) phase = 24;
  const t = phase / 24;
  const score = mg * t + eg * (1 - t);
  return side === WHITE ? score : -score;
}

// ---------- transposition table ----------
const TT_BITS = 20, TT_SIZE = 1 << TT_BITS;
const ttKey = new Int32Array(TT_SIZE);
const ttScore = new Int32Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE);
const ttFlag = new Uint8Array(TT_SIZE); // 0 exact, 1 upper, 2 lower
const ttMove = new Int32Array(TT_SIZE);
const FLAG_EXACT = 0, FLAG_UPPER = 1, FLAG_LOWER = 2;

function ttProbe(key: number, depth: number, alpha: number, beta: number): number | null {
  const i = key & (TT_SIZE - 1);
  if (ttKey[i] !== key) return null;
  const d = ttDepth[i];
  const s = ttScore[i];
  const f = ttFlag[i];
  if (d >= depth) {
    if (f === FLAG_EXACT) return s;
    if (f === FLAG_LOWER && s >= beta) return s;
    if (f === FLAG_UPPER && s <= alpha) return s;
  }
  return null; // depth insufficient, but ttMove at i may still help
}
function ttStore(key: number, depth: number, score: number, flag: number, move: number): void {
  const i = key & (TT_SIZE - 1);
  if (depth >= ttDepth[i] || ttKey[i] !== key) {
    ttKey[i] = key; ttScore[i] = score; ttDepth[i] = depth; ttFlag[i] = flag; ttMove[i] = move;
  }
}

// ---------- search ----------
let nodes = 0;
let deadline = 0;
let stopped = false;
const killers: number[][] = Array.from({ length: 64 }, () => [0, 0]);
const history = new Int32Array(64 * 64);
const moveBuf: number[] = [];
const scoreBuf: number[] = [];
const qBuf: number[] = [];
const qScore: number[] = [];

function outOfTime(): boolean {
  if ((++nodes & 2047) === 0 && Date.now() > deadline) { stopped = true; }
  return stopped;
}

function qsearch(alpha: number, beta: number): number {
  const stand = evaluate();
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  genMoves(qBuf, true);
  // order captures MVV-LVA
  const qIdx: number[] = [];
  for (let i = 0; i < qBuf.length; i++) {
    const m = qBuf[i];
    const vic = board[mTo(m)] & 7;
    const att = board[mFrom(m)] & 7;
    qScore[i] = vic * 16 - att + (mPromo(m) ? 8 : 0);
    qIdx.push(i);
  }
  qIdx.sort((a, b) => qScore[b] - qScore[a]);
  for (const i of qIdx) {
    if (outOfTime()) return alpha;
    const m = qBuf[i];
    const vic = board[mTo(m)] & 7;
    if (stand + VAL[vic] + 150 < alpha && !mPromo(m)) continue; // delta prune
    makeMove(m);
    const s = -qsearch(-beta, -alpha);
    unmakeMove(m);
    if (stopped) return alpha;
    if (s >= beta) return beta;
    if (s > alpha) alpha = s;
  }
  return alpha;
}

function search(depth: number, alpha: number, beta: number, ply: number, ext: number): number {
  if (outOfTime()) return 0;
  const inCheck = isAttacked(kingSquare(side), side ^ 1);
  if (inCheck && ext < 6) { depth++; ext++; }
  if (depth <= 0) return qsearch(alpha, beta);

  const key = hash;
  const ttHit = ttProbe(key, depth, alpha, beta);
  if (ttHit !== null && ply > 0) return ttHit;
  const ttM = ttKey[key & (TT_SIZE - 1)] === key ? ttMove[key & (TT_SIZE - 1)] : 0;

  // null move
  if (!inCheck && depth >= 3 && ply > 0) {
    const savedEp = epSquare;
    epSquare = -1;
    hash ^= zrSide;
    side ^= 1;
    const s = -search(depth - 3, -beta, -beta + 1, ply + 1, ext);
    side ^= 1;
    hash ^= zrSide;
    epSquare = savedEp;
    if (stopped) return 0;
    if (s >= beta) return beta;
  }

  genMoves(moveBuf, false);
  const moves = moveBuf.slice(); // recursion overwrites moveBuf
  // order
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    let sc = 0;
    if (m === ttM) sc = 3000000;
    else {
      const vic = board[mTo(m)] & 7;
      if (vic) sc = 1000000 + vic * 16 - (board[mFrom(m)] & 7);
      else if (m === killers[ply][0]) sc = 900000;
      else if (m === killers[ply][1]) sc = 890000;
      else sc = history[(mFrom(m) << 6) | mTo(m)];
    }
    scoreBuf[i] = sc;
  }
  // sort desc by score (indices paired)
  const idx = moves.map((_, i) => i).sort((a, b) => scoreBuf[b] - scoreBuf[a]);

  let best = -INF;
  let bestMove = 0;
  let flag = FLAG_UPPER;
  for (const i of idx) {
    const m = moves[i];
    makeMove(m);
    // legality: king left in check?
    if (isAttacked(kingSquare(side ^ 1), side)) {
      unmakeMove(m);
      continue;
    }
    let s: number;
    const scored = i === idx[0];
    if (scored) {
      s = -search(depth - 1, -beta, -alpha, ply + 1, ext);
    } else {
      s = -search(depth - 1, -alpha - 1, -alpha, ply + 1, ext);
      if (s > alpha && s < beta) s = -search(depth - 1, -beta, -alpha, ply + 1, ext);
    }
    unmakeMove(m);
    if (stopped) return 0;
    if (s > best) { best = s; bestMove = m; }
    if (s > alpha) {
      alpha = s;
      flag = FLAG_EXACT;
      if (s >= beta) {
        flag = FLAG_LOWER;
        killers[ply][1] = killers[ply][0]; killers[ply][0] = m;
        history[(mFrom(m) << 6) | mTo(m)] += depth * depth;
        break;
      }
    }
  }
  if (bestMove === 0) {
    // no legal moves
    return inCheck ? -MATE + ply : 0;
  }
  ttStore(key, depth, best, flag, bestMove);
  return best;
}

// ---------- FEN ----------
function parseFen(fen: string): void {
  const parts = fen.trim().split(/\s+/);
  const rows = parts[0].split("/");
  board.fill(0);
  let s = 0;
  for (const row of rows) {
    for (const ch of row) {
      if (ch >= "a" && ch <= "z") {
        board[s++] = ("pnbrqk".indexOf(ch) + 1) | 8;
      } else if (ch >= "A" && ch <= "Z") {
        board[s++] = "PNBRQK".indexOf(ch) + 1;
      } else if (ch >= "1" && ch <= "9") { s += ch.charCodeAt(0) - 48; }
    }
  }
  side = (parts[1] === "b" || parts[1] === "black") ? BLACK : WHITE;
  castleRights = 0;
  const cr = parts[2] || "-";
  if (cr.includes("K")) castleRights |= 1;
  if (cr.includes("Q")) castleRights |= 2;
  if (cr.includes("k")) castleRights |= 4;
  if (cr.includes("q")) castleRights |= 8;
  epSquare = -1;
  if (parts[3] && parts[3] !== "-") {
    const f = parts[3].charCodeAt(0) - 97;
    const r = 8 - parseInt(parts[3][1], 10);
    epSquare = r * 8 + f;
  }
  halfmoveClock = parts[4] ? parseInt(parts[4], 10) : 0;
  hash = computeHash();
}

// ---------- protocol ----------
function choose(fen: string): { from: string; to: string; promotion?: string } {
  parseFen(fen);
  const budget = BUDGET_MS;
  const t0 = Date.now();
  deadline = t0 + Math.max(50, budget - 40);
  nodes = 0; stopped = false;
  killers[0][0] = killers[0][1] = killers[1][0] = killers[1][1] = 0;
  history.fill(0);

  genMoves(moveBuf, false);
  // legality filter at root
  const roots: number[] = [];
  for (const m of moveBuf) {
    makeMove(m);
    if (!isAttacked(kingSquare(side ^ 1), side)) roots.push(m);
    unmakeMove(m);
  }
  if (roots.length === 0) return { from: "a1", to: "a1" }; // unreachable
  if (roots.length === 1) {
    const m = roots[0];
    return rootMove(m);
  }

  let bestMove = roots[0];
  let bestScore = -INF;
  for (let depth = 1; depth <= 60; depth++) {
    let alpha = -INF, beta = INF;
    let localBest = 0, localScore = -INF;
    // previous best first
    roots.sort((a, b) => (a === bestMove ? -1 : b === bestMove ? 1 : 0));
    for (const m of roots) {
      makeMove(m);
      let s: number;
      if (m === bestMove) s = -search(depth - 1, -beta, -alpha, 1, 0);
      else {
        s = -search(depth - 1, -alpha - 1, -alpha, 1, 0);
        if (s > alpha && s < beta) s = -search(depth - 1, -beta, -alpha, 1, 0);
      }
      unmakeMove(m);
      if (stopped) break;
      if (s > localScore) { localScore = s; localBest = m; }
      if (s > alpha) alpha = s;
    }
    if (!stopped && localBest) { bestMove = localBest; bestScore = localScore; }
    if (stopped) break;
    if (bestScore > MATE - 100 && depth >= 4) break; // mate found
    if (Date.now() - t0 > budget * 0.6 && depth >= 4) break;
  }
  void bestScore;
  return rootMove(bestMove);
}

function sqName(s: number): string {
  return "abcdefgh"[s & 7] + (8 - (s >> 3));
}
function rootMove(m: number): { from: string; to: string; promotion?: string } {
  const r: { from: string; to: string; promotion?: string } =
    { from: sqName(mFrom(m)), to: sqName(mTo(m)) };
  const p = mPromo(m);
  if (p) r.promotion = "qrbn"[(p - 1) >> 1]; // QUEEN->q, KNIGHT->n
  return r;
}

// budget
let BUDGET_MS = 750;
{
  const arg = process.argv.find(a => a.startsWith("--budget-ms="));
  if (arg) BUDGET_MS = parseInt(arg.split("=")[1], 10);
  else {
    const i = process.argv.indexOf("--budget-ms");
    if (i > 0) BUDGET_MS = parseInt(process.argv[i + 1], 10);
  }
  if (process.env.CHESS_BUDGET_MS) BUDGET_MS = parseInt(process.env.CHESS_BUDGET_MS, 10);
  if (!isFinite(BUDGET_MS) || BUDGET_MS <= 0) BUDGET_MS = 750;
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
    let req: { type: string; fen: string };
    try { req = JSON.parse(line); } catch { continue; }
    if (req.type !== "choose") continue;
    const mvRes = choose(req.fen);
    process.stdout.write(JSON.stringify({ type: "move", ...mvRes }) + "\n");
  }
});