---
name: External engines: any-language processes registered in <repo
description: "External engines: any-language processes registered in <repo>/external.json (cmd, dir, timeout, sandbox), driven by engines/sandboxed.py SandboxedEngine over JSON-lines stdin/stdout; sandboxed by bwr…"
metadata:
  type: decision
  created: 2026-12-18
  updated: 2026-12-18
  source: memory-tool
  status: consolidated
---

External engines: any-language processes registered in <repo>/external.json (cmd, dir, timeout, sandbox), driven by engines/sandboxed.py SandboxedEngine over JSON-lines stdin/stdout; sandboxed by bwrap (ro /usr /bin /lib, engine dir rw at /engine, no net/pids, rlimits). discover() auto-loads the manifest. Protocol: {"type":"choose",fen,turn,legal_moves,ply,error} -> {"type":"move",san|from/to/promotion}.
