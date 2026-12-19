---
name: ui-autoplay-move-indicator-and-controls
description: "Clicking a game auto-plays it; UI must highlight the move# being played and offer play/pause/ff-to-start/ff-to-end controls"
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

When a game is clicked it auto-plays; the UI must show an indicator on the move number currently being played (so the viewer can tell which move is active), plus playback controls: play, pause, fast-forward to beginning, and fast-forward to end.

**Why:** auto-play alone makes it unclear which move is being played.
**How to apply:** applies to the web UI game-card/history viewing flow; keep the move-list highlight in sync with the auto-play cursor and wire the four control buttons to it.
