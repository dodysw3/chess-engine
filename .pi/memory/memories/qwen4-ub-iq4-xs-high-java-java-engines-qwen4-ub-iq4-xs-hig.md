---
name: qwen4-ub-iq4_xs-high-java (Java, engines/qwen4-ub-iq4_xs-hig
description: "qwen4-ub-iq4_xs-high-java (Java, engines/qwen4-ub-iq4_xs-high-java/src/Engine.java, external.json entry sandbox:false + as_bytes 4GiB + nproc 8192 because RLIMIT_NPROC 256 breaks JVM fork): originall…"
metadata:
  type: note
  created: 2026-12-19
  updated: 2026-12-19
  source: memory-tool
  status: consolidated
---

qwen4-ub-iq4_xs-high-java (Java, engines/qwen4-ub-iq4_xs-high-java/src/Engine.java, external.json entry sandbox:false + as_bytes 4GiB + nproc 8192 because RLIMIT_NPROC 256 breaks JVM fork): originally never implemented — batch job 03 errored at turn 11 before writing sources; implemented 2026-12-19 from ENGINES.md as JSON-lines engine (iterative deepening alpha-beta, TT, quiescence, 900ms budget). Verified against corrected chess/verifier.py: 9 edge-case FENs (ep, castling-through-check, missing rook, promotion+suffix) all OK; battles vs random/greedy/minimax clean, no illegal moves. Quirks fixed during bring-up: quiesce must copy mvBuf before recursion; undo must restore original pawn on promotion; attacked() takes byWhite boolean.
