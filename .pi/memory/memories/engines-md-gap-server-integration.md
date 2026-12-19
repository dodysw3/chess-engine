---
name: ENGINES.md integration section — simplified
description: "ENGINES.md integration is now minimal by design: registration is the integration (drop file in, restart, one curl to play); API detail lives in openapi/chess-api.yaml."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a289ad-5e73-77a8-b472-0c5d5479f887
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

(2026-12-18) ENGINES.md's server-integration section was deliberately simplified to three items: (1) the rule that offline `engines.battle` PGNs never show in the UI, only server-played games do; (2) registration IS the integration — the server runs the same discover(), so an engine author drops the file in, restarts, and runs one curl to play; (3) an escape-hatch pointer to openapi/chess-api.yaml / /docs for hand-played games and full API detail. All endpoint/payload/token detail was removed from ENGINES.md.

**Why:** User asked to make engine integration easier to implement; an engine author should read it as "write @register, run one curl."
**How to apply:** Don't re-add REST endpoint references to ENGINES.md; keep it minimal and point to openapi/chess-api.yaml for API specifics.
