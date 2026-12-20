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
| `season-3-finals` | Top eight from the completed Season 3 benchmark | 56–224 |
| `season-3-swiss` | Optional score-based pairings, one color-reversed opening per round | 180 in six rounds |

The benchmark gives each engine the same 120 games. Its standings use game
points (win 1, draw ½, loss 0), then Elo, then engine name. The finals field is
frozen at creation. Finals and Swiss rank by match points (one for winning a
pairing, half for tying), then Elo and name. Season 2 retains chronological Elo.
Do **not** combine championship or Swiss results with benchmark ratings.

Finals: all 28 pairs play a Sicilian twice, swapping colors. A sweep ends the
match. Otherwise play the Queen's Gambit both ways. At four games, a score of
2–2 or 2½–1½ triggers four more games, reversing colors from the King's Indian
and French. Each stage waits for all games of the previous stage. Failed blocks
prevent progression; investigate instead of advancing on an incomplete result.

Swiss: seeded tie-breaking within match score groups, nearest available opponent,
no rematches, one different low-scoring player gets a full-point bye each odd-field
round. `--rounds N` on first creation overrides the default (maximum floor(N/2)
for a field of N players). Subsequent invocations use the saved rounds. This is
a lightweight Swiss variant, not a FIDE pairing implementation.

The opening suite in `ts/formats.ts` uses canonical SAN. Each prescribed
ply goes through the same verifier and state updates as a played move, including
castling, en passant, repetition, halfmove clock, ply numbering and replay.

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
and can include unrelated historical games. `elo_95` is an exploratory 95%
percentile interval from seeded opponent-pair bootstrap resampling, retaining
color/opening blocks together and recalculating Elo in creation order. It is
not a formal probability of rank or independent-game uncertainty. Small fields,
partial results and adaptive stopping especially limit interpretation. Use
`--samples 0` to skip it.

## Safe retries and Season 2 recovery

`POST /battles` accepts optional `match_id` and `opening` (at most 16 SAN plies).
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
