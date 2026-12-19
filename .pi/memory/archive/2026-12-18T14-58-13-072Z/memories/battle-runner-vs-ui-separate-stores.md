---
name: battle-runner-vs-ui-are-separate-stores
description: "python3 -m engines.battle is offline (writes only PGNs to records/); web UI shows only server-store games via REST API — battles never appear in UI"
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: context
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

`python3 -m engines.battle` plays offline and only writes PGN files (e.g. records/conc1.pgn). The web UI (watch.html) shows games from the server's in-memory store, persisted in records/games.json, which is populated only through the REST API (POST /games + move endpoints). Battle-runner games therefore never appear in the UI unless replayed through the API.

**Why:** Two independent stores; the UI never reads records/*.pgn.
**How to apply:** When a user asks why a battle isn't visible in the UI, explain this split; to surface a battle, replay its moves through the server API.
