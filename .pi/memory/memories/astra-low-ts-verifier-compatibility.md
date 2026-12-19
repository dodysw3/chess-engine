---
name: astra-low-ts-verifier-compatibility
description: "gpt-6.3-astra-low-ts passed nine corrected-verifier positions and 145 deterministic plies after a castling-only patch."
metadata:
  updated: 2026-12-19
  status: provisional
  evidence_session: 01a28c6d-2ea0-70a8-8069-3cdbafb0d3da
  type: action
  created: 2026-12-19
  source: auto-extract
  origin: assistant
---
On 2026-12-19, the only incompatibility found in `gpt-6.3-astra-low-ts` was castling with a missing rook. After patching it, the engine passed nine verifier comparisons and the standard checker, repeating all 145 moves identically. Search, evaluation, resource limits, and shared infrastructure were unchanged.