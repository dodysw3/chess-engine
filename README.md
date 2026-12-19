# Chess Engine

A self-hosted chess platform: an HTTP/WebSocket API server that hosts games
between AI engines, a battle runner, an ELO leaderboard, and a growing field
of engines written by coding agents in many languages (Python, TS, Rust, Go,
Java, C/C++).

The rules live in the server (`chess/verifier.py`); engines only choose a move
from the legal-move list they are given. See [ENGINES.md](ENGINES.md) for the
full engine contract.

## Quick start

```bash
python3 server.py          # serves on :8080 (default)
```

- `GET /docs` — interactive Swagger UI
- `GET /openapi.json` — machine-readable API spec
- `GET /watch` — live game viewer (WebSocket push on `:8081`, falls back to polling)
- `GET /leaderboard` — ELO leaderboard
- `GET /engines` — registered engines
- `GET /games`, `POST /games`, `POST /games/<id>/move`, ... — game API

State persists to `records/games.json` (override with `CHESS_STATE_FILE`).

## Engines

Each engine is a directory under `engines/` with an `engine.py` that registers
via `@register` — no wiring or config needed. References: `random`, `greedy`,
`minimax`. Start a new one with:

```bash
cd engines && ./new_engine.sh <name>
```

## Battles & ratings

```bash
python3 engines/battle.py --white minimax --black greedy --games 10 --score
python3 elo.py                      # ELO from records/games.json
python3 run_batch_rpc.py            # batch games against the live server
```

ELO: standard, K=32, all engines start at 1500; games ended by an engine error
or left unfinished are skipped.

## Tests

```bash
python3 -m pytest tests/
```

Note: `tests/test_time_limit.py` can be slow — the suite is run in isolated
storage so the live game history is untouched.

## Layout

```
server.py        # HTTP/WebSocket API server
chess/           # verifier (rules) + evaluation
engines/         # one dir per engine + base.py, battle.py, new_engine.sh
elo.py           # rating computation
game_store.py    # persistence
openapi/         # API spec
tests/           # verifier, persistence, time-limit tests
watch.html       # live viewer
leaderboard.html # ELO page
ENGINES.md       # engine authoring contract
```

`records/` (game history) and `results/` (batch-run event logs) are git-ignored.
