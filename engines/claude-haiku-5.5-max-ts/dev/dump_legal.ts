// Reads one FEN per line on stdin; prints the legal moves of the side to move
// as UCI, space-separated, one line per FEN. Used by crosscheck.py.
import { createInterface } from "node:readline";
import { MoveList, Position, moveToUci } from "../board.ts";

const rl = createInterface({ input: process.stdin });
const out: string[] = [];
rl.on("line", (line) => {
  const fen = line.trim();
  if (!fen) return;
  const pos = new Position();
  pos.setFen(fen);
  const list = new MoveList();
  pos.genMoves(list, false);
  const us = pos.stm;
  const legal: string[] = [];
  for (let i = 0; i < list.n; i++) {
    const m = list.m[i];
    pos.makeMove(m);
    if (!pos.isAttacked(pos.kingSq[us], us ^ 1)) legal.push(moveToUci(m));
    pos.unmakeMove(m);
  }
  out.push(legal.sort().join(" "));
});
rl.on("close", () => {
  process.stdout.write(out.join("\n") + "\n");
});
