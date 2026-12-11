# Podium New Chat Design (Multi-Agent Session Creation), 2026-12-11

> **Status:** Implemented on `v3` (verified via multi-round Review Council, unit tests, and live `/podium-e2e`). Baseline: `v3` (`7eef026`, Phases 1–4 + Environment Doctor + Native Rename + Model/Effort/Permission Config implemented). See [v3 Requirements](v3-requirements.md), [Phase 1 Design](2026-12-09-podium-phase1-design.md), [Phase 2 Design](2026-12-09-podium-phase2-design.md), [Phase 3 Design](2026-12-10-podium-phase3-design.md), and [Phase 4 Design](2026-12-10-podium-phase4-design.md).

## Problem & Goals

Podium (`/podium`) can currently watch, approve, rename, configure, and continue **existing** sessions across **Codex**, **Claude Code**, **GitHub Copilot CLI**, and **Antigravity CLI**, but users still have to walk back to their desk (or open a terminal) to start a **brand-new** session.

This feature closes the core remote-companion loop by adding **New Chat** across all four agents, drawing from proven multi-agent UX patterns in **T3 Code** and **Orca** while keeping Podium's lightweight, zero-daemon, native-storage philosophy.

### Design Inspiration: T3 Code & Orca vs. Podium

| Pattern                                | How T3 Code / Orca Do It                                                                                                 | How Podium Adapts It                                                                                                                                                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Deferred Draft-to-Session Creation** | T3 Code keeps an ephemeral **Draft Thread** in the client until the user submits the first prompt; zero empty junk rows. | Clicking **New chat** enters a **Draft View** in the right pane (no sidebar row and zero persisted user sessions on disk until Send). Submitting creates the native session and fires turn 1 in one idempotent request.                                               |
| **Project / Workspace-First Picking**  | Both Orca and T3 Code ground every session in an explicit workspace directory (`cwd`), defaulting to the active project. | **Workspace Picker** surfaces currently open VS Code workspace folders first, followed by recent eligible project directories from discovered sessions (deduplicated & recency-sorted), plus manual path input and bounded folder browsing.                           |
| **Unified Inline Composer Controls**   | T3 Code places Agent/Provider + Model + Reasoning Effort + Permission Mode directly in the composer toolbar before send. | Reuse Podium's Claude Desktop-style **Ghost Triggers + Popover Listbox** (`ConfigMenu` / `SessionConfigToolbar`) in the Draft Composer alongside compact **Agent** and **Workspace** selectors, pre-loaded via existing `GET /api/v1/agents/:agentId/config-options`. |
| **What We Intentionally Omit (v3.0)**  | Git worktree provisioning (Orca/T3 Code) & custom relay DBs.                                                             | Out of scope for this milestone: Podium targets existing directories and native agent storage only (no git worktree creation, no new SQLite DB, no extra daemon). Worktrees can layer cleanly onto `cwd` later.                                                       |

### Goals

1. **Zero-Persisted-Session Draft Flow:** Entering New Chat shows a clean blank composer stage with Agent, Workspace (`cwd`), Model, Reasoning Effort, and Permission Mode pickers. Canceling or switching away leaves **zero persisted user sessions** on disk (note: `GET /api/v1/agents/:agentId/config-options` may run a cached, isolated read-only metadata probe on cold cache — e.g. `claude --no-session-persistence` or Copilot's isolated `tmp` `COPILOT_HOME` — which writes nothing to the user's real session storage).
2. **Idempotent Create + First Turn (`POST /api/v1/sessions`):** Sending the first prompt creates the session natively in the selected agent's storage, explicitly establishes the requested (or server-defaulted safe) `model` / `effort` / `permissionMode`, dispatches turn 1 asynchronously, keeps the managed runtime alive (with normal 60s idle release), and returns `201 Created` (`{ session, turnId? }`) acknowledging that the native session is initialized and turn 1 has been submitted. A client-supplied `clientRequestId` guarantees network retries coalesce onto the same creation rather than spawning duplicate sessions or re-running prompts.
3. **Full 4-Agent Parity:** Support creating sessions on **Codex**, **Claude Code**, **GitHub Copilot CLI**, and **Antigravity CLI**, each reporting an explicit `createSession: boolean` capability flag in `AgentCapabilities` (evaluated at agent level in `GET /api/v1/agents` so unavailable CLIs, cross-OS mounts, or unsupported custom homes disable creation cleanly).
4. **Workspace Discovery & Strict Server-Side Path Validation:** Provide `GET /api/v1/podium/workspaces` and `GET /api/v1/podium/directories`, enforcing strict canonical `cwd` validation, symlink/reparse confinement, Windows UNC rejection, Claude workspace-trust enforcement, and `agent-maestro.allowOutsideWorkspaceAccess` policy before listing or spawning any child process.
5. **Responsive Desktop & Mobile UX:** Works cleanly on narrow phone viewports (single-pane switch into Draft View with back button, full-screen sheet for folder browsing below `md`, bottom-anchored composer so upward config popovers never clip behind headers or virtual keyboards, and safe sticky defaults in `localStorage`).

### Non-Goals

- Git worktree creation / branch checkout / PR management.
- Creating empty persisted sessions without a first prompt.
- File/image attachments in the first prompt (deferred to a dedicated attachments milestone).
- Auto-creating missing directories on disk (`mkdir -p`) from remote browsers.
- Changing VS Code's currently open workspace folders when starting a chat in another directory.
- OS-level sandboxing beyond each agent CLI's own sandbox/permission flags (choosing a `cwd` sets the agent's initial working directory; it does not confine subsequent file access if the user chooses an unrestricted permission mode).

---

## Empirically Verified Agent Creation Semantics

Verified directly against local installations (`codex 0.175.0`, `claude 2.1.333`, `copilot 1.0.124`, `agy 1.5.28`) on Linux (`Node v24.22.3`):

| Agent                                       | Native Creation Mechanism                                                                                                                                                                                                                                                                                                                                                                         | Config Application Order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Disk Persistence Timing                                                                                                                                   | Crucial Nuance / Edge Case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex** (`codexDriver.ts`)                | `codex app-server --stdio` → `thread/start` (`{ cwd, model?, approvalPolicy, sandbox, config?: { model_reasoning_effort? } }`) → `turn/start` (`{ threadId, input, model?, effort?, approvalPolicy, sandboxPolicy }`)                                                                                                                                                                             | Server always resolves an explicit safe `permissionMode` (default `"workspace-write"`, honoring `config.toml` only when explicitly `"read-only"` or `"workspace-write"`) if omitted, normalizes `effort` lowercase, and passes config in `thread/start` (`sandbox` string `"read-only" \| "workspace-write" \| "danger-full-access"`) AND `turn/start` (`sandboxPolicy` object `{ type: "readOnly" \| "workspaceWrite" \| "dangerFullAccess" }`).                                                                                                          | `thread/start` returns `thread.id` + `thread.path`, **but rollout `.jsonl` does not exist on disk until `turn/start` writes the first records**.          | Store expected `rolloutPath` + initial `UnifiedSession` in `createdSessions` (do **not** pre-insert into `idToPath`, which `resolveFilePath` deletes on `ENOENT`). Register runtime **before** awaiting `turn/start` so fast `turn/completed` notifications are never dropped. Add `{ emitInitial?: boolean }` + `pendingEmit` preservation on `ActiveTailState` so concurrent `getEvents()` / live polls never swallow `seq = 1..N`. Always spawn a per-thread managed child (never the shared desktop daemon).                                                                                                                                                                                                                                                                                                                         |
| **Claude Code** (`claudeDriver.ts`)         | Verify Claude workspace trust first → spawn `claude -p --session-id <uuid> --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` (with `--permission-mode`, optional `--model`, `--effort`, `--allow-dangerously-skip-permissions`) in `cwd` → `initialize` handshake → reconcile `permissionMode` via `set_permission_mode` → `sendUserMessage(text)` | Verify independently verifiable active project trust (`hasTrustDialogAccepted === true` in `~/.claude.json` / `<claudeHome>/.claude.json`, OR active `vscode.workspace.isTrusted` on an open `file://` VS Code workspace folder) before spawning (since `-p` skips Claude's interactive trust dialog; see [Phase 3 Design](2026-12-10-podium-phase3-design.md#L61)). Resolve explicit safe `permissionMode` (default `"default"`) when omitted and **always** reconcile `initialize.current_permission_mode` via `set_permission_mode`.                    | **No `.jsonl` file is created until the first `user` message is written to stdin** and Claude flushes `<claudeHome>/projects/<encoded-cwd>/<uuid>.jsonl`. | Generate `nativeId = randomUUID()` and pass `--session-id <uuid>`. Store managed metadata in a dedicated `createdSessions` map (distinct from hook-created `controlMode: "attached"` `transientSessions`), retain fallback `title`/`cwd` until parsed from JSONL, surface failures via `session.lastError` + `session_upsert` (and `session_removed` with `reason` when fileless), and ensure `<claudeHome>/projects/<encoded-cwd>/` watchers attach on fresh installs.                                                                                                                                                                                                                                                                                                                                                                  |
| **GitHub Copilot CLI** (`copilotDriver.ts`) | `copilot --acp` → `initialize` → `session/new({ cwd, mcpServers: [] })` → `session/set_config_option` (`model`, `reasoning_effort`, `allow_all`) → non-blocking `session/prompt`                                                                                                                                                                                                                  | `session/new` returns `sessionId` + `configOptions`; server resolves safe default `permissionMode` (`"off"` / Manual) when omitted, drains any same-chunk early `session/update` notifications before skipping matching overrides, and applies all remaining overrides **before** registering the runtime or starting `session/prompt`.                                                                                                                                                                                                                    | `session/new` creates `<copilotHome>/session-state/<id>/workspace.yaml` + `inuse.<pid>.lock`; `events.jsonl` appears on first prompt.                     | `AcpManagedSessionController` wraps the entire handshake (`initialize` → `session/new` → `afterCreate`) in one cleanup block, runs `afterCreate` **before** inserting into `this.runtimes` (reserving `creatingSessionIds` checked at `ensureRuntime()`), tracks connecting clients in `connectingClients` through `closeSession` teardown, preserves receive order across `session/new` responses and `session/update` notifications, passes terminal close `reason` via `onRuntimeClosed`, and scans new `sessionDir` lock PIDs on Windows `.cmd` wrappers. `CopilotDriver` merges fileless `createdSessions` in `listSessions()` / `buildSessionSnapshot()` / `triggerRescan()`, deduplicates concurrent `ensureTail()`, ensures `session-state/` watcher attaches on fresh installs, and cleans up fileless ghosts on runtime close. |
| **Antigravity CLI** (`agyDriver.ts`)        | `agy acp --stdio` → `initialize` → `session/new({ cwd, mcpServers: [] })` → `session/set_config_option` (`model`, `thought_level`, `mode`) → non-blocking `session/prompt`                                                                                                                                                                                                                        | `session/new` returns `sessionId` + `configOptions`; server normalizes `model` via `splitAgyModelAndEffort` + lowercase `effort`, resolves omitted `permissionMode` explicitly to **`"default"`** (from `AGY_VALID_MODES = { "default", "accept-edits", "plan" }` — never `"auto"`, and never silently preserving `"accept-edits"` on omission), skips `set_config_option` only when `currentValue` already matches `"default"` (after draining same-chunk updates), and applies overrides **before** registering the runtime or calling `session/prompt`. | `brain/<id>/.system_generated/logs/transcript.jsonl` is created asynchronously once turn 1 begins.                                                        | Union `createdSessions` and active managed runtime IDs into `knownMainIds` AND explicitly merge fileless `createdSessions` in `listSessions()` / `triggerRescan()` (since `discoverBrainSessions` skips dirs without `transcript.jsonl`); deduplicate concurrent `ensureTail()`; retain fallback `title`/`cwd` (and bounded `createdCwdBySession`, checked before `getAcpListMetadata` and cleared on `dispose()`) until disk metadata lands; ensure `brain/` watcher attaches on fresh installs; clean up fileless ghosts on runtime close.                                                                                                                                                                                                                                                                                             |

---

## Core Domain & API Contract

### 1. Capabilities, Session Error Field & Error Codes (`src/agents/types.ts`, `src/server/schemas/podium.ts`, `src/server/schemas/common.ts`, `web/src/types.ts`)

Add `createSession: boolean` to `AgentCapabilities` across backend (`src/agents/types.ts`), OpenAPI Zod schema (`src/server/schemas/podium.ts`), `SessionHub.probeAgents` failure fallback (`src/agents/sessionHub.ts`), frontend (`web/src/types.ts`), and `DoctorModal.tsx` (`capabilityPills` shows `"New chat"` when `true`):

```ts
export interface AgentCapabilities {
  discoverSessions: boolean;
  liveTail: boolean;
  sendMessage: boolean;
  steerTurn: boolean;
  approveInteraction: boolean;
  interruptTurn: boolean;
  forkSession: boolean;
  renameSession: boolean;
  configureSession: boolean;
  createSession: boolean;
}
```

- **Agent-level (`GET /api/v1/agents`)** is the **sole authoritative source** of `createSession`:
  - `true` iff the agent's CLI is available, its storage home is **not** on a cross-OS mount (add `isCrossOsMount(codexHome, this.platform)` + `platform: this.platformOverride` wiring in `ProxyServer.ts` for `CodexDriver` as well, matching Claude/Copilot/Agy), and (for Antigravity) `agyHome` supports CLI spawning.
- **Session-level (`UnifiedSession.capabilities`)**: mirrors the agent's baseline creation capability (or `false` on read-only/unavailable snapshots). The frontend **must only** read `createSession` from `AgentInfo.capabilities` (`GET /api/v1/agents`), never from `UnifiedSession.capabilities`.

Add optional non-sequenced session error fields so post-`201` failures surface cleanly **without ever fabricating fake JSONL `seq` numbers**:

- On `UnifiedSession` (`src/agents/types.ts`, `src/server/schemas/podium.ts`, `web/src/types.ts`):
  ```ts
  /** Most recent terminal runtime error (e.g. turn-1 prompt rejection or session_id mismatch), cleared on next turn start. */
  lastError?: string;
  ```
- On `SessionDelta` (`src/agents/types.ts`, `web/src/types.ts`):
  ```ts
  export interface SessionDelta {
    type: "session_upsert" | "session_removed";
    session?: UnifiedSession;
    sessionId: string;
    /** Optional human-readable reason when a fileless session is removed after a terminal turn-1 failure. */
    reason?: string;
  }
  ```

Extend `AgentControlErrorCode` (`src/agents/types.ts`) and error schemas:

```ts
export type AgentControlErrorCode =
  | "session_not_found"
  | "unsupported"
  | "invalid_cwd" // -> 400 Bad Request
  | "workspace_forbidden" // -> 403 Forbidden
  | "idempotency_conflict" // -> 409 Conflict (distinct from session_busy)
  | "session_busy"
  | "turn_in_progress"
  | "interaction_not_found"
  | "turn_not_running"
  | "runtime_unavailable";
```

- **Error response schema & status mapping (`src/server/schemas/common.ts`, `src/server/routes/podiumRoutes.ts`, `web/src/api.ts`):**
  - Add optional `code: z.string().optional()` to `ErrorResponseSchema` (`src/server/schemas/common.ts`).
  - Widen `controlErrorStatus` to return `400 | 403 | 404 | 409 | 503`:
    - `"invalid_cwd"` | `"unsupported"` → `400`
    - `"workspace_forbidden"` → `403`
    - `"session_not_found"` → `404`
    - `"idempotency_conflict"` | `"session_busy"` | `"turn_in_progress"` | `"interaction_not_found"` | `"turn_not_running"` → `409`
    - `"runtime_unavailable"` → `503`
  - Update `toControlErrorResponse` to include `code: error.code` in `body` while keeping its return status narrowed to `400 | 404 | 409 | 500 | 503` (mapping unexpected `403` to `500`) so all seven existing OpenAPI routes in `podiumRoutes.ts` (`getAgentConfigOptionsRoute`, `renameSessionRoute`, `getSessionConfigOptionsRoute`, `updateSessionConfigRoute`, `sendMessageRoute`, `interruptTurnRoute`, `respondInteractionRoute`) continue to type-check cleanly; add dedicated route-matched error helpers so every OpenAPI status union matches its route exactly:
    - `toCreateSessionErrorResponse` (`400 | 403 | 404 | 409 | 500 | 503`) for `POST /api/v1/sessions`,
    - `toDirectoriesErrorResponse` (`400 | 403 | 500 | 503`, mapping any unexpected `404`/`409` to `500`) for `GET /api/v1/podium/directories`,
    - `toWorkspacesErrorResponse` (`403 | 500 | 503`, mapping any unexpected code to `500`) for `GET /api/v1/podium/workspaces`,
    - and add `403` to `updateWorkspaceFoldersRoute.responses` in `src/server/routes/workspaceRoutes.ts`.
  - Update `toHookConfigErrorResponse` (`podiumRoutes.ts`) narrowing to map unexpected `403`/`404` to `500` so TypeScript compiles cleanly without widening hook route responses.
  - **Mandatory frontend `ApiError.code` wiring (`web/src/api.ts` & `web/src/App.tsx`):**
    - Add `readonly code?: string` to `ApiError` in `web/src/api.ts` and parse `data.code` from JSON error bodies in `requestJson`.
    - Update **all six** `401 || 403` auth-check branches in `web/src/App.tsx` (`loadInitialData`, deep-link `fetchSession`, SSE `reset`, `handleControlError`, `refreshSelectedConfigOptions`, and `handleRefreshEnvironment`) via a shared predicate `isAuthOrOriginError(err)` that returns `false` when `err.status === 403 && err.code === "workspace_forbidden"`. Thus a `403 workspace_forbidden` error never calls `checkAuth()` or bounces the user to login.

### 2. Creation Input, Idempotency & Driver Contract (`src/agents/types.ts`, `src/agents/driver.ts`, `src/agents/sessionHub.ts`)

```ts
export interface CreateSessionInput {
  agentId: AgentId;
  /** Canonical absolute path to an existing local directory (validated before driver call). */
  cwd: string;
  /** Initial user prompt text (non-empty after trim). */
  text: string;
  /** Optional initial configuration overrides applied before turn 1 starts. */
  config?: SessionConfig;
  /** Optional client-generated token for idempotent retry deduplication. */
  clientRequestId?: string;
}

export interface CreateSessionResult {
  session: UnifiedSession;
  turnId?: string;
}
```

- `AgentDriver`:
  ```ts
  createSession?(input: Omit<CreateSessionInput, "agentId" | "clientRequestId">): Promise<CreateSessionResult>;
  ```
- `SessionHub`:
  ```ts
  createSession(input: CreateSessionInput): Promise<CreateSessionResult>;
  ```
  - Standard `SessionHub.createSession` boundary guards:
    - `this.disposed` → throw `AgentControlError("runtime_unavailable", "Session hub has been disposed")`.
    - Unknown `agentId` → throw `AgentControlError("session_not_found", "Agent not found")`.
    - Missing `driver.createSession` → throw `AgentControlError("unsupported", ...)`.
    - Empty trimmed `text` → throw `AgentControlError("unsupported", "Message text cannot be empty")`.
  - **Idempotency deduplication (`clientRequestId`) — always runs AFTER route-level `cwd`/policy/schema validation:**
    - `SessionHub` maintains `createIdempotency = new Map<string, IdempotencyEntry>()` (TTL `120_000 ms`, cleared on `dispose()`), where each entry tracks:
      - `fingerprint`: canonical JSON of `{ agentId, cwd, text, config }` (using post-`realpath` canonical `cwd`, trimmed `text`, and sorted keys of `config`).
      - `status`: `"in_flight" | "succeeded" | "uncertain"`
      - `promise?: Promise<CreateSessionResult>`, `result?: CreateSessionResult`, `terminalError?: string`, `removed?: boolean`, `expiresAt?: number` (unset while `"in_flight"`; set to `now + 120_000` **on settlement**).
    - **Eviction & expiry safety (never expire an active in-flight creation or evict live keys inside TTL):** Only prune **settled** (`status !== "in_flight"`) entries whose `expiresAt <= now`. Never expire or evict `"in_flight"` entries (an ACP handshake + 3 sequential `set_config_option` calls can exceed 120s without losing idempotency), and never evict unexpired `"succeeded"` or `"uncertain"` entries inside their post-settlement 120s replay window — if total active entries (`in_flight` + unexpired settled) exceed a generous safety cap (`512`), reject new `clientRequestId` creations with `503 runtime_unavailable` rather than evicting an active key and risking duplicate turn-1 execution.
    - **Uncertain dispatch outcome (e.g., Codex `turn/start` lost acknowledgement):** If a driver rejects with an uncertain post-dispatch error (RPC timeout OR unexpected transport/process close after the turn/prompt request was written on the wire, i.e., anything other than a definite JSON-RPC protocol error response) carrying a known `sessionId`, mark the entry `"uncertain"` (do **not** delete it) and return `409 idempotency_conflict` on retries with an actionable message ("Turn 1 may already be running; check the session list or submit as a new draft") rather than blindly running turn 1 a second time. Clear definite pre-dispatch failures (validation, spawn error, `afterCreate` config rejection) so the user can fix and retry immediately.
    - **Fast-failure replay protection (works even when `watching === false`):** On cached `"succeeded"` replay, verify live `await this.getSession(entry.result.session.id)` (independent of whether SSE watchers are active) in addition to tracking `session_removed` deltas (`terminalError` / `removed: true`). If `entry.removed` is true OR `getSession` returns `undefined` (the fileless session already failed and was removed), return `503 runtime_unavailable` with the recorded `terminalError` (fallback `"Session failed to start before writing history"`) instead of resurrecting a dead session; otherwise return the freshest live `UnifiedSession` snapshot.
    - **TTL note:** After a creation request is **settled** (succeeded, failed definitively, or marked uncertain), the server retains settled entries for `120s`; on the frontend, keep the **same** `clientRequestId` across retries of an unresolved/timed-out unchanged draft submission (never rotate mid-retry, since an in-flight server handshake can exceed 120s), and regenerate `clientRequestId` only when the user modifies `text`/`agentId`/`cwd`/`config`, starts a new draft, or explicitly resets after a `409 idempotency_conflict`. Show a subtle hint if a network timeout lasted >120s ("Request timed out — check the sidebar before retrying").

### 3. Workspace Discovery & Directory Browsing API

Route handlers in `src/server/routes/podiumRoutes.ts` stay decoupled from `vscode`: inject `getWorkspaceFolders?: () => Array<{ name: string; path: string }>`, `getAllowOutsideWorkspaceAccess?: () => boolean`, `getAgentHomes?: () => string[]`, and `platform?: NodeJS.Platform` via `PodiumRoutesOptions` (wired in `ProxyServer.ts` from `vscode.workspace.workspaceFolders` **strictly filtered to `folder.uri.scheme === "file"`** so virtual workspaces like `vscode-vfs://` / `memfs://` / `github://` can never masquerade as local host directories, `readConfiguration().allowOutsideWorkspaceAccess`, the 4 resolved agent homes, and `this.platformOverride`).

#### `GET /api/v1/podium/workspaces`

Returns suggested workspaces for the Draft View picker (Admin auth policy):

```ts
export interface WorkspaceSuggestion {
  path: string;
  name: string;
  source: "vscode" | "recent";
  /** ISO timestamp of the latest session in this directory (for `recent`). */
  lastUsedAt?: string;
}

export interface PodiumWorkspacesResponse {
  /** Canonical existing currently open VS Code workspace folders, in workspace order. */
  vscodeWorkspaces: WorkspaceSuggestion[];
  /** Deduplicated existing eligible directories from recent discovered sessions (excluding `vscodeWorkspaces`, max 20). */
  recentWorkspaces: WorkspaceSuggestion[];
  /** Canonical home directory ONLY when `allowOutsideWorkspaceAccess === true`; otherwise `null` (avoids disclosing host OS username when restricted). */
  homeDir: string | null;
  /** Mirrors `agent-maestro.allowOutsideWorkspaceAccess`. */
  allowOutsideWorkspaceAccess: boolean;
}
```

- Derives `recentWorkspaces` from a bounded `hub.listSessions({ limit: 50 })`, validating every candidate through the exact same eligibility rules as `POST /api/v1/sessions` (non-UNC, non-cross-OS, chain-safe canonical dir via `resolveLocalRealpath`, `!isUnsafeRecentRoot` against `os.homedir()` and all `agentHomes` using `resolveExistingAnchor` for uncreated homes, deduplicated by canonical directory identity after removing any entry matching `vscodeWorkspaces`).
- Responses: `200 PodiumWorkspacesResponse`, `401`, `403`, `500`, `503`.

#### `GET /api/v1/podium/directories?path=<dir>&showHidden=<0|1>`

Allows navigating local subdirectories inside the Workspace Picker without typing (Admin auth policy):

- Query schema (`PodiumDirectoriesQuerySchema`):
  - `path` (optional): trimmed, max `4096` chars, no NUL/control chars. Defaults to the first canonical `vscodeWorkspaces` entry, or `homeDir` when `allowOutsideWorkspaceAccess === true` and no VS Code folder is open. If omitted and neither exists, returns `403 workspace_forbidden`.
  - `showHidden` (optional `"0" | "1" | "false" | "true"`): default `false` (skips dotfiles; accepts explicit `"0"` / `"false"` as `false`, `"1"` / `"true"` as `true`).
- Response (`200`):
  ```ts
  {
    path: string;          // canonical realpath of the listed directory
    parent: string | null; // canonical parent path, or `null` at filesystem root OR when parent is outside allowed browse roots
    directories: Array<{ name: string; path: string }>;
    truncated?: boolean;   // true when more than 200 eligible subdirectories existed
  }
  ```
- Rules:
  - Lists **directories only** (never files).
  - **Symlink / Windows reparse-point safety (critical — prevents outbound SMB NTLM leak across link chains):**
    - On `readdir(resolvedPath, { withFileTypes: true })`, inspect `entry.isSymbolicLink()` **before** touching the target:
      - When `allowOutsideWorkspaceAccess === false`, skip all symbolic links / junctions (`entry.isSymbolicLink() === true`).
      - When `allowOutsideWorkspaceAccess === true`, resolve symlinked children strictly through `resolveLocalRealpath(childPath, platform)` (defined in §Security #1 below, which validates **every** hop in a symlink/reparse chain before following it) and skip any chain that targets a UNC path, cross-OS mount, loop, or non-directory.
      - Non-symlink children (`entry.isDirectory() && !entry.isSymbolicLink()`) are ordinary real subdirectories under `resolvedPath`, require zero extra `realpath` calls, and can never resolve to an external UNC share or escape the workspace root.
  - Caps output at `200` entries sorted alphabetically (case-insensitive) and sets `truncated: true` if additional eligible subdirectories were omitted.
  - Maps `EACCES` / `EPERM` on `readdir` to `403 workspace_forbidden` with `"Permission denied reading directory"`, `ENOENT` / `ENOTDIR` to `400 invalid_cwd`.
  - Responses: `200`, `400`, `401`, `403`, `500`, `503`.

### 4. Session Creation Endpoint (`POST /api/v1/sessions`)

- **Auth:** Standard Admin policy (`Authorization: Bearer`, `x-api-key`, or `am_session` cookie). **Deployment prerequisite (documented in README & tested):** Because Agent Maestro intentionally preserves keyless access on localhost and Private Dev Tunnels (AAD-gated), exposing `/podium` over a **Public Dev Tunnel** requires configuring an **Admin API Key** so `POST /api/v1/sessions`, `GET /api/v1/podium/workspaces`, and `GET /api/v1/podium/directories` fail closed without credentials.
- **Request Body (`CreateSessionRequestSchema`):**
  - Extract a shared `MAX_MESSAGE_TEXT_LENGTH = 65_536` constant in `src/server/schemas/podium.ts` reused by both `SendMessageRequestSchema` and `CreateSessionRequestSchema`.
  - Reuses the exact `CONFIG_VALUE_PATTERN` and max lengths (`model <= 200`, `effort <= 64`, `permissionMode <= 128`) as `UpdateSessionConfigRequestSchema`, **without** the `.refine()` requiring at least one config key (so `config: {}` or omitted `config` is valid).
  ```ts
  {
    agentId: "codex" | "claude" | "copilot" | "antigravity",
    cwd: string,              // trimmed, min 1, max 4096, no NUL/control chars (\x00-\x1f, \x7f)
    text: string,             // trimmed, min 1, max MAX_MESSAGE_TEXT_LENGTH (65_536)
    clientRequestId?: string, // optional, trimmed, 8..128 chars, /^[A-Za-z0-9._-]+$/
    config?: {
      model?: string,
      effort?: string,
      permissionMode?: string,
    }
  }
  ```
- **Responses (all with concrete OpenAPI schemas):**
  - `201 Created` → `{ session: UnifiedSession, turnId?: string }` (acknowledges that the native session has been created, configuration applied, and turn 1 submitted).
  - `400 Bad Request` → malformed request, `invalid_cwd` (relative, UNC, missing, not a directory, cross-OS mount), invalid `config` value, or `unsupported`.
  - `401 Unauthorized` → Admin key configured and credentials missing/invalid.
  - `403 Forbidden` → `workspace_forbidden` (`{ message, code: "workspace_forbidden" }`, including Claude untrusted workspace or outside-workspace boundary) or Origin/LLM-key-only rejection.
  - `404 Not Found` → agent driver not registered.
  - `409 Conflict` → `idempotency_conflict` (`clientRequestId` reused with mismatched parameters or uncertain prior dispatch).
  - `503 Service Unavailable` → CLI unavailable, disposed driver, child initialization failed (`runtime_unavailable`), or locked SecretStorage.
  - `500 Internal Server Error` → unexpected internal error.

---

## Security & Workspace Boundary Model (Critical)

Because `/podium` can be exposed over a Public Dev Tunnel, starting an agent or listing directories is a hard security boundary aligned with `agent-maestro.allowOutsideWorkspaceAccess` (update its description in `package.json` to cover both file access and Podium New Chat directories).

### 1. Canonical Path Validation (`src/agents/drivers/cwdValidation.ts`)

Every `POST /api/v1/sessions` and `GET /api/v1/podium/directories` request validates `cwd` **in the route layer** (and drivers re-verify canonical directory identity right before child spawn; residual OS-level rename-between-check-and-spawn TOCTOU is documented as an accepted host-local race since only local processes can replace directories):

1. **Syntactic & strict local-root checks (strictly BEFORE any `fs` syscall):**
   - Trim and reject empty strings, NUL bytes (`\0`), or ASCII control chars (`\x00-\x1f`, `\x7f`).
   - **Unconditional Windows UNC, mixed-separator, device-namespace, & drive-relative rejection (single consistent rule):**
     - On `win32`: require an explicit local drive-letter root matching **`/^[A-Za-z]:[\\/]/`** (which automatically rejects ALL UNC paths `\\server\share`, `//server/share`, mixed-separator UNC `\/server\share` / `/\server/share`, extended/device prefixes `\\?\...` / `\\.\...` / `//?/..`, and drive-relative paths `\foo` / `/foo` **before** any `fs` syscall — eliminating any possibility of outbound SMB NTLMv2 hash leakage!). Apply the exact same local-root check to every symlink/reparse target read during traversal.
     - On POSIX (`linux`/`darwin`): reject any path starting with `//` or `\\` (as well as Windows-style UNC prefixes) and require `path.posix.isAbsolute(rawCwd)`.
2. **Chain-safe canonicalization (`resolveLocalRealpath`, zero unchecked `realpath` or Windows reparse/network hops):**
   - Implement `resolveLocalRealpath(rawPath, platform)` instead of calling raw OS `fsPromises.realpath` directly on untrusted paths:
     - **Windows local-drive verification (`win32` only, BEFORE any path inspection):** verify the drive letter (`X:`) is a genuine local drive (`DriveType` is `Fixed` / `Removable` / `RAMDisk` — rejecting mapped network drives `Remote` / `Unknown` / `NoRootDir` before touching subdirectories). Implement via a single cached non-interactive PowerShell/Win32 drive-type query (e.g., `System.IO.DriveInfo` / `GetDriveTypeW` per drive letter, cached with a short TTL or refreshed on drive-not-found, failing closed on error) — with injectable platform/fs/drive-inspector hooks for cross-platform unit tests.
     - Walk path components incrementally from the verified root:
       - **On POSIX (`linux`/`darwin`):** call `fsPromises.lstat(segmentPath)` on each segment. If `st.isSymbolicLink()` is true: call `fsPromises.readlink(segmentPath)`, reject immediately (`400 invalid_cwd`) if the raw link target fails the strict local-root/relative check or matches `isCrossOsMount`, enforce a maximum hop count (`40`, rejecting symlink loops with `400 invalid_cwd`), resolve the target against the parent directory, and **continue walking the resolved target component-by-component**.
       - **On Windows (`win32`) — zero-follow reparse inspection before `lstat`:** Because libuv can internally retry `lstat` with reparse processing enabled and maps unsupported reparse tags (mount points / cloud / DFS / AppExec redirectors) from `readlink` to `EINVAL`, do **not** rely on `lstat` + `readlink` `EINVAL` to assume an ordinary directory on Windows. Instead, inspect each component's raw `FILE_ATTRIBUTE_REPARSE_POINT` attribute **without following it** (via `FindFirstFile` / directory enumeration attribute inspection or Win32 `GetFileAttributes` — e.g., a single batched PowerShell/Win32 helper checking `DriveType` and `FILE_ATTRIBUTE_REPARSE_POINT` for all segments along the path, failing closed if attributes cannot be inspected):
         - If `FILE_ATTRIBUTE_REPARSE_POINT` is **clear**: ordinary non-redirecting component — verify `isDirectory` on the final segment and continue.
         - If `FILE_ATTRIBUTE_REPARSE_POINT` is **set**: resolve its exact link target via `fsPromises.readlink` ONLY when it is a supported local symlink/junction tag; if `readlink` fails (including `EINVAL` for unsupported/DFS/cloud/mount-point reparse tags) or the target fails the strict local-drive check / local-drive-type verification / `!isCrossOsMount`, **fail closed** with `400 invalid_cwd` (never treat a reparse point with `readlink` `EINVAL` as an ordinary directory!). On a valid local symlink/junction target, enforce the hop cap (`40`) and continue walking the target component-by-component.
     - Once all segments are verified non-redirecting local components on a verified local drive, obtain the OS canonical casing via `await fsPromises.realpath(verifiedPath)` (standard Node `fs/promises` API already used in `ClaudeDriver.resolveCanonicalPath` / `CopilotDriver` — note `fsPromises.realpath.native` does NOT exist in Node 24), re-verify the resulting canonical path passes the strict local-root check, local-drive check, and `!isCrossOsMount`, and confirm `stat.isDirectory()` (reject missing/`ENOENT` or non-directory with `400 invalid_cwd`).
3. **Cross-OS mount hardening (`src/agents/drivers/pathSafety.ts`):**
   - Fix `isCrossOsMount(dirPath, platform)` to cover both trailing-slash and bare drive-root forms:
     - Linux: `/^\/mnt\/[a-zA-Z](?:\/|$)/` (catches bare `"/mnt/c"` after `realpath` strips trailing `/`).
     - Windows: normalize `/` to `\` and strip leading `\\?\UNC\` → `\\`, matching `\\wsl$\` or `\\wsl.localhost\`.
   - Run `isCrossOsMount` on raw input, every `readlink` hop inside `resolveLocalRealpath`, and the final canonical resolved path.
4. **Canonical propagation:**
   - Always pass the **canonical `resolvedCwd`** (never raw `input.cwd`) into `readdir` and child process `spawn({ cwd })`.

### 2. Filesystem-Identity Containment & Strict Boundary Enforcement (`allowOutsideWorkspaceAccess`)

- **No blind case-folding (`isSameDirectory` & `isWithinRoot`):**
  - Never blindly `.toLowerCase()` paths and **never** use `path.win32.relative` as a case-sensitive fallback (Node's `path.win32.relative` lowercases both complete paths internally, which would merge distinct sibling directories `/repo/Foo` and `/repo/foo` on case-sensitive Windows NTFS directories).
  - Instead, rely on **actual canonical filesystem identity**:
    - For existing canonical paths `rootReal` and `targetReal` (resolved via `resolveLocalRealpath`):
      - `isWithinRoot(rootReal, targetReal, platform)` walks ancestor directories of `targetReal` via `path.dirname` (capped at depth 256) and compares `(stat.dev, stat.ino)` using `fsPromises.stat(..., { bigint: true })`.
      - On filesystems where `ino === 0n` (e.g. FAT/virtual volumes), fall back to **exact component-by-component comparison** of the canonical path segments: normalize **only** a leading Windows drive letter (`c:` → `C:`), split both paths on the platform separator, and require `rootSegments.every((seg, i) => seg === targetSegments[i])` (strict `===`, zero directory-name case folding, and completely immune to `..cache` prefix bugs).
    - Exact recent-directory matching uses `isSameDirectory(candidateReal, targetReal)` via the same `(dev, ino)` identity check (with exact segment-equality fallback when `ino === 0n`).
- **Unsafe recent-directory exclusion (`isUnsafeRecentRoot(dirReal, agentHomes, platform)`):**
  - Handle **uncreated OR watch-only cross-OS agent homes** cleanly without throwing or disabling unrelated local agents:
    - If a configured agent home (`codexHome` / `claudeHome` / `copilotHome` / `agyHome`) is itself a cross-OS mount (a supported watch-only configuration, e.g. WSL `/mnt/c/...` or Windows `\\wsl$\...`) or UNC path, skip it safely during local `resolveExistingAnchor` (since `dirReal` has already been verified non-cross-OS and non-UNC, no local `dirReal` can ever match or descend from a cross-OS/UNC agent home!).
    - For local agent homes (and `os.homedir()`), resolve via `resolveExistingAnchor(homePath)`: walk up `path.dirname` until the nearest existing ancestor is found, canonicalize that ancestor via `resolveLocalRealpath` (catching/skipping unreadable entries defensively rather than crashing evaluation of other agents), and retain `{ anchorReal, remainingSegments }`.
  - Returns `true` if `dirReal` is:
    1. A filesystem root (`path.dirname(dirReal) === dirReal`, e.g. `/` or `C:\`),
    2. Equal to or an ancestor of `os.homedir()` (canonicalized via `resolveExistingAnchor`), OR
    3. Equal to, an ancestor of, **or a descendant inside** any local configured agent home:
       - If the agent home **exists** (`remainingSegments.length === 0`): `isWithinRoot(dirReal, homeReal) || isWithinRoot(homeReal, dirReal)` (blocks ancestors, exact match, and descendants inside `~/.claude` or `~/.codex` where settings & hook secrets live).
       - If the agent home **does not exist yet** (`remainingSegments.length > 0`): `isWithinRoot(dirReal, anchorReal)` (blocks `anchorReal` such as `$HOME` and its ancestors; no existing `dirReal` can be a descendant of an uncreated directory).
- **Note on `/api/v1/workspace/updateWorkspaceFolders` (`workspaceRoutes.ts`):**
  - `POST /api/v1/workspace/updateWorkspaceFolders` (`src/server/routes/workspaceRoutes.ts`) is an existing Admin-authenticated control route that modifies VS Code's open workspace folders (triggering a VS Code window reload). When `allowOutsideWorkspaceAccess === false`, gate `POST /api/v1/workspace/updateWorkspaceFolders` on `allowOutsideWorkspaceAccess` (returning `403` with `{ message, code: "workspace_forbidden" }` and declaring `403` in `updateWorkspaceFoldersRoute.responses`) so a remote caller on a Public Dev Tunnel cannot expand `vscode.workspace.workspaceFolders` to bypass Podium's restricted workspace boundary. (Document this hardening in `README.md` and `.changeset/`.)
- **Policy matrix:**

| Mode (`allowOutsideWorkspaceAccess`) | `GET /api/v1/podium/directories` (Folder Browser)                                                                                                                                             | `POST /api/v1/sessions` (Create Session)                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`false` (default)**                | **Only** canonical open VS Code workspace folders and their non-symlink subdirectories (`parent: null` at each workspace root). `recentWorkspaces` are **never** browseable as subtree roots. | Allowed iff `resolvedCwd` is (a) inside an open VS Code workspace folder (`isWithinRoot`), **OR** (b) an **exact canonical directory match** (`isSameDirectory`) to a recent discovered session directory where `!isUnsafeRecentRoot(resolvedCwd)` (never subdirectories of recent sessions, and never `/`, drive roots, `$HOME`, or inside/above agent homes). |
| **`true`**                           | Any existing local non-cross-OS, non-UNC directory (`parent: null` at filesystem root).                                                                                                       | Any existing local non-cross-OS, non-UNC directory.                                                                                                                                                                                                                                                                                                             |

- **Fresh-install rule (no open VS Code workspace AND no eligible recent sessions, with `allowOutsideWorkspaceAccess === false`):**
  - `GET /api/v1/podium/directories` and `POST /api/v1/sessions` fail closed with `403 workspace_forbidden` (`"Directory is outside open VS Code workspaces. Open a folder in VS Code, pick an eligible recent project, or enable 'agent-maestro.allowOutsideWorkspaceAccess' in VS Code settings."`).
  - Never silently fall back to `/`, `/tmp`, or `$HOME`.

### 3. Claude Code Project Trust Enforcement (Required by [Phase 3 Design](2026-12-10-podium-phase3-design.md#L61))

Because `claude -p` bypasses Claude Code's interactive workspace trust dialog (which protects against malicious `.claude/settings.json` hooks/MCP servers inside untrusted repos):

- Before `ClaudeDriver.createSession` spawns `claude -p --session-id <uuid>` in `resolvedCwd`, check **independently verifiable active local trust** for `resolvedCwd` (never rely on a past JSONL transcript alone, which can outlive a revoked VS Code workspace trust grant):
  1. **Effective Claude profile resolver (single source of truth for both trust lookup and child spawn env):**
     - Add a single helper `resolveClaudeProfile(): { trustFilePath: string; childConfigDir: string | null }` (shared by trust verification AND `buildClaudeSpawnSpec`):
       - Resolve effective `claudeHome = this.getClaudeHome()` (`agent-maestro.claudeHome` setting → `process.env.CLAUDE_CONFIG_DIR` → default `path.join(os.homedir(), ".claude")`).
       - Compare canonical `claudeHome` against canonical default `path.join(os.homedir(), ".claude")`:
         - If `claudeHome` is a **custom profile** (different from default `~/.claude`): return `{ trustFilePath: path.join(claudeHome, ".claude.json"), childConfigDir: claudeHome }`. Spawn explicitly sets `CLAUDE_CONFIG_DIR = claudeHome` in child env (never consulting `~/.claude.json`!).
         - If `claudeHome` is the **default profile** (`~/.claude`): return `{ trustFilePath: path.join(os.homedir(), ".claude.json"), childConfigDir: null }`. When `childConfigDir === null`, `buildClaudeSpawnSpec` **explicitly strips `CLAUDE_CONFIG_DIR`** from the inherited `process.env` (`stripEnv: [...CLAUDE_STRIPPED_ENV_VARS, "CLAUDE_CONFIG_DIR"]`) so a host-exported custom `CLAUDE_CONFIG_DIR` cannot sneak past `buildCliSpawnSpec` (`{ ...process.env }`) and launch a different profile than the `~/.claude.json` file whose trust grant authorized the spawn!
     - Read **only** `profile.trustFilePath` and check `projects[projectPath].hasTrustDialogAccepted === true` for `resolvedCwd` or any trusted ancestor directory (matched via canonical filesystem identity `isWithinRoot`).
  2. **OR** check whether `resolvedCwd` is inside an open **trusted local (`uri.scheme === "file"`) VS Code workspace folder** via a single injected callback `isTrustedWorkspacePath?: (canonicalCwd: string) => Promise<boolean>` in `ClaudeDriverOptions` (wired in `ProxyServer.createDefaultSessionHub()` using `vscode.workspace.isTrusted === true` + `file://` workspace folders + `isWithinRoot`).
- If neither (1) nor (2) holds, reject with `AgentControlError("workspace_forbidden", "Claude Code requires a trusted workspace before starting a new headless session. Open and trust this folder in VS Code or run 'claude' once in that directory.")` (`403` with `code: "workspace_forbidden"`).

### 4. Safe Permission Mode Defaulting (Server + Client)

- **Server-side enforcement (defense-in-depth for both UI and direct API callers):**
  - When `input.config?.permissionMode` is **omitted**, drivers **never** silently inherit a dangerous user default (`full-access` / `bypassPermissions` / `on`) for a new remote session:
    - **Codex:** Resolve safe default `"workspace-write"` unless the user's `config.toml` explicitly specifies `"read-only"` or `"workspace-write"` (anything else — `"full-access"`, partial/profile-only config, or unset — falls back to `"workspace-write"`). Always send explicit `approvalPolicy` + `sandbox` / `sandboxPolicy`.
    - **Claude Code:** Explicitly resolve default `"default"` and **always** reconcile `initialize.current_permission_mode` via `set_permission_mode` when it differs, so a user's local `settings.json` default of `bypassPermissions` cannot slip through.
    - **Copilot CLI:** Explicitly resolve default `"off"` (Manual) — never auto-enable `allow_all: "on"` unless the request explicitly specifies `permissionMode: "on"`.
    - **Antigravity CLI:** Valid modes are `AGY_VALID_MODES = { "default", "accept-edits", "plan" }`. Because `"accept-edits"` auto-approves workspace edits without prompting, when `permissionMode` is omitted, explicitly resolve target mode to **`"default"`** (skipping `session/set_config_option` only when `session/new` already reports `currentValue === "default"`). `--dangerously-skip-permissions` is never passed.
  - When the caller explicitly passes a valid dangerous mode (`full-access`, `bypassPermissions`, `on`), the server honors it (subject to environment checks like Claude's root/sandbox rejection).
- **Client-side UX guardrails:**
  - Draft View **explicitly sanitizes** `options.current?.permissionMode`: if the catalog default is marked `dangerous: true` (or `formatPermissionModeDisplay(mode).dangerous`), substitute the safe default (`"workspace-write"` / `"default"` / `"off"` / first non-dangerous option) so Draft View never pre-selects a dangerous mode and matches server behavior.
  - Never persist a dangerous mode to `localStorage`.
  - If the user manually chooses a dangerous mode in Draft View, show an inline red warning banner above the composer and require checking a one-click confirmation checkbox ("I understand this allows actions without approval") before Send enables.

### 5. Log Privacy

- Log only `{ agentId, cwd, nativeId, config }` at `info` level — never log the user's prompt `text`.

---

## Backend Driver Architecture Details

### 1. Shared `AcpManagedSessionController.createSession` (`src/agents/drivers/acpManagedController.ts`)

Add dedicated creation hooks to `AcpManagedControllerOptions`:

```ts
createClientForNew?: (
  cwd: string,
  callbacks: Pick<
    AcpClientOptions,
    "onPermissionRequest" | "onSessionUpdate" | "onVendorNotification" | "onClose"
  >,
) => AcpClient;

afterCreate?: (
  nativeId: string,
  info: {
    cwd: string;
    pid?: number;
    usesWindowsCmdWrapper: boolean;
    spawnStartedAtMs: number;
    createResolvedAtMs: number;
    newResult: Record<string, unknown>;
    /** Buffered `session/update` notifications received in wire order between `session/new` and `afterCreate` (already filtered to `nativeId`). */
    earlyUpdates: Array<Record<string, unknown>>;
    client: AcpClient;
    requestedConfig?: SessionConfig;
  },
) => Promise<void>;
```

Exact sequence in `AcpManagedSessionController.createSession(cwd, text, requestedConfig)`:

1. Guard `this.disposed` → throw `runtime_unavailable`. Re-verify `cwd` is an existing directory (throw `invalid_cwd` if vanished).
2. Local state: `let resolvedNativeId: string | undefined`, `let runtimeRef: ManagedAcpRuntime | undefined`, `let configuring = false`, `const earlyUpdates: Array<{ sid: string; update: Record<string, unknown> }> = []`.
3. Spawn `client = opts.createClientForNew(cwd, callbacks)` and wrap the **entire** handshake (`initialize` → `newSession` → `afterCreate` → runtime registration) inside a single `try / catch` cleanup block:
   - Immediately add `client` to `private readonly connectingClients = new Set<AcpClient>()` (closed immediately in `dispose()`).
   - **Single-owner wire-order config state (zero double-parse overwrite):** Because `StdioAcpTransport` drains stdout chunks synchronously (`acpClient.ts`), a `session/update` notification immediately following the `session/new` JSON-RPC response in the same chunk can fire **before** the `await client.newSession(...)` microtask assigns `resolvedNativeId`. Therefore:
     - The controller **never** parses `newResult` itself — it only buffers `(sid, update)` into `earlyUpdates` while `resolvedNativeId === undefined`.
     - Once `newSession` resolves with `nativeId`, the controller sets `resolvedNativeId = nativeId`, `configuring = true`, extracts `matchingEarlyUpdates = earlyUpdates.filter(u => u.sid === nativeId).map(u => u.update)` (clearing `earlyUpdates`), and passes `{ newResult, earlyUpdates: matchingEarlyUpdates, ... }` to `opts.afterCreate`.
     - **Single owner + receive-order serialization (`afterCreate` & `setConfigOption`):**
       - Because `StdioAcpTransport` processes every stdout line synchronously in wire receive order (`acpClient.ts:handleLine`), `await client.setConfigOption(...)` resolves on a _later_ microtask — after any subsequent `session/update` notification in the same stdout chunk has already fired! Writing `res.configOptions` into `acpConfigBySession` after `await` would therefore overwrite a newer `config_option_update` / `current_mode_update` that arrived right after the JSON-RPC reply on the wire.
       - **Fix (in `AcpClient` + both ACP drivers):** Add an optional synchronous `onResult?: (result: Record<string, unknown>) => void` hook on `AcpClient.setConfigOption` (invoked synchronously inside `handleLine` right when the JSON-RPC response line arrives, BEFORE the next line in the same stdout chunk is parsed!). Both `applyCopilotAcpConfigPatch` and `applyAgyAcpConfigPatch` apply `res.configOptions` inside `onResult` (never overwriting after `await`).
       - This guarantees: (a) `newResult` is applied once at its exact arrival point, (b) `matchingEarlyUpdates` are applied in exact wire order, (c) every `set_config_option` reply is applied in exact wire order _before_ any subsequent notification in the same stdout chunk, and (d) **immediately before `startPrompt` dispatch**, `afterCreate` verifies the latest effective `acpConfigBySession.get(nativeId)` permission mode matches the target safe/requested mode (re-applying once if a notification mutated it, or aborting and closing the child if the agent refuses to hold the requested/safe permission mode!).
4. `await client.initialize()` → check `this.disposed` → `const newResult = await client.newSession({ cwd, mcpServers: [] })`.
5. Extract `nativeId = asString(newResult.sessionId)`. Validate `isSafeNativeId(nativeId)` and reject collision if `this.runtimes.has(nativeId) || this.inFlightSpawns.has(nativeId) || this.creatingSessionIds.has(nativeId) || this.closingRuntimes.has(nativeId)` (`runtime_unavailable`).
6. Set `resolvedNativeId = nativeId`, `configuring = true`, and reserve `this.creatingSessionIds.add(nativeId)`.
   - **Admission guard in `ensureRuntime()` & `sendMessage()` & `withActiveClient()`:** Check `this.creatingSessionIds.has(nativeId)` right at entry (`ensureRuntime` / `sendMessage` / `withActiveClient` throw `409 turn_in_progress`), so no concurrent request can spawn a second child or touch the session while `afterCreate` is running!
7. **Before** inserting into `this.runtimes`, invoke `await opts.afterCreate?.(nativeId, { ..., earlyUpdates: matchingEarlyUpdates })`:
   - Single-owner parse of `newResult` → replay `earlyUpdates` in wire order → apply requested / safe-defaulted `config` overrides via `session/set_config_option` (skipping a field ONLY if the post-replay `currentValue` already matches the target).
   - Captures Windows `.cmd` wrapper lock PID (for Copilot: scans the newly created `sessionDir` directly within `[spawnStartedAtMs - WRAPPER_PID_WINDOW_MS, createResolvedAtMs + WRAPPER_PID_WINDOW_MS]`, treating any ambiguous PID outside that window as external).
   - Records `createdSessions` fallback metadata.
   - **Unified handshake failure / disposal cleanup (covers `initialize`, `session/new`, and `afterCreate`):** On ANY error or `this.disposed` prior to runtime registration, keep `client` inside `this.connectingClients` while calling best-effort `await client.closeSession(resolvedNativeId)` (when `resolvedNativeId` was assigned), then in `finally` call `client.close()`, remove from `connectingClients` & `creatingSessionIds`, invoke `this.opts.onRuntimeClosed?.(resolvedNativeId, client.pid, errMessage)` (when `resolvedNativeId` was assigned) to clear any partial `extraOwnedPidsBySession` / `acpConfigBySession` / `createdSessions`, and throw `AgentControlError` (`unsupported` for rejected config, `runtime_unavailable` for disposal/transport error).
8. **Pre-`201` write-completion dispatch verification (`AcpClient.startPrompt` + `AcpTransport.sendAsync`):**
   - Extend `AcpTransport` with `sendAsync?(line: string): Promise<void>` (implemented on `StdioAcpTransport` by passing Node's `Writable.write(chunk, callback)` completion callback into a Promise — plus rejecting immediately if `this.closed` or `stdin.destroyed` or `stdin` emits `error` before callback fires — while keeping sync `send()` for existing helpers and mock transports where `sendAsync` falls back to `Promise.resolve().then(() => transport.send(line))`).
   - Add `AcpClient.startPrompt({ sessionId, text }): Promise<{ completion: Promise<AcpPromptResult> }>`:
     - Checks `!this.closed`, registers the pending `session/prompt` RPC, and **awaits `transport.sendAsync(frame)`** so broken-pipe / `EPIPE` / `ERR_STREAM_DESTROYED` write errors reject **before** `createSession` returns `201`, while the agent's long-running prompt response remains asynchronous on the returned `completion` promise!
     - Construct `runtime` with `turnInFlight: true`, `status: "running"`, set `configuring = false`, `runtimeRef = runtime`, move `client` from `connectingClients` into `this.runtimes.set(nativeId, runtime)`, and remove `nativeId` from `creatingSessionIds` right before `await runtime.client.startPrompt(...)` (so any immediate stdout notifications arriving while the stdin write flushes route cleanly to `runtime`).
     - If `await runtime.client.startPrompt(...)` rejects (definite pre-dispatch stdin write failure or already-closed transport), immediately remove `runtime` from `this.runtimes`, close client, call `onRuntimeClosed(nativeId, client.pid, errMsg)` (cleaning up `createdSessions`), and throw `AgentControlError("runtime_unavailable", ...)` (`503`) — **never** return `201` when turn 1 could not be written to stdin!
9. Only after `startPrompt` resolves (stdin frame written cleanly), emit `onSessionChanged(nativeId)` (broadcasting `session_upsert`), attach the async `completion.then(...).catch(...)` turn-settlement handler, and return `{ nativeId }`.
10. **Async post-dispatch error & crash handling (driver-owned `lastErrorBySession` survives runtime close):**
    - Update `onRuntimeClosed` signature to `(nativeId: string, pid?: number, terminalError?: string) => void`.
    - Both `CopilotDriver` and `AgyDriver` maintain a driver-owned `private readonly lastErrorBySession = new Map<string, string>()` (cleared when the next `sendMessage` starts or on `dispose()`).
    - Inside `handleUnexpectedClose`: when `runtime.turnInFlight && !runtime.interruptRequested`, capture `terminalError = reason ?? "Agent process closed unexpectedly"` and pass it directly to `this.opts.onRuntimeClosed?.(runtime.nativeId, runtime.client.pid, terminalError)` **before** `promptPromise.catch()` runs.
    - Inside `onRuntimeClosed(nativeId, _pid, terminalError)` in the driver:
      - If a disk transcript already exists AND `terminalError` is set: store `this.lastErrorBySession.set(nativeId, terminalError)` so `buildSessionSnapshot()` continues reporting `status: "error"` and `lastError: terminalError` even after `runtime` is deleted from `this.runtimes` (never silently reverting a crashed turn to `"idle"`!).
      - If the session is still **fileless** (zero displayable disk transcript written): delete `createdSessions.delete(nativeId)`, clear `lastErrorBySession`, and emit `session_removed` with `reason: terminalError`! (`onRuntimeClosed` is idempotent across multiple teardown paths.)
    - Inside `promptPromise.catch()` (when runtime is still open and `!wasInterrupted`, e.g. RPC/model/auth error): poll disk first; if a disk transcript exists, record `this.lastErrorBySession.set(nativeId, errorMessage)` + `runtime.status = "error"` and emit `session_upsert`; if still **fileless**, tear down the runtime immediately passing `errorMessage` into `onRuntimeClosed` so the dead fileless session never hangs for 60s and emits `session_removed(reason)`.

### 2. Per-Driver Creation Lifecycle & Transient-to-Disk Handoff

#### Shared Invariant Across All 4 Drivers

Every driver maintains a lightweight `createdSessions` map for newly created sessions until disk storage catches up, with explicit source-of-truth precedence and cleanup rules:

- **Precedence:** Live runtime state (`runtimes`, `runtimeConfigSnapshots` / `acpConfigBySession`, `lastError`) > Disk canonical metadata (`firstUserText`, custom title, `cwd`, disk events) > `createdSessions` fallback (`title` truncated from initial prompt, canonical `cwd`, `createdAt`, initial `config`).
- **Retention rule:** Do **not** delete `createdSessions.get(nativeId)` simply because an empty/partial JSONL file appeared on disk. Keep using its fallback `title` and `cwd` until the canonical disk reader has observed a non-empty title (`firstUserText` / custom title) AND non-empty `cwd` AND the session is discoverable by normal `listSessions()`.
- **Cleanup rule (zero ghost rows):** When a managed runtime closes (unexpected crash, `onSessionIdMismatch`, turn-1 error on a fileless session, early interrupt, or 60s idle release), check whether a canonical disk session file with displayable content exists. If **no** canonical disk session exists (and no active hook for Claude), delete `createdSessions.delete(nativeId)`, clear associated caches, and emit `{ type: "session_removed", sessionId, ...(reason ? { reason } : {}) }`. Always clear `createdSessions` on `dispose()`.
- **Discovery completeness:** All 4 drivers' `listSessions()`, `getSession()`, `getConfigOptions(nativeId)`, `emitSessionUpdate*()`, and `triggerRescan()` / `runFallbackPoll()` must include active `createdSessions` even before the disk JSONL file exists.
- **Single-flight tail attachment & live emission safety:** All 4 drivers must deduplicate concurrent `ensureTail` / `ensureActiveTail` calls (`pendingActiveTails` / `pendingTails`) and preserve pending live emission (`pendingEmit`) across overlapping `getEvents` (non-emitting) and live watcher/fallback polls so `seq = 1..N` are never swallowed or duplicated.
- **Fresh-install watcher guarantee:** When `this.watching === true`, `createSession` ensures root watchers exist even if `<codexHome>/sessions/YYYY/MM/DD`, `<claudeHome>/projects/<encoded-cwd>`, `<copilotHome>/session-state`, or `<agyHome>/brain` did not exist when `startWatching()` originally ran (and periodic fallback polls also call the idempotent watcher-ensure helper).

#### 1. `CodexDriver.createSession` (`src/agents/drivers/codexDriver.ts`)

- Wire `platform: this.platformOverride` in `ProxyServer.ts:875` and enforce `!isCrossOsMount(codexHome, this.platform)` consistently in `CodexDriver.probe()` (gating `createSession` and interactive capabilities + warning) and `createSession()`.
- Validate `cliAvailable`, canonical `cwd`, `effort` (lowercased against `CODEX_VALID_EFFORTS`), and `permissionMode` (when omitted, inherit user's `config.toml` mode **only** if it is explicitly `"read-only"` or `"workspace-write"`; otherwise default to `"workspace-write"`).
- Add helper `codexPermissionModeToThreadStartArgs(mode)` mapping `read-only` → `{ approvalPolicy: "on-request", sandbox: "read-only" }`, `workspace-write` → `{ approvalPolicy: "on-request", sandbox: "workspace-write" }`, `full-access` → `{ approvalPolicy: "never", sandbox: "danger-full-access" }`.
- Pass optional `cwd` into `buildCodexSpawnSpec` (`src/agents/drivers/codexAppServerClient.ts`) when creating a session so `codex app-server --stdio` starts in the validated canonical directory rather than inheriting an unrelated VS Code host `process.cwd()`.
- Spawn a fresh managed `CodexAppServerClient` (`mode: "managed"`) tracked in `this.ephemeralClients` until registered in `this.runtimes` (ensures `dispose()` kills it immediately mid-handshake). Use a mutable `resolvedNativeId` closure in `onServerRequest`.
- Call `client.connect()` → `thread/start({ cwd, ...(model ? { model } : {}), approvalPolicy, sandbox, ...(effort ? { config: { model_reasoning_effort: effort } } : {}) })`.
- Extract `nativeId = thread.id` (validate `isSafeNativeId`), `expectedRolloutPath = thread.path`.
- Record initial resolved config in `runtimeConfigSnapshots` (falling back to requested `model`/`effort`/`permissionMode` if `thread/start` omits `reasoningEffort`).
- Insert into `this.createdSessions.set(nativeId, { session: initialSession, expectedRolloutPath })` — **do NOT pre-write `this.idToPath`**. Update `resolveFilePath` to check `this.createdSessions.get(nativeId)?.expectedRolloutPath` via `access(R_OK)` without deleting it on `ENOENT`.
- **Register provisional `runtime` in `this.runtimes` BEFORE calling `turn/start`** (moving `client` out of `ephemeralClients` and setting `runtime.status = "running"`): this guarantees that if `codex app-server` delivers `turn/started` + `turn/completed` synchronously in the same transport read chunk as the `turn/start` response, `handleRuntimeNotification` (`codexDriver.ts`) does NOT drop `turn/completed`!
- Call `turn/start({ threadId: nativeId, input: [{ type: "text", text }], ...(model ? { model } : {}), ...(effort ? { effort } : {}), approvalPolicy, sandboxPolicy })`:
  - On failure (or `this.disposed`):
    - **Uncertain post-dispatch failure (RPC timeout OR unexpected transport/process close before RPC reply — anything other than a definite JSON-RPC protocol error response):** tag the error as an uncertain dispatch for `SessionHub`'s idempotency map (retaining `sessionId` for the 120s replay window so retries return `409 idempotency_conflict` rather than launching a second turn). **Bounded reconciliation for RPC timeout while client stays open:** if `client.isOpen` is still true and `runtime.activeTurnId` was never observed via `turn/started`, run a bounded reconciliation check after a short grace window (e.g., `10s`) via a structured helper `inspectLatestTurn(client, nativeId): Promise<{ kind: "in_progress"; turnId: string } | { kind: "terminal"; status: string } | { kind: "empty" } | { kind: "lookup_failed" }>` (refactored alongside `backfillActiveTurnId` so a confirmed completed/failed/interrupted turn is distinguished from an RPC failure!) plus rollout existence check:
      - If `kind === "in_progress"`: adopt `runtime.activeTurnId = turnId` and keep `runtime` alive until `turn/completed` arrives.
      - If `kind === "terminal"` (e.g. `completed`/`failed`/`interrupted`): set `runtime.activeTurnId = undefined`, set `runtime.status = status === "failed" ? "error" : "idle"`, trigger an immediate tail poll so the rollout transcript is indexed, and release the inactive child cleanly (`scheduleIdleRelease(runtime)` — retaining the disk-backed session if rollout exists, or cleaning up `createdSessions` + emitting `session_removed` if fileless).
      - If `kind === "empty"` or `kind === "lookup_failed"`: if a rollout exists on disk, transition `runtime.status = "idle"` and release the stuck child cleanly (`runtimes.delete`, `client.close()`, retaining the disk-backed session); if fileless, close the stuck child, delete from `runtimes` & `createdSessions`, and emit `session_removed` (while keeping the `"uncertain"` idempotency record intact for its TTL!) so neither the child process nor a stuck `"running"` status nor a fileless sidebar row can leak indefinitely.
    - **Definite JSON-RPC rejection or disposal:** close the client immediately, delete from `runtimes` / `createdSessions` / `runtimeConfigSnapshots`, and throw the translated `AgentControlError`.
- On `turn/start` success: only overwrite `runtime.activeTurnId` / `runtime.status = "running"` if `turn/completed` hasn't already settled `runtime` synchronously during the await; call `refreshBoundedDirWatchers()` if watching; emit `session_upsert`; return `{ session, turnId }`.
- **Ghost cleanup & snapshot visibility:** Update `emitSessionUpdateForThread`, `handleClientClosed`, `scheduleIdleRelease`, `listSessions`, `getSession`, and `getConfigOptions` to consult `createdSessions` when `activeTails` / `idToPath` are empty, and remove fileless `createdSessions` + emit `session_removed` on close/idle release when no rollout exists on disk.
- **Fixing initial & concurrent SSE event delivery (`ensureActiveTail` & `pollActiveTail`):**
  - Add `pendingActiveTails` single-flight deduplication + `{ emitInitial?: boolean }` to `CodexDriver.ensureActiveTail`.
  - Add `pendingEmit: boolean` to `ActiveTailState` and carry a mutable `shouldEmit` across the `do { ... } while (state.pendingRead)` loop (resetting `pendingEmit` on error/exit, mirroring `ClaudeDriver.pollActiveTail`): if a live `pollActiveTail(state, true)` joins while a non-emitting `getEvents()` `pollActiveTail(state, false)` is in flight, upgrade the in-flight/follow-up pass so newly read records are emitted to `onEventCb` instead of silently consumed!
  - Update `watchSession(nativeId)`, `triggerImmediateTailPoll(nativeId)`, `handleWatchedFileChange(filePath)`, and `runFallbackPoll()` to attach via `ensureActiveTail(nativeId, { emitInitial: this.viewedNativeIds.has(nativeId) })` for any unattached `viewedNativeIds` or `createdSessions` entry.

#### 2. `ClaudeDriver.createSession` (`src/agents/drivers/claudeDriver.ts` & `claudeStreamClient.ts`)

- Validate `cliAvailable`, `!isCrossOsMount()`, canonical `cwd`, **Claude workspace trust** (§Security #3), `effort`, and `permissionMode` (explicitly defaulting to `"default"` when omitted).
- Extend `ClaudeStreamClientOptions` & `buildClaudeSpawnSpec` with `mode?: "resume" | "create"` (default `"resume"`):
  - `mode === "create"` emits `["-p", "--session-id", sessionId, ...]` instead of `["-p", "--resume", sessionId, ...]`.
- Generate `nativeId = randomUUID()`. Track `nativeId` in `this.spawningRuntimes` and `client` in `this.connectingClients` during handshake.
- Spawn & connect reusing the exact `bypassPermissions` root/sandbox rejection & retry logic from `acquireSessionRuntime`.
- **Always reconcile `permissionMode`:** Compare `initialize.current_permission_mode` against the resolved target `permissionMode` (even when omitted, since target defaults to `"default"`). If mismatched, call `client.setPermissionMode(targetMode)` before sending the prompt; abort & close child if unconfirmed.
- Register `runtime` in `this.runtimes`, record `runtimeConfigSnapshots`, and store managed fallback metadata in a dedicated `this.createdSessions.set(nativeId, ...)` map (separate from hook-created `controlMode: "attached"` `transientSessions`).
- Call `client.sendUserMessage(text)` (if `sendUserMessage` throws synchronously, tear down runtime + `createdSessions` and throw `runtime_unavailable`).
- Ensure `<claudeHome>/projects/` watcher + newly created project dir watcher attach (`refreshProjectDirWatchers()`, fixing fresh-install watching when `projects/` did not exist at `startWatching()`).
- Update `triggerImmediateTailPoll(nativeId)` and `runFallbackPoll()` to retry `ensureActiveTail(nativeId, { emitInitial: this.viewedNativeIds.has(nativeId) })` for active `runtimes` / `createdSessions` not yet attached to a JSONL file.
- **Keep fallback `title`/`cwd` through partial JSONL writes:** In `indexFileMetadata`, `ensureActiveTail`, and `pollActiveTail`, retain `createdSessions` fallback `title`/`cwd` until parsed from JSONL.
- **Idempotent terminal cleanup on `onSessionIdMismatch` / crash / idle release (zero fake `seq`):**
  - If `system/init` fires `onSessionIdMismatch` after `201` (or child crashes mid-turn-1): record `lastError` on the runtime/crashed state; in `handleClientClosed` / `scheduleIdleRelease`, if no JSONL file exists on disk (and `!hasActiveOrInflightHook`), delete `createdSessions.delete(nativeId)`, notify `SessionHub` idempotency tracker, and emit `session_removed` with `reason: lastError` (or if JSONL already exists on disk, emit `session_upsert` with `status: "error"` and `lastError`).
  - Hook settlement cleanup (`claudeDriver.ts:3404`) operates only on `transientSessions` (never touching `createdSessions`).

#### 3. `CopilotDriver.createSession` (`src/agents/drivers/copilotDriver.ts`)

- Validate `!isCrossOsMount()`, `cliAvailable`, canonical `cwd`, `effort`, and `permissionMode` (defaulting to `"off"` when omitted).
- Delegate to `this.managed.createSession(cwd, text, resolvedConfig)`.
- Inside `afterCreate`: parse `configOptions`, apply non-matching overrides via `applyCopilotAcpConfigPatch`, record Windows `.cmd` wrapper lock PIDs from `<sessionDir>/inuse.<pid>.lock` within the creation window, and store `this.createdSessions.set(nativeId, { cwd, title, createdAt, config })`.
- Add `pendingTails` single-flight deduplication to `CopilotDriver.ensureTail()` so concurrent `watchSession` / `onPollDisk` / `triggerRescan` / `buildSessionSnapshot` calls never create duplicate `JsonlTailer` instances.
- Update `buildSessionSnapshot(nativeId)`, `listSessions()`, and `triggerRescan()` (`hotIds` unioned with `createdSessions.keys()`) to include fileless `createdSessions` even before `events.jsonl` exists (and bypass empty-content filtering while `this.managed.hasRuntime(nativeId) || this.createdSessions.has(nativeId)`). Retain fallback `title`/`cwd` until `events.jsonl` + `workspace.yaml` provide displayable content and metadata.
- Add idempotent `ensureSessionStateWatcher()` called from `startWatching()`, `createSession()`, and `triggerRescan()` for fresh installs.
- In `onRuntimeClosed`: if no displayable `events.jsonl` exists on disk, delete `createdSessions.delete(nativeId)` and emit `session_removed` (carrying `reason` if closed due to error).

#### 4. `AgyDriver.createSession` (`src/agents/drivers/agyDriver.ts`)

- Validate `!isCrossOsMount()`, `homeFlags.supported || Boolean(this.createTransportFn)`, `cliAvailable`, canonical `cwd`, `effort` (lowercased), `model` (normalized via `splitAgyModelAndEffort`), and `permissionMode` (against `AGY_VALID_MODES = { "default", "accept-edits", "plan" }`, never `"auto"`).
- Delegate to `this.managed.createSession(cwd, text, resolvedConfig)`.
- Inside `afterCreate`: parse `configOptions`, drain early updates, apply non-matching overrides via `applyAgyAcpConfigPatch` (when `permissionMode` was omitted, explicitly resolve target to `"default"` and skip `set_config_option` only if `session/new` already reports `currentValue === "default"`; skip `thought_level` when not requested or unsupported by the model), and store `this.createdSessions.set(nativeId, { cwd, title, createdAt, config })` + `this.createdCwdBySession.set(nativeId, cwd)` (capped at 100 entries, cleared on `dispose()`).
- Add `pendingTails` single-flight deduplication to `AgyDriver.ensureTail()`.
- Union `createdSessions.keys()` and active managed runtime IDs into `knownMainIds` (`collectMainConversationIds`) **AND** explicitly merge fileless `createdSessions` in `listSessions()` and `hotIds` in `triggerRescan()` (since `discoverBrainSessions` skips brain dirs without `transcript.jsonl`).
- Check `this.createdCwdBySession.get(nativeId)` before triggering `getAcpListMetadata()` in `listSessions()` and inside `buildSessionSnapshot()`.
- Add idempotent `ensureBrainWatcher()` called from `startWatching()`, `createSession()`, and `triggerRescan()` for fresh installs.
- In `onRuntimeClosed`: if no `transcript.jsonl` exists on disk, delete `createdSessions.delete(nativeId)` and emit `session_removed` (carrying `reason` if closed due to error).

---

## Live Event Delivery & State Sync (Preventing Races)

When `POST /api/v1/sessions` runs from the Draft View:

1. **Idempotent submit (HTTP-LAN safe):** Generate a stable `clientRequestId` using `typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : randomHexViaGetRandomValues(16)` (since `crypto.randomUUID()` is unavailable on plain-HTTP LAN origins like `http://192.168.x.x:23333/podium`). Keep and reuse that **same** `clientRequestId` across retries of an unresolved/timed-out unchanged draft submission (do **not** rotate it on a 120s client timer, since the server retains an `"in_flight"` key indefinitely until settlement!); regenerate `clientRequestId` only whenever `text`, `agentId`, `cwd`, or `config` changes, when starting a fresh draft, or when the user explicitly dismisses/resets after a `409 idempotency_conflict`.
2. **Removal-aware, non-destructive session list merge (`web/src/App.tsx`):**
   - Track recently removed session IDs (`removedSessionReasonsRef: Map<string, { reason?: string; removedAt: number }>`) alongside `sessionTitleVersionRef` / `sessionConfigVersionRef`.
   - Global SSE `session_upsert` (or even fast-failure `session_removed`) may arrive _before_ or _after_ the `201` HTTP response:
     - If `session_removed` for `session.id` ALREADY arrived before `201`, do **not** resurrect the dead row! If `draftNavEpochRef.current === submitEpoch`, keep/return Draft View with the user's draft prompt intact and display `reason` (or `"Failed to start session"`) as an error alert.
     - Otherwise, on `201 { session }`: insert `session` into `sessions` **only if absent** (preserving any newer SSE `session_upsert` that may already carry a pending approval, `lastError`, or turn completion).
   - **List-snapshot removal & creation protection:** Apply `removedSessionReasonsRef` filtering inside `loadInitialData()` too (dropping any session ID removed while `fetchSessions(50)` was in flight; clear an ID from `removedSessionReasonsRef` only if a fresh live SSE `session_upsert` arrives later). Likewise track `createdSessionIdsRef` (cleared on `session_removed`, authoritative `404`, or logout) so a stale `loadInitialData()` snapshot never drops a newly created session.
3. **Navigation-safe selection & Back-button guard:**
   - Capture `const submitEpoch = draftNavEpochRef.current` before `POST /api/v1/sessions`.
   - Clicking an existing session from the sidebar sets `isCreatingChat = false` and increments `draftNavEpochRef.current`. Clicking **New chat** clears `selectedSessionId = null`, calls `writeSelectedSessionToUrl(null)`, sets `isCreatingChat = true`, and increments `draftNavEpochRef.current`. Tapping **Mobile Back** from Draft View sets `isCreatingChat = false` and **also increments `draftNavEpochRef.current`** so a delayed `201` or failure-driven restoration never reopens the draft/chat the user explicitly exited!
   - Guard **both** success transition (`selectedSessionId = session.id`, `isCreatingChat = false`) and pre-`201` failure restoration with `draftNavEpochRef.current === submitEpoch`.
   - `selectedSessionId` is set **only** from the `201` response (never from an incoming global SSE `session_upsert`).
   - If the created session's `agentId` does not match the lifted sidebar `selectedAgent` filter, reset `selectedAgent` to `"all"` so the new row is visible in the sidebar.
4. **Optimistic first-message bubble & terminal error recovery (including missed-SSE `404` fallback, `TranscriptPane.tsx`):**
   - Store `optimisticUserMessage: { sessionId: string; text: string; agentId: AgentId; cwd: string; config?: SessionConfig } | null` when transitioning into the new session.
   - Render the optimistic user bubble in `TranscriptPane` **until** `events.some((e) => e.type === "user_message")` arrives (never hide on `events.length > 0`, because Codex emits `turn_status: "running"` before `user_message`).
   - Render `session.lastError` (when `session.status === "error"` and `session.lastError` is set) as a visible error banner inside `TranscriptPane` (since `TranscriptItem.tsx` does not render `turn_status` error blocks).
   - If `session_removed` arrives for `selectedSessionId` **OR** reconnect/deep-link `fetchSession(selectedSessionId)` returns an authoritative **`404`** (handling missed `session_removed` on SSE reconnect):

- **First (on authoritative `404` as well as SSE `session_removed`):** record `removedSessionReasonsRef.set(sessionId, { reason, removedAt: Date.now() })`, delete from `createdSessionIdsRef`, and **remove `sessionId` from `sessions` state** so stale list snapshots or existing sidebar state can never leave a dead row behind.
- **Then**, if `optimisticUserMessage?.sessionId === selectedSessionId` is still pending and the user is still viewing `selectedSessionId`: automatically return to Draft View pre-filled with the saved `{ text, agentId, cwd, config }` and display the `reason` (or `"Session failed to start before writing history"`) error banner so the user never loses their prompt! If `session.status === "error"` with `session.lastError` while `optimisticUserMessage` is active (disk file exists), clear the optimistic bubble and provide a one-click **"Restore to draft"** action in the error banner.

---

## Frontend UI/UX Design (`web/`)

### 1. Entry Points (`SessionSidebar.tsx` & `TranscriptPane.tsx`)

- **Sidebar Top Action (`SessionSidebar.tsx`):**
  - Prominent full-width **`New chat`** button above the search bar (`SquarePen` icon + `New chat`). Clicking enters Draft View (or focuses the draft textarea if already in Draft View).
  - Do **not** bind `Ctrl/Cmd + Shift + O` (conflicts with Chrome Bookmarks Manager) or `Ctrl/Cmd + N` (new browser window). Trigger via the button (and optional `Alt + N` only when no modal is open and focus is not inside a text input/textarea).
  - Lift `selectedAgent` filter state from `SessionSidebar.tsx` into `App.tsx` (preserving the auto-reset to `"all"` when `presentAgents` excludes `selectedAgent`).
- **Desktop Empty State (`TranscriptPane.tsx`):**
  - Keep the lightweight empty state (avoids firing agent config probes on initial load) and add a primary **`New chat`** CTA button right below the placeholder copy.
- **Mobile Pane Visibility & Logout (`App.tsx`):**
  - Mobile pane toggle switches on `Boolean(selectedSessionId || isCreatingChat)`: sidebar hides when viewing a session **or** Draft View; tapping Mobile Back exits Draft View (`isCreatingChat = false`), increments `draftNavEpochRef.current`, and restores focus to the sidebar `New chat` button.
  - `handleLogout` resets `isCreatingChat = false`, bumps `draftNavEpochRef`, clears cached agent config options, workspace suggestions, `removedSessionReasonsRef`, `createdSessionIdsRef`, and `optimisticUserMessage`.

### 2. Draft View Layout (`web/src/components/NewChatPane.tsx`)

Keep the composer **bottom-anchored** (matching `TranscriptPane`'s dock layout) with the centered hero + Agent/Workspace header above it so that upward `ConfigMenu` popovers always have room above them and never clip behind the top header (including on mobile with a virtual keyboard open):

```text
┌────────────────────────────────────────────────────────────────────┐
│ [← Mobile Back]  New chat                                          │
├────────────────────────────────────────────────────────────────────┤
│                                                                    │
│                    Start a new conversation                        │
│         Choose an agent and workspace, then send a prompt          │
│                                                                    │
│   ┌────────────────────────────────────────────────────────────┐   │
│   │  Agent      [ Codex ] [ Claude ] [ Copilot ] [ Agy ]       │   │
│   │  Workspace  [ 📁 agent-maestro-v3  /home/john/...  ▾ ]     │   │
│   └────────────────────────────────────────────────────────────┘   │
│                                                                    │
│                         (flexible space)                           │
│                                                                    │
│   [Optional: High-risk permission confirmation banner]             │
│   ┌────────────────────────────────────────────────────────────┐   │
│   │  What would you like to work on?                [ ↑ Send ] │   │
│   └────────────────────────────────────────────────────────────┘   │
│    [ ⚙ GPT-6.2-Sol ▾ ]  [ ⏱ High ▾ ]       [ 🛡 Workspace Write ▾ ] │
└────────────────────────────────────────────────────────────────────┘
```

#### Key UX Details:

1. **Agent Selector (Segmented Pills):**
   - Renders all 4 agents in `AGENT_ORDER` (`Codex`, `Claude`, `Copilot`, `Agy`).
   - Agents with `agent.capabilities.createSession === false` are visibly disabled with an inline/tooltip explanation (`agent.warnings[0]` or `"CLI unavailable"`). If zero agents support `createSession`, display a clear empty-state callout with a direct **"Open Environment Doctor"** button.
   - Default selected agent:
     1. Active sidebar filter (`selectedAgent !== "all"`) if `createSession === true`, else
     2. Saved `localStorage` `podium.newChat.lastAgent` if eligible, else
     3. First agent in `AGENT_ORDER` with `createSession === true`.
   - Switching agents loads `GET /api/v1/agents/:agentId/config-options` (cached in `App.tsx` per agent for 60s with epoch guard against stale responses).

2. **Workspace Picker (`web/src/components/WorkspacePicker.tsx`):**
   - Compact trigger showing folder icon + basename + muted full path.
   - **Responsive presentation:** Opens as a **downward popover** on desktop (`>= md`) and as a **full-screen modal sheet** on mobile (`< md`) so browsing long directory lists never clips under virtual keyboards.
   - Sections:
     - **Open in VS Code** (`vscodeWorkspaces`, marked with `VS Code` badge).
     - **Recent Projects** (`recentWorkspaces`, eligible exact directories).
     - **Browse & Custom Path:** Shown ONLY when `vscodeWorkspaces.length > 0 || allowOutsideWorkspaceAccess` (hidden when restricted with zero open VS Code workspaces, since only exact recent matches are selectable). Allows drilling into subdirectories via `GET /api/v1/podium/directories?path=...` (`..` parent button shown only when `parent !== null`, subtle `"Showing first 200 folders"` notice when `truncated === true`) and manual path entry.
     - When both `vscodeWorkspaces` and `recentWorkspaces` are empty and `allowOutsideWorkspaceAccess === false`, disable Send immediately and show inline guidance ("Open a folder in VS Code or enable `agent-maestro.allowOutsideWorkspaceAccess` in VS Code settings").
   - Default workspace priority:
     1. Sticky `localStorage` `podium.newChat.lastCwd` **if** it is still present in `vscodeWorkspaces` / `recentWorkspaces` (or `allowOutsideWorkspaceAccess === true`), else
     2. First open VS Code workspace folder (`vscodeWorkspaces[0]`), else
     3. Most recently used eligible directory (`recentWorkspaces[0]`), else empty.

3. **Shared Config Toolbar (`SessionConfigToolbar.tsx` / `ConfigMenu`):**
   - Extract/reuse `ConfigMenu` for Draft View so Model, Reasoning Effort, and Permission Mode match the exact Claude Desktop Ghost Trigger + upward Popover Listbox design.
   - **Clean Model → Effort & Safe Permission Mode coupling in Draft mode:**
     - Compute `effortOptions` strictly from the currently selected model's `supportedEfforts` (when defined) rather than gating on the previous catalog's `editable.effort` or reinserting an incompatible effort via `ensureOptionPresent`.
     - When switching models: if the selected model declares `supportedEfforts: []`, clear `draftConfig.effort` and hide Effort; if the current `draftConfig.effort` is not in the new model's `supportedEfforts`, reset to `model.defaultEffort` (if valid) or `undefined`.
     - Sanitize `options.current?.permissionMode`: if the catalog's default mode is marked `dangerous: true`, display and select the agent's safe default instead (`workspace-write` / `default` / `off` / first non-dangerous mode).
     - When an agent's catalog returns `current: undefined` for model/effort (e.g., Claude / Agy agent-level discovery), show the placeholder (`Default` / `Auto`) and omit the field from `POST /api/v1/sessions` unless the user picks one.
   - **Submit shortcut:** `Ctrl/Cmd + Enter` with `!e.nativeEvent.isComposing`.

4. **Draft Persistence, Auth-Error Distinction & Error Recovery:**
   - While submitting, disable inputs and show a spinner on the Send button.
   - `403` with `code === "workspace_forbidden"` (via `ApiError.code`) displays the actionable boundary/trust message inline inside `NewChatPane` / `WorkspacePicker` **without** calling `checkAuth()`.
   - On any creation error, keep the user in Draft View with prompt text, workspace, and config intact.
   - Persist only `{ lastAgent, lastCwd, modelByAgent, effortByAgent }` in `localStorage` — **never** persist dangerous `permissionMode`.

---

## Documentation & Release Checklist

- Update `package.json`: broaden `agent-maestro.allowOutsideWorkspaceAccess` description to cover Podium New Chat directory boundaries and workspace-folder updates.
- Update `README.md`: document Podium New Chat (including workspace boundary behavior, Claude project trust requirement, and the Public Dev Tunnel Admin API Key prerequisite).
- Add `.changeset/podium-new-chat.md`.

---

## Verification Plan

### Unit Tests (Mocha, isolated temp fixtures, zero live model quota)

1. **Path & Boundary Security (`src/test/agents/cwdValidation.test.ts` + `acpClient.test.ts`):**
   - Rejects relative paths, NUL/control chars, missing dirs, files, **all** Windows UNC & mixed-separator / device paths (`\\server\share`, `//server/share`, `\/server\share`, `/\server/share`, `\\?\UNC\...`, `\\.\...`), Windows drive-relative (`\foo`, `/foo`), Linux `/mnt/c` (bare) and `/mnt/c/foo`, and Windows `\\wsl$\...` / `//wsl$/...`.
   - `resolveLocalRealpath` validates **every hop in a multi-link symlink/reparse chain** (including Windows non-symlink directory reparse points probed via `readlink`, rejecting local-to-local-to-UNC chains and symlink loops) before calling OS `realpath`, for both browsing and creation.
   - Workspace adapter filters strictly to `uri.scheme === "file"` (ignores virtual workspaces like `vscode-vfs://` / `memfs://`).
   - Enforces `allowOutsideWorkspaceAccess === false` using actual filesystem identity (`(dev, ino)` + exact segment comparison on `ino === 0n`, never `path.win32.relative` case folding):
     - Allows open `file://` VS Code workspace folders + valid non-symlink subdirectories (including dirs literally named `..cache`).
     - Rejects sibling case-distinct directories on case-sensitive volumes.
     - Skips symlinks in restricted directory browsing and blocks escaping symlinks on create.
     - Allows recent session directories **only as exact canonical matches** (rejects subdirectories of recent sessions), handles uncreated agent homes via nearest existing ancestor AND watch-only cross-OS agent homes (e.g. WSL `/mnt/c/...`) without disabling unrelated local projects, and rejects recent sessions pointing to `/`, drive roots, `os.homedir()`, or above/equal/inside local agent homes.
   - `GET /api/v1/podium/directories`: accepts `showHidden=0|1|false|true`, returns `parent: null` at workspace root / filesystem root, returns `truncated: true` above 200 dirs, maps `EACCES` to `403 workspace_forbidden`, omits `homeDir` (`null`) when restricted.
   - `POST /api/v1/workspace/updateWorkspaceFolders`: returns `403 workspace_forbidden` when `allowOutsideWorkspaceAccess === false`.
2. **Podium New Chat Routes (`src/test/server/podiumControlRoutes.test.ts`):**
   - `GET /api/v1/podium/workspaces` returns `file://` VS Code + deduplicated eligible recent workspaces, omits `homeDir` when restricted.
   - `POST /api/v1/sessions`:
     - `201` happy path returns `{ session, turnId }` and emits `session_upsert`.
     - `clientRequestId` deduplication: concurrent/repeated POST returns same session without re-invoking driver (checking live `getSession` even when `watching === false`); in-flight entries never expire mid-handshake (120s TTL starts on settlement) and unexpired keys are never evicted; mismatched parameters or uncertain post-dispatch failures (timeout or transport close) return `409 idempotency_conflict`.
     - Empty `config: {}` accepted; invalid `config` / missing `cwd` returns `400`; policy/trust denial returns `403` with `code: "workspace_forbidden"`; unknown agent returns `404`; unavailable runtime returns `503`.
     - Enforces Admin API Key (`401` missing/invalid, `403` LLM-only, `503` locked) and Origin guard across all three endpoints.
3. **Per-Driver Control Tests (`codexDriverControl.test.ts`, `claudeDriverControl.test.ts`, `copilotDriverControl.test.ts`, `agyDriverControl.test.ts`):**
   - **Safe default test (all 4 drivers):** omitting `permissionMode` never launches with `full-access` / `bypassPermissions` / `allow_all: "on"` (even if user's local Codex/Claude default was dangerous), and Antigravity explicitly enforces `"default"` (never `"auto"` and never preserving `"accept-edits"` on omission).
   - **Codex:** `thread/start` (`sandbox` string, `config.model_reasoning_effort` lowercased) → runtime registered before `turn/start` (`sandboxPolicy` object, `effort` lowercased) so fast synchronous `turn/completed` is never lost; `ensureActiveTail(..., { emitInitial: true })` and `pendingEmit` (with mutable `shouldEmit` across loop) preserve `seq = 1..N` across concurrent `getEvents()` + live polls; `createSession` works with `watching === false`; `isCrossOsMount` disables creation; cleans up child & transient on definite `turn/start` failure or `dispose()` mid-create; on `turn/start` timeout with still-open client, bounded reconciliation closes stuck child & removes fileless ghost while preserving `"uncertain"` idempotency state.
   - **Claude:** verifies active project trust against the **exact effective profile** (`agent-maestro.claudeHome` vs `CLAUDE_CONFIG_DIR` vs default `~/.claude`, including a two-profile conflicting-grant test so another profile's `~/.claude.json` grant can never authorize a custom `claudeHome` launch; `403 workspace_forbidden` when untrusted or when only a past JSONL transcript exists after trust was revoked; succeeds when trusted in effective `.claude.json` or active `vscode.workspace.isTrusted` on a `file://` workspace folder); spawns `--session-id <uuid>` (not `--resume`); reconciles `permissionMode` and retries without bypass flag on root rejection; keeps fallback `title`/`cwd` through partial JSONL write; emits `lastError` / `session_removed(reason)` (zero fake `seq`) on `onSessionIdMismatch`, crash, or idle release; `dispose()` kills connecting child; fresh-install watcher attaches when `projects/` is created lazily.
   - **Copilot & Agy (`AcpManagedSessionController`):** `createSession` wraps `initialize` → `session/new` → single-owner `afterCreate` (`newResult` parsed once → `earlyUpdates` replayed in wire order → safe/requested config overrides applied) **before** `runtimes` registration (blocking concurrent `ensureRuntime`/`sendMessage` via `creatingSessionIds`) → synchronous-dispatch `startPrompt` (failing immediately with `503` if transport is closed / stdin write throws, never returning `201`); tears down cleanly (`closeSession` + `close`, staying tracked in `connectingClients`) on failure at any stage (`initialize`, `session/new`, `afterCreate`, pre-dispatch `startPrompt`) or `dispose()`; persists driver-owned `lastErrorBySession` across unexpected close on disk-backed sessions (clearing on next turn) and removes fileless ghosts with `session_removed(reason)` without polluting SSE `highestSentSeq`; Agy subagent filter + fileless `listSessions` merge keeps ACP-created sessions and avoids redundant `session/list` spawns; `ensureTail` single-flight deduplication prevents duplicate tailers; Copilot/Agy retain fallback `title`/`cwd` until canonical disk records land; fresh-install watchers attach cleanly.
4. **Frontend Unit Tests (Vitest, `web/src/components/NewChatPane.test.tsx`, `WorkspacePicker.test.tsx`, `SessionSidebar.test.tsx`, `web/src/api.test.ts`):**
   - `ApiError.code` parsing & shared `isAuthOrOriginError` helper across all 6 `App.tsx` error paths: `403 workspace_forbidden` never triggers `checkAuth()` / logout.
   - Fallback ID generator works when `crypto.randomUUID` is undefined (plain-HTTP LAN origin).
   - Sidebar `New chat` enters Draft View; mobile pane visibility & Back focus restore + `draftNavEpochRef` advancement (delayed `201` after Back does not reopen chat); disabled agents show reason; fresh-install restricted state disables Browse/Send with guidance.
   - Agent switching loads config options; model switching recomputes efforts cleanly and clears incompatible efforts; dangerous catalog defaults are sanitized to safe mode and selecting a dangerous mode requires confirmation and is never saved to `localStorage`.
   - Optimistic user bubble stays visible through `turn_status: "running"` and clears only on `user_message`; fast-failure `session_removed(reason)` (before/after `201`) **or** authoritative reconnect `404` removes the dead row from `sessions`, records `removedSessionReasonsRef` (blocking stale `loadInitialData()` resurrection), and restores draft text + displays error; `session.lastError` renders in `TranscriptPane`; in-flight navigation doesn't hijack selection; late `201` doesn't overwrite newer SSE state.

### Live Browser Smoke Verification (Opt-in)

- Launch Extension Development Host on isolated port (`33333`), open `/podium`, click **New chat**, verify workspace picker (desktop popover & narrow mobile viewport), agent switching, model/effort/mode loading, and send a short prompt on Codex, Claude Code, Copilot, and Antigravity — confirming native session files appear on disk, live transcript streams without flicker, and follow-up turns work seamlessly.
