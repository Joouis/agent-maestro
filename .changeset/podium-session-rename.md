---
"agent-maestro": patch
---

Add native session rename support in Podium (`/podium`) via `PATCH /api/v1/sessions/:id` for Codex (`thread/name/set` + `session_index.jsonl`), Claude Code (`custom-title` JSONL record), and GitHub Copilot CLI (`workspace.yaml` `name` + `user_named: true`), with inline rename controls in the session sidebar and transcript header.
