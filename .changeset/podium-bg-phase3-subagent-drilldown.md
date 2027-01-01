---
"agent-maestro": minor
---

Add read-only subagent transcript drill-down (`GET /api/v1/sessions/{id}/tasks/{taskId}/events`) across Codex, Antigravity, Claude Code, and GitHub Copilot CLI, with a parent-scoped child navigation stack, single active transcript SSE stream, centralized subagent mutation guards, and an optional **Show subagents** sidebar toggle (`GET /api/v1/sessions?includeSubagents=1`).
