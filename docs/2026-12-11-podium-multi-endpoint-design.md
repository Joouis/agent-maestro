# Podium Multi-AM Endpoints Support — Design Spec

- **Status:** Approved (Post 3-Round Review Council Convergence)
- **Date:** 2026-12-11
- **Target branch:** `v3`
- **Owner:** Agent Maestro Podium

---

## 1. Motivation & User Problem

Developers routinely run coding agents (Codex, Claude Code, GitHub Copilot CLI, Antigravity CLI) across **multiple machines** simultaneously — e.g., a MacBook Pro, a Linux/WSL desktop workstation, and a cloud/remote devbox — each running VS Code with Agent Maestro and exposed via **VS Code Dev Tunnels** (`https://<id>-23333.<region>.devtunnels.ms`), Tailscale/LAN, or SSH port forwarding (`ssh -L 33334:127.0.0.1:23333 devbox`).

Today, Podium only manages the single local Agent Maestro instance serving the page, forcing users to juggle multiple tabs, re-enter different Admin API Keys per tab/phone, and mentally track which machine owns which running session.

**Goal:** From **any single Podium UI** (desktop or mobile browser), let the user register, test, enable/disable, and remove remote Agent Maestro endpoints, and seamlessly monitor and control sessions across **Local + all connected remote endpoints** in one unified sidebar and workspace — without breaking single-machine zero-config usage or introducing background idle overhead when Podium is closed.

---

## 2. Ecosystem Research & Architecture Selection

Surveyed prior art:

| Project                                     | Key Patterns Adopted                                                                                                                                                                                                                                                                                                                                                                                 | Pitfalls Explicitly Avoided                                                                                                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **T3 Code (`pingdotgg/t3code`)**            | Execution stays strictly on the machine owning the workspace (never silently falls back to Local); stable machine identity (`nodeId`) independent of URL/route; separate **transport health** from **data freshness**; **never** auto-replay non-idempotent mutations (`sendMessage`, `createSession`, `fork`) on reconnect; removing an endpoint purges its cached drafts/sessions/secrets cleanly. | Never execute a remote workspace locally on disconnect.                                                                                                                     |
| **CodexHost (`BytePioneer-AI/codex-host`)** | **Peer Hub** model where one primary server aggregates remote peers over HTTP/SSE, stores peer credentials server-side (never in browser `localStorage`), persists a stable `nodeId` to reject **self-peering**, enforces a **1-hop anti-loop boundary**, and validates IP literals + resolved IPs against SSRF at connect time.                                                                     | Browser-direct multi-origin calls (breaks `HttpOnly; SameSite=Strict` cookies, weakens CSP `connect-src 'self'`, and leaks remote Admin keys to browser JS/mobile storage). |
| **Orca (`stablyai/orca`)**                  | Unified fleet sidebar mixing Local and Remote machines with concise machine badges on remote session rows, compact machine filter strip, isolated per-machine offline banners, and an explicit **Target Machine** selector in **New Chat**.                                                                                                                                                          | Mixing remote workspace paths with local paths in New Chat or hiding which machine owns a session.                                                                          |

### Architecture Decision: Server-Side Peer Hub inside `ProxyServer`

- **Auth model for remote peers:** Remote peers authenticate exclusively with their **Agent Maestro Admin API Key** (`Authorization: Bearer <key>`), stored strictly in the primary host's VS Code `SecretStorage`.
- **VS Code Dev Tunnels:** VS Code Dev Tunnels default to **Private** (GitHub/Microsoft OAuth cookie gate). Before ever transmitting an Admin API Key to any endpoint, the hub probes unauthenticated `GET <baseUrl>/health` with `redirect: "manual"`. If `/health` redirects to a Dev Tunnels / Microsoft / GitHub sign-in host or returns `text/html` on `*.devtunnels.ms`, the hub aborts immediately with `code: "tunnel_auth_required"` (_"Endpoint returned a Dev Tunnel sign-in page — set port visibility to Public and configure an Agent Maestro Admin API Key on the remote host."_). No Admin key is ever sent to a third-party sign-in wall.
- **V1 Boundary for Claude Hook & Away Mode:** `Away Mode` and the `PermissionRequest` HTTP hook remain **local-only** in v1 (configured on the host running Claude). Remote busy Claude sessions do not display local hook CTAs, and peer `/api/v1/events` subscribers never subscribe to `hub.subscribePodiumState` or forward upstream `podium_state` frames.

---

## 3. Security & Isolation Invariants

### 3.1 Local Access Gate, Live SSE Revocation, & Private Dev Tunnel Degradation

Agent Maestro allows keyless local-only Podium on `127.0.0.1` (and keyless single-machine access over a Private Dev Tunnel) while requiring an Admin API Key for public remote access. To ensure a keyless primary **can NEVER** become an unauthenticated gateway to saved remote Admin API Keys or an SSRF/port-scan oracle while keeping single-machine Private Dev Tunnel Podium intact:

- **`checkFederationAccess(c)` returns `true` ONLY if:**
  1. `apiKeys.admin.status === "set"` AND the caller is authenticated (valid `am_session` cookie or matching Admin Bearer/`x-api-key`, already enforced by `createAdminAuthMiddleware`), **OR**
  2. `apiKeys.admin.status === "unset"` AND `apiKeys.llm.status === "unset"` **AND** the incoming request is **strictly local loopback** (`isLoopbackRemoteAddress(remoteAddress)` + strict loopback `Host` header + **zero** `X-Forwarded-*` / `Forwarded` / `Via` proxy headers — identical to `createClaudeHookGuardMiddleware` in `ProxyServer.ts`).
- **Behavior when `checkFederationAccess(c)` is `false`:**
  - **Unified routes degrade cleanly to local-only** (never breaking single-machine Private Dev Tunnel Podium!):
    - `GET /api/v1/sessions` (no `endpointId`) serves **strictly local** sessions without contacting remote peers.
    - `GET /api/v1/events` streams **strictly local** events without subscribing the client to `EndpointManager` peer fan-out or starting upstream peer SSE connections.
    - `GET /api/v1/endpoints` returns `200 { local, endpoints: [], federationAllowed: false, federationReason: "admin_key_required" }` (never leaking saved remote endpoint URLs/metadata over a keyless non-loopback connection; note a locked local Admin key is already rejected `503` by `createAdminAuthMiddleware`) so `EndpointsModal` displays actionable setup guidance.
  - **Explicit federation routes fail closed with `403 { message: "...", code: "federation_admin_key_required" }`** (or `503` if `apiKeys.admin.status === "locked"`):
    - `POST /api/v1/endpoints/test`, `POST /api/v1/endpoints/:id/test`, `POST /api/v1/endpoints`, `PATCH /api/v1/endpoints/:id`, `DELETE /api/v1/endpoints/:id`.
    - Any composite `ep:*` session route, any `?endpointId=<remote>` query, and `POST /api/v1/sessions` with a remote `endpointId`.
  - **Frontend `web/src/api.ts`:** Exclude `err.code === "federation_admin_key_required"` from `isAuthOrOriginError()` (alongside `"workspace_forbidden"`) so it never triggers `checkAuth()` / logout loops.
- **Immediate Live SSE Revocation on Key Changes:**
  - `ProxyServer` tracks all active client `/api/v1/events` and `/api/v1/sessions/:id/events` SSE stream abort controllers via `closeAllClientSseStreams()`.
  - In `ProxyServer.updateApiKeys()`, whenever `admin` key status or value changes (set / rotated / unset / locked) OR `llm` transitions to `set`/`locked`, `ProxyServer` clears `sessionStore` **AND** calls `closeAllClientSseStreams()`. Every open SSE client immediately reconnects and re-evaluates `createAdminAuthMiddleware` + `checkFederationAccess(c)` — ensuring **zero** stale non-loopback SSE connections survive Admin key removal, rotation, or lock.
- **Threat Model Note (Headerless Loopback Forwarders):** A keyless local AM already exposes full local agent control on `127.0.0.1`. Users MUST NOT forward a keyless AM port via headerless TCP forwarders (`ssh -R`, `socat`, Tailscale TCP Serve); set a local Admin API Key first. `EndpointsModal` displays a visible non-blocking security tip whenever `local.authRequired === false`.

### 3.2 Remote Host Guard Compatibility for LAN / Tailscale / Custom Domains (`originMiddleware.ts`)

`createOriginGuardMiddleware` (`src/server/middleware/originMiddleware.ts:179`) currently rejects non-loopback `Host` headers (LAN `192.168.x.x:23333`, Tailscale `100.64.x.x:23333`, custom reverse-proxy domains) with `403 { message: "Host not allowed" }` unless manually allowlisted.

**Strict, non-weakening update to `originMiddleware.ts`:**

1. Include explicit `code: "host_not_allowed"` in the `403` body: `c.json({ message: "Host not allowed", code: "host_not_allowed" }, 403)`.
2. **`X-Forwarded-Host` validation is NEVER bypassed:** Keep `if (forwardedHost && !isOriginTrustedOrAllowed(\`${proto}://${forwardedHost}\`, allowlist))` strictly enforced for **every** request, including Admin Bearer requests.
3. **Direct `Host` check exception (scoped strictly inside `isHostGuardedPath`, before the `Origin` check which remains unchanged):**
   - Applies **ONLY** when ALL of the following hold:
     - `c.req.path.startsWith("/api/v1/")` (NEVER `/podium*`);
     - `Origin` header is **absent**;
     - `Cookie` header is **absent**;
     - `Sec-Fetch-Mode`, `Sec-Fetch-Site`, and `Sec-Fetch-Dest` headers are **all absent** (defense-in-depth against browser requests from secure origins; the matching non-empty Admin API Key below is the primary protection against plain-HTTP DNS rebinding);
     - `X-Forwarded-Host` is **absent or trusted**;
     - Local Admin API Key is configured and non-empty (`apiKeys.admin.status === "set"` && `apiKeys.admin.value.length > 0`).
   - `?scope=local` and `X-AM-Peer-Hop` **NEVER** influence this decision.
   - Within that strict non-browser Admin gate:
     - If `readAdminCredentials()` matches `apiKeys.admin.value` via `constantTimeEqual` → bypass the direct `Host` rejection and continue to the `Origin` check and `createAdminAuthMiddleware`.
     - If `readAdminCredentials()` contains at least one non-empty credential (`value !== undefined && value.length > 0`) that does **not** match → return **`401 { message: "Invalid or missing Admin API Key" }`** instead of `403 host_not_allowed` so a mistyped Admin API Key against a v3 LAN/Tailscale peer accurately diagnoses as `endpoint_auth_failed` rather than `endpoint_host_rejected`!
     - Otherwise (missing credential, keyless mode, `Origin`/`Cookie`/`Sec-Fetch-*` present, untrusted `X-Forwarded-Host`, or `/podium*`) → fail closed with **`403 { message: "Host not allowed", code: "host_not_allowed" }`**.
4. `EndpointManager` classifies `403` with `code === "host_not_allowed"` (or legacy `message === "Host not allowed"`) as `code: "endpoint_host_rejected"`.

### 3.3 Dual-Layer (Literal + Socket-Time) DNS-Pinned SSRF Defense (`urlSafety.ts` + `safePeerTransport.ts`)

Node's `net.connect()` **skips** custom `lookup` whenever the target host is already an IP literal (`net.isIP(host) !== 0`), and Node 20/22+ invokes custom `lookup(hostname, options, cb)` with either `options.all === true` (Happy Eyeballs) or falsy. Outbound peer transport MUST NOT use pre-flight `dns.lookup` + `globalThis.fetch`.

Implement **`urlSafety.ts`** + **`safePeerTransport.ts`** on Node's built-in **`node:http` / `node:https`**:

- **Eager URL Normalization & Literal Guard (`normalizeAndValidateEndpointUrl`):**
  - **Pre-parse raw input guard (BEFORE WHATWG `new URL()` canonicalization!):** Reject ASCII control chars, `\`, `?`, `#`, raw `.` or `..` path segments, percent-encoded dot/separator escapes (`%2e`, `%2f`, `%5c`, case-insensitive), and `%` in the authority/host portion on the raw input string so WHATWG `new URL()` can never silently collapse traversal segments.
  - Parse via WHATWG `new URL(rawUrl)` (which canonicalizes octal/hex/decimal IPv4 literals like `http://0251.0376.0251.0376/` or `http://2852039166/` to `169.254.169.254` and lowercases hostnames).
  - Scheme strictly `http:` or `https:`.
  - Reject embedded `username`, `password`, `search` (`?`), `hash` (`#`), and `%` (IPv6 zone IDs) in `hostname`.
  - Strip surrounding `[` `]` from IPv6 hostnames; if `net.isIP(bareHost) !== 0`, run **`isBlockedPeerIp(bareHost)` immediately** — blocking forbidden IP literals BEFORE any `http.request` is created!
  - Strip default ports (`:80` for `http:`, `:443` for `https:`) and trailing slash on `pathname` (`""` for root).
- **Socket-Time DNS Pinning (`safePeerRequest`):**
  - Pass `agent: false` (no stale keep-alive sockets across DNS changes; no implicit `HTTP_PROXY`/`HTTPS_PROXY` tunneling) and a custom `lookup(hostname, options, cb)` directly into `http.request` / `https.request` (preserving `Host`, TLS `servername` SNI, and standard TLS certificate verification).
  - Inside `lookup(hostname, options, cb)`:
    1. Reject if `hostname` contains `%` or is a blocked IP literal.
    2. Resolve via `dns.lookup(hostname, { all: true, verbatim: true })` (injectable resolver for tests).
    3. If empty OR **any** returned address fails `isBlockedPeerIp(entry.address)` (blocking dual-homed DNS rebinding), call `cb(new PeerSsrfError(...))` before any socket dials.
    4. Branch on `options?.all === true`: invoke `cb(null, addresses)` when `all === true`, else `cb(null, addresses[0].address, addresses[0].family)`.
- **Comprehensive 128-Bit IPv6 + IPv4 Blocklist (`isBlockedPeerIp`):**
  - Reject any `%` zone-scoped address immediately (`fe80::1%eth0`, `::1%lo`).
  - **Blocked IPv4 ranges:** `0.0.0.0/8` (unspecified), `169.254.0.0/16` (AWS/Azure/GCP IMDS & link-local), `100.100.100.200/32` (Alibaba IMDS), `192.0.0.0/24` (IETF protocol), `192.88.99.0/24` (6to4 relay), `198.18.0.0/15` (benchmarking), `224.0.0.0/4` (multicast), `240.0.0.0/4` (reserved/broadcast).
  - **IPv6 canonical 128-bit `BigInt` expansion:**
    - Unconditionally block: `::/96` EXCEPT `::1/128` (blocks `::/128` unspecified and IPv4-compatible `::a.b.c.d`), `::ffff:0:0:0/96` (IPv4-translated / SIIT), `64:ff9b:1::/48` (RFC 8215 local-use NAT64), `2001::/32` (Teredo), `fe80::/10` (link-local), `ff00::/8` (multicast), `fd00:ec2::254/128` (AWS IPv6 IMDS).
    - Unwrap embedded IPv4 and test against the full IPv4 deny list for: `::ffff:0:0/96` (IPv4-mapped, low 32 bits), `64:ff9b::/96` (well-known NAT64, low 32 bits), and `2002::/16` (6to4, bits 16..47).
  - **Allowed:** public unicast (Dev Tunnels / custom HTTPS), RFC1918 LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), Tailscale CGNAT (`100.64.0.0/10` except `100.100.100.200/32`), loopback (`127.0.0.0/8`, `::1/128`), and standard ULA (`fc00::/7` except `fd00:ec2::254/128`).
- **Separate JSON vs. SSE Deadlines & Byte Caps:**
  - `node:http`/`node:https` natively never follows `3xx` redirects.
  - **JSON calls (`safePeerJsonRequest`):** Full-body `AbortController` covering connect + headers + entire body (`5_000ms` for `/health` [16 KiB cap]; `15_000ms` for `/podium/node`, reads, and control calls [`256 KiB` default, `2 MiB` `/sessions` list, `10 MiB` single-session snapshot]; `75_000ms` for `createSession`/`forkSession`/`sendMessage`).
  - **SSE streams (`safePeerSseRequest`):** **`15_000ms` connect/header deadline** (cleared once `200 text/event-stream` headers arrive) **PLUS a `45_000ms` heartbeat/data idle timeout** (3× AM's 15s `: keep-alive` interval, reset on every incoming chunk including `: keep-alive` comments; configurable in tests). Healthy streams stay open indefinitely; dead/half-open streams abort cleanly!
- **Corporate HTTP Proxy Note:** `HTTP_PROXY`/`HTTPS_PROXY` tunneling is intentionally unsupported in v1 (to preserve socket-level IP pinning). If dialing fails with a network error while matching `HTTP_PROXY`/`HTTPS_PROXY` env vars are set (and host is not in `NO_PROXY`), surface hint `code: "proxy_unsupported"` (derived purely from local env).

### 3.4 Mandatory Handshake, Collapsed Pre-Auth Error Oracle, & Unauthenticated Peer Consent

- **Full Handshake Required Before ANY Read, Write, or SSE Dispatch** (no `skipConnectivityCheck` flag!):
  - Executed on `POST /api/v1/endpoints/test`, `POST /api/v1/endpoints/:id/test`, `POST /api/v1/endpoints`, `baseUrl`-changing `PATCH /api/v1/endpoints/:id`, AND on every runtime connect/reconnect before sending any session read/write/SSE request:
    1. Send unauthenticated `GET <baseUrl>/health` (`5s`, `16 KiB` cap).
    2. **Collapsed pre-`/health` oracle defense:**
       - Emit `code: "tunnel_auth_required"` **ONLY** when (a) `3xx` `Location` host matches `*.devtunnels.ms`, `login.microsoftonline.com`, `login.live.com`, or `github.com`, OR (b) target host is `*.devtunnels.ms` and `Content-Type` starts with `text/html`.
       - Collapse **all** other non-AM outcomes (non-200 HTTP, non-AM JSON, arbitrary HTML/3xx, TLS error, `ECONNREFUSED`, `ENOTFOUND`, timeout) into a **single** code `endpoint_unreachable` (padded to a minimum elapsed floor of `250ms`, configurable to `0` in tests; residual timeout vs. instant-refusal timing difference for authenticated Admins is an accepted trade-off vs. 5s UI stalls), exposing zero upstream status/headers/body (except local-env `proxy_unsupported` hint when proxy env vars are set and dial fails).
    3. Only after `status === 200` and JSON strictly satisfies `{ name: "Agent Maestro" }`, call `GET <baseUrl>/api/v1/podium/node` with `Authorization: Bearer <apiKey>` (if set) and `X-AM-Peer-Hop: 1`.
    4. Validate `PodiumNodeInfo`: reject `remote.nodeId === localNodeId` (`400 self_endpoint`), duplicate `nodeId` (`409 duplicate_node`), changed `nodeId` on an already-pinned endpoint (runtime status `node_mismatch`), and unauthenticated non-loopback peer (`remote.authRequired === false && !isLoopbackEndpoint(baseUrl)`) unless explicit `allowUnauthenticatedRemote === true` is bound to the exact normalized `baseUrl` (`400 remote_auth_recommended` on save/edit; status `auth_required_unconfirmed` on runtime reconnect if a peer later drops its Admin key!).
- **Rate limit on outbound probes:** Token bucket of **15 requests / 60s** across `POST /api/v1/endpoints/test`, `POST /api/v1/endpoints/:id/test`, `POST /api/v1/endpoints`, **and URL-changing `PATCH /api/v1/endpoints/:id`** (`429 rate_limited`, charged before dialing).

### 3.5 Revision-Keyed, `baseUrl`-Bound Credential Storage & Response Sanitization

- **Persisted Metadata (`context.globalState`, key `agent-maestro.podiumEndpoints`, `MAX_ENDPOINTS = 16`):**
  ```ts
  export interface StoredEndpointRecord {
    id: string; // random /^[a-z0-9]{8,16}$/
    name: string; // 1..60 chars, trimmed
    baseUrl: string; // full normalized origin + optional base path
    enabled: boolean;
    hasApiKey: boolean; // explicit fail-closed marker
    secretRef?: string; // UUIDv4 revision key for SecretStorage
    allowUnauthenticatedRemote?: boolean; // cleared automatically on baseUrl change
    allowUnauthenticatedBaseUrl?: string; // must equal baseUrl for consent to apply
    nodeId?: string; // verified remote PodiumNodeInfo.nodeId
    hostname?: string;
    platform?: string;
    pathSeparator?: "/" | "\\";
    createdAt: string;
    updatedAt: string;
  }
  ```
- **Atomic Revision-Keyed `SecretStorage` (`agent-maestro.endpointApiKey.<endpointId>.<secretRef>`):**
  - Stored value is a JSON envelope `{ "v": 1, "baseUrl": "<normalizedBaseUrl>", "apiKey": "<secret>" }`. Never stored in `globalState` or `settings.json`; never logged; never returned to the browser.
  - **Atomic write sequence:** On `POST` or `PATCH` setting/rotating a key: (1) write new key under a **fresh UUID `secretRef`** bound to `nextBaseUrl`, (2) commit updated `StoredEndpointRecord` (`baseUrl`, `secretRef`, `hasApiKey`) to `globalState`, (3) best-effort delete previous `secretRef` (or roll back the new `secretRef` if `globalState.update` fails). Even a crash between writes or a second VS Code window with stale metadata can NEVER pair one destination's key with another destination!
  - **Full `baseUrl` binding & identity-change replacement on `PATCH`:** Changing ANY component of normalized `baseUrl` (origin OR base path, e.g. `/am-a` → `/am-b`) while `record.hasApiKey === true` rejects with `400` (`code: "api_key_required_on_url_change"`) unless caller provides a new `apiKey` OR `clearApiKey: true`; charges the probe rate-limit bucket, clears `allowUnauthenticatedRemote`/`allowUnauthenticatedBaseUrl`, and runs the full §3.4 handshake before committing. If the verified `remote.nodeId` matches `record.nodeId`, the existing endpoint `id` is preserved seamlessly (e.g., regenerated Dev Tunnel URL on the same machine). If `record.nodeId` was set and `remote.nodeId !== record.nodeId` (pointing to a **different** machine), treat it as endpoint replacement: mint a **fresh `id`**, retire the old `id` (abort active streams, delete old secret, invalidate cached sessions, broadcast `endpoint_removed` for the old `id`), and return the new `EndpointPublicView` (with `replacedEndpointId` set) so stale deep links or delayed mutations for machine A can never resolve to machine B!
  - **Fail-closed runtime verification:** Whenever `record.hasApiKey === true`, read `agent-maestro.endpointApiKey.<id>.<secretRef>`, parse the JSON envelope, and assert `envelope.v === 1 && envelope.baseUrl === record.baseUrl && envelope.apiKey.length > 0`. On throw, missing secret, malformed JSON, or `baseUrl` mismatch → fail closed with status `secret_locked` (`503 endpoint_secret_locked`), NEVER falling back to unauthenticated.
  - **Cross-window sync:** Subscribe to `context.secrets.onDidChange` for keys starting with `agent-maestro.endpointApiKey.` to clear in-memory cached secrets and reconnect affected endpoints.
  - **Delete atomicity:** `DELETE /api/v1/endpoints/:id` bumps `generation`, aborts active sockets/streams, deletes `secretRef` (surfacing non-fatal `warning` if `SecretStorage.delete` throws), removes from `globalState`, and broadcasts `endpoint_removed`.
- **Header & Body Sanitization:** Outbound requests send ONLY `Authorization: Bearer <key>` (when set), `X-AM-Peer-Hop: 1`, `Accept`, `Content-Type`, and `Last-Event-ID`. Inbound JSON is ALWAYS Zod-validated, normalized, and re-serialized — zero raw upstream headers (`Set-Cookie`, `CSP`, `Location`) or unvalidated bytes reach the browser.

---

## 4. Identity, 1-Hop Anti-Loop, & Zero-Idle Lifecycle

### 4.1 Node Identity (`GET /api/v1/podium/node`)

- Persisted UUIDv4 `nodeId` in `context.globalState` (`agent-maestro.podiumNodeId`), plus Command Palette command **`Agent Maestro: Regenerate Podium Node ID`** (`agent-maestro.regeneratePodiumNodeId`) for cloned VMs/profiles.
- `version` is read from `context.extension?.packageJSON?.version ?? "0.0.0"`.
- `GET /api/v1/podium/node` (Admin-authenticated, NOT auth-exempt):
  ```ts
  export interface PodiumNodeInfo {
    nodeId: string;
    hostname: string;
    version: string;
    platform: NodeJS.Platform;
    pathSeparator: "/" | "\\";
    protocolVersion: 1;
    authRequired: boolean;
  }
  ```

### 4.2 Decoupling 1-Hop Data Scope (`isPeerScopedRequest`) vs. Peer Subscriber Identity (`isPeerHubSubscriber`)

Two explicitly separate predicates:

1. **`isPeerScopedRequest(c)`** (local-only data filtering & 1-hop anti-loop):
   - `true` when `X-AM-Peer-Hop` header is non-empty OR query `scope=local`.
   - Forces strictly local responses on `GET /api/v1/sessions`, `GET /api/v1/events`, `GET /api/v1/agents`, `GET /api/v1/agents/:agentId/config-options`, `GET /api/v1/podium/workspaces`, and `GET /api/v1/podium/directories`.
   - Rejects `/api/v1/endpoints*`, any composite `ep:*` route, or any non-`"local"` `endpointId` param/body with `400 { code: "peer_hop_forbidden" }`.
2. **`isPeerHubSubscriber(c)`** (used ONLY on `GET /api/v1/events` to choose `{ isPeer: true }` vs interactive browser):
   - `true` **ONLY** when `X-AM-Peer-Hop` header is non-empty **AND** `Origin` header is **absent** **AND** `Cookie` header is **absent** (so a browser tab visiting `/api/v1/events?scope=local` NEVER counts as a peer or disarms Away Mode!).
   - When `isPeerHubSubscriber(c)` is `true`, `/api/v1/events` subscribes to `hub.subscribeGlobal(cb, { isPeer: true })` and does **NOT** subscribe to `hub.subscribePodiumState` (zero `podium_state` leakage and zero unneeded hook disk checks).

### 4.3 Breaking Reciprocal `A <-> B` Idle Livelock & `ProxyServer` Lifecycle

- `SessionHub.subscribeGlobal(listener, options?: { isPeer?: boolean })` tracks `interactiveGlobalClientCount` (`!isPeer`) and `peerGlobalClientCount` (`isPeer`), with `totalGlobalClientCount = interactive + peer`. Separately, `EndpointManager` tracks **`federatedGlobalClientCount`** — the count of `/api/v1/events` subscribers that individually pass **`checkFederationAccess(c) && !isPeerScopedRequest(c)`**.
- **Three invariants:**
  1. Local driver watchers run while `totalGlobalClientCount > 0` (stopping after `idleGraceMs` once all browsers AND peers disconnect).
  2. `EndpointManager` upstream peer SSE connections, mandatory initial snapshots, and federated delta delivery are driven **strictly by `federatedGlobalClientCount > 0`** (NEVER by keyless tunnel tabs or `?scope=local` tabs!). When the last federated browser closes on A (`federatedGlobalClientCount === 0`), A closes its upstream SSE to B (after short grace, e.g. `5_000ms`, configurable to `0` in tests), dropping B's `peerGlobalClientCount` to `0` — eliminating reciprocal `A <-> B` permanent keepalive!
  3. `ProxyServer` uses `hub.interactiveGlobalClientCount` and `hub.onInteractiveGlobalClientCountChange` uniformly across **`isAwayModeEffective()`**, **`scheduleDisconnectGraceRelease()`**, and **`getPodiumSettings().activeClients`**.
- **`ProxyServer.restart()`:** `stop()` calls `endpointManager.stop()` (aborting all upstream sockets/timers without bricking persisted state) and `start()` rebinds `onInteractiveGlobalClientCountChange` when `sessionHub` is created/restored.

---

## 5. Wire Protocol, Complete API Contract, Normative ID Rewrites, & Error Mapping

### 5.1 Composite Federated Session ID Codec (`src/agents/types.ts`)

- Local sessions: `<agentId>:<nativeId>`. Assert in `SessionHub.registerDriver` that `driver.id !== "ep"`.
- Remote sessions: `ep:<endpointId>:<remoteSessionId>` (e.g., `ep:k7m2p9q4:codex:019c91ab-...`).
- **Exact parser (`parseFederatedSessionId`):**
  - If `!raw.startsWith("ep:")` → `{ scope: "local", localSessionId: raw }`.
  - Find `secondColon = raw.indexOf(":", 3)`; extract `endpointId = raw.slice(3, secondColon)` and `remoteSessionId = raw.slice(secondColon + 1)`.
  - Validate `ENDPOINT_ID_PATTERN.test(endpointId)` (`/^[a-z0-9]{8,16}$/`), `!remoteSessionId.startsWith("ep:")`, and `parseSessionId(remoteSessionId) !== undefined`.
  - Encode `remoteSessionId` and `requestId` **exactly once** with `encodeURIComponent(...)` when building outbound peer URLs (Hono already decodes route params once).
- If a bookmarked `?session=ep:<id>:...` references a deleted endpoint, `GET /api/v1/sessions/:id` returns `404 { code: "endpoint_not_found" }`.

### 5.2 Complete REST & SSE Contract

| Route / Event                                | Scope / Routing                                                             | Request / Response Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/podium/node`                    | Local (Admin auth)                                                          | `200 PodiumNodeInfo` (`nodeId`, `hostname`, `version`, `platform`, `pathSeparator`, `protocolVersion: 1`, `authRequired`).                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/v1/endpoints`                      | Local (Admin auth; degrades if keyless non-loopback)                        | `200 { local: PodiumNodeInfo, endpoints: EndpointPublicView[], federationAllowed: boolean, federationReason?: "admin_key_required" }`. `EndpointPublicView` omits secrets and includes `id`, `name`, `baseUrl`, `enabled`, `hasApiKey`, `status`, `lastError?`, `lastErrorCode?`, `latencyMs?`, `nodeId?`, `hostname?`, `version?`, `platform?`, `pathSeparator?`, `createdAt`, `updatedAt`.                                                                                                                                         |
| `POST /api/v1/endpoints/test`                | Local (`checkFederationAccess` + 15/60s rate limit)                         | Req: `{ baseUrl, apiKey? }`. Runs full §3.4 handshake without persisting. Res: `200 { ok: true, node: PodiumNodeInfo, latencyMs, unauthenticatedRemoteWarning?: boolean }` or `{ ok: false, code, message, latencyMs? }`.                                                                                                                                                                                                                                                                                                            |
| `POST /api/v1/endpoints/:id/test`            | Local (`checkFederationAccess` + 15/60s rate limit)                         | Tests saved endpoint using its `SecretStorage` key (fail-closed `503 endpoint_secret_locked` if `hasApiKey && missing`). Updates runtime health snapshot.                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/v1/endpoints`                     | Local (`checkFederationAccess` + 15/60s rate limit)                         | Req: `{ name, baseUrl, apiKey?, enabled?, allowUnauthenticatedRemote? }`. Runs full §3.4 handshake before persisting. Res: `201 EndpointPublicView`.                                                                                                                                                                                                                                                                                                                                                                                 |
| `PATCH /api/v1/endpoints/:id`                | Local (`checkFederationAccess` + 15/60s rate limit when changing `baseUrl`) | Req: `{ name?, baseUrl?, apiKey?, clearApiKey?, enabled?, allowUnauthenticatedRemote? }`. Changing `baseUrl` requires `apiKey` or `clearApiKey: true` when `hasApiKey`, clears `allowUnauthenticatedRemote`, runs §3.4 handshake, and mints a fresh `id` (retiring old `id`) if verified `nodeId` changed. Res: `200 EndpointPublicView` (with optional `replacedEndpointId`).                                                                                                                                                       |
| `DELETE /api/v1/endpoints/:id`               | Local (`checkFederationAccess`)                                             | Bumps generation, aborts streams, removes secret & state, broadcasts `endpoint_removed`. Res: `200 { deleted: true, warning?: string }`.                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /api/v1/sessions`                       | Unified default, OR `?endpointId=<id>`                                      | Unified: Local + cached/fast-probed enabled remotes (fair `limit` per source, merged desc by `updatedAt`, cap `500`). `?endpointId=`: direct coalesced refresh for that endpoint (`15s` timeout).                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/v1/agents`                         | Local default, OR `?endpointId=<id>`                                        | Proxies `GET /api/v1/agents?refresh=...` with `X-AM-Peer-Hop: 1` when `endpointId` is remote.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET /api/v1/agents/:agentId/config-options` | Local default, OR `?endpointId=<id>`                                        | Proxies remote agent model/effort/permission catalog for New Chat on target machine.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GET /api/v1/podium/workspaces`              | Local default, OR `?endpointId=<id>`                                        | Proxies remote VS Code workspaces + `allowOutsideWorkspaceAccess` + `homeDir`.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /api/v1/podium/directories`             | Local default, OR `?endpointId=<id>`                                        | **Skips local `cwdValidation`** when `endpointId` is remote; forwards raw `path` so the owning remote OS validates Windows/macOS/Linux paths and computes `parent`.                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /api/v1/sessions`                      | Local default, OR body `endpointId`                                         | When `endpointId` is remote, **skips local `authorizeWorkspaceCwd`**, strips `endpointId`, forwards `{ agentId, cwd, text, clientRequestId, config }` (`75s` timeout), and returns federated `UnifiedSession`.                                                                                                                                                                                                                                                                                                                       |
| `ep:<id>:<remoteId>` session routes          | Routed to owning remote peer                                                | Covers `GET/PATCH /sessions/:id`, `GET /sessions/:id/events`, `GET /sessions/:id/config-options`, `PATCH /sessions/:id/config`, `POST /sessions/:id/messages`, `POST /sessions/:id/interrupt`, `POST /sessions/:id/fork` (**skips local `authorizeWorkspaceCwd`**), `POST /sessions/:id/interactions/:requestId`.                                                                                                                                                                                                                    |
| Global SSE `/api/v1/events`                  | Interactive browsers receive local + federated events                       | Adds 3 hub events alongside `session_upsert`/`session_removed`/`podium_state`:<br>• `endpoint_status`: `{ endpointId, status, latencyMs?, lastError?, lastErrorCode?, node?: Partial<PodiumNodeInfo> }` (`status` ∈ `"connecting" \| "connected" \| "unreachable" \| "auth_error" \| "secret_locked" \| "node_mismatch" \| "auth_required_unconfirmed" \| "disabled" \| "federation_unavailable"`)<br>• `endpoint_sessions_sync`: `{ endpointId, generation, sessions: UnifiedSession[] }`<br>• `endpoint_removed`: `{ endpointId }` |

### 5.3 Normative Session ID Rewrite Table (`federateSession`)

All inbound remote sessions pass through one **`federateSession(endpoint, rawSession)`** normalizer after Zod validation:

- Reject/drop if `rawSession.id.startsWith("ep:")` or `parseSessionId(rawSession.id) === undefined`.
- Set `id = makeFederatedSessionId(endpoint.id, rawSession.id)`.
- Rewrite `forkedFrom` (if present and valid local ID) → `makeFederatedSessionId(endpoint.id, rawSession.forkedFrom)` (drop invalid/`ep:` values).
- Rewrite every `pendingInteractions[i].sessionId` → `makeFederatedSessionId(endpoint.id, item.sessionId)` (drop invalid/`ep:` entries).
- Overwrite `endpointId = endpoint.id` and `endpointName = endpoint.name` (never trusting peer-supplied fields).

| Payload / SSE Frame                                                   | Exact Fields Rewritten                                              | Notes                                                                                                      |
| --------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /sessions`, `endpoint_sessions_sync`                             | Each `sessions[i]` via `federateSession`                            | Also stamps `endpointId` + `endpointName`.                                                                 |
| `GET /sessions/:id`                                                   | `session` via `federateSession`; `pendingInteractions[i].sessionId` | `events[]` (`UnifiedEvent`) carry no `sessionId` field (`src/agents/types.ts:311-369`), validated via Zod. |
| `POST /sessions`, `PATCH /sessions/:id`, `PATCH /sessions/:id/config` | `session` via `federateSession`                                     |                                                                                                            |
| `POST /sessions/:id/fork`                                             | `session` via `federateSession` **AND** top-level `forkedFrom`      | Ensures "Open fork" / lineage always points to owning remote peer.                                         |
| Global SSE `session_upsert`                                           | `sessionId` + `session` via `federateSession`                       | Dropped if generation stale or `ep:` inbound.                                                              |
| Global SSE `session_removed`                                          | `sessionId`                                                         | Dropped if generation stale or `ep:` inbound.                                                              |
| Session SSE `event`                                                   | None (`UnifiedEvent` has no `sessionId`)                            | Preserve SSE `id: <event.seq>`, Zod-validate payload.                                                      |
| Session SSE `interaction_request`                                     | Top-level `data.sessionId` (`PendingInteraction` JSON)              | **Omit SSE `id:`** so `Last-Event-ID` never advances (matches `podiumRoutes.ts:2095`).                     |
| Session SSE `interaction_resolved`                                    | Top-level `data.sessionId` (`InteractionResolution` JSON)           | Matches `podiumRoutes.ts:2099`.                                                                            |
| Session SSE `replay_complete`, `reset`                                | `sessionId`                                                         |                                                                                                            |
| Session SSE `peer_error`                                              | `sessionId` (hub-synthesized federated ID)                          | Emitted right before closing stream on failure.                                                            |
| Structured HTTP errors (`409`/`503`/etc.)                             | `body.sessionId` (when present & valid local ID)                    | Enables "Open fork" / conflict navigation to remote peer.                                                  |

### 5.4 Non-Blocking Cache, Mandatory Initial Snapshot, & Memory Bounds

- **Unfiltered per-endpoint cache:** `EndpointManager` ALWAYS fetches `GET <peer>/api/v1/sessions?scope=local&limit=100` (unfiltered by `agentId`) with per-endpoint in-flight promise coalescing, and applies `agentId`/`limit` filtering in memory for `GET /api/v1/sessions`.
- **Non-blocking unified `GET /api/v1/sessions`:** Returns cached sessions immediately if synced within `10s` or while global SSE is connected; otherwise waits at most **`1_500ms`** on cold start before returning Local + ready peers while sleeping peers complete in the background and push `endpoint_sessions_sync`.
- **Ordered, Bounded Reconnect Sync + Mandatory Bootstrap Snapshot:**
  1. On upstream global SSE connect (generation `G`), buffer incoming `session_upsert`/`session_removed` deltas up to **`MAX_SYNC_BUFFER_FRAMES = 500`** and **`MAX_SYNC_BUFFER_BYTES = 2 MiB`**. If the buffer overflows while `GET /sessions?scope=local&limit=100` is still pending, abort the sync, close the upstream SSE, and reconnect with exponential backoff.
  2. When the GET completes (and `E.generation === G`), replace `E`'s cache, replay buffered deltas in order (never resurrecting a concurrently deleted session), broadcast `endpoint_sessions_sync`, and switch to live forwarding.
  3. **Mandatory initial snapshot for new federated browser tabs:** Whenever a new browser tab subscribes to `/api/v1/events` and satisfies **`checkFederationAccess(c) && !isPeerScopedRequest(c)`**, immediately queue current `endpoint_status` AND cached `endpoint_sessions_sync` for that subscriber strictly **before** any subsequent live deltas — eliminating the race between initial `GET /sessions` and `EventSource` attach!
- **Concurrency & Global SSE Memory Bounds:**
  - `MAX_CONCURRENT_PEER_SESSION_STREAMS = 32` globally (`MAX_STREAMS_PER_ENDPOINT = 8`) → `429 too_many_streams`.
  - Per-frame SSE cap: `MAX_SSE_FRAME_BYTES = 2 MiB`; per-browser write queue cap: `MAX_SSE_QUEUED_BYTES = 4 MiB`; **global SSE write queue cap across all streams: `MAX_GLOBAL_SSE_QUEUED_BYTES = 32 MiB`** (evicting/closing the slowest stalled browser stream if exceeded).
- **`peer_error` Codes & `App.tsx` Handling:**
  - Terminal codes (`session_not_found`, `endpoint_not_found`): close `EventSource` without retrying, invoke removed-session/endpoint UI recovery, clear `?session=` if deleted.
  - Endpoint-degraded codes (`endpoint_auth_failed`, `endpoint_unreachable`, `too_many_streams`): show inline stream status banner and pause `EventSource` reconnect loops until `endpoint_status` returns to `connected` (or explicit retry on `too_many_streams`).
  - Single-stream drop (`stream_dropped`): if the owning endpoint's `endpoint_status` is still `connected`, reconnect with bounded exponential backoff (`2s`, `4s`, `8s`, max `15s`) using the last seen event `seq` cursor; if the endpoint is degraded, pause until `connected`.

### 5.5 Structured Error Mapping & Post-Dispatch Mutation Uncertainty

| Upstream Remote Outcome                                                                                                  | Primary Hub HTTP Status & Code                               | Browser Behavior                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Remote `401` (`missing`/`invalid`)                                                                                       | `502 endpoint_auth_failed`                                   | Inline banner (_"Check Admin API Key"_); **NEVER logs out local Podium**                                                                                                                                                      |
| Remote `403` (`forbidden` — only LLM key set)                                                                            | `502 endpoint_admin_key_required`                            | Inline banner (_"Configure an Admin API Key on remote host"_)                                                                                                                                                                 |
| Remote `403` (`code: "host_not_allowed"` or `"Host not allowed"`)                                                        | `502 endpoint_host_rejected`                                 | Inline banner (_"Remote host rejected Host header — update remote AM or allowlist"_)                                                                                                                                          |
| Remote `403` (`workspace_forbidden`)                                                                                     | **`403 workspace_forbidden`** (pass-through)                 | Inline workspace boundary/trust error (excluded from logout)                                                                                                                                                                  |
| Remote `503` (`locked` — remote SecretStorage locked)                                                                    | `502 endpoint_secret_locked`                                 | Inline banner (_"Remote host SecretStorage is locked"_)                                                                                                                                                                       |
| Dev Tunnel `3xx` login redirect / `.devtunnels.ms` HTML                                                                  | `502 tunnel_auth_required`                                   | Inline banner (_"Dev Tunnel appears private — set visibility to Public + Admin key"_)                                                                                                                                         |
| Local `SecretStorage` locked / missing / `baseUrl` mismatch                                                              | `503 endpoint_secret_locked`                                 | Inline banner (_"Local SecretStorage locked — re-save endpoint key"_)                                                                                                                                                         |
| **Timeout OR post-dispatch connection reset/EOF** on mutation (`POST /sessions`, `/fork`, `/messages`)                   | **`504 endpoint_outcome_unknown`**                           | Warn user before retrying; preserve original `clientRequestId` on `create`/`fork` so explicit retry deduplicates safely (UI **never** auto-retries `POST /messages`)! Pre-connect failures return `502 endpoint_unreachable`. |
| Remote `400`/`404`/`409`/`503` domain errors (`session_busy`, `idempotency_conflict`, `unsupported`, `turn_in_progress`) | Pass through exact status & `{ message, code?, sessionId? }` | Rewrite `sessionId` → federated `ep:` ID for recovery navigation.                                                                                                                                                             |

---

## 6. Podium Frontend UI & Cross-OS Isolation

1. **Zero Clutter for Single-Machine Users:** When `endpoints.length === 0`, sidebar renders NO machine filter strip and NO machine badges — only the compact **Endpoints** footer button (`[data-endpoints-trigger]`) beside **Environment Doctor**.
2. **Multi-Machine Sidebar (`SessionSidebar.tsx`):**
   - Machine filter strip (`[data-testid="endpoint-filter-strip"]`): `All`, `Local`, plus each enabled remote endpoint with status dot.
   - Remote session rows show `[data-testid="session-endpoint-badge"]` (`<endpointName>`); search matches `endpointName`.
   - Degraded banner (`[data-testid="endpoint-degraded-banner"]`) lists offline/auth-failed/unconfirmed peers with **Manage** action while Local & healthy peers remain usable.
   - `claudeInstalled` inspects **local** agents & **local** sessions only.
3. **Endpoints Manager Modal (`EndpointsModal.tsx`):**
   - Full accessibility (`role="dialog"`, `aria-modal="true"`, `#root` `inert`, bidirectional `Tab`/`Shift+Tab` trap, `Escape` focus restore to `[data-endpoints-trigger]`).
   - Local node summary card (hostname, version, short nodeId, Admin key status) + non-blocking keyless security tip when `local.authRequired === false`.
   - When `federationAllowed === false`, shows a clear inline notice instructing the user to set a local Admin API Key before managing remote endpoints over a tunnel/LAN.
   - Remote endpoint list with status, latency, hostname/version, **Test** (`POST /endpoints/:id/test`), **Enable/Disable**, **Edit** (requiring new `apiKey` or `clearApiKey` on `baseUrl` change), and **Remove**.
   - Add form (`[data-testid="add-endpoint-form"]`) with **Name**, **Endpoint URL**, **Admin API Key**, explicit **Allow unauthenticated remote** checkbox only when prompted by `remote_auth_recommended`, **Test Connection**, and **Save**.
4. **Cross-OS Safe New Chat (`NewChatPane.tsx`, `WorkspacePicker.tsx`, `App.tsx`):**
   - Target Machine selector (`[data-testid="new-chat-endpoint-select"]`) when ≥1 enabled remote endpoint exists.
   - Maintain `agentsByEndpoint` in `App.tsx` (fetching `GET /api/v1/agents?endpointId=<id>` and `GET /api/v1/agents/:agentId/config-options?endpointId=<id>` for the selected target machine).
   - Key `WorkspacePicker` by `targetEndpointId` (`key={targetEndpointId}`) so switching machines resets browse state and advances `browseEpochRef` — preventing delayed Linux responses from landing on a Windows remote tab.
   - Scope `localStorage` draft caches (`lastCwd`, `lastAgent`, `modelByAgent`, `effortByAgent`), `agentConfigCacheRef`, `OptimisticUserMessage`, and `RestoredDraftState` by `endpointId`. Switching Target Machine clears `cwd`, `pendingSubmissionRef`, and `dangerousConfirmed`.
   - In `App.tsx`, `endpoint_sessions_sync` applies the same `sessionTitleVersionRef` / `sessionConfigVersionRef` / `createdSessionIdsRef` / `removedSessionReasonsRef` / deep-link preservation invariants as `loadInitialData`. `endpoint_removed` clears selected session (if owned by that endpoint), resets `selectedEndpointFilter` to `"all"`, and purges that endpoint's `localStorage` keys & config cache.
5. **Transcript Header, Composer, & Doctor (`TranscriptPane.tsx`, `Composer.tsx`, `DoctorModal.tsx`):**
   - Transcript header displays machine badge (`Local` / `<endpointName>`) when ≥1 remote endpoint exists.
   - `Composer` suppresses local `Claude Hook` / `Away Mode` CTA banners on remote sessions.
   - `DoctorModal` shows a machine tab strip (`Local` | enabled remotes) when ≥1 remote endpoint exists; remote tabs query `GET /api/v1/agents?refresh=1&endpointId=<id>` only (never calling local `/podium/settings` or showing local Claude hook controls) and fall back to `Local` if the viewed remote endpoint is removed/disabled.

---

## 7. File Layout, Testing, Docs, & Runnable E2E Plan

### Implementation Files

- **Backend (`src/`):**
  - `src/utils/constant.ts`, `src/agents/types.ts`, `src/agents/sessionHub.ts`, `src/server/middleware/originMiddleware.ts`, `src/server/endpoints/urlSafety.ts`, `src/server/endpoints/safePeerTransport.ts`, `src/server/endpoints/endpointManager.ts`, `src/server/schemas/podium.ts`, `src/server/routes/podiumRoutes.ts`, `src/server/ProxyServer.ts`, `src/extension.ts`, `package.json`.
- **Frontend (`web/src/`):**
  - `web/src/types.ts`, `web/src/api.ts`, `web/src/components/EndpointsModal.tsx`, `web/src/components/SessionSidebar.tsx`, `web/src/components/NewChatPane.tsx`, `web/src/components/WorkspacePicker.tsx`, `web/src/components/TranscriptPane.tsx`, `web/src/components/Composer.tsx`, `web/src/components/DoctorModal.tsx`, `web/src/App.tsx`.
- **Dev/E2E Peer Harness (0 bytes in VSIX — excluded by `.vscodeignore`):**
  - `scripts/podium-peer-harness.cjs`: installs a minimal `Module._load` stub for `"vscode"` (providing `window.createOutputChannel`, `window.showWarningMessage`, `workspace.getConfiguration`, `workspace.workspaceFolders`, `workspace.isTrusted`, and `Uri.file`) before requiring `../out/server/ProxyServer.js` (compiled by `pnpm run build-tests`), starts a real isolated `ProxyServer` on `--port 33334` with explicit `--admin-key`, distinct `nodeId`, temp `--codex-home`, and `--workspace`, prints a JSON ready line, and shuts down cleanly on `SIGINT`/`SIGTERM`.

### Verification & Test Plan

1. **Backend Mocha (`src/test/server/podiumEndpoints.test.ts`):**
   - **IP literals & socket-time SSRF:** blocked IP literals (`169.254.169.254`, `0.0.0.0`, `0251.0376.0251.0376`, `2852039166`, `[::ffff:169.254.169.254]`, `[fe80::1%25eth0]`, `[64:ff9b:1::1]`, `[2001::1]`, `[fd00:ec2::254]`) rejected BEFORE dialer runs; encoded path traversal (`%2e%2e`, `%2f`, `%5c`) rejected; mock resolver dual-homed rebinding rejected for BOTH `options.all === true` and `options.all === false`.
   - **`originMiddleware.ts`:** non-loopback `Host: 192.168.1.50:23333` with valid Admin Bearer passes; wrong Admin Bearer returns `401` (not `403`); valid Admin Bearer + untrusted `X-Forwarded-Host` rejected `403 host_not_allowed`; `Origin` / `Cookie` / `Sec-Fetch-Mode` / keyless / missing credential rejected `403 host_not_allowed`.
   - **Keyless-primary gate & SSE revocation:** non-loopback keyless `GET /sessions` degrades to local-only, `GET /endpoints` returns `federationAllowed: false`, `POST /endpoints` returns `403 federation_admin_key_required`; clearing/rotating local Admin key closes active SSE streams immediately.
   - **Revision-keyed secrets & URL change:** `PATCH` changing origin OR base path rejects secret reuse (`400 api_key_required_on_url_change`); `baseUrl` mismatch in `SecretStorage` envelope or locked storage fails closed (`503 endpoint_secret_locked`).
   - **Pre-`/health` oracle & unauthenticated remote consent:** Dev Tunnel `302` / HTML → `tunnel_auth_required`, arbitrary non-AM server / connection refused → uniform `endpoint_unreachable` without sending `Authorization`; `allowUnauthenticatedRemote` enforced on `POST`, `PATCH`, and runtime reconnect when a peer later drops its Admin key.
   - **Real two-server (`ProxyServer A` + `ProxyServer B`) tests:**
     - Self-peer (`400 self_endpoint`), duplicate URL/node (`409`), node mismatch (`node_mismatch`), saved-endpoint re-test (`POST /endpoints/:id/test`).
     - 1-hop anti-loop (`X-AM-Peer-Hop: 1` & `?scope=local`), `?scope=local` browser tab NOT counting as peer (`Away Mode` intact), reciprocal `A <-> B` zero-idle release.
     - Complete Session ID rewrite verification (`id`, `forkedFrom`, `pendingInteractions[*].sessionId`, `ForkSessionResponse.forkedFrom`, `SessionDelta`, SSE `interaction_*`/`replay_complete`/`reset`/`peer_error`, error body `sessionId`).
     - SSE lifetime (survives > multiple JSON-deadline intervals on heartbeats; silent stream closes on idle timeout), mandatory initial snapshot on new browser tab, reconnect buffer overflow aborts & retries, slow-reader & global SSE memory caps.
     - Post-dispatch commit-then-disconnect AND timeout on `POST /sessions` & `/fork` returning `504 endpoint_outcome_unknown` with `clientRequestId` deduplication on retry.
2. **Frontend Vitest (`EndpointsModal.test.tsx`, `SessionSidebar.test.tsx`, `NewChatPane.test.tsx`, `DoctorModal.test.tsx`):**
   - `EndpointsModal` CRUD, saved-endpoint test, accessibility (`inert`, `Tab` trap, `Escape` focus restore), URL-change key prompt, unauthenticated remote confirmation, keyless primary tip, `federationAllowed: false` state.
   - `SessionSidebar` zero-clutter default, machine filter strip, remote badge, search by `endpointName`, degraded banner, local-only `claudeInstalled`.
   - `NewChatPane` + `WorkspacePicker` machine switching (`agentsByEndpoint`, remote `config-options`, delayed Linux listing discarded on Windows remote, per-endpoint `localStorage` isolation, `endpointId` sent on create).
   - `DoctorModal` local vs remote tabs (no local Claude Hook on remote tab; fallback to Local on removal).
3. **Docs & Changeset:** Update `README.md`, `docs/README.md`, add `.changeset/podium-multi-endpoints.md` (`minor`).
4. **`.agents/skills/podium-e2e/SKILL.md` Expansion (Step 4.11, renumbering Mobile to Step 4.12):**
   - Add `:33334` port-free check in Step 1.
   - Launch `node scripts/podium-peer-harness.cjs --port 33334 --admin-key ... --codex-home ... --workspace ...` (after `pnpm run build-tests`) with `trap` cleanup on exit.
   - Verify in real Chromium on `:33333`: zero initial clutter → self-peer rejection → wrong-key `endpoint_auth_failed` (no logout) → test & save `:33334` → `Escape` focus restore → unified sidebar + filter strip + badge → open remote session live transcript → rename & fork remote session (federated `ep:` ID & `forkedFrom`) → New Chat Target Machine remote workspaces → `X-AM-Peer-Hop: 1` rejected `400 peer_hop_forbidden` → stop `:33334` isolated degraded banner → remove endpoint clean purge → Mobile `390x844` zero overflow on filter strip & Endpoints modal → Step 5 full teardown (`:33333` & `:33334` free, persisted test endpoints removed).
