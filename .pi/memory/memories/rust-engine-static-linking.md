---
name: rust-engine-static-linking
description: "Rust engine qwen4-ub-iq4_xs-high-rust must be built statically (build.sh) so the binary is visible inside the bwrap sandbox"
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a289bd-7e07-77a8-b472-0c70cb56a2e5
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

The Rust engine `engines/qwen4-ub-iq4_xs-high-rust/` is built via `build.sh` into a statically linked binary inside its own directory, because dynamically linked binaries are not visible from the bwrap sandbox that external engines run in.

**Why:** external engines execute inside bwrap with a sealed workspace; only files in the engine dir (statically linked) are reachable.
**How to apply:** any future Rust/compiled engine must be statically linked and built inside its engine dir before registering in external.json.