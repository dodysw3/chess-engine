---
name: elo-high-rust-1462-measured
description: "qwen4-ub-iq4_xs-high-rust measured ELO 1462 (24 games, 35.4% score); outclassed by high-py, near minimax/xhigh-rust"
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a289ef-b65f-77a8-b472-0c7501d23f15
  type: action
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

On 2026-12-18, qwen4-ub-iq4_xs-high-rust was measured at ELO 1462 over 24 server-played games (5W 7D 12L, 35.4% score), 8 each vs the three strongest registered opponents with alternating colors. Per-opponent: high-py 0W 2D 6L, xhigh-rust 3W 1D 4L, minimax 2W 4D 2L. It sits below minimax (1529) and xhigh-rust (1520) but above greedy/random; high-py (1734) clearly outclasses it.

**Why:** Establishes the engine's relative strength in the registry for future battle/opponent selection.
**How to apply:** Use these ratings when picking opponents or assessing engine upgrades; rerun `python3 elo.py` or GET /elo for current values since ratings drift as games accumulate.
