// Evaluation sanity checks.
//  1. Colour symmetry: a position and its colour-mirror (ranks flipped, colours
//     swapped, side to move swapped) must score identically from the mover's view.
//  2. Start position scores exactly the tempo bonus (the position is symmetric).
// Run: bun dev/eval_test.ts
import { MoveList, Position } from "../board.ts";
import { evaluate } from "../eval.ts";

function mirrorFen(fen: string): string {
  const [board, side, castle, ep, half, full] = fen.split(" ");
  const rows = board.split("/").reverse().map((row) =>
    [...row].map((c) => (/[a-z]/.test(c) ? c.toUpperCase() : /[A-Z]/.test(c) ? c.toLowerCase() : c)).join(""),
  );
  const swapCase = (s: string) => [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
  const castleOut = castle === "-" ? "-" : swapCase(castle).split("").sort((a, b) => "KQkq".indexOf(a) - "KQkq".indexOf(b)).join("");
  let epOut = "-";
  if (ep !== "-") epOut = ep[0] + String(9 - Number(ep[1]));
  return [rows.join("/"), side === "w" ? "b" : "w", castleOut, epOut, half, full].join(" ");
}

let seed = 12345;
function rnd(n: number): number {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return seed % n;
}

const pos = new Position();
const list = new MoveList();
pos.setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
const startScore = evaluate(pos);
console.log(`start position eval: ${startScore} (tempo only expected: 12)`);
let failures = 0;
if (startScore !== 12) {
  failures++;
  console.log("FAIL: start position not symmetric");
}

// Random positions from random play, checking symmetry at every ply.
let checked = 0;
let asymmetric = 0;
const mirror = new Position();
for (let game = 0; game < 300; game++) {
  pos.setFen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
  for (let ply = 0; ply < 120; ply++) {
    const fen = pos.toFen();
    mirror.setFen(mirrorFen(fen));
    const a = evaluate(pos);
    const b = evaluate(mirror);
    checked++;
    if (a !== b) {
      asymmetric++;
      if (asymmetric <= 5) console.log(`ASYMMETRIC: ${fen} -> ${a} vs mirror ${b}`);
    }
    pos.genMoves(list, false);
    const us = pos.stm;
    const legal: number[] = [];
    for (let i = 0; i < list.n; i++) {
      const m = list.m[i];
      pos.makeMove(m);
      if (!pos.isAttacked(pos.kingSq[us], us ^ 1)) legal.push(m);
      pos.unmakeMove(m);
    }
    if (legal.length === 0) break;
    pos.makeMove(legal[rnd(legal.length)]);
  }
}
console.log(`symmetry: ${checked} positions checked, ${asymmetric} asymmetric`);
if (asymmetric) failures++;
console.log(failures ? "EVAL TEST FAILED" : "EVAL TEST PASSED");
process.exit(failures ? 1 : 0);
