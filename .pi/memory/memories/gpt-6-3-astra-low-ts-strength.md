---
name: gpt-6-3-astra-low-ts-strength
description: "Rerun server Elo scoring for gpt-6.3-astra-low-ts: verification passed, but no rated games finished in the first attempt."
metadata:
  updated: 2026-12-19
  status: consolidated
  evidence_session: 01a28a73-3245-7625-b226-cfd20fcda359
  type: task
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---
On 2026-12-18, gpt-6.3-astra-low-ts passed three verification games and determinism checks at about 11–12 ms per move. Its GM-strength target remains unverified.

**Why:** None of the 14 rated games that started finished before the battle server went offline. A syntax error in qwen4-ub-iq4_xs-xhigh-py blocked restart, leaving no valid Elo measurement.

**How to apply:** Once the server is available, rerun the ENGINES.md Elo procedure for gpt-6.3-astra-low-ts without modifying the other engine.