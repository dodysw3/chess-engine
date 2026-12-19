---
name: TS engine qwen4-ub-iq4_xs-high-ts lives in engines/qwen4-ub-
description: "TS engine qwen4-ub-iq4_xs-high-ts lives in engines/qwen4-ub-iq4_xs-high-ts/engine.ts, run by bun (not node: node aborts under sandboxed.py's 1 GiB RLIMIT_AS; bun also needs nproc>256 because the box …"
metadata:
  type: decision
  created: 2026-12-18
  updated: 2026-12-18
  source: memory-tool
  status: consolidated
---

TS engine qwen4-ub-iq4_xs-high-ts lives in engines/qwen4-ub-iq4_xs-high-ts/engine.ts, run by bun (not node: node aborts under sandboxed.py's 1 GiB RLIMIT_AS; bun also needs nproc>256 because the box has ~1900 user threads). external.json entry uses cmd ["bun","engine.ts"], sandbox false, as_bytes 4 GiB, nproc 8192, timeout 12; budget default 750 ms (battle.py SIGALRM caps at 1.0 s and stale replies desync games). sandboxed.py gained per-engine as_bytes/nproc overrides. battle's board_to_fen writes turn as "white"/"black" words, so FEN parsers must accept those, not just w/b.
