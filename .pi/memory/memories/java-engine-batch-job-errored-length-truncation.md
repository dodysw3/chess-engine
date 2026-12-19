---
name: java-engine-batch-job-errored-length-truncation
description: Java engine batch job (03-high-qwen4-ub-iq4_xs-high-java) errored at turn 11 with post-acceptance 'length' truncation; needs rerun
metadata:
  updated: 2026-12-19
  status: consolidated
  evidence_session: 01a28a59-295e-7600-9b85-e2923f61fa1b
  type: task
  created: 2026-12-18
  source: auto-extract
  origin: assistant
---

In the run_batch_rpc.py batch (3 jobs vs one `pi --mode rpc` subprocess), jobs 1 (C) and 2 (C++) completed ok, but job 3 — stem `03-high-qwen4-ub-iq4_xs-high-java` — errored at turn 11 with a post-acceptance `length` truncation, leaving results/03-high-qwen4-ub-iq4_xs-high-java.md empty (0 B).

**Why:** The Java engine job never produced engine output; the cause was still under investigation at session end.

**How to apply:** The Java engine at engines/qwen4-ub-iq4_xs-high-java is incomplete — rerun/fix that job before treating the java stem as done; if `length` truncation recurs, check max-output/token limits in the rpc job config.
