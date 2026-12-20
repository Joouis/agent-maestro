---
"agent-maestro": patch
---

Add Model, Reasoning Effort, and Permission Mode display and switching in Podium (`/podium`) across Codex, Claude Code, GitHub Copilot CLI, and Antigravity CLI via `GET /api/v1/agents/:agentId/config-options`, `GET /api/v1/sessions/:id/config-options`, and `PATCH /api/v1/sessions/:id/config`, with a compact toolbar below the composer (highlighting elevated-risk modes) and a read-only `Model · Effort` summary pill in the transcript header.
