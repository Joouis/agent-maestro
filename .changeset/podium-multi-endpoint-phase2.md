---
"agent-maestro": minor
---

Add mobile camera QR scanning for Podium endpoint pairing and improve sleeping/offline machine resilience:

- Add a camera-only **Scan QR** action beside the Endpoint URL field in **Endpoints** (Add and Edit) using native `BarcodeDetector` when supported and a lazy-loaded `jsqr` fallback for iOS WebKit and other browsers, with strict HTTP(S) payload validation and immediate `MediaStreamTrack` cleanup on scan, close, `Escape`, unmount, or backgrounding.
- Classify sleeping/stopped saved Private Dev Tunnels as retryable `unreachable` (`tunnel_offline`) during background SSE reconnect and foreground reads instead of terminal `auth_error`, preserving capped exponential backoff (`1s → 30s`) and auto-recovery while keeping `tunnel_sign_in_required` as `auth_error`.
- Add throttled `POST /api/v1/endpoints/wake` (5-second per-endpoint cooldown) triggered on tab visibility return, sidebar Refresh, and offline transcript Retry.
- Separate Action Required alerts from calm Offline/Sleeping indicators in the sidebar (showing an `online/total` count on **Endpoints**, a compact machine switcher beside **Filters**, and accurate cached-session-list copy when opening a session on an offline machine).
