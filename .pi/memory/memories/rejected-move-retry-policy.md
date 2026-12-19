---
name: rejected-move-retry-policy
description: Illegal moves are retried, not fatal: server asks engine again (up to 3 attempts), passing rejection via choose(error=...) if supported; only 3 straight rejections end the game as draw.
metadata:
  updated: 2026-12-18
  status: consolidated
  evidence_session: 01a2899a-017d-77a8-b472-0c47a3ea8bd1
  type: decision
  created: 2026-12-18
  source: auto-extract
  origin: user
---

When a move is rejected as illegal, the server must return the error so the engine can retry or fix its move — not just end the game. In server.py's move loop: IllegalMove is logged as `[illegal move]` with the rejected move and attempt count, then the engine is asked again up to 3 attempts; if the engine's `choose()` accepts an `error=` parameter it receives the rejection message, otherwise it retries with same inputs. Only after 3 consecutive rejections does the game end as `draw (engine error)` (non-IllegalMove exceptions still end immediately as draw with traceback).

**Why:** user wants engines to be able to correct illegal moves instead of every rejection being game-ending.

**How to apply:** keep this retry semantics in any future changes to the move loop or engine protocol; engines that always return the same illegal move (e.g. test engine "bad"/t2 returning Qh5) will still end after 3 tries by design.