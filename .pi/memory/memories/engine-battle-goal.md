---
name: engine-battle-goal
description: "Goal: extensible engine layer supporting ~100 engines battling each other; engines only choose moves, verifier enforces legality"
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288bb-e0d1-77a8-b472-0bccce79056f
  type: context
  created: 2026-12-18
  source: auto-extract
  origin: user
---

The user wants the engine layer (the player abstraction) to be extensible to ~100 different engines that can battle each other. Design: engines only choose moves; the standalone rules verifier still enforces legality on commit, so a buggy engine can't corrupt a game (it gets an illegal_move rejection).

**Why:** Scalability to many engines without touching core code, and robustness against buggy engines.
**How to apply:** When adding engines or changing the engine contract, keep it drop-in (one file per engine) and never let engines bypass the verifier.
