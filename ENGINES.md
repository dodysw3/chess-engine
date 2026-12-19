# Creating a Chess Engine

An engine is a move-choosing agent. The API/verifier owns all rules; an
engine only picks a move from the legal list it is given. This document is
the complete contract — follow it exactly and the engine works everywhere
(battles, tournaments, API play).

## File layout

Each engine lives in its **own subdirectory** of `engines/`, containing
your one source file, `engine.py` (plus the helper symlinks below):

```
engines/
  base.py            # protocol + registry (do not edit per-engine)
  battle.py          # runner
  random/engine.py   # reference: random
  greedy/engine.py   # reference: material capture
  minimax/engine.py  # reference: alpha-beta
  my_engine/engine.py  # <- yours
```

**Isolation rule:** a coding agent building an engine works inside
`engines/<name>/` and sees only that directory (plus this doc). Other
engines' sources are off-limits — **do NOT peek at other engines' code**:
never read, open, copy, or reference any file outside your own
`engines/<name>/` directory (this doc, `verify.py`, and `check_engine.py`
excepted). That is what prevents peeking. The
runner imports every `engines/*/engine.py` at startup via
`engines.base.discover()`, so your `@register` call runs automatically.
No imports elsewhere, no config, no wiring.

Sealed engines outside the repo (contestant workspaces) load with
`--white-dir` / `--black-dir` (see Running it).

## Starting a new engine

Run `./new_engine.sh <name>` from `engines/`. It creates `engines/<name>/`
with three symlinks and prints the docker command for a confined pi agent:

| File | Points at | What it is |
|---|---|---|
| `AGENTS.md` | `../../ENGINES.md` | This document — the complete contract. |
| `verify.py` | `../../chess/verifier.py` | Legal-move checker (pure rules, no I/O). |
| `check_engine.py` | `../check_engine.py` | Premade verifier: plays games against your engine and checks every move. |

Spawn the agent confined to the directory (image built per pi's
docs/containerization.md):

```bash
docker run --rm -it \
  -e ANTHROPIC_API_KEY \
  -v "$PWD/<name>:/workspace" \
  -v "$PWD/../ENGINES.md:/workspace/AGENTS.md:ro" \
  -v "$PWD/../chess/verifier.py:/workspace/verify.py:ro" \
  -v "$PWD/check_engine.py:/workspace/check_engine.py:ro" \
  pi-sandbox
```

Inside the container `/workspace` is the only writable directory. This
document plus those two scripts are the whole world — you need nothing else.

## Verifying your engine (premade, no setup)

```bash
python3 check_engine.py .            # from inside the engine dir
python3 engines/check_engine.py engines/<name> --games 3 --seed 42
```

It plays full games (your engine both colors vs random), re-verifies every
move with the legal-move checker, checks determinism under a fixed seed, and
reports ms/move (warn > 50 ms). Exit 0 = pass. Run it after every change.

### Legal-move checker API (`verify.py`)

Pure rules, no I/O. Board = 64-list, index 0 = a8 … 63 = h1; uppercase =
white (`K Q R B N P` / `k q r b n p`, `None` = empty).

```python
from verify import (START_FEN, IllegalMove, parse_fen, legal_moves,
                    status_of, verify_move)

board = parse_fen(START_FEN)                  # or any FEN
moves = legal_moves(board, "white")           # [(frm,to,promo,flag), ...]
status_of(board, "white")                     # active|check|checkmate|stalemate
(board2, turn2, castling2, ep2), san = verify_move(
    board, "white", {"san": "e4"}, "KQkq", None)
# move dict: {"san": ...} or {"from": "e2", "to": "e4", "promotion": "q"}
# raises IllegalMove(code, msg) with code "illegal_move"/"bad_request" if illegal
```

Use it to sanity-check your own move generation if you build a board
representation: generate your legal moves, compare against
`legal_moves(parse_fen(fen), turn)`. Note your `choose()` is *given* the
legal SAN list, so this is optional — the checker's real job is validating
your engine end-to-end via `check_engine.py`.

## The contract

```python
# engines/my_engine/engine.py
from engines.base import Engine, register

@register("my_engine")          # globally unique name; collision raises ValueError
class MyEngine(Engine):
    def __init__(self, seed=None, depth=2):   # optional; see "Constructor opts"
        ...

    def choose(self, fen, turn, legal_moves, ply):
        """Return ONE legal move as a dict."""
        ...
```

### `choose` arguments

| Arg | Type | Meaning |
|---|---|---|
| `fen` | str | Current position in FEN (board, turn, castling, en passant). |
| `turn` | str | `"white"` or `"black"` — whose move to choose. |
| `legal_moves` | list[str] | Every legal move in SAN (e.g. `["Nf3", "e4", "exd5", "O-O", "a8=Q"]`). Non-empty while the game is active. |
| `ply` | int | Half-move count from game start (0 = first move). |

### Return value — exactly one of:

```python
{"san": "Nf3"}                          # SAN string, must be in legal_moves
{"from": "e2", "to": "e4"}              # squares in algebraic notation
{"from": "a7", "to": "a8", "promotion": "q"}   # promotion: q|r|b|n
```

The move is re-verified on commit. A move not in `legal_moves` is rejected
with `409 illegal_move` — the game is not corrupted, the move just fails.
Always pick from `legal_moves`; never construct moves blind.

### Constructor opts

The battle runner inspects `__init__` and passes only recognized kwargs:

- `seed` (int) — if present, used for reproducibility.
- `depth` (int) — if present, search depth.

Accept what you need; ignore the rest. Extra params are fine but won't be
passed unless you extend `make()` in `engines/battle.py`.

## Rules for the author

1. **NO PEEKING AT OTHER ENGINES' CODE.** Your engine must be written
   from scratch, inside your own `engines/<name>/` directory. Do not read,
   open, grep, copy, or otherwise inspect any other engine's sources
   (`engines/*/engine.py`, their helpers, or their PGNs' reasoning) — not
   even "just to see how it works". Allowed outside your dir: this doc,
   `verify.py`, `check_engine.py`. If you find yourself needing another
   engine's logic, write your own. Violating this rule invalidates the
   engine.
2. **Name uniqueness**: the `@register` name must be unique across all
   engines in `engines/`. Duplicates fail at import time with `ValueError`.
3. **Never mutate** the arguments; they are shared. Parse `fen` with
   `chess.verifier.parse_fen(fen)` if you need the board as a 64-list
   (index 0 = a8 ... 63 = h1; uppercase = white).
4. **Determinism**: if you want reproducible games, derive randomness from
   `seed` (`random.Random(seed)`), not the global RNG.
5. **Speed**: battles run hundreds of games; keep `choose` under ~50 ms per
   move or tournaments get slow. Minimax at depth 2 is ~2.5 s/game.
6. **Hard time limit**: every `choose` must return within **1 s**. The
   runner enforces this with a per-move SIGALRM; on expiry it plays a
   fallback (first capture, else the first legal move) and the game
   continues. Self-limiting engines (iterative deepening with a deadline)
   should keep their budget well below 1 s and also check the clock inside
   quiescence search. For initial testing and development, limit yourself
   to **100 ms** per move — it keeps battles fast while you iterate; raise
   toward 1 s only once the engine is working.
7. **State**: an engine instance may persist across moves in a game
   (opening book, transposition table). It is NOT shared between games —
   the runner creates a fresh instance per game.

## Running it

```bash
python3 -m engines.battle --white my_engine --black minimax --games 10 --seed 42

# sealed workspace (agent only sees its own dir):
python3 -m engines.battle --white-dir contestants/alice --white alice --black minimax
```

`--*-dir` loads `<dir>/engine.py`; the engine still registers under its
own `@register` name, which `--white`/`--black` then selects.

`--score` prints a per-move readout after each move: win probability for
white and black plus the centipawn score (white-positive). The score is
computed server-side by the shared neutral evaluator `chess/score.py`
(`evaluate(board)`, `win_probs(cp)`) — never by the engines. The API server
exposes the same numbers: `game_view` carries a `score` object and every
history entry carries its post-move `cp`.

**Game logs:** every battle logs each game to `<repo>/records/game<N>.pgn`
by default (PGN-style: headers + SAN moves) so you can see what happened.
Override with `--record <path>`, skip with `--no-record`.

Colors alternate each game; output is a per-game result line plus a
scorecard (`white / black / draw`). Reasons: `checkmate`, `stalemate`,
`max_ply` (draw at 400 plies), or `error` (your engine returned an
illegal move — print it and fix your `choose`).

## Server integration

Registration **is** the integration: the server runs the same
`engines.base.discover()` at startup, so drop your `engine.py` in place,
restart `python3 server.py [port]`, and play:

```bash
curl -s localhost:8080/battles -d '{"white":"my_engine","black":"minimax","games":1}'
```

Games played via the server appear in the web UI; offline `engines.battle`
PGNs never do. Full API: `openapi/chess-api.yaml` (served at `/docs`).

## ELO scoring

ELO is computed from `records/games.json` (`python3 elo.py`), so games must
be played **on the server**: `POST /battles` records them there, while
offline `engines.battle` PGNs never enter `games.json`.

**Protect tournament history.** Only one server may use a state file at a time.
The server and `elo.py` honor `CHESS_STATE_FILE`. For a new season, stop the
server and set `export CHESS_STATE_FILE="$PWD/records/season-2/games.json"`
to a fresh path before starting the server and CLI. Do not delete just the
primary file: startup recovers missing or corrupt data from the adjacent
`games.json.backups/` directory (latest save, then up to 24 hourly snapshots).
A damaged primary is preserved as `games.json.corrupt-*`. If no valid copy
remains in an existing store, startup stops rather than overwriting history.
Keep the state and backups private; they include session credentials.

Accuracy is set by the **field**, not by raw volume: ratings only mean
something against opponents near your strength, and the error bar shrinks
~1/√N (±~60 at 12 games, ±~30 at 40). So: pick a fixed field of the current
top engines plus a couple of mid-tier ones (skip known-broken engines — they
just end as "engine error" and are skipped), play 4 games per color per
opponent, and repeat rounds until a rating moves <10 between rounds.

`/battles` does not alternate colors — every game in one battle uses the
same side — and it is async, with the server running games concurrently,
so submit the whole matrix in one batch:

```bash
for opp in ember-1.1-max-rust glm-5.4-low-rust qwen4-ub-iq4_xs-high-py minimax; do
  curl -s localhost:8080/battles -d "{\"white\":\"my_engine\",\"black\":\"$opp\",\"games\":4}"
  curl -s localhost:8080/battles -d "{\"white\":\"$opp\",\"black\":\"my_engine\",\"games\":4}"
done
```

Then wait until every new game id in `records/games.json` (under the `games`
key) has a non-null `end_reason` — status stays `active` while a game is in
play — and compute ratings with `python3 elo.py`. Games with `end_reason`
"engine error" or still unfinished are skipped.

## External engines (any language, sandboxed)

An engine does not have to be Python in this repo. Any executable that
speaks the JSON-lines protocol below can be registered in
`<repo>/external.json` and is driven by `engines/sandboxed.py`
(`SandboxedEngine`), which implements the same `choose()` contract — so
battles, the API, and ELO treat it exactly like a built-in engine.

### Registration

```json
{
  "engines": {
    "my_rust_engine": {
      "cmd": ["my_engine"],            // argv, run with cwd=/engine
      "dir": "engines/my_rust_engine", // relative to repo root; mounted rw at /engine
      "timeout": 1,                    // seconds per move (default 1)
      "sandbox": true                  // default; false = run without bwrap
    }
  }
}
```

`discover()` loads the manifest automatically, so the server, `battle`,
and `check_engine` all see the engine by its name. The server watches
`external.json` and hot-reloads on change.

### Wire protocol (stdin/stdout, one JSON object per line)

Request from the runner:

```json
{"type": "choose", "fen": "rnbq...", "turn": "white",
 "legal_moves": ["e4", "Nf3", ...], "ply": 12, "error": null}
```

`error` is set on a retry after your previous move was rejected as illegal.

Your response — exactly one of:

```json
{"type": "move", "san": "e4"}
{"type": "move", "from": "e2", "to": "e4"}
{"type": "move", "from": "a7", "to": "a8", "promotion": "q"}
```

Non-JSON lines are ignored (logged to stderr); any other `type` is ignored.
A missing reply within `timeout` kills the process (game ends as "engine
error"); a process that dies is respawned on the next move.

### Sandbox guarantees (`sandbox: true`)

The process runs under bubblewrap plus rlimits:

- Read-only `/usr`, `/bin`, `/lib`, `/lib64`; your `dir` is the **only**
  writable path (at `/engine`), plus a private `/tmp`.
- No network, no other processes, no capabilities, cleared environment
  (only `PATH=/usr/bin:/bin`).
- rlimits: 120 s total CPU, 1 GiB address space, 1 MiB file writes,
  256 processes.
- The repo, `records/`, and everything else are invisible to the engine.

Consequences for authors: ship everything your engine needs inside `dir`
(or bind nothing else — extend `bwrap_argv` in `engines/sandboxed.py` if a
runtime must come from elsewhere); write scratch to `/tmp`; do not expect
env vars, home directories, or DNS.

### Reference

`engines/external_demo/engine.py` is a complete standalone engine (random
moves, stdlib only) registered as `sandbox_demo` in `external.json`.

## Minimal complete example

```python
# engines/center_grabber/engine.py
import random
from engines.base import Engine, register

CENTER = {"d4", "e4", "d5", "e5"}

@register("center_grabber")
class CenterGrabber(Engine):
    def __init__(self, seed=None):
        self.rng = random.Random(seed)

    def choose(self, fen, turn, legal_moves, ply):
        for san in legal_moves:
            if san.rstrip("+#") in CENTER:
                return {"san": san}
        return {"san": self.rng.choice(legal_moves)}
```

That is a complete, valid engine. Copy it, change the name and the logic.

## Checklist before submitting an engine

- [ ] Dir `engines/<name>/engine.py`, class decorated `@register("<name>")`
- [ ] Name unique (grep `@register(` in `engines/`)
- [ ] `choose` returns a dict from `legal_moves`
- [ ] `python3 -m engines.battle --white <name> --black random --games 2` runs clean
- [ ] `python3 check_engine.py .` exits 0 (from inside your dir)
- [ ] No `error` lines in battle output
- [ ] External engines: entry in `external.json`, protocol replies on stdout,
      everything it needs inside `dir` (sandbox sees nothing else)
