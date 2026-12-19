---
name: elo-rules-games-with-end-reason-engine-error-are-invalid
description: "ELO rules: games with end_reason \"engine error\" are invalid and excluded from ratings (user decision 2026-12-18). GET /elo serves the table; watch.html shows the leaderboard."
metadata:
  updated: 2026-12-19
  status: consolidated
  type: decision
  created: 2026-12-18
  source: dream
---

ELO rules: games with end_reason "engine error" are invalid and excluded from ratings (user decision 2026-12-18). GET /elo serves the rating table; watch.html shows an Engine ELO leaderboard.

**How to apply:** when computing or reading ratings, skip engine-error games. (The old note's "grandmaster renamed to qwen4-ub-iq4_xs-high-GM" is superseded — see the rename fact: it is now qwen4-ub-iq4_xs-high-py.)