# Podium Remote Notifications & Mobile PWA — Design Spec

- **Status:** Approved (Post 3-Round Review Council Convergence)
- **Date:** 2026-12-12
- **Target branch:** `v3`
- **Owner:** Agent Maestro Podium

---

## 1. Motivation & User Problem

Agent Maestro Podium (`/podium`) lets developers monitor and control local and federated remote coding agents (Codex, Claude Code, GitHub Copilot CLI, Antigravity CLI) over VS Code Dev Tunnels. Two gaps currently prevent reliable step-away mobile usage:

1. **No background alerts when a phone is locked or a browser tab is closed:** Podium streams updates via SSE (`/api/v1/events`), which iOS Safari and Android Chrome suspend within seconds once backgrounded or locked.
2. **No installable mobile PWA shell:** iOS 16.4+ requires a web app to be added to the Home Screen as a standalone PWA before granting notification permissions or delivering Web Push messages, and both iOS and Android benefit from standalone full-screen chrome, home-screen icons, and safe-area padding.

**Goal:** Turn `/podium` into an installable mobile/desktop **PWA** backed by **zero-account, zero-dependency standard Web Push (VAPID + RFC 8291 `aes128gcm`)** with optional **foreground browser Notification fallback**, **per-device event preferences**, **strictly redacted lock-screen payloads**, and **multi-endpoint Portal aggregation** — while preserving **strict zero idle overhead** whenever no active unmuted push subscriptions exist.

---

## 2. Core Product Decisions & Scope

| Dimension                                                        | Normative Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Push Protocol**                                                | Standard Web Push (**RFC 8030** delivery + **RFC 8291** `aes128gcm` payload encryption + **RFC 8292** VAPID ES256 JWT) implemented directly on Node's built-in `node:crypto` + `node:net`/`node:tls`/`node:http`/`node:https` (**0 new runtime npm dependencies**, 0 third-party accounts).                                                                                                                                                                                                                                                                                                                                           |
| **Per-Port VAPID Identity & Independent Persistence**            | VAPID ECDSA P-256 keypairs (`agent-maestro.podiumVapidKeypair.<port>`), auth revision secrets (`agent-maestro.podiumPushAuthState.<port>`), and subscription secrets (`agent-maestro.pushSubSecret.<port>.<id>.<secretRef>`) are stored per `ProxyServer` port in VS Code `SecretStorage`. Subscription metadata is persisted in an independent per-port JSON file under `context.globalStorageUri` (`podium-push-subs-<port>.json`, atomic temp+rename `0o600`), avoiding VS Code `ExtensionMemento` whole-object overwrite races across multi-window distinct-port instances and eliminating cross-port VAPID initialization races. |
| **Per-Device Channel Ownership (Web Push vs. Browser Fallback)** | One notification owner per browser: when this browser has an active, healthy, unmuted Web Push subscription on this origin, local foreground notification fallback is **suppressed**. When Web Push is unsupported, unsubscribed, or its push gateway is unreachable (e.g., `fcm.googleapis.com` blocked), an opt-in browser fallback emits OS notifications from an open Podium tab when hidden or viewing a different session, honoring the same event/mute preferences and using the same deterministic redacted `tag` format (`podium-<kind>-<16-hex>`) so OS notification centers collapse duplicates across multiple open tabs. |
| **Configurable Events (Per-Device Subscription)**                | Stored per subscription: `approval` (**default `true`** — command/file approval or user input question), `error` (**default `true`** — session runtime error or pre-history terminal failure), `turnComplete` (**default `false`** — `running` → `idle`, opt-in to avoid noise). Plus `muted` (**default `false`** — Do Not Disturb).                                                                                                                                                                                                                                                                                                 |
| **Lock-Screen Privacy (Strictly Redacted)**                      | Payloads **never** contain shell commands, file paths, prompts, session titles, error stacks, assistant prose, or free-form endpoint names. Default display text is built strictly from validated enums: agent display name (`Codex`, `Claude Code`, `Copilot`, `Antigravity`) + event label (`Approval needed`, `Input needed`, `Run error`, `Reply finished`) + static `"Remote · "` prefix when `endpointId !== "local"`. Body is fixed static text (`Tap to review in Podium.`).                                                                                                                                                  |
| **Multi-Endpoint Portal Aggregation**                            | Because all enrollments pass `checkFederationAccess(c)` (§4.2), any active AM port owner with `≥ 1` active, auth-matched, unmuted, healthy push subscription automatically runs background `SessionHub` watchers AND `EndpointManager` upstream peer SSE connections (while background delivery is key-eligible) to push events from Local + enabled remote AM endpoints even with `0` browser tabs open.                                                                                                                                                                                                                             |
| **Zero-Idle & Single-Owner Invariant**                           | When `0` active eligible push subscriptions exist (or when a VS Code window is a passive port-monitoring standby window whose `ProxyServer.start()` took `"skip"`), **0** background watchers, **0** peer SSE connections, **0** timers, and **0** `SecretStorage` reads occur.                                                                                                                                                                                                                                                                                                                                                       |
| **Offline Caching Non-Goal**                                     | Service Worker (`/podium/sw.js`) registers **no `fetch` handler** — it handles only `install`, `activate`, `push`, `notificationclick`, and `pushsubscriptionchange`, ensuring zero interference with SSE streams, cookies, CSP headers, or extension updates.                                                                                                                                                                                                                                                                                                                                                                        |

---

## 3. Architecture Overview

```mermaid
flowchart LR
  subgraph PrimaryHost["Primary AM Host (Active Port Owner / Notification Portal)"]
    Hub["SessionHub (Local Drivers)"]
    EPM["EndpointManager (Peer Hub)"]
    NM["NotificationManager"]
    Crypto["webPushCrypto.ts (RFC 8291/8292)"]
    Transport["pushTransport.ts (Pinned Socket HTTPS)"]
    Routes["podiumRoutes.ts (/api/v1/notifications/*)"]
    Static["staticRoutes.ts (manifest, sw.js, icons)"]
    Secrets["VS Code SecretStorage (port-scoped VAPID, auth rev, sub keys)"]
    Disk["globalStorageUri/podium-push-subs-port.json (atomic 0o600)"]
  end

  Peer["Remote AM Peer(s)"] -->|Peer SSE scope=local| EPM
  Hub -->|SessionDelta| NM
  EPM -->|EndpointManagerEvent| NM
  NM --> Secrets
  NM --> Disk
  NM --> Crypto --> Transport -->|Pinned Direct HTTPS POST| Gateway["Push Gateway (APNs / FCM / Autopush)"]
  Gateway -->|Wake SW| SW["Service Worker (/podium/sw.js)"]
  SW -->|notificationclick| SPA["Podium PWA (/podium?session=...)"]
  SPA -->|REST + SSE| Routes
```

---

## 4. Security, SSRF, Auth, & Privacy Invariants

### 4.1 Dedicated Push URL Validator & VS-Code-Patch-Proof Pinned Socket Transport (`pushTransport.ts`)

Web Push `subscription.endpoint` is client-supplied and causes the server to issue outbound HTTPS POST requests. It MUST NOT reuse `normalizeAndValidateEndpointUrl()` (which rejects `?` query strings and permits RFC1918/loopback IPs for peer LAN/Tailscale hosts).

Implement **`isBlockedPushIpv4Uint32`**, **`isBlockedPushIp`**, **`normalizeAndValidatePushEndpointUrl`**, and **`sendWebPushRequest`** in `src/server/notifications/pushTransport.ts`:

1. **`isBlockedPushIpv4Uint32(addr)` & `isBlockedPushIp(rawIp)`:**
   - Reject `%` zone IDs and unparseable addresses immediately.
   - **Blocked IPv4 ranges** (`isBlockedPushIpv4Uint32`):
     - `0.0.0.0/8` (unspecified), `10.0.0.0/8` (RFC1918), `100.64.0.0/10` (CGNAT incl. `100.100.100.200`), `127.0.0.0/8` (loopback), `169.254.0.0/16` (link-local / cloud IMDS), `172.16.0.0/12` (RFC1918), `192.0.0.0/24` (IETF protocol), `192.0.2.0/24` (TEST-NET-1), `192.88.99.0/24` (6to4 relay), `192.168.0.0/16` (RFC1918), `198.18.0.0/15` (benchmarking), `198.51.100.0/24` (TEST-NET-2), `203.0.113.0/24` (TEST-NET-3), `224.0.0.0/4` (multicast), `240.0.0.0/4` (reserved / broadcast).
   - **Blocked IPv6 ranges** (128-bit `BigInt` canonical expansion via `parseIpv6ToBigInt`):
     - Unconditionally block:
       - `::/96` (unspecified `::`, loopback `::1`, and IPv4-compatible `::a.b.c.d`)
       - `::ffff:0:0:0/96` (RFC 2765 IPv4-translated / SIIT — distinct from `::ffff:0:0/96` IPv4-mapped below)
       - `64:ff9b:1::/48` (RFC 8215 local-use NAT64)
       - `100::/64` (discard)
       - `2001::/32` (Teredo)
       - `2001:2::/48` (benchmarking)
       - `2001:10::/28` & `2001:20::/28` (ORCHID / ORCHIDv2)
       - `2001:db8::/32` & `3fff::/20` (documentation)
       - `fc00::/7` (ULA, incl. AWS IPv6 IMDS `fd00:ec2::254`)
       - `fe80::/10` (link-local)
       - `fec0::/10` (deprecated site-local)
       - `ff00::/8` (multicast)
     - **Embedded IPv4 unwrapping MUST call `isBlockedPushIpv4Uint32`**: unwrap `::ffff:0:0/96` (IPv4-mapped, low 32 bits), `64:ff9b::/96` (well-known NAT64, low 32 bits), and `2002::/16` (6to4, bits 16..47) and reject if the embedded IPv4 matches `isBlockedPushIpv4Uint32`.
2. **`normalizeAndValidatePushEndpointUrl(rawUrl, options?)`:**
   - Pre-parse guard (before `new URL()`): trim, require `1..2048` chars, reject ASCII control chars (`[\x00-\x1f\x7f]`), whitespace, `\`, and `#`.
   - Split `afterScheme` at the **earliest** of `/` or `?` to isolate `rawAuthority` cleanly, and isolate `rawPath` strictly up to `?` (before `rawQuery`):
     - Reject `@` or `%` in `rawAuthority`.
     - Reject raw `.` or `..` path segments and encoded traversal (`%2e`, `%2f`, `%5c`, case-insensitive) in `rawPath` **only** — preserving opaque query parameters (`?token=...`) verbatim.
   - Parse via `new URL(trimmed)`:
     - Require `protocol === "https:"` in production.
     - Under programmatic test-only `allowLoopbackForTesting === true`: permit `http:` or `https:` **strictly** when `bareHostname` is loopback (`127.0.0.1`, `::1`, or `localhost`); all non-loopback hosts still require `https:` and are checked against `isBlockedPushIp`.
     - Reject `username`, `password`, `hash`, empty `hostname`, and `%` in `hostname`.
     - **Eager IP-literal check:** If `net.isIP(bareHostname) !== 0`, validate immediately against `isBlockedPushIp` (or strict loopback-only `127.0.0.0/8` / `::1` when `allowLoopbackForTesting`).
     - Compute canonical `endpointUrl` (`${parsed.protocol}//${host}${parsed.pathname}${parsed.search}` with default `:443`/`:80` stripped and hostname lowercased), `requestPath = parsed.pathname + parsed.search`, and `endpointHash = sha256(endpointUrl)`.
3. **VS-Code-Patch-Proof Pinned Direct Socket Transport (`sendWebPushRequest`):**
   - VS Code's `proxyResolver.ts` monkey-patches `http.request` and `https.request` globally via `vscode-proxy-agent` (saving unpatched copies on `__vscodeOriginal`), which can override `agent: false` under `http.proxySupport: "override"`.
   - **Solution — Explicit Pre-Verified IP Dial via `createConnection` + Unpatched Request + Pre-Write Exact Peer Assertion:**
     1. Resolve the target hostname via `dns.promises.lookup(bareHostname, { all: true, verbatim: true })` (injectable for tests), or use the validated IP literal directly when `net.isIP(bareHostname) !== 0`.
     2. Validate **every** returned A/AAAA record against `isBlockedPushIp` (or strict loopback-only `127.0.0.0/8` / `::1` under `allowLoopbackForTesting` for loopback hosts). Fail closed with `PushSsrfError` if empty or if **any** record is blocked.
     3. Use a dedicated per-request `http.Agent` / `https.Agent` (`keepAlive: false`) whose `createConnection` dials the selected `pinned.address` literal directly via `tls.connect({ host: pinned.address, port: target.port, servername: tlsServername, rejectUnauthorized: true, family: pinned.family })` (or `net.connect({ host: pinned.address, port: target.port, family: pinned.family })` for loopback HTTP test harness), invoking `(https.__vscodeOriginal?.request ?? https.request)` / `(http.__vscodeOriginal?.request ?? http.request)` so `vscode-proxy-agent` never replaces the agent or redirects to a proxy.
     4. **Pre-write exact-IP defense-in-depth assertion:** Inside `createConnection`, attach `socket.prependOnceListener("connect", verifyPeer)` (and `"secureConnect"` for TLS) **before** returning the socket to `ClientRequest`. `verifyPeer` normalizes `socket.remoteAddress` (unwrapping IPv4-mapped `::ffff:` when comparing) and destroys the socket with `PushSsrfError` if `socket.remoteAddress` is absent, fails the push IP predicate, or does not equal the normalized selected `pinned.address` — guaranteeing zero HTTP bytes ever flush to an unverified peer.
     5. Explicitly set `Host: target.host` and TLS `servername: net.isIP(target.bareHostname) === 0 ? target.bareHostname : undefined` with `rejectUnauthorized: true`.
     6. **No redirects followed** (`3xx` → `gateway_redirect`).
     7. **Full-response deadline (`10_000 ms`)** covering DNS, connect, TLS, write, headers, and full response body read, plus a **hard response body cap (`16 KiB`)**; raw upstream response bodies are never returned to the browser.
     8. **Corporate proxy hint:** If direct dialing fails pre-dispatch with a network error while `hasApplicableEnvProxy(target, env)` is true, return `code: "proxy_unsupported"`.

### 4.2 Access Gate, Non-Repeating Keyed Auth Revision, & Independent Per-Port Storage

#### Access Gate (Unified with Task 5)

All `/api/v1/notifications/*` routes sit under `/api/v1/*` (`createAdminAuthMiddleware` applies) and enforce:

1. **1-hop peer isolation (unconditional):** Reject any request where `isPeerScopedRequest(c)` (`X-AM-Peer-Hop` or `?scope=local`) with `400 { code: "peer_hop_forbidden" }`.
2. **Notification management access (`checkFederationAccess(c)`):**
   - Returns `true` ONLY when:
     - `apiKeys.admin.status === "set"` (caller already authenticated by `createAdminAuthMiddleware`), **OR**
     - `apiKeys.admin.status === "unset" && apiKeys.llm.status === "unset"` **AND** the request is strictly local loopback (`127.0.0.1`/`::1`, strict loopback `Host`, zero `X-Forwarded-*` / `Forwarded` / `Via` headers).
   - **When `checkFederationAccess(c)` is `false` (keyless non-loopback tunnel/LAN):**
     - `GET /api/v1/notifications/config` returns `200 { notificationsAllowed: false, notificationsReason: "admin_key_required", vapidPublicKey: null, vapidReady: false, authRequired: false, subscriptions: [] }` without reading `SecretStorage` or exposing saved subscriptions.
     - All other routes fail closed with `403 { code: "notifications_admin_key_required", message: "Set a local Admin API Key in VS Code before enabling push notifications over a tunnel or LAN" }`.
     - Frontend `web/src/api.ts` excludes `"notifications_admin_key_required"` from `isAuthOrOriginError()`.
   - When `checkFederationAccess(c)` is `true`, `authRequired` in `GET /config` equals `apiKeys.admin.status === "set"` (matching `EndpointManager.getLocalNodeInfo().authRequired`).
3. **Background Delivery Eligibility, Non-Repeating Keyed Auth Revision, & Middleware-Stamped Admission Generation:**
   - **Background delivery eligibility predicate** (`isBackgroundDeliveryEligible(apiKeys)`):
     - Matches `checkAdminAccess` (`authMiddleware.ts:167-188`):
       - `apiKeys.admin.status === "set"` → **eligible**.
       - `apiKeys.admin.status === "unset" && apiKeys.llm.status === "unset"` → **eligible**.
       - Otherwise (`admin === "locked"`, OR `admin === "unset" && (llm === "set" || llm === "locked")`) → **ineligible**.
   - **Non-repeating keyed auth revision in `SecretStorage` (`agent-maestro.podiumPushAuthState.<port>`):**
     - Solves ordinary reload preservation, offline brute-force protection, AND `unset -> set -> unset` non-resurrection simultaneously:
     - Stored in `SecretStorage` as `{ v: 1, revisionId: <UUIDv4>, hmacKey: <32-byte random hex>, adminKeyMac: <HMAC-SHA256(hmacKey, adminKey) | "unset"> }`.
     - Each subscription stores ONLY the opaque UUIDv4 `authRevisionId` in metadata (zero Admin API Key hash or brute-forceable material ever touches plaintext disk).
     - On lazy reconciliation (only when `> 0` subscriptions exist or when enrolling a subscription — zero `SecretStorage` I/O at activation when 0 subscriptions exist):
       - If `apiKeys.admin.status === "locked"`: `currentAuthRevisionId = null` (fail closed; all devices treated as `reauthRequired: true`; enrollment rejected `503` by `createAdminAuthMiddleware` and defensively inside `NotificationManager`).
       - Otherwise compute `expectedMac = apiKeys.admin.status === "set" ? hmacSha256(stored.hmacKey, apiKeys.admin.value) : "unset"` and compare with `constantTimeEqual(stored.adminKeyMac, expectedMac)`.
       - If equal: retain `stored.revisionId` unchanged (ordinary VS Code reload/restart with the same Admin key keeps all devices active).
       - If unequal (any real transition: `unset -> set`, `set -> rotated`, or `set -> unset`, whether live or while stopped): mint a **brand-new non-repeating UUIDv4 `revisionId`** + fresh 32-byte `hmacKey`, persist to `SecretStorage`, and update `currentAuthRevisionId`. Because `revisionId` never repeats, a device enrolled keyless cannot regain authorization after `unset -> set -> unset`.
       - If `podiumPushAuthState.<port>` is missing/lost while subscriptions exist, minting a fresh `revisionId` fails closed (every existing subscription becomes `reauthRequired: true`).
     - A subscription is auth-matched ONLY when `currentAuthRevisionId !== null && constantTimeEqual(sub.authRevisionId, currentAuthRevisionId)`.
   - **Middleware-stamped `authGeneration` (closing async body-parse races):**
     - `NotificationManager` maintains an in-memory monotonic `authGeneration` counter (never persisted, never reset on `start()`, incremented on every `onApiKeysChanged()` and `stop()`).
     - A synchronous middleware mounted on `/api/v1/notifications/*` immediately after `createAdminAuthMiddleware` (strictly BEFORE `@hono/zod-openapi` / Hono asynchronously reads `req.json()`) stamps `c.set("notificationAuthGeneration", notificationManager.authGeneration)`.
     - Both normal enrollment AND `replaceOnly: true` worker renewal pass that middleware-captured `admittedAuthGen` into `NotificationManager`, which re-verifies `admittedAuthGen === this.authGeneration` inside `withMutationLock` right before committing (rejecting with `409 { code: "auth_state_changed" }` if keys changed mid-request).
     - `ProxyServer.updateApiKeys()` notifies `notificationManager.onApiKeysChanged()` on ANY change to `admin` OR `llm`, incrementing `authGeneration`, clearing the pending push job queue, aborting all in-flight push `AbortController`s, re-reconciling `podiumPushAuthState.<port>` & Portal watchers, and firing `onApprovalResponderChange`.
     - Every queued push job captures `{ authGeneration, secretRef, authRevisionId }` and re-verifies all three immediately before socket dispatch AND inside `withMutationLock` before recording ANY delivery outcome (`2xx`, `404`/`410`, `401`/`403`, `400`/`413`, `429`/`5xx`).
   - **Browser Sign-Out (`App.tsx:handleLogout`):**
     - Before calling `logoutSession()` (while the `am_session` cookie is still valid), if this browser has a known subscription ID in `localStorage` (`podium.pushSubscriptionId`) or matches via `lookup` on a local `PushSubscription`, `handleLogout` best-effort calls `DELETE /api/v1/notifications/subscriptions/:id`, calls local `pushSubscription.unsubscribe()`, and clears `podium.pushSubscriptionId`, `podium.pushLastSyncedEndpoint`, and `podium.browserFallbackNotifications`. Other devices remain unaffected.

#### Independent Per-Port Disk Persistence & Split Secrets

1. **Independent Per-Port Subscription File (`<globalStoragePath>/podium-push-subs-<port>.json`):**
   - Avoids VS Code `ExtensionMemento` (`globalState`) whole-object overwrite races across windows running on different ports.
   - Written exclusively inside `withMutationLock` via atomic staging file + `fs.rename` (`0o600` on POSIX).
   - Within the same port, `analyzePortUsage(port)` ensures strictly one VS Code window owns the port (`"use"` branch); standby windows on the same port take `"skip"` and keep `NotificationManager` completely stopped. When a standby window later takes over the port (`ProxyServer.ts:1382`), `NotificationManager.start()` reloads `podium-push-subs-<port>.json` from disk and clears in-memory secret caches before evaluating watchers.
   - Unit tests and standalone harnesses can inject `notificationOptions.storageDir` (falling back to an isolated temp/in-memory store when `context.globalStorageUri` is absent).
2. **Per-Port VAPID Keypair (`context.secrets`, key `agent-maestro.podiumVapidKeypair.<port>`):**
   - Scoping VAPID per port eliminates cross-window cross-port first-creation races because each port has a single active owner serializing creation inside `withMutationLock` + `vapidInitPromise`.
   - JSON envelope `{ v: 1, publicKey: "<87-char base64url 65-byte uncompressed point>", privateKeyJwk: { kty: "EC", crv: "P-256", x, y, d } }`.
   - On load: validate `v === 1`, normalize `x`/`y`/`d` to 32-byte padded `base64url`, import `privateKeyJwk` via `crypto.createPrivateKey({ key: privateKeyJwk, format: "jwk" })`, assert derived uncompressed public key equals `publicKey`.
   - On `SecretStorage` throw → fail closed `503 { code: "notifications_secret_locked" }`. On corrupt envelope → fail closed `503 { code: "notifications_secret_corrupt" }` (recoverable via `Clear Podium Push Subscriptions`).
3. **Subscription Metadata (`podium-push-subs-<port>.json`, `MAX_PUSH_SUBSCRIPTIONS = 16`):**
   ```ts
   export interface NotificationPreferences {
     approval: boolean; // default true
     error: boolean; // default true
     turnComplete: boolean; // default false
     muted: boolean; // default false
   }

   export interface StoredPushSubscriptionMeta {
     id: string; // random /^[a-z0-9]{10,16}$/
     endpointHash: string; // SHA-256 hex of normalized endpoint URL (server-internal)
     endpointHost: string; // display hostname only (e.g. "web.push.apple.com")
     registeredOrigin?: string; // origin at enrollment to detect Dev Tunnel URL changes
     authRevisionId: string; // opaque UUIDv4 matching SecretStorage podiumPushAuthState.<port>.revisionId
     label: string; // sanitized 1..60 chars (control & bidi chars stripped)
     secretRef: string; // UUIDv4 revision key for SecretStorage
     preferences: NotificationPreferences;
     createdAt: string;
     updatedAt: string;
     lastAcceptedAt?: string; // last HTTP 2xx gateway acceptance timestamp (reset on endpoint/key replacement)
     lastErrorAt?: string;
     lastErrorCode?: string;
     consecutiveFailures: number;
   }
   ```
   - `PushSubscriptionPublicView` exposes ONLY `id`, `label`, `endpointHost`, `registeredOrigin?`, `preferences`, `reauthRequired` (derived live from `authRevisionId !== currentAuthRevisionId`), `createdAt`, `updatedAt`, `lastAcceptedAt?`, `lastErrorAt?`, `lastErrorCode?`, `consecutiveFailures` — never `endpoint`, `endpointHash`, `authRevisionId`, `p256dh`, or `auth`.
4. **Atomic Secret Write Order (inside `withMutationLock`):**
   1. Write `{ v: 1, endpoint, p256dh, auth }` under `agent-maestro.pushSubSecret.<port>.<id>.<secretRef>`.
   2. Re-check `admittedAuthGen === this.authGeneration`, then atomically write `podium-push-subs-<port>.json`. (If write fails or auth changed, best-effort delete the new `secretRef` and reject.)
   3. Only **after** metadata write succeeds, best-effort delete the previous `secretRef` (when replacing/upserting).

### 4.3 Delivery Outcomes, Revision-Guarded Updates, Retirement, & Rate Limits

- **Every delivery outcome mutation runs inside `withMutationLock` AND requires BOTH `capturedAuthGen === this.authGeneration` AND `current.secretRef === capturedSecretRef`** (including the `404`/`410` auto-prune path, so a late response from a superseded revision or prior auth generation can never delete, deactivate, or alter stats on a renewed or re-enrolled subscription):
  - `200` / `201` / `202` (gateway accepted): set `lastAcceptedAt = now`, clear `lastErrorAt`/`lastErrorCode`, reset `consecutiveFailures = 0`, emit `onApprovalResponderChange` if responder eligibility changed, and reschedule expiry timer. Note: per RFC 8030 §5, `201` confirms push gateway acceptance, not immediate handset wake-up if the phone is powered off.
  - `404` / `410` (expired/unsubscribed): remove metadata from `podium-push-subs-<port>.json`, best-effort delete `SecretStorage` secret, reconcile Portal watchers & `onApprovalResponderChange`.
  - `401` / `403` (VAPID mismatch / gateway auth rejected): set `lastErrorCode = "vapid_mismatch"`, `lastErrorAt = now`, `consecutiveFailures = MAX_CONSECUTIVE_FAILURES`, reconcile Portal watchers & `onApprovalResponderChange`.
  - `400` / `413`: set `lastErrorCode = "gateway_rejected"`, `lastErrorAt = now`, increment `consecutiveFailures`.
  - `429` / `5xx` / timeout / network error: set `lastErrorCode` (`"gateway_rate_limited"` / `"gateway_error"` / `"proxy_unsupported"` / `"network_error"`), `lastErrorAt = now`, increment `consecutiveFailures`.
- **Active Watcher & Away-Mode Expiry Reconciliation (with Scheduled Timer):**
  - `MAX_CONSECUTIVE_FAILURES = 5`: any subscription with `consecutiveFailures >= 5` is inactive/degraded.
  - Watcher keepalive freshness window: `30 days` since `max(lastAcceptedAt, updatedAt)`.
  - Away Mode approval responder freshness window: `7 days` since `lastAcceptedAt` (must have at least one gateway-accepted push for the current endpoint/keys and `consecutiveFailures === 0`).
  - **Scheduled expiry timer (`scheduleEligibilityExpiryTimer`):** Computes the earliest upcoming 7-day responder expiry or 30-day watcher expiry timestamp and schedules a single `.unref()` timer (clamped to `2^31 - 1` ms) that re-evaluates `reconcilePortalLifecycle()` and `onApprovalResponderChange()` on fire.
- **Rate Limits (Global per `ProxyServer` instance) & Concurrency Bounds:**
  - Global outbound/mutation bucket: **`15 requests / 60s`** across `POST /vapid-key`, `POST /subscriptions`, and `POST /subscriptions/:id/test` (`429 { code: "rate_limited" }`).
  - Global local lookup bucket: **`60 requests / 60s`** on `POST /subscriptions/lookup`.
  - Global outbound push concurrency cap: **`MAX_CONCURRENT_PUSHES = 8`**, bounded pending queue cap `64` (dropping oldest non-approval job if full; cleared immediately on `onApiKeysChanged()` or `stop()`).

---

## 5. RFC 8291 (`aes128gcm`) & RFC 8292 (VAPID) Crypto Specification (`webPushCrypto.ts`)

Implemented purely on Node's `node:crypto` (0 external npm packages):

1. **VAPID Keypair (`generateVapidKeypair` / `importVapidKeypair`):**
   - `crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" })`.
   - Export private key JWK `{ kty: "EC", crv: "P-256", x, y, d }`, normalizing `x`, `y`, `d` to exact 32-byte padded `base64url`.
   - Uncompressed public key: `0x04 || pad32(x) || pad32(y)` (65 bytes → 87-char `base64url`).
2. **VAPID Authorization Header (`buildVapidHeaders`, RFC 8292):**
   - `aud = new URL(endpoint).origin` (default port stripped).
   - `sub`: configurable operator contact URI defaulting to `mailto:agent-maestro-podium@users.noreply.github.com` (RFC 8292 §2.1 compliant `mailto:` URI).
   - `exp`: integer `Math.floor(nowMs / 1000) + 3600` (1 hour).
   - Cache signed JWT per `aud` in memory and refresh when `< 300s` remain; clear cache immediately on VAPID key change.
   - Sign `base64url(header) + "." + base64url(claims)` (`{"typ":"JWT","alg":"ES256"}`) with `crypto.sign("sha256", signingInput, { key: privateKeyObject, dsaEncoding: "ieee-p1363" })` (raw 64-byte `r || s`).
   - Header: `Authorization: vapid t=<jwt>, k=<publicKeyBase64Url>`.
3. **Strict Subscriber Key Validation (`validatePushSubscriptionKeys`):**
   - Validate `p256dh` and `auth` strictly against **either** pure base64url (`/^[A-Za-z0-9_-]+={0,2}$/`) **or** pure standard base64 (`/^[A-Za-z0-9+/]+={0,2}$/`) (rejecting mixed alphabets and `length % 4 === 1`), decode with the matching encoding, and store canonical unpadded `base64url`.
   - Decoded `p256dh`: exact `65` bytes with `buf[0] === 0x04`; reject if equal to our own VAPID public key; verify point lies on `prime256v1` (non-infinity) via `ecdh.computeSecret(uaPublic)` (`ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY` rejects off-curve/infinity points; P-256 has prime order $h = 1$).
   - Decoded `auth`: exact `16` bytes.
4. **Payload Encryption (`encryptWebPushPayload`, RFC 8291 `aes128gcm` / RFC 8188):**
   - Plaintext UTF-8 cap: `<= 3_072` bytes (within RFC 8291's 3,993-byte maximum plaintext fitting a 4,096-byte encrypted body with 86-byte header, 1-byte delimiter, and 16-byte GCM tag; assert `plaintextBytes.byteLength + 1 + 16 <= 4096`).
   - Ephemeral 16-byte `salt = crypto.randomBytes(16)` + ephemeral P-256 ECDH keypair (`asPublic` = 65 bytes).
   - `ecdhSecret = ecdh.computeSecret(uaPublic)` (32 bytes).
   - `keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic])`.
   - `ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32))`.
   - `cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16))`.
   - `nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12))`.
   - Record plaintext: `Buffer.concat([plaintextBytes, Buffer.from([0x02])])`.
   - AES-128-GCM encrypt → `ciphertext || authTag (16 bytes)`.
   - RFC 8188 header (`86` bytes): `salt (16) || uint32be(4096) || uint8(65) || asPublic (65)`.
   - Body: `Buffer.concat([header, ciphertext, authTag])`; set exact `Content-Length`.
   - Request headers: `Content-Type: application/octet-stream`, `Content-Encoding: aes128gcm`, `TTL` (`300` approval/question, `3600` error/turnComplete, `60` test), `Urgency` (`high` approval/question/error, `normal` turnComplete/test), `Topic` (RFC 8030 §5.4 `[A-Za-z0-9_-]`, `<= 32` chars: `<kindPrefix>_<16-hex-session-hash>`, omitted on `test` and removed-session alerts).

---

## 6. Portal Lifecycle, Away Mode Coordination, & State Machine

### 6.1 Zero-Idle Portal Lifecycle & `ProxyServer` Integration

1. **`SessionHub.subscribeGlobal` (`src/agents/sessionHub.ts`):**
   - Extend signature to `subscribeGlobal(listener, options?: { isPeer?: boolean; isBackground?: boolean })`.
   - `interactiveGlobalClientCount` counts strictly `!isPeer && !isBackground`.
   - `notifyGlobalClientCountChanged` fires `interactiveGlobalClientCountListeners` ONLY when `interactiveGlobalClientCount` changes (background `NotificationManager` never inflates `activeClients` or triggers interactive client listeners).
   - Local driver watchers run while `totalSubscribers > 0 || hasAnyPendingInteractions()`.
2. **`ProxyServer` Lifecycle & Standby-Window Guard:**
   - `NotificationManager` constructor does **zero** disk or `SecretStorage` I/O (preserving Task 6 activation latency).
   - `ProxyServer.start()` invokes `void notificationManager.start(this.sessionHub)` **ONLY in the `"use"` branch** after binding the HTTP port. Standby windows taking `"skip"` never start `NotificationManager`.
   - On `start()` (including after `restart()` or port-monitor takeover), `notificationManager.start(this.sessionHub)` bumps `lifecycleEpoch`, loads `podium-push-subs-<port>.json`, clears in-memory secret caches, reconciles `podiumPushAuthState.<port>` ONLY if `> 0` subscriptions exist, and attaches background listeners ONLY if `hasActivePushSubscriber()` is `true` AND `isBackgroundDeliveryEligible(apiKeys)` is `true`.
   - `ProxyServer.stop()` calls `notificationManager.stop()`, detaching all listeners, incrementing `authGeneration`, clearing the pending push queue, aborting in-flight push requests, and clearing timers.
3. **Claude Code Away Mode Coordination (All 3 Sites Unified):**
   - Define `ProxyServer.hasActiveRemoteResponder()`:
     ```ts
     private hasActiveRemoteResponder(): boolean {
       return (
         this.sessionHub.interactiveGlobalClientCount > 0 ||
         this.notificationManager.hasActiveApprovalPushSubscriber()
       );
     }
     ```
   - `notificationManager.hasActiveApprovalPushSubscriber()` returns `true` ONLY when:
     - `isBackgroundDeliveryEligible(apiKeys)` is `true`, `vapidSecretLocked === false`, and `currentAuthRevisionId !== null`, AND
     - At least one subscription satisfies: `!sub.preferences.muted && sub.preferences.approval && constantTimeEqual(sub.authRevisionId, currentAuthRevisionId) && sub.consecutiveFailures === 0 && sub.lastAcceptedAt !== undefined && (now - Date.parse(sub.lastAcceptedAt)) <= 7 * 24 * 60 * 60 * 1000`.
     - Note: `lastAcceptedAt` confirms gateway acceptance (not handset wake-up); the existing `290s` Claude hook timeout remains the ultimate cap on any held external prompt. `NotificationsModal` prompts users to click **Send test** after enrolling or renewing to verify gateway delivery and activate push-backed Away Mode.
   - Wire `hub.onInteractiveGlobalClientCountChange`, `notificationManager.onApprovalResponderChange`, AND `ProxyServer.updateApiKeys()` into `ProxyServer.handleRemoteResponderAvailabilityChanged()`:
     - If `hasActiveRemoteResponder()` is `true`: bump `disconnectEpoch++` and `clearDisconnectGraceTimer()`.
     - If `hasActiveRemoteResponder()` is `false`: call `scheduleDisconnectGraceRelease()`.
     - Always bump `settingsVersion++` and `void broadcastCurrentPodiumState()`.
   - Update **all three** sites in `ProxyServer.ts` to use `this.hasActiveRemoteResponder()`:
     1. `isAwayModeEffective()` (`:506`)
     2. `scheduleDisconnectGraceRelease()` timer callback (`:606`)
     3. `getPodiumSettings()` (`:680`) — snapshot `hasRemoteResponder = this.hasActiveRemoteResponder()` and `pushResponderActive = this.notificationManager.hasActiveApprovalPushSubscriber()` BEFORE async hook disk I/O alongside `activeClients`. Include `pushResponderActive?: boolean` in `PodiumSettings`.
   - **Documented Fleet Boundary:** Claude Code's `PermissionRequest` HTTP hook and Away Mode are configured locally on the host running Claude. A push subscription on Portal A does **not** arm Peer B's local Claude hook through a peer SSE connection.

### 6.2 Ordered Baseline Seeding & Event Trigger State Machine (`NotificationManager`)

Track `trackedSessions: Map<string, TrackedSessionState>` (cap `1_000` LRU-pruned) and `notifiedRequestKeys: Set<string>` (bounded FIFO/LRU of `500` entries keyed by `${sessionId}:${requestId}`):

```ts
interface TrackedSessionState {
  status: SessionStatus;
  lastError?: string;
  updatedAt: string;
  pendingRequestIds: Set<string>;
}
```

1. **Race-Free Local Baseline Seeding (Live-Delta Exclusion from Snapshot Seed):**
   - When attaching to `SessionHub`:
     1. Capture `epoch = this.lifecycleEpoch`.
     2. Set `localSyncing = true`, `localBuffer = []`, `liveDuringSyncKeys = new Set<string>()`.
     3. Attach `hub.subscribeGlobal(delta => ..., { isBackground: true })`. While `localSyncing`, push deltas into `localBuffer` (cap `500`) and record every `interaction.requestId` present in buffered `session_upsert` deltas as `${session.id}:${interaction.requestId}` in `liveDuringSyncKeys` (if not already in `notifiedRequestKeys` prior to attach).
     4. Call `const snapshot = await hub.listSessions({ limit: 500 })`. If `epoch !== this.lifecycleEpoch`, abort silently.
     5. Seed `trackedSessions` from `snapshot`, **excluding** any `interaction.requestId` in `liveDuringSyncKeys` from **both** `notifiedRequestKeys` **and** `seeded.pendingRequestIds` so draining `localBuffer` detects and emits live-during-sync approvals cleanly once.
     6. Set `localSyncing = false`, `localBaselineReady = true`.
     7. Drain `localBuffer` in order through `handleSessionDelta(delta, "local")`.
2. **Race-Free Remote Baseline Seeding (`EndpointManager`, Generation- & Live-Delta-Aware):**
   - Extend internal `EndpointSessionsSyncEvent` delivery in `EndpointManager.syncSnapshotAfterOpen` to pass optional `liveRequestKeys?: string[]` (collected from `state.syncBuffer` `pendingInteractions` folded into the first snapshot; omitted from outbound browser SSE frames).
   - Track `endpointSeeded = new Set<string>()` and `endpointDisabled = new Set<string>()`.
   - On `endpoint_status`:
     - If `ev.status === "disabled"`: add `ev.endpointId` to `endpointDisabled`, clear all `trackedSessions` for `ev.endpointId`, and remove `ev.endpointId` from `endpointSeeded`.
     - If `ev.status !== "disabled"`: remove `ev.endpointId` from `endpointDisabled`.
   - On `endpoint_removed`: remove `ev.endpointId` from `endpointDisabled` and `endpointSeeded`, and evict all `trackedSessions` for `ev.endpointId`.
   - On `endpoint_sessions_sync`:
     - If `endpointDisabled.has(ev.endpointId)`: ignore the empty post-disable sync (do NOT mark `endpointSeeded`).
     - If `!endpointSeeded.has(ev.endpointId)`: seed `trackedSessions` and `notifiedRequestKeys` silently for `ev.sessions`, EXCEPT emit once for any `interaction` whose `${session.id}:${interaction.requestId}` appears in `liveRequestKeys` (and is not already in `notifiedRequestKeys`); then add `ev.endpointId` to `endpointSeeded`.
     - If `endpointSeeded.has(ev.endpointId)`: diff each session in `ev.sessions` against `trackedSessions` (notifying genuinely new `pendingInteractions` or new `error` transitions while skipping `turnComplete`), and prune sessions for `ev.endpointId` absent from `ev.sessions`.
   - On Portal detach: clear `trackedSessions`, `endpointSeeded`, `endpointDisabled`, and `localBaselineReady` (retaining `notifiedRequestKeys`).
3. **Normative Trigger Rules (Post-Baseline):**
   - **On `session_upsert`:**
     - Let `prev = trackedSessions.get(session.id)`.
     - **`approval` / `question` (when `prefs.approval`):**
       - Primary (when `(session.pendingInteractions?.length ?? 0) > 0`): for each `interaction` in `session.pendingInteractions`:
         - `reqKey = `${session.id}:${interaction.requestId}``.
         - If `!prev?.pendingRequestIds.has(interaction.requestId)` AND `!notifiedRequestKeys.has(reqKey)`: add `reqKey` to `notifiedRequestKeys`, classify kind strictly from `interaction.kind` (`"user_input"` → `"question"`, otherwise `"approval"`), and emit.
       - Fallback (ONLY when `(session.pendingInteractions?.length ?? 0) === 0`):
         - Trigger when `(session.status === "waiting_approval" || session.status === "waiting_question")` AND `(prev === undefined || prev.status !== session.status || prev.updatedAt !== session.updatedAt)` with dedupe key `${session.id}:status:${session.status}:${session.updatedAt}`.
     - **`error` (when `prefs.error`):**
       - Trigger when `(session.status === "error" && prev?.status !== "error")` OR `(Boolean(session.lastError) && session.lastError !== prev?.lastError)`, guarded by 5s per-session error cooldown.
     - **`turnComplete` (when `prefs.turnComplete`, default `false`):**
       - Trigger ONLY when `prev !== undefined && prev.status === "running" && session.status === "idle" && (session.pendingInteractions?.length ?? 0) === 0`, guarded by 5s per-session cooldown.
     - Update `trackedSessions.set(session.id, nextState)`.
   - **On `session_removed`:**
     - If `delta.reason` is non-empty AND baseline is ready for that scope: emit a redacted `kind: "error"` notification with `sessionId: undefined` and `url: "/podium"` (before evicting `trackedSessions.delete(delta.sessionId)`).
     - Evict `trackedSessions.delete(delta.sessionId)`.
4. **Strict Session-ID Validation & Redacted Payload:**
   - Validate any `sessionId` via `isSafePodiumSessionId(raw)`:
     - Parse via `parseFederatedSessionId(raw)`.
     - If `scope === "local"`: require `parseSessionId(parsed.localSessionId)` succeeds AND `isSafeNativeId(agentParsed.nativeId)`.
     - If `scope === "remote"`: require `parseSessionId(parsed.remoteSessionId)` succeeds AND `isSafeNativeId(agentParsed.nativeId)`.
     - If invalid or omitted: omit `sessionId` and set `url: "/podium"`.
   - `PodiumPushPayload`:
     ```ts
     export type PodiumNotificationKind =
       "approval" | "question" | "error" | "turn_complete" | "test";

     export interface PodiumPushPayload {
       v: 1;
       id: string;
       kind: PodiumNotificationKind;
       title: string; // strictly enum-composed: e.g. "Codex · Approval needed", "Remote · Claude Code · Run error"
       body: string; // fixed static string: "Tap to review in Podium."
       tag: string; // deterministic redacted tag: "podium-<kind>-<16-hex>"
       url: string; // "/podium" or "/podium?session=<encodeURIComponent(validatedSessionId)>"
       sessionId?: string; // present only when isSafePodiumSessionId(id) === true
       ts: string;
       requireInteraction?: boolean; // true for approval/question
       renotify?: boolean; // true for approval/question
     }
     ```

---

## 7. Complete REST API & Command Contract (`podiumRoutes.ts` + `schemas/podium.ts` + `package.json`)

All `/api/v1/notifications/*` routes enforce `createAdminAuthMiddleware`, synchronous `notificationAuthGeneration` stamping before body parsing, `isPeerScopedRequest(c)` rejection (`400 peer_hop_forbidden`), and `checkFederationAccess(c)`. All schemas use Zod + `.openapi(...)` in `src/server/schemas/podium.ts`.

| Route                                          | Method   | Rate Limit (Global) | Request / Response Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------- | -------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/notifications/config`                 | `GET`    | —                   | If `!checkFederationAccess(c)`: `200 { notificationsAllowed: false, notificationsReason: "admin_key_required", vapidPublicKey: null, vapidReady: false, authRequired: false, subscriptions: [] }`. Otherwise pure read (never creates VAPID): returns `200 { notificationsAllowed: true, vapidPublicKey, vapidReady, secretLocked?, secretCorrupt?, authRequired, subscriptions }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/api/v1/notifications/vapid-key`              | `POST`   | `15/60s`            | `200 { vapidPublicKey: string }` (or `403 notifications_admin_key_required`, `429 rate_limited`, `503 notifications_secret_locked` / `notifications_secret_corrupt`). Lazily creates+persists port-scoped VAPID keypair on first call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/api/v1/notifications/subscriptions`          | `POST`   | `15/60s`            | Uses middleware-stamped `admittedAuthGen`. Req: `{ endpoint: string (<=2048), previousEndpoint?: string (<=2048), replaceOnly?: boolean, keys: { p256dh: string (<=128), auth: string (<=64) }, label?: string (1..60), preferences?: Partial<NotificationPreferences> }`.<br>• Normal enrollment (`replaceOnly` falsy): validates endpoint & P-256 keys, ensures current `authRevisionId` (rejects `503` if `admin === "locked"`), upserts by `endpointHash` (or migrates matching `previousEndpointHash` preserving `id`/`label`/`preferences`), stamps `authRevisionId = currentAuthRevisionId`, resets delivery health (`lastAcceptedAt = undefined`, `lastErrorAt = undefined`, `lastErrorCode = undefined`, `consecutiveFailures = 0`) whenever endpoint or keys changed, verifies `admittedAuthGen === this.authGeneration` inside `withMutationLock`, commits atomically. Res: `201` (new) or `200` (updated) `PushSubscriptionPublicView`.<br>• Conditional renewal (`replaceOnly: true`, requires `previousEndpoint`): locates record by `previousEndpointHash`; returns `404 subscription_not_found` if deleted, `409 subscription_reauth_required` if `reauthRequired` (NEVER overwrites `authRevisionId`), rotates `endpointHash` + `secretRef` in place preserving `id`, `label`, `preferences` (including `muted: true`), and `authRevisionId` verbatim while resetting delivery health (`lastAcceptedAt = undefined`, `consecutiveFailures = 0`), verifying `admittedAuthGen === this.authGeneration` before commit. Res: `200 PushSubscriptionPublicView`. |
| `/api/v1/notifications/subscriptions/lookup`   | `POST`   | `60/60s`            | Req: `{ endpoint: string (<=2048) }`. Res: `200 { subscription: PushSubscriptionPublicView \| null }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/api/v1/notifications/subscriptions/:id`      | `PATCH`  | —                   | Req: `{ label?: string (1..60), preferences?: Partial<NotificationPreferences> }`. Never modifies `authRevisionId` or clears `reauthRequired`. Res: `200 PushSubscriptionPublicView` (`404 subscription_not_found`). Reconciles Portal watchers & Away Mode responder state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `/api/v1/notifications/subscriptions/:id`      | `DELETE` | —                   | Deletes single subscription + `SecretStorage` entry; reconciles Portal watchers & Away Mode responder state. Res: `200 { deleted: true, warning?: string }` (`404 subscription_not_found`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/api/v1/notifications/subscriptions`          | `DELETE` | —                   | **Revoke all devices (current port):** Atomically deletes all subscriptions + their `SecretStorage` entries and immediately stops Portal watchers. Res: `200 { deletedCount: number, warning?: string }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/api/v1/notifications/subscriptions/:id/test` | `POST`   | `15/60s`            | Rejects `409 { code: "subscription_reauth_required" }` if `reauthRequired`, `404 subscription_not_found`, `429 rate_limited`, `503 notifications_secret_locked`. Sends real encrypted `kind: "test"` RFC 8291 Web Push. Res: `200 { ok: true, status: number, latencyMs: number }` or `200 { ok: false, code: string, message: string, removed?: boolean }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### VS Code Command (`package.json` + `src/commands/`)

- Add **`Agent Maestro: Clear Podium Push Subscriptions`** (`agent-maestro.clearPodiumPushSubscriptions`): confirms with user, routes through `proxy.clearPushSubscriptions({ resetCorruptVapid?: boolean })` (serialized via `withMutationLock`) for this server's port, and warns if another window currently owns that port.

---

## 8. PWA Shell, Canonical Scope, Service Worker, Icons, & CSP

### 8.1 Unified Scope (`/podium`) & Credentialed Manifest

- Keep `/podium` returning `200` (preserving `GET /` → `302 /podium` and all existing route tests) with unified manifest and Service Worker scope `/podium`:
  - `web/public/manifest.webmanifest`:
    ```json
    {
      "name": "Agent Maestro Podium",
      "short_name": "Podium",
      "description": "Remote monitor and control for local and multi-machine AI coding agents.",
      "id": "/podium",
      "start_url": "/podium",
      "scope": "/podium",
      "display": "standalone",
      "background_color": "#0f172a",
      "theme_color": "#0f172a",
      "icons": [
        {
          "src": "/podium/icons/icon-192.png",
          "sizes": "192x192",
          "type": "image/png",
          "purpose": "any"
        },
        {
          "src": "/podium/icons/icon-512.png",
          "sizes": "512x512",
          "type": "image/png",
          "purpose": "any"
        },
        {
          "src": "/podium/icons/icon-512-maskable.png",
          "sizes": "512x512",
          "type": "image/png",
          "purpose": "maskable"
        },
        {
          "src": "/podium/favicon.svg",
          "sizes": "any",
          "type": "image/svg+xml",
          "purpose": "any"
        }
      ]
    }
    ```
  - `web/index.html` links (root-relative so Vite `base: "/podium/"` rewrites to `/podium/...`; verified by build-output test):
    - `<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />`
    - `<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />`
    - `<meta name="mobile-web-app-capable" content="yes" />`
    - `<meta name="apple-mobile-web-app-capable" content="yes" />`
    - `<meta name="apple-mobile-web-app-status-bar-style" content="default" />`
    - `<meta name="apple-mobile-web-app-title" content="Podium" />`
  - Safe-area insets in `web/src/index.css`: `box-sizing: border-box` + `padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)` on `#root`.

### 8.2 Icons & VSIX Size Budget

- Generate 4 palette-optimized PNGs under `web/public/icons/` from `assets/icons/icon.svg`: `icon-192.png`, `icon-512.png`, `icon-512-maskable.png` (emblem centered inside 80% safe-zone circle on `#0f172a` background), and `apple-touch-icon.png` (`180×180`, solid background). Combined VSIX size delta target: **`< 25 KB`**.

### 8.3 Service Worker (`/podium/sw.js`) & Static Route Hardening (`staticRoutes.ts`)

1. **Dedicated `app.get("/podium/sw.js", ...)` in `staticRoutes.ts`** (registered before `app.get("/podium/*")`):
   - Returns `404` (`X-Content-Type-Options: nosniff`) if `dist/web/sw.js` is absent.
   - When present, returns `200` with:
     - `Content-Type: application/javascript; charset=utf-8`
     - `Cache-Control: no-cache`
     - `Service-Worker-Allowed: /podium`
     - `Content-Security-Policy: default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'`
     - `X-Content-Type-Options: nosniff`
2. **MIME & HTML CSP updates (`mimeTypes.ts` + `staticRoutes.ts`):**
   - Add `".webmanifest": "application/manifest+json"` to `MIME_TYPES`, include `webmanifest` in `STATIC_ASSET_EXTENSION_PATTERN` and UTF-8 `formatContentType`.
   - Add `manifest-src 'self'` and `worker-src 'self'` to `PODIUM_HTML_CSP`.
3. **`web/public/sw.js` Behavioral Contract (No `fetch` handler):**
   - `install`: `self.skipWaiting()`.
   - `activate`: `event.waitUntil(self.clients.claim())`.
   - `push`: **ALWAYS** inside `event.waitUntil(...)` and **ALWAYS** calls `self.registration.showNotification(...)` (even on malformed/empty payloads, falling back to `"Agent Maestro Podium"` / `"New activity in Podium"`).
     - Validates `data.url` with `new URL(rawUrl, self.location.origin)`: accepts ONLY `parsed.origin === self.location.origin && (parsed.pathname === "/podium" || parsed.pathname === "/podium/")`, falling back to `"/podium"`.
     - Passes `{ body, tag, icon: "/podium/icons/icon-192.png", badge: "/podium/icons/icon-192.png", requireInteraction, renotify, data: { url: safeUrl, sessionId: safeSessionId, id, kind } }`.
   - `notificationclick`: inside `event.waitUntil(...)`:
     - Closes `event.notification`.
     - Re-validates `targetUrl` (`origin === self.location.origin && (pathname === "/podium" || pathname === "/podium/")`).
     - Queries `self.clients.matchAll({ type: "window", includeUncontrolled: true })` and selects ONLY an existing window whose `new URL(client.url).origin === self.location.origin` AND pathname is strictly `"/podium"` or `"/podium/"`.
     - If found: `try { await client.focus(); } catch {}` then posts `{ type: "podium:open-session", sessionId: safeSessionId ?? null, url: targetUrl }`.
     - If not found: `await self.clients.openWindow(targetUrl)`.
   - `pushsubscriptionchange`: inside `event.waitUntil(...)`:
     - Uses `event.newSubscription` if provided by the browser; otherwise re-subscribes with `event.oldSubscription.options.applicationServerKey`.
     - Sends conditional `POST /api/v1/notifications/subscriptions` (`credentials: "same-origin"`) with `{ replaceOnly: true, previousEndpoint: event.oldSubscription?.endpoint, endpoint: nextSub.endpoint, keys: ... }`. Never resurrects deleted/revoked devices and never clears `muted` or `reauthRequired`. If the cookie expired (`401`), the next authenticated page load automatically retries the conditional replacement using `localStorage["podium.pushLastSyncedEndpoint"]`.

---

## 9. Frontend UX, Gesture-Safe Subscription, & Reconciliation (`web/src/`)

### 9.1 Sidebar Footer Trigger & Lazy Modal

- Place the compact **Notifications** bell button (`[data-notifications-trigger]`) in the `SessionSidebar.tsx` **footer** beside **Environment Doctor** and **Endpoints** (icon-only compact button with `aria-label`, tooltip, and status dot: neutral = off, indigo = active, `BellOff` = muted, amber = degraded/`reauthRequired`/permission denied).
- Lazy-load `NotificationsModal` via `React.lazy` in `App.tsx`, add `notificationsModalOpen` to the `Alt+N` shortcut guard, and clear it in `handleLogout()`.

### 9.2 Gesture-Safe Subscription Flow & Post-Auth Reconciliation (`web/src/utils/notifications.ts`)

- **Pre-warming on `NotificationsModal` open (zero cost when modal is never opened):**
  1. Fetch `GET /api/v1/notifications/config`.
  2. Proactively call `navigator.serviceWorker.register("/podium/sw.js", { scope: "/podium" })` and await `navigator.serviceWorker.ready`.
- **Exact ordered click flow on "Enable / Re-enable Push Notifications" (iOS Safari user-gesture compliant):**
  1. Call `Notification.requestPermission()` **first** inside the click handler (while user activation is active).
  2. Obtain `vapidPublicKey` via `POST /api/v1/notifications/vapid-key` if not already loaded.
  3. Await active Service Worker registration (`navigator.serviceWorker.ready`).
  4. Check `const existing = await reg.pushManager.getSubscription()`: if `existing` exists with a different `applicationServerKey`, call `await existing.unsubscribe()` **before** calling `subscribe()` (preventing W3C `InvalidStateError`).
  5. Call `reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` (or reuse `existing` if key matches).
  6. Call `POST /api/v1/notifications/subscriptions` (passing `previousEndpoint` from `podium.pushLastSyncedEndpoint` if replacing), and persist `subscription.id` (`podium.pushSubscriptionId`) and `localSub.endpoint` (`podium.pushLastSyncedEndpoint`) in `localStorage`.
- **Lightweight Post-Auth Reconciliation (Zero Network Overhead When Unsubscribed):**
  - After `App.tsx` authorizes, check local-only `navigator.serviceWorker?.getRegistration("/podium")` → `reg?.pushManager?.getSubscription()`.
  - If `null`: make **zero** network requests.
  - If a local `PushSubscription` exists: fetch `GET /api/v1/notifications/config` + `POST /api/v1/notifications/subscriptions/lookup` once:
    - If found: persist `subscription.id` (`podium.pushSubscriptionId`) and `localSub.endpoint` (`podium.pushLastSyncedEndpoint`), and update bell status dot (active / muted / errored / `reauthRequired` / VAPID key mismatch).
    - If NOT found AND `localStorage["podium.pushLastSyncedEndpoint"]` differs from `localSub.endpoint`: automatically retry the conditional replacement `POST /api/v1/notifications/subscriptions` with `{ replaceOnly: true, previousEndpoint: lastSyncedEndpoint, endpoint: localSub.endpoint, keys }`!
      - If `200`: update `podium.pushLastSyncedEndpoint = localSub.endpoint` (preserving `muted` and all preferences across the earlier failed background worker renewal!).
      - If `404` (device was deleted): clear `podium.pushSubscriptionId` & `podium.pushLastSyncedEndpoint` and leave unsubscribed (never resurrecting a deleted device).
      - If `409` (`reauthRequired`): mark bell amber prompting explicit UI re-enable.
- **Origin-Change Detection (Dev Tunnel URL Changes):**
  - `NotificationsModal` compares each subscription's `registeredOrigin` against `window.location.origin` and badges mismatches with _"Different URL — re-enable here or remove"_.
- **iOS Standalone Guidance:**
  - When iOS non-standalone Safari is detected, render a concise 3-point guide covering **Share → Add to Home Screen**, launching from Home Screen, and iOS standalone's separate cookie jar.
- **Per-Device Browser Fallback (`Notification` / `sw.showNotification`):**
  - Opt-in toggle stored per browser (`podium.browserFallbackNotifications`), sharing event preferences and honoring `muted` across both channels.
  - Suppressed automatically whenever this browser has an active, healthy, unmuted, non-`reauthRequired` Web Push subscription.
  - Uses the **same deterministic redacted tag format** (`podium-<kind>-<16-hex-hash>`, never putting raw session IDs in OS tags).
  - Track active `Notification` instances created via `new Notification(...)` in an in-memory `Map<string, Notification[]>` keyed by `sessionId` (or `"__generic__"`):
    - Attach `n.onclick` to focus the window, select the session (or clear selection on generic), and close `n`.
    - Fall back to `reg.showNotification(...)` where `new Notification()` is unavailable/throws (e.g., Android Chrome).

### 9.3 Deep-Link Navigation & Auto-Dismiss (`App.tsx`)

- Register `navigator.serviceWorker?.addEventListener("message", ...)` unconditionally at top level of `App.tsx` using stable refs (works even on `LoginScreen` by updating URL `?session=<id>`).
- Validate SW message strictly (`msg?.type === "podium:open-session"`):
  - If `msg.sessionId` is a non-empty string passing client-side mirror `isSafePodiumSessionId(msg.sessionId)` (matching `AGENT_IDS`, `ENDPOINT_ID_PATTERN`, and `SAFE_NATIVE_ID_PATTERN` / no `..` / `.`): select session (`handleSelectSession(msg.sessionId)`) and close open modals.
  - If `msg.sessionId === null` or omitted (generic `/podium` tap such as test or removed-session alert): close open modals AND invoke the existing back-to-sidebar reset (clearing `selectedSessionId`, `isCreatingChat`, and `?session=` from URL) so mobile viewports reveal the session list instead of staying stuck on an old transcript.
- On `selectedSessionId` change, window `focus`, and `visibilitychange` (when `document.visibilityState === "visible"`), dismiss all matching OS notifications (both SW `reg.getNotifications()` filtered by `n.data?.sessionId === selectedSessionId` AND in-memory desktop fallback `Notification` instances).

---

## 10. Verification, Documentation, & `podium-e2e` Expansion

### 10.1 Unit & Integration Tests (Mocha + Vitest)

- **Backend Mocha (`src/test/`):**
  1. `webPushCrypto.test.ts`: RFC 8291 Appendix A exact vector test, round-trip encrypt/decrypt, VAPID ES256 JWT signature verification & per-`aud` caching, strict non-mixed base64/base64url validation, off-curve/infinity/self-key/auth-length/plaintext-cap rejections.
  2. `pushTransport.test.ts`: `isBlockedPushIp` (loopback, RFC1918, CGNAT, ULA, IMDS, TEST-NET, discard, `2001:2::/48`, ORCHID, `2001:db8::/32`, `3fff::/20`, deprecated site-local, AND embedded unwraps `::ffff:10.0.0.1`, `::ffff:127.0.0.1`, `64:ff9b::7f00:1`, `2002:0a00::1`), `normalizeAndValidatePushEndpointUrl` (`https://push.example?token=1` raw authority/query split, non-HTTPS/credentials/traversal/IP-literals), DNS-pinning multi-record rebinding block, pre-write exact `socket.remoteAddress === pinned.address` assertion, redirect rejection, 10s deadline & 16 KiB body cap, `proxy_unsupported` hint, loopback test harness flag.
  3. `notificationManager.test.ts`:
     - Zero-idle invariant (0 subscriptions → 0 watchers, 0 peer SSE, 0 SecretStorage reads/writes; standby `"skip"` window never starts Portal; independent per-port files isolate `:23333` vs `:33333` concurrent writes).
     - Lazy port-scoped VAPID generation, concurrency lock, locked/corrupt SecretStorage fail-closed `503`.
     - Split storage, atomic `secretRef` rotation, delivery outcomes gated on BOTH `authGeneration` and `secretRef` (late `410` or `403` on stale `secretRef` or prior generation never prunes/deactivates renewed subscription).
     - Non-repeating keyed `authRevisionId` & middleware-stamped `authGeneration`: reload with unchanged Admin key preserves devices; rotation / `unset -> set` / `set -> unset` / `unset -> set -> unset` marks old devices `reauthRequired: true` (never re-authorizing a revoked keyless device!), clears pending push queue, cancels in-flight sends, rejects mid-rotation enrollment (`409 auth_state_changed`); `admin` locked or `llm set + admin unset` halts background delivery; zero Admin key hash in plaintext disk file.
     - Race-free baselines: local live approval during `listSessions()` excluded from snapshot `pendingRequestIds` & `notifiedRequestKeys` so buffer drain emits once; remote `disabled` → empty sync ignored, re-enable reseeds silently without flood, and remote `liveRequestKeys` in initial sync emit once.
     - Trigger rules: `interaction.kind` classification, `${sessionId}:${requestId}` cross-peer dedup, fallback approval only when `pendingInteractions` empty, `session_removed` with `reason` emits redacted error linking to `/podium`, `turnComplete` only on `running -> idle` when enabled, strict `isSafePodiumSessionId` validation, zero free-form data in decrypted payload.
     - Failure handling & timers: `404`/`410` auto-prune, `401`/`403` immediate `vapid_mismatch` deactivation, `>= 5` failures retirement, scheduled 7d/30d expiry timer releases hooks & watchers on a quiet host.
     - Multi-endpoint Portal aggregation, reciprocal `A <-> B` zero-idle teardown, all-muted teardown, `replaceOnly: true` conditional renewal (preserves `muted`/prefs/`authRevisionId`, resets `lastAcceptedAt`, returns `404` for deleted and `409` for `reauthRequired` devices).
     - Away Mode coordination across `isAwayModeEffective()`, `scheduleDisconnectGraceRelease()`, and `getPodiumSettings()` (`pushResponderActive`).
  4. Route & static tests (`podiumRoutes` + `staticRoutes`): `X-AM-Peer-Hop: 1` → `400 peer_hop_forbidden`; keyless non-loopback `GET /config` degrades cleanly (`vapidReady: false`, `notificationsAllowed: false`) and mutating routes return `403 notifications_admin_key_required`; full CRUD + bulk `DELETE` + `POST /test` (real RFC 8291 decrypt); `/podium/manifest.webmanifest`, `/podium/sw.js` (`404` when absent, `Service-Worker-Allowed: /podium`, `Cache-Control: no-cache`, worker CSP when present), icons, HTML CSP, and built `dist/web/index.html` manifest/apple-touch-icon link check.
- **Frontend Vitest (`web/src/`):**
  - `NotificationsModal.test.tsx`: capability detection, keyless non-loopback notice, iOS standalone guide, gesture-safe subscribe order (`requestPermission` first; unsubscribe mismatched key before `subscribe`), preference & mute toggles, `Send test`, origin-mismatch warning, `reauthRequired` banner, Remove & Revoke all, accessibility (`#root` `inert`, `Tab` trap, `Escape` focus restore).
  - `SessionSidebar.test.tsx`: footer Notifications trigger button & status dots.
  - Fallback `Notification` click/dismissal, conditional post-auth renewal retry, & SW message handler tests (`podium:open-session` for both session deep-links and generic `/podium` clearing mobile selection).

### 10.2 `podium-e2e` Skill Expansion (`.agents/skills/podium-e2e/SKILL.md`)

Update `scripts/podium-peer-harness.cjs` (excluded from VSIX via `.vscodeignore`) to accept `--allow-loopback-push`, and add **Step 4.12 (PWA Shell, Service Worker, & Remote Push Notifications)** before mobile checks (Step 4.13):

1. **PWA Manifest, Credentialed Link, Icons, & CSP Verification (on `:33333`):**
   - Assert `GET /podium` HTML includes `<link rel="manifest" href="/podium/manifest.webmanifest" crossorigin="use-credentials">`, `<link rel="apple-touch-icon" href="/podium/icons/apple-touch-icon.png">`, and `Content-Security-Policy` containing `manifest-src 'self'` and `worker-src 'self'`.
   - Assert `GET /podium/manifest.webmanifest` returns `200` (`application/manifest+json`) with `id: "/podium"`, `start_url: "/podium"`, `scope: "/podium"`, `display: "standalone"`, and every declared PNG icon returns `200` (`image/png`).
   - Assert `GET /podium/sw.js` returns `200` (`application/javascript`), `Service-Worker-Allowed: /podium`, `Cache-Control: no-cache`, and worker CSP.
2. **Real Chromium SW Registration, Controller Scope, & Warm/Generic Click Routing (on `:33333`):**
   - Register `/podium/sw.js` (`scope: "/podium"`), verify `reg.scope.endsWith("/podium")`, reload once and assert `navigator.serviceWorker.controller?.scriptURL.endsWith("/podium/sw.js")` with `0` console errors and `0` CSP violations.
   - Exercise SW `podium:open-session` warm routing for both a valid session deep-link and generic `sessionId: null` (closing open modals and clearing selection), plus verifying invalid/off-origin paths are rejected.
3. **Zero Cold-Load Overhead & Production SSRF/Peer-Hop Enforcement (on `:33333`):**
   - Confirm before opening `NotificationsModal` that zero `NotificationsModal` chunk or `/api/v1/notifications/vapid-key` requests fired.
   - Open `[data-notifications-trigger]` → verify `[data-testid="notifications-modal"]` (`role="dialog"`, `aria-modal="true"`, `#root` `inert`), press `Escape` → verify focus restores to `[data-notifications-trigger]`.
   - Verify `GET /api/v1/notifications/config` with `X-AM-Peer-Hop: 1` returns `400` (`code: "peer_hop_forbidden"`).
   - Verify `POST /api/v1/notifications/subscriptions` on production `:33333` rejects `https://169.254.169.254/push`, `https://127.0.0.1/push`, and `https://[::ffff:10.0.0.1]/push` (`400`).
4. **End-to-End Encrypted RFC 8291 Push Delivery, `410` Auto-Prune, & Zero-Idle Teardown (on isolated `:33334` harness with `--allow-loopback-push`):**
   - Start a local loopback mock push receiver + `scripts/podium-peer-harness.cjs --host 127.0.0.1 --port 33334 --allow-loopback-push ...`.
   - Call `POST /vapid-key` → register a real P-256 subscription (`201`) → verify `GET /config` omits raw endpoint/keys → verify `POST /lookup` matches.
   - Call `POST /subscriptions/:id/test` → verify mock receiver receives a genuine RFC 8291 `aes128gcm` HTTP POST with valid ES256 VAPID header, decrypt it, and assert redacted JSON payload.
   - With `0` browser SSE connections open, trigger a live session event → verify encrypted push arrives with redacted title/body and validated `/podium?session=...` deep link.
   - Switch mock receiver to return `410 Gone` → trigger push → verify automatic prune deletes the subscription cleanly.
5. **Mobile Responsive (`390x844`, Step 4.13) & Post-Build Package Size Verification:**
   - Verify `[data-testid="notifications-modal"]` has zero horizontal overflow at `390x844`.
   - Re-verify `pnpm run build:prod && pnpm run vscode:package` `.vsix` size delta stays within Task 6's budget (icon delta `< 25 KB`, `dist/extension.cjs` lean). Note real-device iOS standalone PWA manual smoke check over an authenticated Dev Tunnel in `docs/v3-release-checklist.md`.
6. **Docs & Changeset Deliverables:**
   - Add a `minor` changeset under `.changeset/`.
   - Update `README.md` (iOS Home Screen isolated cookie jar, Dev Tunnel URL change re-enrollment, corporate `HTTPS_PROXY` limitation, local-only Claude Away Mode fleet boundary).
   - Update `docs/README.md` index.
