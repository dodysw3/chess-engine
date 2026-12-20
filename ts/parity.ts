// Parity test: TS verifier vs Python verifier on random playouts.
// Emits one JSON line per ply: {fen, legal(sorted), status, san} for the TS side.
let _s = 12345;
const rnd = () => { _s = (Math.imul(_s, 1103515245) + 12345) | 0; return (_s >>> 0) / 4294967296; };
import { START_FEN, parseFen, boardToFen, legalMoves, toSan, verifyMove, statusOf } from "./verify.ts";

const N = Number(process.argv[2] || 200);
const out: string[] = [];
for (let game = 0; game < N; game++) {
  let board = parseFen(START_FEN);
  let turn = "white", castling = "KQkq", ep: string | null = null, hm = 0;
  for (let ply = 0; ply < 120; ply++) {
    try {
    const mv = legalMoves(board, turn, castling, ep);
    if (!mv.length) { out.push(JSON.stringify({ fen: boardToFen(board, turn, castling, ep), legal: [], status: statusOf(board, turn, castling, ep, hm) })); break; }
    const pick = mv[Math.floor(rnd() * mv.length)];
    const san = toSan(board, turn, pick, castling, ep, mv);
    const res = verifyMove(board, turn, { san }, castling, ep);
    out.push(JSON.stringify({
      fen: boardToFen(board, turn, castling, ep),
      legal: mv.map((m) => toSan(board, turn, m, castling, ep, mv)).sort(),
      status: statusOf(board, turn, castling, ep, hm),
      san,
    }));
    [board, turn, castling, ep] = res[0];
    hm = san[0] === san[0].toLowerCase() || san.includes("x") || san.includes("=") ? 0 : hm + 1;
    if (boardToFen(board, turn, castling, ep).split(" ")[3] !== "-") ep = boardToFen(board, turn, castling, ep).split(" ")[3];
    } catch (e) { console.error('game',game,'ply',ply, JSON.stringify(board.length), JSON.stringify(board.filter(x=>x===undefined).length), e.stack); process.exit(1); }
  }
}
console.log(out.join("\n"));
