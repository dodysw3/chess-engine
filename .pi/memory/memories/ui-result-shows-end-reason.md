---
name: ui-result-shows-end-reason
description: Web UI result displays must include win/draw reason ("grandmaster wins (checkmate)") and disambiguate the winner's color when both players share a name
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a28997-f7c6-77a8-b472-0c433739aa64
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

Result displays in the web UI must show how a game ended, not just the winner: e.g. "grandmaster wins (checkmate)", "draw (threefold repetition)". Implemented via server `end_reason` field (values: checkmate, stalemate, time, agreement, threefold repetition, 50-move rule, insufficient material, move cap, engine error) surfaced in history Result column, game meta line, and move-list end label; null for active games.

Additionally (user, 2026-12-18): when both players have the same name, the result must make clear which color won (e.g. include "White"/"Black" alongside the name), since a bare name is ambiguous.

**Why:** User asked for the winning/drawing method to be visible alongside the result, and for the winner to be unambiguous when names collide.

**How to apply:** Any new place that renders a game result should append the end_reason when present and disambiguate the winner by color if white/black names are equal; old games lacking the field fall back to plain status text.