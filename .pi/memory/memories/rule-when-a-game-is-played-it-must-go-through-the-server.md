---
name: Games must go through the server to appear in the UI
description: "Rule: games must go through server.py + REST API to appear in the web UI; `python3 -m engines.battle` is offline-only (PGNs to records/, never records/games.json)."
metadata:
  updated: 2026-12-18
  status: consolidated
  type: decision
  created: 2026-12-18
  source: dream
  origin: user
---

Rule: when a game is played, it must go through the server (server.py + REST API) so it appears in the web UI. `python3 -m engines.battle` is offline-only: it writes only PGN files (e.g. records/conc1.pgn) and never touches records/games.json. The UI (watch.html) shows only games from the server's in-memory store (persisted in records/games.json, populated only via POST /games + move endpoints) and never reads records/*.pgn — so battle-runner games never appear in the UI unless replayed through the API. Documented in ENGINES.md "Running it" section.

**Why:** Two independent stores; the split is deliberate but confuses users when a battle isn't visible.

**How to apply:** When a user asks why a battle isn't in the UI, explain the store split; to surface a battle, replay its moves through the server API.