---
name: ui-move-list-under-boards
description: "UI requirement: move list (1.<move1> 2.<move2> …) under each board; clicks preview the step; terminal status appended after last move, e.g. '5. Qh4 (checkmate)'."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288f9-32e4-77a8-b472-0bf1443de111
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

Moves must be listed under each board in numbered form (1.<move1> 2.<move2> …), and clicking a move must preview the board state at that step in the history.

When a game ends, the terminal status is appended in parentheses after the last move, e.g. `5. Qh4 (checkmate)`, `12. ... Rd1 (stalemate)`, `30. ... Kf1 (draw)` (draw covers time-limit draws and resignation). Styled in the same amber as other result text (`.end`); only terminal statuses are shown — mid-game `check` does not trigger it.

**Why:** User wants per-game move navigation directly alongside the boards, not a separate view, and wants the ending visible inline in the move list.
**How to apply:** When touching the watch/UI layout or move-history rendering, keep the numbered list under the board, make each move clickable to jump the board, and append the parenthesized terminal status to the last move. The API endpoint backing this is `GET /games/{id}/moves`.
