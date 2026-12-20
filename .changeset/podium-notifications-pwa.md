---
"agent-maestro": minor
---

Add Remote Push Notifications and Mobile PWA support for Podium (`/podium`): zero-dependency standard Web Push (RFC 8291 `aes128gcm` + RFC 8292 ES256 VAPID via built-in `node:crypto`), strict DNS-pinned SSRF-protected push delivery, credentialed Web App Manifest with optimized PWA icons and iOS safe-area support, minimal Service Worker (`sw.js`) for push display and deep-link navigation, strictly redacted lock-screen alerts, per-device event and mute controls (`approval`, `error`, opt-in `turnComplete`), multi-endpoint Portal fleet push aggregation with zero idle overhead when unsubscribed, local Away Mode responder integration, foreground browser notification fallback, and the **Agent Maestro: Clear Podium Push Subscriptions** command.
