---
name: elo.py computes engine ratings from records/games.json
description: "elo.py: Elo ratings from records/games.json — K=32, start 1500, draw=0.5, games in creation order; one slot counted per player."
metadata:
  updated: 2026-12-18
  status: consolidated
  type: note
  created: 2026-12-18
  source: dream
  origin: assistant
---

elo.py (added 2026-12-18) computes per-engine Elo ratings from records/games.json: K=32, initial rating 1500, draw = 0.5, games processed in creation order. Each game counts as a rating slot for both players (28 games → 56 slots).

**Why:** User asked to compute engine Elo; the script reads the server's persisted store, not PGNs.

**How to apply:** For rating questions, run elo.py against records/games.json; remember stale engine names (e.g. after a rename like grandmaster → qwen4-ub-iq4_xs-high-py) split ratings across names.