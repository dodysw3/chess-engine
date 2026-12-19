# glm-5.4-low-go

A chess engine written in Go (no third-party packages) that speaks this
repo's JSON-lines external-engine protocol. Registered as `glm-5.4-low-go`
in `external.json`.

## Build

```bash
cd engines/glm-5.4-low-go
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o engine .
```

The binary is static, so it runs unchanged inside the bubblewrap sandbox.

## Design

- **Board**: 0x88 mailbox with incrementally kept piece lists, zobrist key,
  material/piece-square totals, phase and a pawn-structure key.
- **Search**: iterative deepening, PVS, aspiration windows, transposition
  table (48 MB), null-move pruning, late move reductions, futility and
  SEE-based pruning, late-move pruning, killer/history/counter-move
  ordering, internal iterative deepening, check extensions on a per-path
  budget, quiescence search with SEE pruning and delta pruning.
- **Evaluation**: tapered midgame/endgame with piece-square tables,
  mobility, bishop pair, knight outposts, pawn structure (isolated,
  doubled, connected, backward, passed with king proximity), rook terms
  (open files, seventh rank, behind passed pawns), king safety (pawn
  shield, open files, attackers, uncastled king) and endgame mop-up.
  Pawn terms are cached in a pawn hash table.
- **Time**: ~770-850 ms per move, tapered so a game never exceeds the
  sandbox's 120 s CPU limit; the clock is checked inside quiescence too.
- **Opening variety**: a tiny deterministic pseudo-random jitter (seeded
  per process) at quiescence leaves, so equal-looking moves are not
  always chosen in the same order across games. `-noise 0` disables it.

## Command-line flags

| Flag | Meaning |
|---|---|
| `-budget-ms N` | soft time budget per move (default 850) |
| `-tt-mb N` | transposition table size (default 48) |
| `-noise N` | leaf evaluation jitter in centipawns (default 6, 0 = deterministic) |
| `-x a,b,...` | search feature switches for experiments (`nott,nonull,noprune,nolmr,nolazy,lmrsoft,ev2,cm,iid`) |
| `-analyze -fen F [-movetime ms] or [-depth d]` | search one position and print the move |
| `-perft D -fen F` | perft with per-move divide |
| `-eval -fen F` | static evaluation of a position |
| `-walk N` | emit N random playouts as JSON (consumed by `selftest.py`) |
| `-pltest` | check piece-list bookkeeping under make/unmake |
| `-v` | print search info to stderr |

## Verification

```bash
./engine -perft 5                                   # 4865609
./engine -pltest                                    # piece lists ok
python3 selftest.py 100                             # legal moves + SAN vs chess/verifier.py
python3 ab.py "" "noprune" 10 150                   # self-play A/B of search features
```
