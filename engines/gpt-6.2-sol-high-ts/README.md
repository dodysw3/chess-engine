# gpt-6.2-sol-high-ts

An original TypeScript chess engine with no dependencies beyond Node.js 22.18+.
It is registered in `external.json` and speaks the repository's JSON-lines
protocol. It searches only root moves mapped to SAN strings supplied by the
verifier; the internal move generator is used for analysis, not adjudication.

The engine uses iterative deepening with principal-variation search,
quiescence, a transposition table, selective pruning and reductions, and
history-based move ordering. Its tapered evaluation covers material, piece
placement, mobility, king safety, and pawn structure. A deterministic node
budget and a separate wall-clock guard retain the last fully searched move.
GM-level strength is a target, not a measured rating.

Run from this directory:

```sh
sh run.sh                             # JSON lines in and out
node --test test.ts                    # perft, state, and tactical regressions
python3 validate.py --games 4 --seed 42 # verifier parity and seeded protocol games
```

The manifest runs without bubblewrap because the Node installation may live
outside its mounted paths. The offline Python battle runner can still apply
its process limit; if that prevents Node startup on a busy account, use the
standalone validator or the TypeScript server's `/battles` endpoint.
