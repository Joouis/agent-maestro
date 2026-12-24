---
"agent-maestro": patch
---

Stop writing client context-window and auto-compaction overrides from the Claude Code, Codex, and Grok Build configurators so new setups use each client's built-in defaults, while keeping the `[1m]` suffix for Claude Code's 1M tier. Existing overrides in user config files are left untouched; remove previously written `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, Codex `model_context_window`, or Grok Build `context_window` entries manually if you want to switch back to client defaults.
