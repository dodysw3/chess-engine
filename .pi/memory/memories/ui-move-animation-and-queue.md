---
name: ui-move-animation-and-queue
description: "UI requirement: every move animates >= 500ms linear (piece never hidden mid-slide), captures fall over sideways in place; WS FENs queued and replayed sequentially."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288f9-32e4-77a8-b472-0bf1443de111
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

The chess UI must animate each move for at least 500ms, and actual moves arriving via websocket must be queued and played back one at a time (each finishing its full animation) rather than applied immediately.

Animation style (per user): the slide transition must be `linear` (not ease), and the moving piece must stay visible for the entire slide — never hide it or let it get clipped mid-animation (this was caused by `overflow: hidden` on `.sq`). Captured pieces must not just vanish: they animate a fall-over — the piece pivots at its feet (`transform-origin: 50% 92%`) and rotates 90° to lie sideways on its own square, fading out over the same 500ms (`ease-in` for the fall), then is removed. This replaced the earlier flyOff/tumble-off-the-board effect, which the user disliked. Applies to en passant captures too.

**Why:** Rapid successive moves must never skip or stack; the user explicitly asked for >= 500ms animation with a move queue, and complained that pieces blinking invisible during the slide made them hard to track. The user rejected the fly-off-board capture effect in favor of a realistic standing-fall-over rotation.

**How to apply:** When touching `watch.html` or the live-move feed, preserve the per-game `{shown, queue, animating}` playback model and the 500ms linear window; keep `.sq` without `overflow: hidden`; route captures through the fall-over (rotate-at-feet) effect rather than instant removal or fly-off.
