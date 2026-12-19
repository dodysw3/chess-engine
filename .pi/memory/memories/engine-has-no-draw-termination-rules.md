---
name: Verifier correctness and FIDE coverage
description: "Eight shared verifier defects fixed; 15 tests and three perft checks passed. Engine-specific workarounds were not changed."
metadata:
  updated: 2026-12-19
  status: consolidated
  evidence_session: 01a288e9-ba52-77a8-b472-0be3891825ed
  type: action
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---
On 2026-12-19 the assistant reported fixing all eight confirmed verifier defects covering en passant, castling legality and rights, SAN and same-color bishop draws. All 15 tests passed, and perft matched the starting position at depth 4 (197,281), Kiwipete at depth 3 (97,862) and position 3 at depth 4 (43,238). Engine-specific workarounds were left unchanged.

**How to apply:** Do not infer full FIDE compliance: repetition keys still count every en passant square, flag fall is treated as a draw, and threefold and 50-move draws are automatic rather than claimed. For finish tests use a known mate or an explicit ply cap; check alone is not terminal.