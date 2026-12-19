---
name: UI score shows server positional eval, not client material
description: Watch-page score must render server's per-move g.score.cp (centipawns in pawn units); client-side material count is fallback only.
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a2898c-d93b-77a8-b472-0c37b0a71cd5
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

The score displayed on the watch UI must be the server's positional evaluation `g.score.cp` (centipawns, shown in pawn units like +0.35 / −1.10, + favors white), which updates every move. The old client-side material count (`materialDiff(g.board)`) is kept only as a fallback when `score` is missing.

**Why:** Material-only score looks static because it changes only on captures/promotions; the server already computes and pushes a real per-move evaluation, and the UI was ignoring it.
**How to apply:** Any future score/eval display work should use `g.score.cp` from the game view, never recompute material client-side.