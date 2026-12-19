---
name: ui-history-delete-sort-pagination
description: Game history: per-row delete button (DELETE /games/{id}), newest-first order, pagination 10 rows/page with prev/next nav
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a28905-5c19-77a8-b472-0c05bac17f6e
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---
User requirements for the game history panel (implemented and verified 2026-12-18): each history row has a delete button (✕) that calls DELETE /games/{id} and removes the row; history is sorted newest first; the list is paginated at 10 rows per page with ‹ › navigation and a "page / total" label, with page numbers staying global across pages and clamped at both ends.

**Why:** Keeps the history panel manageable as games accumulate and lets the user prune stale games.
**How to apply:** Preserve newest-first ordering and 10-row pagination when editing the history UI; any new history actions should follow the same per-row pattern.
