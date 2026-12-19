---
name: dev-server-port-usage
description: "Server currently runs healthy on HTTP 8080 (WS at 8081); port 8081 was once occupied by another service. pkill -f can match its own shell command line."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288e9-ba52-77a8-b472-0be3891825ed
  type: note
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

The dev server listens on an HTTP port plus WS on port+1. As of 2026-12-18 the server is running healthy on 8080 (HTTP) / 8081 (WS). Earlier, port 8081 was occupied by another service, so the 8080/8081 pair failed at WS bind; the server was then started as `nohup python3 server.py 8160` (log /tmp/server.log).

**Why:** Repeated test restarts kept killing the server (`kill %1` only kills that shell's job; `pkill -f "server.py 8080"` matched the shell's own command line and killed the chain before the new server started).

**How to apply:** When restarting or testing, verify which port pair is free, use nohup so it survives shell exit, and avoid unanchored pkill patterns (they can match the invoking shell).
