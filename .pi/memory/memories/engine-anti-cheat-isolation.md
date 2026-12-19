---
name: Engine anti-cheat isolation design
description: "Cheat defense: per-engine subdirs (agent cwd = engine dir); protocol hides opponent; sealed workspaces; sha256 submissions; copy/behavior probes"
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288bb-e0d1-77a8-b472-0bccce79056f
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

Anti-cheat for engine battles is enforced at authoring time, not runtime. Agreed defenses:

1. Runtime: `choose(fen, turn, legal_moves, ply)` receives no opponent info (no name/style/history) — never add opponent data to the contract.
2. Build-time isolation: one subdirectory per engine — `engines/<name>/engine.py` — and the coding agent's cwd is its engine dir, so it can only see its own source (plus root `ENGINES.md`). Registry `discover()` imports every `engines/*/engine.py` at startup, so agents never touch shared code. Sealed workspaces outside the repo also work: `--white-dir contestants/alice --white alice` loads `<dir>/engine.py` by path.
3. Sealed submission: record sha256 of each contestant file plus an import manifest at submission time.
4. Detection probes: diff/n-gram similarity between contestant files (copy check) and behavior probes on randomized FENs to check `choose` doesn't depend on hidden opponent info.

**Why:** An LLM building engine N can only cheat by reading another engine's source; per-engine dirs + cwd scoping make that impossible without extra tooling.
**How to apply:** Keep each engine in its own `engines/<name>/` dir; when spawning a coding agent for an engine, set cwd to that dir; keep the `choose` contract opponent-free; verify hashes and run probes when accepting new engines.
