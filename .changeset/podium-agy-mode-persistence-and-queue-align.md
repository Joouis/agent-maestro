---
"agent-maestro": patch
---

- Persist Antigravity CLI per-session `effort` and `permissionMode` selections (including `bypassPermissions`) in Podium's own metadata store (`~/.agent-maestro/podium-session-configs.json`) so reloading VS Code or restarting Agent Maestro restores and replays the previously chosen session settings.
- Vertically center the queue position badge with the message text and action buttons in Podium's queued messages tray.
