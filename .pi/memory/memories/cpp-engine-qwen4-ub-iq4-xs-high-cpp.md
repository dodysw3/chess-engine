---
name: C++ engine qwen4-ub-iq4_xs-high-cpp
description: New C++ chess engine in engines/qwen4-ub-iq4_xs-high-cpp, GM-strength target, registered in external.json; distinct from the existing C engine.
metadata:
  updated: 2026-12-18
  status: provisional
  evidence_session: 01a28a5f-b2da-717c-b2d6-1aae237c99e1
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

A C++ chess engine named qwen4-ub-iq4_xs-high-cpp was implemented in engines/qwen4-ub-iq4_xs-high-cpp/ and registered in external.json. It targets GM strength and is separate from the existing C engine (qwen4-ub-iq4_xs-high-c).

**Why:** The engine layer is meant to host ~100 engines; each language/strength variant gets its own directory and registration.
**How to apply:** Treat it as a registered external engine (battles via the server API); its GM-strength claim is unverified until elo.py games are run.
