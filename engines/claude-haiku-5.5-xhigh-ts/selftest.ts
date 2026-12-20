// Self-test for claude-haiku-5.5-xhigh-ts: perft against published node counts,
// plus a search-speed benchmark.
//   bun selftest.ts            # perft + smoke search
//   bun selftest.ts bench      # nodes/second at a fixed depth
import { Position, setFen, generateLegal, makeMove, unmakeMove, searchBest, sanOf } from "./engine.ts";

function perft(p: Position, depth: number): number {
  if (depth === 0) return 1;
  const moves = generateLegal(p);
  if (depth === 1) return moves.length;
  let n = 0;
  for (const m of moves) {
    makeMove(p, m);
    n += perft(p, depth - 1);
    unmakeMove(p, m);
  }
  return n;
}

// Reference values from the Chess Programming Wiki (perft suite).
const CASES: Array<{ name: string; fen: string; depth: number; want: number }> = [
  { name: "startpos d3", fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", depth: 3, want: 8902 },
  { name: "startpos d4", fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", depth: 4, want: 197281 },
  { name: "kiwipete d3", fen: "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", depth: 3, want: 97862 },
  { name: "pos3 d4", fen: "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", depth: 4, want: 43238 },
  { name: "pos4 d3", fen: "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", depth: 3, want: 9467 },
  { name: "pos5 d3", fen: "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", depth: 3, want: 62379 },
];

function runPerft(): boolean {
  let ok = true;
  for (const c of CASES) {
    const p = new Position();
    setFen(p, c.fen, "white");
    const t0 = performance.now();
    const got = perft(p, c.depth);
    const ms = performance.now() - t0;
    const pass = got === c.want;
    if (!pass) ok = false;
    console.log(`${pass ? "PASS" : "FAIL"} perft ${c.name}: got ${got} want ${c.want} (${ms.toFixed(0)} ms)`);
  }
  return ok;
}

function smoke(): boolean {
  // Back-rank mate in one: Ra8# (white rook a1, black king h8 boxed by g7/h7/g8 pawns).
  const p = new Position();
  setFen(p, "6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1", "white");
  const legal = generateLegal(p);
  const best = searchBest(p, legal, 300);
  const san = sanOf(best, legal);
  const ok = san === "Ra8";
  console.log(`${ok ? "PASS" : "FAIL"} mate-in-1 smoke: picked ${san} (want Ra8)`);
  return ok;
}

function bench(): void {
  const p = new Position();
  setFen(p, "r1bqkbnr/pppp1ppp/2n5/4p3/3PP3/5N2/PPP2PPP/RNBQKB1R b KQkq d3 0 3", "black");
  const legal = generateLegal(p);
  const t0 = performance.now();
  const best = searchBest(p, legal, 3000);
  const ms = performance.now() - t0;
  console.log(`bench: best ${sanOf(best, legal)} in ${ms.toFixed(0)} ms (3000 ms budget)`);
}

if (process.argv[2] === "bench") {
  bench();
} else {
  const a = runPerft();
  const b = smoke();
  console.log(a && b ? "ALL PASS" : "SOME FAILED");
  process.exit(a && b ? 0 : 1);
}
