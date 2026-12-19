---
name: Polling over WebSocket for live board updates
description: "Dev server uses 500ms HTTP polling instead of WebSocket: stdlib-only policy + polling is cheap/self-healing at current scale."
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a288e9-ba52-77a8-b472-0be3891825ed
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

The live-board frontend polls `/games` every 500ms instead of using WebSocket, deliberately. Two reasons: (1) zero-dependency policy — server is stdlib-only and `http.server` has no WebSocket support, so a real implementation means hand-rolling the upgrade handshake, framing, ping/pong, close frames (~100 lines); (2) at the current scale (a handful of viewers, in-memory store, few-KB FEN payloads) push vs poll is negligible, and polling is self-healing with no reconnect logic.

**Why:** Tradeoff accepted: latency ≤500ms and idle load instead of instant push; WebSocket would be worth it if many viewers or big boards appear.

**How to apply:** Don't add WebSocket unprompted. If the user asks, the agreed plan is a minimal stdlib `/ws` endpoint broadcasting the full games list on every move/create/delete, with client fallback to polling on socket drop.