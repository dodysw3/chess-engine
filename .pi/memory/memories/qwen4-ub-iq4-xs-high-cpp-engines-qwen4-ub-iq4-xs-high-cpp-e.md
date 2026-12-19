---
name: qwen4-ub-iq4_xs-high-cpp (engines/qwen4-ub-iq4_xs-high-cpp/e
description: "qwen4-ub-iq4_xs-high-cpp (engines/qwen4-ub-iq4_xs-high-cpp/engine.cpp) verifier-compat patch 2026-12-19: engine was ALREADY CORRECT on en-passant square, castling through-check, rights updates, SAN (…"
metadata:
  type: action
  created: 2026-12-19
  updated: 2026-12-19
  source: memory-tool
  status: consolidated
---

qwen4-ub-iq4_xs-high-cpp (engines/qwen4-ub-iq4_xs-high-cpp/engine.cpp) verifier-compat patch 2026-12-19: engine was ALREADY CORRECT on en-passant square, castling through-check, rights updates, SAN (emits from/to only). One real incompatibility found and fixed: root search loop in main() lacked the post-move king-attack legality filter that ab() applies, so it could return moves leaving its own king in check (rejected by verify_move). Added 6-line filter mirroring ab()'s check; rebuilt with g++ -O2; 13 targeted/full-game compat runs vs corrected chess/verifier.py pass, mate-in-1 behavior preserved.
