---
name: Rust engine qwen4-ub-iq4_xs-xhigh-rust lives in engines/qwen
description: "Rust engine qwen4-ub-iq4_xs-xhigh-rust in engines/qwen4-ub-iq4_xs-xhigh-rust/ (main.rs → ./engine, external.json). Budget: env CHESS_BUDGET_MS, default 800 ms — harness MAX_MOVE_TIME was cut to 1.0 s…"
metadata:
  type: decision
  created: 2026-12-18
  updated: 2026-12-18
  source: memory-tool
  status: consolidated
---

Rust engine qwen4-ub-iq4_xs-xhigh-rust in engines/qwen4-ub-iq4_xs-xhigh-rust/ (main.rs → ./engine, external.json). Budget: env CHESS_BUDGET_MS, default 800 ms — harness MAX_MOVE_TIME was cut to 1.0 s per move (engines/battle.py), so budget must stay < 1 s or SIGALRM fallback fires and the stale stdout line desyncs later plies (manifest symptom: "no legal move '<san>'"). GM-level upgrade 2026-12-18: passed/doubled/isolated pawns, rook open file, king shield, null move, LMR, check extensions, delta pruning, history, aspiration; TT 2^22. Sandbox clears env → overrides need sandbox:false. Gotcha: battle's board_to_fen emits turn as "white"/"black", not "w"/"b" — FEN parser accepts both.
