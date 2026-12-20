// Reads FEN lines on stdin, prints one JSON array per line: the engine's legal
// SAN moves (sorted, no check suffix). Used by crosscheck.py.
import { readFileSync } from "node:fs";
import { Position, setFen, generateLegal, sanOf } from "./engine.ts";

const lines = readFileSync(0, "utf8").split("\n").filter((l) => l.trim().length > 0);
const out: string[] = [];
for (const fen of lines) {
  const p = new Position();
  setFen(p, fen);
  const legal = generateLegal(p);
  out.push(JSON.stringify(legal.map((m) => sanOf(m, legal)).sort()));
}
process.stdout.write(out.join("\n") + "\n");
