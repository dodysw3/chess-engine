---
name: Server uses websockets library for live push on port+1
description: "Live push via `websockets` library on HTTP port+1 (8081 for 8080), deliberate break of zero-dependency policy; watch.html prefers WS, falls back to 500ms polling."
metadata:
  updated: 2026-12-18
  status: consolidated
  type: decision
  created: 2026-12-18
  source: dream
  origin: assistant
---

The dev server uses the `websockets` library for live push on port+1 (HTTP port+1, e.g. 8081 for 8080), deliberately breaking the original stdlib-only/zero-dependency policy. watch.html prefers WS and falls back to 500ms HTTP polling on socket drop. State persists to records/games.json (atomic write on every mutation, restored at startup).

**Why:** The original polling-only decision (2026-12-18, same day) was because `http.server` has no WS support and scale made push unnecessary; the `websockets` dependency was then accepted by deliberate choice, superseding polling as the primary channel. Tradeoff of polling-as-fallback remains: latency ≤500ms, self-healing, no reconnect logic needed.

**How to apply:** Don't re-introduce raw polling as the primary path; WS is the live channel, polling is the fallback. If many viewers/big boards appear, polling remains an acceptable degradation mode.