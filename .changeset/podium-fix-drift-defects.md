---
"agent-maestro": patch
---

Fix four Podium reliability drift defects: mark remote rename, config update, and interrupt calls as mutations so post-dispatch timeouts return `504 endpoint_outcome_unknown` without marking peers unreachable; add write-drain stall eviction to the global SSE stream (`/api/v1/events`); handle `JsonlTailLimitError` gracefully in Copilot transcript polling while keeping unreadable sessions isolated; and honor `preserveFileless` when Copilot closes a diverged managed runtime before prompt dispatch.
