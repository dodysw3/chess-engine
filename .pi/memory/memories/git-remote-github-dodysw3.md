---
name: git-remote-github-dodysw3
description: Repo pushed to https://github.com/dodysw3/chess-engine (private, master); results/ and records/ excluded from git; gh push fails on snap-PATH quirk
metadata:
  updated: 2026-12-19
  source: auto-extract
  status: provisional
  evidence_session: 01a28c16-72ac-71e8-bf0c-360a3d0e3259
  type: note
  created: 2026-12-19
  origin: user
---

Git remote is https://github.com/dodysw3/chess-engine.git (private repo, created 2026-12-19), branch `master`. `results/` (~125M) and `records/` (~59M) game data are deliberately kept out of the repo via .gitignore (along with `__pycache__/`, `.pytest_cache/`, `server.log`, `records/*.tmp|*.lock|games.json.backups`); the repo holds server, engines, tests, tooling, docs, and `.pi/` memory only.

**Why:** User wanted the code hosted but the large event/game data excluded.

**How to apply:** Push with plain `git push`, not `gh` — gh's git-remote-https is missing from its snap PATH and fails. If the user later asks for the repo to be public or the data included, that's a deliberate change.