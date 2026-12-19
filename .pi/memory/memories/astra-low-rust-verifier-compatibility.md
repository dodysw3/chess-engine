---
name: astra-low-rust-verifier-compatibility
description: "gpt-6.3-astra-low-rust passed 400 plies of corrected-verifier compatibility and repeated all 400 moves deterministically."
metadata:
  updated: 2026-12-19
  status: provisional
  evidence_session: 01a28c6b-594c-70a8-8069-3cd630a87fd8
  type: action
  created: 2026-12-19
  source: auto-extract
  origin: assistant
---
After the compatibility-only patch, gpt-6.3-astra-low-rust passed move-generation and bishop-material tests, produced no illegal moves over 400 plies against the corrected verifier, and repeated all 400 moves identically. Search, evaluation, move ordering and resource limits were unchanged.