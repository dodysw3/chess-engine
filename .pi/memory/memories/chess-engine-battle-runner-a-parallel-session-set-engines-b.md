---
name: chess-engine battle runner: a parallel session set engines/b
description: "chess-engine battle runner: a parallel session set engines/battle.py MAX_MOVE_TIME = 1.0 s (was 15), so every external engine must answer in <1 s or SIGALRM fallback desyncs the protocol (late reply …"
metadata:
  type: note
  created: 2026-12-18
  updated: 2026-12-18
  source: journal-materialize
  status: consolidated
---

chess-engine battle runner: a parallel session set engines/battle.py MAX_MOVE_TIME = 1.0 s (was 15), so every external engine must answer in <1 s or SIGALRM fallback desyncs the protocol (late reply read as next move → illegal-move errors). qwen4-ub-iq4_xs-high-rust therefore runs --budget-ms 900 in external.json. Engine gained TT/null-move/LMR/check-extensions/killers/history + pawn-structure/rook/king-shield eval (GM-ish at 0.9 s/move).
