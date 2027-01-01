---
"agent-maestro": minor
---

Add bounded plain-text background task log previews (`POST /api/v1/sessions/{id}/tasks/{taskId}/output`), deterministic managed-only task stop and subagent turn-interrupt controls (`POST /api/v1/sessions/{id}/tasks/{taskId}/stop`, federated behind `task_controls_v1`), and subagent approval origin routing with clickable origin deep-link badges across Claude Code, GitHub Copilot CLI, and Antigravity CLI.
