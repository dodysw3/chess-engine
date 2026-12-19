---
name: ELO rules: games with end_reason "engine error" are invalid
description: "ELO rules: games with end_reason \"engine error\" are invalid and excluded from ratings (user decision 2026-12-18). GET /elo serves the table; watch.html shows an Engine ELO leaderboard. The `bad` engi…"
metadata:
  type: decision
  created: 2026-12-18
  updated: 2026-12-18
  source: journal-materialize
  status: consolidated
---

ELO rules: games with end_reason "engine error" are invalid and excluded from ratings (user decision 2026-12-18). GET /elo serves the table; watch.html shows an Engine ELO leaderboard. The `bad` engine currently errors out (illegal Qh5 ×3 retries) so all its games are engine-error draws. Engine `grandmaster` was renamed to `qwen4-ub-iq4_xs-high-GM`. save_state() now uses pid+thread-unique tmp files because 60 concurrent game threads raced on a shared games.tmp.
