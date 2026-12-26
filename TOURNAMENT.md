# Running the engine tournaments

The benchmark, championship and optional Swiss tournament use **separate**
`records/<event>/` folders. Neither the engines nor their time limits change.
The runner checks the TS server's `/tournament` event and filename before
submitting anything. One runner per event (advisory `manifest.lock`).

## Formats

| `--event` | Format | Games for 31 engines, excluding failed attempts |
|---|---|---:|
| `season-2` (default) | Original four games per color, standard position | 3,720 |
| `season-3` | All pairs, one game per color from each of standard and Italian | 1,860 |
| `season-4` | Qualified open field: five-round color-reversed Swiss, capped at 10 games per engine | 150 in five rounds |
| `season-3-finals` | Top eight from the completed Season 3 benchmark | 56–224 |
| `season-3-swiss` | Optional score-based pairings, one color-reversed opening per round | 180 in six rounds |

The benchmark gives each engine the same 120 games. Its standings use game
points (win 1, draw ½, loss 0), then Elo, then engine name. The finals field is
frozen at creation. Season 4 is an open, rating-ranked field: fresh manifests use
five Swiss rounds (at most ten games per engine), and late qualifiers receive a
bounded placement slate instead of a full round robin. Season 4 ranks by Glicko-2
rating with rating deviation (RD), breaking ties by lower RD and then name.
Finals and classic Swiss rank by match points (one for winning a pairing, half
for tying), then Elo and name. Season 2 retains chronological Elo. Do **not**
combine championship or Swiss results with benchmark ratings.

Finals: all 28 pairs play a Sicilian twice, swapping colors. A sweep ends the
match. Otherwise play the Queen's Gambit both ways. At four games, a score of
2–2 or 2½–1½ triggers four more games, reversing colors from the King's Indian
and French. Each stage waits for all games of the previous stage. Failed blocks
prevent progression; investigate instead of advancing on an incomplete result.

Swiss: seeded tie-breaking within match score groups, nearest available opponent,
no rematches, one different low-scoring player gets a full-point bye each odd-field
round. For `season-3-swiss`, `--rounds N` on first creation overrides the default
(maximum floor(N/2) for a field of N players). Fresh `season-4` fields use
`min(5, floor(N/2))` rounds, two color-reversed games per pairing, so no engine
exceeds ten games. Subsequent invocations use the saved rounds. This is a
lightweight Swiss variant, not a FIDE pairing implementation.

### Season 4 ten-game cap

In a fresh Season 4 field, the five Swiss rounds give every engine at most ten
games total. A late qualifier added before the event finishes joins the remaining
Swiss rounds. Once those rounds are complete (or in the inherited Season 4
all-pairs manifest), each newly qualified engine instead receives a ten-game
placement slate: each of five anchors spread across the field's current Glicko-2
ratings (top, lower quartile, median, upper quartile, bottom) plays the entrant
with both colors, alternating standard and Italian openings. The entrant has
five games with each color. Existing completed history is retained, and Season 4
rankings use Glicko-2 so 10-game placement entrants are comparable with the legacy
full-field records while their uncertainty is explicit. The live leaderboard and
`--report` both use Glicko-2 for these capped Season 4 manifests. Failed blocks
still prevent Swiss progression.

Glicko-2 starts players at 1500 with RD 350 and volatility 0.06 (`tau` 0.5).
Season 4 placement games are batched into rating periods from manifest rounds:
a fresh Swiss round processes its two color-reversed games together, and a late
placement slate is processed as one period. In inherited all-pairs manifests,
legacy rounds 1–2 retain chronological single-game periods while later placement
rounds are batched; games without a manifest period also remain single-game
periods. Players within a period use their pre-period ratings and receive one
combined update. Rating rows expose `rd`, `volatility` and `rating_95`, the
interval `rating ± 1.96 × RD`; the leaderboard shows `rating ± RD` and the
interval in the cell tooltip. A new placement entrant begins at 1500 with RD 350,
and its RD contracts as it plays. Ten games can still leave substantial
uncertainty, so the placement result is an estimate with uncertainty rather than
a guaranteed ±100 rating. Legacy Season 4 manifests without `placement_games`
keep their original points-first ordering.

The opening suite in `ts/formats.ts` uses canonical SAN. Each prescribed
ply goes through the same verifier and state updates as a played move, including
castling, en passant, repetition, halfmove clock, ply numbering and replay.

## Engine registry and inactive engines

Each event can keep a registry at `records/<event>/registry.json`. It records
whether an engine is `active`, `retired` (stopped for performance or other
organizer reasons) or `rejected` (invalid or duplicate entry). Engines missing
from the registry default to `active`, so older stores keep working without a
migration. The registry is organizer-controlled state separate from game history:
inactive engines remain listed with their fingerprint, reason, append-only status
history and last rating snapshot, but are excluded from active ratings, Swiss and
placement scheduling, `--report`/`--status` progress, `/health` remaining counts,
`/engines`, and new `/battles` submissions. Games already finished or in flight
are not deleted or rewritten. The benchmark anchors are ordinary active engines;
retire one only deliberately.

Check or initialize the registry without changing counts or statuses:

```sh
node ts/registry.ts init records/season-4
node ts/registry.ts show records/season-4
node ts/registry.ts set records/season-4 ENGINE retired "reason text"
node ts/registry.ts set records/season-4 ENGINE active
```

`init` creates missing active entries from the manifest and submission metadata
and never overwrites an existing status or history. The `--follow` runner also
initializes missing manifest entries when it starts. `set` accepts `active`,
`retired` or `rejected`; the same operation is available through
`POST /engines/{name}/status` with `{"status":"retired","reason":"..."}` (reason
up to 500 characters). A status change applies on the next server request and
next runner scheduling loop, without resetting ratings or regenerating the
manifest. In-flight batches already accepted by the server may still finish.

Each submission records two SHA-256 fingerprints. `config_fingerprint` hashes
the model, vendor, thinking effort, language and prompt hash, deliberately
excluding the engine name, so renaming does not create a new identity.
`submission_fingerprint` also includes the built file hashes. A new launcher
build whose configuration matches a `retired` or `rejected` engine (under the
same or a different name) is refused before reserving a name or spending model
turns. Change the model, vendor, effort, language or prompt to get a distinct
configuration, or explicitly pass `--allow-retired`, for example:

```sh
./contestant.py strata-glimmer/unbound high glimmer-retry-go --allow-retired
```

The flag applies only to that launch, is not saved in submission metadata, and
does not change the old engine's record. `--resume` audits never use it; they
continue the original build.

On the current-session leaderboard, the **Status** filter defaults to
**Active**; choose **Non-active** to inspect retired/rejected engines with
their last rating snapshot and no rank, or **All** to see both. Every current
session row has a **Retire** button (with confirmation) next to active engines
and an **Activate** button next to inactive ones. Archived sessions remain
read-only and show active engines only. `/elo` keeps active rows in `ratings`
and returns inactive engines separately in `inactive`; posting to
`/engines/{name}/status` returns the updated record and its `history`.

## Season 4 mandatory qualification

Start the clean room once (Linux, Node 26, Python 3, Bubblewrap, flock, Pi CLI
with an authenticated model). In separate terminals from the project root:

```sh
mkdir -p records/season-4/{entries,passes,submissions}
CHESS_STATE_FILE="$PWD/records/season-4/games.json" CHESS_MAX_CONCURRENT_GAMES=2 node ts/server.ts 8180
```

```sh
CHESS_BASE=http://127.0.0.1:8180 node ts/tournament.ts --event season-4 --follow
```

To create and enter a fresh engine (model, thinking level, unique engine name):

```sh
./contestant.py strata-glimmer/glimmer-1.5 high glimmer-high-go
```

Names ending in `-c`, `-cpp`, `-go`, `-rust`, `-java`, `-py`, `-ts`, `-js`, `-blood` or `-mbt`
select a language; otherwise the agent chooses. Pi may clamp thinking levels to
provider support. Use `provider/model`:

- `claude-bridge/...` needs the `pi-claude-bridge` Pi package installed. The launcher
  loads it with `-e`, writes `claude-bridge.json` with `systemPromptPreset: false`
  (the shared prompt only, no Claude Code system prompt) and `autoMemoryEnabled: false`.
- `openai-codex/...` needs `pi-codex-native` and loads it the same way.
- `anthropic/...` and `openai/...` API-key models are built into Pi.

Choosing a vendor explicitly. Either form names the vendor:

```sh
./contestant.py zai/glm-5.3-flash high glm-flash-zai-high-go
./contestant.py glm-5.3-flash high glm-flash-zai-high-go --vendor zai
```

A bare name is accepted only when exactly one vendor lists it. Otherwise the launcher
prints the candidates and refuses, for example for `glm-5.3-flash`: `opencode, zai`.
With `--vendor`, the model argument is the full ID as Pi lists it (for example
`--vendor openrouter z-ai/glm-5.3-flash:batch`). The selection method is recorded in the
audit.

Same model name, different vendor: `glm-5.3-flash` exists as `zai/glm-5.3-flash` and
`opencode/glm-5.3-flash` (different hosts). Pi's `--model` matching is fuzzy:
`--provider zai --model glm-5.3-flas` resolves to `glm-5.3-flash`. The launcher therefore
asks Pi which model it would run (RPC `get_state`, no prompt, no tokens) and refuses
unless provider and model ID match exactly. Every assistant answer in the session log must
also carry that provider and model, or the turn is rejected before any command runs. The
audit records provider, model ID, API and base URL. Use the full ID with `/` or `:` as
shown, e.g. `openrouter/z-ai/glm-5.3-flash:batch`.

For all contestants, the launcher accepts the exact three-line suffix
`</atem:parameter>`, `</atem:invoke>`, `</atem:function_calls>` in place of the
closing Markdown fence on a single Bash or sh block. It strips only that suffix;
extra fences, other ATEM tags, or surrounding prose invalidate this fallback.
The same sandbox and turn budget apply.

Before launching contestants on a fresh checkout, install Ruff on PATH, Rust's Clippy component,
and `npm ci --prefix tools/ts-check --ignore-scripts` for Pyright, tsc and Node typings. These
additional tools are mounted read-only during builds, not games. The prompt recommends diagnostics
for each language; running them is not a qualification gate.

For `-blood` engines, also install the Blood toolchain from
https://github.com/anomalyco/blood so `blood` is on PATH (Clang 16+ is used by the compiler), with
the toolchain directory keeping its sibling `std-store`. The launcher refuses to start a `-blood`
build without `blood` on PATH. For `-blood` builds the launcher also loads the Blood skill in Pi
explicitly with `--skill tools/blood-skill` (Pi runs with `--no-skills` discovery disabled).
During builds the sandbox mounts that toolchain directory read-only
at `/blood` (linking `/tools/blood`) and the skill documentation in `tools/blood-skill` at
`/skills/blood`; Blood's cache goes to the sandbox's writable `$HOME/.cache`, and neither the
toolchain nor the docs are present during games. A Blood submission's executable `./engine` must
be the compiled binary (`blood build -o engine`), and any `.blood` store directory left in
`/engine` fails the submission check like other caches. A complete minimal Blood engine is in
[README.md](README.md#blood-engine-example).

For `-mbt` engines, install the MoonBit toolchain from
https://www.moonbitlang.com/download/ so `moon` is on PATH (`curl -fsSL
https://cli.moonbitlang.com/install/unix.sh | bash` installs it into `~/.moon/bin`).
The launcher refuses to start a `-mbt` build without `moon` on PATH. For `-mbt`
builds the launcher loads the vendored MoonBit skills in Pi explicitly with
`--skill tools/moonbit-skills/moonbit-orientation` and
`--skill tools/moonbit-skills/moonbit-agent-guide` (Pi runs with `--no-skills`
discovery disabled). During builds the sandbox mounts the MoonBit toolchain
read-only at `/moon` (`MOON_HOME=/moon`) and the skill documentation at
`/skills/moonbit-skills`; neither the toolchain nor the docs are present during
games. A MoonBit submission's executable `./engine` must be the compiled native
ELF binary (`moon build --target native --release --strip`, then copy
`_build/native/release/build/<module-name>.exe` to `./engine`), and `_build`,
`.mooncakes` and `.repos` directories left in `/engine` fail the submission check
like other caches. A complete minimal MoonBit engine is in
[README.md](README.md#moonbit-engine-example).

The launcher records advisory diagnostics after a qualification pass. Organizers can also run
`python3 tools/season4-diagnostics.py [NAME ...]` (default: all registered engines) for JSONL.
Each engine gets 12 fresh sandbox probes: three distinct first moves and an exact repeat per
position, covering the opening and two constructed mate-in-one positions. `first` counts first-list
choices out of 12, `mates` counts immediate mates out of 8, `changed` counts inconsistent repeats
out of 3. Timings include startup; compare them with qualification timings before drawing conclusions.
Results are private, never sent to the model and never affect eligibility, ratings or recovery turns.

All models may also use the audited Qwen single-call Bash or exact QUALIFY wrapper.
The Bash wrapper must include the parameter prefix. Nested calls and extra text are rejected.
Five consecutive unrecognized replies stop the build early, except at the existing turn
40 and 50 boundaries where normal submission and limit handling take precedence.

`QUALIFY` may appear alone or as the final standalone line after prose, without
fenced code. `--resume` recognizes previously missed verified final submissions
and starts qualification without spending another development turn.

Contestants must prepare the executable, source and provenance by turn 10. Missing items
trigger a warning on turn 11, not disqualification. Turns 30, 35, 38 and 40 include a fresh
packaging check and deadline reminder without consuming additional turns.

After turn 40, a workspace passing submission validation (including executable
`./engine`, source and nonempty `PROVENANCE.md`) automatically enters qualification
unless that turn already requested it. For previously exhausted builds, use
`./contestant.py --resume AUDIT_DIR` to submit the retained workspace without
another development turn. A failed automatic qualification uses the same recovery rules.

**Recovery policy:** 40 development turns, then one allowance of 10 additional turns
only after an actual failed server qualification. Validation errors alone do not count.
Turns 41–50 allow only correctness, reliability and timeout repairs; no tuning,
strength improvements or new features. Record repairs in `PROVENANCE.md` for organizer
review. QUALIFY consumes a turn and repeats the full check. New launches continue
automatically. For older exhausted builds use `./contestant.py --resume AUDIT_DIR`;
use the latest audit after any interruption. Qualified entries are never reopened.

Provider state (Codex logs, bridge session state) is copied to
`audit/<name>/<run-id>/provider/`. Claude Code keeps its own transcripts under
`~/.claude/projects/` on the host, outside the audit folder. Each build (harness `session-v1`)
uses one Pi session file, which Pi itself extends turn by turn, so the launcher sends only
the new turn header and the previous result. Pi runs without tools or persistent agent
memory and never opens another build's session. Builds made before this change use harness
`replay-v1`: a fresh session per turn, with the history replayed as text. On `--resume`,
the launcher automatically migrates these builds to `session-v1`, sending the saved
replay context once without resetting the turn budget. The organizer
retains a private audit directory at `records/season-4/audit/<name>/<run-id>/`, printed at
launch. It contains `prompt.md`, the Pi session under `session/`, `output-*.log` for
combined sandbox stdout/stderr, and `events.jsonl` for requests, replies,
commands, qualification results, file hashes and timestamps. The submission's
`audit_run` links to that directory. Logs survive failed attempts and workspace
cleanup; never mount them in the contestant sandbox or publish them. Missing
Pi session logs stop execution before the model's action is run. Pi itself
can contact the inference provider. Model-generated commands execute only in a
fresh network namespace with a private workspace, no credentials or repository.
The fixed prompt is `tools/season4-prompt.md`. Build and runtime environments
are in `tools/season4-sandbox`. The organizer, not the model, handles QUALIFY.
Use a dedicated host for untrusted code; namespace isolation is not a VM,
resource quota, or automatic proof of original authorship. Check provenance.

The launcher invokes `node ts/server.ts --qualify-entry NAME` locally, using
the tournament workers and verifier without writing rated games. It runs 10 games each against random, greedy and minimax,
5 per color and 5 per opening per opponent. The two randomized references use
fixed seeds. No win threshold. A single illegal move, crash, protocol failure or
move exceeding 1 second (including first-turn startup) stops qualification.
Reference failures block certification without blaming the contestant. Exit 0
means 30 completed games; rerun the full check after a failure or build change.
Only share diagnostic summaries with contestants, not logs or reference code.

Several contestants can build at once: their Pi turns and sandbox steps run in parallel,
and each name is reserved while its build runs. Qualifications run in lanes, pinned to
CPUs so no other engine competes with a timed candidate: lane `i` uses CPUs `2i` (candidate
alone) and `2i+1` (driver and reference engines). Sandbox builds are pinned to the CPUs
after the lanes. `CHESS_QUAL_LANES` sets the lane count (default 6, which uses CPUs 0-11;
builds get 12-19). A waiting build prints that it is queued. Pinning does not isolate the
host from other programs, such as the local model server, so check each report's `max_ms`.

Only fresh `records/season-4/entries/` builds with matching `passes/` receipts
can play. Keep records organizer-controlled. Legacy `--qualify` results do not
admit old entrants. `--follow` waits with zero entrants, displays one at 1500,
and schedules each newly passed build against all existing opponents without
resetting old games. Restart with the same commands to resume. Do not replace a
live build. `node ts/tournament.ts --event season-4 --status` checks progress.

## Launch

Inspect the plan without writing files or starting games:

```sh
node ts/tournament.ts --event season-3 --plan
node ts/tournament.ts --event season-3-swiss --plan
```

Start the server on an unused **pair** of ports. Set the same event on the
runner. For example, in separate terminals:

```sh
event=season-3
mkdir -p "records/$event"
CHESS_STATE_FILE="$PWD/records/$event/games.json" CHESS_MAX_CONCURRENT_GAMES=8 \
  node ts/server.ts 8090
```

```sh
CHESS_BASE=http://localhost:8090 node ts/tournament.ts --event season-3
node ts/tournament.ts --event season-3 --status
node ts/tournament.ts --event season-3 --report --samples 500
```

Repeat with `season-3-finals` **after** the benchmark completes. Do not run
multiple resource-intensive events at once on a shared host. `/health` reports
running games, queue length and limit. A pending snapshot can lag the server
by about three seconds. Use SIGTERM for graceful shutdown.

`--report` scores only scheduled, valid games. `/elo` is the server-wide view
and can include unrelated historical games; the endpoint name is retained for
compatibility. Current sessions with a manifest and registry exclude inactive
engines from active ratings and list them under `inactive`; archived sessions
return their original rating table unchanged. `/health` ignores tasks touching
inactive engines, and `/engines` lists active engines only. Season 4 stores and
archives return Glicko-2 rows with `rd`, `volatility` and `rating_95`. Earlier seasons return standard Elo rows, and
`elo_95` (when requested in reports) is an exploratory 95% percentile interval
from seeded opponent-pair bootstrap resampling, retaining color/opening blocks
together and recalculating Elo in creation order. It is not a formal probability
of rank or independent-game uncertainty. Small fields, partial results and
adaptive stopping especially limit interpretation. Use `--samples 0` to skip the
Elo bootstrap; Season 4 Glicko rows always use their RD-derived `rating_95`.

## Safe retries and Season 2 recovery

`POST /battles` rejects retired or rejected engines with HTTP 409
`engine_inactive`. It accepts optional `match_id` and `opening` (at most 16 SAN plies).
A repeat of the same request returns the same IDs with HTTP 200; changed sides,
opening, count or a partially deleted batch returns 409. The runner checkpoints
IDs after each accepted batch. Lost responses and lagging snapshots use the same
key; actual engine failures use a new attempt, at most two retries. New work and
retries share an eight-game scheduling budget. The server independently limits
running games. Existing ad hoc requests without `match_id` still create games.

For the legacy missing-ID incident, stop the old runner **before** changing its
manifest. Verify the server is idle. Keep the backed-up `latest.json` from before
any further writes; it is evidence that the missing IDs never played a ply.
Preview is read-only unless `--preview <unused-output-file>` is provided:

```sh
snapshot=records/season-2/games.json.backups/roadmap-preflight/latest.json
node ts/tournament.ts --reconcile "$snapshot"
# Only after checking the preview and stopping the old runner:
node ts/tournament.ts --reconcile "$snapshot" --commit
node ts/tournament.ts --status
```

Commit backs up the existing manifest. It retains played results and error IDs,
records discarded zero-ply IDs and adopted IDs under `recovery`, and adopts only
unclaimed same-season, same-color, standard-position results in chronological
order up to the original quota. No selection by winner. Unknown or partially
played missing IDs require manual review. This changes **only the manifest**;
never replace the current store wholesale with the old backup. Restart the
updated TS server with the Season 2 store and resume `node ts/tournament.ts`
against it. The unplayed balance stays within its original retry attempt.

`node ts/report.ts` checks Season 2 scheduling and compares store-wide Elo with the live API. `node ts/report.ts --markdown` prints manifest-only tables.

Tests: `node --test ts/*.test.ts`. The runner uses the same Linux advisory lock and manifest format as earlier deployments. Existing schedules are not reshuffled. Seeded sampling and newly generated schedules use the TypeScript random generator, so bootstrap intervals and fresh pair order can differ from older runs.
