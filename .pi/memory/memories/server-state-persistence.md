---
name: server-state-persistence
description: "server.py autoreloads on code change; game states persist via JSON snapshots in records/ so reloads don't lose games."
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a288e9-ba52-77a8-b472-0be3891825ed
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

The dev server (`server.py`) auto-reloads on code changes (stdlib-only watcher, opt out with `--no-reload`), and the user explicitly required that game state survive reloads: state is persisted as JSON snapshots under `records/`, saved on every mutation (create/move/delete) and loaded at startup.

**Why:** process restart from autoreload would otherwise reset the in-memory game store; user said "make sure it persist the state so that it wont lost the game states."

**How to apply:** any new stateful mutation in the server must also write the snapshot; don't reintroduce purely in-memory-only state without persisting it.
