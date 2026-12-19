---
name: ui-autoplay-move-indicator-and-controls
description: "Clicking a game auto-plays it; UI highlights the move# played and offers 5 controls: ⏮ ‹ play/pause toggle › ⏭ (step back/fwd pause playback)"
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

When a game is clicked it auto-plays; the UI must show an indicator on the move number currently being played (so the viewer can tell which move is active), plus playback controls: a single combined play/pause toggle button, step-back (‹) and step-forward (›) buttons, and fast-forward to beginning (⏮) / fast-forward to end (⏭) — 5 buttons total.

Controls behavior: stepping pauses playback, resyncs the queue index (qIdx) so ▶ resumes from the stepped position, and the indicator tracks the shown ply; the toggle label flips ⏸ while playing / ▶ while paused (stepping also flips it to ▶). Stepping back at the opening stays put.

**Why:** auto-play alone makes it unclear which move is being played; user asked for step buttons and then to merge play+pause into one toggle.
**How to apply:** applies to the web UI game-card/history viewing flow; keep the move-list highlight in sync with the auto-play cursor and the queue index across stepping/pausing.
