---
"agent-maestro": patch
---

Fix Podium child subagent stream error probing and foreground fallback removal notifications: abort and ignore stale child probe responses on view switches or transcript resets, recheck authentication on 401/403 origin/auth errors and reconnect when still valid, and deduplicate browser fallback error alerts when a failed session is removed.
