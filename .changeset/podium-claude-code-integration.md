---
"agent-maestro": minor
---

Add Podium Phase 3a Claude Code integration, supporting live watch of local Claude Code sessions (`~/.claude/projects/*/*.jsonl`), configurable `agent-maestro.claudeHome` directory override, lazy managed interactive control (`claude -p --resume <id>` over SDK `stream-json` stdio) with follow-up messages, unified Stop interruption, inline session-scoped tool/file approval cards, multi-select and cancellable `AskUserQuestion` cards, and live external-process conflict detection with Retry recovery.
