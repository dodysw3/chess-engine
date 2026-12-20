// Ultra-fast 0x88 chess board with incremental PeSTO scores, incremental 64-bit
// Zobrist & pawn hashing (split Uint32), piece lists, undo stack, SEE, move
// generation, legality checks, SAN/UCI conversion, and repetition detection.

import {
  ATK_BISHOP,
  ATK_BP,
  ATK_KING,
  ATK_KNIGHT,
  ATK_ROOK,
  ATK_WP,
  ATTACK_MASK,
  ATTACK_STEP,
  BISHOP,
  BISHOP_DIRS,
  BLACK,
  B_BISHOP,
  B_KING,
  B_KNIGHT,
  B_PAWN,
  B_QUEEN,
  B_ROOK,
  CASTLE_BK,
  CASTLE_BQ,
  CASTLE_MASK,
  CASTLE_WK,
  CASTLE_WQ,
  EMPTY,
  FLAG_CASTLE,
  FLAG_DOUBLE_PUSH,
  FLAG_EP,
  FLAG_NORMAL,
  KING,
  KING_DIRS,
  KNIGHT,
  KNIGHT_DIRS,
  MAX_MOVES,
  PAWN,
  PROMO_CHARS,
  QUEEN,
  ROOK,
  ROOK_DIRS,
  SEE_VALUES,
  SQ_A1,
  SQ_A8,
  SQ_B1,
  SQ_B8,
  SQ_C1,
  SQ_C8,
  SQ_D1,
  SQ_D8,
  SQ_E1,
  SQ_E8,
  SQ_F1,
  SQ_F8,
  SQ_G1,
  SQ_G8,
  SQ_H1,
  SQ_H8,
  WHITE,
  W_BISHOP,
  W_KING,
  W_KNIGHT,
  W_PAWN,
  W_QUEEN,
  W_ROOK,
  charToPiece,
  encodeMove,
  makePiece,
  moveCaptured,
  moveFlag,
  moveFrom,
  movePromo,
  moveTo,
  parseSq,
  pieceColor,
  pieceType,
  sqName,
  sqTo64,
} from "./types.ts";
import { PHASE_INC, PSQT_EG, PSQT_MG } from "./pesto.ts";
import {
  Z_CASTLE_HI,
  Z_CASTLE_LO,
  Z_EP_HI,
  Z_EP_LO,
  Z_PIECE_HI,
  Z_PIECE_LO,
  Z_SIDE_HI,
  Z_SIDE_LO,
} from "./zobrist.ts";

const MAX_STACK = 1024;
const PROMO_TYPES = [QUEEN, ROOK, BISHOP, KNIGHT];

export class Board {
  // 0x88 mailbox: piece code or EMPTY
  readonly sq = new Int8Array(128);

  // Piece list per piece code (0..15): max 10 of any piece (8 pawns + promotions)
  // pieceSq[piece * 16 + i] = 0x88 square
  readonly pieceSq = new Int8Array(16 * 16);
  readonly pieceCount = new Int8Array(16);
  // Reverse index: square (0..127) -> index in pieceSq[piece * 16 + idx]
  readonly pieceIdx = new Int8Array(128);

  // Fast counts & king squares
  readonly kingSq = new Int8Array(2);
  readonly nonPawnCount = new Int8Array(2); // N+B+R+Q count per side
  readonly totalPieces = new Int8Array(2); // all pieces incl king/pawns per side

  // Split 32-bit pawn bitboards (bit = sq64) for ultra-fast pawn structure eval
  wPawnLo = 0;
  wPawnHi = 0;
  bPawnLo = 0;
  bPawnHi = 0;

  // Incremental game state
  side = WHITE;
  castling = 0;
  ep = -1; // 0x88 en passant target square, or -1
  halfmove = 0;
  fullmove = 1;
  mg = 0; // White-positive tapered midgame score
  eg = 0; // White-positive tapered endgame score
  phase = 0; // 0..24

  // Split 64-bit Zobrist hash & pawn hash
  hashLo = 0;
  hashHi = 0;
  pawnHashLo = 0;
  pawnHashHi = 0;

  // History stack for unmake and repetition detection
  sp = 0;
  readonly histCastle = new Uint8Array(MAX_STACK);
  readonly histEp = new Int8Array(MAX_STACK);
  readonly histHalfmove = new Int16Array(MAX_STACK);
  readonly histHashLo = new Uint32Array(MAX_STACK);
  readonly histHashHi = new Uint32Array(MAX_STACK);
  readonly histMove = new Int32Array(MAX_STACK);
  readonly histMovedPiece = new Int8Array(MAX_STACK);

  // Game history hashes (from game start up to current root position)
  gameHistLen = 0;
  readonly gameHashLo = new Uint32Array(1024);
  readonly gameHashHi = new Uint32Array(1024);

  constructor() {
    this.pieceIdx.fill(-1);
  }

  clear(): void {
    this.sq.fill(EMPTY);
    this.pieceSq.fill(0);
    this.pieceCount.fill(0);
    this.pieceIdx.fill(-1);
    this.kingSq[0] = -1;
    this.kingSq[1] = -1;
    this.nonPawnCount[0] = 0;
    this.nonPawnCount[1] = 0;
    this.totalPieces[0] = 0;
    this.totalPieces[1] = 0;
    this.wPawnLo = 0;
    this.wPawnHi = 0;
    this.bPawnLo = 0;
    this.bPawnHi = 0;
    this.side = WHITE;
    this.castling = 0;
    this.ep = -1;
    this.halfmove = 0;
    this.fullmove = 1;
    this.mg = 0;
    this.eg = 0;
    this.phase = 0;
    this.hashLo = 0;
    this.hashHi = 0;
    this.pawnHashLo = 0;
    this.pawnHashHi = 0;
    this.sp = 0;
  }

  // ---- Internal piece manipulation (updates lists, PST, phase, hashes) ----
  putPiece(p: number, s: number): void {
    this.sq[s] = p;
    const idx = this.pieceCount[p];
    this.pieceSq[(p << 4) | idx] = s;
    this.pieceIdx[s] = idx;
    this.pieceCount[p] = idx + 1;

    const pt = p & 7;
    const c = p >>> 3;
    this.totalPieces[c]++;
    if (pt === KING) {
      this.kingSq[c] = s;
    } else if (pt !== PAWN) {
      this.nonPawnCount[c]++;
    }

    const s64 = ((s >>> 4) << 3) | (s & 7);
    const zIdx = (p << 6) | s64;
    this.mg += PSQT_MG[zIdx];
    this.eg += PSQT_EG[zIdx];
    this.phase += PHASE_INC[pt];
    this.hashLo = (this.hashLo ^ Z_PIECE_LO[zIdx]) >>> 0;
    this.hashHi = (this.hashHi ^ Z_PIECE_HI[zIdx]) >>> 0;

    if (pt === PAWN) {
      this.pawnHashLo = (this.pawnHashLo ^ Z_PIECE_LO[zIdx]) >>> 0;
      this.pawnHashHi = (this.pawnHashHi ^ Z_PIECE_HI[zIdx]) >>> 0;
      if (c === WHITE) {
        if (s64 < 32) this.wPawnLo |= 1 << s64;
        else this.wPawnHi |= 1 << (s64 - 32);
      } else {
        if (s64 < 32) this.bPawnLo |= 1 << s64;
        else this.bPawnHi |= 1 << (s64 - 32);
      }
    }
  }

  removePiece(s: number): void {
    const p = this.sq[s];
    this.sq[s] = EMPTY;
    const idx = this.pieceIdx[s];
    const base = p << 4;
    const lastIdx = this.pieceCount[p] - 1;
    this.pieceCount[p] = lastIdx;
    if (idx !== lastIdx) {
      const lastSq = this.pieceSq[base | lastIdx];
      this.pieceSq[base | idx] = lastSq;
      this.pieceIdx[lastSq] = idx;
    }
    this.pieceIdx[s] = -1;

    const pt = p & 7;
    const c = p >>> 3;
    this.totalPieces[c]--;
    if (pt !== PAWN && pt !== KING) {
      this.nonPawnCount[c]--;
    }

    const s64 = ((s >>> 4) << 3) | (s & 7);
    const zIdx = (p << 6) | s64;
    this.mg -= PSQT_MG[zIdx];
    this.eg -= PSQT_EG[zIdx];
    this.phase -= PHASE_INC[pt];
    this.hashLo = (this.hashLo ^ Z_PIECE_LO[zIdx]) >>> 0;
    this.hashHi = (this.hashHi ^ Z_PIECE_HI[zIdx]) >>> 0;

    if (pt === PAWN) {
      this.pawnHashLo = (this.pawnHashLo ^ Z_PIECE_LO[zIdx]) >>> 0;
      this.pawnHashHi = (this.pawnHashHi ^ Z_PIECE_HI[zIdx]) >>> 0;
      if (c === WHITE) {
        if (s64 < 32) this.wPawnLo &= ~(1 << s64);
        else this.wPawnHi &= ~(1 << (s64 - 32));
      } else {
        if (s64 < 32) this.bPawnLo &= ~(1 << s64);
        else this.bPawnHi &= ~(1 << (s64 - 32));
      }
    }
  }

  movePiece(from: number, to: number): void {
    const p = this.sq[from];
    this.sq[from] = EMPTY;
    this.sq[to] = p;
    const idx = this.pieceIdx[from];
    this.pieceSq[(p << 4) | idx] = to;
    this.pieceIdx[to] = idx;
    this.pieceIdx[from] = -1;

    const pt = p & 7;
    const c = p >>> 3;
    if (pt === KING) this.kingSq[c] = to;

    const f64 = ((from >>> 4) << 3) | (from & 7);
    const t64 = ((to >>> 4) << 3) | (to & 7);
    const fIdx = (p << 6) | f64;
    const tIdx = (p << 6) | t64;

    this.mg += PSQT_MG[tIdx] - PSQT_MG[fIdx];
    this.eg += PSQT_EG[tIdx] - PSQT_EG[fIdx];
    this.hashLo = (this.hashLo ^ Z_PIECE_LO[fIdx] ^ Z_PIECE_LO[tIdx]) >>> 0;
    this.hashHi = (this.hashHi ^ Z_PIECE_HI[fIdx] ^ Z_PIECE_HI[tIdx]) >>> 0;

    if (pt === PAWN) {
      this.pawnHashLo = (this.pawnHashLo ^ Z_PIECE_LO[fIdx] ^ Z_PIECE_LO[tIdx]) >>> 0;
      this.pawnHashHi = (this.pawnHashHi ^ Z_PIECE_HI[fIdx] ^ Z_PIECE_HI[tIdx]) >>> 0;
      if (c === WHITE) {
        if (f64 < 32) this.wPawnLo &= ~(1 << f64);
        else this.wPawnHi &= ~(1 << (f64 - 32));
        if (t64 < 32) this.wPawnLo |= 1 << t64;
        else this.wPawnHi |= 1 << (t64 - 32);
      } else {
        if (f64 < 32) this.bPawnLo &= ~(1 << f64);
        else this.bPawnHi &= ~(1 << (f64 - 32));
        if (t64 < 32) this.bPawnLo |= 1 << t64;
        else this.bPawnHi |= 1 << (t64 - 32);
      }
    }
  }

  // ---- FEN parsing (handles both standard w/b and runner white/black, 4 or 6 fields) ----
  parseFen(fen: string, turnFallback?: string): void {
    this.clear();
    const parts = fen.trim().split(/\s+/);
    const ranks = parts[0].split("/");
    for (let i = 0; i < 8; i++) {
      const rankStr = ranks[i] ?? "";
      const r = 7 - i;
      let f = 0;
      for (let j = 0; j < rankStr.length; j++) {
        const ch = rankStr[j];
        const code = ch.charCodeAt(0);
        if (code >= 49 && code <= 56) {
          f += code - 48;
        } else {
          const p = charToPiece(ch);
          if (p !== EMPTY && f < 8) {
            this.putPiece(p, (r << 4) | f);
            f++;
          }
        }
      }
    }

    const turnStr = (parts[1] ?? turnFallback ?? "w").toLowerCase();
    this.side = turnStr === "b" || turnStr === "black" ? BLACK : WHITE;
    if (this.side === BLACK) {
      this.hashLo = (this.hashLo ^ Z_SIDE_LO) >>> 0;
      this.hashHi = (this.hashHi ^ Z_SIDE_HI) >>> 0;
    }

    const castleStr = parts[2] ?? "-";
    let c = 0;
    if (castleStr.includes("K")) c |= CASTLE_WK;
    if (castleStr.includes("Q")) c |= CASTLE_WQ;
    if (castleStr.includes("k")) c |= CASTLE_BK;
    if (castleStr.includes("q")) c |= CASTLE_BQ;
    this.castling = c;
    this.hashLo = (this.hashLo ^ Z_CASTLE_LO[c]) >>> 0;
    this.hashHi = (this.hashHi ^ Z_CASTLE_HI[c]) >>> 0;

    const epStr = parts[3] ?? "-";
    if (epStr !== "-" && epStr.length === 2) {
      const sq = parseSq(epStr);
      if (sq >= 0) {
        this.ep = sq;
        const ef = sq & 7;
        this.hashLo = (this.hashLo ^ Z_EP_LO[ef]) >>> 0;
        this.hashHi = (this.hashHi ^ Z_EP_HI[ef]) >>> 0;
      }
    }

    if (parts[4]) {
      const hm = parseInt(parts[4], 10);
      if (!Number.isNaN(hm) && hm >= 0) this.halfmove = hm;
    }
    if (parts[5]) {
      const fm = parseInt(parts[5], 10);
      if (!Number.isNaN(fm) && fm >= 1) this.fullmove = fm;
    }
  }

  toFen4(): string {
    let out = "";
    for (let r = 7; r >= 0; r--) {
      let empty = 0;
      for (let f = 0; f < 8; f++) {
        const p = this.sq[(r << 4) | f];
        if (p === EMPTY) {
          empty++;
        } else {
          if (empty > 0) {
            out += String(empty);
            empty = 0;
          }
          out += " PNBRQK  pnbrqk "[p];
        }
      }
      if (empty > 0) out += String(empty);
      if (r > 0) out += "/";
    }
    let cas = "";
    if (this.castling & CASTLE_WK) cas += "K";
    if (this.castling & CASTLE_WQ) cas += "Q";
    if (this.castling & CASTLE_BK) cas += "k";
    if (this.castling & CASTLE_BQ) cas += "q";
    return `${out} ${this.side === WHITE ? "w" : "b"} ${cas || "-"} ${this.ep >= 0 ? sqName(this.ep) : "-"}`;
  }

  // ---- Attack detection ----
  isSquareAttacked(sq: number, bySide: number): boolean {
    const board = this.sq;
    const base = bySide << 3;

    // Pawns
    if (bySide === WHITE) {
      const p1 = sq - 17;
      if ((p1 & 0x88) === 0 && board[p1] === W_PAWN) return true;
      const p2 = sq - 15;
      if ((p2 & 0x88) === 0 && board[p2] === W_PAWN) return true;
    } else {
      const p1 = sq + 17;
      if ((p1 & 0x88) === 0 && board[p1] === B_PAWN) return true;
      const p2 = sq + 15;
      if ((p2 & 0x88) === 0 && board[p2] === B_PAWN) return true;
    }

    // Knights
    const kn = base | KNIGHT;
    for (let i = 0; i < 8; i++) {
      const s = sq + KNIGHT_DIRS[i];
      if ((s & 0x88) === 0 && board[s] === kn) return true;
    }

    // King
    const ki = base | KING;
    for (let i = 0; i < 8; i++) {
      const s = sq + KING_DIRS[i];
      if ((s & 0x88) === 0 && board[s] === ki) return true;
    }

    // Bishops / Queens
    const bi = base | BISHOP;
    const qu = base | QUEEN;
    for (let i = 0; i < 4; i++) {
      const d = BISHOP_DIRS[i];
      let s = sq + d;
      while ((s & 0x88) === 0) {
        const p = board[s];
        if (p !== EMPTY) {
          if (p === bi || p === qu) return true;
          break;
        }
        s += d;
      }
    }

    // Rooks / Queens
    const rk = base | ROOK;
    for (let i = 0; i < 4; i++) {
      const d = ROOK_DIRS[i];
      let s = sq + d;
      while ((s & 0x88) === 0) {
        const p = board[s];
        if (p !== EMPTY) {
          if (p === rk || p === qu) return true;
          break;
        }
        s += d;
      }
    }

    return false;
  }

  inCheck(side = this.side): boolean {
    const ksq = this.kingSq[side];
    if (ksq < 0) return false;
    return this.isSquareAttacked(ksq, side ^ 1);
  }

  // Does a move leave the opponent in check? (Fast check after makeMove is just inCheck())
  givesCheck(m: number): boolean {
    if (!this.makeMove(m)) return false;
    const chk = this.inCheck(this.side);
    this.unmakeMove();
    return chk;
  }

  // ---- Make / Unmake ----
  makeMove(m: number): boolean {
    const sp = this.sp;
    const side = this.side;
    const enemy = side ^ 1;
    const from = m & 0x7f;
    const to = (m >>> 7) & 0x7f;
    const promo = (m >>> 14) & 7;
    const flag = (m >>> 17) & 3;
    const movedPiece = this.sq[from];

    this.histCastle[sp] = this.castling;
    this.histEp[sp] = this.ep;
    this.histHalfmove[sp] = this.halfmove;
    this.histHashLo[sp] = this.hashLo;
    this.histHashHi[sp] = this.hashHi;
    this.histMove[sp] = m;
    this.histMovedPiece[sp] = movedPiece;
    this.sp = sp + 1;

    // Clear old ep hash
    if (this.ep >= 0) {
      const ef = this.ep & 7;
      this.hashLo = (this.hashLo ^ Z_EP_LO[ef]) >>> 0;
      this.hashHi = (this.hashHi ^ Z_EP_HI[ef]) >>> 0;
      this.ep = -1;
    }

    const cap = this.sq[to];
    if (flag === FLAG_EP) {
      const capSq = side === WHITE ? to - 16 : to + 16;
      this.removePiece(capSq);
      this.movePiece(from, to);
      this.halfmove = 0;
    } else if (flag === FLAG_CASTLE) {
      this.movePiece(from, to);
      if (to === SQ_G1) this.movePiece(SQ_H1, SQ_F1);
      else if (to === SQ_C1) this.movePiece(SQ_A1, SQ_D1);
      else if (to === SQ_G8) this.movePiece(SQ_H8, SQ_F8);
      else if (to === SQ_C8) this.movePiece(SQ_A8, SQ_D8);
      this.halfmove++;
    } else {
      if (cap !== EMPTY) {
        this.removePiece(to);
        this.halfmove = 0;
      } else if ((movedPiece & 7) === PAWN) {
        this.halfmove = 0;
      } else {
        this.halfmove++;
      }

      if (promo !== 0) {
        this.removePiece(from);
        this.putPiece((side << 3) | promo, to);
      } else {
        this.movePiece(from, to);
      }

      if (flag === FLAG_DOUBLE_PUSH) {
        const epSq = side === WHITE ? from + 16 : from - 16;
        // Only hash ep square if an enemy pawn can actually capture there?
        // Actually the verifier keeps ep square unconditionally on double push, so
        // keeping it unconditionally matches verifier FEN & repetition rules identically!
        this.ep = epSq;
        const ef = epSq & 7;
        this.hashLo = (this.hashLo ^ Z_EP_LO[ef]) >>> 0;
        this.hashHi = (this.hashHi ^ Z_EP_HI[ef]) >>> 0;
      }
    }

    // Update castling rights
    const oldCas = this.castling;
    const f64 = ((from >>> 4) << 3) | (from & 7);
    const t64 = ((to >>> 4) << 3) | (to & 7);
    const newCas = oldCas & CASTLE_MASK[f64] & CASTLE_MASK[t64];
    if (newCas !== oldCas) {
      this.hashLo = (this.hashLo ^ Z_CASTLE_LO[oldCas] ^ Z_CASTLE_LO[newCas]) >>> 0;
      this.hashHi = (this.hashHi ^ Z_CASTLE_HI[oldCas] ^ Z_CASTLE_HI[newCas]) >>> 0;
      this.castling = newCas;
    }

    // Toggle side
    this.side = enemy;
    this.hashLo = (this.hashLo ^ Z_SIDE_LO) >>> 0;
    this.hashHi = (this.hashHi ^ Z_SIDE_HI) >>> 0;
    if (side === BLACK) this.fullmove++;

    // Legality check: did mover leave own king in check?
    if (this.isSquareAttacked(this.kingSq[side], enemy)) {
      this.unmakeMove();
      return false;
    }
    return true;
  }

  unmakeMove(): void {
    const sp = this.sp - 1;
    this.sp = sp;
    const m = this.histMove[sp];
    const from = m & 0x7f;
    const to = (m >>> 7) & 0x7f;
    const promo = (m >>> 14) & 7;
    const flag = (m >>> 17) & 3;
    const captured = (m >>> 19) & 0xf;

    const enemy = this.side;
    const side = enemy ^ 1;
    this.side = side;
    if (side === BLACK) this.fullmove--;

    if (flag === FLAG_EP) {
      this.movePiece(to, from);
      const capSq = side === WHITE ? to - 16 : to + 16;
      this.putPiece((enemy << 3) | PAWN, capSq);
    } else if (flag === FLAG_CASTLE) {
      this.movePiece(to, from);
      if (to === SQ_G1) this.movePiece(SQ_F1, SQ_H1);
      else if (to === SQ_C1) this.movePiece(SQ_D1, SQ_A1);
      else if (to === SQ_G8) this.movePiece(SQ_F8, SQ_H8);
      else if (to === SQ_C8) this.movePiece(SQ_D8, SQ_A8);
    } else {
      if (promo !== 0) {
        this.removePiece(to);
        this.putPiece((side << 3) | PAWN, from);
      } else {
        this.movePiece(to, from);
      }
      if (captured !== EMPTY) {
        this.putPiece(captured, to);
      }
    }

    // Restore saved state exactly (including exact hashes)
    this.castling = this.histCastle[sp];
    this.ep = this.histEp[sp];
    this.halfmove = this.histHalfmove[sp];
    this.hashLo = this.histHashLo[sp];
    this.hashHi = this.histHashHi[sp];
  }

  makeNullMove(): void {
    const sp = this.sp;
    this.histCastle[sp] = this.castling;
    this.histEp[sp] = this.ep;
    this.histHalfmove[sp] = this.halfmove;
    this.histHashLo[sp] = this.hashLo;
    this.histHashHi[sp] = this.hashHi;
    this.histMove[sp] = 0;
    this.histMovedPiece[sp] = 0;
    this.sp = sp + 1;

    if (this.ep >= 0) {
      const ef = this.ep & 7;
      this.hashLo = (this.hashLo ^ Z_EP_LO[ef]) >>> 0;
      this.hashHi = (this.hashHi ^ Z_EP_HI[ef]) >>> 0;
      this.ep = -1;
    }
    this.side ^= 1;
    this.hashLo = (this.hashLo ^ Z_SIDE_LO) >>> 0;
    this.hashHi = (this.hashHi ^ Z_SIDE_HI) >>> 0;
    this.halfmove++;
  }

  unmakeNullMove(): void {
    const sp = this.sp - 1;
    this.sp = sp;
    this.side ^= 1;
    this.castling = this.histCastle[sp];
    this.ep = this.histEp[sp];
    this.halfmove = this.histHalfmove[sp];
    this.hashLo = this.histHashLo[sp];
    this.hashHi = this.histHashHi[sp];
  }

  // ---- Pseudo-legal move generation ----
  // Writes packed moves into `out` starting at index `offset`, returns new end index.
  generateMoves(out: Int32Array, offset: number, capturesOnly: boolean): number {
    let n = offset;
    const board = this.sq;
    const side = this.side;
    const enemy = side ^ 1;
    const base = side << 3;
    const ep = this.ep;

    // 1. Pawns
    const pawnPiece = base | PAWN;
    const pBase = pawnPiece << 4;
    const pCount = this.pieceCount[pawnPiece];
    if (side === WHITE) {
      for (let i = 0; i < pCount; i++) {
        const from = this.pieceSq[pBase | i];
        const r = from >>> 4;
        const promoRank = r === 6;

        // Captures
        const c1 = from + 15;
        if ((c1 & 0x88) === 0) {
          const cap = board[c1];
          if (cap !== EMPTY && (cap >>> 3) === BLACK) {
            if (promoRank) {
              out[n++] = encodeMove(from, c1, QUEEN, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c1, ROOK, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c1, BISHOP, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c1, KNIGHT, FLAG_NORMAL, cap);
            } else {
              out[n++] = encodeMove(from, c1, 0, FLAG_NORMAL, cap);
            }
          } else if (c1 === ep) {
            out[n++] = encodeMove(from, c1, 0, FLAG_EP, B_PAWN);
          }
        }
        const c2 = from + 17;
        if ((c2 & 0x88) === 0) {
          const cap = board[c2];
          if (cap !== EMPTY && (cap >>> 3) === BLACK) {
            if (promoRank) {
              out[n++] = encodeMove(from, c2, QUEEN, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c2, ROOK, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c2, BISHOP, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c2, KNIGHT, FLAG_NORMAL, cap);
            } else {
              out[n++] = encodeMove(from, c2, 0, FLAG_NORMAL, cap);
            }
          } else if (c2 === ep) {
            out[n++] = encodeMove(from, c2, 0, FLAG_EP, B_PAWN);
          }
        }

        // Pushes
        const to1 = from + 16;
        if (board[to1] === EMPTY) {
          if (promoRank) {
            out[n++] = encodeMove(from, to1, QUEEN, FLAG_NORMAL, 0);
            if (!capturesOnly) {
              out[n++] = encodeMove(from, to1, ROOK, FLAG_NORMAL, 0);
              out[n++] = encodeMove(from, to1, BISHOP, FLAG_NORMAL, 0);
              out[n++] = encodeMove(from, to1, KNIGHT, FLAG_NORMAL, 0);
            }
          } else if (!capturesOnly) {
            out[n++] = encodeMove(from, to1, 0, FLAG_NORMAL, 0);
            if (r === 1) {
              const to2 = from + 32;
              if (board[to2] === EMPTY) {
                out[n++] = encodeMove(from, to2, 0, FLAG_DOUBLE_PUSH, 0);
              }
            }
          }
        }
      }
    } else {
      for (let i = 0; i < pCount; i++) {
        const from = this.pieceSq[pBase | i];
        const r = from >>> 4;
        const promoRank = r === 1;

        const c1 = from - 15;
        if ((c1 & 0x88) === 0) {
          const cap = board[c1];
          if (cap !== EMPTY && (cap >>> 3) === WHITE) {
            if (promoRank) {
              out[n++] = encodeMove(from, c1, QUEEN, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c1, ROOK, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c1, BISHOP, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c1, KNIGHT, FLAG_NORMAL, cap);
            } else {
              out[n++] = encodeMove(from, c1, 0, FLAG_NORMAL, cap);
            }
          } else if (c1 === ep) {
            out[n++] = encodeMove(from, c1, 0, FLAG_EP, W_PAWN);
          }
        }
        const c2 = from - 17;
        if ((c2 & 0x88) === 0) {
          const cap = board[c2];
          if (cap !== EMPTY && (cap >>> 3) === WHITE) {
            if (promoRank) {
              out[n++] = encodeMove(from, c2, QUEEN, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c2, ROOK, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c2, BISHOP, FLAG_NORMAL, cap);
              out[n++] = encodeMove(from, c2, KNIGHT, FLAG_NORMAL, cap);
            } else {
              out[n++] = encodeMove(from, c2, 0, FLAG_NORMAL, cap);
            }
          } else if (c2 === ep) {
            out[n++] = encodeMove(from, c2, 0, FLAG_EP, W_PAWN);
          }
        }

        const to1 = from - 16;
        if (board[to1] === EMPTY) {
          if (promoRank) {
            out[n++] = encodeMove(from, to1, QUEEN, FLAG_NORMAL, 0);
            if (!capturesOnly) {
              out[n++] = encodeMove(from, to1, ROOK, FLAG_NORMAL, 0);
              out[n++] = encodeMove(from, to1, BISHOP, FLAG_NORMAL, 0);
              out[n++] = encodeMove(from, to1, KNIGHT, FLAG_NORMAL, 0);
            }
          } else if (!capturesOnly) {
            out[n++] = encodeMove(from, to1, 0, FLAG_NORMAL, 0);
            if (r === 6) {
              const to2 = from - 32;
              if (board[to2] === EMPTY) {
                out[n++] = encodeMove(from, to2, 0, FLAG_DOUBLE_PUSH, 0);
              }
            }
          }
        }
      }
    }

    // 2. Knights
    const nPiece = base | KNIGHT;
    const nBase = nPiece << 4;
    const nCount = this.pieceCount[nPiece];
    for (let i = 0; i < nCount; i++) {
      const from = this.pieceSq[nBase | i];
      for (let d = 0; d < 8; d++) {
        const to = from + KNIGHT_DIRS[d];
        if ((to & 0x88) !== 0) continue;
        const cap = board[to];
        if (cap === EMPTY) {
          if (!capturesOnly) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, 0);
        } else if ((cap >>> 3) === enemy) {
          out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, cap);
        }
      }
    }

    // 3. Bishops
    const bPiece = base | BISHOP;
    const bBase = bPiece << 4;
    const bCount = this.pieceCount[bPiece];
    for (let i = 0; i < bCount; i++) {
      const from = this.pieceSq[bBase | i];
      for (let d = 0; d < 4; d++) {
        const step = BISHOP_DIRS[d];
        let to = from + step;
        while ((to & 0x88) === 0) {
          const cap = board[to];
          if (cap === EMPTY) {
            if (!capturesOnly) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, 0);
          } else {
            if ((cap >>> 3) === enemy) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, cap);
            break;
          }
          to += step;
        }
      }
    }

    // 4. Rooks
    const rPiece = base | ROOK;
    const rBase = rPiece << 4;
    const rCount = this.pieceCount[rPiece];
    for (let i = 0; i < rCount; i++) {
      const from = this.pieceSq[rBase | i];
      for (let d = 0; d < 4; d++) {
        const step = ROOK_DIRS[d];
        let to = from + step;
        while ((to & 0x88) === 0) {
          const cap = board[to];
          if (cap === EMPTY) {
            if (!capturesOnly) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, 0);
          } else {
            if ((cap >>> 3) === enemy) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, cap);
            break;
          }
          to += step;
        }
      }
    }

    // 5. Queens
    const qPiece = base | QUEEN;
    const qBase = qPiece << 4;
    const qCount = this.pieceCount[qPiece];
    for (let i = 0; i < qCount; i++) {
      const from = this.pieceSq[qBase | i];
      for (let d = 0; d < 8; d++) {
        const step = KING_DIRS[d];
        let to = from + step;
        while ((to & 0x88) === 0) {
          const cap = board[to];
          if (cap === EMPTY) {
            if (!capturesOnly) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, 0);
          } else {
            if ((cap >>> 3) === enemy) out[n++] = encodeMove(from, to, 0, FLAG_NORMAL, cap);
            break;
          }
          to += step;
        }
      }
    }

    // 6. King + Castling
    const ksq = this.kingSq[side];
    if (ksq >= 0) {
      for (let d = 0; d < 8; d++) {
        const to = ksq + KING_DIRS[d];
        if ((to & 0x88) !== 0) continue;
        const cap = board[to];
        if (cap === EMPTY) {
          if (!capturesOnly) out[n++] = encodeMove(ksq, to, 0, FLAG_NORMAL, 0);
        } else if ((cap >>> 3) === enemy) {
          out[n++] = encodeMove(ksq, to, 0, FLAG_NORMAL, cap);
        }
      }

      if (!capturesOnly) {
        if (side === WHITE && ksq === SQ_E1) {
          if (
            (this.castling & CASTLE_WK) !== 0 &&
            board[SQ_F1] === EMPTY &&
            board[SQ_G1] === EMPTY &&
            board[SQ_H1] === W_ROOK &&
            !this.isSquareAttacked(SQ_E1, BLACK) &&
            !this.isSquareAttacked(SQ_F1, BLACK) &&
            !this.isSquareAttacked(SQ_G1, BLACK)
          ) {
            out[n++] = encodeMove(SQ_E1, SQ_G1, 0, FLAG_CASTLE, 0);
          }
          if (
            (this.castling & CASTLE_WQ) !== 0 &&
            board[SQ_D1] === EMPTY &&
            board[SQ_C1] === EMPTY &&
            board[SQ_B1] === EMPTY &&
            board[SQ_A1] === W_ROOK &&
            !this.isSquareAttacked(SQ_E1, BLACK) &&
            !this.isSquareAttacked(SQ_D1, BLACK) &&
            !this.isSquareAttacked(SQ_C1, BLACK)
          ) {
            out[n++] = encodeMove(SQ_E1, SQ_C1, 0, FLAG_CASTLE, 0);
          }
        } else if (side === BLACK && ksq === SQ_E8) {
          if (
            (this.castling & CASTLE_BK) !== 0 &&
            board[SQ_F8] === EMPTY &&
            board[SQ_G8] === EMPTY &&
            board[SQ_H8] === B_ROOK &&
            !this.isSquareAttacked(SQ_E8, WHITE) &&
            !this.isSquareAttacked(SQ_F8, WHITE) &&
            !this.isSquareAttacked(SQ_G8, WHITE)
          ) {
            out[n++] = encodeMove(SQ_E8, SQ_G8, 0, FLAG_CASTLE, 0);
          }
          if (
            (this.castling & CASTLE_BQ) !== 0 &&
            board[SQ_D8] === EMPTY &&
            board[SQ_C8] === EMPTY &&
            board[SQ_B8] === EMPTY &&
            board[SQ_A8] === B_ROOK &&
            !this.isSquareAttacked(SQ_E8, WHITE) &&
            !this.isSquareAttacked(SQ_D8, WHITE) &&
            !this.isSquareAttacked(SQ_C8, WHITE)
          ) {
            out[n++] = encodeMove(SQ_E8, SQ_C8, 0, FLAG_CASTLE, 0);
          }
        }
      }
    }

    return n;
  }

  generateLegalMoves(): number[] {
    const buf = new Int32Array(MAX_MOVES);
    const n = this.generateMoves(buf, 0, false);
    const legal: number[] = [];
    for (let i = 0; i < n; i++) {
      const m = buf[i];
      if (this.makeMove(m)) {
        legal.push(m);
        this.unmakeMove();
      }
    }
    return legal;
  }

  // ---- Fast pseudo-legal validation for TT/killer/countermove moves ----
  isPseudoLegal(m: number): boolean {
    if (m === 0) return false;
    const from = m & 0x7f;
    const to = (m >>> 7) & 0x7f;
    if ((from & 0x88) !== 0 || (to & 0x88) !== 0 || from === to) return false;
    const promo = (m >>> 14) & 7;
    const flag = (m >>> 17) & 3;
    const captured = (m >>> 19) & 0xf;
    const p = this.sq[from];
    if (p === EMPTY || (p >>> 3) !== this.side) return false;
    const pt = p & 7;
    const dest = this.sq[to];

    if (flag === FLAG_CASTLE) {
      if (pt !== KING || promo !== 0 || captured !== 0) return false;
      const enemy = this.side ^ 1;
      if (this.side === WHITE && from === SQ_E1) {
        if (to === SQ_G1) {
          return (
            (this.castling & CASTLE_WK) !== 0 &&
            this.sq[SQ_F1] === EMPTY &&
            this.sq[SQ_G1] === EMPTY &&
            this.sq[SQ_H1] === W_ROOK &&
            !this.isSquareAttacked(SQ_E1, enemy) &&
            !this.isSquareAttacked(SQ_F1, enemy) &&
            !this.isSquareAttacked(SQ_G1, enemy)
          );
        }
        if (to === SQ_C1) {
          return (
            (this.castling & CASTLE_WQ) !== 0 &&
            this.sq[SQ_D1] === EMPTY &&
            this.sq[SQ_C1] === EMPTY &&
            this.sq[SQ_B1] === EMPTY &&
            this.sq[SQ_A1] === W_ROOK &&
            !this.isSquareAttacked(SQ_E1, enemy) &&
            !this.isSquareAttacked(SQ_D1, enemy) &&
            !this.isSquareAttacked(SQ_C1, enemy)
          );
        }
      } else if (this.side === BLACK && from === SQ_E8) {
        if (to === SQ_G8) {
          return (
            (this.castling & CASTLE_BK) !== 0 &&
            this.sq[SQ_F8] === EMPTY &&
            this.sq[SQ_G8] === EMPTY &&
            this.sq[SQ_H8] === B_ROOK &&
            !this.isSquareAttacked(SQ_E8, enemy) &&
            !this.isSquareAttacked(SQ_F8, enemy) &&
            !this.isSquareAttacked(SQ_G8, enemy)
          );
        }
        if (to === SQ_C8) {
          return (
            (this.castling & CASTLE_BQ) !== 0 &&
            this.sq[SQ_D8] === EMPTY &&
            this.sq[SQ_C8] === EMPTY &&
            this.sq[SQ_B8] === EMPTY &&
            this.sq[SQ_A8] === B_ROOK &&
            !this.isSquareAttacked(SQ_E8, enemy) &&
            !this.isSquareAttacked(SQ_D8, enemy) &&
            !this.isSquareAttacked(SQ_C8, enemy)
          );
        }
      }
      return false;
    }

    if (flag === FLAG_EP) {
      if (pt !== PAWN || to !== this.ep || dest !== EMPTY || promo !== 0) return false;
      const capExpected = ((this.side ^ 1) << 3) | PAWN;
      if (captured !== capExpected) return false;
      const diff = to - from;
      if (this.side === WHITE) {
        return (diff === 15 || diff === 17) && this.sq[to - 16] === B_PAWN;
      }
      return (diff === -15 || diff === -17) && this.sq[to + 16] === W_PAWN;
    }

    if (dest !== captured) return false;
    if (dest !== EMPTY && (dest >>> 3) === this.side) return false;

    const diff = to - from;
    if (pt === PAWN) {
      const r = from >>> 4;
      if (this.side === WHITE) {
        if (flag === FLAG_DOUBLE_PUSH) {
          return r === 1 && diff === 32 && dest === EMPTY && this.sq[from + 16] === EMPTY && promo === 0;
        }
        const isPromo = r === 6;
        if (isPromo ? promo < KNIGHT || promo > QUEEN : promo !== 0) return false;
        if (dest === EMPTY) return diff === 16;
        return diff === 15 || diff === 17;
      } else {
        if (flag === FLAG_DOUBLE_PUSH) {
          return r === 6 && diff === -32 && dest === EMPTY && this.sq[from - 16] === EMPTY && promo === 0;
        }
        const isPromo = r === 1;
        if (isPromo ? promo < KNIGHT || promo > QUEEN : promo !== 0) return false;
        if (dest === EMPTY) return diff === -16;
        return diff === -15 || diff === -17;
      }
    }

    if (promo !== 0 || flag !== FLAG_NORMAL) return false;
    const mask = ATTACK_MASK[diff + 128];
    if (pt === KNIGHT) return (mask & ATK_KNIGHT) !== 0;
    if (pt === KING) return (mask & ATK_KING) !== 0;
    if (pt === BISHOP) {
      if ((mask & ATK_BISHOP) === 0) return false;
    } else if (pt === ROOK) {
      if ((mask & ATK_ROOK) === 0) return false;
    } else if (pt === QUEEN) {
      if ((mask & (ATK_BISHOP | ATK_ROOK)) === 0) return false;
    }
    const step = ATTACK_STEP[diff + 128];
    if (step === 0) return false;
    let s = from + step;
    while (s !== to) {
      if (this.sq[s] !== EMPTY) return false;
      s += step;
    }
    return true;
  }

  // ---- Static Exchange Evaluation (SEE) ----
  // Finds the least valuable attacker to `targetSq` belonging to `side`, ignoring squares
  // already removed (tracked in temp board mutation, restored cleanly before return).
  private findLeastValuableAttacker(sq: number, side: number): number {
    const board = this.sq;
    const base = side << 3;

    // 1. Pawns
    if (side === WHITE) {
      const p1 = sq - 17;
      if ((p1 & 0x88) === 0 && board[p1] === W_PAWN) return p1;
      const p2 = sq - 15;
      if ((p2 & 0x88) === 0 && board[p2] === W_PAWN) return p2;
    } else {
      const p1 = sq + 17;
      if ((p1 & 0x88) === 0 && board[p1] === B_PAWN) return p1;
      const p2 = sq + 15;
      if ((p2 & 0x88) === 0 && board[p2] === B_PAWN) return p2;
    }

    // 2. Knights
    const kn = base | KNIGHT;
    for (let i = 0; i < 8; i++) {
      const s = sq + KNIGHT_DIRS[i];
      if ((s & 0x88) === 0 && board[s] === kn) return s;
    }

    // 3. Bishops
    const bi = base | BISHOP;
    for (let i = 0; i < 4; i++) {
      const d = BISHOP_DIRS[i];
      let s = sq + d;
      while ((s & 0x88) === 0) {
        const p = board[s];
        if (p !== EMPTY) {
          if (p === bi) return s;
          break;
        }
        s += d;
      }
    }

    // 4. Rooks
    const rk = base | ROOK;
    for (let i = 0; i < 4; i++) {
      const d = ROOK_DIRS[i];
      let s = sq + d;
      while ((s & 0x88) === 0) {
        const p = board[s];
        if (p !== EMPTY) {
          if (p === rk) return s;
          break;
        }
        s += d;
      }
    }

    // 5. Queens
    const qu = base | QUEEN;
    for (let i = 0; i < 8; i++) {
      const d = KING_DIRS[i];
      let s = sq + d;
      while ((s & 0x88) === 0) {
        const p = board[s];
        if (p !== EMPTY) {
          if (p === qu) return s;
          break;
        }
        s += d;
      }
    }

    // 6. King
    const ki = base | KING;
    for (let i = 0; i < 8; i++) {
      const s = sq + KING_DIRS[i];
      if ((s & 0x88) === 0 && board[s] === ki) return s;
    }

    return -1;
  }

  // Exact SEE score (in centipawns) of playing move `m`. Handles captures, promotions,
  // en passant, and discovered x-ray attackers. Uses scratch arrays for zero allocations.
  private readonly seeGain = new Int32Array(32);
  private readonly seeRemovedSq = new Int8Array(32);
  private readonly seeRemovedPiece = new Int8Array(32);

  see(m: number): number {
    const flag = (m >>> 17) & 3;
    if (flag === FLAG_CASTLE) return 0;

    const from = m & 0x7f;
    const to = (m >>> 7) & 0x7f;
    const promo = (m >>> 14) & 7;
    const board = this.sq;
    const gain = this.seeGain;
    const remSq = this.seeRemovedSq;
    const remPiece = this.seeRemovedPiece;

    const attackerPiece = board[from];
    let attackerType = attackerPiece & 7;
    let victimValue = 0;

    if (flag === FLAG_EP) {
      victimValue = SEE_VALUES[PAWN];
    } else {
      const cap = board[to];
      victimValue = cap !== EMPTY ? SEE_VALUES[cap & 7] : 0;
    }

    if (promo !== 0) {
      victimValue += SEE_VALUES[promo] - SEE_VALUES[PAWN];
      attackerType = promo;
    }

    gain[0] = victimValue;
    let remCount = 0;

    // Remove initial attacker (and ep pawn if applicable)
    remSq[remCount] = from;
    remPiece[remCount] = attackerPiece;
    remCount++;
    board[from] = EMPTY;

    let epPawnSq = -1;
    let epPawnPiece = EMPTY;
    if (flag === FLAG_EP) {
      epPawnSq = (attackerPiece >>> 3) === WHITE ? to - 16 : to + 16;
      epPawnPiece = board[epPawnSq];
      board[epPawnSq] = EMPTY;
    }

    let d = 0;
    let side = (attackerPiece >>> 3) ^ 1;
    let currentTargetVal = SEE_VALUES[attackerType];

    while (d < 30) {
      const lvaSq = this.findLeastValuableAttacker(to, side);
      if (lvaSq < 0) break;

      const lvaPiece = board[lvaSq];
      const lvaType = lvaPiece & 7;
      d++;
      gain[d] = currentTargetVal - gain[d - 1];

      // Cut off if even not recapturing is worse than previous state? Wait — let's keep full
      // negamax unwind without early break to ensure 100% accuracy (incl king recapture check).
      currentTargetVal = SEE_VALUES[lvaType];

      // If king captures and square is still defended, it's illegal — wait, we'll check after
      if (lvaType === KING) {
        // Remove king? Better: check if opponent still attacks `to`
        remSq[remCount] = lvaSq;
        remPiece[remCount] = lvaPiece;
        remCount++;
        board[lvaSq] = EMPTY;
        const oppAtk = this.findLeastValuableAttacker(to, side ^ 1);
        if (oppAtk >= 0) {
          // Illegal king capture: discard this ply and stop
          d--;
          break;
        }
        break;
      }

      remSq[remCount] = lvaSq;
      remPiece[remCount] = lvaPiece;
      remCount++;
      board[lvaSq] = EMPTY;
      side ^= 1;
    }

    // Restore board
    if (epPawnSq >= 0) board[epPawnSq] = epPawnPiece;
    for (let i = remCount - 1; i >= 0; i--) {
      board[remSq[i]] = remPiece[i];
    }

    while (d > 0) {
      gain[d - 1] = -Math.max(-gain[d - 1], gain[d]);
      d--;
    }
    return gain[0];
  }

  // ---- Draw & Repetition detection ----
  isInsufficientMaterial(): boolean {
    const wp = this.pieceCount[W_PAWN];
    const bp = this.pieceCount[B_PAWN];
    if (wp + bp > 0) return false;
    const wr = this.pieceCount[W_ROOK];
    const br = this.pieceCount[B_ROOK];
    const wq = this.pieceCount[W_QUEEN];
    const bq = this.pieceCount[B_QUEEN];
    if (wr + br + wq + bq > 0) return false;

    const wn = this.pieceCount[W_KNIGHT];
    const bn = this.pieceCount[B_KNIGHT];
    const wb = this.pieceCount[W_BISHOP];
    const bb = this.pieceCount[B_BISHOP];
    const minors = wn + bn + wb + bb;
    if (minors <= 1) return true; // K vs K, KN vs K, KB vs K
    if (minors === 2 && wb === 1 && bb === 1) {
      // K+B vs K+B: draw if same square color
      const ws = this.pieceSq[W_BISHOP << 4];
      const bs = this.pieceSq[B_BISHOP << 4];
      const wc = ((ws >>> 4) + (ws & 7)) & 1;
      const bc = ((bs >>> 4) + (bs & 7)) & 1;
      if (wc === bc) return true;
    }
    return false;
  }

  // Returns true if current position occurred previously (twofold inside search counts as draw).
  isRepetition(): boolean {
    const hLo = this.hashLo;
    const hHi = this.hashHi;
    const hm = this.halfmove;
    if (hm < 4) return false;

    // 1. Search stack (sp - 2, sp - 4, ...) — never cross a null move (histMove === 0)
    const minSp = Math.max(0, this.sp - hm);
    for (let i = this.sp - 1; i >= minSp; i--) {
      if (this.histMove[i] === 0) return false;
      if (((this.sp - i) & 1) === 0 && this.histHashLo[i] === hLo && this.histHashHi[i] === hHi) {
        return true;
      }
    }

    // 2. Game history before search root
    const remaining = hm - this.sp;
    if (remaining >= 2 && this.gameHistLen > 0) {
      // Current root is at gameHistLen - 1, corresponding to hist sp = 0
      const startOffset = (this.sp & 1) === 0 ? 2 : 1;
      const minG = Math.max(0, this.gameHistLen - 1 - hm + this.sp);
      for (let i = this.gameHistLen - 1 - startOffset; i >= minG; i -= 2) {
        if (this.gameHashLo[i] === hLo && this.gameHashHi[i] === hHi) {
          return true;
        }
      }
    }
    return false;
  }

  // Check if game history already contains current position at least twice (for root check)
  repetitionCountAtRoot(): number {
    const hLo = this.hashLo;
    const hHi = this.hashHi;
    let count = 1;
    const minG = Math.max(0, this.gameHistLen - 1 - this.halfmove);
    for (let i = this.gameHistLen - 3; i >= minG; i -= 2) {
      if (this.gameHashLo[i] === hLo && this.gameHashHi[i] === hHi) count++;
    }
    return count;
  }

  // ---- Move formatting & parsing ----
  moveToUci(m: number): string {
    const from = m & 0x7f;
    const to = (m >>> 7) & 0x7f;
    const promo = (m >>> 14) & 7;
    return sqName(from) + sqName(to) + (promo ? PROMO_CHARS[promo] : "");
  }

  moveToSan(m: number, legalList?: number[]): string {
    const from = m & 0x7f;
    const to = (m >>> 7) & 0x7f;
    const promo = (m >>> 14) & 7;
    const flag = (m >>> 17) & 3;
    const p = this.sq[from];
    const pt = p & 7;
    const isCap = this.sq[to] !== EMPTY || flag === FLAG_EP;

    let san = "";
    if (flag === FLAG_CASTLE) {
      san = (to & 7) === 6 ? "O-O" : "O-O-O";
    } else if (pt === PAWN) {
      if (isCap) san += sqName(from)[0] + "x";
      san += sqName(to);
      if (promo) san += "=" + PROMO_CHARS[promo].toUpperCase();
    } else {
      san += "  NBRQK"[pt];
      const moves = legalList ?? this.generateLegalMoves();
      let ambig = false;
      let sameFile = false;
      let sameRank = false;
      for (let i = 0; i < moves.length; i++) {
        const o = moves[i];
        if (o === m) continue;
        if ((o >>> 7 & 0x7f) !== to) continue;
        const oFrom = o & 0x7f;
        if (this.sq[oFrom] !== p) continue;
        ambig = true;
        if ((oFrom & 7) === (from & 7)) sameFile = true;
        if ((oFrom >>> 4) === (from >>> 4)) sameRank = true;
      }
      if (ambig) {
        const fn = sqName(from);
        if (!sameFile) san += fn[0];
        else if (!sameRank) san += fn[1];
        else san += fn;
      }
      if (isCap) san += "x";
      san += sqName(to);
    }

    if (this.makeMove(m)) {
      if (this.inCheck(this.side)) {
        const oppMoves = this.generateLegalMoves();
        san += oppMoves.length === 0 ? "#" : "+";
      }
      this.unmakeMove();
    }
    return san;
  }

  sanToMove(sanInput: string, legalList?: number[]): number {
    const target = sanInput.replace(/[+#!?]+$/g, "");
    const legal = legalList ?? this.generateLegalMoves();
    for (let i = 0; i < legal.length; i++) {
      const m = legal[i];
      const s = this.moveToSan(m, legal).replace(/[+#!?]+$/g, "");
      if (s === target) return m;
    }
    // Fallback: try UCI-style match
    if (target.length >= 4) {
      const f = parseSq(target.slice(0, 2));
      const t = parseSq(target.slice(2, 4));
      const pr = target.length >= 5 ? PROMO_TYPES.find((pt) => PROMO_CHARS[pt] === target[4].toLowerCase()) ?? 0 : 0;
      for (let i = 0; i < legal.length; i++) {
        const m = legal[i];
        if ((m & 0x7f) === f && ((m >>> 7) & 0x7f) === t && ((m >>> 14) & 7) === pr) return m;
      }
    }
    return 0;
  }

  // ---- Perft for move generation verification ----
  perft(depth: number): number {
    if (depth <= 0) return 1;
    const buf = new Int32Array(MAX_MOVES);
    const n = this.generateMoves(buf, 0, false);
    if (depth === 1) {
      let count = 0;
      for (let i = 0; i < n; i++) {
        if (this.makeMove(buf[i])) {
          count++;
          this.unmakeMove();
        }
      }
      return count;
    }
    let nodes = 0;
    for (let i = 0; i < n; i++) {
      if (this.makeMove(buf[i])) {
        nodes += this.perft(depth - 1);
        this.unmakeMove();
      }
    }
    return nodes;
  }
}

export { WHITE, BLACK, PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING, EMPTY, W_PAWN, B_PAWN, W_KNIGHT, B_KNIGHT, W_BISHOP, B_BISHOP, W_ROOK, B_ROOK, W_QUEEN, B_QUEEN, W_KING, B_KING, makePiece, pieceType, pieceColor, moveFrom, moveTo, movePromo, moveFlag, moveCaptured, sqTo64 };
