// claude-haiku-5.5-max-ts: a from-scratch chess engine in TypeScript.
//
// Registered in external.json; the runner starts it with `bun engine.ts`
// (Node >= 23.6 also runs it directly: `node engine.ts`).
//
// Files: engine.ts (entry), protocol.ts (JSON-lines loop), search.ts (search),
// eval.ts (static evaluation), board.ts (position, movegen, hashing, SEE),
// tt.ts (transposition table), tables.ts (constants, piece-square tables).

import { runProtocol } from "./protocol.ts";

// Per-move budget. The node budget decides the move, so the same position gives
// the same move on an unloaded machine. The wall-clock abort is only a safety net
// under the runner's 1 s limit.
runProtocol({ nodes: 500_000, hardMs: 900 });
