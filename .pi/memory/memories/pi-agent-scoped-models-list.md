---
name: pi-agent-scoped-models-list
description: "Pi Ctrl+P scope: Qwen4 Unbound high and GPT-6.3 Astra; GPT-6.2 Sol medium removed at the user's request."
metadata:
  updated: 2026-12-19
  status: provisional
  evidence_session: 01a28c60-3882-7625-b226-cfdf9aa0a7c0
  type: note
  created: 2026-12-19
  source: auto-extract
  origin: user
---

The current Pi Ctrl+P cycle in `~/.pi/agent/settings.json` contains `strata-qwen4-vision/qwen4-unbound-iq4_xs:high` and `openai-codex/gpt-6.3-astra`. The user asked to remove `openai-codex/gpt-6.2-sol:medium` from the cycle, and the assistant reported completing the removal. Astra was added without a pinned thinking level; its modelThinkingLevels and compaction overrides were left in place.

**How to apply:** Treat this as the scope of the Ctrl+P cycle, not a list of all installed or selectable models.
