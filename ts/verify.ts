// TypeScript port of chess/verifier.py — exact logic, no I/O.
// Board: 64-array, index 0 = a8 ... 63 = h1; uppercase = white; null = empty.

export type Move = [number, number, string | null, string | null];

export class IllegalMove extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const START_FEN =
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const SQUARE = /^[a-h][1-8]$/;
const SAN_RE =
  /^(?:(?<piece>[NBRQK]))?(?<file>[a-h])?(?<rank>[1-8])?(?<capture>x)?(?<to>[a-h][1-8])(?:=(?<promo>[NBRQK]))?[+#]?$/;

export function sqIndex(name: string): number {
  if (!SQUARE.test(name)) throw new IllegalMove("bad_request", `bad square ${name}`);
  return (8 - Number(name[1])) * 8 + (name.charCodeAt(0) - 97);
}

export function sqName(idx: number): string {
  return String.fromCharCode(97 + (idx % 8)) + String(8 - Math.floor(idx / 8));
}

const CASTLING_LOST: Record<number, string> = {
  [sqIndex("a1")]: "Q", [sqIndex("e1")]: "KQ", [sqIndex("h1")]: "K",
  [sqIndex("a8")]: "q", [sqIndex("e8")]: "kq", [sqIndex("h8")]: "k",
};

export function parseFen(fen: string): (string | null)[] {
  const parts = fen.split(/\s+/);
  const board: (string | null)[] = [];
  for (const row of parts[0].split("/")) {
    for (const ch of row) {
      if (ch >= "0" && ch <= "9") {
        for (let i = 0; i < Number(ch); i++) board.push(null);
      } else board.push(ch);
    }
  }
  if (board.length !== 64) throw new IllegalMove("bad_request", "malformed FEN board");
  return board;
}

export function boardToFen(board: (string | null)[], turn: string, castling: string | null, ep: string | null): string {
  const rows: string[] = [];
  for (let r = 0; r < 8; r++) {
    let row = "", run = 0;
    for (let c = 0; c < 8; c++) {
      const ch = board[r * 8 + c];
      if (ch === null) run++;
      else {
        if (run) { row += String(run); run = 0; }
        row += ch;
      }
    }
    rows.push(row + (run ? String(run) : ""));
  }
  return [rows.join("/"), turn, castling || "-", ep || "-"].join(" ");
}

const isWhite = (p: string) => p === p.toUpperCase();

function attacks(board: (string | null)[], idx: number, byWhite: boolean): Set<number> {
  const out = new Set<number>();
  const p = board[idx];
  if (p === null) return out;
  const white = isWhite(p);
  if (white !== byWhite) return out;
  const r = Math.floor(idx / 8), c = idx % 8;
  const u = p.toUpperCase();
  if (u === "P") {
    const d = white ? -1 : 1;
    for (const dc of [-1, 1]) {
      const rr = r + d, cc = c + dc;
      if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) out.add(rr * 8 + cc);
    }
  } else if (u === "N") {
    for (const [dr, dc] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) {
      const rr = r + dr, cc = c + dc;
      if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) out.add(rr * 8 + cc);
    }
  } else if (u === "K") {
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      if (dr || dc) {
        const rr = r + dr, cc = c + dc;
        if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) out.add(rr * 8 + cc);
      }
    }
  } else {
    const dirs: number[][] = [];
    if (u === "B" || u === "Q") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
    if (u === "R" || u === "Q") dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
    for (const [dr, dc] of dirs) {
      let rr = r + dr, cc = c + dc;
      while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) {
        out.add(rr * 8 + cc);
        if (board[rr * 8 + cc] !== null) break;
        rr += dr; cc += dc;
      }
    }
  }
  return out;
}

function inCheck(board: (string | null)[], white: boolean): boolean {
  const king = board.indexOf(white ? "K" : "k");
  for (let i = 0; i < 64; i++) {
    if (board[i] && attacks(board, i, !white).has(king)) return true;
  }
  return false;
}

function apply(board: (string | null)[], frm: number, to: number, promo: string | null, flag: string | null): (string | null)[] {
  const b = board.slice();
  const p = b[frm]!;
  b[frm] = null;
  if (flag === "ep") b[Math.floor(frm / 8) * 8 + (to % 8)] = null;
  b[to] = promo ? (isWhite(p) ? promo.toUpperCase() : promo.toLowerCase()) : p;
  if (flag === "castle-k") { b[to - 1] = b[to + 1]; b[to + 1] = null; }
  else if (flag === "castle-q") { b[to + 1] = b[to - 2]; b[to - 2] = null; }
  return b;
}

function* pseudoMoves(board: (string | null)[], turn: string, castling: string, ep: string | null): Generator<Move> {
  const white = turn === "white";
  const epTarget = ep && ep !== "-" ? sqIndex(ep) : null;
  for (let frm = 0; frm < 64; frm++) {
    const p = board[frm];
    if (p === null || isWhite(p) !== white) continue;
    const r = Math.floor(frm / 8), c = frm % 8;
    const u = p.toUpperCase();
    if (u === "P") {
      const d = white ? -1 : 1;
      const start = white ? 6 : 1, last = white ? 0 : 7;
      if (board[(r + d) * 8 + c] === null) {
        const to = (r + d) * 8 + c;
        if (Math.floor(to / 8) === last) {
          for (const pr of "qrbn") yield [frm, to, pr, null];
        } else {
          yield [frm, to, null, null];
          if (r === start && board[(r + 2 * d) * 8 + c] === null) yield [frm, (r + 2 * d) * 8 + c, null, null];
        }
      }
      for (const dc of [-1, 1]) {
        const rr = r + d, cc = c + dc;
        if (rr < 0 || rr >= 8 || cc < 0 || cc >= 8) continue;
        const to = rr * 8 + cc;
        const occ = board[to];
        if (occ !== null && isWhite(occ) !== white) {
          if (rr === last) { for (const pr of "qrbn") yield [frm, to, pr, null]; }
          else yield [frm, to, null, null];
        } else if (to === epTarget && occ === null && r === (white ? 3 : 4)
          && board[r * 8 + cc] === (white ? "p" : "P")) {
          yield [frm, to, null, "ep"];
        }
      }
    } else if (u === "N") {
      for (const [dr, dc] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) {
        const rr = r + dr, cc = c + dc;
        if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && (board[rr * 8 + cc] === null || isWhite(board[rr * 8 + cc]!) !== white))
          yield [frm, rr * 8 + cc, null, null];
      }
    } else if (u === "K") {
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (dr || dc) {
          const rr = r + dr, cc = c + dc;
          if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && (board[rr * 8 + cc] === null || isWhite(board[rr * 8 + cc]!) !== white))
            yield [frm, rr * 8 + cc, null, null];
        }
      }
      const home = white ? 60 : 4;
      const rook = white ? "R" : "r";
      if (frm === home && !inCheck(board, white)) {
        if (castling.includes(white ? "K" : "k") && board[home + 3] === rook
          && !board[home + 1] && !board[home + 2]
          && !inCheck(apply(board, home, home + 1, null, null), white))
          yield [frm, home + 2, null, "castle-k"];
        if (castling.includes(white ? "Q" : "q") && board[home - 4] === rook
          && !board[home - 3] && !board[home - 2] && !board[home - 1]
          && !inCheck(apply(board, home, home - 1, null, null), white))
          yield [frm, home - 2, null, "castle-q"];
      }
    } else {
      const dirs: number[][] = [];
      if (u === "B") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1]);
      if (u === "R") dirs.push([-1, 0], [1, 0], [0, -1], [0, 1]);
      if (u === "Q") dirs.push([-1, -1], [-1, 1], [1, -1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1]);
      for (const [dr, dc] of dirs) {
        let rr = r + dr, cc = c + dc;
        while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) {
          const to = rr * 8 + cc;
          if (board[to] === null) yield [frm, to, null, null];
          else {
            if (isWhite(board[to]!) !== white) yield [frm, to, null, null];
            break;
          }
          rr += dr; cc += dc;
        }
      }
    }
  }
}

export function legalMoves(board: (string | null)[], turn: string, castling = "KQkq", ep: string | null = null): Move[] {
  const out: Move[] = [];
  for (const m of pseudoMoves(board, turn, castling, ep)) {
    if (!inCheck(apply(board, m[0], m[1], m[2], m[3]), turn === "white")) out.push(m);
  }
  return out;
}

export function insufficientMaterial(board: (string | null)[]): boolean {
  const rest = board.map((p, i) => [i, p ? p.toUpperCase() : null] as [number, string | null])
    .filter(([, p]) => p && p !== "K") as [number, string][];
  if (rest.length === 1 && rest[0][1] === "N") return true;
  return rest.every(([, p]) => p === "B")
    && new Set(rest.map(([i]) => (Math.floor(i / 8) + (i % 8)) % 2)).size <= 1;
}

export function statusOf(board: (string | null)[], turn: string, castling = "KQkq", ep: string | null = null, halfmove = 0): string {
  if (legalMoves(board, turn, castling, ep).length) {
    if (insufficientMaterial(board)) return "draw";
    if (halfmove >= 100) return "draw";
    return inCheck(board, turn === "white") ? "check" : "active";
  }
  return inCheck(board, turn === "white") ? "checkmate" : "stalemate";
}

function playMove(board: (string | null)[], turn: string, mv: Move, castling: string, legal: Move[]):
  [[(string | null)[], string, string, string | null], string] {
  const [frm, to, promo, flag] = mv;
  let s: string;
  if (flag === "castle-k") s = "O-O";
  else if (flag === "castle-q") s = "O-O-O";
  else {
    const p = board[frm]!;
    s = "";
    if (p.toUpperCase() === "P") {
      if (board[to] !== null || flag === "ep") s += sqName(frm)[0] + "x";
    } else {
      s = p.toUpperCase();
      const rivals = legal.filter((m) => m[1] === to && m[0] !== frm && board[m[0]]!.toUpperCase() === p.toUpperCase());
      if (rivals.length) {
        if (rivals.every((m) => m[0] % 8 !== frm % 8)) s += sqName(frm)[0];
        else if (rivals.every((m) => Math.floor(m[0] / 8) !== Math.floor(frm / 8))) s += sqName(frm)[1];
        else s += sqName(frm);
      }
      s += (board[to] !== null || flag === "ep") ? "x" : "";
    }
    s += sqName(to);
    if (promo) s += "=" + promo.toUpperCase();
  }
  const b2 = apply(board, frm, to, promo, flag);
  const nxt = turn === "white" ? "black" : "white";
  let rights = castling;
  for (const sq of [frm, to]) {
    for (const right of CASTLING_LOST[sq] ?? "") rights = rights.replace(right, "");
  }
  let newEp: string | null = null;
  if (board[frm]!.toUpperCase() === "P" && Math.abs(to - frm) === 16) newEp = sqName(Math.floor((frm + to) / 2));
  const result = [b2, nxt, rights, newEp] as [(string | null)[], string, string, string | null];
  if (inCheck(b2, nxt === "white")) s += legalMoves(b2, nxt, rights, newEp).length ? "+" : "#";
  return [result, s];
}

export function toSan(board: (string | null)[], turn: string, mv: Move, castling: string, ep: string | null, legal: Move[]): string {
  return playMove(board, turn, mv, castling, legal)[1];
}

export function verifyMove(board: (string | null)[], turn: string, move: Record<string, unknown>, castling = "KQkq", ep: string | null = null):
  [[(string | null)[], string, string, string | null], string] {
  const legal = legalMoves(board, turn, castling, ep);
  let target: Move | undefined;
  if ("san" in move) {
    const s = String(move.san).trim();
    const castle = s.endsWith("+") || s.endsWith("#") ? s.slice(0, -1) : s;
    if (["O-O", "0-0", "O-O-O", "0-0-0"].includes(castle)) {
      const flag = castle.length === 3 ? "castle-k" : "castle-q";
      target = legal.find((m) => m[3] === flag);
      if (!target) throw new IllegalMove("illegal_move", `no legal move ${s}`);
    } else {
      const m = SAN_RE.exec(s);
      if (!m) throw new IllegalMove("bad_request", `malformed SAN ${s}`);
      const to = sqIndex(m.groups!.to);
      const promo = m.groups!.promo ? m.groups!.promo.toLowerCase() : null;
      const want = m.groups!.piece ? m.groups!.piece.toUpperCase() : "P";
      let cands = legal.filter((x) => x[1] === to && board[x[0]]!.toUpperCase() === want
        && (promo === null || x[2] === promo));
      if (m.groups!.file) cands = cands.filter((x) => sqName(x[0])[0] === m.groups!.file);
      if (m.groups!.rank) cands = cands.filter((x) => sqName(x[0])[1] === m.groups!.rank);
      if (!cands.length) throw new IllegalMove("illegal_move", `no legal move ${s}`);
      if (cands.length > 1) throw new IllegalMove("illegal_move", `ambiguous SAN ${s}`);
      target = cands[0];
    }
  } else if ("from" in move && "to" in move) {
    const frm = sqIndex(String(move.from)), to = sqIndex(String(move.to));
    const promo = (move.promotion ? String(move.promotion).toLowerCase() : "") || null;
    if (promo && !"qrbn".includes(promo)) throw new IllegalMove("bad_request", "promotion must be q, r, b or n");
    target = legal.find((x) => x[0] === frm && x[1] === to && (promo === null || x[2] === promo));
    if (!target) throw new IllegalMove("illegal_move", `${move.from}-${move.to} is not legal`);
  } else {
    throw new IllegalMove("bad_request", "move needs 'san' or 'from'+'to'");
  }
  return playMove(board, turn, target, castling, legal);
}
