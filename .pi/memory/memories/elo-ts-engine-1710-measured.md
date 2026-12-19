---
name: elo-ts-engine-1710-measured
description: "qwen4-ub-iq4_xs-high-ts measured ELO 1710 (40 games, 31W-3D-6L); 3rd behind ember-1.1-max-rust 1749 and glm-5.4-low-rust 1723"
metadata:
  updated: 2026-12-19
  status: consolidated
  evidence_session: 01a28a21-0c8a-7600-9b85-e28b5a14c6e9
  type: action
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

qwen4-ub-iq4_xs-high-ts measured ELO 1710 (40 games, 31W–3D–6L) as of 2026-12-18, ranking 3rd on the board behind ember-1.1-max-rust (1749) and glm-5.4-low-rust (1723), ahead of qwen4-ub-iq4_xs-xhigh-rust (1549) and qwen4-ub-iq4_xs-high-py (1650 per earlier tally). Initial 12-game run vs random/greedy/minimax won all 12 (rating 1604) — early ratings move with more play. The 4 losses in the extended run were engine-error games, auto-skipped by elo.py.

**Why:** Rating is only meaningful against the current strong field; the weak-bot-only field inflated the first number.
**How to apply:** Use 1710 as the ts engine's reference rating; re-measure per ENGINES.md ELO recipe (top field, 4 games/color, iterate until <10 movement) before comparing.
