---
name: rust-engine-high-search-budget
description: "qwen4-ub-iq4_xs-high-rust spends ~9 s/move (BUDGET) but the hard per-move limit is now 1 s, so its deadline is effectively clipped"
metadata:
  status: consolidated
  evidence_session: 01a289bd-7e07-77a8-b472-0c70cb56a2e5
  type: note
  created: 2026-12-18
  updated: 2026-12-18
  source: auto-extract
  origin: assistant
---

The engine `qwen4-ub-iq4_xs-high-rust` is a "high" search: iterative deepening with a ~9 s per-move deadline (BUDGET), so two full games vs random (~80–120 moves) can take 20+ minutes. `battle` prints one line per completed game, so long silences are normal, not a hang.

Update (2026-12-18): the battle hard time limit was reduced from 15 s to 1 s per `choose` (ENGINES.md rule 6; `engines/battle.py` MAX_MOVE_TIME = 1.0, SIGALRM-enforced), so this engine's 9 s BUDGET now exceeds the enforced limit and its moves will be cut off at 1 s.

**Why:** the "high" tier trades speed for strength; the 1 s cap was imposed project-wide for faster battles.
**How to apply:** don't treat slow battle output as stuck, but expect this engine's moves to be clipped at 1 s; for quick tests use a low-budget engine (dev suggestion in ENGINES.md: 100 ms/move initially).
