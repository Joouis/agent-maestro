---
"agent-maestro": patch
---

Fix Podium session loading on oversized JSONL transcripts, remove false-positive probe warnings, and add New Chat CLI guidance:

- Stream-split lines per chunk in `JsonlTailer` (skipping >32 MiB single lines with a diagnostic warning and guarding >256 MiB unread spans to protect extension host memory) and isolate per-session failures across Copilot and Antigravity probing, listing, and live rescans so one oversized or unreadable transcript cannot blank out an agent's session list. Also cap Copilot and Antigravity Doctor probe counts at 50 (`50+`), matching Codex and Claude Code.
- Stop emitting false-positive `not readable` and `CLI not found` warnings for Codex/Claude when only a parent config directory exists without a sessions/projects subdirectory, distinguish fresh CLI installs (`No sessions yet`) from unreadable storage in Doctor, and strip quotes / merge duplicate mixed-case `PATH` keys on Windows CLI discovery.
- Replace the raw sidebar empty-state warning text wall with a compact banner linking to Doctor, shorten `Environment Doctor` to `Doctor`, label the New Chat selector `Agent CLI`, and add an accessible explanation in New Chat clarifying that starting new chats requires each agent's CLI on `PATH` (and a full VS Code restart after installation) even when Desktop sessions are visible.
