---
"agent-maestro": patch
---

Fix Gemini route compatibility with Antigravity CLI by routing `functionResponse` parts sent in `model`-role contents into user turns and emitting full empty SSE events (`\n\n`) for stream heartbeats.
