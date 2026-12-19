---
name: elo-xhigh-rust-1583-measured
description: "qwen4-ub-iq4_xs-xhigh-rust measured ELO 1583 (25 games, 66% score); beats minimax/high-rust, below high-py; all games played as white."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a289bf-f6e8-71e8-bf0c-35be1f0cae78
  type: action
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

qwen4-ub-iq4_xs-xhigh-rust measured ELO 1583 (2026-12-18, 25 games, 66.0% score, K=32 from records/games.json). Matchup pool: 4/4 vs random, 2W2D vs greedy, 2W2D vs minimax, 4/4 vs high-rust. Ranking at that point: high-py 1734 > xhigh-rust 1583 > minimax 1561 > greedy 1422 > high-rust 1418 > random 1372.

**Caveats:** all 16 new games were played with xhigh-rust as white (the /battles spawn didn't alternate colors), which slightly inflates the score; 25 games is a small sample. A balanced-color or larger-sample run was offered but not yet done.

**How to apply:** Treat 1583 as a loose lower bound pending color-balanced reruns; compare against elo-high-rust-1462-measured.md for the sibling engine.
