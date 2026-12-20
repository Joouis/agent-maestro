---
"agent-maestro": minor
---

Add Podium Phase 2 interactive control for Codex sessions, supporting follow-up messages (`turn/start`), mid-turn steering (`turn/steer`), turn interruption (`turn/interrupt`), inline approval and user-input cards over cursorless SSE events, shared daemon attachment for already-loaded threads (over Unix WebSocket JSON-RPC), lazy short-lived managed `codex app-server --stdio` runtimes with idle lock release, graceful writer-lock conflict handling with local Retry recovery, and DNS-rebinding Host validation on `/api/v1/*` and `/podium*` (LAN IP access to `/podium` or `/api/v1/*` now requires adding that origin to `agent-maestro.proxyServerCorsOrigins`).
