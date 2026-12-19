---
name: watch-page-no-store-cache-control
description: "/watch must send Cache-Control: no-store; stale browser cache of /watch was the cause of the static score display"
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a2898c-d93b-77a8-b472-0c37b0a71cd5
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

server.py sends `Cache-Control: no-store` on the `/watch` page so browsers never heuristically cache it. A stale cached /watch page (serving the old client-side material-count score) was the reason the watch-page score appeared static even though the server pushed correct `score.cp` per move.

**Why:** Without a Cache-Control header the browser caches /watch and can serve an old page after server/HTML updates.

**How to apply:** Any new HTML-serving route (especially /watch) must set `Cache-Control: no-store`; when a UI change "doesn't appear", check browser cache before suspecting the server pipeline.
