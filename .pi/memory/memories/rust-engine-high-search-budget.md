---
name: rust-engine-high-search-budget
description: "qwen4-ub-iq4_xs-high-rust budget: ~9 s/move BUDGET default, --budget-ms param (external.json sets 100ms for testing), hard per-move cap 1 s clips it"
metadata:
  updated: 2026-12-19
  status: consolidated
  evidence_session: 01a289bd-7e07-77a8-b472-0c70cb56a2e5
  type: note
  created: 2026-12-18
  source: dream
  origin: assistant
---

Rust engine qwen4-ub-iq4_xs-high-rust is a "high" search: iterative deepening with a ~9 s per-move BUDGET, so two full games vs random (~80–120 moves) can take 20+ minutes; battle prints one line per completed game, so long silences are normal, not a hang.

The budget is parameterized via --budget-ms (engine default 1000 ms); external.json currently sets 100 ms for testing per user instruction 2026-12-18 — raise it (or remove the flag) for real play. The battle hard limit was reduced from 15 s to 1 s per choose (ENGINES.md rule 6; engines/battle.py MAX_MOVE_TIME = 1.0, SIGALRM-enforced), so any budget above 1 s is clipped at 1 s.

**Why:** the "high" tier trades speed for strength; the 1 s cap was imposed project-wide for faster battles.
**How to apply:** don't treat slow battle output as stuck; expect moves clipped at 1 s; for quick tests use a low-budget engine (ENGINES.md suggests 100 ms/move initially).