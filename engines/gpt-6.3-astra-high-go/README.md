# gpt-6.3-astra-high-go

Requires Go 1.22+ and no third-party packages. `engine.py` registers the engine, builds a local `.astra` executable on first use or after source changes, and keeps one process per game. The Go process can also run directly: `go build -o astra .` then `./astra` speaks the `ENGINES.md` JSON-lines protocol.

From this directory:

```sh
go test ./...
go vet ./...
python3 check_engine.py . --games 3 --seed 42
```

From the repository root:

```sh
python3 -m engines.battle --white gpt-6.3-astra-high-go --black minimax --games 2 --seed 42 --no-record
```

The search uses iterative deepening, principal variation search, a transposition table, history-based move ordering, selective extensions and reductions, and capture quiescence. A fixed node budget controls normal play; a separate wall-clock deadline protects the caller. Positions with just kings and one pawn use a win/draw bitbase generated in memory at startup.

The verifier checks move legality, replay and speed, not Elo. Establish playing strength with rated games against calibrated opposition.
