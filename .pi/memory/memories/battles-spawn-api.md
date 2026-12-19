---
name: battles-spawn-api
description: "GET /engines lists engines via engines.base.discover(); POST /battles {white,black,games 1-8,depth} spawns concurrent server-side games; POST /games is human-only."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

Games can be spawned from the web UI: `GET /engines` returns the engine list from the registry (`engines.base.discover()`), and `POST /battles` with `{white, black, games (1-8), depth}` spawns that many concurrent games on the server, each played to completion in threads by the two engines, players named after the engines. The UI spawn bar (engine pickers + games count + spawn button) sits above the grid on `/watch`.

Endpoint distinction: `POST /games` creates a **human-play** game (session token per color, no engine thread) — it will never move on its own. Engine-vs-engine games must go through `POST /battles`; polling a `/games` game waiting for engine moves will hang forever.

Color caveat (observed 2026-12-18): a /battles spawn did NOT alternate colors — all 16 games kept the same engine as white, slightly inflating its score. Don't assume color balance from /battles; alternate manually or fix if ELO accuracy matters. Also: games live under `d['games']` in records/games.json, not at the top level (pollers must read that key).

**Why:** Keeps spawned games flowing through the server (per the rule that games must go through server.py to appear in the UI) and lets multiple engine-vs-engine matchups run concurrently. The /games-vs-/battles split was a real gotcha: a same-name engine "game" created via /games sat idle and looked like a stuck server.

**How to apply:** When adding engines or changing the battle flow, register them so `discover()` picks them up; keep spawn concurrency within the 1-8 cap. For engine-vs-engine tests/automation use /battles, never /games. When computing ELO from /battles runs, account for the missing color alternation.
