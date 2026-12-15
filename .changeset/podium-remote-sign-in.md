---
agent-maestro: major
---

Require Admin authentication for remote Podium and control APIs, including private tunnels. Remote inference requires an API key. Direct local clients now need an Admin key for control only if configured and a model credential only when an LLM key is set. Configure both keys to protect both services locally.
