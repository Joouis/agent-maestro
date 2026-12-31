---
"agent-maestro": patch
---

Fix Codex and Claude Code background-task and subagent runtime handling in Podium: defer idle managed runtime release while background commands or subagents are active (with watcher-independent liveness/external-owner checks and a 30-minute inactivity ceiling for Claude Code), require explicit confirmation (`confirmBackgroundStop`) before deleting sessions with active background work, route managed Codex subagent approval/question requests to their parent session without blocking parent foreground controls, omit `forkedFrom` on Codex subagent rollouts, normalize Claude `<task-notification>` records as `agent_notice` events and drain queued messages after autonomous wake-up turns, and fix `collaboration.*` and `Task*` companion tool classifications.
