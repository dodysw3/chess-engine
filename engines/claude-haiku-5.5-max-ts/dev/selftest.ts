// Move-generation self-test: perft against published node counts, plus
// incremental-hash / material consistency checks after every make/unmake.
// Run:  bun dev/selftest.ts [--deep]
import { MoveList, Position } from "../board.ts";
import { PSQ_EG, PSQ_MG, PHASE_W } from "../tables.ts";

const lists: MoveList[] = [];
for (let i = 0; i < 16; i++) lists.push(new MoveList());

function consistent(pos: Position): string | null {
  const lo = pos.hashLo;
  const hi = pos.hashHi;
  const mg = pos.mg;
  const eg = pos.eg;
  const phase = pos.phase;
  pos.computeHash();
  const ok = pos.hashLo === lo && pos.hashHi === hi;
  pos.hashLo = lo;
  pos.hashHi = hi;
  let m = 0;
  let e = 0;
  let ph = 0;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) continue;
    const p = pos.board[sq];
    if (!p) continue;
    m += PSQ_MG[p * 128 + sq];
    e += PSQ_EG[p * 128 + sq];
    ph += PHASE_W[p & 7];
  }
  if (!ok) return "hash mismatch";
  if (m !== mg || e !== eg || ph !== phase) return `eval mismatch (${m},${e},${ph}) vs (${mg},${eg},${phase})`;
  return null;
}

let checkConsistency = false;

function perft(pos: Position, depth: number, ply = 0): number {
  const list = lists[ply];
  pos.genMoves(list, false);
  const us = pos.stm;
  let nodes = 0;
  for (let i = 0; i < list.n; i++) {
    const m = list.m[i];
    const before = checkConsistency ? pos.toFen() : "";
    pos.makeMove(m);
    if (!pos.isAttacked(pos.kingSq[us], us ^ 1)) {
      if (checkConsistency) {
        const err = consistent(pos);
        if (err) throw new Error(`${err} after ${before}`);
      }
      nodes += depth <= 1 ? 1 : perft(pos, depth - 1, ply + 1);
    }
    pos.unmakeMove(m);
    if (checkConsistency && pos.toFen() !== before) {
      throw new Error(`unmake did not restore: ${before} -> ${pos.toFen()}`);
    }
  }
  return nodes;
}

type Case = { name: string; fen: string; counts: number[] };

const CASES: Case[] = [
  {
    name: "startpos",
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    counts: [20, 400, 8902, 197281, 4865609],
  },
  {
    name: "kiwipete",
    fen: "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1",
    counts: [48, 2039, 97862, 4085603],
  },
  {
    name: "position 3 (ep, pins)",
    fen: "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1",
    counts: [14, 191, 2812, 43238, 674624],
  },
  {
    name: "position 4 (promotions, castling)",
    fen: "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1",
    counts: [6, 264, 9467, 422333],
  },
  {
    name: "position 4 mirrored (black to move)",
    fen: "r2q1rk1/pP1p2pp/Q4n2/bbp1p3/Np6/1B3NBn/pPPP1PPP/R3K2R b KQ - 0 1",
    counts: [6, 264, 9467, 422333],
  },
  {
    name: "position 5",
    fen: "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
    counts: [44, 1486, 62379, 2103487],
  },
  {
    name: "position 6",
    fen: "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10",
    counts: [46, 2079, 89890, 3894594],
  },
];

const deep = process.argv.includes("--deep");
const quick = process.argv.includes("--quick");
let failures = 0;

// Consistency pass on a few positions (slow, so shallow).
checkConsistency = true;
for (const c of CASES.slice(0, 4)) {
  const pos = new Position();
  pos.setFen(c.fen);
  try {
    perft(pos, 3);
  } catch (e) {
    failures++;
    console.log(`CONSISTENCY FAIL ${c.name}: ${(e as Error).message}`);
  }
}
checkConsistency = false;
if (!failures) console.log("consistency (hash/eval/unmake) on 4 positions to depth 3: OK");

for (const c of CASES) {
  const pos = new Position();
  pos.setFen(c.fen);
  const maxDepth = deep ? c.counts.length : quick ? Math.min(2, c.counts.length) : Math.min(3, c.counts.length);
  for (let d = 1; d <= maxDepth; d++) {
    const t0 = performance.now();
    const got = perft(pos, d);
    const ms = performance.now() - t0;
    const want = c.counts[d - 1];
    const status = got === want ? "ok  " : "FAIL";
    if (got !== want) failures++;
    console.log(`${status} ${c.name.padEnd(36)} depth ${d}: ${got} (want ${want})  ${ms.toFixed(0)} ms`);
  }
}

console.log(failures === 0 ? "ALL PERFT CHECKS PASSED" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
