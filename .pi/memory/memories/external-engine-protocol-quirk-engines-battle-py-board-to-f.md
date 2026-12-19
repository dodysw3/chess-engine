---
name: External-engine protocol quirk: engines/battle.py board_to_f
description: "External-engine protocol quirk: engines/battle.py board_to_fen() puts the full word \"white\"/\"black\" (not \"w\"/\"b\") in the FEN's turn field, and ep as square or \"-\"; engines must accept both forms. Als…"
metadata:
  type: note
  created: 2026-12-19
  updated: 2026-12-19
  source: journal-materialize
  status: consolidated
---

External-engine protocol quirk: engines/battle.py board_to_fen() puts the full word "white"/"black" (not "w"/"b") in the FEN's turn field, and ep as square or "-"; engines must accept both forms. Also chess/verifier.py castling check is lenient (tests attacks FROM the destination square), so a stricter engine is safe. qwen4-ub-iq4_xs-high-go (Go, engines/qwen4-ub-iq4_xs-high-go/, budget via --budget-ms, registered in external.json timeout 12) validated against Ethereal standard.epd (all 127 positions) and startpos perft 1-6.
