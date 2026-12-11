# Podium Session Fork Design (Busy or Idle Multi-Agent Fork / Takeover), 2026-12-11

> **Status:** Design Approved — 3-Round Council Converged (incorporating all Round 1, Round 2, and Round 3 Review Council findings). Baseline: `v3` (`e1df1b5`, Phases 1–4 + Environment Doctor + Native Rename + Session Config Switching + Multi-Agent New Chat implemented). See [v3 Requirements](v3-requirements.md), [Phase 2 Design](2026-12-09-podium-phase2-design.md), [Phase 3 Design](2026-12-10-podium-phase3-design.md), [Phase 4 Design](2026-12-10-podium-phase4-design.md), and [New Chat Design](2026-12-11-podium-new-chat-design.md).

## Problem & Goals

When a user is away from their desk and opens a session in `/podium`, two workflows are currently blocked:

1. **Busy-session takeover:** A Codex, Claude Code, GitHub Copilot CLI, or Antigravity session is open in an external terminal or Desktop window (`lockState === "busy"`, Composer locked to live watch). The user wants to branch off the conversation right now and continue working remotely without killing their desktop window.
2. **Exploratory branching (idle or active):** On an idle or running session, the user wants to fork the conversation at its current persisted point to explore an alternative direction while leaving the original session untouched.

The `AgentCapabilities.forkSession` flag is already plumbed through `src/agents/types.ts`, `src/server/schemas/podium.ts`, `web/src/types.ts`, and `DoctorModal.tsx` (currently `false`).

### Goals

1. **Fork Any Persisted Session (Busy, Idle, or Running) Across All 4 Agents:**
   - Enable `capabilities.forkSession: true` whenever the agent's local CLI + storage support forking AND the session has non-empty persisted history on disk — **including** when `lockState === "busy"` or `status === "running"`.
   - Never mutate, lock, or interrupt the source session. Any external CLI/Desktop process keeps running uninterrupted.
2. **Zero-Token, Instant Fork (`POST /api/v1/sessions/:id/fork`):**
   - Creates a brand-new native session preserving the source conversation history and returns `201 Created` with `{ session: UnifiedSession, forkedFrom: string }` without burning model tokens or forcing an initial prompt.
   - Automatically selects the forked session in `/podium` (guarded by a navigation epoch so switching away mid-fork never hijacks navigation) so the user can review history, adjust config, and send follow-ups immediately.
3. **Strict Security Boundaries & Safe Permission Enforcement (No Dangerous Inheritance):**
   - **Workspace & `cwd` authorization (identical to New Chat):** Before forking, capture the source `cwd`'s canonical path and directory identity (`AuthorizedCwdIdentity`: `dev`, `ino`) via `resolveLocalRealpath` + `captureDirectoryIdentity`, then authorize it against New Chat's exact route boundary (`allowOutsideWorkspaceAccess`, open VS Code workspaces, or top-50 eligible recent workspaces excluding unsafe roots via `isUnsafeRecentRoot`). Note: reusing the top-50 eligible recent cap is intentional for strict parity with New Chat; deep-linked older outside-workspace sessions require enabling `allowOutsideWorkspaceAccess` or opening the folder in VS Code. Reject missing/non-directory/UNC/cross-OS/symlink-escape paths with `400 invalid_cwd` and outside-workspace paths with `403 workspace_forbidden`. Never fall back to `os.homedir()`. Persist `canonicalCwd` and lossless `cwdIdentity` (`dev`/`ino` strings) onto the child session metadata and reverify `cwdIdentity` immediately before native fork AND on first cold managed spawn (including after host restarts).
   - **Claude workspace trust enforcement:** `ClaudeDriver.forkSession` reuses `createSession`'s exact async trust gate (`(await this.isTrustedWorkspacePathFn?.(canonicalCwd)) || (await isClaudeProjectTrustedInFile((await this.resolveClaudeProfile()).trustFilePath, canonicalCwd))`), rejecting untrusted directories with `403 workspace_forbidden`.
   - **Safe permission mode persisted & enforced across cold resume and host restarts:** Forked sessions **never** inherit `full-access`, `bypassPermissions`, or `on` (Allow All), nor silent Codex `approval_policy: "never"`. Each driver persists its chosen safe mode on the child, surfaces it immediately in `decorateSession`/`buildSessionSnapshot`, persists explicit pre-turn `PATCH /api/v1/sessions/:id/config` `permissionMode` updates on the child (so even restrictive choices survive host restarts), and enforces + verifies `explicit ?? safe` (in wire order) immediately before dispatching the first prompt — even after an extension-host restart or if the source session is later deleted.
   - **Lock-free, symlink-safe cloning (zero native addons):** Never copy lock files (`inuse.*.lock`, `inuse.*.hold`, `.workspace-fork.lock`, `presence/<id>.lock`, `<claudeHome>/sessions/<pid>.json`). Validate canonical storage roots via `realpath`, verify every ancestor component below the storage root is a non-symlink directory, verify `realpath(parentDir)` before and after opening/staging/renaming, open source files with `O_RDONLY | O_NOFOLLOW` + verify `fstat()` `(dev, ino)` matches `lstat` `(dev, ino)` before copying, stage into `O_CREAT | O_EXCL` (`0o600`/`0o700`) temp paths, and clean up + fail closed on any identity mismatch.
   - **Idempotency & uncertain-dispatch retention:** Optional `clientRequestId` (reusing `CLIENT_REQUEST_ID_PATTERN` and `SessionHub`'s generalized idempotency map) coalesces retries, returns `409 idempotency_conflict` on mismatched reuse, and retains known child `sessionId` on uncertain failures (serialized in `503`/`409` error payloads).
4. **Clear, Unobtrusive UX:**
   - **Transcript header button:** Compact **Fork** (`GitFork`, `aria-label="Fork session"`, `data-testid="fork-session-button"`) visible at all breakpoints (icon-only `h-8 w-8` tap target on narrow mobile, outside the `hidden sm:flex` connection badge) whenever `session.capabilities.forkSession === true`.
   - **Contextual busy-lock CTA:** When `lockState === "busy" && !isWaitingInteraction && session.capabilities.forkSession`, show **Fork** (`data-testid="busy-fork-button"`, `aria-label="Fork and take over session"`) alongside **Retry** in the Composer lock bar, carrying over any unsent draft text into the forked session's Composer on success and keeping it intact on failure.
   - **Environment Doctor pill:** `DoctorModal` automatically displays the `Fork` capability pill when drivers advertise `forkSession: true`.

### Non-Goals

- Forking from an arbitrary historical message index / turn midpoint (v3.1+ enhancement; v3.0 forks from the current resumable head).
- Creating a new Git worktree on fork (stays in the source session's authorized `canonicalCwd`).
- Forking cross-OS mounted sessions (`forkSession: false`, watch-only).
- Forking empty/unmaterialized sessions with no non-empty persisted history on disk (`forkSession: false`, `400 unsupported`).

---

## Empirical CLI Verification (Per-Agent Fork Mechanics)

All four CLIs were verified empirically in this environment (Codex `0.175.0`, Claude Code `2.1.3`, Copilot CLI `1.0.124`, Antigravity CLI `1.5.29`):

| Agent                       | Native Mechanism                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Busy / Locked Verification                                                                                                                                                                                                                                    | Disk Materialization & Replay                                                                                                                                                                                                                | Key Empirical Findings                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex**                   | Ephemeral `codex app-server --stdio` JSON-RPC `thread/fork` (`{ threadId, cwd, approvalPolicy: "on-request", sandbox, model? }`) + `thread/name/set` on the same client, then confirmed child exit via `closeAndWait()`.                                                                                                                                                                                                                                                          | **Verified:** While another `codex app-server` holds `thread/resume` writer lock (`thread/resume` fails with `"already has an active writer"`), `thread/fork` succeeds immediately.                                                                           | **Immediate:** Writes new `rollout-*.jsonl` with `session_meta.payload.forked_from_id === sourceId`, full prior turns, and `0` `turn_context` records.                                                                                       | Because `thread/fork` writes `0` `turn_context` records (and can copy a trailing `task_started` from a busy source), Podium persists a tiny scoped sidecar `<codexHome>/.podium-forks/<childId>.json` holding `safePermissionMode`, `baseSize`, `forkedFrom`, and `canonicalCwd` (updated on explicit `PATCH /config` and deleted once turn 1 writes a `turn_context`). |
| **Claude Code**             | Streaming atomic JSONL clone in `<claudeHome>/projects/<projectHash>/` to `<newUuid>.jsonl` (`0o600`), rewriting `sessionId` and `cwd` to `canonicalCwd`, sanitizing `permissionMode` to `"default"`, trimming incomplete trailing line / unresolved trailing `tool_use`, and appending `custom-title` with fork metadata.                                                                                                                                                        | **Verified:** Lock-free read works while `<claudeHome>/sessions/<pid>.json` is held by an active external `claude` process. Cloned `<newUuid>.jsonl` resumes cleanly via `claude -p --resume <newUuid>`.                                                      | **Immediate:** Full cloned transcript renders immediately in Podium with zero tokens.                                                                                                                                                        | Claude's `--resume <id> --fork-session` does not create the new `.jsonl` during `initialize` (only after sending a prompt). Streaming JSONL clone gives zero-token instant fork + full native `--resume` compatibility.                                                                                                                                                 |
| **GitHub Copilot CLI**      | Atomic directory clone under `<copilotHome>/session-state/<newUuid>/` (staged in hidden `.fork-tmp-*` dir): streaming `events.jsonl` rewrite (`session.start.data.sessionId` + mid-turn normalization), allowlisted `workspace.yaml` rewrite (with `cwd: canonicalCwd`, `podium_fork_safe_mode: "off"`, `podium_fork_base_user_turns`, `podium_fork_cwd_dev`/`ino`, `forked_from`), and `O_NOFOLLOW`-safe copy of `checkpoints/`, `files/`, `research/` excluding all lock files. | **Verified:** Copilot ACP `1.0.124` lacks `session/fork` (`-32601`). Cloning `session-state/<id>` without lock files succeeds while an external CLI holds `inuse.<pid>.lock`, and `copilot --acp` `session/load` on `<newUuid>` succeeds and replays history. | **Immediate:** `events.jsonl` + `workspace.yaml` land atomically and render immediately.                                                                                                                                                     | Trimming to the last completed turn (or trimming dangling `tool.execution_start`/`permission.requested` + appending `session.shutdown` when turn 1 has no prior completed turn) guarantees both Podium's UI and `copilot --acp` see an idle, resumable child.                                                                                                           |
| **Antigravity CLI (`agy`)** | Ephemeral `agy acp --stdio` `initialize` (verifying `agentCapabilities.sessionCapabilities.fork`) -> `session/fork` (`{ sessionId, cwd: canonicalCwd, mcpServers: [] }`) -> write `<agyHome>/brain/<newId>/.podium-fork.json` -> best-effort `session/set_config_option("mode", "default")` -> confirmed exit via `closeAndWait()`.                                                                                                                                               | **Verified:** Succeeds while external `flock` holds `~/.gemini/antigravity-cli/presence/<id>.lock`.                                                                                                                                                           | **DB + `brain/<newId>/` immediate; `transcript.jsonl` lazy:** `session/load` replays prior `user_message_chunk` / `agent_message_chunk` turns and the model retains full pre-fork context; `transcript.jsonl` is written on post-fork turns. | Scoped `<agyHome>/brain/<newId>/.podium-fork.json` (auto-deleted by `agy conversations clean --yes <newId>`) cleanly distinguishes Podium forks from internal `.db`-only subagents and preserves `safePermissionMode`, `forkedFrom`, `title`, and `cwd` across restarts and failed first turns.                                                                         |

---

## Architecture & API Contract

### 1. Shared Types (`src/agents/types.ts`, `src/server/schemas/podium.ts`, `web/src/types.ts`)

```ts
export interface ForkSessionInput {
  /** Optional custom title for the forked session (normalized via `normalizeSessionTitle`). */
  title?: string;
  /** Optional client-generated key matching `CLIENT_REQUEST_ID_PATTERN` for 120s idempotency. */
  clientRequestId?: string;
}

export interface ForkSessionResult {
  session: UnifiedSession;
  /** Canonical session ID of the source session (`<agentId>:<nativeId>`). */
  forkedFrom: string;
}
```

- Add `forkedFrom?: string` to `UnifiedSession`, `UnifiedSessionSchema`, and `web/src/types.ts`. Drivers inject `forkedFrom` consistently during `decorateSession` / `buildSessionSnapshot` (Codex from `session_meta.payload.forked_from_id` + sidecar; Claude from reverse-scanning `custom-title` records for `forkedFrom`; Copilot from `workspace.yaml` `forked_from`; Antigravity from `brain/<id>/.podium-fork.json`) so SSE `session_upsert` updates and host restarts preserve `forkedFrom`.
- Add optional `sessionId?: string` to `ErrorResponseSchema` (`src/server/schemas/common.ts` / `podium.ts`) and `toForkSessionErrorResponse` / `ApiError` (`web/src/api.ts`) so `409`/`503` uncertain failures expose the child `sessionId` when already known.

### 2. Driver Interface (`src/agents/driver.ts`)

```ts
export interface DriverForkSessionInput {
  /** Normalized optional title (if omitted, driver derives `<sourceTitle> (fork)`). */
  title?: string;
  /** Verified canonical cwd and inode/device identity from route authorization (required). */
  canonicalCwd: string;
  cwdIdentity: AuthorizedCwdIdentity;
}

/** Optional hook to hydrate a session's cwd from live agent metadata before fork authorization (used by Antigravity). */
hydrateSessionCwd?(nativeId: string): Promise<string | undefined>;

forkSession?(
  nativeId: string,
  input: DriverForkSessionInput,
): Promise<UnifiedSession>;
```

### 3. Capability Semantics (`capabilities.forkSession`)

**Rule:** Never mutate the shared `READ_ONLY_*_CAPABILITIES` constants (`forkSession` stays `false` in `READ_ONLY_*`). Compute `forkSession: canForkBase && hasPersistedHistory` explicitly per branch in every driver's `probe()` and session snapshot/decoration function:

- `canForkBase`:
  - Codex: `cliAvailable && !crossOs` (checking canonical `realpath(codexHome)` for cross-OS mounts as well)
  - Claude: `cliAvailable && !crossOs`
  - Copilot: `cliAvailable && !crossOs`
  - Antigravity: `cliAvailable && !crossOs && homeFlags.supported`
- `hasPersistedHistory` (exact same non-empty predicate used by both capability reporting and fork admission):
  - Codex: non-empty regular rollout exists (`this.idToPath.has(nativeId) || (this.activeTails.get(nativeId)?.lastSize ?? 0) > 0`)
  - Claude: non-empty regular JSONL exists (`this.idToPath.has(nativeId) || (this.activeTails.get(nativeId)?.lastSize ?? 0) > 0`, with `resolveFilePath` enforcing `isNonEmptyRegularFile` matching `indexFileMetadata` so 0-byte files are never cached into `idToPath`)
  - Copilot: non-empty regular `events.jsonl` exists (`Boolean(tail) && tail.lastSize > 0` — add `lastSize: number` to `CopilotSessionTail`, updated in `pollTail`, so a 0-byte `events.jsonl` advertises `forkSession: false`)
  - Antigravity: non-empty `transcript.jsonl` OR valid `conversations/<id>.db` (`size > 0`)
- On every branch where `canForkBase && hasPersistedHistory` — including `lockState === "busy"`, `controlMode === "attached"`, and `status === "running"` — set `capabilities.forkSession = true`. On cross-OS mounts, missing CLI, unsupported custom Agy home, or fileless/0-byte sessions, `capabilities.forkSession = false`.

### 4. REST Endpoint (`src/server/routes/podiumRoutes.ts` & `src/server/schemas/podium.ts`)

`POST /api/v1/sessions/{id}/fork`

- **Auth & Origin:** Inherits `/api/v1/*` Admin API Key / Podium session cookie + Origin middleware.
- **Request Body (`ForkSessionRequestSchema`) & Empty-Body Handling:**
  - Because `@hono/zod-openapi` rejects empty `application/json` bodies inside its generated validator before the handler runs, register a tiny pre-route middleware for `POST /api/v1/sessions/:id/fork` that inspects empty/whitespace bodies (with or without `Content-Type: application/json`) and normalizes them to `{}` with `Content-Type: application/json` before OpenAPI Zod validation executes. Non-empty malformed JSON still fails with `400`.
  - `title`: optional string normalized with `normalizeSessionTitle`, validated `length >= 1 && length <= MAX_SESSION_TITLE_LENGTH`.
  - `clientRequestId`: optional string matching `CLIENT_REQUEST_ID_PATTERN` (`/^[A-Za-z0-9._-]{8,128}$/`).
- **Workspace Authorization (before calling `SessionHub.forkSession`):**
  1. Resolve source session (`hub.getSession(id)`). If not found, return `404 session_not_found`. If `!session.cwd?.trim()`, call `hub.hydrateSessionCwd(id)` (which delegates to `driver.hydrateSessionCwd?.(nativeId)`, e.g. Antigravity's `getAcpListMetadata(true)`).
  2. If `cwd` is still empty, return `400 invalid_cwd` (`"Source session has no valid local working directory to fork"`). Never fall back to `os.homedir()`.
  3. Capture canonical path and `cwdIdentity` (`dev`, `ino`) **before** boundary authorization via `resolveLocalRealpath` + `captureDirectoryIdentity` (matching New Chat `podiumRoutes.ts:1399-1405`), rejecting UNC paths, cross-OS mounts, broken symlinks, and non-directories with `400 invalid_cwd`.
  4. Authorize `canonicalCwd` against New Chat's exact workspace boundary (`allowOutsideWorkspaceAccess === true`, inside an open local VS Code workspace folder, OR in top-50 eligible recent workspaces excluding unsafe roots via `isUnsafeRecentRoot`). Denied directories return `403 workspace_forbidden`.
  5. Pass `{ canonicalCwd, cwdIdentity, title, clientRequestId }` into `hub.forkSession(id, ...)`.
- **Responses (mapped via `toForkSessionErrorResponse` supporting `400 | 403 | 404 | 409 | 500 | 503` and preserving optional `sessionId` on uncertain errors):**
  - `201 Created`: `{ session: UnifiedSession, forkedFrom: string }`
  - `400 Bad Request`: `unsupported` | `invalid_cwd` | validation error
  - `403 Forbidden`: `workspace_forbidden` (outside workspace boundary OR Claude untrusted workspace — never triggers browser logout)
  - `404 Not Found`: `session_not_found`
  - `409 Conflict`: `idempotency_conflict` (includes `sessionId` when known)
  - `500 Internal Server Error`
  - `503 Service Unavailable`: `runtime_unavailable` (includes `sessionId` when uncertain)

### 5. Generalized Idempotency in `SessionHub` (`src/agents/sessionHub.ts`)

Generalize `createIdempotency` into a single bounded `mutationIdempotency` map (512 entries max, 120s TTL, pruned in `pruneExpiredIdempotencyEntries`, marked `removed = true` on `session_removed` in `emitGlobal`, cleared in `dispose`):

- Keyed by `${op}:${clientRequestId}` (`op` is `"create"` or `"fork"`), preventing key collisions across operations while sharing one budget and implementation.
- Fork fingerprint: `JSON.stringify({ op: "fork", sessionId, title: normalizedTitle ?? null })`.
- Coalesces concurrent `in_flight` retries, replays `succeeded` results after verifying `await this.getSession(result.session.id)` exists, and retains `uncertain` failures (including `sessionId` when known) returning `409 idempotency_conflict` on retry with the same key.

---

## Detailed Per-Driver Design, Wire-Order ACP Cold Load, & Safe Permission Persistence

### Shared Prerequisite 1: Confirmed Ephemeral Exit (`closeAndWait`)

Add optional `closeAndWait?(timeoutMs?: number): Promise<boolean>` to `CodexRpcTransport` (`codexAppServerClient.ts`) and `AcpTransport` (`acpClient.ts`), implemented by `StdioChildTransport` and `StdioAcpTransport`:

- Track an `exitPromise` resolved **only** on `child.once("exit")` (or `child.once("close")` when `!child.pid` after a spawn failure — independent of `this.closed` so `close()` never suppresses exit observation, and NEVER resolving `exited = true` merely because a signal delivery emitted `"error"` while the child PID is still alive).
- `closeAndWait(timeoutMs = 2000)` calls `close()` (SIGTERM + stdin end), awaits `exitPromise` raced against `timeoutMs`; if still alive after half the budget, sends `SIGKILL` (or Windows `taskkill /T /F`), and returns `boolean` (`true` iff confirmed exited, `false` on timeout).
- Mock transports fall back cleanly to synchronous `close()` -> `true`.
- **Timeout rule in `CodexDriver.forkSession` and `AgyDriver.forkSession`:** Only return `201` after `closeAndWait()` confirms child exit (`true`). If exit times out while the child may still own the new session, throw `AgentControlError("runtime_unavailable", "Forked session writer did not exit cleanly", { uncertainDispatch: true, sessionId: makeSessionId(agentId, forkedNativeId) })` (`503` with `sessionId`), preventing a `201` followed by an immediate writer-lock race.

### Shared Prerequisite 2: Wire-Order Config Buffering on Cold `AcpClient.loadSession` & `AcpManagedSessionController.spawnAndLoadRuntime`

- In `src/agents/drivers/acpClient.ts`, `loadSession` currently lacks an `onResult` callback and `handleLine` drops ALL `session/update` notifications while `this.loadingSessionId === sessionId`. Add `onResult?: (result: Record<string, unknown>) => void` to `loadSession` (matching `newSession`) and allow config/mode updates (`sessionUpdate === "config_option_update" || sessionUpdate === "current_mode_update" || Array.isArray(update.configOptions) || typeof update.currentModeId === "string"`) through to `onSessionUpdate` during `loadingSessionId`, suppressing only historical message/tool replay chunks.
- In `src/agents/drivers/acpManagedController.ts`, `spawnAndLoadRuntime` currently drops `session/update` notifications until `runtimeRef` is assigned after `afterLoad`. Mirror `createSession`'s exact `configuring` + `preReplyUpdates` / `postReplyUpdates` wire-order buffering in `spawnAndLoadRuntime`:
  - Capture config-bearing `session/update` notifications received before `session/load`'s reply into `preReplyUpdates` and after `session/load`'s reply (while `configuring === true`) into `postReplyUpdates`, pass them to `afterLoad`, and forward any subsequent notifications arriving **during** `afterLoad` (e.g., right after `session/set_config_option`) directly to `onConfigUpdate` in wire receive order.
  - Both `CopilotDriver.afterLoad` and `AgyDriver.afterLoad` verify the final effective `permissionMode` matches the required `explicit ?? safe` mode immediately before returning to `sendMessage`'s `startPrompt` (failing closed with `AgentControlError("unsupported", ...)` if unconfirmed or reverted by a trailing notification).

### Safe Permission Persistence Across Cold Resume, Pre-Turn `PATCH /config`, & Host Restarts

> **Scope of persisted `cwdIdentity` binding:** Persisted `cwdIdentity` (`canonicalPath`, `dev`, `ino`) enforces workspace directory integrity across pre-turn cold launches (including after an extension host restart) until the forked session completes its first native post-fork turn. Once the agent has written native post-fork turn state on disk (`turn_context` for Codex, a post-fork qualifying `user`/`assistant` record for Claude, an additional `user.message` beyond `podium_fork_base_user_turns` for Copilot, or a non-empty `transcript.jsonl` for Antigravity), the fork behaves as a normal native session governed by each driver's standard runtime path checks.

| Driver          | Safe Default on Fork                                                                                                                       | Persisted State & Cold-Resume Enforcement (Even After Host Restart or Deleted Source)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex**       | `"read-only"` if source config or `config.toml` specifies `"read-only"`, else `"workspace-write"` (always `approvalPolicy: "on-request"`). | Persists `<codexHome>/.podium-forks/<forkedNativeId>.json` (`0o600`, validated as untrusted JSON `<= 16 KB` on read) **before** calling `closeAndWait()` with `{ safePermissionMode, explicitPermissionMode?, baseSize, forkedFrom, canonicalCwd, cwdIdentity: { dev, ino }, createdAt }`.<br>- `decorateSession` displays `pendingOverride?.permissionMode ?? sidecar.explicitPermissionMode ?? sidecar.safePermissionMode` while `!hasTurnContext`.<br>- `updateSessionConfig` with explicit `permissionMode` updates `explicitPermissionMode` in the sidecar (preserving user choice across restarts; updating `model` or `effort` alone leaves `safePermissionMode` intact!).<br>- Cold `acquireThreadRuntime` + `sendMessage` resolve effective mode once (`pendingOverride?.permissionMode ?? sidecar.explicitPermissionMode ?? sidecar.safePermissionMode`), reverify `cwdIdentity`, pass `approvalPolicy: "on-request"` + string `sandbox` on `thread/resume`, and encode structured `sandboxPolicy` (`mapPermissionModeToCodexPolicy`) on `turn/start`. Once turn 1 writes a `turn_context` on disk, the sidecar is deleted automatically.                                                                                                                                   |
| **Claude**      | `"default"` (all forks start in `"default"`, never inheriting `bypassPermissions`, `acceptEdits`, `plan`, or `dontAsk`).                   | During JSONL clone, rewrites every record's `permissionMode` field (if present) to `"default"`, rewrites `cwd` to `canonicalCwd`, and appends `{"type":"custom-title","customTitle":...,"sessionId":...,"forkedFrom":"claude:<src>","podiumForkSafeMode":"default","podiumForkCwdIdentity":{"dev":"...","ino":"..."}}`.<br>- `scanClaudeSessionMetadata` reverse-scans `custom-title` records without stopping at a plain rename title until it also discovers `forkedFrom`, `podiumForkSafeMode`, `podiumForkExplicitMode`, and `podiumForkCwdIdentity` (and records `hasPostForkTurn: boolean` = whether any `user` or `assistant` record appears **after** the `podiumForkSafeMode` line), and `renameSession` carries `forkedFrom` forward.<br>- Pre-turn `updateSessionConfig` with explicit `permissionMode` appends a `podium-fork-config` JSONL record carrying `podiumForkExplicitMode` so restrictive choices (e.g., `"plan"`) survive host restarts (`PATCH /config { model }` leaves safe mode intact).<br>- `acquireSessionRuntime` reverifies `podiumForkCwdIdentity` and enforces `effectiveMode = pendingOverride?.permissionMode ?? podiumForkExplicitMode ?? podiumForkSafeMode` + `initRaw.current_permission_mode === effectiveMode` whenever `!hasPostForkTurn`. |
| **Copilot**     | `"off"` (Manual)                                                                                                                           | Allowlisted `workspace.yaml` rewrite writes `cwd: canonicalCwd`, `forked_from: "copilot:<src>"`, `podium_fork_safe_mode: "off"`, `podium_fork_base_user_turns: <count of user.message records>`, `podium_fork_cwd_dev`, and `podium_fork_cwd_ino`.<br>- `parseCopilotWorkspaceYaml` parses `git_root`, `repository`, `host_type`, `branch`, `forked_from`, `podium_fork_safe_mode`, `podium_fork_explicit_mode`, `podium_fork_base_user_turns`, `podium_fork_cwd_dev`, `podium_fork_cwd_ino`.<br>- Pre-turn `updateSessionConfig` with explicit `permissionMode` persists `podium_fork_explicit_mode` into `workspace.yaml` via atomic `O_NOFOLLOW` + optimistic concurrency (while `PATCH /config` changing `model` or `effort` alone leaves `podium_fork_safe_mode` intact and does NOT retire the guard because retirement compares `user.message` turn count against `podium_fork_base_user_turns`, not `events.jsonl` byte size).<br>- `afterLoad` reverifies `cwdIdentity` before spawn and enforces + verifies `effectiveMode = pendingOverride?.permissionMode ?? explicitMode ?? safeMode` (fail-closed, in wire order) while observed `user.message` turns `<= podium_fork_base_user_turns`.                                                                                |
| **Antigravity** | `"default"`                                                                                                                                | Persists `<agyHome>/brain/<forkedNativeId>/.podium-fork.json` (`0o600`, validated as untrusted JSON `<= 16 KB` on read: validates `forkedFrom` syntax, never uses its `cwd` to bypass route auth) with `{ forkedFrom, title, cwd: canonicalCwd, cwdIdentity: { dev, ino }, safePermissionMode: "default", explicitPermissionMode?, createdAt }`.<br>- `updateSessionConfig` with explicit `permissionMode` updates `explicitPermissionMode` in the marker.<br>- `afterLoad` reverifies `cwdIdentity` before spawn and enforces + verifies `effectiveMode = pendingOverride?.permissionMode ?? forkMarker.explicitPermissionMode ?? forkMarker.safePermissionMode` (fail-closed, in wire order) whenever `!hasDiskTranscript`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### 1. `CodexDriver.forkSession` (`src/agents/drivers/codexDriver.ts`)

- Guard `!this.disposed`, `isSafeNativeId(nativeId)`, canonical cross-OS check (`resolveLocalRealpath(this.getCodexHome())` + `isCrossOsMount`), `ensureCliAvailable()`.
- Reverify `input.canonicalCwd` against `input.cwdIdentity` via `verifyAuthorizedDirectoryIdentity` immediately before spawning.
- Resolve and validate source rollout via `this.resolveFilePath(nativeId)` (non-empty regular non-symlink file inside canonical `this.getSessionsRoot()`). If absent, throw `AgentControlError("unsupported", "Session has no persisted rollout on disk yet")`.
- Compute `safeSandbox`: `"read-only"` if source `config.permissionMode === "read-only"` or `config.toml` has `sandbox_mode = "read-only"`, else `"workspace-write"` (always tightening `approvalPolicy` to `"on-request"`).
- Spawn ephemeral `CodexAppServerClient` (`codex app-server --stdio`, `CODEX_HOME = this.getCodexHome()`, tracked in `this.ephemeralClients`, never touching shared daemon or `this.runtimes`).
- Call `initialize` -> `initialized` -> `thread/fork` (`{ threadId: nativeId, cwd: input.canonicalCwd, approvalPolicy: "on-request", sandbox: safeSandbox, ...(sourceModel ? { model: sourceModel } : {}) }`). Post-write timeout/transport close throws `AgentControlError("runtime_unavailable", ..., { uncertainDispatch: true })`.
- Validate `forkedNativeId` (`isSafeNativeId` and `!== nativeId`).
- **Validate `forkedPath` (directory + file):** Validate `path.dirname(forkedPath)` with `resolveLocalRealpath` + `isWithinRoot(canonicalSessionsRoot, canonicalParentDir)`, open `forkedPath` with `O_RDONLY | O_NOFOLLOW` + verify `fstat().isFile() && size > 0`, and verify line 1 `session_meta.payload.id === forkedNativeId`. Capture `baseSize = fstat().size`.
- Derive `forkedTitle = input.title ?? truncateTitle(`${sourceTitle} (fork)`)`. Call `await client.request("thread/name/set", { threadId: forkedNativeId, name: forkedTitle })` on the same ephemeral client (best-effort catch with debug log; always set `this.runtimeTitleOverrides.set(forkedNativeId, forkedTitle)`).
- Persist `<codexHome>/.podium-forks/<forkedNativeId>.json` **BEFORE** calling `closeAndWait()` (including `safePermissionMode`, `baseSize`, `forkedFrom`, `canonicalCwd`, lossless `cwdIdentity`, and pruning stale entries whose rollout already has `turn_context` or no longer exists), so even if `closeAndWait()` times out (`503` uncertain), the discoverable child on disk never lacks its safe-mode sidecar.
- Call `const exited = await client.closeAndWait(2000)`. If `!exited`, throw `AgentControlError("runtime_unavailable", "Codex fork helper did not release writer lock in time", { uncertainDispatch: true, sessionId: makeSessionId("codex", forkedNativeId) })`.
- Queue optional non-permission initial overrides (`model`/`effort`) in `this.pendingConfigOverrides` while letting the persisted sidecar (`explicitPermissionMode ?? safePermissionMode`) remain the single durable authority for permission mode until turn 1 writes `turn_context`.
- **Idle status guarantee for busy Codex forks:** In `scanRolloutMetadata` / `indexFileMetadata` / `CodexRolloutNormalizer`, track `hasTurnContext: boolean` and `forkedFromId?: string`. When a rollout matches its sidecar's `baseSize` (`stat.size <= sidecar.baseSize`, i.e., no post-fork turn has been written on the child yet) and no live runtime exists for `forkedNativeId`, force inferred status to `"idle"` (never `"running"` from a copied `task_started` record!). This ensures `201` and subsequent `GET /sessions/:id` immediately report `status: "idle"` with `configureSession: true`.
- Refresh `session_index.jsonl`, index `forkedPath`, emit `session_upsert`, and return.

### 2. `ClaudeDriver.forkSession` (`src/agents/drivers/claudeDriver.ts`)

- Guard `!this.disposed`, `isSafeNativeId(nativeId)`, canonical cross-OS check on `this.getClaudeHome()`, `ensureCliAvailable()`.
- Reverify `input.canonicalCwd` against `input.cwdIdentity` via `verifyAuthorizedDirectoryIdentity`.
- Enforce Claude workspace trust reusing `createSession`'s exact async profile helper: `const profile = await this.resolveClaudeProfile();` -> require `(await this.isTrustedWorkspacePathFn?.(input.canonicalCwd)) || (await isClaudeProjectTrustedInFile(profile.trustFilePath, input.canonicalCwd))`; if untrusted, throw `AgentControlError("workspace_forbidden", CLAUDE_TRUST_REQUIRED_MESSAGE)`.
- Resolve `sourcePath = await this.resolveFilePath(nativeId)`. Validate canonical `projectsRoot = await fsPromises.realpath(this.getProjectsRoot())`, verify every path segment from `projectsRoot` down to `projectDir` via `lstat` (no symlinks), verify `realpath(projectDir)` stays inside `projectsRoot`, and record `projectDirStat = (dev, ino)`.
- `lstat(sourcePath)` -> verify non-symlink regular file -> open with `O_RDONLY | O_NOFOLLOW` -> verify `fstat()` `(dev, ino)` matches `lstat` `(dev, ino)` and `0 < size <= 128 MiB`.
- Generate `forkedNativeId = randomUUID()` and open staging file `<projectDir>/.fork-${forkedNativeId}.${process.pid}.tmp` with `O_CREAT | O_EXCL | O_WRONLY` (`0o600`).
- **Streaming line-by-line clone (snapshot prefix up to `fstat().size`):**
  - Drop only an incomplete trailing line at the snapshot byte boundary; reject any corrupt interior line with `400 unsupported`.
  - Skip `custom-title` and `agent-name` records.
  - Rewrite `obj.sessionId = forkedNativeId` (when string), `obj.cwd = input.canonicalCwd` (when string), and `obj.permissionMode = "default"` (when string).
  - **Resumable busy cutoff:** Track unresolved `assistant` `tool_use` IDs vs subsequent `user` `tool_result` IDs; if the cloned prefix ends with an unresolved `tool_use` turn, truncate back to the last complete resumable boundary before that dangling `tool_use` turn. Require at least 1 valid message record (otherwise `400 unsupported`).
  - Append `{"type":"custom-title","customTitle":...,"sessionId":...,"forkedFrom":"claude:<nativeId>","podiumForkSafeMode":"default","podiumForkCwdIdentity":{"dev":"...","ino":"..."}}\n`.
- Reverify `realpath(projectDir)` and `projectDir` `(dev, ino)` match `projectDirStat` (failing closed + unlinking `tmpPath` on mismatch), `chmod(0o600)` on POSIX, and atomically `rename(tmpPath, targetPath)`.
- Clear `this.projectDirCache.delete(projectDir)`, attach `this.ensureDirWatched(projectDir)` if `this.watching`, queue `this.pendingConfigOverrides.set(forkedNativeId, { permissionMode: "default" })`, index `targetPath`, emit `session_upsert`, and return.

### 3. `CopilotDriver.forkSession` (`src/agents/drivers/copilotDriver.ts`)

- Guard `!this.disposed`, `isSafeNativeId(nativeId)`, canonical cross-OS check on `this.getCopilotHome()`, `isCliAvailableCached()`.
- Reverify `input.canonicalCwd` against `input.cwdIdentity`.
- Validate canonical `copilotHome` -> `session-state` -> `sourceDir` (verifying every path segment is a non-symlink directory, recording `sessionStateStat = (dev, ino)`).
- `lstat(sourceDir/events.jsonl)` -> open with `O_RDONLY | O_NOFOLLOW` -> verify `fstat()` `(dev, ino)` matches `lstat`, `0 < size <= 128 MiB`.
- Stage into `<sessionStateDir>/.fork-tmp-${forkedNativeId}-${process.pid}` (`mode: 0o700`, recursive cleanup on error):
  1. **Streaming `events.jsonl` clone (snapshot up to `fstat().size`):**
     - Drop only incomplete trailing line; reject corrupt interior lines (`400 unsupported`).
     - Rewrite `obj.data.sessionId = forkedNativeId` on `session.start` records matching `nativeId`.
     - **Deterministic mid-turn busy normalization:**
       - If the prefix ends with an open turn (`assistant.turn_start` without `assistant.turn_end`/`session.shutdown`) or dangling `tool.execution_start` / `permission.requested`:
         - If at least one completed turn (`assistant.turn_end`) exists in the prefix, trim cleanly back to that last `assistant.turn_end`.
         - Otherwise (turn 1 still in progress), trim any dangling `tool.execution_start` / `permission.requested` tail records and append a clean `session.shutdown` record.
     - Write via `O_CREAT | O_EXCL | O_WRONLY` (`0o600`) and record `podiumForkBaseUserTurns` (count of `user.message` records written to the cloned `events.jsonl`).
  2. **Allowlisted `workspace.yaml` rewrite:**
     - Read source `workspace.yaml` via `O_RDONLY | O_NOFOLLOW` + `(dev, ino)` check if present; extract ONLY allowlisted safe keys (`git_root`, `repository`, `host_type`, `branch`, `client_name`, `last_client_name`), and write a fresh YAML containing `id: <forkedNativeId>`, `cwd: <input.canonicalCwd>`, allowlisted keys, `name: JSON.stringify(forkedTitle)`, `user_named: true`, `summary_count: 0`, `fork_count: 0`, `created_at: nowIso`, `updated_at: nowIso`, `forked_from: "copilot:<nativeId>"`, `podium_fork_safe_mode: "off"`, `podium_fork_base_user_turns: <podiumForkBaseUserTurns>`, `podium_fork_cwd_dev: "<dev>"`, `podium_fork_cwd_ino: "<ino>"`.
  3. **Safe auxiliary directory clone (`checkpoints/`, `files/`, `research/`):**
     - Walk each existing non-symlink subdir verifying `realpath` stays inside `sourceDir` and `(dev, ino)` matches before listing; copy only regular non-symlink files via `O_RDONLY | O_NOFOLLOW` + `(dev, ino)` check into `O_CREAT | O_EXCL | O_WRONLY` (`0o600`).
     - Skip lock files (`inuse.*.lock`, `inuse.*.hold`, `.workspace-fork.lock`) and any symlinks/FIFOs/sockets.
     - Enforce bounds: **32 MiB** total auxiliary bytes, max depth **8**, max **500** entries (failing cleanly with `400 unsupported` if exceeded).
- Reverify `realpath(sessionStateDir)` and `session-state` `(dev, ino)` match `sessionStateStat` and verify `targetDir` does not exist before `fsPromises.rename(stageDir, targetDir)`.
- Queue `this.pendingConfigOverrides.set(forkedNativeId, { permissionMode: "off" })`, build snapshot via `buildSessionSnapshot(forkedNativeId)`, emit `session_upsert`, and return.

### 4. `AgyDriver.forkSession` (`src/agents/drivers/agyDriver.ts`) & `AcpClient.forkSession` (`src/agents/drivers/acpClient.ts`)

- **`AcpClient.forkSession`:** Uses `this.sendRequest("session/fork", { sessionId, cwd, mcpServers: params.mcpServers ?? [] }, this.controlTimeoutMs)` and adds `closeAndWait(timeoutMs = 2000): Promise<boolean>`.
- **`AgyDriver.forkSession`:**
  - Add `private readonly forkClients = new Set<AcpClient>()` closed & cleared in `dispose()`.
  - Guard `!this.disposed`, `isSafeNativeId(nativeId)`, canonical cross-OS check, `homeFlags.supported`, `isCliAvailableCached()`.
  - Reverify `input.canonicalCwd` against `input.cwdIdentity`.
  - Spawn ephemeral `AcpClient` (tracked in `this.forkClients`):
    1. `const initRes = await client.initialize()`: verify `asRecord(asRecord(initRes.agentCapabilities)?.sessionCapabilities)?.fork !== undefined` (else `400 unsupported`).
    2. `const forkRes = await client.forkSession({ sessionId: nativeId, cwd: input.canonicalCwd, mcpServers: [] })`. Translate `-32601` to `400 unsupported`; post-write timeout/transport close throws `AgentControlError("runtime_unavailable", ..., { uncertainDispatch: true })`.
    3. Validate `forkedNativeId` (`isSafeNativeId` and `!== nativeId`).
    4. **Persist marker FIRST:** Validate `<agyHome>/brain/<forkedNativeId>` is a non-symlink directory inside canonical `<agyHome>/brain`, then atomically write `.podium-fork.json` (`O_CREAT | O_EXCL`, `0o600`) with `{ forkedFrom: "antigravity:<nativeId>", title: forkedTitle, cwd: input.canonicalCwd, cwdIdentity: { dev: String(input.cwdIdentity.dev), ino: String(input.cwdIdentity.ino) }, safePermissionMode: "default", createdAt: nowIso }`. If writing the marker fails, throw `AgentControlError("runtime_unavailable", ..., { uncertainDispatch: true, sessionId: makeSessionId("antigravity", forkedNativeId) })`.
    5. **Best-effort immediate safe mode:** If `parseAcpLoadConfigState(forkRes, { permissionConfigId: "mode" }).current?.permissionMode !== "default"`, attempt `await client.setConfigOption({ sessionId: forkedNativeId, configId: "mode", value: "default" })`; on failure, log at `debug` level and continue (since `.podium-fork.json` + `pendingConfigOverrides` guarantee fail-closed enforcement in `afterLoad` before any prompt).
    6. **Confirmed exit:** `const exited = await client.closeAndWait(2000)`. If `!exited`, throw `AgentControlError("runtime_unavailable", "Antigravity fork helper did not exit cleanly", { uncertainDispatch: true, sessionId: makeSessionId("antigravity", forkedNativeId) })`.
  - **Pre-transcript Antigravity lifecycle hooks (`agyDriver.ts`):**
    - `readForkMarker(nativeId)`: reads `brain/<id>/.podium-fork.json` via `O_NOFOLLOW`, max 16 KB, validates `forkedFrom` against `/^antigravity:[A-Za-z0-9._-]+$/` and `safePermissionMode` against `AGY_VALID_MODES`, never trusting its `cwd` to bypass route authorization.
    - `hasForkMarkerWithDb(nativeId)`: returns `true` iff valid `.podium-fork.json` AND non-empty regular `conversations/<id>.db` both exist (cleanly separating Podium forks from internal `.db`-only subagents).
    - `discoverBrainSessions()`: also admits `brain/<id>/` directories matching `hasForkMarkerWithDb(id)` when `transcript.jsonl` does not exist yet (using marker/DB `mtimeMs`).
    - `buildSessionSnapshot()`: permits `!tail && hasForkMarkerWithDb(nativeId)`, uses title precedence `annotationTitle || acpMeta?.title || histMeta?.display || tail?.normalizer.firstUserText || forkMarker.title`, preserves `forkedFrom`, and surfaces safe `permissionMode: forkMarker.explicitPermissionMode ?? forkMarker.safePermissionMode` while `!tail`.
    - `onPromptError` AND `handlePostRuntimeClose`: check `hasDiskTranscript(nativeId) || hasForkMarkerWithDb(nativeId)` so a failed turn 1 never deletes or emits `session_removed` on a persisted Antigravity fork.
    - `afterLoad`: reverifies `cwdIdentity` (from marker) before spawn and enforces + verifies `effectiveMode = pendingOverride?.permissionMode ?? forkMarker.explicitPermissionMode ?? forkMarker.safePermissionMode` (fail-closed, in wire order) whenever `!hasDiskTranscript`.
  - Queue `this.pendingConfigOverrides.set(forkedNativeId, { permissionMode: "default" })`, invalidate `this.acpListCache`, build snapshot, emit `session_upsert`, and return.

---

## Frontend UX & Replay Authority (`web/src/`)

### 1. Authoritative Replay Status Gating (`src/server/routes/podiumRoutes.ts` & `web/src/App.tsx:685-693`)

In `podiumRoutes.ts`'s `GET /api/v1/sessions/:id/events?stream=1` handler, emit a `replay_complete` SSE frame (`event: replay_complete\ndata: {"sessionId":"...","headSeq":N}\n\n`) right after draining the initial snapshot events (before flushing live buffered events). In `web/src/App.tsx`'s session SSE subscription, track `replayComplete` (initially `false`): ignore `turn_status` events until `replay_complete` is received, and after `replay_complete`, mutate session status **only** when `s.controlMode === "discovered" && s.lockState === "busy"`. Managed sessions already rely on authoritative `session_upsert`; unlocked `discovered` sessions (including freshly forked sessions whose cloned history ends in a recorded turn) can never flip `idle` -> `running` from replayed history, while live busy external sessions still update cleanly.

### 2. API Client (`web/src/api.ts`)

Add `forkSession(sessionId: string, input?: ForkSessionInput): Promise<ForkSessionResult>` calling `POST /api/v1/sessions/${encodeURIComponent(sessionId)}/fork` and reusing `generateClientRequestId()`. Preserve optional `sessionId` on `ApiError` when returned by `409`/`503`.

### 3. Shared In-Flight Guard, Navigation Epoch, & Draft Carry-Over (`web/src/App.tsx`)

- Maintain a single `forkingSessionId: string | null` and `pendingForkRef` (`{ sourceSessionId, clientRequestId }`) shared by both the header **Fork** button and the busy Composer **Fork** CTA. Clicking either prevents duplicate concurrent forks and reuses `clientRequestId` after a lost response (clearing on success or source switch).
- Capture `navEpoch` before `await api.forkSession(...)`:
  - On `201`: record `result.session.id` in `createdSessionIdsRef.current` and upsert `result.session` into `sessions` (so stale `loadInitialData` cannot clobber it).
  - Only auto-select `result.session.id`, clear `isCreatingChat` / `optimisticUserMessage`, clear the source draft, and populate one-shot `pendingComposerDraft = { sessionId: result.session.id, text: carryDraft }` if the user is **still** viewing `sourceSessionId` (`navEpoch` unchanged).
- On error: check `isAuthOrOriginError(err)` (so `403 workspace_forbidden` never logs out), keep source draft intact, and display inline error banner.

### 4. Header **Fork** Button & Empty-State Banner (`web/src/components/TranscriptPane.tsx`)

- Render a compact **Fork** button (`<GitFork className="h-3.5 w-3.5" />` + `"Fork"` on `sm:+`, icon-only `h-8 w-8` tap target on narrow mobile) in a top-right `flex shrink-0 items-center gap-1.5` container visible at **all** breakpoints (sibling to, not inside, the `hidden sm:flex` connection badge) whenever `session.capabilities.forkSession && onForkSession`.
- Attributes: `aria-label="Fork session"`, `title="Fork conversation into a new independent session"`, `data-testid="fork-session-button"`, disabled while `forking === true`.
- When `session.forkedFrom` is set and `blocks.length === 0` (Antigravity pre-first-turn state), show `"Forked conversation ready — prior context is preserved in memory. Send a message below to continue."`.

### 5. Busy-Lock **Fork** CTA & One-Shot Draft Pre-fill (`web/src/components/Composer.tsx`)

- When `isBusyLocked && !isWaitingInteraction && session.capabilities.forkSession && onForkSession`, render **Fork** (`data-testid="busy-fork-button"`, `aria-label="Fork and take over session"`) alongside **Retry**, passing `draft.trim() ? draft : undefined` as `carryDraft`.
- Accept `initialDraft?: string` + `onInitialDraftConsumed?: () => void` on `Composer` so `<Composer key={session.id}>` initializes `draft` cleanly on mount and clears `pendingComposerDraft`.

---

## Testing, Docs, & E2E Plan

### 1. Unit & Route Tests

- **Driver Fork Suite** (`src/test/agents/forkSession.test.ts`):
  - Table-driven `capabilities.forkSession` matrix across all 4 drivers: `available`, `busy`, `running`, `cross-OS`, `CLI-missing`, `fileless` / 0-byte, and Antigravity unsupported custom home.
  - **Codex:** Mock `CodexAppServerClient` verifying `thread/fork` + `thread/name/set` + confirmed `closeAndWait()`, busy source ending in `task_started` still returns `status: "idle"` and `configureSession: true` on `201` and subsequent `GET`, `danger-full-access` sanitized to `workspace-write`, `read-only` preserved, `forkedPath` parent dir + `O_NOFOLLOW` + `session_meta.id` verification, immediate follow-up works without sleep, timeout on `closeAndWait()` returns uncertain `503` with `sessionId`, and fresh `CodexDriver` restart with deleted source AND pre-turn `PATCH /config` both recover the persisted mode on `thread/resume` + `turn/start`.
  - **Claude:** `O_NOFOLLOW` + `(dev, ino)` streaming clone, `sessionId` + `canonicalCwd` rewrite, all non-`default` `permissionMode` sanitized to `"default"`, trailing partial line dropped while corrupt middle line rejected (`400`), trailing unresolved `tool_use` truncated to resumable boundary, works while external PID lock exists, symlink/ancestor-symlink rejected, untrusted workspace rejected with `403 workspace_forbidden` via `resolveClaudeProfile().trustFilePath`, rename before turn 1 preserves `forkedFrom` + `podiumForkSafeMode`, and fresh `ClaudeDriver` restart + `PATCH /config { model }` still enforces `--permission-mode default`.
  - **Copilot:** `O_NOFOLLOW` + `(dev, ino)` atomic clone, allowlisted `workspace.yaml` rewrite (`cwd: canonicalCwd`, `podium_fork_safe_mode: "off"`, `podium_fork_base_user_turns`), `events.jsonl` `sessionId` rewrite + deterministic mid-turn trim/shutdown normalization, `checkpoints/` copied while lock files & symlinks strictly excluded, 32 MiB budget enforcement, works while external `inuse.<pid>.lock` is alive, 0-byte `events.jsonl` advertises `forkSession: false`, and fresh `CopilotDriver` restart enforces wire-order verified `allow_all = "off"` on `afterLoad` (including rejecting a trailing `session/update` that reverts `allow_all` to `"on"`).
  - **Antigravity:** Mock `AcpTransport` verifying `AcpClient.forkSession` (`sendRequest` + `mcpServers: []`), negotiated `sessionCapabilities.fork` check, `.podium-fork.json` written before `setConfigOption` (non-fatal setter error, uncertain error on marker write failure or `closeAndWait()` timeout), `.podium-fork.json` untrusted-input validation, surviving host restart + failed first turn without leaking internal `.db`-only subagents in the same fixture, works while presence lock active, rejects empty `cwd` (never falls back to `os.homedir()`), and wire-order `afterLoad` verification.
- **SessionHub & Route Tests** (`src/test/agents/sessionHub.test.ts`, `src/test/server/podiumControlRoutes.test.ts`):
  - `POST /api/v1/sessions/:id/fork` returns `201 { session, forkedFrom }` for both `{}` and empty body (`Content-Length: 0`, with or without `Content-Type: application/json`).
  - Mounted route auth checks: Admin API Key (`401`/`403`), same-origin cookie success, foreign-origin rejection.
  - `403 workspace_forbidden` on outside-workspace or untrusted Claude `cwd` (verifying `403`, never `500`, and preserving browser auth).
  - Generalized `mutationIdempotency` deduplication, `409 idempotency_conflict` on mismatched reuse, and uncertain `503` returning known `sessionId`.
- **Frontend Vitest Tests** (`web/src/components/TranscriptPane.test.tsx`, `web/src/components/Composer.test.tsx`):
  - Header **Fork** button gating, mobile visibility outside `hidden sm:flex`, loading state, inline error without logout, Antigravity `forkedFrom` empty-state banner.
  - Busy Composer **Fork** CTA alongside **Retry**, draft carry-over on success & retention on failure.
  - Replayed `turn_status: running` on an unlocked `discovered` fork does not disable Composer; live `turn_status` on a `busy` session still updates.

### 2. Documentation & Changeset

- Add `.changeset/podium-session-fork.md` (`minor`).
- Update `README.md` Podium capabilities section and `docs/README.md` index.

### 3. Expansion of `.agents/skills/podium-e2e/SKILL.md`

Add a **Session Fork (Busy Takeover & Idle Branching)** subsection in Step 10 (plus Doctor `Fork` pill, Step 5.4 cleanup, and Step 5.5 summary table):

1. **Busy-session Fork & Takeover (source uninterrupted, verified across active lock mechanisms):**
   - **Codex active-writer busy fork:** Hold a recorded `<tmpCodexHome>` session open with a private external `codex app-server --stdio` (`thread/resume`) so Podium displays **Busy · live watch** + `[data-testid="busy-fork-button"]`. Click **Fork**, verify `POST /api/v1/sessions/<encodedId>/fork` returns `201 { session, forkedFrom }`, Podium switches to the unlocked fork (`lockState: "available"`, `status: "idle"`, safe permission mode, immediate rename & config editing work with no lingering writer lock), the external writer process is still alive and the source remains `lockState: "busy"`, a second SSE observer receives `session_upsert`, and follow-ups on the fork succeed (`200`) recalling pre-fork context without disturbing the source branch.
   - **Claude & Copilot active-lock busy fork:** Hold an isolated `<tmpClaudeHome>` session (live PID record) and `<tmpCopilotHome>` session (live `inuse.<pid>.lock`), click `[data-testid="busy-fork-button"]`, verify `201`, safe permission mode (`default` / `off`), cloned history renders immediately, source remains locked/uninterrupted, and a follow-up succeeds recalling prior context.
2. **Idle-session Fork across all 4 agents + Antigravity context preservation:**
   - Click `[data-testid="fork-session-button"]` on idle Codex, Claude, Copilot, and retained `<newAgyProbeId>` sessions (including verifying dangerous mode is sanitized to safe mode on the fork); confirm `201`, SSE delivery, and follow-up context recall.
   - Record `<forkedAgyProbeId>` and delete it in Step 5.4 via `agy conversations clean --yes <forkedAgyProbeId>` (Codex/Claude/Copilot forks live under isolated temp homes and are cleaned up with the temp dirs).
3. **Idempotency & Security Boundary checks:**
   - Verify repeated `POST /api/v1/sessions/<encodedId>/fork` with the same `clientRequestId` returns the same forked session ID (`201`), and reusing that `clientRequestId` with a different `title` returns `409 idempotency_conflict`.
   - Verify forking an untrusted Claude directory returns `403 workspace_forbidden` inline without logging the browser out.
4. **Doctor pill:** Confirm Environment Doctor shows the `Fork` capability pill on eligible agents.
