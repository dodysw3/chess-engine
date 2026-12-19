---
name: Player names default to engine name
description: Games carry player names (g["players"]); POST /games accepts white/black; default name is the engine name, fed from PGN headers by replay_to_server.py.
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

Every game must have player names; by default the name is the engine name. `POST /games` accepts optional `white`/`black` names, stored in `g["players"]` and exposed in all game views (OpenAPI: `NewGame.white/black`, `Game.players`). UI shows names on game cards and history table, falling back to "White"/"Black" when unnamed. `records/replay_to_server.py` reads `[White "..."]`/`[Black "..."]` from the PGN and passes them at creation, so replayed engine games carry engine names.

Game results name the winner's player, not the color: game card meta and history Result column show e.g. `minimax wins`, falling back to the color word only when the game has no player names.

**Why:** User requirement that games be attributable to their players/engines; results should identify who won, not which color.

**How to apply:** When creating games (server calls, replays, new surfaces), always pass player names — engine names by default for engine games. When rendering results, use the winner's name with color-word fallback.
