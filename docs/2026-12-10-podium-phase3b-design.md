# Podium Phase 3b Design (Claude Code External Approval Hook & Away Mode), 2026-12-10

> **Status:** Implemented on `v3` (Phase 3b). Baseline: `v3` (`40a9811`, Phase 3a Claude Code Live Watch + Managed Interactive Control implemented). See [v3 Requirements](v3-requirements.md) and [Phase 3a Design](2026-12-10-podium-phase3-design.md).

## Problem & Goals

Phase 3a lets Podium live-watch any external Claude Code CLI / Desktop session and take over idle sessions via a managed `claude -p --resume` child process. However, when a developer already has an active Claude Code terminal or Desktop session running (`lockState === "busy"`), Phase 3a intentionally refuses to spawn a second writer — so if that external session pauses on a tool permission prompt or `AskUserQuestion` after the developer steps away from the desk, the session stalls until the developer returns.

Phase 3b adds **opt-in remote approvals for external Claude Code sessions** while preserving two hard product invariants:

1. **Zero impact on Proxy-only users and normal desktop workflow:**
   - Upgrading to v3, activating the extension, or running `Configure Claude Code Settings` (LLM Proxy setup) **never** modifies `hooks` in `~/.claude/settings.json`, adds no VS Code status bar chrome, and adds no new VS Code Command Palette entries.
   - All setup, uninstall, and Away Mode controls live cohesively inside the **Podium Web UI** (`/podium`).
2. **Away Mode gated by both user preference and live Podium connectivity:**
   - User preference (`awayModePreference`) defaults to `false` (`OFF`) and persists in VS Code `globalState`.
   - Effective interception is active **only when `awayModePreference === true` AND at least one Podium web tab has an active global SSE connection** (`effectiveActive = awayModePreference && activeClientCount > 0`).
   - Whenever no Podium browser tab is connected — or `awayModePreference === false` — incoming `PermissionRequest` HTTP hooks receive an immediate `200 {}` no-decision pass-through so local terminal / Desktop prompts behave identically to having no hook installed.

### Non-Goals (Phase 3b)

- No VS Code Command Palette or status-bar toggle for Away Mode or hook setup (single coherent surface in `/podium`).
- No automatic installation or auto-migration of `~/.claude/settings.json` on startup or during LLM Proxy configuration.
- No remote free-text steering into an already-running external Claude CLI/Desktop process (still `409 session_busy` for `POST /messages` while the external process holds the session; Phase 3b specifically unlocks remote approval / `AskUserQuestion` via HTTP hooks).
- No editing of project-level `.claude/settings.json` or `.claude/settings.local.json`; Phase 3b manages only `<claudeHome>/settings.json` and only writes session-scoped `updatedPermissions` (`destination === "session"`).
- No custom plan-rendering editor for `ExitPlanMode`: because Claude Code requires `updatedInput` for `ExitPlanMode` and generic approval previews truncate JSON at 500 characters, `ExitPlanMode` hooks pass through immediately with `200 {}` for local review in Phase 3b rather than risking blind or incomplete plan acceptance.

## Empirically Verified Claude Code HTTP Hook Reality (`claude 2.1.333`)

Verified directly against local `claude 2.1.333` with an isolated `CLAUDE_CONFIG_DIR` and mock Anthropic + HTTP hook servers:

1. **Hook payload, header auth & cross-instance managed tag (`PermissionRequest`):**
   - Configuring a `hooks.PermissionRequest` entry with `{ type: "http", url: "http://127.0.0.1:<port>/api/v1/hooks/claude/permission-request", timeout: 300, headers: { "X-Agent-Maestro-Hook-Secret": "<secret>", "X-Agent-Maestro-Managed": "$AGENT_MAESTRO_MANAGED_SESSION" }, allowedEnvVars: ["AGENT_MAESTRO_MANAGED_SESSION"] }` sends a `POST` with `Content-Type: application/json`, the static secret header verbatim, and `X-Agent-Maestro-Managed: "1"` whenever the Claude process was spawned by **any** Agent Maestro instance (`""` for all external Claude CLI/Desktop sessions — verified directly on `claude 2.1.333`).
   - Payload shape:
     ```json
     {
       "session_id": "<uuid>",
       "transcript_path": "<claudeHome>/projects/<encoded>/<uuid>.jsonl",
       "cwd": "/path/to/workspace",
       "prompt_id": "<uuid>",
       "permission_mode": "default",
       "hook_event_name": "PermissionRequest",
       "tool_name": "Bash",
       "tool_input": { "command": "...", "description": "..." },
       "permission_suggestions": [
         { "type": "setMode", "mode": "acceptEdits", "destination": "session" }
       ]
     }
     ```
   - `PermissionRequest` fires **only** when Claude Code is about to prompt for permission (never for pre-approved/safe read-only calls).
2. **Response semantics:**
   - **`200` empty body or `200 {}`:** Treated as "no decision" — Claude Code immediately continues normal local prompting (`--permission-prompt-tool` / local TUI / Desktop dialog).
   - **`200` with decision JSON:**
     ```json
     {
       "hookSpecificOutput": {
         "hookEventName": "PermissionRequest",
         "decision": {
           "behavior": "allow",
           "updatedInput": { "...": "..." },
           "updatedPermissions": [{ "...": "...", "destination": "session" }]
         }
       }
     }
     ```
     - `allow` (+ optional `updatedPermissions` filtered to `destination === "session"`): grants tool execution.
     - `allow` with `updatedInput: { ...tool_input, answers: { [questionText]: joinedLabels } }` on `AskUserQuestion`: answers the prompt and resumes the turn without waiting on the local UI.
     - `deny` with `{ behavior: "deny", message: "...", interrupt: false }`: denies the single tool call; Claude receives the denial message as a tool error and continues.
     - `deny` with `{ behavior: "deny", message: "...", interrupt: true }`: denies and interrupts the turn.
   - **Connection failure / non-2xx / timeout (when `onFailure` is omitted):** Non-blocking; Claude cancels the HTTP request at `timeout` seconds (verified: socket aborted at ~1,994 ms for `timeout: 2`) and falls back to normal local handling.
3. **Parallel firing on AM-managed sessions (single-window and multi-window safe):**
   - When AM runs its own managed `claude -p --resume --permission-prompt-tool stdio` child (Phase 3a), Claude fires **both** `can_use_tool` over stdio **and** the global `PermissionRequest` HTTP hook in parallel.
   - **Cross-instance deduplication:** `ClaudeStreamClient` injects `AGENT_MAESTRO_MANAGED_SESSION=1` into the child environment (`src/agents/drivers/claudeStreamClient.ts`). Because the hook sends `X-Agent-Maestro-Managed: $AGENT_MAESTRO_MANAGED_SESSION`, **even if two VS Code / AM instances on different ports share the same `<claudeHome>`**, the hook endpoint immediately returns `200 {}` whenever `X-Agent-Maestro-Managed === "1"`, in addition to checking local `this.runtimes.has(sessionId) || this.spawningRuntimes.has(sessionId)`.
4. **Local resolution while HTTP hook is still open (critical empirical finding):**
   - When the user walks back to their desk and approves or denies the prompt locally in Claude CLI / Desktop while AM is holding the HTTP `PermissionRequest` open, **Claude `2.1.333` does NOT immediately abort the HTTP request** (the HTTP connection stays open until either AM replies, the hook times out, or the Claude process exits).
   - However, Claude **does** immediately proceed with the session:
     - On local **allow**: Claude executes the tool and writes a `user` record containing `tool_result` (referencing the `tool_use`'s `callId`) to `<session_id>.jsonl` (and fires `PostToolUse`).
     - On local **deny**: Claude writes an error `user` record containing `tool_result` (`is_error: true`, referencing the `tool_use`'s `callId`) to `<session_id>.jsonl` (note: `PostToolUseFailure` does **not** fire on local permission deny, and `tool_use` is flushed ~100 ms asynchronously after `PermissionRequest`).
     - On local **abort / exit**: the external PID disappears from `sessions/<pid>.json` or the HTTP socket closes.
   - **Implication for stale-card cleanup:** Relying solely on HTTP `req` abort would leave a stale card on Podium after a local answer until hook timeout. Instead, AM combines three complementary signals to auto-resolve stale external hook cards and release the HTTP socket with `200 {}`:
     1. **HTTP request abort / socket close** (`c.req.raw.signal`, covering Claude process exit, client-side hook timeout, or future Claude versions that cancel on local decision).
     2. **Correlated JSONL transcript progression watcher** (see §4 below for exact `tool_call` ↔ `tool_result` `callId` matching, indistinguishable-call group handling, and truncation-safe baseline rebasing).
     3. **Server-side safety deadline** slightly shorter than Claude's hook `timeout` (hook `timeout: 300` s; AM holds for `290` s from request arrival, then returns `200 {}` and resolves the card as `outcome: "expired"`). Node's default `headersTimeout` (60 s) and `requestTimeout` (300 s) only govern receiving the HTTP request body; the response wait is governed solely by AM's 290 s timer.

```mermaid
flowchart LR
    Ext["External Claude CLI / Desktop"] -->|"POST /api/v1/hooks/claude/permission-request\n(X-Agent-Maestro-Hook-Secret, X-Agent-Maestro-Managed)"| HookGuard["App-level Hook Guard + bodyLimit\n(pre-parse: loopback + no-proxy + Host + no-Origin + secret)"]
    HookGuard --> Check{"X-Agent-Maestro-Managed === '1'?\nOR local managed/spawning?\nOR ExitPlanMode?\nOR !awayModeEffective?"}
    Check -->|"Yes (no-op)"| Pass["Immediate 200 {} (local UI unaffected)"]
    Check -->|"No (Away Mode active)"| Driver["ClaudeDriver.handleExternalPermissionHook()"]
    Driver -->|"SSE interaction_request + session_upsert"| UI["/podium InteractionCard"]
    UI -->|"POST /api/v1/sessions/:id/interactions/:reqId"| Driver
    Driver -->|"200 hookSpecificOutput.decision"| Ext
    Tailer["Correlated JSONL tool_result / post-baseline idle, socket abort, or 290s deadline"] -->|"resolved_elsewhere / expired + 200 {}"| Driver
```

## Architecture & Key Design Decisions

### 1. Security Model: Dedicated Hook Secret + App-Level Pre-Parse Local-Only Guard

Why a dedicated Hook Secret instead of writing the Admin API Key into `~/.claude/settings.json`:

- `~/.claude/settings.json` is a plaintext user config file on disk; putting AM's Admin API Key there would weaken Admin Key isolation and break whenever the user sets, changes, or clears the Admin API Key (or runs keyless on localhost/Private Dev Tunnel).
- When the user clicks **Enable Remote Approvals** in Podium:
  - AM generates a 32-byte cryptographically random secret (`randomBytes(32).toString("base64url")`), persists it in VS Code `SecretStorage` under `CLAUDE_HOOK_SECRET_KEY = "agent-maestro.claudeHookSecret"`, and writes it into the AM-managed hook's `headers["X-Agent-Maestro-Hook-Secret"]` in `<claudeHome>/settings.json`.
  - **Persistence ordering:** `SecretStorage.store(...)` MUST succeed **before** writing `<claudeHome>/settings.json`. If `SecretStorage` is unavailable or locked, install fails closed with `503` without mutating `settings.json`.
  - **Separate lifecycle from `restoreApiKeys()` (preserves existing `apiAuth.test.ts` contracts):**
    - `ProxyServer` tracks `claudeHookSecret: ApiKeyState`, a monotonic `claudeHookSecretGeneration: number`, and its own `pendingHookSecretRefresh: Promise<void>` independently of `apiKeys.llm` / `apiKeys.admin` and `pendingRefreshes`.
    - Add a dedicated `proxy.restoreClaudeHookSecret()` called from `src/extension.ts` right alongside `await proxy.restoreApiKeys()` (never adding a 3rd `secrets.get` call inside `restoreApiKeys()`, which keeps `src/test/apiAuth.test.ts`'s `controlledSecrets()` batch-of-2 harness 100% untouched). `restoreClaudeHookSecret()` only _reads_ an already-stored secret (never calls `secrets.store`, never touches `settings.json`) and uses `claudeHookSecretGeneration` so a slow startup read can never overwrite a newer local install/rotation.
    - Extend `watchApiKeySecrets()` (watching `event.key === CLAUDE_HOOK_SECRET_KEY` via its own generation-guarded `refreshClaudeHookSecret()`) so any deletion or rotation from another VS Code window bumps `claudeHookSecretGeneration`, immediately cancels all in-flight hook admissions and expires all held hook interactions authenticated under an older generation, and broadcasts `podium_state`.
- **Threat model & middleware mounting order for `POST /api/v1/hooks/claude/permission-request`:**
  - **Honest trust boundary with VS Code Dev Tunnels:** Because `ProxyServer` listens on a single HTTP server (binding `0.0.0.0:<port>`) and VS Code Port Forwarding / Azure Dev Tunnels relays remote internet traffic into the host over a **loopback TCP connection** (`127.0.0.1` / `::1`) with `X-Forwarded-*` headers, `socket.remoteAddress` alone blocks direct LAN peers (`192.168.x.x`) but does **not** by itself distinguish local processes from a Dev Tunnel relay. Therefore, **the 256-bit `X-Agent-Maestro-Hook-Secret` is the primary authentication boundary**, reinforced by strict local-only request checks.
  - **Exact middleware & route order in `ProxyServer.ts`:**
    1. Keep `/api/v1/hooks/claude/permission-request` **subject to** `createOriginGuardMiddleware` (do NOT add to `HEALTH_PATH` exemptions).
    2. Add `/api/v1/hooks/claude/permission-request` to `AUTH_EXEMPT_V1_PATHS` so `createAdminAuthMiddleware` skips Admin Key / cookie auth for this path.
    3. Mount the dedicated **Hook Guard Middleware** + Hono's built-in `bodyLimit({ maxSize: 512 * 1024 })` (reusing `hono/body-limit`, matching `src/server/routes/openai/codexSearchRoutes.ts:114` so both `Content-Length` and `Transfer-Encoding: chunked` streams are capped at 512 KiB with `413` before JSON parsing) via `this.app.use("/api/v1/hooks/claude/permission-request", ...)` **before** `this.app.route("/api/v1", this.getApiV1Routes())` (`ProxyServer.ts:181`).
    4. Register the handler as a plain Hono `app.post("/hooks/claude/permission-request", ...)` (omitted from `/openapi.json`), parsing JSON and validating with Zod only after the pre-parse guard and `bodyLimit` pass.
  - **Pre-parse Hook Guard checks (all run BEFORE body reading / JSON parsing / Zod validation):**
    1. **Loopback TCP peer (`403` otherwise):** Require `c.env?.incoming?.socket?.remoteAddress` (Node adapter binding; fail closed if absent) to be `127.0.0.1`, `::1`, or `::ffff:127.0.0.1`. (Unit tests calling `app.request()` explicitly supply `{ incoming: { socket: { remoteAddress } } }` or run against a real ephemeral loopback HTTP server.)
    2. **Reject proxy-forwarded traffic (`403`):** Inspect all incoming request header names case-insensitively and reject any request carrying **any `x-forwarded-*` header** (prefix match, catching `x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `x-forwarded-port`, etc.), `forwarded`, or `via`.
    3. **Strict loopback `Host` header (`403`):** Require raw `Host` to be strictly `127.0.0.1`, `localhost`, or `[::1]` (with optional `:<port>` numeric port; reject `*.localhost`, `*.devtunnels.ms`, `*.github.dev`, LAN IPs, and CORS allowlist hosts).
    4. **Reject browser `Origin` (`403`):** Reject any request carrying an `Origin` header — even same-origin or when `proxyServerCorsOrigins` includes `"*"`.
    5. **Constant-time hook secret (`401` / `503`):** Require `claudeHookSecret.status === "set"` (`503` if `"locked"`, `401` if `"unset"`) and `constantTimeEqual(headerSecret, claudeHookSecret.value)` (`401` on missing/mismatch). Capture the matching `authSecretGeneration = this.claudeHookSecretGeneration` and pass it into `handleExternalPermissionHook(...)` so any revocation or rotation before or after admission immediately expires the request.
    6. **Bounded body (`413`) & bounded concurrency (`200 {}` pass-through):** `bodyLimit` enforces `512 KiB` (`413` on both `Content-Length` and chunked bodies); `ClaudeDriver` caps total **admitted + in-discovery** hook requests at `MAX_PENDING_HOOK_INTERACTIONS = 32` (returning `200 {}` pass-through when saturated so a flood never exhausts memory or stalls Claude).
  - **Revocation & rotation:**
    - On **Remove Hook**, remove the hook entry from `<claudeHome>/settings.json` first, then delete `agent-maestro.claudeHookSecret` from `SecretStorage` (if `settings.json` removal fails, report the error without falsely claiming removal; if `settings.json` removal succeeds but `SecretStorage.delete` fails, surface the error clearly while still bumping `claudeHookSecretGeneration`, clearing in-memory secret state, and settling all pending hook interactions with `200 {}`).
    - On **Update / Repair Hook** (e.g., port mismatch), always **rotate** the secret (bumping `claudeHookSecretGeneration` and expiring any hooks authenticated with the old secret) so a stale process now listening on the old port can never replay the previous token.
  - **Trust assumption:** Any local process capable of binding `127.0.0.1:<configuredPort>` while Agent Maestro is stopped could receive hook POSTs until the hook is uninstalled; keeping the hook opt-in, rotating the secret on port repair, and tightening `<claudeHome>/settings.json` permissions to owner-only minimize exposure.

### 2. Idempotent `<claudeHome>/settings.json` Manager (`src/agents/drivers/claudeHookConfig.ts`)

Clean, standalone module responsible for inspecting, installing, uninstalling, and safely mutating `<claudeHome>/settings.json`:

- **Target file:** `<claudeHome>/settings.json`, where `<claudeHome>` uses the exact same resolver as `ClaudeDriver` (`agent-maestro.claudeHome` → `CLAUDE_CONFIG_DIR` → `~/.claude`).
- **Expected URL uses the actual active listening port:** Always derive `<port>` from `proxy.getStatus().port` (`this.port`, which honors `AGENT_MAESTRO_PROXY_PORT` in `src/extension.ts:34`), not `readConfiguration().proxyServerPort`, so isolated test/E2E runs on `:33333` match accurately.
- **Identification without non-standard JSON fields:** To guarantee 100% compatibility with Claude Code's strict hook schema validation, AM does **not** add unknown custom properties to the hook object. Instead, AM identifies its managed hook handler as an entry inside an un-matched (no `matcher`, no `if`) `hooks.PermissionRequest` rule where `type === "http"` and `url` parses to `http:` with hostname `127.0.0.1`, `localhost`, or `[::1]` and exact pathname `"/api/v1/hooks/claude/permission-request"`. Any user-maintained rule that carries a custom `matcher` or `if` condition is treated as user-owned and never touched or deleted.
- **Complete settings structure written (merged into existing `<claudeHome>/settings.json`):**
  ```json
  {
    "hooks": {
      "PermissionRequest": [
        {
          "hooks": [
            {
              "type": "http",
              "url": "http://127.0.0.1:<port>/api/v1/hooks/claude/permission-request",
              "timeout": 300,
              "headers": {
                "X-Agent-Maestro-Hook-Secret": "<secret>",
                "X-Agent-Maestro-Managed": "$AGENT_MAESTRO_MANAGED_SESSION"
              },
              "allowedEnvVars": ["AGENT_MAESTRO_MANAGED_SESSION"]
            }
          ]
        }
      ]
    }
  }
  ```
  (Omitting `matcher` matches all tool names including `Bash`, `Edit`, `Write`, `AskUserQuestion`, and MCP tools, per Claude Code's hook spec.)
- **Cross-writer & cross-window atomic update helper (`withClaudeSettingsLock` / `updateClaudeSettingsFile`):**
  - Export shared locking & update helpers from `claudeHookConfig.ts` used by **both** `installClaudePermissionHook` / `uninstallClaudePermissionHook` **and** `configureClaudeCode` (`src/commands/configuratorCommands.ts:241`, when writing User Settings or Project Settings):
    1. **Ownership-safe cross-process lock file (`<settingsPath>.am.lock`):**
       - Acquire exclusively using `fsPromises.open(lockPath, O_CREAT | O_EXCL | O_WRONLY, 0o600)` and write `{ pid, nonce, createdAt }` (recording the handle's `fstat().ino` + `nonce`). Retry with short jittered backoff (up to 3 s) on `EEXIST`.
       - **Race-free stale-lock recovery:** Only treat a lock as stale when its mtime is >30 s old AND its recorded `pid` is dead (`ESRCH`), or as a hard fallback when mtime is >120 s old. Recover by atomically `rename`ing `<settingsPath>.am.lock` to a unique tombstone `<settingsPath>.am.lock.stale.<nonce>` (at most one concurrent waiter's `rename` succeeds on that inode; others see `ENOENT` and simply retry `O_EXCL`), unlinking the tombstone, and retrying acquisition.
       - **Ownership-safe release in `finally`:** Verify the current lockfile still carries our `nonce` (or matching `ino`) before unlinking, so a paused writer can never delete another writer's freshly acquired lock.
    2. **Hold the same lock across `SecretStorage` + `settings.json` on install/uninstall:** Wrap the entire `install` (`SecretStorage.store` + `settings.json` write) and `uninstall` (`settings.json` removal + `SecretStorage.delete`) critical section inside `withClaudeSettingsLock(settingsPath, ...)` so a delayed uninstall in one window can never delete a newer installation's secret from another window.
    3. **Read-modify-write inside the lock:** Read the latest `settings.json` inside the lock, run the pure `mutator(current)` (so `configureClaudeCode` recomputes merged `env` fields from `current` while applying the user's QuickPick choices, never clobbering hooks or overwriting invalid/symlinked files), and write atomically via an exclusive temp file (`O_CREAT | O_EXCL | O_WRONLY`, mode `0o600` when `restrictToOwner` is true or when `settings.json` contains a hook secret) + `fchmod(fd, 0o600)` on POSIX + `fsPromises.rename`.
  - **Cross-OS mount refusal:** Reuse `isCrossOsClaudeMount(claudeHome, platform)` from `claudeDriver.ts` (rejecting both Linux `/mnt/<drive>/...` and Windows `\\wsl$\...` / `\\wsl.localhost\...` mounts) → status `"unsupported"`.
  - **Symlink policy:** Inspect `<claudeHome>/settings.json` via `fsPromises.lstat()`. If it is a symlink (common in dotfile managers like Stow/Nix/chezmoi), **refuse to overwrite** with status `"unsupported"` and a clear warning explaining that symlinked `settings.json` is not auto-edited so AM never breaks the user's dotfile symlink.
  - **Schema validation:** Refuse to overwrite if `settings.json` contains invalid JSON, if the root value is not a plain JSON object, if `hooks` is present and not a plain object, or if `hooks.PermissionRequest` is present and not an array → status `"invalid_settings"`.
  - **Uninstall cleanup:** Remove only AM's managed handler from un-matched `hooks.PermissionRequest` rules, preserving any sibling non-AM handlers in the same `hooks` array; prune empty `{ hooks: [] }` wrappers, empty `PermissionRequest: []`, and empty `hooks: {}`. Never delete `settings.json` itself.
- **Status inspection (`inspectClaudePermissionHookStatus`):**
  - Returns:
    - `installed`: `boolean` (`true` only when `state === "installed"`)
    - `state`: `"not_installed" | "installed" | "port_mismatch" | "secret_mismatch" | "secret_locked" | "invalid_settings" | "unsupported"`
    - `settingsPath`: `string` (resolved `<claudeHome>/settings.json`)
    - `configuredUrl?`: `string`
    - `expectedUrl`: `string` (`http://127.0.0.1:<activePort>/api/v1/hooks/claude/permission-request`)
    - `warning?`: `string`
  - When `claudeHookSecret.status === "locked"` and a hook entry exists in `settings.json`, report `state: "secret_locked"` with an actionable message rather than a misleading `secret_mismatch`. When `claudeHookSecret.status === "unset"` and a hook entry still exists in `settings.json` (e.g., secret deleted from another window), report `state: "secret_mismatch"` so Podium offers 1-click **Repair Hook**. Also treat a legacy/drifted AM hook missing `allowedEnvVars: ["AGENT_MAESTRO_MANAGED_SESSION"]` as `secret_mismatch` / repairable so 1-click repair upgrades it cleanly.

### 3. Away Mode State Machine, Presence Definition & Restart Ownership

Ownership & persistence live on **`ProxyServer`** (not inside the disposable `SessionHub`), so `Restart API Server` (`ProxyServer.ts:335-338`) cleanly preserves Away Mode preference and hook wiring:

- **Saved preference (`awayModePreference`):**
  - Read from `this.context.globalState?.get<boolean>(PODIUM_AWAY_MODE_STATE_KEY, false) ?? false` (optional-chained so partial `ExtensionContext` test mocks never crash).
  - Updated via `await this.context.globalState?.update(PODIUM_AWAY_MODE_STATE_KEY, value)`.
  - Reset to `false` automatically when the user clicks **Remove Hook** (`DELETE /api/v1/podium/hooks/claude`), so re-installing months later never surprises the user with immediate interception.
- **Unambiguous Presence Definition (`activeClientCount`):**
  - Defined strictly as `SessionHub.globalClientCount` — the number of active Podium browser tabs subscribed to the global SSE stream `GET /api/v1/events` (`globalListeners.size`).
  - Why global SSE only (not `totalSubscribers`): every open `/podium` tab maintains exactly one `/api/v1/events` stream (`web/src/App.tsx:188`), whereas viewing a session opens a second per-session SSE stream (`web/src/App.tsx:309`). Using `globalListeners.size` gives an exact 1:1 count of connected Podium UI tabs and ensures a headless per-session-only consumer cannot secretly arm Away Mode for prompts on other sessions it cannot see.
- **Reliable SSE teardown (`src/server/routes/podiumRoutes.ts:472-506, 561-625`):**
  - Fix both `globalEventsRoute` and `getSessionEventsRoute` so:
    1. Any `.catch` in `enqueue` calls `done()` rather than setting `closed = true` directly (avoiding the bug where `done()` short-circuits and skips `unsubscribe()` + `clearInterval`).
    2. Also check `sseStream.aborted` before/after `sseStream.write(chunk)` (since Hono's `StreamingApi.write()` swallows underlying writer errors internally at `hono/dist/utils/stream.js:42`, while `c.req.raw.signal` abort and `sseStream.onAbort` / Node response `close` set `sseStream.aborted = true` and trigger `done()`).
    3. Additionally bind **`c.env?.outgoing?.once("close", done)`** (matching `@hono/node-server`'s own teardown hook at `index.mjs:1059` — **never** `incoming.once("close")`, because on Node 22+ `IncomingMessage` emits `"close"` immediately once the zero-byte GET request body finishes while the SSE response is still live!) and explicitly unregister listeners (`outgoing?.off("close", done)` and `c.req.raw.signal.removeEventListener("abort", done)`) inside `done()`.
    4. _(Known mobile network boundary: if a phone enters a silent TCP half-open blackhole without FIN/RST, Node's response/socket close fires once the OS TCP keep-alive / write timeout tears down the socket; AM does not require an extra client ACK protocol in Phase 3b, while normal tab close, navigation, reload, and FIN/RST disconnects trigger immediate teardown.)_
- **Effective state, disconnect grace timer & `SessionHub` watcher coupling:**
  - `effectiveAwayMode = awayModePreference && sessionHub.globalClientCount > 0`.
  - `SessionHub` exposes:
    - `get globalClientCount(): number`
    - `onGlobalClientCountChange(listener: (count: number) => void): () => void` (fired on **every** `subscribeGlobal` add and unsubscribe so `activeClients` stays exact across all tabs; **NOT** fired during `SessionHub.dispose()` because `ProxyServer.stop()` handles shutdown teardown directly without arming a new disconnect grace timer).
    - Optional `hasPendingInteractions?(): boolean` on `AgentDriver` (`src/agents/driver.ts`), plus an explicit `SessionHub.notifyPendingInteractionsChanged()` method (the single trigger called by `ClaudeDriver` whenever a pending hook interaction settles) so `SessionHub.maybeScheduleStop()` defers `stopAllWatchers()` while any driver has active pending hook interactions (including during the 15 s disconnect grace window) **and** reliably schedules `stopAllWatchers()` once the final pending hook settles when `totalSubscribers === 0`.
  - **On `globalClientCount` transition `> 0 → 0` (while server is running, NOT stopping/disposing):**
    - Start a disconnect grace timer (`AWAY_DISCONNECT_GRACE_MS = 15_000` ms, bound to a monotonic `disconnectEpoch` so an older timer can never fire after a reconnect).
    - If `globalClientCount` is still `0` after 15 s (and `disconnectEpoch` matches), release all pending **hook** interactions with `null` (`200 {}`) and emit `interaction_resolved` (`outcome: "expired"`), which invokes `SessionHub.notifyPendingInteractionsChanged()` so watchers wind down cleanly. (AM-managed Phase 3a stdio interactions are unaffected.)
  - **On `globalClientCount` transition `0 → >= 1` (or any count change `1 → 2`, `2 → 1`):**
    - If transitioning from `0`, bump `disconnectEpoch` and cancel any active disconnect grace timer.
    - Bump `settingsVersion` and broadcast `podium_state` (carrying `{ serverInstanceId, version, ... }`) to all global SSE subscribers so every tab stays synchronized on `activeClients`, `awayMode`, `awayModeEffective`, and `claudeHook`.
  - **Eliminating initial `GET /podium/settings` vs SSE race AND reload-safe versioning:**
    - `ProxyServer` generates a random per-instance `serverInstanceId = randomUUID()` at construction and increments `settingsVersion` on **every** settings/hook/secret mutation **and** every `globalClientCount` change.
    - `globalEventsRoute` sends an initial `event: podium_state` frame (including `serverInstanceId` and `version`) right after `: connected\n\n` (after subscribing, so `activeClients >= 1` is already reflected).
    - `App.tsx` tracks `lastSettingsRef = { serverInstanceId, version }` and resets it on global SSE reconnect (`source.onerror` / auth change): responses from the same `serverInstanceId` with `version < lastSettingsRef.version` are ignored (preventing a slow pre-SSE `GET /podium/settings` from overwriting the fresher SSE snapshot), while any response carrying a new `serverInstanceId` (e.g., after a VS Code window reload / extension host restart) immediately supersedes `lastSettingsRef` so open tabs never freeze on stale state.
  - **On `PUT /api/v1/podium/settings` (`{ awayMode: false }`):**
    - Immediately cancel any in-flight hook admissions and release all pending hook interactions on the current `ClaudeDriver` with `null` (`200 {}`) + `outcome: "expired"` (intentional reuse of the existing `InteractionOutcome` union; Podium simply dismisses the card via `interaction_resolved`), persist `false`, bump `settingsVersion`, and broadcast `podium_state`.
  - **On `ProxyServer.stop()` / `Restart API Server`:**
    1. Set `this.stopping = true`, bump `this.disconnectEpoch`, and cancel any active disconnect grace timer (preventing any timer from arming during teardown).
    2. Dispose `this.sessionHub` (which immediately cancels all in-flight hook admissions, settles all held hook entries with `200 {}`, and closes all Podium SSE streams via `onDispose()`).
    3. Close only idle keep-alive sockets via `server.closeIdleConnections?.()` and `await` `server.close()` (never calling global `server.closeAllConnections()`, so any healthy active `/api/anthropic` or `/api/openai` LLM inference streams can drain naturally without being cut off).
    4. On `start()`, clear `this.stopping = false` and construct a fresh `SessionHub` + `ClaudeDriver` wired to `ProxyServer`'s preserved `awayModePreference`, `claudeHookSecret`, and `onGlobalClientCountChange` listener (starting cleanly with `globalClientCount = 0`).

### 4. Integrating External Hook Interactions into `ClaudeDriver`

Reuse Phase 3a's existing `PendingInteraction`, `InteractionCard`, `SessionHub`, and `POST /api/v1/sessions/:id/interactions/:requestId` pipeline while keeping hook transport cleanly discriminated:

- **Discriminated `PendingClaudeInteractionEntry` union (`source: "managed" | "hook"`):**
  - `source: "managed"` (Phase 3a): backed by `ClaudeStreamClient` (`controlRequestId`).
  - `source: "hook"` (Phase 3b):
    ```ts
    interface PendingHookInteractionEntry {
      source: "hook";
      pending: PendingInteraction;
      nativeId: string;
      /** Secret generation that authenticated this request; any change expires the entry. */
      authSecretGeneration: number;
      toolName: string;
      /** Retained only for `AskUserQuestion` (needed for `updatedInput`); omitted for other tools to bound memory. */
      originalInput?: Record<string, unknown>;
      /** Canonical fingerprint of `tool_input` used for exact `tool_call` correlation without retaining large blobs. */
      inputFingerprint: string;
      sessionSuggestions: ClaudePermissionSuggestion[];
      questionTextById?: Map<string, string>;
      /** `tool_call` ID once unambiguously correlated in the JSONL transcript. */
      matchedCallId?: string;
      /** Set of `callId`s that already had a `tool_result` at hook arrival (or post-truncation snapshot). */
      preExistingResultCallIds: Set<string>;
      /** Highest event `seq` observed at hook arrival (or post-truncation rebuild). */
      baselineSeq: number;
      /** Idempotent settlement callback — first caller wins, subsequent calls are no-ops. */
      settle: (
        decision: Record<string, unknown> | null,
        outcome: InteractionOutcome,
      ) => void;
      deadlineTimer: NodeJS.Timeout;
      followUpPollTimer?: NodeJS.Timeout;
      cleanupAbort?: () => void;
    }
    ```
  - Narrow `entry.source === "managed"` at every managed-only site (`respondInteraction`, `interruptTurn`, `handleControlCancel`, `handleClientClosed`).
  - In `ClaudeDriver.dispose()`: cancel every hook entry's `deadlineTimer`, `followUpPollTimer`, and `cleanupAbort`, and call `entry.settle(null, "expired")` **before** `stopWatching()` / `pendingInteractions.clear()`, so every open HTTP hook request completes immediately with `200 {}`.
- **Unpredictable request IDs (prevents cross-restart replay):**
  - Generate each hook interaction's `requestId` as `${nativeId}:hook:${randomUUID()}` (never a restarting monotonic counter). A delayed click from a stale browser tab after `ProxyServer` restarts will receive `409 interaction_not_found` (or `404 session_not_found` if a transient session never flushed to disk) and can never authorize a new prompt.
- **Transient session storage for brand-new sessions (eliminates `404`, duplicate rows & missed first transcript batch):**
  - Store a `transientSessions = new Map<string, UnifiedSession>()` in `ClaudeDriver` for external hooks whose `<sessionId>.jsonl` does not exist on disk yet at `t = 0 ms` (keyed by `nativeId`, created from `{ session_id, cwd }`, `title: "Active Claude Session"`).
  - `getSession(nativeId)`, `listSessions(limit)`, and `emitSessionUpdateForThread(nativeId)` consult `transientSessions` when no disk file / `activeTail` exists yet, decorating it with `controlMode: "attached"`, `lockState: "busy"`, `capabilities: { ...READ_ONLY_CLAUDE_CAPABILITIES, approveInteraction: true }`, and `pendingInteractions`.
  - Because `getSession(nativeId)` returns the transient session, `SessionHub.getEvents(nativeId)` returns `[]` (not `404`) and `POST /sessions/:id/interactions/:requestId` succeeds before `<sessionId>.jsonl` exists on disk.
  - Once `indexFileMetadata` discovers `<sessionId>.jsonl` on disk (same `id: "claude:<nativeId>"`), evict `transientSessions.delete(nativeId)` so the sidebar never shows duplicate rows.
  - If a transient session's final hook settles and **no** disk file ever appeared, evict `transientSessions.delete(nativeId)` and emit `session_removed` (`sessionId: "claude:<nativeId>"`) so no ghost row lingers in the sidebar.
  - **Late-JSONL tail attachment without dropping the first batch:** In both `handleFileChanged` and `runFallbackPoll`, if a `nativeId` in `viewedNativeIds` or with an active hook entry has no `ActiveTailState` yet, call `ensureActiveTail(nativeId, { emitInitial: this.viewedNativeIds.has(nativeId) })` — when a viewer is already connected to that session's SSE stream (having received an empty `[]` snapshot while the file was missing), emit the initial batch (propagating `emitInitial` through `pendingActiveTails` / `state.pendingEmit` cleanly if `watchSession` and `handleFileChanged` race, so the first batch is emitted once and never silently consumed with `emitEvents: false`).
  - **Transcript path validation:** When validating `payload.transcript_path`, verify **both** `isRegularFileWithinProjectsRoot(transcriptPath)` **and** `path.basename(transcriptPath) === `${sessionId}.jsonl`` before caching it in `idToPath`.
- **Per-session cancellable admission reservation & tail release policy:**
  - Track in-flight hook admissions in `inflightHookAdmissions = new Map<string, Set<InflightHookAdmission>>()` (keyed by `nativeId`, with total count across all sessions) **before the first `await`**. Each `InflightHookAdmission` holds `{ nativeId, authSecretGeneration, cancelled, cancel(), deadlineTimer, cleanupAbort }`:
    - **Immediate cancellation during discovery:** If secret revocation/rotation, Away Mode OFF, `dispose()`, client `abortSignal`, or the 290 s `deadlineTimer` fires while filesystem discovery is still awaiting, `admission.cancel()` immediately resolves the outer HTTP hook Promise with `null` (`200 {}`) and sets `admission.cancelled = true` so the late-completing discovery never publishes a card.
    - **Session-level conflict reservation:** `hasActiveOrInflightHook(nativeId)` returns `true` for both `inflightHookAdmissions.has(nativeId)` and `pendingInteractions` hook entries, preventing a concurrent `sendMessage` from spawning a conflicting managed child while an external hook is mid-discovery (even when the external process has no PID file).
    - **Capacity reservation & early-return cleanup:** Check `activeHookCount + totalInflightHookAdmissions < MAX_PENDING_HOOK_INTERACTIONS` (32) synchronously before adding the admission record; remove the admission record in `finally` and release any newly opened `activeTails` entry if the session is unviewed, has no remaining pending/in-flight hooks, and has no managed runtime.
  - Include every `nativeId` with pending hook entries in:
    1. `refreshProjectDirWatchers()` (so project dirs outside the top 16 still receive `fs.watch` events), and
    2. Phase 1 of `runFallbackPoll()` (independent of the top-12 scan window, polling every 2 s even if no tab has the thread open).
  - When a session's last pending hook settles and the session is **not** in `viewedNativeIds` (and has no managed runtime), release its `activeTails` entry so hook-only traffic does not retain multi-MB transcripts in memory.
  - Always invoke `emitSessionUpdateForThread(nativeId)` explicitly whenever a hook interaction is added or settled (and extend `lastEmittedState` to track `controlMode` + `pendingCount` alongside `status` + `lockState`).
- **Ownership & `session_busy` conflict symmetry:**
  - Separate `pendingRuntimes` from **`spawningRuntimes`** (populated only _after_ `acquireSessionRuntime` passes both the external-PID check and `!hasActiveOrInflightHook(nativeId)` and begins spawning `claude`), so a competing `sendMessage` that is about to fail `409 session_busy` never causes a real external hook to pass through.
  - In `sendMessage`: if `hasActiveOrInflightHook(nativeId)` is true (even if `sessions/<pid>.json` has not been written yet or the external process is `claude -p`), reject immediately with `409 session_busy` before calling `ensureSessionRuntime` (and re-check inside `acquireSessionRuntime` right before entering `spawningRuntimes`).
  - In `decorateSession`: treat `!runtime && (Boolean(externalOwner) || hasPendingHookInteraction(nativeId))` as `lockState: "busy"`.
  - When `!runtime && hasPendingHookInteraction(nativeId)`:
    - `controlMode`: `"attached"`
    - `capabilities`: `{ ...READ_ONLY_CLAUDE_CAPABILITIES, approveInteraction: true }`
    - `lockReason`: `"External Claude session — approve prompts above, or close it to send messages"`
- **Admission flow (`handleExternalPermissionHook(payload, authSecretGeneration, abortSignal)`):**
  1. Fast-path synchronous guards (return `null` → `200 {}`):
     - `this.disposed` || `abortSignal.aborted`
     - `authSecretGeneration !== this.getCurrentHookSecretGeneration()`
     - `payload.isManagedByAgentMaestro` (`X-Agent-Maestro-Managed === "1"`)
     - `!this.isAwayModeActive()`
     - `this.runtimes.has(sessionId) || this.spawningRuntimes.has(sessionId)`
     - `payload.tool_name === "ExitPlanMode"` (deferred to local review; see Non-Goals)
     - `payload.tool_name === "AskUserQuestion"` with empty/invalid `questions` array (pass through locally rather than rendering an empty card)
     - `this.activeHookCount + this.totalInflightHookAdmissions >= MAX_PENDING_HOOK_INTERACTIONS` (32)
  2. **Register cancellable `InflightHookAdmission` BEFORE the first `await`:**
     - Create the outer response Promise, start the `290_000` ms `deadlineTimer`, attach the `abortSignal` listener, and insert the `InflightHookAdmission` into `inflightHookAdmissions.get(sessionId)` so revocation, Away Mode OFF, `dispose()`, abort, deadline, and competing `sendMessage` checks all see and can cancel it immediately.
  3. Async discovery & fresh baseline capture:
     - Resolve `<sessionId>.jsonl` (invalidating `projectDirCache` on miss and validating `payload.transcript_path` with exact basename + projects-root check).
     - If file exists, `ensureActiveTail(sessionId)` (recording `openedNewTail = !existed`). **Always bring a pre-existing cached tail current (`await this.pollActiveTail(active, this.viewedNativeIds.has(sessionId))`) BEFORE capturing `baselineSeq` and `preExistingResultCallIds`** so an unread `turn_duration` (`turn_status: "idle"`) from a previous turn on disk can never dismiss this new turn's prompt! Otherwise prepare transient session fallback.
  4. **Post-await TOCTOU re-check:** Immediately before promoting the admission into `pendingInteractions`, remove from `inflightHookAdmissions` and re-verify `!admission.cancelled`, `!this.disposed`, `!abortSignal.aborted`, `authSecretGeneration === this.getCurrentHookSecretGeneration()`, `this.isAwayModeActive()`, `!this.runtimes.has(sessionId)`, and `!this.spawningRuntimes.has(sessionId)`. If any check fails, clean up timers/abort listener, release `openedNewTail` if unviewed/unclaimed, and settle the outer Promise with `null` (`200 {}`).
  5. Transfer `deadlineTimer` + `cleanupAbort` + settlement resolver to `PendingHookInteractionEntry`, insert into `pendingInteractions`, emit cursorless `interaction_request` + explicit `emitSessionUpdateForThread(sessionId)`, ensure parent project dir is watched, and schedule a single 200 ms `followUpPollTimer` (cancelled on settle/dispose) so Claude's asynchronously flushed `tool_use` appears promptly above the card.
- **Exact reply semantics (`respondInteraction` for `source: "hook"`):**
  - `accept` → `{ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }`
  - `accept_session` → validate `entry.sessionSuggestions.length > 0` (`400 unsupported` otherwise) → `{ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedPermissions: entry.sessionSuggestions } } }`
  - `decline` → `{ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Declined via Agent Maestro Podium", interrupt: false } } }`
  - `cancel` / `{ kind: "cancel" }` → `{ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Cancelled via Agent Maestro Podium", interrupt: true } } }`
  - `user_input` (`AskUserQuestion`) → validate every question in `entry.pending.questions` has at least one non-empty answer, validate single-select questions (`!q.multiSelect`) have at most one value, reject unknown `qId`s with `400 unsupported`, map `answers[questionText] = values.join(", ")` → `{ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...entry.originalInput, answers } } } }`
- **Correlated `resolved_elsewhere` detector (inside `pollActiveTail`, running unconditionally outside `if (emitBatch)`):**
  - **Truncation-safe rebasing (`result.truncated === true`):** After feeding all lines from the rebuilt transcript snapshot, set each pending hook entry's `baselineSeq = rebuiltMaxSeq` (the highest `seq` in the rebuilt snapshot, **NOT** `0`) and repopulate `preExistingResultCallIds` from all `tool_result`s in the rebuilt snapshot, clearing `matchedCallId`. This guarantees historical `turn_status: "idle"` events re-read from byte 0 can **never** dismiss a live prompt, while subsequent post-rebuild appends continue to correlate cleanly.
  - **Step A (Unambiguous `callId` binding — reconsidering tentative bindings when groups grow):** Group **ALL** pending hook entries for `nativeId` (both currently matched and unmatched) by `(toolName, inputFingerprint)`. For each group, collect all matching `tool_call` events in `active.events` whose `callId` is not in the group's `preExistingResultCallIds` (and with `ev.seq > entry.baselineSeq` or not yet resolved at arrival):
    - If **exactly 1** pending hook entry exists in the group **AND** **exactly 1** unsettled matching `tool_call` exists → bind `entry.matchedCallId = ev.callId`.
    - If **`group.length > 1`** OR **`unsettledMatchingToolCalls.length > 1`** (indistinguishable parallel duplicate calls, including when a second identical hook arrives after the first was tentatively bound!) → **clear individual `matchedCallId` bindings across the entire group** so no single partial completion can mis-clear the wrong card.
  - **Step B (Resolve only on unambiguous signals):**
    - For an individually bound entry (`entry.matchedCallId !== undefined`): if a `tool_result` arrives with `ev.callId === entry.matchedCallId` (and not in `entry.preExistingResultCallIds`) → settle that exact `entry` with `(null, "resolved_elsewhere")`.
    - For an indistinguishable duplicate group (count $N > 1$): evaluate each entry against matching `tool_call`s post its own `baselineSeq` / not in its `preExistingResultCallIds`; settle entries in the group only once **every** unsettled matching `tool_call` in that group has received a `tool_result` (and at least $N$ matching `tool_result`s have arrived since the group's earliest baseline, so the first result leaves all duplicate cards pending).
    - If a **newly appended** `turn_status` event with `status === "idle"` arrives at `ev.seq > entry.baselineSeq` (excluding the rebuilt snapshot itself on truncation, and scoped to the entry's `turnId` when `matchedCallId` has a known `tool_call.turnId` or when no earlier-turn `turnId` mismatch exists) → settle the matching pending hook entries for `nativeId` with `(null, "resolved_elsewhere")`.
    - Do **NOT** clear a pending hook card on an unrelated `tool_result` (e.g., a parallel auto-approved `Read` finishing while `Bash` is still waiting) and do **NOT** clear on a queued `user_message` alone.

### 5. REST & SSE API Surface

All Podium management endpoints sit under existing `/api/v1/*` (protected by existing Admin API Key / browser session cookie policy):

| Method & Path                                  | Auth                                              | Purpose                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/podium/settings`                  | Admin / Cookie                                    | Returns `{ serverInstanceId: string, version: number, awayMode: boolean, awayModeEffective: boolean, activeClients: number, claudeHook: ClaudeHookStatus }`                                                                                                                                                                                                                      |
| `PUT /api/v1/podium/settings`                  | Admin / Cookie                                    | Body `{ awayMode: boolean }` → updates `awayModePreference`, immediately cancels in-flight admissions and releases pending hook prompts if turning `false`, bumps `version`, broadcasts `podium_state` on `/api/v1/events`, returns updated settings snapshot                                                                                                                    |
| `POST /api/v1/podium/hooks/claude/install`     | Admin / Cookie                                    | Serialized via ownership-safe lockfile across `SecretStorage` + `settings.json`; stores (or rotates on repair) hook secret in `SecretStorage` first, atomically installs/updates AM HTTP hook in `<claudeHome>/settings.json` (`0o600`), bumps `version`, broadcasts `podium_state`, returns updated settings snapshot                                                           |
| `DELETE /api/v1/podium/hooks/claude`           | Admin / Cookie                                    | Serialized via ownership-safe lockfile across `settings.json` + `SecretStorage`; atomically removes AM hook from `<claudeHome>/settings.json`, deletes hook secret from `SecretStorage`, resets `awayModePreference = false`, cancels in-flight admissions and releases pending hook interactions, bumps `version`, broadcasts `podium_state`, returns updated settings snapshot |
| `POST /api/v1/hooks/claude/permission-request` | App-level Pre-parse Guard + `bodyLimit` (512 KiB) | Internal (omitted from `/openapi.json`); receives Claude Code `PermissionRequest` HTTP hook POST; returns `200 {}` (no decision) or `200 { hookSpecificOutput: ... }`                                                                                                                                                                                                            |

Global SSE `/api/v1/events` emits `event: podium_state` (containing `serverInstanceId` + monotonic `version`) via a dedicated subscriber channel on `SessionHub` (keeping `AgentDriver`'s `SessionDelta` type unchanged):

- Sent immediately upon initial `/api/v1/events` connection (eliminating the startup `GET /podium/settings` race), on **every** `globalClientCount` change (`0 → 1`, `1 → 2`, `2 → 1`, `1 → 0`, each bumping `version`), on Away Mode toggles, and on Claude hook install/uninstall/secret changes.

### 6. Podium Web UI Design (Zero-Noise, Cohesive In-Web Experience)

1. **Compact Away Mode + Hook Control in `SessionSidebar` header:**
   - Next to Refresh / Sign Out, add a clean **Remote Approvals / Away** control:
     - **Hook not installed (`not_installed`):** subtle muted button (`Remote` / shield icon) — opens `RemoteApprovalModal`.
     - **Hook installed (`installed`), Away Mode OFF:** compact toggle pill `Away: Off` (clicks toggle ON immediately) + settings icon to open `RemoteApprovalModal`.
     - **Hook installed (`installed`), Away Mode ON:** highlighted amber/emerald pill `Away: On` with active pulse dot (clicks toggle OFF immediately) + settings icon.
     - **Attention states (`port_mismatch`, `secret_mismatch`, `secret_locked`, `invalid_settings`, `unsupported`):** compact amber warning button opening `RemoteApprovalModal` with exact cause and 1-click **Repair Hook** (where repairable).
2. **Remote Approvals Setup / Management Modal (`RemoteApprovalModal.tsx`):**
   - Clearly explains the model in 2 lines:
     - _When Away Mode is OFF (or no Podium browser is connected), external Claude Code sessions behave normally on your desktop._
     - _When Away Mode is ON, blocked permission prompts & questions from external Claude CLI/Desktop sessions appear here._
   - Prominently displays the resolved settings path (`settingsPath`, e.g. `~/.claude/settings.json`) and any `warning` (including explaining `CLAUDE_CONFIG_DIR` alignment if the user launches Claude with a custom config dir, or why a symlinked / invalid / WSL-mounted file cannot be edited).
   - Exact actions:
     - **Enable Remote Approvals** (`POST /api/v1/podium/hooks/claude/install`) → shows post-install notice: _"Restart or start a new Claude Code session for the hook to load (sessions started earlier won't call the hook)."_ and offers an inline Away Mode toggle.
     - **Repair / Update Hook** (on `port_mismatch` / `secret_mismatch` — rotates secret and updates URL).
     - **Remove Hook** (`DELETE /api/v1/podium/hooks/claude` — removes hook, deletes secret, resets Away Mode to OFF).
3. **Contextual Hint on External Busy Claude Sessions (`Composer.tsx` & `TranscriptPane.tsx`):**
   - **Header badge fix (`TranscriptPane.tsx:40-53`):** Check `session.controlMode === "attached"` **before** `session.lockState === "busy"` so external Claude sessions actively prompting via hook display `"Attached"` instead of `"Busy · live watch"`.
   - **Placeholder & Retry polish (`Composer.tsx:78, 164`):**
     - When `isWaitingInteraction && !canInterrupt`, show `"Respond to the pending prompt above"` (not `"...or click Stop"`).
     - Hide the **Retry** button while `isWaitingInteraction` is true on a busy external session so the user focuses on the active approval card.
   - **Subtle hint bar (shown ONLY on `agentId === "claude"` with `lockState === "busy"` and no pending interaction):**
     - `claudeHook.state === "not_installed"`: `External Claude session · Enable remote approvals` (opens modal).
     - `claudeHook.state === "installed"` and `!awayMode`: `External Claude session · Turn on Away Mode to approve prompts here` (1-click toggle).
     - `claudeHook.state === "installed"` and `awayMode`: `External Claude session · Remote approvals armed (Away Mode)`.
     - Any error/mismatch state (`port_mismatch`, `secret_mismatch`, `secret_locked`, `invalid_settings`, `unsupported`): amber inline warning `External Claude session · Remote approval hook needs attention` (opens modal).
   - Non-Claude sessions (e.g., Codex) and idle Claude sessions see **zero** extra UI.
4. **Clear approval action labels (`InteractionCard.tsx`):**
   - When `accept_session` is offered, display a compact one-line summary of the session-scoped permission update being granted (e.g. `"Session rule: setMode acceptEdits"` or `"Allow Bash(...) for this session"`) via an optional `sessionScopeSummary?: string` on `PendingInteraction`, so the user sees what `"Accept for session"` changes before clicking.
   - Distinguish `"Decline"` (deny this single call) from `"Stop turn"` / `"Cancel"` (`interrupt: true`, stops the turn) with clear tooltips/labels.
5. **Sidebar pending-approval visibility:**
   - Reuses existing `SessionSidebar.tsx` amber pulse dot for `waiting_approval` / `waiting_question` and `TranscriptPane.tsx` `Approval needed` / `Input needed` badges + `InteractionCard`.

## Codebase Layout (Phase 3b Delta)

```text
src/
├── extension.ts                                # Call `await proxy.restoreClaudeHookSecret()` alongside `restoreApiKeys()`
├── utils/
│   └── constant.ts                             # + CLAUDE_HOOK_SECRET_KEY, PODIUM_AWAY_MODE_STATE_KEY
├── commands/
│   └── configuratorCommands.ts                 # Use shared `updateClaudeSettingsFile` lockfile helper in `configureClaudeCode`
├── agents/
│   ├── driver.ts                               # + optional `hasPendingInteractions?(): boolean`
│   ├── types.ts                                # + optional `sessionScopeSummary?` on PendingInteraction, PodiumSettings/ClaudeHookStatus types
│   ├── sessionHub.ts                           # + globalClientCount, onGlobalClientCountChange, notifyPendingInteractionsChanged, podium_state subscription
│   └── drivers/
│       ├── claudeStreamClient.ts               # Inject `AGENT_MAESTRO_MANAGED_SESSION=1` in child env for cross-window dedup
│       ├── claudeHookConfig.ts                 # NEW: cross-process lockfile + inspect / atomic 0o600 install / atomic uninstall for <claudeHome>/settings.json
│       └── claudeDriver.ts                     # + handleExternalPermissionHook, generation-bound discriminated pendingInteractions, correlated JSONL resolved_elsewhere, transientSessions, attached mode, hook-pinned tails
├── server/
│   ├── ProxyServer.ts                          # Own awayModePreference (globalState), claudeHookSecret + generation (restoreClaudeHookSecret + onDidChange), serverInstanceId + version, disconnect grace timer (stopping-safe), closeIdleConnections + await server.close (preserving active LLM streams), mount pre-parse hook guard + bodyLimit before /api/v1 routes
│   ├── schemas/podium.ts                       # + PodiumSettingsSchema (with serverInstanceId & version), ClaudeHookStatusSchema, UpdatePodiumSettingsSchema, ClaudePermissionHookPayloadSchema, sessionScopeSummary?
│   └── routes/podiumRoutes.ts                  # Fix SSE teardown & outgoing close handling (never incoming.close); + GET/PUT /podium/settings, POST/DELETE /podium/hooks/claude, plain POST /hooks/claude/permission-request
web/src/
├── types.ts                                    # + PodiumSettings (with serverInstanceId & version), ClaudeHookStatus, sessionScopeSummary?
├── api.ts                                      # + fetchPodiumSettings, updatePodiumSettings, installClaudeHook, uninstallClaudeHook
├── App.tsx                                     # Hydrate settings with (serverInstanceId, version) guard & reconnect reset, listen to `podium_state` SSE, wire toggle & modal actions
└── components/
    ├── SessionSidebar.tsx                      # Compact Away Mode pill + Remote Approvals button
    ├── RemoteApprovalModal.tsx                 # NEW: one-click install / repair / uninstall + resolved path + Away Mode explanation
    ├── TranscriptPane.tsx                      # Prioritize "Attached" badge over "Busy · live watch"
    ├── Composer.tsx                            # Busy external Claude hint (all hook states), hide Retry & omit "click Stop" when !canInterrupt
    └── InteractionCard.tsx                     # Display sessionScopeSummary when present; clarify Decline vs Stop/Cancel
src/test/agents/
├── claudeHookConfig.test.ts                    # NEW: atomic 0o600 install/update/uninstall, cross-process lockfile serialization with configureClaudeCode, preserve existing hooks/matcher rules, symlink/corrupt/non-object/WSL refusal, secret_locked/mismatch, IPv4/localhost/[::1] URL matching
└── claudeDriverHook.test.ts                    # NEW: Away Mode gating (pref off, 0 clients, 15s reconnect grace, epoch & watcher release), random requestId across restart (409 on surviving session, 404 on vanished transient), secret-generation mid-discovery & post-admission expiration, managed & spawning & cross-window `X-Agent-Maestro-Managed: 1` dedup, ExitPlanMode passthrough, admission capacity reservation + early-return tail cleanup, allow/accept_session/decline/cancel/AskUserQuestion validation, correlated resolved_elsewhere (parallel Read+Bash, reversed completion, indistinguishable duplicate group, queued user_message, truncation rebuild baseline preserving live cards), transient brand-new session (getSession/listSessions/SSE initial-batch emission/reply/merge/session_removed on fileless settle), hook-pinned tail poll & release, post-await TOCTOU, dispose draining
src/test/server/
└── podiumHookRoutes.test.ts                    # NEW: app-level pre-parse guard (IPv4/IPv6/mapped loopback, missing socket fail-closed, any `X-Forwarded-*` including `X-Forwarded-Port` + `Forwarded`/`Via` rejection, untrusted Host rejection, Origin rejection even with CORS="*", secret 401/503, 512KiB `Content-Length` & chunked bodyLimit 413), management routes under keyless/Admin/cookie/LLM-only/locked-key policies, real TCP transport SSE close decrementing globalClientCount, `podium_state` version monotonicity across count changes (0→1→2→1→0), `ProxyServer.restart()` with active client & held hook (no lingering grace timer, clean port rebind), `SecretStorage` ordering & cross-window revocation, proxy-only zero-impact check (`restoreClaudeHookSecret` never calls `secrets.store`, zero new commands, `configureClaudeCode` preserves hooks)
README.md                                       # Document Podium Remote Approvals (opt-in) & Away Mode behavior
.agents/skills/podium-e2e/SKILL.md              # Add Phase 3b live browser + Claude CLI E2E checklist
.changeset/
└── podium-claude-remote-approval-hook.md       # NEW: minor changeset for Phase 3b
```

## Verification Plan

1. **Unit tests (Mocha, isolated temp `CLAUDE_CONFIG_DIR`, fake `SecretStorage` & `globalState`, real ephemeral loopback HTTP tests):**
   - `claudeHookConfig.test.ts`:
     - Fresh install creates `settings.json` (`0o600` on POSIX) with complete `hooks.PermissionRequest[].hooks[]` nesting including `X-Agent-Maestro-Managed` + `allowedEnvVars`; updating an existing `0o644` file tightens permissions to `0o600`.
     - Existing `settings.json` preserves `env`, `permissions`, other `hooks` events, sibling non-AM handlers inside `PermissionRequest`, and user rules with custom `matcher`/`if`.
     - Cross-writer serialization: concurrent `updateClaudeSettingsFile` / `withClaudeSettingsLock` calls (simulating `configureClaudeCode` racing with `installClaudePermissionHook` / `uninstallClaudePermissionHook`, and delayed uninstall vs fresh install across `SecretStorage`) preserve both `env` and `hooks` without lost updates; race-free stale-lock recovery (tombstone rename) and ownership-checked release prevent two waiters from deleting each other's lock.
     - Re-install on port change updates AM entry in-place with a rotated secret without duplicating; IPv4 (`127.0.0.1`), `localhost`, and IPv6 (`[::1]`) URLs all match.
     - Uninstall removes only AM's handler and prunes empty wrappers cleanly.
     - Corrupt JSON, non-object root/hooks, symlinked `settings.json`, and cross-OS mounts (`/mnt/c/...` and `\\wsl$\...`) fail safely without overwriting.
     - `inspectClaudePermissionHookStatus` distinguishes `not_installed`, `installed`, `port_mismatch`, `secret_mismatch`, `secret_locked`, `invalid_settings`, and `unsupported`.
   - `claudeDriverHook.test.ts`:
     - Pass-through (`null` → `200 {}`) when `awayModePreference === false`, `globalClientCount === 0`, `X-Agent-Maestro-Managed === "1"` (cross-window managed dedup), `ExitPlanMode`, empty `AskUserQuestion`, or session has an active local managed/spawning runtime.
     - Capacity & session-level reservation: 32 concurrent hooks in async discovery block a 33rd immediately (`200 {}`); a competing `sendMessage` while an external hook is mid-discovery (with no PID file) is rejected with `409 session_busy`; secret revocation / Away Mode OFF / abort / 290 s deadline during discovery settles the HTTP response immediately with `200 {}` and releases both the reservation and any unviewed newly opened tail.
     - Secret generation binding: deleting or rotating the secret either mid-discovery or after admission immediately expires the affected hook(s) with `200 {}` (`outcome: "expired"`).
     - Admitted hook sets `controlMode: "attached"`, `lockState: "busy"`, `capabilities.approveInteraction: true`, emits `interaction_request` + explicit `session_upsert`, and blocks competing `sendMessage` with `409 session_busy`.
     - Random `requestId` prevents a stale reply after driver recreation/restart from matching a new prompt (`409` on surviving session, `404` on vanished transient session; neither affects a newly pending prompt).
     - All reply shapes: `accept`, `accept_session` (strictly `destination === "session"` filtered + `sessionScopeSummary`), `decline` (`interrupt: false`), `cancel` (`interrupt: true`), and `AskUserQuestion` (required-answer & single-select cardinality validation, multi-select `", "` join, `{ kind: "cancel" }`).
     - Turning Away Mode OFF, uninstalling hook, or disconnecting last global SSE client past 15 s grace releases pending hook prompts with `200 {}` + `outcome: "expired"` and invokes `notifyPendingInteractionsChanged()` so `SessionHub` watchers wind down once zero subscribers and zero hooks remain; brief <15 s reconnect preserves prompts and stale timers cannot shorten a later grace period.
     - Correlated `resolved_elsewhere`: single tool local allow/deny clears card; cached tail with an unread prior-turn `turn_duration` (`idle`) is brought current before capturing `baselineSeq` so it does **not** clear a new turn's prompt; parallel auto-approved `Read` finishing while `Bash` waits does **not** clear `Bash`; reversed-order parallel completions clear the exact right card; staggered identical calls reconsider tentative bindings when the second identical hook arrives and leave both cards pending after the first result until all matching calls resolve; queued `user_message` does **not** prematurely clear; post-baseline same-turn `turn_status: "idle"` clears; JSONL truncation rebuilds `baselineSeq = rebuiltMaxSeq` so historical `turn_duration` records from earlier turns do **not** dismiss live prompts.
     - Brand-new transient session: `getSession`, `listSessions`, `getEvents` SSE replay, and `respondInteraction` all succeed before `<sessionId>.jsonl` exists; when the JSONL appears while a tab is watching, the first transcript batch is emitted to the connected viewer and merges into a single sidebar session; if the final hook settles without a file ever appearing, `session_removed` is emitted.
     - Hook-only unviewed tail is polled independently of the top-12 scan and released after the final hook settles.
     - `dispose()` immediately settles held hooks with `200 {}` and clears all timers/listeners.
   - `podiumHookRoutes.test.ts`:
     - App-level pre-parse guard: rejects non-loopback peer, missing `incoming.socket` binding, any `X-Forwarded-*` header (including `X-Forwarded-Port`) plus `Forwarded`/`Via` over loopback, untrusted `Host` (`.devtunnels.ms`, `sub.localhost`), any `Origin` header (even with `proxyServerCorsOrigins: ["*"]`), missing/wrong secret (`401`), locked secret (`503`), oversized `Content-Length` & chunked body (`413`), and verifies unauthenticated malformed JSON returns `401`/`403` (never `400`).
     - Management endpoints (`GET/PUT /podium/settings`, `POST /podium/hooks/claude/install`, `DELETE /podium/hooks/claude`) verified under keyless, Admin/cookie, LLM-only (`403`), and locked-key (`503`) policies.
     - `SecretStorage` failure during install never writes `settings.json`; cross-window secret deletion via `secrets.onDidChange` bumps generation, invalidates in-memory secret, and expires held prompts.
     - Real HTTP/1.1 GET SSE stream stays alive across normal request end (does NOT close on `incoming.close`), and real TCP transport close of a global SSE client reliably invokes `done()`, decrements `globalClientCount`, and broadcasts updated `podium_state` with `serverInstanceId` + monotonic `version` across `0 → 1 → 2 → 1 → 0` (and a replacement `ProxyServer` with a new `serverInstanceId` and `version: 1` supersedes a higher previous `version`).
     - `ProxyServer.restart()` with an active client, held hook, and an active LLM stream: settles the held hook with `200 {}`, leaves zero lingering disconnect grace timers when no client reconnects, preserves `awayModePreference`, lets the active LLM response drain (does not call `closeAllConnections`), cleanly rebinds the listening port, and restores hook routing.
     - **Zero-impact test:** `restoreClaudeHookSecret()` with no stored secret never calls `secrets.store`, extension activation + server startup + `configureClaudeCode` (with a pre-existing hook) never creates/clobbers `hooks`, and zero new VS Code commands are registered.
2. **Real `claude 2.1.333` + Live Browser E2E (extending `.agents/skills/podium-e2e/SKILL.md` on VS Code Insiders `:33333`):**
   - Launch isolated VS Code Insiders (`:33333`) with temp `agent-maestro.claudeHome`, and pass the exact same `CLAUDE_CONFIG_DIR` to external `claude` CLI test processes.
   - Verify **Remote Approvals** is `not_installed` and Away Mode is `OFF` on fresh load.
   - Click **Enable Remote Approvals** → verify temp `<claudeHome>/settings.json` has `0o600` mode, `hooks.PermissionRequest`, secret, and `AGENT_MAESTRO_MANAGED_SESSION` header interpolation.
   - **Headless hook decision test** (`claude -p` without `--permission-prompt-tool`):
     - With Away Mode OFF → confirm hook passes through immediately (no card appears).
     - Toggle Away Mode ON → trigger `Bash`/`Write` permission → verify `Attached` badge + `InteractionCard` appear live → click **Accept** → tool executes and completes; repeat for **Decline** and **Cancel**.
   - **Parallel host / return-to-desk local-resolution test** (`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` launched externally, simulating a live interactive CLI/Desktop host alongside the HTTP hook):
     - With Away Mode ON, let the hook card appear on `/podium`, then answer `allow` (and separately `deny`) directly on the external host's stdio → verify Podium card clears automatically via `resolved_elsewhere` within ≤2 s without clicking in the browser.
   - **Restart while hook held + Tunnel rejection + Remove Hook:**
     - Hold an external hook, trigger `Restart API Server` → verify the server cleanly rebinds `:33333`, Claude falls back cleanly, and Podium reconnects.
     - Verify a loopback `POST` carrying `X-Forwarded-For` / `X-Forwarded-Host: x.devtunnels.ms` / `X-Forwarded-Port: 443` is rejected with `403`.
     - Click **Remove Hook** → verify `settings.json` is cleanly restored, Away Mode resets to OFF, and the old secret returns `401`.
