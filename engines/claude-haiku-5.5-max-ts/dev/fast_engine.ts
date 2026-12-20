// Development entry point: the same protocol with a small per-move budget,
// for quick self-play and tests. Usage: bun dev/fast_engine.ts [nodes]
import { runProtocol } from "../protocol.ts";

const nodes = Number(process.argv[2] ?? 30000);
runProtocol({ nodes, hardMs: 5000 });
