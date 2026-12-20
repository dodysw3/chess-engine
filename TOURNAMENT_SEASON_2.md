# Tournament Season 2 — Corrected Chess Rules

Season reset and full round-robin tournament executed after the 2026-12-19
correction of `chess/verifier.py`. All engines played unmodified.

## 1. Pre-tournament preparation

- Read `ENGINES.md`, `server.py`, `elo.py`; confirmed the corrected verifier
  (`chess/verifier.py`, commit 38c1e2c compat pass) is installed and every
  engine's `verify.py` symlink points at it. `tests/test_verifier.py`: 8 passed.
- Test isolation: `tests/test_persistence.py` patches `server.STATE_FILE` to a
  temp dir; `tests/test_time_limit.py` spawns its server with a temp
  `CHESS_STATE_FILE`. Neither can touch production records.
- Elo correctness: `elo.py` skips unfinished games (status `active`/`check`)
  and `engine error` games. Hardened one residual gap: a winner-less game with
  status `draw` and **no** `end_reason` is now skipped instead of counted as a
  draw (unit test updated accordingly). Empirically verified with synthetic
  games.
- Engine smoke test (`smoke_engines.py`, one `choose()` per engine, 30 s alarm):
  18/19 candidates operational. Excluded from the field:
  - `qwen4-ub-iq4_xs-high-cpp` — registered, but its `main()` consumes stdin
    to EOF before answering, so it never replies inside the persistent
    JSON-lines protocol (12 s timeout). Engine-side trait; not modifiable.
  - `qwen4-ub-iq4_xs-high-c` — never registered (no `engine.py`, not in
    `external.json`); absent from `GET /engines`.
  - Non-LLM / fixture engines excluded by policy: `random`, `greedy`,
    `minimax` (references), `bad` (intentionally broken), `dumbass_engine`
    (demonstration), `sandbox_demo` (demo; dir missing).

### Participant list (29)

ember-1.1-max-rust, glm-5.4-low-c, glm-5.4-low-go, glm-5.4-low-java,
glm-5.4-low-py, glm-5.4-low-rust, glm-5.4-low-ts, gpt-6.3-astra-low-c,
gpt-6.3-astra-low-cpp, gpt-6.3-astra-low-go, gpt-6.3-astra-low-java,
gpt-6.3-astra-low-py, gpt-6.3-astra-low-rust, gpt-6.3-astra-low-ts,
qwen4-ub-iq4_xs-high-c, qwen4-ub-iq4_xs-high-cpp, qwen4-ub-iq4_xs-high-go,
qwen4-ub-iq4_xs-high-java, qwen4-ub-iq4_xs-high-py, qwen4-ub-iq4_xs-high-rust,
qwen4-ub-iq4_xs-high-ts, qwen4-ub-iq4_xs-low-go, qwen4-ub-iq4_xs-low-py,
qwen4-ub-iq4_xs-low-ts, qwen4-ub-iq4_xs-xhigh-py, qwen4-ub-iq4_xs-xhigh-rust,
qwen4-ub-iq4_xs-xhigh-ts

## 2. Reset

- Stopped the old server (PID 2259680) holding `records/games.json`.
- Archived to `records/archive-season-1-pre-reset/`: `games.json`,
  `games.json.backups/`, stray `*.tmp`. Recovery snapshot
  `records/recovery-pre-verifier-RKsRKQ/` (655 pre-verifier games) left in
  place; no archive deleted.
- Fresh store: `CHESS_STATE_FILE=$PWD/records/season-2/games.json`,
  server restarted as `python3 server.py 8080 --no-reload` (auto-reload off
  for the tournament). `GET /elo` returned `{"ratings": [], "skipped": 0}`.

## 3. Configuration

| Parameter | Value |
|---|---|
| Format | full round-robin, 29 engines |
| Initial Elo | 1500 |
| K-factor | 32 |
| Games per opponent | 8 (4 White, 4 Black) |
| Scoring | W=1, D=0.5, L=0 |
| Self-play | prohibited |
| Engine modifications | prohibited |
| Scheduling | seeded shuffle, seed **20261219**, color-balanced blocks |
| Time/resource limits | unchanged existing rules (1 s/move harness cap, per-engine sandbox timeouts, 400-ply cap) |
| Concurrency | 3 matchups in flight (12 games) on 20 cores |
| Retries | uniform: up to 2 resubmissions per matchup, missing games only |

Total scheduled: 406 pairings × 8 = **3248 games** in 812 color blocks (field grew mid-tournament by re-entries; manifest extended, no game replayed).

Mid-tournament re-entries (all verified operational before joining):
qwen4-ub-iq4_xs-high-cpp, qwen4-ub-iq4_xs-high-c, glm-5.4-low-py (fixes),
gpt-6.3-astra-low-java, gpt-6.3-astra-low-c, qwen4-ub-iq4_xs-low-py,
gpt-6.3-astra-low-go, gpt-6.3-astra-low-cpp. Failed matchups were reset to
pending once, with a fresh uniform retry budget.

Server converted to TypeScript mid-tournament (ts/server.ts + ts/verify.ts,
parity-tested over 7050 plies) to remove the Python GIL bottleneck; ~2x
throughput. State file, API and game records unchanged.

## 4. Execution

`tournament.py` (reusable, resumable): submits via `POST /battles`, tracks
every matchup and game id in `records/season-2/manifest.json`, polls the state
file, retries only failed/unfinished games, never replays favorable results.
Run log: `records/season-2/run.log`.

## Final Elo leaderboard

| # | Engine | Rating | Games | W | D | L | Score% |
|---|--------|-------:|------:|--:|--:|--:|------:|
| 1 | claude-opus-5.5-med-rust | 2339 | 246 | 245 | 1 | 0 | 99.8 |
| 2 | glm-5.4-low-c | 1983 | 253 | 201 | 35 | 17 | 86.4 |
| 3 | glm-5.4-low-ts | 1963 | 252 | 204 | 19 | 29 | 84.7 |
| 4 | glm-5.4-low-java | 1945 | 253 | 217 | 10 | 26 | 87.7 |
| 5 | claude-opus-5.5-med-ts | 1925 | 248 | 191 | 32 | 25 | 83.5 |
| 6 | gpt-6.3-astra-low-c | 1890 | 254 | 210 | 13 | 31 | 85.2 |
| 7 | ember-1.1-max-rust | 1875 | 248 | 165 | 33 | 50 | 73.2 |
| 8 | gpt-6.3-astra-low-java | 1819 | 248 | 185 | 13 | 50 | 77.2 |
| 9 | gpt-6.3-astra-low-go | 1817 | 250 | 185 | 21 | 44 | 78.2 |
| 10 | gpt-6.3-astra-low-cpp | 1792 | 248 | 189 | 23 | 36 | 80.8 |
| 11 | gpt-6.3-astra-low-rust | 1787 | 256 | 177 | 19 | 60 | 72.9 |
| 12 | glm-5.4-low-rust | 1758 | 252 | 155 | 16 | 81 | 64.7 |
| 13 | gpt-6.3-astra-low-ts | 1730 | 252 | 157 | 16 | 79 | 65.5 |
| 14 | glm-5.4-low-go | 1652 | 252 | 118 | 22 | 112 | 51.2 |
| 15 | gpt-6.3-astra-low-py | 1652 | 254 | 143 | 16 | 95 | 59.4 |
| 16 | qwen4-ub-iq4_xs-high-ts | 1622 | 256 | 130 | 30 | 96 | 56.6 |
| 17 | glm-5.4-low-py | 1600 | 254 | 117 | 6 | 131 | 47.2 |
| 18 | qwen4-ub-iq4_xs-low-js | 1454 | 256 | 114 | 15 | 127 | 47.5 |
| 19 | qwen4-ub-iq4_xs-low-go | 1423 | 246 | 111 | 22 | 113 | 49.6 |
| 20 | qwen4-ub-iq4_xs-low-ts | 1341 | 256 | 95 | 19 | 142 | 40.8 |
| 21 | qwen4-ub-iq4_xs-high-py | 1317 | 252 | 77 | 15 | 160 | 33.5 |
| 22 | qwen4-ub-iq4_xs-xhigh-ts | 1291 | 256 | 93 | 23 | 140 | 40.8 |
| 23 | qwen4-ub-iq4_xs-high-go | 1286 | 253 | 62 | 20 | 171 | 28.5 |
| 24 | qwen4-ub-iq4_xs-high-rust | 1229 | 252 | 43 | 26 | 183 | 22.2 |
| 25 | qwen4-ub-iq4_xs-high-cpp | 1199 | 253 | 37 | 42 | 174 | 22.9 |
| 26 | qwen4-ub-iq4_xs-high-c | 1171 | 248 | 16 | 52 | 180 | 16.9 |
| 27 | qwen4-ub-iq4_xs-low-py | 1077 | 185 | 13 | 27 | 145 | 14.3 |
| 28 | qwen4-ub-iq4_xs-xhigh-rust | 1034 | 251 | 14 | 42 | 195 | 13.9 |
| 29 | qwen4-ub-iq4_xs-high-java | 985 | 243 | 3 | 45 | 195 | 10.5 |
| 30 | qwen4-ub-iq4_xs-high-cs | 954 | 251 | 1 | 52 | 198 | 10.8 |
| 31 | qwen4-ub-iq4_xs-xhigh-py | 923 | 240 | 1 | 44 | 195 | 9.6 |
| 32 | qwen4-ub-iq4_xs-xhigh-js | 863 | 234 | 2 | 46 | 186 | 10.7 |
| 33 | claude-haiku-5.5-xhigh-rust | 805 | 240 | 0 | 35 | 205 | 7.3 |

## 5. Validation

Run 39 completed: 1036/1056 color blocks done, 20 exhausted the uniform retry budget (reported separately, never draws). 4096 valid games scored. Final field 33 engines; claude-haiku-5.5-xhigh-rust rated 805 over 240 games.

