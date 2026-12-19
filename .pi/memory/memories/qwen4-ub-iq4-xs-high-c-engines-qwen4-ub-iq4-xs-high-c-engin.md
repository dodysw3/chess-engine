---
name: qwen4-ub-iq4_xs-high-c (engines/qwen4-ub-iq4_xs-high-c/engin
description: "qwen4-ub-iq4_xs-high-c (engines/qwen4-ub-iq4_xs-high-c/engine.c) PATCHED for corrected verifier (2026-12-19): fixed latent bugs found by compat testing vs chess/verifier.py — KING_OFF/BISHOP_OFF miss…"
metadata:
  type: action
  created: 2026-12-19
  updated: 2026-12-19
  source: memory-tool
  status: consolidated
---

qwen4-ub-iq4_xs-high-c (engines/qwen4-ub-iq4_xs-high-c/engine.c) PATCHED for corrected verifier (2026-12-19): fixed latent bugs found by compat testing vs chess/verifier.py — KING_OFF/BISHOP_OFF missing ±15 diagonals; queen gen read past BISHOP_OFF (now QOFF[8]); FEN LT table 'b' was 0 not 3 (bishops parsed as type 0); undo_move duplicated the moved piece (now restores cap/empty); castling gen now requires rook present (verifier fix #4); main sentinel !best.from broke a8 moves (now !from&&!to); promoRank inverted; promotion letter index "qrbn"[5-promo]; double-push bounds guard. Tests: 3x150-ply + 1x400-ply games all legal vs verifier, 8 targeted bug positions legal, ASAN/UBSAN clean, tests/test_verifier.py 8 passed. Engine is NOT in external.json (runs via batch harness); binary rebuilt with cc -O2.
