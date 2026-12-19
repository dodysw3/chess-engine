---
name: dev-server-port-usage
description: "Server runs on HTTP 8080 with WS on 8161 via --ws-port flag (8081 occupied by another service); run: python3 server.py 8080 --ws-port 8161."
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a288e9-ba52-77a8-b472-0be3891825ed
  type: note
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

The dev server runs on HTTP 8080 with WebSocket on 8161, started as `python3 server.py 8080 --ws-port 8161`. Port 8081 is occupied by another service, so the default port+1 WS bind fails for 8080; the server has a `--ws-port` flag (default remains port+1) and substitutes the real WS port into watch.html via a `{{WS_PORT}}` placeholder.

**Why:** Moving back to 8080 would otherwise break the WS bind on the taken 8081.

**How to apply:** When restarting the server, use the explicit `--ws-port 8161` with HTTP 8080; do not assume WS is on 8081.
