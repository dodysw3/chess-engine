import { Position } from "./engines/seed-2.1-turbo-ts/engine.ts";

const pos = Position.fromFen("8/8/4N3/8/2kN1Q2/4P3/PPPP1PPP/R1B1R1K1 w - - 0 38");
const moves: number[] = [];

let t0 = Date.now();
for (let i = 0; i < 500000; i++) {
  moves.length = 0;
  pos.genPseudo(moves);
}
console.log(`500k genPseudo: ${Date.now() - t0}ms`);
