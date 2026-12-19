---
name: UI score shows server positional eval, not client material
description: Watch-page score must render server's per-move g.score.cp (centipawns in pawn units); client-side material count is fallback only.
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a2898c-d93b-77a8-b472-0c37b0a71cd5
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

The score displayed on the watch UI must be the server's positional evaluation `g.score.cp` (centipawns, shown in pawn units like +0.35 / −1.10, + favors white), which updates every move. The old client-side material count (`materialDiff(g.board)`) is kept only as a fallback when `score` is missing.

During replay/preview, the score must be the **ply-on-screen's** eval `history[ply−1].cp` (stored per ply in history), not the live final `g.score.cp`; the replay pump calls `updateMeta` on every ply so the score ticks in step with the animation.

**Why:** Material-only score looks static because it changes only on captures/promotions; and showing the live eval during a from-move-1 replay makes the score sit frozen at the final value (the "still -30.21" bug).
**How to apply:** Any future score/eval display work should use per-ply `history[ply−1].cp` while replaying/previewing and `g.score.cp` otherwise — never recompute material client-side, and always re-run `updateMeta` per ply. Note: watch.html is baked into WATCH_HTML at server import, so UI fixes need a server restart.
