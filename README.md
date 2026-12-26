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

## Blood engine example

A complete minimal Blood engine for the tournament JSON-lines protocol. In a
contestant workspace (`/engine`), save these as `package.blood` and `main.blood`:

```blood
// package.blood
Package {
    name: "blood_center"
    version: "0.1.0"
    entry: "blood_center.main"
}
```

```blood
// main.blood
namespace blood_center

/// Prefer an opening center move; otherwise play the first legal move.
pub fn best_move(moves: [str]) -> Option<str> {
    for preferred in ["e4", "d4", "Nf3", "c4"] {
        for san in moves {
            if san == preferred {
                return .Some(san.clone())
            }
        }
    }
    if moves.is_empty() {
        .None
    } else {
        .Some(moves[0].clone())
    }
}

/// Read `legal_moves` from one protocol request line using the std JSON cursor.
pub fn parse_moves(line: str) -> Vec<str> fails { std.json.Bad } {
    let root = std.json.Cursor.new(line)
    let array = root.field("legal_moves")?
    let moves = Vec.new<str>()
    let cursor = array
    while true {
        let next = std.json.Cursor.next_elem(mut cursor)?
        if next is .Some(elem) {
            moves.push(elem.as_str()?)
        } else {
            break
        }
    }
    moves
}

/// Missing or malformed `legal_moves` yields no move instead of failing the process.
pub fn respond(line: str) -> Option<str> {
    let moves = try { parse_moves(line)? } catch { std.json.Bad { .. } => Vec.new<str>() }
    if best_move(moves) is .Some(mv) {
        .Some("{\"type\":\"move\",\"san\":\"$mv\"}\n")
    } else {
        .None
    }
}

pub fn main() -> u8 needs { std.sys.Stdio } {
    try {
        let line = std.bytes.Bytes.new()
        while true {
            let chunk = std.bytes.Bytes.new()
            let n = std.sys.Stdio.read_in(mut chunk)?
            if n == 0 { break }
            let view = chunk.view_of()
            for i in 0..view.len() {
                if view[i] == '\n' {
                    let text = std.text.from_utf8_slice(line.view_of())?
                    if respond(text) is .Some(out) {
                        std.sys.Stdio.write_out(out)?
                    }
                    line.clear()
                } else {
                    line.push_byte(view[i])
                }
            }
        }
        0
    } catch {
        std.sys.IoError { .. } => 1,
        std.Malformed { .. } => 1,
    }
}

test "prefers a center move" {
    assert best_move(["Nf3", "e4", "d4"]) == .Some("e4")
}

test "falls back to the first legal move" {
    assert best_move(["a3", "h3"]) == .Some("a3")
}

test "empty legal moves" {
    assert best_move([]) == .None
}

test "responds to a choose request" {
    let request = "{\"type\":\"choose\",\"fen\":\"x\",\"turn\":\"white\",\"legal_moves\":[\"Nf3\",\"e4\"],\"ply\":0,\"error\":null}"
    assert respond(request) == .Some("{\"type\":\"move\",\"san\":\"e4\"}\n")
}

test "ignores a request without legal moves" {
    assert respond("{\"type\":\"choose\"}") == .None
}

test "ignores malformed input" {
    assert respond("not json") == .None
}
```

Check, test, lint and build it in the Blood build sandbox:

```sh
blood check
blood test
blood lint
blood build -o engine
```

It answers a `choose` request with `{"type":"move","san":"e4"}` for the
position above and falls back to the first supplied legal move. A Season 4
submission also needs a nonempty `PROVENANCE.md` and a name ending in `-blood`
(see [TOURNAMENT.md](TOURNAMENT.md#season-4-mandatory-qualification) for
toolchain setup and launching a contestant). Games run read-only without
`blood`, so `./engine` must be the compiled binary.

## MoonBit engine example

A complete minimal MoonBit engine for the tournament JSON-lines protocol. In a
contestant workspace (`/engine`), save these as `moon.mod`, `moon.pkg` and
`main.mbt`:

```moonbit
// moon.mod
name = "tournament/mbt_center"

version = "0.1.0"

preferred_target = "native"
```

```moonbit
// moon.pkg
import {
  "moonbitlang/core/async",
  "moonbitlang/core/async/stdio",
}

pkgtype(kind: "executable")

options(
  "allow-experimental-packages": true,
)
```

```moonbit
// main.mbt
///|
/// Prefer an opening center move; otherwise play the first legal move.
fn best_move(line : String) -> String? {
  let needle = "\"legal_moves\":[\""
  guard line.find(needle) is Some(start) else { return None }
  let rest = line.exact_view(start=start + needle.length())
  guard rest.find("\"") is Some(first_end) else { return None }
  let first = rest.exact_view(end=first_end).to_owned()
  guard rest.find("]") is Some(close) else { return None }
  let moves = rest.exact_view(end=close)
  for preferred in ["e4", "d4", "Nf3", "c4"] {
    if first == preferred || moves.contains("\"\{preferred}\"") {
      return Some(preferred)
    }
  }
  Some(first)
}

///|
fn respond(line : String) -> String? {
  if best_move(line) is Some(mv) {
    Some("{\"type\":\"move\",\"san\":\"\{mv}\"}\n")
  } else {
    None
  }
}

///|
async fn run() -> Unit {
  while @stdio.stdin.text.read_line() is Some(line) {
    if respond(line) is Some(out) {
      @stdio.stdout.text.write(out)
    }
  }
}

///|
fn main {
  @async.with_task_group(group => group.spawn_bg(run))
}

///|
test "prefers a center move" {
  assert_eq(best_move("{\"legal_moves\":[\"e4\",\"Nf3\",\"d4\"]}"), Some("e4"))
}

///|
test "falls back to the first legal move" {
  assert_eq(best_move("{\"legal_moves\":[\"a3\",\"h3\"]}"), Some("a3"))
}

///|
test "responds to a choose request" {
  let request = "{\"type\":\"choose\",\"fen\":\"x\",\"turn\":\"white\",\"legal_moves\":[\"Nf3\",\"e4\"],\"ply\":0,\"error\":null}"
  assert_eq(respond(request), Some("{\"type\":\"move\",\"san\":\"e4\"}\n"))
}

///|
test "ignores malformed input" {
  assert_eq(best_move("not json"), None)
}
```

Format, check, test and build it in the MoonBit build sandbox:

```sh
moon fmt
moon check --target native --deny-warn
moon test --target native
moon build --target native --release --strip
cp _build/native/release/build/mbt_center.exe engine
rm -rf _build .mooncakes .repos
```

It answers a `choose` request with `{"type":"move","san":"e4"}` for the
position above and falls back to the first supplied legal move. A Season 4
submission also needs a nonempty `PROVENANCE.md` and a name ending in `-mbt`
(see [TOURNAMENT.md](TOURNAMENT.md#season-4-mandatory-qualification) for
toolchain setup and launching a contestant). Games run read-only without
`moon`, so `./engine` must be the compiled native binary copied from the build
directory, with `_build`, `.mooncakes` and `.repos` removed.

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
