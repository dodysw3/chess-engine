---
name: C engine qwen4-ub-iq4_xs-high-c
description: New GM-level C chess engine lives in engines/qwen4-ub-iq4_xs-high-c (single C file, 0x88 board), registered in external.json
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a28a59-b37e-717c-b2d6-1aaa0c52dd13
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

A C-based chess engine named qwen4-ub-iq4_xs-high-c was implemented (2026-12-18) at GM level per user request, following ENGINES.md: single C file compiled to a binary inside engines/qwen4-ub-iq4_xs-high-c/ and registered in external.json like the other external engines. It uses a 0x88 board representation with 64-entry PST tables indexed via square conversion.

**How to apply:** treat it as a candidate for battles/Elo measurement like the other engines (see elo-script.md); no measured rating yet.
