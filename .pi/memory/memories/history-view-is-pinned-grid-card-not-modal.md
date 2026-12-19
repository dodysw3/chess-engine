---
name: history-view-is-pinned-grid-card-not-modal
description: "Clicking a history row shows that game as a normal game card in the main grid (pinned), not in a modal; clicking again unpins."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288f9-32e4-77a8-b472-0bf1443de111
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

Viewing a game from the history list must render it on the main page as a regular game card in the grid — identical to in-progress games — not in a modal/overlay. Clicking a history row pins the game into the grid (row highlighted); clicking again unpins it.

**Why:** User explicitly asked for main-page display "just like how you show it when the game is playing"; modal code was removed at their direction.
**How to apply:** When touching watch.html history/board rendering, keep history views as grid cards with pin semantics; don't reintroduce modals for game viewing.
