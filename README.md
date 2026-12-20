# Chess Engine

The HTTP/WebSocket server, chess rules, live evaluation, persistence, ratings,
and tournament scheduler run in TypeScript. Engines can use any language.
Python is only needed for Python engines, adapters and offline engine tooling.

## Quick start

Use Node 22.18+ and Linux `flock`. Sandboxed engines also need `bwrap`.

```sh
node ts/server.ts 8080
```

- [Watch](http://localhost:8080/watch) — live battles or boards, finished games and replays. WebSocket on `:8081`, with HTTP fallback.
- [Leaderboard](http://localhost:8080/leaderboard) — select the current season or a historical store. Each session is scored independently.
- [API docs](http://localhost:8080/docs) — `GET /openapi.json`, `GET /engines`, `POST /battles`, `GET /games/:id`.

State defaults to `records/games.json`. Set `CHESS_STATE_FILE` to use another
store. Keep state and backups private. The server discovers sibling
`season-*/games.json` and `archive-season-*/games.json` stores and distinguishes
the unofficial pre-verifier recovery snapshot. `GET /elo/sessions` lists choices;
`GET /elo?session=<id>` returns ratings only. `/elo` defaults to the live store.
These are **store-wide** ratings, not manifest-filtered tournament results.

## Tournaments

See [TOURNAMENT.md](TOURNAMENT.md) for launch, recovery, and event formats.

```sh
node ts/tournament.ts --status
node ts/tournament.ts --report                 # official Season 2 standings
node ts/tournament.ts --event season-3 --plan  # no writes
node ts/elo.ts records/season-2/games.json    # store-wide ratings
```

## Engines and tests

The server launches engines from `external.json` directly. For engines registered
via `engines/<name>/engine.py`, it launches `engines/py_worker.py`. The Python
modules in `chess/` support engine development, offline battles and parity checks;
the server uses `ts/verify.ts` and `ts/score.ts`. See [ENGINES.md](ENGINES.md).

```sh
node --test ts/*.test.ts
python3 -m pytest -q tests                      # engine verifier tests
python3 -m engines.smoke_engines greedy
python3 -m engines.battle --white minimax --black greedy --games 10 --score
```

`records/` and `results/` are git-ignored.
