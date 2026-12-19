---
name: qwen4-ub-iq4_xs-high-py (engines/qwen4-ub-iq4_xs-high-py/eng
description: "qwen4-ub-iq4_xs-high-py (engines/qwen4-ub-iq4_xs-high-py/engine.py) PATCHED for corrected verifier (2026-12-29 compat pass): 4 minimal fixes — (1) ep capture square in _State.make was inverted (black…"
metadata:
  type: action
  created: 2026-12-19
  updated: 2026-12-19
  source: memory-tool
  status: consolidated
---

qwen4-ub-iq4_xs-high-py (engines/qwen4-ub-iq4_xs-high-py/engine.py) PATCHED for corrected verifier (2026-12-29 compat pass): 4 minimal fixes — (1) ep capture square in _State.make was inverted (black to+8/white to-8; now black to-8/white to+8, matching verifier's origin-rank/dest-file removal); (2) ep generation lacked rank adjacency check (h5 pawn "captured" a3 ep via wrap-around; added t//8 == r+dr); (3) promotion applied as promo+p making promoted pawns into KINGS (1+5=6, 9+5=14); now promo+p-1; (4) castling generation now requires rook present (b[63]==4 / b[56]==4 / b[7]==12 / b[0]==12) per verifier fix #4. Verified: 17,904-position engine-vs-verifier move-set comparison 0 mismatches, check_engine 3 games PASS, tests/test_verifier.py OK.
