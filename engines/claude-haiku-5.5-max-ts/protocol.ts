// JSON-lines protocol loop (ENGINES.md, "Wire protocol").
//
//   stdin:  {"type":"choose","fen":...,"turn":...,"legal_moves":[...],"ply":N,"error":null|...}
//   stdout: {"type":"move","from":"e2","to":"e4"}   (plus "promotion":"q" when needed)
//
// Only move replies go to stdout. Errors go to stderr, and only errors: a
// runner that does not drain stderr must never be able to block this process.

import { writeSync } from "node:fs";
import { Position, mvFrom, mvPromo, mvTo, sqName } from "./board.ts";
import { Searcher } from "./search.ts";

export interface Budget {
  nodes: number; // per-move node budget: decides the move, so it is deterministic
  hardMs: number; // wall-clock abort (safety net against overload; keep below the runner's 1 s)
}

interface ChooseRequest {
  type?: string;
  fen?: string;
  turn?: string;
  legal_moves?: string[];
  ply?: number;
  error?: string | null;
}

const MAX_DEPTH = 64;
const PROMO_LETTER = ["", "", "n", "b", "r", "q"];
const START_BOARD = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";

export function runProtocol(budget: Budget): void {
  const pos = new Position();
  const searcher = new Searcher();
  let lastFen = "";
  let lastMove = 0;
  let lastFullmove = 0;

  const send = (obj: Record<string, string>): void => {
    writeSync(1, JSON.stringify(obj) + "\n");
  };

  // Last resort: reply with a SAN taken from the runner's own legal list.
  const fallback = (legal: string[]): void => {
    if (legal.length > 0) send({ type: "move", san: legal[0] });
    else console.error("engine: no legal moves to play");
  };

  const choose = (req: ChooseRequest): void => {
    const legal = Array.isArray(req.legal_moves) ? req.legal_moves : [];
    const fen = String(req.fen ?? "");
    try {
      pos.setFen(fen, req.turn);
    } catch (err) {
      console.error(`engine: ${(err as Error).message}`);
      fallback(legal);
      return;
    }

    // Our move generator should agree with the runner's legal-move count.
    if (legal.length > 0) {
      const ours = pos.countLegal();
      if (ours !== legal.length) {
        console.error(`engine: legal-move count mismatch: ours ${ours}, runner ${legal.length}, fen ${fen}`);
      }
    }

    // A new game starts from the initial position, or when the move counter goes back.
    if (fen.startsWith(START_BOARD) || pos.fullmove < lastFullmove) searcher.resetGame();
    lastFullmove = pos.fullmove;

    // After an illegal-move rejection the same position is asked again: skip that move.
    const exclude = req.error && fen === lastFen ? lastMove : 0;
    const res = searcher.think(pos, {
      maxDepth: MAX_DEPTH,
      nodes: budget.nodes,
      hardMs: budget.hardMs,
      exclude,
    });
    if (res.move === 0) {
      fallback(legal);
      return;
    }
    const m = res.move;
    const out: Record<string, string> = { type: "move", from: sqName(mvFrom(m)), to: sqName(mvTo(m)) };
    const promo = mvPromo(m);
    if (promo) out.promotion = PROMO_LETTER[promo];
    send(out);
    lastFen = fen;
    lastMove = m;
  };

  const handleLine = (line: string): void => {
    let req: ChooseRequest;
    try {
      req = JSON.parse(line) as ChooseRequest;
    } catch {
      console.error("engine: ignoring non-JSON input");
      return;
    }
    if (req && req.type === "choose") choose(req);
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) handleLine(line);
      nl = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
