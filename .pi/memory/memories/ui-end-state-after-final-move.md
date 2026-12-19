---
name: ui-end-state-after-final-move
description: "When a game ends, UI must show the end state: final move still animates, then last move auto-selected/highlighted and board frozen on final position."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288f9-32e4-77a8-b472-0bf1443de111
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

When a game ends (checkmate/stalemate/draw/resign), the board shows the end state after the final move: the final move still animates (enqueued normally), then the view auto-selects the last move in the list (highlighted `.sel` style) and the board freezes on the final position. If a game ends while the user is previewing an earlier move, the preview is released so the final move plays out. Games already over when the card first appears get end state + highlighted last move immediately. Earlier moves remain clickable for review; board stays frozen on the selection.

**Why:** User requested that the end state be visible after the move, without skipping the final move's animation (consistent with the >=500ms animation/queue requirement).

**How to apply:** Any changes to game-end handling, move queueing, or history preview logic must preserve this end-state behavior.