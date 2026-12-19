---
name: Do not run the full pytest suite or tests/test_time_limit.py
description: "Automated tests now run in isolated storage; the full tests suite passed without changing the live history. Keep the partial 655-game pre-verifier recovery snapshot at records/recovery-pre-verifier-R…"
metadata:
  type: note
  created: 2026-12-19
  updated: 2026-12-19
  source: memory-tool
  status: consolidated
---

Automated tests now run in isolated storage; the full tests suite passed without changing the live history. Keep the partial 655-game pre-verifier recovery snapshot at records/recovery-pre-verifier-RKsRKQ/games.json private and separate from corrected tournaments. Start each new season on a new CHESS_STATE_FILE path, since deleting only the primary triggers recovery of the prior games.
