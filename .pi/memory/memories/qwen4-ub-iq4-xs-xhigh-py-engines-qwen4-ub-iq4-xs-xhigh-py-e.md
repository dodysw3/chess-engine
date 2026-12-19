---
name: qwen4-ub-iq4_xs-xhigh-py (engines/qwen4-ub-iq4_xs-xhigh-py/e
description: "qwen4-ub-iq4_xs-xhigh-py (engines/qwen4-ub-iq4_xs-xhigh-py/engine.py) PATCHED for corrected chess/verifier.py (compat pass): castling-only fixes — (1) CM rights table corrected to {60:3,56:2,63:1,4:1…"
metadata:
  type: action
  created: 2026-12-19
  updated: 2026-12-19
  source: memory-tool
  status: consolidated
---

qwen4-ub-iq4_xs-xhigh-py (engines/qwen4-ub-iq4_xs-xhigh-py/engine.py) PATCHED for corrected chess/verifier.py (compat pass): castling-only fixes — (1) CM rights table corrected to {60:3,56:2,63:1,4:12,0:8,7:4} matching verifier _CASTLING_RIGHTS_LOST (king move drops both rights on that side; rook move/capture on home square drops that side's right); (2) white castling empty-square masks fixed from 0x60/0x0E (rank 8!) to 0x60<<56 / 0x0E<<56 (rank 1); (3) added transit-square attack checks (f1/d1/f8/d8) and rook-presence checks; (4) make/unmake now move the rook on castling (+occ/pc/hash). Crash-guards (pre-existing latent bugs, not verifier-caused): skip capturing a hanging enemy king in legal_filter/negamax/quiescence, and gen_moves returns early when own king bitboard is 0 (else it emitted a -1 move on a kingless board). Left UNFIXED as out-of-scope pre-existing: PAWN_THREAT[WHITE] edge-file guards swapped (b5 pawn not seen attacking a6), queen-promo 4<<12 collides with F_EP bit 14, and time-based search makes check_engine determinism/SLOW flaky. Validated: 20/20 castling/ep/promo differential cases vs verifier, perft 1-5 exact (20/400/8902/197281/4865609), 60-game fuzz clean except PAWN_THREAT, check_engine games pass legality.
