---
name: Server now uses the `websockets` library for live push on po
description: "Server uses the `websockets` library for live push (default HTTP port+1, overridable via --ws-port); watch.html prefers WS, falls back to 500ms polling; state persists to records/games.json."
metadata:
  updated: 2026-12-18
  evidence_session: 01a288e9-ba52-77a8-b472-0be3891825ed
  origin: conversation
  type: decision
  created: 2026-12-18
  source: memory-tool
  status: provisional
---

Server uses the `websockets` library for live push, defaulting to HTTP port+1 but overridable with `--ws-port` (e.g. 8081 is taken by another service, so current run is HTTP 8080 / WS 8161). The server substitutes the real WS port into watch.html via a `{{WS_PORT}}` placeholder; the client prefers WS and falls back to 500ms polling. State persists to records/games.json (atomic write on every mutation, restored at startup).
