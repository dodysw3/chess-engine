// Speed benchmark: fixed node budget per position, reports nodes/second and depth.
// Usage: bun dev/bench.ts [nodesPerPosition]
import { Position } from "../board.ts";
import { Searcher } from "../search.ts";

const FENS = [
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4",
  "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
  "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
  "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
  "8/8/4k3/3p4/3P4/4K3/8/8 w - - 0 1",
];

const nodes = Number(process.argv[2] ?? 500000);
const searcher = new Searcher();
const pos = new Position();
let totalNodes = 0;
let totalMs = 0;
for (const fen of FENS) {
  pos.setFen(fen);
  const t0 = performance.now();
  const r = searcher.think(pos, { maxDepth: 64, nodes, hardMs: 1e9, exclude: 0 });
  const ms = performance.now() - t0;
  totalNodes += r.nodes;
  totalMs += ms;
  console.log(`depth ${String(r.depth).padStart(2)}  nodes ${String(r.nodes).padStart(8)}  ${ms.toFixed(0).padStart(5)} ms  score ${String(r.score).padStart(6)}  ${fen.slice(0, 40)}`);
}
console.log(`total: ${totalNodes} nodes in ${totalMs.toFixed(0)} ms = ${(totalNodes / totalMs * 1000 / 1e6).toFixed(2)} Mnps`);
