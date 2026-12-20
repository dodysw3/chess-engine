// seed-2.1-turbo-ts — a TypeScript chess engine.
// External engine: reads JSON lines on stdin, writes JSON move on stdout.
// Protocol:
//   in:  {"type":"choose","fen":...,"turn":"white"|"black","legal_moves":[...],"ply":n,"error":null}
//   out: {"type":"move","from":"e2","to":"e4"}  (or with "promotion":"q", or "san")

// ---------------------------------------------------------------------------
// Board representation
// Square numbering: 0 = a8, 7 = h8, 56 = a1, 63 = h1.  (row = sq>>3, col = sq&7)
// Pieces: 0 empty; 1..6 = P,N,B,R,Q,K (white, positive); -1..-6 = black.
// ---------------------------------------------------------------------------

const EMPTY = 0;
const W_P = 1, W_N = 2, W_B = 3, W_R = 4, W_Q = 5, W_K = 6;
const B_P = -1, B_N = -2, B_B = -3, B_R = -4, B_Q = -5, B_K = -6;

type Sq = number;

// Piece values (centipawns)
const VAL: Record<number, number> = {
  [W_P]: 100, [W_N]: 320, [W_B]: 330, [W_R]: 500, [W_Q]: 900, [W_K]: 20000,
  [B_P]: 100, [B_N]: 320, [B_B]: 330, [B_R]: 500, [B_Q]: 900, [B_K]: 20000,
};

// Piece-square tables (white, indexed by square 0..63 in our orientation).
// For black, mirror vertically: black[sq] = white[sq ^ 56].
function pstFlip(white: number[]): number[] {
  const b = new Array(64);
  for (let i = 0; i < 64; i++) b[i] = white[i ^ 56];
  return b;
}

const PST_P_W = [
   0,  0,  0,  0,  0,  0,  0,  0,
  -5, 10, 10,-20,-20, 10, 10, -5,
   5, -5,-10,  0,  0,-10, -5,  5,
   0,  0,  0, 20, 20,  0,  0,  0,
   5,  5, 10, 25, 25, 10,  5,  5,
  10, 10, 20, 30, 30, 20, 10, 10,
  50, 50, 50, 50, 50, 50, 50, 50,
   0,  0,  0,  0,  0,  0,  0,  0,
];
const PST_P_B = pstFlip(PST_P_W);

const PST_N_W = [
  -50,-40,-30,-30,-30,-30,-40,-50,
  -40,-20,  0,  0,  0,  0,-20,-40,
  -30,  0, 10, 15, 15, 10,  0,-30,
  -30,  5, 15, 20, 20, 15,  5,-30,
  -30,  0, 15, 20, 20, 15,  0,-30,
  -30,  5, 10, 15, 15, 10,  5,-30,
  -40,-20,  0,  5,  5,  0,-20,-40,
  -50,-40,-30,-30,-30,-30,-40,-50,
];
const PST_N_B = pstFlip(PST_N_W);

const PST_B_W = [
  -20,-10,-10,-10,-10,-10,-10,-20,
  -10,  0,  0,  0,  0,  0,  0,-10,
  -10,  0,  5, 10, 10,  5,  0,-10,
  -10,  5,  5, 10, 10,  5,  5,-10,
  -10,  0, 10, 10, 10, 10,  0,-10,
  -10, 10, 10, 10, 10, 10, 10,-10,
  -10,  5,  0,  0,  0,  0,  5,-10,
  -20,-10,-10,-10,-10,-10,-10,-20,
];
const PST_B_B = pstFlip(PST_B_W);

const PST_R_W = [
   0,  0,  0,  0,  0,  0,  0,  0,
   5, 10, 10, 10, 10, 10, 10,  5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
  -5,  0,  0,  0,  0,  0,  0, -5,
   0,  0,  0,  5,  5,  0,  0,  0,
];
const PST_R_B = pstFlip(PST_R_W);

const PST_Q_W = [
  -20,-10,-10, -5, -5,-10,-10,-20,
  -10,  0,  0,  0,  0,  0,  0,-10,
  -10,  0,  5,  5,  5,  5,  0,-10,
   -5,  0,  5,  5,  5,  5,  0, -5,
    0,  0,  5,  5,  5,  5,  0, -5,
  -10,  5,  5,  5,  5,  5,  0,-10,
  -10,  0,  5,  0,  0,  0,  0,-10,
  -20,-10,-10, -5, -5,-10,-10,-20,
];
const PST_Q_B = pstFlip(PST_Q_W);

const PST_K_W = [
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -30,-40,-40,-50,-50,-40,-40,-30,
  -20,-30,-30,-40,-40,-30,-30,-20,
  -10,-20,-20,-20,-20,-20,-20,-10,
   20, 20,  0,  0,  0,  0, 20, 20,
   20, 30, 10,  0,  0, 10, 30, 20,
];
const PST_K_B = pstFlip(PST_K_W);

// King safety table (used in endgame for king centralization)
const PST_K_EG_W = [
  -50,-40,-30,-20,-20,-30,-40,-50,
  -30,-20,-10,  0,  0,-10,-20,-30,
  -30,-10, 20, 30, 30, 20,-10,-30,
  -30,-10, 30, 40, 40, 30,-10,-30,
  -30,-10, 30, 40, 40, 30,-10,-30,
  -30,-10, 20, 30, 30, 20,-10,-30,
  -30,-30,  0,  0,  0,  0,-30,-30,
  -50,-30,-30,-30,-30,-30,-30,-50,
];
const PST_K_EG_B = pstFlip(PST_K_EG_W);

// Flat PST arrays indexed by [piece+6][sq] for fast lookup.
// piece+6 ranges 0..12 (B_K..W_K).
const PST: number[][] = [];
for (let i = 0; i < 13; i++) PST.push(new Array(64).fill(0));
// white pieces: pc in 1..6 -> index pc+6 in 7..12
PST[W_P + 6] = PST_P_W;
PST[W_N + 6] = PST_N_W;
PST[W_B + 6] = PST_B_W;
PST[W_R + 6] = PST_R_W;
PST[W_Q + 6] = PST_Q_W;
PST[W_K + 6] = PST_K_W;
// black pieces: pc in -6..-1 -> index pc+6 in 0..5
PST[B_P + 6] = PST_P_B;
PST[B_N + 6] = PST_N_B;
PST[B_B + 6] = PST_B_B;
PST[B_R + 6] = PST_R_B;
PST[B_Q + 6] = PST_Q_B;
PST[B_K + 6] = PST_K_B;

// ---------------------------------------------------------------------------
// Zobrist hashing (32-bit for speed; collisions are rare and benign)
// Keys are generated with a seeded PRNG so every process uses identical
// keys — this makes TT collision patterns deterministic across runs.
// ---------------------------------------------------------------------------
let _zseed = 0x9E3779B9;
function rand32(): number {
  // mulberry32
  _zseed |= 0; _zseed = (_zseed + 0x6D2B79F5) | 0;
  let t = Math.imul(_zseed ^ (_zseed >>> 15), 1 | _zseed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) | 0;
}
const Z_PIECE: number[][] = []; // [piece+6][sq]
for (let p = 0; p < 13; p++) {
  const row: number[] = [];
  for (let s = 0; s < 64; s++) row.push(rand32());
  Z_PIECE.push(row);
}
const Z_TURN = rand32();
const Z_CASTLE: number[] = [rand32(), rand32(), rand32(), rand32()]; // K,Q,k,q
const Z_EP: number[] = [];
for (let s = 0; s < 64; s++) Z_EP.push(rand32());

// ---------------------------------------------------------------------------
// Move encoding: 16-bit
// bits 0-5: from (6), 6-11: to (6), 12-13: promo piece code 0-3 (N,B,R,Q), 14-15: flag
const MFLAG_NORMAL = 0;
const MFLAG_EP = 1;
const MFLAG_CASTLE_K = 2;
const MFLAG_CASTLE_Q = 3;

const PROMO_PIECE = [W_N, W_B, W_R, W_Q]; // promo code -> white piece
function makeMove(from: Sq, to: Sq, promo = 0, flag = 0): number {
  return (from & 0x3f) | ((to & 0x3f) << 6) | ((promo & 7) << 12) | ((flag & 3) << 15);
}
function mvFrom(m: number): Sq { return m & 0x3f; }
function mvTo(m: number): Sq { return (m >> 6) & 0x3f; }
function mvPromo(m: number): number { return (m >> 12) & 7; }
function mvFlag(m: number): number { return (m >> 15) & 3; }

// Direction offsets
const KNIGHT_OFFS = [-17, -15, -10, -6, 6, 10, 15, 17];
const KING_OFFS = [-9, -8, -7, -1, 1, 7, 8, 9];
const BISHOP_DIRS = [-9, -7, 7, 9];
const ROOK_DIRS = [-8, -1, 1, 8];
const QUEEN_DIRS = [-9, -8, -7, -1, 1, 7, 8, 9];
// (dr, dc) per direction index for sliding rays
const BISHOP_DR = [-1, -1, 1, 1];
const BISHOP_DC = [-1, 1, -1, 1];
const ROOK_DR = [-1, 0, 0, 1];
const ROOK_DC = [0, -1, 1, 0];

function onBoard(sq: Sq): boolean { return (sq & 0x88) === 0; } // 0x88 test with 128-board? We use 64.
// For 64-square board, check bounds via row/col.
function okSq(sq: Sq): boolean { return sq >= 0 && sq < 64; }
// Sliding move legality with wrap: ensure no file wrap. Use a helper:
function sameRank(a: Sq, b: Sq): boolean { return (a >> 3) === (b >> 3); }
function sameDiag(a: Sq, b: Sq): boolean {
  const dr = (a >> 3) - (b >> 3);
  const df = (a & 7) - (b & 7);
  return dr === df || dr === -df;
}

// ---------------------------------------------------------------------------
// Position
// ---------------------------------------------------------------------------
interface Undo {
  captured: number;
  castling: number;
  ep: Sq;
  halfmove: number;
  // for castle we also moved rook; from/to stored in move itself
  // for ep, captured pawn sq
  epCapSq: Sq;
  // promotion
  promoted: boolean;
}

class Position {
  board: Int8Array;
  turn: number; // 0 white, 1 black
  castling: number; // bit 0=K,1=Q,2=k,3=q
  ep: Sq; // -1 or target square
  halfmove: number;
  ply: number;
  kingSq: [Sq, Sq]; // [white, black]
  hash: number;
  // material for eval
  nonPawnMat: [number, number]; // white, black (excluding pawns and kings)

  constructor() {
    this.board = new Int8Array(64);
    this.turn = 0;
    this.castling = 0;
    this.ep = -1;
    this.halfmove = 0;
    this.ply = 0;
    this.kingSq = [60, 4];
    this.hash = 0;
    this.nonPawnMat = [0, 0];
  }

  static fromFen(fen: string): Position {
    const p = new Position();
    const parts = fen.trim().split(/\s+/);
    const rows = parts[0].split("/");
    for (let r = 0; r < 8; r++) {
      let c = 0;
      for (const ch of rows[r]) {
        if (ch >= "1" && ch <= "8") {
          c += parseInt(ch, 10);
        } else {
          const sq = r * 8 + c;
          const piece = fenCharToPiece(ch);
          p.board[sq] = piece;
          if (piece === W_K) p.kingSq[0] = sq;
          if (piece === B_K) p.kingSq[1] = sq;
          if (piece !== W_K && piece !== B_K && piece !== W_P && piece !== B_P) {
            p.nonPawnMat[piece > 0 ? 0 : 1] += VAL[piece];
          }
          c++;
        }
      }
    }
    p.turn = (parts[1] === "b" || parts[1] === "black") ? 1 : 0;
    const cast = parts[2] || "-";
    let cr = 0;
    if (cast.includes("K")) cr |= 1;
    if (cast.includes("Q")) cr |= 2;
    if (cast.includes("k")) cr |= 4;
    if (cast.includes("q")) cr |= 8;
    p.castling = cr;
    p.ep = (parts[3] && parts[3] !== "-") ? sqNameToIdx(parts[3]) : -1;
    p.halfmove = parts[4] ? parseInt(parts[4], 10) : 0;
    p.ply = parts[5] ? (parseInt(parts[5], 10) - 1) * 2 + p.turn : 0;
    p.recomputeHash();
    return p;
  }

  recomputeHash(): void {
    let h = 0;
    for (let s = 0; s < 64; s++) {
      const pc = this.board[s];
      if (pc !== 0) h ^= Z_PIECE[pc + 6][s];
    }
    if (this.turn === 1) h ^= Z_TURN;
    for (let i = 0; i < 4; i++) if (this.castling & (1 << i)) h ^= Z_CASTLE[i];
    if (this.ep >= 0) h ^= Z_EP[this.ep];
    this.hash = h;
  }

  clone(): Position {
    const p = new Position();
    p.board.set(this.board);
    p.turn = this.turn;
    p.castling = this.castling;
    p.ep = this.ep;
    p.halfmove = this.halfmove;
    p.ply = this.ply;
    p.kingSq = [this.kingSq[0], this.kingSq[1]];
    p.hash = this.hash;
    p.nonPawnMat = [this.nonPawnMat[0], this.nonPawnMat[1]];
    return p;
  }

  // --- make / unmake ---
  make(m: number): Undo {
    const from = mvFrom(m), to = mvTo(m), promo = mvPromo(m), flag = mvFlag(m);
    const piece = this.board[from];
    const captured = this.board[to];
    const undo: Undo = {
      captured, castling: this.castling, ep: this.ep, halfmove: this.halfmove,
      epCapSq: -1, promoted: false,
    };

    this.board[from] = 0;
    this.hash ^= Z_PIECE[piece + 6][from];

    if (flag === MFLAG_EP) {
      const capSq = to + (this.turn === 0 ? 8 : -8);
      undo.epCapSq = capSq;
      const capPiece = this.board[capSq];
      this.board[capSq] = 0;
      this.hash ^= Z_PIECE[capPiece + 6][capSq];
      if (capPiece !== 0) this.nonPawnMat[capPiece > 0 ? 0 : 1] -= VAL[capPiece];
    } else if (flag === MFLAG_CASTLE_K) {
      // move rook
      const rFrom = to + 1, rTo = to - 1;
      const rook = this.board[rFrom];
      this.board[rFrom] = 0;
      this.board[rTo] = rook;
      this.hash ^= Z_PIECE[rook + 6][rFrom] ^ Z_PIECE[rook + 6][rTo];
    } else if (flag === MFLAG_CASTLE_Q) {
      const rFrom = to - 2, rTo = to + 1;
      const rook = this.board[rFrom];
      this.board[rFrom] = 0;
      this.board[rTo] = rook;
      this.hash ^= Z_PIECE[rook + 6][rFrom] ^ Z_PIECE[rook + 6][rTo];
    }

    let placed = piece;
    if (promo !== 0) {
      placed = this.turn === 0 ? PROMO_PIECE[promo - 1] : -PROMO_PIECE[promo - 1];
      undo.promoted = true;
      this.nonPawnMat[this.turn] += VAL[placed];
    }
    if (captured !== 0 && flag !== MFLAG_EP) {
      this.hash ^= Z_PIECE[captured + 6][to];
      this.nonPawnMat[captured > 0 ? 0 : 1] -= VAL[captured];
    }
    this.board[to] = placed;
    this.hash ^= Z_PIECE[placed + 6][to];

    // track king
    if (piece === W_K) this.kingSq[0] = to;
    if (piece === B_K) this.kingSq[1] = to;

    // castling rights
    if (from === 60 || to === 60) this.castling &= ~(1 | 2);
    if (from === 4 || to === 4) this.castling &= ~(4 | 8);
    if (from === 63 || to === 63) this.castling &= ~1;
    if (from === 56 || to === 56) this.castling &= ~2;
    if (from === 7 || to === 7) this.castling &= ~4;
    if (from === 0 || to === 0) this.castling &= ~8;
    // hash castling
    // recompute castle bits simply: XOR old & new
    // We'll just recompute whole castling hash:
    // (store old in undo already)
    // We'll handle hash for castling/ep via full diff below.

    // ep square
    let newEp = -1;
    if (Math.abs(piece) === W_P && Math.abs(to - from) === 16) {
      newEp = (from + to) >> 1;
    }

    // halfmove
    if (Math.abs(piece) === W_P || captured !== 0 || flag === MFLAG_EP) this.halfmove = 0;
    else this.halfmove++;

    this.turn ^= 1;
    this.ply++;

    // update hash for castling, ep, turn
    // castling: XOR old rights then new
    const oldCastle = undo.castling;
    for (let i = 0; i < 4; i++) {
      const oldB = (oldCastle >> i) & 1, newB = (this.castling >> i) & 1;
      if (oldB !== newB) this.hash ^= Z_CASTLE[i];
    }
    if (undo.ep >= 0) this.hash ^= Z_EP[undo.ep];
    if (newEp >= 0) this.hash ^= Z_EP[newEp];
    this.ep = newEp;
    this.hash ^= Z_TURN;

    return undo;
  }

  unmake(m: number, u: Undo): void {
    const from = mvFrom(m), to = mvTo(m), promo = mvPromo(m), flag = mvFlag(m);
    const piece = this.board[to]; // placed piece (possibly promoted)

    // restore turn/ep/castling/hash-of-those
    this.hash ^= Z_TURN;
    if (this.ep >= 0) this.hash ^= Z_EP[this.ep];
    if (u.ep >= 0) this.hash ^= Z_EP[u.ep];
    const oldCastle = u.castling;
    for (let i = 0; i < 4; i++) {
      const oldB = (oldCastle >> i) & 1, newB = (this.castling >> i) & 1;
      if (oldB !== newB) this.hash ^= Z_CASTLE[i];
    }

    this.turn ^= 1;
    this.ply--;
    this.ep = u.ep;
    this.castling = u.castling;
    this.halfmove = u.halfmove;

    // remove placed piece
    this.board[to] = 0;
    this.hash ^= Z_PIECE[piece + 6][to];
    if (u.promoted) {
      this.nonPawnMat[this.turn] -= VAL[piece];
    }

    // restore original mover piece (unpromoted)
    const origPiece = u.promoted ? (this.turn === 0 ? W_P : B_P) : piece;
    this.board[from] = origPiece;
    this.hash ^= Z_PIECE[origPiece + 6][from];

    if (piece === W_K) this.kingSq[0] = from;
    if (piece === B_K) this.kingSq[1] = from;

    // captured piece
    if (u.captured !== 0 && flag !== MFLAG_EP) {
      this.board[to] = u.captured;
      this.hash ^= Z_PIECE[u.captured + 6][to];
      this.nonPawnMat[u.captured > 0 ? 0 : 1] += VAL[u.captured];
    }
    if (flag === MFLAG_EP) {
      const capSq = u.epCapSq;
      const capPiece = this.turn === 0 ? B_P : W_P;
      this.board[capSq] = capPiece;
      this.hash ^= Z_PIECE[capPiece + 6][capSq];
      // pawn not in nonPawnMat
    }
    if (flag === MFLAG_CASTLE_K) {
      const rFrom = to + 1, rTo = to - 1;
      const rook = this.board[rTo];
      this.board[rTo] = 0;
      this.board[rFrom] = rook;
      this.hash ^= Z_PIECE[rook + 6][rFrom] ^ Z_PIECE[rook + 6][rTo];
    } else if (flag === MFLAG_CASTLE_Q) {
      const rFrom = to - 2, rTo = to + 1;
      const rook = this.board[rTo];
      this.board[rTo] = 0;
      this.board[rFrom] = rook;
      this.hash ^= Z_PIECE[rook + 6][rFrom] ^ Z_PIECE[rook + 6][rTo];
    }
  }

  // --- attack detection ---
  // Is square `sq` attacked by side `byWhite`?
  isAttacked(sq: Sq, byWhite: boolean): boolean {
    const b = this.board;
    // pawn attacks
    const sqCol = sq & 7;
    if (byWhite) {
      const p1 = sq + 9, p2 = sq + 7;
      if (p1 >= 0 && p1 < 64 && (p1 & 7) - sqCol === 1 && b[p1] === W_P) return true;
      if (p2 >= 0 && p2 < 64 && sqCol - (p2 & 7) === 1 && b[p2] === W_P) return true;
    } else {
      const p3 = sq - 7, p4 = sq - 9;
      if (p3 >= 0 && p3 < 64 && (p3 & 7) - sqCol === 1 && b[p3] === B_P) return true;
      if (p4 >= 0 && p4 < 64 && sqCol - (p4 & 7) === 1 && b[p4] === B_P) return true;
    }
    // knights
    const knight = byWhite ? W_N : B_N;
    for (let i = 0; i < 8; i++) {
      const s = sq + KNIGHT_OFFS[i];
      if (s < 0 || s >= 64) continue;
      if (Math.abs((s >> 3) - (sq >> 3)) + Math.abs((s & 7) - (sq & 7)) !== 3) continue;
      if (b[s] === knight) return true;
    }
    // king
    const king = byWhite ? W_K : B_K;
    for (let i = 0; i < 8; i++) {
      const s = sq + KING_OFFS[i];
      if (s < 0 || s >= 64) continue;
      const dr = (s >> 3) - (sq >> 3);
      const df = (s & 7) - (sq & 7);
      if (dr > 1 || dr < -1 || df > 1 || df < -1) continue;
      if (b[s] === king) return true;
    }
    // bishop/queen diagonals
    const bishop = byWhite ? W_B : B_B;
    const queen = byWhite ? W_Q : B_Q;
    let sr = sq >> 3, sc = sq & 7;
    for (let i = 0; i < 4; i++) {
      let r = sr + BISHOP_DR[i], c = sc + BISHOP_DC[i];
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const pc = b[r * 8 + c];
        if (pc !== 0) {
          if (pc === bishop || pc === queen) return true;
          break;
        }
        r += BISHOP_DR[i]; c += BISHOP_DC[i];
      }
    }
    // rook/queen straight
    const rook = byWhite ? W_R : B_R;
    for (let i = 0; i < 4; i++) {
      let r = sr + ROOK_DR[i], c = sc + ROOK_DC[i];
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const pc = b[r * 8 + c];
        if (pc !== 0) {
          if (pc === rook || pc === queen) return true;
          break;
        }
        r += ROOK_DR[i]; c += ROOK_DC[i];
      }
    }
    return false;
  }

  inCheck(byWhite: boolean): boolean {
    // is the king of color `byWhite` attacked by the other side?
    const ks = this.kingSq[byWhite ? 0 : 1];
    return this.isAttacked(ks, !byWhite);
  }

  // --- move generation ---
  // Generates pseudo-legal moves into the given array; returns count.
  genPseudo(moves: number[]): number {
    moves.length = 0;
    const me = this.turn === 0 ? 1 : -1;
    const white = this.turn === 0;
    const myPawn = white ? W_P : B_P;
    const myKnight = white ? W_N : B_N;
    const myBishop = white ? W_B : B_B;
    const myRook = white ? W_R : B_R;
    const myQueen = white ? W_Q : B_Q;
    const myKing = white ? W_K : B_K;
    const home = white ? 60 : 4;
    const pawnDir = white ? -8 : 8;
    const startRow = white ? 6 : 1;
    const promoRow = white ? 0 : 7;
    const ep = this.ep;

    for (let from = 0; from < 64; from++) {
      const pc = this.board[from];
      if (pc === 0 || (pc > 0) !== white) continue;
      const ap = Math.abs(pc);
      if (ap === W_P) {
        const r = from >> 3, c = from & 7;
        // forward
        const one = from + pawnDir;
        if (okSq(one) && this.board[one] === 0) {
          if ((one >> 3) === promoRow) {
            for (let pr = 1; pr <= 4; pr++) moves.push(makeMove(from, one, pr, MFLAG_NORMAL));
          } else {
            moves.push(makeMove(from, one, 0, MFLAG_NORMAL));
            if (r === startRow) {
              const two = from + 2 * pawnDir;
              if (this.board[two] === 0) moves.push(makeMove(from, two, 0, MFLAG_NORMAL));
            }
          }
        }
        // captures
        for (const dc of [-1, 1]) {
          const to = from + pawnDir + dc;
          if (!okSq(to)) continue;
          const tr = to >> 3, tc = to & 7;
          if (Math.abs(tc - c) !== 1) continue;
          const tgt = this.board[to];
          if (tgt !== 0 && (tgt > 0) !== white) {
            if (tr === promoRow) {
              for (let pr = 1; pr <= 4; pr++) moves.push(makeMove(from, to, pr, MFLAG_NORMAL));
            } else {
              moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
            }
          } else if (to === ep && tgt === 0) {
            moves.push(makeMove(from, to, 0, MFLAG_EP));
          }
        }
      } else if (ap === W_N) {
        for (const o of KNIGHT_OFFS) {
          const to = from + o;
          if (!okSq(to)) continue;
          const dr = Math.abs((to >> 3) - (from >> 3));
          const df = Math.abs((to & 7) - (from & 7));
          if (dr + df !== 3 || Math.min(dr, df) === 0) continue;
          const tgt = this.board[to];
          if (tgt === 0 || (tgt > 0) !== white) moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
        }
      } else if (ap === W_K) {
        for (const o of KING_OFFS) {
          const to = from + o;
          if (!okSq(to)) continue;
          const dr = Math.abs((to >> 3) - (from >> 3));
          const df = Math.abs((to & 7) - (from & 7));
          if (dr > 1 || df > 1) continue;
          const tgt = this.board[to];
          if (tgt === 0 || (tgt > 0) !== white) moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
        }
        // castling
        if (from === home && !this.isAttacked(home, !white)) {
          if ((this.castling & (white ? 1 : 4)) && this.board[home + 1] === 0 && this.board[home + 2] === 0
              && !this.isAttacked(home + 1, !white) && !this.isAttacked(home + 2, !white)
              && this.board[home + 3] === (white ? W_R : B_R)) {
            moves.push(makeMove(from, home + 2, 0, MFLAG_CASTLE_K));
          }
          if ((this.castling & (white ? 2 : 8)) && this.board[home - 1] === 0 && this.board[home - 2] === 0 && this.board[home - 3] === 0
              && !this.isAttacked(home - 1, !white) && !this.isAttacked(home - 2, !white)
              && this.board[home - 4] === (white ? W_R : B_R)) {
            moves.push(makeMove(from, home - 2, 0, MFLAG_CASTLE_Q));
          }
        }
      } else {
        const fromR = from >> 3, fromC = from & 7;
        if (ap === W_B || ap === W_Q) {
          for (let i = 0; i < 4; i++) {
            let r = fromR + BISHOP_DR[i], c = fromC + BISHOP_DC[i];
            while (r >= 0 && r < 8 && c >= 0 && c < 8) {
              const to = r * 8 + c;
              const tgt = this.board[to];
              if (tgt === 0) {
                moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
              } else {
                if ((tgt > 0) !== white) moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
                break;
              }
              r += BISHOP_DR[i]; c += BISHOP_DC[i];
            }
          }
        }
        if (ap === W_R || ap === W_Q) {
          for (let i = 0; i < 4; i++) {
            let r = fromR + ROOK_DR[i], c = fromC + ROOK_DC[i];
            while (r >= 0 && r < 8 && c >= 0 && c < 8) {
              const to = r * 8 + c;
              const tgt = this.board[to];
              if (tgt === 0) {
                moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
              } else {
                if ((tgt > 0) !== white) moves.push(makeMove(from, to, 0, MFLAG_NORMAL));
                break;
              }
              r += ROOK_DR[i]; c += ROOK_DC[i];
            }
          }
        }
      }
    }
    return moves.length;
  }

  genLegal(moves: number[]): number {
    const pseudo: number[] = [];
    this.genPseudo(pseudo);
    moves.length = 0;
    const mover = this.turn;
    for (const m of pseudo) {
      const u = this.make(m);
      // after make, turn flipped; mover's king is at kingSq[mover] (updated for king moves)
      if (!this.isAttacked(this.kingSq[mover], this.turn === 0)) {
        moves.push(m);
      }
      this.unmake(m, u);
    }
    return moves.length;
  }
}

function fenCharToPiece(ch: string): number {
  switch (ch) {
    case "P": return W_P; case "N": return W_N; case "B": return W_B;
    case "R": return W_R; case "Q": return W_Q; case "K": return W_K;
    case "p": return B_P; case "n": return B_N; case "b": return B_B;
    case "r": return B_R; case "q": return B_Q; case "k": return B_K;
  }
  return 0;
}
function pieceToFenChar(pc: number): string {
  const map: Record<number, string> = {
    [W_P]: "P", [W_N]: "N", [W_B]: "B", [W_R]: "R", [W_Q]: "Q", [W_K]: "K",
    [B_P]: "p", [B_N]: "n", [B_B]: "b", [B_R]: "r", [B_Q]: "q", [B_K]: "k",
  };
  return map[pc] || "";
}
function sqNameToIdx(name: string): Sq {
  const c = name.charCodeAt(0) - 97;
  const r = 8 - parseInt(name[1], 10);
  return r * 8 + c;
}
function idxToSqName(idx: Sq): string {
  return String.fromCharCode(97 + (idx & 7)) + (8 - (idx >> 3));
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------
function evaluate(pos: Position): number {
  // positive = good for white; we flip for side-to-move at the end.
  let score = 0;
  let wMat = 0, bMat = 0;
  let wPawns = 0, bPawns = 0;
  let wBishops = 0, bBishops = 0;

  for (let s = 0; s < 64; s++) {
    const pc = pos.board[s];
    if (pc === 0) continue;
    if (pc > 0) {
      wMat += VAL[pc];
      score += PST[pc + 6][s];
      if (pc === W_P) wPawns++;
      else if (pc === W_B) wBishops++;
    } else {
      bMat += VAL[-pc];
      score -= PST[pc + 6][s];
      if (pc === B_P) bPawns++;
      else if (pc === B_B) bBishops++;
    }
  }
  score += wMat - bMat;

  // bishop pair
  if (wBishops >= 2) score += 30;
  if (bBishops >= 2) score -= 30;

  // passed pawns
  score += passedPawnBonus(pos, true) - passedPawnBonus(pos, false);

  // king safety / endgame king centralization
  const totalNonPawn = wMat + bMat - (wPawns + bPawns) * 100;
  if (totalNonPawn < 1600) {
    score += PST_K_EG_W[pos.kingSq[0]] - PST_K_EG_B[pos.kingSq[1]];
  }

  // Endgame mating knowledge: when one side has a decisive advantage, push
  // the enemy king toward the edge/corner so the engine can deliver mate
  // instead of shuffling (K+Q vs K, K+R vs K, etc.).
  if (totalNonPawn < 2400) {
    const matDiff = wMat - bMat;
    if (matDiff > 400) {
      const bk = pos.kingSq[1];
      const br = bk >> 3, bc = bk & 7;
      const bkEdge = Math.max(br, 7 - br, bc, 7 - bc);
      score += bkEdge * bkEdge * 80;
      const cornerDist = Math.min(br + bc, br + 7 - bc, 7 - br + bc, 7 - br + 7 - bc);
      score += (14 - cornerDist) * 150;
      const wk = pos.kingSq[0];
      const kingDist = Math.abs((wk >> 3) - br) + Math.abs((wk & 7) - bc);
      score += (14 - kingDist) * 500;
      let bkCtrl = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = br + dr, nc = bc + dc;
          if (nr < 0 || nr > 7 || nc < 0 || nc > 7) { bkCtrl++; continue; }
          const ns = nr * 8 + nc;
          const p = pos.board[ns];
          if (p > 0) bkCtrl++;
          else if (pos.isAttacked(ns, true)) bkCtrl++;
        }
      }
      score += bkCtrl * 1500;
      for (let s = 0; s < 64; s++) {
        const p = pos.board[s];
        if (p > 0 && p !== W_K && p !== W_P) {
          const sr = s >> 3, sc = s & 7;
          const d = Math.abs(sr - br) + Math.abs(sc - bc);
          score += (14 - d) * (p === W_Q ? 100 : p === W_R ? 80 : 40);
          if ((p === W_Q || p === W_R) && (sr === br || sc === bc)) score += 1500;
        } else if (p === W_P) {
          score += (7 - (s >> 3)) * 1000;
        }
      }
    } else if (matDiff < -400) {
      const wk = pos.kingSq[0];
      const wr = wk >> 3, wc = wk & 7;
      const wkEdge = Math.max(wr, 7 - wr, wc, 7 - wc);
      score -= wkEdge * wkEdge * 80;
      const cornerDist = Math.min(wr + wc, wr + 7 - wc, 7 - wr + wc, 7 - wr + 7 - wc);
      score -= (14 - cornerDist) * 150;
      const bk = pos.kingSq[1];
      const kingDist = Math.abs(wr - (bk >> 3)) + Math.abs(wc - (bk & 7));
      score -= (14 - kingDist) * 500;
      let wkCtrl = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = wr + dr, nc = wc + dc;
          if (nr < 0 || nr > 7 || nc < 0 || nc > 7) { wkCtrl++; continue; }
          const ns = nr * 8 + nc;
          const p = pos.board[ns];
          if (p < 0) wkCtrl++;
          else if (pos.isAttacked(ns, false)) wkCtrl++;
        }
      }
      score -= wkCtrl * 1500;
      for (let s = 0; s < 64; s++) {
        const p = pos.board[s];
        if (p < 0 && p !== B_K && p !== B_P) {
          const sr = s >> 3, sc = s & 7;
          const d = Math.abs(sr - wr) + Math.abs(sc - wc);
          score -= (14 - d) * (p === B_Q ? 100 : p === B_R ? 80 : 40);
          if ((p === B_Q || p === B_R) && (sr === wr || sc === wc)) score -= 1500;
        } else if (p === B_P) {
          score -= (s >> 3) * 1000;
        }
      }
    }
  }

  // tempo
  score += 8;

  return pos.turn === 0 ? score : -score;
}

function countMobility(pos: Position, white: boolean): number {
  let count = 0;
  for (let s = 0; s < 64; s++) {
    const pc = pos.board[s];
    if (pc === 0 || (pc > 0) !== white) continue;
    const ap = Math.abs(pc);
    if (ap === W_N) {
      for (const o of KNIGHT_OFFS) {
        const t = s + o;
        if (!okSq(t)) continue;
        if (Math.abs((t >> 3) - (s >> 3)) + Math.abs((t & 7) - (s & 7)) !== 3) continue;
        if (Math.min(Math.abs((t >> 3) - (s >> 3)), Math.abs((t & 7) - (s & 7))) === 0) continue;
        const tgt = pos.board[t];
        if (tgt === 0 || (tgt > 0) !== white) count++;
      }
    } else if (ap === W_B || ap === W_R || ap === W_Q) {
      const dirs = ap === W_B ? BISHOP_DIRS : ap === W_R ? ROOK_DIRS : QUEEN_DIRS;
      for (const d of dirs) {
        let t = s + d;
        let pr = s >> 3, pc2 = s & 7;
        while (okSq(t)) {
          const tr = t >> 3, tc = t & 7;
          if (Math.abs(tr - pr) > 1 || Math.abs(tc - pc2) > 1) break;
          const tgt = pos.board[t];
          if (tgt === 0) count++;
          else { if ((tgt > 0) !== white) count++; break; }
          pr = tr; pc2 = tc;
          t += d;
        }
      }
    } else if (ap === W_K) {
      for (const o of KING_OFFS) {
        const t = s + o;
        if (!okSq(t)) continue;
        const dr = Math.abs((t >> 3) - (s >> 3)), df = Math.abs((t & 7) - (s & 7));
        if (dr > 1 || df > 1) continue;
        const tgt = pos.board[t];
        if (tgt === 0 || (tgt > 0) !== white) count++;
      }
    }
  }
  return count;
}

function passedPawnBonus(pos: Position, white: boolean): number {
  let bonus = 0;
  const pawn = white ? W_P : B_P;
  for (let s = 0; s < 64; s++) {
    if (pos.board[s] !== pawn) continue;
    const r = s >> 3, c = s & 7;
    let passed = true;
    const span = white ? -1 : 1;
    for (let rr = r + span; white ? rr >= 0 : rr < 8; rr += span) {
      for (let dc = -1; dc <= 1; dc++) {
        const cc = c + dc;
        if (cc < 0 || cc > 7) continue;
        const sq = rr * 8 + cc;
        const pc = pos.board[sq];
        if (pc !== 0 && (pc > 0) !== white && Math.abs(pc) === W_P) { passed = false; break; }
      }
      if (!passed) break;
    }
    if (passed) {
      const dist = white ? r : 7 - r; // distance to promotion
      bonus += [0, 5, 10, 20, 35, 60, 100, 200][dist];
    }
  }
  return bonus;
}

// ---------------------------------------------------------------------------
// Transposition table
// ---------------------------------------------------------------------------
const TT_EXACT = 0, TT_LOWER = 1, TT_UPPER = 2;
interface TTEntry {
  hash: number;
  depth: number;
  score: number;
  flag: number;
  move: number;
}
const TT_SIZE = 1 << 18; // 262k entries
const ttMask = TT_SIZE - 1;
const tt: TTEntry[] = new Array(TT_SIZE);
function ttProbe(hash: number): TTEntry | undefined {
  const e = tt[hash & ttMask];
  if (e && e.hash === hash) return e;
  return undefined;
}
function ttStore(hash: number, depth: number, score: number, flag: number, move: number): void {
  const idx = hash & ttMask;
  const existing = tt[idx];
  // replace if deeper or same depth (always replace for simplicity, prefer deeper)
  if (!existing || existing.depth <= depth) {
    tt[idx] = { hash, depth, score, flag, move };
  }
}

// Repetition history: hashes of positions seen in the current game (to avoid
// threefold repetition draws when the engine is winning but can't see mate).
let gameHistory: number[] = [];
let lastPly = -1;

// Mate score handling
const MATE = 100000;
const INF = 1e9;
function mateScore(ply: number): number { return MATE - ply; }
function matedScore(ply: number): number { return -MATE + ply; }

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
interface Searcher {
  pos: Position;
  deadline: number;
  nodeLimit: number;
  nodes: number;
  stopped: boolean;
  killerMoves: number[][]; // [ply][0/1]
  history: Int32Array; // [piece*64+to]
  searchHist: number[]; // position hashes in current search path
  bestMove: number;
  bestScore: number;
}

function newSearcher(pos: Position, deadline: number, nodeLimit: number): Searcher {
  return {
    pos, deadline, nodeLimit, nodes: 0, stopped: false,
    killerMoves: new Array(64).fill(null).map(() => [0, 0]),
    history: new Int32Array(13 * 64),
    searchHist: [],
    bestMove: 0, bestScore: 0,
  };
}

function checkTime(s: Searcher): boolean {
  s.nodes++;
  if ((s.nodes & 2047) === 0) {
    if (s.nodes >= s.nodeLimit) s.stopped = true;
  }
  return s.stopped;
}

function scoreMove(s: Searcher, m: number, ply: number, ttMove: number): number {
  if (m === ttMove) return 1_000_000;
  const pos = s.pos;
  const to = mvTo(m);
  const victim = Math.abs(pos.board[to]);
  const attacker = Math.abs(pos.board[mvFrom(m)]);
  if (victim !== 0) {
    // MVV-LVA
    return 100000 + victim * 10 - attacker;
  }
  if (mvFlag(m) === MFLAG_EP) return 100000;
  const promo = mvPromo(m);
  if (promo !== 0) return 90000 + promo;
  // killers
  if (s.killerMoves[ply] && s.killerMoves[ply][0] === m) return 80000;
  if (s.killerMoves[ply] && s.killerMoves[ply][1] === m) return 80000 - 1;
  // history
  const piece = pos.board[mvFrom(m)] + 6;
  return s.history[piece * 64 + to];
}

function orderMoves(s: Searcher, moves: number[], ply: number, ttMove: number): void {
  // simple: sort by score
  const scores = moves.map(m => scoreMove(s, m, ply, ttMove));
  for (let i = 0; i < moves.length; i++) {
    for (let j = i + 1; j < moves.length; j++) {
      if (scores[j] > scores[i]) {
        const tm = moves[i]; moves[i] = moves[j]; moves[j] = tm;
        const ts = scores[i]; scores[i] = scores[j]; scores[j] = ts;
      }
    }
  }
}

function quiescence(s: Searcher, alpha: number, beta: number, ply: number): number {
  if (checkTime(s)) return 0;
  const pos = s.pos;
  const standPat = evaluate(pos);
  if (standPat >= beta) return beta;
  if (alpha < standPat) alpha = standPat;

  // generate captures only
  const pseudo: number[] = [];
  const all: number[] = [];
  pos.genPseudo(all);
  for (const m of all) {
    const to = mvTo(m);
    if (pos.board[to] !== 0 || mvFlag(m) === MFLAG_EP || mvPromo(m) !== 0) pseudo.push(m);
  }
  orderMoves(s, pseudo, ply, 0);
  const mover = pos.turn;
  for (const m of pseudo) {
    // Delta pruning: if capturing this piece can't possibly raise alpha, skip
    const to = mvTo(m);
    const captured = pos.board[to];
    const promo = mvPromo(m);
    const gain = (captured !== 0 ? VAL[Math.abs(captured)] : 0) + (promo !== 0 ? VAL[promo] - VAL[1] : 0);
    if (standPat + gain + 200 < alpha) continue;
    const u = pos.make(m);
    if (pos.isAttacked(pos.kingSq[mover], pos.turn === 0)) {
      pos.unmake(m, u);
      continue;
    }
    const score = -quiescence(s, -beta, -alpha, ply + 1);
    pos.unmake(m, u);
    if (s.stopped) return 0;
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

function negamax(s: Searcher, depth: number, alpha: number, beta: number, ply: number): number {
  if (checkTime(s)) return 0;
  const pos = s.pos;

  // Repetition draw detection. A draw is scored when the position has
  // occurred at least twice before (3-fold repetition rule).
  const h = pos.hash;
  let repCount = 0;
  for (let i = 0; i < s.searchHist.length; i++) if (s.searchHist[i] === h) repCount++;
  for (let i = 0; i < gameHistory.length; i++) if (gameHistory[i] === h) repCount++;
  if (repCount >= 2) return -200;

  if (depth <= 0) return quiescence(s, alpha, beta, ply);

  s.searchHist.push(h);
  try {
  const ttEntry = ttProbe(pos.hash);
  let ttMove = 0;
  if (ttEntry) {
    ttMove = ttEntry.move;
    // At the root, never trust a cached score — repetition history may have
    // changed since the entry was stored, so we must re-search to detect
    // draws by repetition. Use the TT move only for ordering.
    if (ply > 0 && ttEntry.depth >= depth) {
      if (ttEntry.flag === TT_EXACT) return ttEntry.score;
      if (ttEntry.flag === TT_LOWER && ttEntry.score >= beta) return ttEntry.score;
      if (ttEntry.flag === TT_UPPER && ttEntry.score <= alpha) return ttEntry.score;
    }
  }

  // check extension / mate detection handled by move gen (no moves => mate)
  const moves: number[] = [];
  pos.genPseudo(moves);
  orderMoves(s, moves, ply, ttMove);

  const mover = pos.turn;
  const ksBefore = pos.kingSq[mover];
  let bestScore = -INF;
  let bestMove = moves[0] || 0;
  let origAlpha = alpha;
  let movesSearched = 0;
  let legalCount = 0;

  // Null move pruning
  if (depth >= 3 && !pos.isAttacked(pos.kingSq[pos.turn], pos.turn === 0)) {
    // ensure we have non-pawn material
    const me = pos.turn;
    if (pos.nonPawnMat[me] > 0) {
      const saveEp = pos.ep;
      pos.ep = -1;
      pos.turn ^= 1;
      pos.ply++;
      pos.hash ^= Z_TURN;
      const R = 2 + (depth > 5 ? 1 : 0) + (depth > 8 ? 1 : 0);
      const nullScore = -negamax(s, depth - 1 - R, -beta, -beta + 1, ply + 1);
      pos.turn ^= 1;
      pos.ply--;
      pos.hash ^= Z_TURN;
      pos.ep = saveEp;
      if (s.stopped) {
        // fall through to move loop so the TT best-move is still stored
      } else if (nullScore >= beta) {
        s.searchHist.pop();
        return beta;
      }
    }
  }

  for (const m of moves) {
    const u = pos.make(m);
    // legality check inline: if own king is in check, move is illegal
    if (pos.isAttacked(pos.kingSq[mover], pos.turn === 0)) {
      pos.unmake(m, u);
      continue;
    }
    legalCount++;
    let score: number;
    // Check extension: if the move gives check, search one ply deeper
    const givesCheck = pos.isAttacked(pos.kingSq[pos.turn], mover === 0);
    // Late move reductions
    let d = depth - 1 + (givesCheck ? 1 : 0);
    if (depth >= 3 && movesSearched >= 3 && mvPromo(m) === 0 && pos.board[mvTo(m)] === 0 && mvFlag(m) === MFLAG_NORMAL && !givesCheck) {
      const R = (depth >= 5 && movesSearched >= 6) ? 2 : 1;
      score = -negamax(s, d - R, -beta, -alpha, ply + 1);
      if (score > alpha) score = -negamax(s, d, -beta, -alpha, ply + 1);
    } else {
      score = -negamax(s, d, -beta, -alpha, ply + 1);
    }
    // Anti-shuffle at root: penalize moves that return to a previously seen
    // position to avoid shuffling in won endgames.
    if (ply === 0) {
      for (let i = 0; i < gameHistory.length; i++) {
        if (gameHistory[i] === pos.hash) { score -= 5000; break; }
      }
    }
    pos.unmake(m, u);
    if (s.stopped) break;

    if (score > bestScore) {
      bestScore = score;
      bestMove = m;
    }
    if (score > alpha) alpha = score;
    if (alpha >= beta) {
      // killer + history
      if (pos.board[mvTo(m)] === 0 && mvPromo(m) === 0 && mvFlag(m) === MFLAG_NORMAL) {
        if (s.killerMoves[ply]) {
          if (s.killerMoves[ply][0] !== m) {
            s.killerMoves[ply][1] = s.killerMoves[ply][0];
            s.killerMoves[ply][0] = m;
          }
        }
        const piece = pos.board[mvFrom(m)] + 6;
        s.history[piece * 64 + mvTo(m)] += depth * depth;
      }
      break;
    }
    movesSearched++;
  }

  if (legalCount === 0) {
    if (pos.isAttacked(ksBefore, pos.turn === 0)) return matedScore(ply);
    return 0; // stalemate
  }

  // Guard: if no move was actually scored (e.g. search stopped before the
  // first legal move completed), bestScore is still -INF. Return 0 instead
  // of propagating -INF up the tree (which would surface as a false mate).
  if (bestScore <= -MATE) return 0;

  // Only store in the TT when the search completed for this node. Storing
  // partial scores (especially -INF) causes false-mate cutoffs in later
  // searches because TT_UPPER with score <= alpha always matches.
  if (!s.stopped) {
    let flag = TT_EXACT;
    if (bestScore <= origAlpha) flag = TT_UPPER;
    else if (bestScore >= beta) flag = TT_LOWER;
    ttStore(pos.hash, depth, bestScore, flag, bestMove);
  }
  return bestScore;
  } finally {
    s.searchHist.pop();
  }
}

function search(pos: Position, maxDepth: number, nodeLimit: number): { move: number; score: number; depth: number; nodes: number } {
  const deadline = Date.now() + 1000; // hard safety cap
  const s = newSearcher(pos, deadline, nodeLimit);
  let bestMove = 0;
  let bestScore = 0;
  let reached = 0;

  // get a legal fallback
  const legal: number[] = [];
  pos.genLegal(legal);
  if (legal.length === 0) return { move: 0, score: 0, depth: 0 };
  bestMove = legal[0];

  for (let depth = 1; depth <= maxDepth; depth++) {
    const score = negamax(s, depth, -INF, INF, 0);
    if (s.stopped) {
      // Pull best move from TT; if absent, keep the previous iteration's move.
      const e = ttProbe(pos.hash);
      if (e && e.move !== 0) bestMove = e.move;
      break;
    }
    const e = ttProbe(pos.hash);
    if (e && e.move !== 0) {
      bestMove = e.move;
      bestScore = score;
      reached = depth;
    }
    if (Math.abs(score) > MATE - 100) break;
  }
  s.bestMove = bestMove;
  s.bestScore = bestScore;
  return { move: bestMove, score: bestScore, depth: reached, nodes: s.nodes };
}

// ---------------------------------------------------------------------------
// SAN matching: given legal SAN list and our move (from,to,promo,flag), find
// the SAN string. We return from/to instead to avoid SAN ambiguity, but the
// protocol allows {"from","to","promotion"}. However the verifier re-checks
// legality, so from/to is sufficient. We still expose a SAN fallback.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

function main() {
  const rl = readline.createInterface({ input: process.stdin });

  rl.on("line", (line: string) => {
    if (!line.trim()) return;
    let req: any;
    try { req = JSON.parse(line); } catch { return; }
    if (req.type !== "choose") return;
    const fen: string = req.fen;
    const turn: string = req.turn;
    const legalSans: string[] = req.legal_moves || [];

    try {
      const pos = Position.fromFen(fen);
      const legal: number[] = [];
      pos.genLegal(legal);

      if (legal.length === 0) {
        process.stdout.write(JSON.stringify({ type: "move", san: legalSans[0] }) + "\n");
        return;
      }

      // Track repetition history across the game. Reset when a new game starts
      // (ply goes backwards relative to the previous request).
      const ply = req.ply ?? 0;
      if (ply < lastPly) gameHistory = [];
      lastPly = ply;

      // Dynamic node limit: spend more time in won endgames so the engine can
      // find mating sequences instead of shuffling.
      let wMat = 0, bMat = 0;
      for (let s = 0; s < 64; s++) {
        const p = pos.board[s];
        if (p > 0) wMat += VAL[p]; else if (p < 0) bMat += VAL[-p];
      }
      const matDiff = Math.abs(wMat - bMat);
      const nodeLimit = matDiff > 1500 ? 1000000 : 100000;
      const t0 = Date.now();
      const result = search(pos, 30, nodeLimit);
      const elapsed = Date.now() - t0;
      process.stderr.write(`seed-2.1-turbo-ts: depth=${result.depth} score=${result.score} nodes=${result.nodes} time=${elapsed}ms\n`);

      const m = result.move;
      // Record the current position and the position after our move so the
      // search can detect future repeats (both engine-to-move and
      // opponent-to-move positions).
      gameHistory.push(pos.hash);
      const u = pos.make(m);
      gameHistory.push(pos.hash);
      pos.unmake(m, u);

      const from = mvFrom(m), to = mvTo(m);
      const promo = mvPromo(m);
      const resp: any = { type: "move", from: idxToSqName(from), to: idxToSqName(to) };
      if (promo !== 0) resp.promotion = ["n", "b", "r", "q"][promo - 1];
      process.stdout.write(JSON.stringify(resp) + "\n");
    } catch (e: any) {
      process.stderr.write("seed-2.1-turbo-ts error: " + (e && e.message) + "\n");
      process.stdout.write(JSON.stringify({ type: "move", san: legalSans[0] }) + "\n");
    }
  });
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}

export { Position, search, evaluate, mvFrom, mvTo, mvPromo, mvFlag, idxToSqName };
