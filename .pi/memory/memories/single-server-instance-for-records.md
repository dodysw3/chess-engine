---
name: Run one server instance per records/ store
description: "Multiple server.py instances sharing records/games.json race on games.tmp (FileNotFoundError kills play threads, games stall); extra test instances were killed 2026-12-18."
metadata:
  updated: 2026-12-18
  status: consolidated
  type: note
  created: 2026-12-18
  source: dream
  origin: assistant
---

Only one server.py instance may own a given records/ store. On 2026-12-18 three instances (ports 8080, 8150, 8152) shared records/games.json and all wrote the same games.tmp: one process replacing the tmp file while another wrote it raised FileNotFoundError, killing play_engine_game threads so games stalled in "active" state forever; cross-process last-writer-wins also lost games. The extra instances were test leftovers and were killed.

**Why:** The atomic-write snapshot (games.tmp → games.json) is atomic per process, not across processes.

**How to apply:** Before debugging stalled/lost games, check `pgrep -f server.py` for duplicate instances sharing the same records/ dir; kill extras or give each instance its own store.