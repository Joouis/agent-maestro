---
"agent-maestro": patch
---

Isolate GitHub Copilot subagent records across live normalization and forks, fix Copilot shell inspection exit-code parsing, parse Copilot and Antigravity background-task completion notices into opt-in `agent_notice` events, defer Antigravity idle runtime release while managed background work is active, and guard Antigravity permission restarts and Copilot/Antigravity session deletion against active managed background tasks.
