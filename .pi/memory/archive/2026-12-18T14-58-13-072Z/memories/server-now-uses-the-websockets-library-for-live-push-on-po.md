---
name: Server now uses the `websockets` library for live push on po
description: "Server now uses the `websockets` library for live push on port+1 (HTTP port+1, e.g. 8081 for 8080), breaking the original zero-dependency policy by deliberate choice; watch.html prefers WS and falls …"
metadata:
  type: decision
  created: 2026-12-18
  updated: 2026-12-18
  source: memory-tool
  status: consolidated
---

Server now uses the `websockets` library for live push on port+1 (HTTP port+1, e.g. 8081 for 8080), breaking the original zero-dependency policy by deliberate choice; watch.html prefers WS and falls back to 500ms polling. State persists to records/games.json (atomic write on every mutation, restored at startup).
