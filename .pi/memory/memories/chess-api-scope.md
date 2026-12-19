---
name: Chess API scope and spec source of truth
description: "Project scope: API-only chess surface; moves commit only after legality verification by a standalone rules module; openapi YAML is source of truth."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288bb-e0d1-77a8-b472-0bccce79056f
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

The chess-engine project's API layer was built as API-only: no engine logic, just the API surface (initiate game, session id, moves, board state, legal moves, undo, resign, delete). Introspection is built in via `/openapi.json` and `/docs` on a zero-dependency stdlib server.

Exception added later: a standalone rules module verifies legality, and a move commits only if it passes verification — so the project now contains minimal chess-rules logic despite the original "no engine logic" scope.

**Why:** User asked for "just the api" — clean, minimal, standardized, with built-in introspection; engine logic was out of scope. The verifier was later requested explicitly so illegal moves can't be committed.

**How to apply:** `openapi/chess-api.yaml` is the source of truth; `openapi/openapi.json` is a generated copy served by the server — edit the YAML and regenerate, never hand-edit the JSON. Conventions to keep: opaque string session ids, FEN + 64-square board array, error envelope `{"error":{code,message}}`, status codes 201/200/204/400/404/409. Keep rules logic minimal (verification only), not full engine search.
