# gpt-6-luna-max-go

A standalone Go chess engine implementing this repository's external
JSON-lines protocol. It has no third-party runtime dependencies.

## Build and run

```sh
cd engines/gpt-6-luna-max-go
CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o engine .
./engine -budget-ms 820 -tt-mb 24
```

The process reads one `choose` JSON request per line and writes one move
response per line. Search diagnostics, when enabled with `-v`, go only to
stderr. The tournament manifest starts the static binary with a 500 ms
soft per-move budget (leaving room under the sandbox's cumulative CPU cap).

## Search

Iterative-deepening negamax with aspiration windows, PVS, alpha-beta pruning,
transposition table, null-move pruning, late-move reductions, killer/history
ordering, check extensions, repetition/50-move detection and quiescence
search. Evaluation uses tapered material and piece-square terms, bishop pair,
pawn structure and passed-pawn bonuses, rook files/seventh rank and king
shelter.

## Checks

```sh
go test ./...
./engine -perft 4
```

The engine validates its internally selected root move against the host's
legal SAN list and returns a SAN from that list. Its playing strength has not
yet been established by a tournament rating; “GM level” needs match testing,
not a claim based on implementation features alone.
