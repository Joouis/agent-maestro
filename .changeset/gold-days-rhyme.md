---
agent-maestro: patch
---

Fix a macOS port conflict when two Agent Maestro instances bind to the same loopback address. The second instance now waits and takes over when the first exits.
