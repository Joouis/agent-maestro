---
"agent-maestro": minor
---

Add Podium message queues across Claude Code, GitHub Copilot, Antigravity CLI, and Codex.

- Queue follow-up messages while a turn is running, with inline edit, move up/down reorder, delete, and clear in the queue tray above the composer.
- Persist host-side queues for Claude Code, GitHub Copilot, and Antigravity CLI in `~/.agent-maestro/podium-queues.json`, automatically pausing on turn failure, Stop, busy lock, restart, or uncertain delivery with one-click **Continue** (or **Dismiss** / **Send again** for uncertain delivery).
- Integrate Codex's native `thread/queue/*` backend alongside mid-turn **Steer**, with cold-thread inspection, **Start next**, and permission-override enforcement before waking queued items.
- Support queue inspection, mutations, and live `queue_state` SSE updates across federated remote endpoints.
