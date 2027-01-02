---
"agent-maestro": patch
---

Fix four Podium reliability edge cases: clean up federated SSE listeners when synchronous bootstrap snapshots overflow the queue, re-arm the Codex managed idle-release timer after failed `turn/steer` exits, guard remote session stream 502 status updates with `sseOpenEpoch`, and tolerate concurrent `ENOENT` in Copilot session subtree deletion.
