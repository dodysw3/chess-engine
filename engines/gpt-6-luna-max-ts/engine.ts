type Move = { from: number; to: number; promo: number; flags: number };
type Position = {
  board: Int8Array;
  side: number;
  castling: number;
  ep: number;
  halfmove: number;
  hash: number;
};
type Undo = {
  moving: number;
  captured: number;
  capturedSquare: number;
  castling: number;
  ep: number;
  halfmove: number;
  hash: number;
  rookFrom: number;
  rookTo: number;
};
type TTEntry = { depth: number; score: number; flag: number; best: number; age: number };
type RootMove = { move: Move; san: string };
type Request = { fen: string; turn: string; legal_moves: string[]; ply?: number };

const EMPTY = 0;
const PAWN = 1, KNIGHT = 2, BISHOP = 3, ROOK = 4, QUEEN = 5, KING = 6;
const PROMO = { q: QUEEN, r: ROOK, b: BISHOP, n: KNIGHT } as const;
const PIECE_VALUE = [0, 100, 320, 335, 500, 950, 0];
const MATE = 30000, INF = 32000;
const CASTLE_K = 1, CASTLE_Q = 2, CASTLE_k = 4, CASTLE_q = 8;
const FLAG_EP = 1, FLAG_CASTLE = 2;

const zobristPiece = new Int32Array(12 * 64);
const zobristCastle = new Int32Array(16);
const zobristEp = new Int32Array(8);
let zobristSide = 0;
let randomState = 0x6d2b79f5;
function random32(): number {
  randomState ^= randomState << 13;
  randomState ^= randomState >>> 17;
  randomState ^= randomState << 5;
  return randomState | 0;
}
for (let i = 0; i < zobristPiece.length; i++) zobristPiece[i] = random32();
for (let i = 0; i < zobristCastle.length; i++) zobristCastle[i] = random32();
for (let i = 0; i < zobristEp.length; i++) zobristEp[i] = random32();
zobristSide = random32();

function pieceIndex(piece: number): number {
  return piece > 0 ? piece - 1 : 6 + (-piece - 1);
}
function pieceHash(piece: number, square: number): number {
  return zobristPiece[pieceIndex(piece) * 64 + square];
}
function fileOf(square: number): number { return square & 7; }
function rankOf(square: number): number { return square >> 3; }
function sqName(square: number): string {
  return String.fromCharCode(97 + fileOf(square)) + String(rankOf(square) + 1);
}
function parseSquare(text: string): number {
  return (Number(text[1]) - 1) * 8 + text.charCodeAt(0) - 97;
}
function computeHash(pos: Position): number {
  let hash = zobristCastle[pos.castling];
  for (let sq = 0; sq < 64; sq++) {
    const p = pos.board[sq];
    if (p) hash ^= pieceHash(p, sq);
  }
  if (pos.ep >= 0) hash ^= zobristEp[fileOf(pos.ep)];
  if (pos.side < 0) hash ^= zobristSide;
  return hash | 0;
}
function parseFen(fen: string): Position {
  const parts = fen.trim().split(/\s+/);
  const board = new Int8Array(64);
  const rows = parts[0].split("/");
  for (let fenRow = 0; fenRow < 8; fenRow++) {
    let file = 0;
    for (const ch of rows[fenRow]) {
      if (ch >= "1" && ch <= "8") { file += Number(ch); continue; }
      const upper = ch.toUpperCase();
      const kind = upper === "P" ? PAWN : upper === "N" ? KNIGHT : upper === "B" ? BISHOP :
        upper === "R" ? ROOK : upper === "Q" ? QUEEN : upper === "K" ? KING : 0;
      if (kind && file < 8) board[(7 - fenRow) * 8 + file++] = ch === upper ? kind : -kind;
    }
  }
  let castling = 0;
  const rights = parts[2] || "-";
  if (rights.includes("K")) castling |= CASTLE_K;
  if (rights.includes("Q")) castling |= CASTLE_Q;
  if (rights.includes("k")) castling |= CASTLE_k;
  if (rights.includes("q")) castling |= CASTLE_q;
  const ep = parts[3] && parts[3] !== "-" ? parseSquare(parts[3]) : -1;
  const pos: Position = {
    board,
    side: parts[1] === "b" ? -1 : 1,
    castling,
    ep,
    halfmove: Number(parts[4] || 0),
    hash: 0,
  };
  pos.hash = computeHash(pos);
  return pos;
}

function isAttacked(board: Int8Array, square: number, by: number): boolean {
  const f = fileOf(square), r = rankOf(square);
  const pawnRank = r - by;
  for (const df of [-1, 1]) {
    const pf = f + df;
    if (pf >= 0 && pf < 8 && pawnRank >= 0 && pawnRank < 8 &&
        board[pawnRank * 8 + pf] === by * PAWN) return true;
  }
  const knightDeltas = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];
  for (const [df, dr] of knightDeltas) {
    const nf = f + df, nr = r + dr;
    if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8 && board[nr * 8 + nf] === by * KNIGHT) return true;
  }
  for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
    if (!df && !dr) continue;
    const nf = f + df, nr = r + dr;
    if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8 && board[nr * 8 + nf] === by * KING) return true;
  }
  const rays = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (let d = 0; d < rays.length; d++) {
    const [df, dr] = rays[d];
    let nf = f + df, nr = r + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const p = board[nr * 8 + nf];
      if (p) {
        if (Math.sign(p) === by) {
          const kind = Math.abs(p);
          if (kind === QUEEN || (d < 4 && kind === ROOK) || (d >= 4 && kind === BISHOP)) return true;
        }
        break;
      }
      nf += df; nr += dr;
    }
  }
  return false;
}
function kingSquare(board: Int8Array, side: number): number {
  const king = side * KING;
  for (let sq = 0; sq < 64; sq++) if (board[sq] === king) return sq;
  return -1;
}
function inCheck(pos: Position, side = pos.side): boolean {
  const king = kingSquare(pos.board, side);
  return king < 0 || isAttacked(pos.board, king, -side);
}

function addPawnMove(moves: Move[], from: number, to: number, side: number, flags = 0): void {
  if (rankOf(to) === (side > 0 ? 7 : 0)) {
    moves.push({ from, to, promo: QUEEN, flags }, { from, to, promo: ROOK, flags },
      { from, to, promo: BISHOP, flags }, { from, to, promo: KNIGHT, flags });
  } else moves.push({ from, to, promo: 0, flags });
}
function pseudoMoves(pos: Position): Move[] {
  const board = pos.board, side = pos.side, moves: Move[] = [];
  for (let from = 0; from < 64; from++) {
    const piece = board[from];
    if (!piece || Math.sign(piece) !== side) continue;
    const kind = Math.abs(piece), f = fileOf(from), r = rankOf(from);
    if (kind === PAWN) {
      const step = side * 8, next = from + step;
      if (next >= 0 && next < 64 && !board[next]) {
        addPawnMove(moves, from, next, side);
        const startRank = side > 0 ? 1 : 6;
        const twice = from + 2 * step;
        if (r === startRank && !board[twice]) moves.push({ from, to: twice, promo: 0, flags: 0 });
      }
      const targetRank = r + side;
      if (targetRank >= 0 && targetRank < 8) for (const df of [-1, 1]) {
        const targetFile = f + df;
        if (targetFile < 0 || targetFile > 7) continue;
        const to = targetRank * 8 + targetFile;
        if (board[to] && Math.sign(board[to]) === -side) addPawnMove(moves, from, to, side);
        else if (to === pos.ep && !board[to]) moves.push({ from, to, promo: 0, flags: FLAG_EP });
      }
      continue;
    }
    if (kind === KNIGHT || kind === KING) {
      const jumps = kind === KNIGHT
        ? [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]
        : [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
      for (const [df, dr] of jumps) {
        const nf = f + df, nr = r + dr;
        if (nf < 0 || nf > 7 || nr < 0 || nr > 7) continue;
        const to = nr * 8 + nf;
        if (!board[to] || Math.sign(board[to]) !== side) moves.push({ from, to, promo: 0, flags: 0 });
      }
      if (kind === KING && from === (side > 0 ? 4 : 60) && !inCheck(pos, side)) {
        const home = from;
        const kingRight = side > 0 ? CASTLE_K : CASTLE_k;
        const queenRight = side > 0 ? CASTLE_Q : CASTLE_q;
        const rook = side * ROOK;
        if ((pos.castling & kingRight) && board[home + 3] === rook && !board[home + 1] && !board[home + 2] &&
            !isAttacked(board, home + 1, -side) && !isAttacked(board, home + 2, -side)) {
          moves.push({ from, to: home + 2, promo: 0, flags: FLAG_CASTLE });
        }
        if ((pos.castling & queenRight) && board[home - 4] === rook && !board[home - 1] && !board[home - 2] && !board[home - 3] &&
            !isAttacked(board, home - 1, -side) && !isAttacked(board, home - 2, -side)) {
          moves.push({ from, to: home - 2, promo: 0, flags: FLAG_CASTLE });
        }
      }
      continue;
    }
    const directions: number[][] = [];
    if (kind === BISHOP || kind === QUEEN) directions.push([1, 1], [1, -1], [-1, 1], [-1, -1]);
    if (kind === ROOK || kind === QUEEN) directions.push([1, 0], [-1, 0], [0, 1], [0, -1]);
    for (const [df, dr] of directions) {
      let nf = f + df, nr = r + dr;
      while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
        const to = nr * 8 + nf, target = board[to];
        if (!target) moves.push({ from, to, promo: 0, flags: 0 });
        else {
          if (Math.sign(target) !== side) moves.push({ from, to, promo: 0, flags: 0 });
          break;
        }
        nf += df; nr += dr;
      }
    }
  }
  return moves;
}
function makeMove(pos: Position, move: Move): Undo {
  const board = pos.board, from = move.from, to = move.to;
  const moving = board[from];
  let capturedSquare = to;
  if ((move.flags & FLAG_EP) || (Math.abs(moving) === PAWN && to === pos.ep && fileOf(from) !== fileOf(to))) {
    capturedSquare = to - pos.side * 8;
  }
  const captured = board[capturedSquare];
  const rookFrom = move.flags & FLAG_CASTLE ? (to > from ? from + 3 : from - 4) : -1;
  const rookTo = move.flags & FLAG_CASTLE ? (to > from ? from + 1 : from - 1) : -1;
  const undo: Undo = {
    moving, captured, capturedSquare, castling: pos.castling, ep: pos.ep,
    halfmove: pos.halfmove, hash: pos.hash, rookFrom, rookTo,
  };
  let hash = pos.hash ^ zobristCastle[pos.castling];
  if (pos.ep >= 0) hash ^= zobristEp[fileOf(pos.ep)];
  hash ^= pieceHash(moving, from);
  if (captured) hash ^= pieceHash(captured, capturedSquare);
  board[from] = EMPTY;
  if (capturedSquare !== to) board[capturedSquare] = EMPTY;
  const placed = move.promo ? pos.side * move.promo : moving;
  board[to] = placed;
  hash ^= pieceHash(placed, to);
  if (move.flags & FLAG_CASTLE) {
    const rook = board[rookFrom];
    board[rookFrom] = EMPTY;
    board[rookTo] = rook;
    hash ^= pieceHash(rook, rookFrom) ^ pieceHash(rook, rookTo);
  }
  if (Math.abs(moving) === KING) pos.castling &= pos.side > 0 ? ~(CASTLE_K | CASTLE_Q) : ~(CASTLE_k | CASTLE_q);
  if (from === 0 || to === 0) pos.castling &= ~CASTLE_Q;
  if (from === 7 || to === 7) pos.castling &= ~CASTLE_K;
  if (from === 56 || to === 56) pos.castling &= ~CASTLE_q;
  if (from === 63 || to === 63) pos.castling &= ~CASTLE_k;
  pos.ep = Math.abs(moving) === PAWN && Math.abs(to - from) === 16 ? (from + to) >> 1 : -1;
  pos.halfmove = Math.abs(moving) === PAWN || captured ? 0 : pos.halfmove + 1;
  pos.side = -pos.side;
  hash ^= zobristSide ^ zobristCastle[pos.castling];
  if (pos.ep >= 0) hash ^= zobristEp[fileOf(pos.ep)];
  pos.hash = hash | 0;
  return undo;
}
function unmakeMove(pos: Position, move: Move, undo: Undo): void {
  pos.side = -pos.side;
  const board = pos.board;
  board[move.from] = undo.moving;
  board[move.to] = undo.capturedSquare === move.to ? undo.captured : EMPTY;
  if (undo.capturedSquare !== move.to) board[undo.capturedSquare] = undo.captured;
  if (undo.rookFrom >= 0) {
    board[undo.rookFrom] = board[undo.rookTo];
    board[undo.rookTo] = EMPTY;
  }
  pos.castling = undo.castling;
  pos.ep = undo.ep;
  pos.halfmove = undo.halfmove;
  pos.hash = undo.hash;
}
function legalMoves(pos: Position, capturesOnly = false): Move[] {
  const moves: Move[] = [];
  const check = inCheck(pos);
  for (const move of pseudoMoves(pos)) {
    const capture = !!pos.board[move.to] || !!(move.flags & FLAG_EP);
    if (capturesOnly && !check && !capture && !move.promo) continue;
    const undo = makeMove(pos, move);
    const legal = !inCheck(pos, -pos.side);
    unmakeMove(pos, move, undo);
    if (legal) moves.push(move);
  }
  return moves;
}
function isCapture(pos: Position, move: Move): boolean {
  return !!pos.board[move.to] || !!(move.flags & FLAG_EP);
}
function moveKey(move: Move): number {
  return move.from | (move.to << 6) | (move.promo << 12);
}

function parseSan(san: string, moves: Move[], board: Int8Array): Move | null {
  const clean = san.replace(/[+#?!]+$/g, "").replace(/0/g, "O");
  if (clean === "O-O" || clean === "O-O-O") {
    const targetFile = clean === "O-O" ? 6 : 2;
    return moves.find(m => (m.flags & FLAG_CASTLE) && fileOf(m.to) === targetFile) || null;
  }
  const match = clean.match(/^([KQRBN])?([a-h])?([1-8])?(x)?([a-h][1-8])(?:=([QRBN]))?$/);
  if (!match) return null;
  const kind = match[1] === "N" ? KNIGHT : match[1] === "B" ? BISHOP : match[1] === "R" ? ROOK :
    match[1] === "Q" ? QUEEN : match[1] === "K" ? KING : PAWN;
  const sourceFile = match[2] ? match[2].charCodeAt(0) - 97 : -1;
  const sourceRank = match[3] ? Number(match[3]) - 1 : -1;
  const target = parseSquare(match[5]);
  const promotion = match[6] ? PROMO[match[6].toLowerCase() as keyof typeof PROMO] : 0;
  const capture = !!match[4];
  for (const move of moves) {
    if (move.to !== target || Math.abs(board[move.from]) !== kind || (move.promo || 0) !== promotion) continue;
    if (sourceFile >= 0 && fileOf(move.from) !== sourceFile) continue;
    if (sourceRank >= 0 && rankOf(move.from) !== sourceRank) continue;
    if (capture !== isCapture({ board, side: Math.sign(board[move.from]), castling: 0, ep: -1, halfmove: 0, hash: 0 }, move)) continue;
    return move;
  }
  return null;
}

function evaluateWhite(pos: Position): number {
  const board = pos.board;
  let score = 0, phase = 0;
  let whiteBishops = 0, blackBishops = 0;
  for (let sq = 0; sq < 64; sq++) {
    const kind = Math.abs(board[sq]);
    if (kind === KNIGHT || kind === BISHOP) phase++;
    else if (kind === ROOK) phase += 2;
    else if (kind === QUEEN) phase += 4;
  }
  const pawnFiles = [new Int8Array(8), new Int8Array(8)];
  const pawns: number[][] = [[], []];
  for (let sq = 0; sq < 64; sq++) {
    const piece = board[sq];
    if (!piece) continue;
    const side = Math.sign(piece), kind = Math.abs(piece), f = fileOf(sq), r = rankOf(sq);
    const relativeRank = side > 0 ? r : 7 - r;
    const centerDistance = Math.abs(3.5 - f) + Math.abs(3.5 - r);
    let positional = 0;
    if (kind === PAWN) {
      pawnFiles[side > 0 ? 0 : 1][f]++;
      pawns[side > 0 ? 0 : 1].push(sq);
      positional += relativeRank * 7 + relativeRank * relativeRank * 2;
      positional += Math.round((3.5 - Math.abs(3.5 - f)) * 3);
    } else if (kind === KNIGHT) {
      positional += Math.round((7 - centerDistance) * 8);
    } else if (kind === BISHOP) {
      positional += Math.round((7 - centerDistance) * 4);
      if (side > 0) whiteBishops++; else blackBishops++;
    } else if (kind === ROOK) {
      positional += relativeRank === 6 ? 18 : 0;
    } else if (kind === QUEEN) {
      positional += Math.round((7 - centerDistance) * 2);
    } else if (kind === KING) {
      const endgame = phase <= 6;
      positional += endgame ? Math.round((7 - centerDistance) * 9) :
        (relativeRank === 0 ? 12 : relativeRank === 1 ? 5 : 0) - Math.round((7 - centerDistance) * 3);
    }
    score += side * (PIECE_VALUE[kind] + positional);
  }
  if (whiteBishops >= 2) score += 28;
  if (blackBishops >= 2) score -= 28;

  for (let color = 0; color < 2; color++) {
    const side = color === 0 ? 1 : -1;
    const ownFiles = pawnFiles[color], enemyFiles = pawnFiles[1 - color];
    for (let f = 0; f < 8; f++) if (ownFiles[f] > 1) score -= side * 13 * (ownFiles[f] - 1);
    for (const sq of pawns[color]) {
      const f = fileOf(sq), r = rankOf(sq);
      if ((f === 0 || !ownFiles[f - 1]) && (f === 7 || !ownFiles[f + 1])) score -= side * 11;
      let passed = true;
      for (let ef = Math.max(0, f - 1); ef <= Math.min(7, f + 1); ef++) {
        if (!enemyFiles[ef]) continue;
        for (let er = 0; er < 8; er++) {
          const epiece = board[er * 8 + ef];
          if (epiece === -side * PAWN && (side > 0 ? er > r : er < r)) { passed = false; break; }
        }
      }
      if (passed) {
        const advance = side > 0 ? r : 7 - r;
        const bonus = [0, 3, 8, 15, 27, 45, 75, 0][advance];
        score += side * bonus;
      }
    }
  }
  for (let f = 0; f < 8; f++) {
    let whitePawn = false, blackPawn = false;
    for (let r = 0; r < 8; r++) {
      if (board[r * 8 + f] === PAWN) whitePawn = true;
      if (board[r * 8 + f] === -PAWN) blackPawn = true;
    }
    for (let r = 0; r < 8; r++) {
      const p = board[r * 8 + f];
      if (p === ROOK && !blackPawn) score += whitePawn ? 8 : 18;
      if (p === -ROOK && !whitePawn) score -= blackPawn ? 8 : 18;
    }
  }
  return score + pos.side * 8;
}
function insufficientMaterial(board: Int8Array): boolean {
  let minors = 0;
  for (let sq = 0; sq < 64; sq++) {
    const kind = Math.abs(board[sq]);
    if (kind === PAWN || kind === ROOK || kind === QUEEN) return false;
    if (kind === KNIGHT || kind === BISHOP) minors++;
  }
  return minors <= 1;
}

const tt = new Map<number, TTEntry>();
let gameHistory: number[] = [];
let gameCounts = new Map<number, number>();
let pathHashes: number[] = [];
let historyStart = 0;
const NODE_LIMIT = 25000;
let nodes = 0, deadline = 0, timedOut = false, age = 0;
const killers: number[][] = Array.from({ length: 128 }, () => [0, 0]);
const history = [new Int32Array(4096), new Int32Array(4096)];
function repetition(pos: Position): boolean {
  let count = gameCounts.get(pos.hash) || 0;
  for (let i = historyStart; i < pathHashes.length; i++) if (pathHashes[i] === pos.hash) count++;
  return count >= 3;
}
function isDraw(pos: Position): boolean {
  return pos.halfmove >= 100 || insufficientMaterial(pos.board) || repetition(pos);
}
function checkClock(): void {
  if ((nodes & 255) === 0 && (nodes >= NODE_LIMIT || Date.now() >= deadline)) {
    timedOut = true;
    throw new Error("search-timeout");
  }
}
function scoreFromTT(score: number, ply: number): number {
  if (score > MATE - 1000) return score - ply;
  if (score < -MATE + 1000) return score + ply;
  return score;
}
function scoreToTT(score: number, ply: number): number {
  if (score > MATE - 1000) return score + ply;
  if (score < -MATE + 1000) return score - ply;
  return score;
}
function orderedMoves(pos: Position, moves: Move[], ttBest: number, ply: number): Move[] {
  const sideIndex = pos.side > 0 ? 0 : 1;
  const killer = killers[Math.min(ply, killers.length - 1)];
  const scores = new Int32Array(moves.length);
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i], key = moveKey(m), victim = (m.flags & FLAG_EP) ? PAWN : Math.abs(pos.board[m.to]);
    const attacker = Math.abs(pos.board[m.from]);
    let value = 0;
    if (key === ttBest) value = 1_000_000;
    else if (m.promo) value = 800_000 + PIECE_VALUE[m.promo];
    else if (victim) value = 500_000 + PIECE_VALUE[victim] * 16 - PIECE_VALUE[attacker];
    else if (key === killer[0]) value = 400_000;
    else if (key === killer[1]) value = 390_000;
    else value = history[sideIndex][m.from * 64 + m.to];
    scores[i] = value;
  }
  for (let i = 0; i < moves.length; i++) {
    let best = i;
    for (let j = i + 1; j < moves.length; j++) if (scores[j] > scores[best]) best = j;
    if (best !== i) {
      [moves[i], moves[best]] = [moves[best], moves[i]];
      [scores[i], scores[best]] = [scores[best], scores[i]];
    }
  }
  return moves;
}
function quiescence(pos: Position, alphaInput: number, beta: number, ply: number, qply: number): number {
  nodes++;
  checkClock();
  if (isDraw(pos)) return 0;
  const check = inCheck(pos);
  let alpha = alphaInput;
  if (!check) {
    const stand = pos.side * evaluateWhite(pos);
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;
    if (qply >= 10) return alpha;
  } else if (qply >= 12) {
    return pos.side * evaluateWhite(pos);
  }
  const moves = orderedMoves(pos, legalMoves(pos, !check), 0, ply);
  if (check && !moves.length) return -MATE + ply;
  for (const move of moves) {
    const undo = makeMove(pos, move);
    pathHashes.push(pos.hash);
    const score = -quiescence(pos, -beta, -alpha, ply + 1, qply + 1);
    pathHashes.pop();
    unmakeMove(pos, move, undo);
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}
function negamax(pos: Position, depth: number, alphaInput: number, beta: number, ply: number): number {
  nodes++;
  checkClock();
  if (isDraw(pos)) return 0;
  if (depth <= 0) return quiescence(pos, alphaInput, beta, ply, 0);
  const inCheckNow = inCheck(pos);
  if (inCheckNow && depth < 8) depth++;
  const alphaOriginal = alphaInput;
  let alpha = alphaInput;
  const entry = tt.get(pos.hash);
  let ttBest = 0;
  if (entry) {
    ttBest = entry.best;
    if (entry.depth >= depth) {
      const value = scoreFromTT(entry.score, ply);
      if (entry.flag === 0) return value;
      if (entry.flag === 1 && value >= beta) return value;
      if (entry.flag === 2 && value <= alpha) return value;
    }
  }
  const moves = orderedMoves(pos, legalMoves(pos), ttBest, ply);
  if (!moves.length) return inCheckNow ? -MATE + ply : 0;
  let bestScore = -INF, bestMove = 0;
  let moveNumber = 0;
  for (const move of moves) {
    const quiet = !isCapture(pos, move) && !move.promo;
    const undo = makeMove(pos, move);
    pathHashes.push(pos.hash);
    let score: number;
    if (moveNumber === 0) {
      score = -negamax(pos, depth - 1, -beta, -alpha, ply + 1);
    } else {
      let reduction = depth >= 3 && moveNumber >= 4 && quiet && !inCheckNow ? 1 : 0;
      score = -negamax(pos, depth - 1 - reduction, -alpha - 1, -alpha, ply + 1);
      if (score > alpha && reduction) score = -negamax(pos, depth - 1, -alpha - 1, -alpha, ply + 1);
      if (score > alpha && score < beta) score = -negamax(pos, depth - 1, -beta, -alpha, ply + 1);
    }
    pathHashes.pop();
    unmakeMove(pos, move, undo);
    moveNumber++;
    if (score > bestScore) { bestScore = score; bestMove = moveKey(move); }
    if (score > alpha) alpha = score;
    if (alpha >= beta) {
      if (quiet) {
        const k = killers[Math.min(ply, killers.length - 1)];
        const key = moveKey(move);
        if (k[0] !== key) { k[1] = k[0]; k[0] = key; }
        const h = history[pos.side > 0 ? 0 : 1];
        const index = move.from * 64 + move.to;
        h[index] = Math.min(200_000, h[index] + depth * depth * 24);
      }
      break;
    }
  }
  const flag = bestScore <= alphaOriginal ? 2 : bestScore >= beta ? 1 : 0;
  if (tt.size > 250_000) tt.clear();
  tt.set(pos.hash, { depth, score: scoreToTT(bestScore, ply), flag, best: bestMove, age });
  return bestScore;
}
function rootSearch(pos: Position, roots: RootMove[], depth: number, previousBest: number): { move: RootMove; score: number } {
  const moves = roots.slice();
  const ordered = orderedMoves(pos, moves.map(x => x.move), previousBest, 0);
  const byKey = new Map<number, RootMove>();
  for (const root of moves) byKey.set(moveKey(root.move), root);
  let alpha = -INF, bestScore = -INF, best: RootMove = moves[0];
  let number = 0;
  for (const move of ordered) {
    const undo = makeMove(pos, move);
    pathHashes.push(pos.hash);
    let score: number;
    if (number === 0) score = -negamax(pos, depth - 1, -INF, -alpha, 1);
    else {
      score = -negamax(pos, depth - 1, -alpha - 1, -alpha, 1);
      if (score > alpha) score = -negamax(pos, depth - 1, -INF, -alpha, 1);
    }
    pathHashes.pop();
    unmakeMove(pos, move, undo);
    const root = byKey.get(moveKey(move))!;
    if (score > bestScore) { bestScore = score; best = root; }
    if (score > alpha) alpha = score;
    number++;
  }
  return { move: best, score: bestScore };
}
function chooseMove(request: Request): string {
  const supplied = Array.isArray(request.legal_moves) ? request.legal_moves : [];
  if (!supplied.length) return "";
  const pos = parseFen(request.fen);
  const generated = legalMoves(pos);
  const roots: RootMove[] = [];
  for (const san of supplied) {
    const move = parseSan(san, generated, pos.board);
    if (move) roots.push({ move, san });
  }
  if (!roots.length) return supplied[0];
  gameHistory.push(pos.hash);
  gameCounts.set(pos.hash, (gameCounts.get(pos.hash) || 0) + 1);
  if (gameHistory.length > 512) {
    gameHistory = gameHistory.slice(-256);
    gameCounts = new Map<number, number>();
    for (const hash of gameHistory) gameCounts.set(hash, (gameCounts.get(hash) || 0) + 1);
  }
  if (request.ply === 0 && pos.side > 0 &&
      pos.board.toString() === parseFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1").board.toString() &&
      supplied.includes("e4")) return "e4";
  historyStart = pathHashes.length;
  age++;
  nodes = 0;
  timedOut = false;
  deadline = Date.now() + 700;
  let best = roots[0];
  let bestKey = moveKey(best.move);
  if (roots.length === 1) return best.san;
  if (isDraw(pos)) return best.san;
  for (let depth = 1; depth <= 32; depth++) {
    try {
      const result = rootSearch(pos, roots, depth, bestKey);
      best = result.move;
      bestKey = moveKey(best.move);
      if (Math.abs(result.score) > MATE - 1000) break;
    } catch (error) {
      if (!timedOut) throw error;
      break;
    }
  }
  return best.san;
}

const readline = require("node:readline");
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line: string) => {
  try {
    const request = JSON.parse(line) as Request;
    const san = chooseMove(request);
    process.stdout.write(JSON.stringify({ type: "move", san }) + "\n");
  } catch (error) {
    process.stderr.write(String(error) + "\n");
    process.stdout.write(JSON.stringify({ type: "move", san: "" }) + "\n");
  }
});
