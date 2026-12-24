---
"agent-maestro": patch
---

Stop writing client context-window and auto-compaction overrides from the Claude Code, Codex, and Grok Build configurators so each client uses its built-in defaults, while keeping the `[1m]` suffix for Claude Code's 1M tier. Rerunning setup removes `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, top-level `model_context_window` (Codex), and `[model."agent-maestro"].context_window` (Grok Build) regardless of who set them, and clears `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` only when it matches the legacy `"85"` default.
