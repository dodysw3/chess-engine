---
name: Player names default to engine name
description: Games carry player names (g["players"]); POST /games accepts white/black; default name is the engine name, fed from PGN headers by replay_to_server.py.
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

Every game must have player names; by default the name is the engine name. `POST /games` accepts optional `white`/`black` names, stored in `g["players"]` and exposed in all game views (OpenAPI: `NewGame.white/black`, `Game.players`). UI shows names on game cards and history table, falling back to "White"/"Black" when unnamed. `records/replay_to_server.py` reads `[White "..."]`/`[Black "..."]` from the PGN and passes them at creation, so replayed engine games carry engine names.

**Why:** User requirement that games be attributable to their players/engines.

**How to apply:** When creating games (server calls, replays, new surfaces), always pass player names — engine names by default for engine games.