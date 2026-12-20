# claude-haiku-5.5-max-ts

A chess engine written from scratch in TypeScript. It speaks the external-engine
JSON-lines protocol from ENGINES.md and is registered in `external.json` as
`claude-haiku-5.5-max-ts`. The runner starts it with `bun engine.ts`
(Node 23.6+ also runs it: `node engine.ts`).

## Files

| File | Role |
|---|---|
| `engine.ts` | Entry point. Sets the per-move budget. |
| `protocol.ts` | JSON-lines loop, illegal-move retries, new-game detection, move output. |
| `search.ts` | Iterative deepening, aspiration windows, PVS, transposition table, null-move and reverse-futility pruning, late-move reductions, killer and history heuristics, check extensions, quiescence with SEE, 50-move and repetition draws. |
| `eval.ts` | Tapered material and piece-square tables; pawn structure and passed pawns; mobility; outposts; rooks on open files; king shelter and attacker pressure; endgame mop-up. |
| `board.ts` | 0x88 board, pseudo-legal move generation, make/unmake, Zobrist hashing, SEE. |
| `tt.ts`, `tables.ts` | Transposition table; constants, piece-square tables, Zobrist keys. |

## Time control

Search stops on a node budget (500,000 nodes per move; typically 0.3–0.6 s on
this machine). The node count alone decides how deep the search goes, so the same
position gives the same move in every run. A wall-clock abort at 900 ms is only a
safety net; it keeps the move under the runner's 1 s limit. On an overloaded machine
the abort can fire first, and then that move can differ from an unloaded run. It is
still legal; it just comes from a shallower search.

## Tests (run from this directory)

| Command | What it checks |
|---|---|
| `bun dev/selftest.ts` | Perft against published node counts (7 positions, to depth 4–5), plus incremental hash and material checks. `--deep` runs more. |
| `bun dev/eval_test.ts` | Colour symmetry: a position and its mirror score the same. |
| `python3 dev/crosscheck.py --games 15` | Legal-move sets against `verify.py` on random games. |
| `python3 dev/mate_tests.py` | Mate-in-one and mate-in-two positions, checked by brute force with `verify.py`. |
| `python3 dev/check_external.py --games 1` | Plays games through the protocol, verifies every move, checks determinism across fresh processes, the illegal-move retry, and garbage input. |
| `python3 dev/selfplay.py --games 1` | Self-play with the production budget, with PGN output in /tmp. |
| `python3 dev/vs_stockfish.py --sf <stockfish> --elo 2500 --pairs 8` | Strength estimate against Stockfish at a fixed `UCI_Elo`. |
| `bun dev/bench.ts 1000000` | Nodes per second on fixed positions. |

`dev/fast_engine.ts [nodes]` runs the same protocol with a small budget for quick tests.

## Known limits

- Strength is measured, not proven. The shipped build (500k nodes) scored 39.6%
  over 24 games against Stockfish 17.1 at `UCI_Elo` 2500, about 2430 ± 75 on that
  scale. The 1M-node build scored 43.8% (about 2455). Earlier builds with a
  wall-clock stop scored up to 60%, so run-to-run spread is wide. That scale is only
  an approximate calibration and is not FIDE; no human-rated or top-engine
  opposition has been tested, so GM-level play is not established.
- Evaluation is hand-written and not tuned on data. No opening book and no NNUE.
- `chess/verifier.py` has no threefold-repetition rule, so repetition is only a
  search heuristic here (small contempt, no game-level effect).
- `sandbox: false` in `external.json`: no JS runtime is reachable inside the bwrap
  mounts (bun and node live under `/home`). The runner still applies its rlimits;
  `nproc` is 4096 because RLIMIT_NPROC counts all of the user's tasks (256 is too
  low on a busy machine, and Bun then aborts at startup).
