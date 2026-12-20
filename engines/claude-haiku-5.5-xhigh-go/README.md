# claude-haiku-5.5-xhigh-go

Go chess engine speaking the ENGINES.md external JSON-lines protocol. It is
registered in `external.json` as `./engine` and runs under bubblewrap.

## Build and test

```bash
./build.sh          # gofmt, vet, unit tests, static build -> ./engine
```

`engine` is the file the runner executes, so rebuild after any source change.

Tests (`perft_test.go`): perft node counts for the standard reference
positions (startpos, Kiwipete, positions 3-6) to depth 3-4, incremental Zobrist
keys, SEE, mate-in-one, a hanging-queen capture, halfmove-clock reconstruction
and a protocol round trip.

## Flags

| Flag | Default | Meaning |
|------|---------|---------|
| `-movetime N` | 800 | Per-move budget in ms (clamped to 1-950). The hard limit is 1 s. |
| `-info` | off | Print per-depth progress to stderr. |

## Design

- **Board:** bitboards with a mailbox, Zobrist hashing, and copy-make (a
  `Position` is copied for each child, so there is no unmake).
- **Moves:** ray-based sliding attacks (no magic tables); legality by checking
  the king after the move; castling checks the transit squares.
- **Search:** iterative deepening, aspiration windows (depth 5+), PVS, a
  2^21-entry transposition table, null-move pruning, late-move reductions,
  futility and late-move pruning, check extensions, killer and history
  heuristics, quiescence with SEE pruning, and repetition and 50-move draws.
- **Evaluation:** tapered material and piece-square tables, bishop pair,
  pawn structure (doubled, isolated, passed), rook files, mobility, king
  shelter, and a lone-king mop-up term.

## Protocol notes

- Replies are `{"type":"move","from":...,"to":...,"promotion":...}`, so the
  runner resolves them with the verifier.
- On a retry (`error` set), the move the server rejected is excluded from the
  search.
- The runner does not send a halfmove clock, so the engine rebuilds it from
  consecutive calls (`clockFor` in `main.go`) to see the 100-ply draw.
- Search is time-limited, so the same game is not reproduced move for move.
