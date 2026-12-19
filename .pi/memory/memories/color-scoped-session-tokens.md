---
name: Color-scoped session tokens for game actions
description: "Game creation mints two session tokens (one per color); token IS the color — state-changing calls require it, board reads stay public."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288bb-e0d1-77a8-b472-0bccce79056f
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

Chess API design decision (agreed 2026-12-18): `POST /games` returns a `sessions` object with a white and a black token plus a per-player play URL; each player gets their own URL. State-changing calls (`POST moves`, `undo`, `resign`) require `X-Session-Token`; the server derives the mover's color from the token, so the token *is* the color. `GET /games/{id}` stays public for spectators. Error contract: wrong color → `403 not_your_color`, right color but not their turn → `409 not_your_turn`, illegal move → `409 illegal_move`.

**Why:** Players only need a URL to play, and color enforcement is a single guard (`token.color == game.turn`) — no client-supplied color to spoof.

**How to apply:** When wiring the engine, store tokens as `token_urlsafe(16)` mapped to `{game_id, color}` and never trust a color in the request body; keep board reads unauthenticated.
