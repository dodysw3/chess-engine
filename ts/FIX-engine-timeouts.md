# Fix: false "engine error" timeouts in `ts/server.ts`

Audience: the agent that maintains the TypeScript server (`ts/server.ts`).
Status: **implemented** in `ts/server.ts` and `watch.html`. Restart the server
for the changes to take effect. Run `node --test ts/server.test.ts` to verify
queued replies, genuine timeouts, WebSocket updates and shutdown persistence.

## Watch feed (implemented follow-up)

To avoid downloading an entire season, the TS watch page now consumes
`{cursor, reset?, games}` on both WebSocket and `GET /watch/updates`.
The first frame (`reset: true`) contains only active positions and their
space-separated SAN `notation`, without per-move board positions. Subsequent
frames include new moves in `append`, terminal results, and `{id, deleted: true}`
for deletions. Clients resume either transport with `?since=<cursor>`; after
30 batches or a restart the server sends a fresh active-only snapshot. Ignore
already applied plies when a snapshot overlaps a pending update.

`GET /watch/history?page=0&limit=10` returns `{page, total, games}` with the
newest finished games first. Both the total and pages exclude active games
(including positions in check). Pages are zero-based, with up to 100 entries.
Replay uses `GET /games/:id`. The full `/games` endpoint and state file remain
compatible. The TypeScript server is now the only server.

The sections below are historical. For current scheduler and ratings commands,
see [TOURNAMENT.md](../TOURNAMENT.md) and [README.md](../README.md).

## Symptom

In season 2 (`CHESS_STATE_FILE=records/season-2/games.json`, run by
`tournament.py` against `node ts/server.ts 8080 --no-reload`), almost every game
involving an engine that thinks close to its 1 s limit ends with
`end_reason: "engine error"`, usually within the first few plies:

| Engine | Games | Errors on its own move |
|---|---|---|
| claude-opus-5.5-med-rust | 1608 | 1396 |
| claude-opus-5.5-med-ts | 1608 | 1368 |
| glm-5.4-low-c / -java / -go / -ts / -rust | ~950 each | ~700–760 each |
| ember-1.1-max-rust | 884 | 605 |
| gpt-6.3-astra-low-*, most qwen4-* (fast repliers) | hundreds | **0** |

The engines are not the cause. Run directly under the same bwrap sandbox on the
same loaded machine (load average ~11), claude-opus-5.5-med-ts answers every
request in 300–720 ms. Fast engines survive and slow-thinking engines die, which
points at the server's timer, not the engines.

These games are skipped by Elo, so this season's ratings for every affected
engine are based only on the few games that survived.

## Root cause: `save()` blocks the event loop and the move timer fires first

1. **`save()` (line ~39) serializes and writes the entire state synchronously:**
   ```ts
   const payload = JSON.stringify({ games: GAMES, tokens: TOKENS }); // 44.6 MB, ~150–200 ms
   writeFileSync(tmp, payload); renameSync(tmp, STATE);
   writeFileSync(STATE + ".backups/latest.json", payload);           // 2 writes, ~60–100 ms
   broadcast(payload);                                               // 44 MB to every ws client
   ```
   Measured on the live 44.6 MB `games.json` (11,380 games): stringify takes
   141–195 ms and the two writes take 58–107 ms, so **each call blocks the loop
   for ~200–300 ms**, plus the websocket send.

2. **`save()` runs very often.** In `playGame` (line ~185) it runs every 4 plies
   of every game (`g.plies % 4 === 0`), at every game end, on every engine
   error, and in `newGame` for every game created by `POST /battles`. The
   tournament keeps about 16 games in flight (`CONC=4` matchups × 4 games), so
   that is several saves per second. The server process was observed at **83%
   CPU on its main thread**.

3. **The per-move timeout in `extEngine().choose` (line ~110) is a plain
   `setTimeout(..., timeout*1000)` that kills the engine:**
   ```ts
   const to = setTimeout(() => { p.kill(); rej(new Error(name + ": no move within " + timeout + "s")); }, timeout * 1000);
   ```
   The engine writes its reply to the pipe in time, but the server is stuck
   inside `save()` and cannot read it. When the loop is free again, Node runs
   expired **timers before the poll phase** that would deliver the `data`
   event. The timeout callback therefore wins: the engine is killed, the move is
   lost, and `playGame` records `"engine error"`.

   An engine replying in 100 ms almost never straddles a stall. An engine
   replying in 700–800 ms nearly always does.

4. **It gets worse over time.** Every error calls `save()`, `tournament.py`
   resubmits the missing games (more `newGame` → `save()`), and the state file
   keeps growing, so each save takes longer.

### Related bugs in the same code path

- **Credentials leak to the websocket:** `broadcast(payload)` sends
  `{games, tokens}`, including `TOKENS` (session credentials that ENGINES.md
  says to keep private), to every connected `/watch` client.
- **The watch page breaks:** `watch.html` `render(games)` iterates an array of
  `gameView` objects. The initial ws frame is correct
  (`Object.keys(GAMES).map(gameView)`), but every later broadcast is the raw
  `{games, tokens}` object, so the page breaks after the first update.
- **No diagnostics:** `playGame` catches the timeout and records "engine error"
  without logging which engine timed out or why. That is why this was invisible
  in `server-ts.log`.

## Required fixes

Make all three; fix 1 and fix 2 are each necessary.

### Fix 1: stop blocking the loop on every save

Replace the synchronous save-on-every-change with "mark dirty, then flush in the
background":

```ts
let dirty = false, flushing = false;
function save() { dirty = true; }                 // keep every existing call site unchanged

async function flush() {
  if (!dirty || flushing) return;
  flushing = true; dirty = false;
  try {
    const payload = JSON.stringify({ games: GAMES, tokens: TOKENS }); // still sync; now at most once per interval
    const tmp = STATE + ".tmp" + process.pid;
    await fs.promises.writeFile(tmp, payload);
    await fs.promises.rename(tmp, STATE);
    await fs.promises.mkdir(STATE + ".backups", { recursive: true });
    await fs.promises.copyFile(STATE, STATE + ".backups/latest.json");
  } catch (e) { dirty = true; console.error("save failed", e); }
  finally { flushing = false; }
}
setInterval(flush, 3000);

function flushSync() { /* the old synchronous body, without broadcast */ }
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { flushSync(); process.exit(0); });
process.on("exit", () => { if (dirty) flushSync(); });
```

Notes:
- Keep the on-disk format exactly the same (`{games, tokens}`). `tournament.py`,
  `elo.py`, `game_store.py` and the backup/recovery logic all read it.
- `tournament.py` polls `games.json` to detect finished games, so up to ~3 s of
  extra latency is fine. Do not save more often than every ~2 s.
- Optional longer-term improvement: stringify only changed games, or keep
  finished games in a separate file, so a save no longer costs O(all games
  ever).

### Fix 2: never time out a reply that has already arrived

Even with fix 1, a ~200 ms stringify still happens every few seconds. Give the
poll phase a chance to deliver pending stdout before declaring a timeout:

```ts
let settled = false;
const to = setTimeout(() => {
  // A reply may already be sitting in the pipe while the loop was blocked.
  // setImmediate runs after the poll phase, which delivers pending 'data'.
  setImmediate(() => {
    if (settled) return;
    settled = true;
    p.stdout.removeAllListeners("data");
    p.kill();
    console.error(`[timeout] ${name} ply=${ply} no move within ${timeout}s`);
    rej(new Error(name + ": no move within " + timeout + "s"));
  });
}, timeout * 1000);
// in the data handler, on a valid move:
//   if (settled) return; settled = true; clearTimeout(to); p.stdout.removeAllListeners("data"); res(m);
```

Trade-off: an engine whose reply arrived during a stall is accepted even if
wall time slightly exceeded 1 s. This is intended, because the delay is the
server's fault, not the engine's.

Also log every engine error in `playGame`'s catch (engine name, game id, ply,
error message) to stderr.

### Fix 3: websocket broadcast

- Never send `TOKENS`.
- Send what `watch.html` expects, an array of `gameView` objects, and only for
  games that changed. For example, collect changed game ids in a `Set` and, at
  most once per second, broadcast `JSON.stringify(ids.map(gameView))`. Check that
  `render()` merges partial updates; if it replaces the whole list, send all
  active games plus recently finished ones, not all 11k.
- Do not broadcast from inside `save()`.

## How to verify

1. **Unit-level timing:** add a temporary log of how long each `flush()` takes
   and of event-loop lag, e.g. `perf_hooks.monitorEventLoopDelay()`. p99 lag
   should stay well under 300 ms with 16 concurrent games.
2. **Regression test:** use a fresh state file (do not reuse season-2) and copy
   the current 44.6 MB `records/season-2/games.json` into it so the file is
   realistically large. Start the server, then submit 4 × 4-game battles
   between slow engines, e.g. `claude-opus-5.5-med-ts` vs `glm-5.4-low-c` and
   `claude-opus-5.5-med-rust` vs `glm-5.4-low-java`, both colours.
   - Before the fix: most games end in "engine error" within a few plies.
   - After the fix: **zero** "engine error" results for these engines (barring
     real crashes, which now show up in the log).
3. **Engine sanity check:** run the engine outside the server, e.g.
   `python3 -m engines.battle --white claude-opus-5.5-med-ts --black glm-5.4-low-c --games 2 --no-record`,
   and confirm it completes without errors. It does today.
4. The on-disk `games.json` stays loadable by `elo.py`
   (`CHESS_STATE_FILE=... python3 elo.py`) and by a server restart.

## Operational notes

- A tournament (`tournament.py`, log `records/season-2/run15.log`) and the
  server (pid in `records/season-2/games.json.lock`) were running when this was
  written. Ask the user before stopping them. Only one server may use a state
  file at a time (enforced by the `.lock` file). Stop it with SIGTERM/SIGINT
  only after fix 1's `flushSync` handler exists; with the current code, a stop
  loses at most the last ~3 plies of in-progress games, which resume on
  restart.
- After deploying: the existing "engine error" games are already skipped by
  Elo. `tournament.py` has `MAX_RETRIES = 2`, so many slow-engine matchups are
  probably marked "failed" in `records/season-2/manifest.json` and need to be
  requeued (reset their retry count) or rerun in a fresh run for this season's
  results to be valid.
- Do not "fix" this by lowering engine time budgets or raising `timeout` in
  `external.json`. That hides the server bug and penalises the strongest
  engines.
