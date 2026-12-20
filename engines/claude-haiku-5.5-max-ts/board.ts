// Position state, FEN parsing, pseudo-legal move generation, make/unmake,
// Zobrist hashing, attack detection and static exchange evaluation (SEE).
//
// Legality: generated moves are pseudo-legal; the search rejects a move when
// the mover's king is attacked after making it. Castling legality (king not in
// check, transit square not attacked) is checked during generation.

import {
  BB, BISHOP, BK, BLACK, BN, BP, BQ, BR, CASTLE_MASK, DIRS, KING, KING_OFFS,
  KNIGHT, KNIGHT_OFFS, M_CASTLE, M_DOUBLE, M_EP, PAWN, PHASE_W, PSQ_EG, PSQ_MG,
  QUEEN, ROOK, VAL, WB, WHITE, WK, WN, WP, WQ, WR, Z_CASTLE_HI, Z_CASTLE_LO,
  Z_EP_HI, Z_EP_LO, Z_PIECE_HI, Z_PIECE_LO, Z_SIDE_HI, Z_SIDE_LO,
} from "./tables.ts";

export const STACK = 512;
export const MOVE_CAP = 256;

export class MoveList {
  readonly m = new Int32Array(MOVE_CAP);
  readonly s = new Int32Array(MOVE_CAP);
  n = 0;
}

const PIECE_OF_CHAR: Record<string, number> = {
  P: WP, N: WN, B: WB, R: WR, Q: WQ, K: WK,
  p: BP, n: BN, b: BB, r: BR, q: BQ, k: BK,
};
const CHAR_OF_PIECE = " PNBRQK  pnbrqk";

export function sqName(sq: number): string {
  return String.fromCharCode(97 + (sq & 7)) + String.fromCharCode(49 + (sq >> 4));
}

export function parseSq(name: string): number {
  return (name.charCodeAt(1) - 49) * 16 + (name.charCodeAt(0) - 97);
}

export class Position {
  readonly board = new Int8Array(128);
  stm = WHITE;
  castle = 0;
  ep = -1;
  halfmove = 0;
  fullmove = 1;
  readonly kingSq = new Int32Array(2);
  hashLo = 0;
  hashHi = 0;
  // Incremental material + piece-square score, white minus black.
  mg = 0;
  eg = 0;
  phase = 0;

  // Undo stack.
  sp = 0;
  readonly stCap = new Int8Array(STACK);
  readonly stCastle = new Int8Array(STACK);
  readonly stEp = new Int8Array(STACK);
  readonly stHalf = new Int16Array(STACK);
  readonly stLo = new Int32Array(STACK);
  readonly stHi = new Int32Array(STACK);
  readonly stMg = new Int32Array(STACK);
  readonly stEg = new Int32Array(STACK);
  readonly stPhase = new Int16Array(STACK);

  private readonly seeBoard = new Int8Array(128);
  private readonly seeGain = new Int32Array(64);

  // Parses a FEN. `turn`, when given ("white"/"black"), overrides the FEN side field.
  setFen(fen: string, turn?: string): void {
    const parts = fen.trim().split(/\s+/);
    const rows = parts[0].split("/");
    if (rows.length !== 8) throw new Error(`bad FEN board: ${fen}`);
    const b = this.board;
    b.fill(0);
    for (let r = 0; r < 8; r++) {
      const rank = 7 - r;
      let file = 0;
      for (const ch of rows[r]) {
        if (ch >= "1" && ch <= "8") {
          file += ch.charCodeAt(0) - 48;
        } else {
          const code = PIECE_OF_CHAR[ch];
          if (code === undefined || file > 7) throw new Error(`bad FEN piece: ${fen}`);
          b[rank * 16 + file] = code;
          file++;
        }
      }
      if (file !== 8) throw new Error(`bad FEN row: ${fen}`);
    }
    const side = turn !== undefined ? turn : parts[1];
    this.stm = side === "black" || side === "b" ? BLACK : WHITE;

    this.castle = 0;
    const cf = parts[2] ?? "-";
    if (cf.includes("K")) this.castle |= 1;
    if (cf.includes("Q")) this.castle |= 2;
    if (cf.includes("k")) this.castle |= 4;
    if (cf.includes("q")) this.castle |= 8;

    this.ep = -1;
    const epField = parts[3] ?? "-";
    if (epField !== "-" && epField.length === 2) {
      const sq = parseSq(epField);
      if (!(sq & 0x88)) this.ep = sq;
    }
    this.halfmove = Number.parseInt(parts[4] ?? "0", 10) || 0;
    this.fullmove = Number.parseInt(parts[5] ?? "1", 10) || 1;

    this.sp = 0;
    this.mg = 0;
    this.eg = 0;
    this.phase = 0;
    this.kingSq[0] = -1;
    this.kingSq[1] = -1;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const p = b[sq];
      if (p === 0) continue;
      this.mg += PSQ_MG[p * 128 + sq];
      this.eg += PSQ_EG[p * 128 + sq];
      this.phase += PHASE_W[p & 7];
      if ((p & 7) === KING) this.kingSq[p >> 3] = sq;
    }
    if (this.kingSq[0] < 0 || this.kingSq[1] < 0) throw new Error(`FEN lacks a king: ${fen}`);
    this.computeHash();
  }

  computeHash(): void {
    const b = this.board;
    let lo = 0;
    let hi = 0;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const p = b[sq];
      if (p === 0) continue;
      lo ^= Z_PIECE_LO[p * 128 + sq];
      hi ^= Z_PIECE_HI[p * 128 + sq];
    }
    lo ^= Z_CASTLE_LO[this.castle];
    hi ^= Z_CASTLE_HI[this.castle];
    if (this.ep >= 0) {
      lo ^= Z_EP_LO[this.ep & 7];
      hi ^= Z_EP_HI[this.ep & 7];
    }
    if (this.stm === BLACK) {
      lo ^= Z_SIDE_LO;
      hi ^= Z_SIDE_HI;
    }
    this.hashLo = lo;
    this.hashHi = hi;
  }

  toFen(): string {
    const rows: string[] = [];
    for (let r = 0; r < 8; r++) {
      let row = "";
      let run = 0;
      for (let f = 0; f < 8; f++) {
        const p = this.board[(7 - r) * 16 + f];
        if (p === 0) {
          run++;
        } else {
          if (run) row += run;
          run = 0;
          row += CHAR_OF_PIECE[p];
        }
      }
      if (run) row += run;
      rows.push(row);
    }
    let cs = "";
    if (this.castle & 1) cs += "K";
    if (this.castle & 2) cs += "Q";
    if (this.castle & 4) cs += "k";
    if (this.castle & 8) cs += "q";
    return [
      rows.join("/"),
      this.stm === WHITE ? "w" : "b",
      cs || "-",
      this.ep >= 0 ? sqName(this.ep) : "-",
      String(this.halfmove),
      String(this.fullmove),
    ].join(" ");
  }

  // True if square `sq` is attacked by any piece of colour `by`.
  isAttacked(sq: number, by: number): boolean {
    const b = this.board;
    if (by === WHITE) {
      let s = sq - 17;
      if (!(s & 0x88) && b[s] === WP) return true;
      s = sq - 15;
      if (!(s & 0x88) && b[s] === WP) return true;
    } else {
      let s = sq + 15;
      if (!(s & 0x88) && b[s] === BP) return true;
      s = sq + 17;
      if (!(s & 0x88) && b[s] === BP) return true;
    }
    const base = by << 3;
    const knight = base | KNIGHT;
    const king = base | KING;
    for (let k = 0; k < 8; k++) {
      let s = sq + KNIGHT_OFFS[k];
      if (!(s & 0x88) && b[s] === knight) return true;
      s = sq + KING_OFFS[k];
      if (!(s & 0x88) && b[s] === king) return true;
    }
    const rook = base | ROOK;
    const queen = base | QUEEN;
    const bishop = base | BISHOP;
    for (let k = 0; k < 4; k++) {
      let s = sq + DIRS[k];
      while (!(s & 0x88)) {
        const p = b[s];
        if (p !== 0) {
          if (p === rook || p === queen) return true;
          break;
        }
        s += DIRS[k];
      }
    }
    for (let k = 4; k < 8; k++) {
      let s = sq + DIRS[k];
      while (!(s & 0x88)) {
        const p = b[s];
        if (p !== 0) {
          if (p === bishop || p === queen) return true;
          break;
        }
        s += DIRS[k];
      }
    }
    return false;
  }

  inCheck(): boolean {
    return this.isAttacked(this.kingSq[this.stm], this.stm ^ 1);
  }

  // Generates pseudo-legal moves. With capsOnly, only captures and promotions.
  genMoves(list: MoveList, capsOnly: boolean): void {
    const b = this.board;
    const us = this.stm;
    const them = us ^ 1;
    const usBits = us << 3;
    const themBits = them << 3;
    const out = list.m;
    let n = 0;
    const fwd = us === WHITE ? 16 : -16;
    const startRank = us === WHITE ? 1 : 6;
    const promoRank = us === WHITE ? 6 : 1;
    const enemyPawn = themBits | PAWN;
    const rookCode = usBits | ROOK;
    const kBit = us === WHITE ? 1 : 4;
    const qBit = us === WHITE ? 2 : 8;
    const homeSq = us === WHITE ? 4 : 116;

    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq];
      if (p === 0 || (p & 8) !== usBits) continue;
      const type = p & 7;

      if (type === PAWN) {
        const rank = sq >> 4;
        const to1 = sq + fwd;
        if (!(to1 & 0x88) && b[to1] === 0) {
          if (rank === promoRank) {
            out[n++] = sq | (to1 << 7) | (QUEEN << 18);
            out[n++] = sq | (to1 << 7) | (ROOK << 18);
            out[n++] = sq | (to1 << 7) | (BISHOP << 18);
            out[n++] = sq | (to1 << 7) | (KNIGHT << 18);
          } else if (!capsOnly) {
            out[n++] = sq | (to1 << 7);
            if (rank === startRank) {
              const to2 = to1 + fwd;
              if (b[to2] === 0) out[n++] = sq | (to2 << 7) | M_DOUBLE;
            }
          }
        }
        for (let k = 0; k < 2; k++) {
          const to = sq + (k === 0 ? fwd + 1 : fwd - 1);
          if (to & 0x88) continue;
          const t = b[to];
          if (t !== 0) {
            if ((t & 8) === themBits) {
              if (rank === promoRank) {
                out[n++] = sq | (to << 7) | (t << 14) | (QUEEN << 18);
                out[n++] = sq | (to << 7) | (t << 14) | (ROOK << 18);
                out[n++] = sq | (to << 7) | (t << 14) | (BISHOP << 18);
                out[n++] = sq | (to << 7) | (t << 14) | (KNIGHT << 18);
              } else {
                out[n++] = sq | (to << 7) | (t << 14);
              }
            }
          } else if (to === this.ep && b[to - fwd] === enemyPawn) {
            out[n++] = sq | (to << 7) | (enemyPawn << 14) | M_EP;
          }
        }
      } else if (type === KNIGHT) {
        for (let k = 0; k < 8; k++) {
          const to = sq + KNIGHT_OFFS[k];
          if (to & 0x88) continue;
          const t = b[to];
          if (t === 0) {
            if (!capsOnly) out[n++] = sq | (to << 7);
          } else if ((t & 8) === themBits) {
            out[n++] = sq | (to << 7) | (t << 14);
          }
        }
      } else if (type === KING) {
        for (let k = 0; k < 8; k++) {
          const to = sq + KING_OFFS[k];
          if (to & 0x88) continue;
          const t = b[to];
          if (t === 0) {
            if (!capsOnly) out[n++] = sq | (to << 7);
          } else if ((t & 8) === themBits) {
            out[n++] = sq | (to << 7) | (t << 14);
          }
        }
        if (!capsOnly && sq === homeSq && !this.isAttacked(sq, them)) {
          if ((this.castle & kBit) !== 0 && b[sq + 1] === 0 && b[sq + 2] === 0 &&
            b[sq + 3] === rookCode && !this.isAttacked(sq + 1, them)) {
            out[n++] = sq | ((sq + 2) << 7) | M_CASTLE;
          }
          if ((this.castle & qBit) !== 0 && b[sq - 1] === 0 && b[sq - 2] === 0 &&
            b[sq - 3] === 0 && b[sq - 4] === rookCode && !this.isAttacked(sq - 1, them)) {
            out[n++] = sq | ((sq - 2) << 7) | M_CASTLE;
          }
        }
      } else {
        // Bishop uses DIRS[4..7], rook DIRS[0..3], queen all eight.
        const d0 = type === BISHOP ? 4 : 0;
        const d1 = type === ROOK ? 4 : 8;
        for (let d = d0; d < d1; d++) {
          const dir = DIRS[d];
          let to = sq + dir;
          while (!(to & 0x88)) {
            const t = b[to];
            if (t === 0) {
              if (!capsOnly) out[n++] = sq | (to << 7);
            } else {
              if ((t & 8) === themBits) out[n++] = sq | (to << 7) | (t << 14);
              break;
            }
            to += dir;
          }
        }
      }
    }
    list.n = n;
  }

  // Makes a move. The caller must check legality (own king not attacked) afterwards.
  makeMove(m: number): void {
    const b = this.board;
    const from = m & 127;
    const to = (m >> 7) & 127;
    const cap = (m >> 14) & 15;
    const promo = (m >> 18) & 7;
    const flags = m & (M_EP | M_CASTLE | M_DOUBLE);
    const us = this.stm;

    const sp = this.sp++;
    this.stCap[sp] = cap;
    this.stCastle[sp] = this.castle;
    this.stEp[sp] = this.ep;
    this.stHalf[sp] = this.halfmove;
    this.stLo[sp] = this.hashLo;
    this.stHi[sp] = this.hashHi;
    this.stMg[sp] = this.mg;
    this.stEg[sp] = this.eg;
    this.stPhase[sp] = this.phase;

    let lo = this.hashLo;
    let hi = this.hashHi;
    let mg = this.mg;
    let eg = this.eg;
    let phase = this.phase;

    if (this.ep >= 0) {
      lo ^= Z_EP_LO[this.ep & 7];
      hi ^= Z_EP_HI[this.ep & 7];
      this.ep = -1;
    }

    const piece = b[from];
    const type = piece & 7;

    if (cap !== 0) {
      const capSq = (flags & M_EP) !== 0 ? (us === WHITE ? to - 16 : to + 16) : to;
      const ck = cap * 128 + capSq;
      b[capSq] = 0;
      lo ^= Z_PIECE_LO[ck];
      hi ^= Z_PIECE_HI[ck];
      mg -= PSQ_MG[ck];
      eg -= PSQ_EG[ck];
      phase -= PHASE_W[cap & 7];
    }

    const fk = piece * 128 + from;
    b[from] = 0;
    lo ^= Z_PIECE_LO[fk];
    hi ^= Z_PIECE_HI[fk];
    mg -= PSQ_MG[fk];
    eg -= PSQ_EG[fk];

    const placed = promo !== 0 ? (us << 3) | promo : piece;
    const tk = placed * 128 + to;
    b[to] = placed;
    lo ^= Z_PIECE_LO[tk];
    hi ^= Z_PIECE_HI[tk];
    mg += PSQ_MG[tk];
    eg += PSQ_EG[tk];
    if (promo !== 0) phase += PHASE_W[promo];

    if (type === KING) this.kingSq[us] = to;

    if ((flags & M_CASTLE) !== 0) {
      const rf = to > from ? from + 3 : from - 4;
      const rt = to > from ? from + 1 : from - 1;
      const rook = b[rf];
      b[rf] = 0;
      b[rt] = rook;
      const rfk = rook * 128 + rf;
      const rtk = rook * 128 + rt;
      lo ^= Z_PIECE_LO[rfk] ^ Z_PIECE_LO[rtk];
      hi ^= Z_PIECE_HI[rfk] ^ Z_PIECE_HI[rtk];
      mg += PSQ_MG[rtk] - PSQ_MG[rfk];
      eg += PSQ_EG[rtk] - PSQ_EG[rfk];
    }

    const oldC = this.castle;
    const newC = oldC & CASTLE_MASK[from] & CASTLE_MASK[to];
    if (newC !== oldC) {
      lo ^= Z_CASTLE_LO[oldC] ^ Z_CASTLE_LO[newC];
      hi ^= Z_CASTLE_HI[oldC] ^ Z_CASTLE_HI[newC];
      this.castle = newC;
    }

    if ((flags & M_DOUBLE) !== 0) {
      const e = (from + to) >> 1;
      this.ep = e;
      lo ^= Z_EP_LO[e & 7];
      hi ^= Z_EP_HI[e & 7];
    }

    this.halfmove = cap !== 0 || type === PAWN ? 0 : this.halfmove + 1;
    this.stm = us ^ 1;
    lo ^= Z_SIDE_LO;
    hi ^= Z_SIDE_HI;
    if (us === BLACK) this.fullmove++;

    this.hashLo = lo;
    this.hashHi = hi;
    this.mg = mg;
    this.eg = eg;
    this.phase = phase;
  }

  unmakeMove(m: number): void {
    const b = this.board;
    const from = m & 127;
    const to = (m >> 7) & 127;
    const cap = (m >> 14) & 15;
    const promo = (m >> 18) & 7;
    const flags = m & (M_EP | M_CASTLE | M_DOUBLE);

    this.stm ^= 1;
    const us = this.stm;
    const sp = --this.sp;

    const piece = promo !== 0 ? (us << 3) | PAWN : b[to];
    b[from] = piece;
    b[to] = 0;

    if ((flags & M_CASTLE) !== 0) {
      const rf = to > from ? from + 3 : from - 4;
      const rt = to > from ? from + 1 : from - 1;
      b[rf] = b[rt];
      b[rt] = 0;
    }
    if (cap !== 0) {
      if ((flags & M_EP) !== 0) b[us === WHITE ? to - 16 : to + 16] = cap;
      else b[to] = cap;
    }
    if ((piece & 7) === KING) this.kingSq[us] = from;

    this.castle = this.stCastle[sp];
    this.ep = this.stEp[sp];
    this.halfmove = this.stHalf[sp];
    this.hashLo = this.stLo[sp];
    this.hashHi = this.stHi[sp];
    this.mg = this.stMg[sp];
    this.eg = this.stEg[sp];
    this.phase = this.stPhase[sp];
    if (us === BLACK) this.fullmove--;
  }

  // Null move (side passes). Used only by the search's null-move pruning.
  makeNull(): void {
    const sp = this.sp++;
    this.stCap[sp] = 0;
    this.stCastle[sp] = this.castle;
    this.stEp[sp] = this.ep;
    this.stHalf[sp] = this.halfmove;
    this.stLo[sp] = this.hashLo;
    this.stHi[sp] = this.hashHi;
    this.stMg[sp] = this.mg;
    this.stEg[sp] = this.eg;
    this.stPhase[sp] = this.phase;
    if (this.ep >= 0) {
      this.hashLo ^= Z_EP_LO[this.ep & 7];
      this.hashHi ^= Z_EP_HI[this.ep & 7];
      this.ep = -1;
    }
    this.halfmove++;
    this.stm ^= 1;
    this.hashLo ^= Z_SIDE_LO;
    this.hashHi ^= Z_SIDE_HI;
  }

  unmakeNull(): void {
    this.stm ^= 1;
    const sp = --this.sp;
    this.castle = this.stCastle[sp];
    this.ep = this.stEp[sp];
    this.halfmove = this.stHalf[sp];
    this.hashLo = this.stLo[sp];
    this.hashHi = this.stHi[sp];
    this.mg = this.stMg[sp];
    this.eg = this.stEg[sp];
    this.phase = this.stPhase[sp];
  }

  // Mirrors chess/verifier.py insufficient_material(): bare kings, a lone
  // knight, or only bishops all on one square colour.
  insufficientMaterial(): boolean {
    let knights = 0;
    let bishops = 0;
    let colours = 0;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) continue;
      const p = this.board[sq];
      if (p === 0) continue;
      const t = p & 7;
      if (t === KING) continue;
      if (t === PAWN || t === ROOK || t === QUEEN) return false;
      if (t === KNIGHT) knights++;
      else {
        bishops++;
        colours |= 1 << ((((sq >> 4) + (sq & 7)) & 1));
      }
    }
    if (knights === 0 && bishops === 0) return true;
    if (knights === 1 && bishops === 0) return true;
    if (knights === 0 && (colours === 1 || colours === 2)) return true;
    return false;
  }

  // Counts legal moves in the current position (used for consistency checks).
  countLegal(): number {
    const list = new MoveList();
    this.genMoves(list, false);
    let count = 0;
    const us = this.stm;
    for (let i = 0; i < list.n; i++) {
      const m = list.m[i];
      this.makeMove(m);
      if (!this.isAttacked(this.kingSq[us], us ^ 1)) count++;
      this.unmakeMove(m);
    }
    return count;
  }

  // Static exchange evaluation of move m (centipawns, from the mover's view).
  see(m: number): number {
    const from = m & 127;
    const to = (m >> 7) & 127;
    const cap = (m >> 14) & 15;
    const promo = (m >> 18) & 7;
    const b = this.board;
    const bd = this.seeBoard;
    bd.set(b);
    const gain = this.seeGain;

    let capVal = cap !== 0 ? VAL[cap & 7] : 0;
    let onSq = VAL[b[from] & 7];
    if (promo !== 0) {
      capVal += VAL[promo] - VAL[PAWN];
      onSq = VAL[promo];
    }
    gain[0] = capVal;
    bd[from] = 0;
    let side = this.stm ^ 1;
    let d = 0;
    while (d < 30) {
      const a = this.leastValuableAttacker(bd, to, side);
      if (a < 0) break;
      d++;
      gain[d] = onSq - gain[d - 1];
      onSq = VAL[bd[a] & 7];
      bd[a] = 0;
      side ^= 1;
    }
    while (d > 0) {
      const x = -gain[d - 1];
      const y = gain[d];
      gain[d - 1] = -(x > y ? x : y);
      d--;
    }
    return gain[0];
  }

  private leastValuableAttacker(bd: Int8Array, to: number, side: number): number {
    const base = side << 3;
    // Pawns
    if (side === WHITE) {
      let s = to - 15;
      if (!(s & 0x88) && bd[s] === WP) return s;
      s = to - 17;
      if (!(s & 0x88) && bd[s] === WP) return s;
    } else {
      let s = to + 15;
      if (!(s & 0x88) && bd[s] === BP) return s;
      s = to + 17;
      if (!(s & 0x88) && bd[s] === BP) return s;
    }
    // Knights
    const knight = base | KNIGHT;
    for (let k = 0; k < 8; k++) {
      const s = to + KNIGHT_OFFS[k];
      if (!(s & 0x88) && bd[s] === knight) return s;
    }
    // Bishops (diagonal rays)
    const bishop = base | BISHOP;
    const rook = base | ROOK;
    const queen = base | QUEEN;
    for (let k = 4; k < 8; k++) {
      let s = to + DIRS[k];
      while (!(s & 0x88)) {
        const p = bd[s];
        if (p !== 0) {
          if (p === bishop) return s;
          break;
        }
        s += DIRS[k];
      }
    }
    // Rooks (orthogonal rays)
    for (let k = 0; k < 4; k++) {
      let s = to + DIRS[k];
      while (!(s & 0x88)) {
        const p = bd[s];
        if (p !== 0) {
          if (p === rook) return s;
          break;
        }
        s += DIRS[k];
      }
    }
    // Queens (all rays)
    for (let k = 0; k < 8; k++) {
      let s = to + DIRS[k];
      while (!(s & 0x88)) {
        const p = bd[s];
        if (p !== 0) {
          if (p === queen) return s;
          break;
        }
        s += DIRS[k];
      }
    }
    // King
    const king = base | KING;
    for (let k = 0; k < 8; k++) {
      const s = to + KING_OFFS[k];
      if (!(s & 0x88) && bd[s] === king) return s;
    }
    return -1;
  }
}

// Move field accessors.
export function mvFrom(m: number): number {
  return m & 127;
}
export function mvTo(m: number): number {
  return (m >> 7) & 127;
}
export function mvCap(m: number): number {
  return (m >> 14) & 15;
}
export function mvPromo(m: number): number {
  return (m >> 18) & 7;
}
export function mvFlags(m: number): number {
  return m & (M_EP | M_CASTLE | M_DOUBLE);
}
export function moveToUci(m: number): string {
  const promo = mvPromo(m);
  const p = promo ? "nbrq"[promo - KNIGHT] : "";
  return sqName(mvFrom(m)) + sqName(mvTo(m)) + p;
}
