# Podium Phase 3 Design (Claude Code Integration), 2026-12-10

> **Status:** Implemented on `v3` (Phase 3a). Baseline: `v3` (`0acb935`, Phase 2 Codex Interactive Control implemented). See [v3 Requirements](v3-requirements.md), [Phase 1 Design](2026-12-09-podium-phase1-design.md), and [Phase 2 Design](2026-12-09-podium-phase2-design.md).

## Problem & Phase 3 Split

Phases 1–2 established the multi-agent `SessionHub`, `AgentDriver` contract, REST + cursorless SSE control layer, and `/podium` SPA for Codex. Phase 3 brings **Claude Code** into the exact same UI and API.

Because Claude Code's runtime differs fundamentally from Codex (no shared multi-client daemon socket; separate session-PID registry + bidirectional SDK `stream-json` stdio protocol + optional global `~/.claude/settings.json` HTTP hooks), Phase 3 is split into two milestones:

- **Phase 3a (this design — non-invasive, zero edits to user's `~/.claude/settings.json`):**
  1. **Live Watch (`discovered`)**: Bounded discovery, incremental JSONL tailing (`~/.claude/projects/<project>/<sessionId>.jsonl`), semantic tool classification & Turn Work Log rendering, and active external-session detection (`~/.claude/sessions/<pid>.json`).
  2. **Managed Interactive Control (`managed`)**: Lazy per-session `claude -p --resume <id> --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` child process supporting follow-up messages, `interrupt` control requests, and inline approval / `AskUserQuestion` cards — with conflict protection against active external Claude CLI/Desktop sessions and automatic idle release.
- **[Phase 3b](2026-12-10-podium-phase3b-design.md) implemented opt-in remote approvals for external Claude CLI and Desktop sessions.**
  - The local `PermissionRequest` hook surfaces permission prompts and questions in Podium when Away Mode is active.

Non-goals for Phase 3a (matching Phase 2 boundaries):

- **No New Chat / session creation** and **no Fork & Takeover (`--fork-session`)**.
- **No automatic edits to `~/.claude/settings.json` or repo `.claude/settings*.json`** (deferred to Phase 3b).
- **No native C++ addons** (`node-pty`, `sqlite3`) and no binary hijacking.

## Empirically Verified Claude Code Runtime Reality (`claude 2.1.333`)

Verified directly against local `claude 2.1.333` and real transcripts under `~/.claude/`:

1. **Session storage layout (`<claudeHome>/projects/<encoded-project>/<sessionId>.jsonl`):**
   - `<claudeHome>` defaults to `process.env.CLAUDE_CONFIG_DIR || ~/.claude`, overridable via new VS Code setting `agent-maestro.claudeHome`.
   - Each project folder holds top-level `<uuid>.jsonl` session transcripts plus subdirectories (`<uuid>/subagents/`, `<uuid>/tool-results/`, `memory/`). Only top-level `*.jsonl` files directly inside each project folder are main sessions.
   - Real transcripts can be large (up to ~11 MB / 5,600+ lines) because of high-volume non-display records (`api-request`, `api-request-blob`, `api-request-shape`, `file-history-snapshot`, `file-history-delta`, `atis-latch`, `tools-used`, `cost-state`, `attachment`, `queue-operation`). Once those are skipped during normalization, the resulting `UnifiedEvent[]` stays compact (matching Phase 1's full-transcript load model on first view).
   - Displayable records:
     - `type: "user"` (excluding `isMeta: true`, `isCompactSummary: true`, `isSidechain: true`, and `<local-command-*>` / `<command-*>` wrapper strings):
       - Synthetic interruption markers (`[Request interrupted by user]` / `[Request interrupted by user for tool use]`) → emit `turn_status` (`status: "idle"`) rather than rendering as a user chat bubble.
       - Other string or `text` blocks → `user_message`.
       - `tool_result` blocks (`tool_use_id`, `content`, `is_error`) → `tool_result` (matching `tool_use.id`).
     - `type: "assistant"` (excluding `isSidechain: true`):
       - One Anthropic `message.id` is emitted across **multiple JSONL lines** (one content block per line: e.g., `thinking`, `text`, `tool_use`), and intermediate lines may have `stop_reason: null`.
       - `thinking` block → `assistant_thinking`.
       - `tool_use` block (`id`, `name`, `input`) → `tool_call` with semantic `ToolKind` (`Bash` → `command`, `Read` → `file_read`, `Edit`/`Write`/`NotebookEdit` → `file_edit`, `Grep`/`Glob`/`ToolSearch` → `search`, `WebSearch`/`WebFetch` → `web`, `Agent`/`Task*` → `subagent`, `mcp__*` → `mcp`, else `other`).
       - `text` block → `assistant_text`: set `phase: "final"` only when `message.stop_reason === "end_turn"`, `phase: "commentary"` when `message.stop_reason === "tool_use"`, and leave `phase` omitted (`undefined`) when `stop_reason` is `null`/other so `TranscriptItem.tsx`'s existing untagged-commentary pre-scan promotes text followed by `tool_call` / `assistant_thinking` into the Work Log while leaving trailing replies as final answers.
     - `type: "system"` with `subtype: "turn_duration"` signals turn completion (`idle`).
     - Session metadata: `cwd` and `entrypoint` (`cli` / `sdk-cli` / `claude-desktop`, etc.) appear on the first `user`/`assistant` record (not line 0, which starts with `mode` / `permission-mode`); `custom-title` overrides the title when present, otherwise the first real user prompt is truncated.
2. **No OS writer lock — active-session conflict guard via `<claudeHome>/sessions/<pid>.json`:**
   - Unlike Codex's exclusive `thread-writer-locks/<id>.lock`, empirical testing confirmed that Claude Code **does not reject** a second `claude -p --resume <id>` while another process holds the same session open — both processes append interleaved turns to the same JSONL.
   - Every live Claude Code process registers `<claudeHome>/sessions/<pid>.json` containing `{ pid, sessionId, cwd, startedAt, status, entrypoint, pidDomain }` and removes the file on clean exit. Empirically verified `status` transitions: `"busy"` while a turn is running, `"idle"` once `result` completes. `pidDomain` carries an OS prefix such as `"linux:..."`.
   - **AM-owned child tracking (Windows `.cmd` safe):** When spawning via `cmd.exe /d /s /c` on Windows, `child.pid` is `cmd.exe`'s PID, not Claude's real PID. AM therefore tracks owned PIDs using **both** `child.pid` and the real `pid` reported by Claude in `initialize` (`control_response.response.response.pid`, empirically verified on `claude 2.1.333`), falling back to matching `{ sessionId, startedAt >= spawnTimeMs - 2000 }` if `initialize` omits `pid`.
   - **Cross-OS mount safety (WSL):** On Linux (`process.platform === "linux"`), if resolved `claudeHome` lies on a WSL Windows mount (`/mnt/<drive>/...`), Linux `process.kill(pid, 0)` cannot probe Windows PIDs. In that case `ClaudeDriver` degrades the entire driver to **watch-only** (`sendMessage: false`, warning in `probe().warnings`, `sendMessage` throws `400 unsupported`). Additionally, when scanning `sessions/<pid>.json`, if `entry.pidDomain` starts with a different OS prefix than `process.platform`, treat that entry conservatively as busy.
   - **Conflict guard:** Before spawning a managed `claude --resume <id>`, AM scans `<claudeHome>/sessions/*.json` for any entry matching `sessionId` whose `pid` is **not** an AM-owned PID and is alive (`process.kill(pid, 0)` succeeds; `EPERM` treated as alive, `ESRCH` treated as stale; cross-OS `pidDomain` treated as busy). If an external live process owns the session:
     - Refuse to spawn; mark `lockState: "busy"`, `lockReason: "Open in another Claude Code window — live watch only"`, emit `session_upsert`, and throw `AgentControlError("session_busy", ...)` (`409`).
     - Just like Codex, `POST /messages` never short-circuits on cached `lockState`; clicking Retry re-checks live PIDs and recovers once the external window closes.
   - **Accepted residual risks:** (a) PID-file checks are inherently TOCTOU — an external `claude --resume <id>` started right after our check cannot be blocked by the OS; (b) after a hard crash leaving a stale `sessions/<pid>.json`, OS PID reuse could briefly produce a false `busy` until that unrelated PID exits.
3. **Bidirectional SDK `stream-json` control protocol (tested on `claude 2.1.333`):**
   - Spawn command (no `--permission-mode` override — preserves user's default/settings permission policy):
     ```text
     claude -p --resume <sessionId> \
       --input-format stream-json \
       --output-format stream-json \
       --verbose \
       --permission-prompt-tool stdio
     ```
   - **Security premise of `-p`:** `-p` skips Claude Code's interactive workspace trust dialog. This is safe in Phase 3a because AM strictly resumes pre-existing sessions in their already-trusted recorded `cwd` (never arbitrary new paths; any future New Chat feature must enforce explicit trust checks).
   - **Spawn environment & `cwd`:**
     - Always pass `CLAUDE_CONFIG_DIR = claudeHome` when `claudeHome` is resolved/configured (matching `CODEX_HOME` in `CodexDriver`), so the child reads and writes the same `<claudeHome>/projects` and `<claudeHome>/sessions` directory that `ClaudeDriver` watches.
     - Strip nested-session / IDE integration env vars (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SSE_PORT`) in `ClaudeStreamClient` only (not baked into the shared spawn helper).
     - Spawn in the session's recorded `cwd`. If that directory no longer exists on disk (or is missing), refuse with `AgentControlError("runtime_unavailable", "Session working directory no longer exists: <cwd>")` (`503`) rather than silently falling back to `os.homedir()`.
     - On Windows, prefer resolving native `claude.exe` directly; if spawned via `.cmd`/`.bat` wrapper (`cmd.exe`), terminate the full process tree on close via `taskkill /T /F /PID <pid>` after closing stdin gracefully so `claude` is never orphaned.
   - **Handshake & resumed `session_id` check:**
     - Send `{ type: "control_request", request_id, request: { subtype: "initialize" } }`, wait for `{ type: "control_response", response: { subtype: "success", request_id, response: { pid?, ... } } }`. Record `response.pid` as the owned Claude PID.
     - On `system` (`subtype: "init"`), verify `msg.session_id === targetSessionId` (empirically verified to match on `claude 2.1.333` without `--fork-session`). If a CLI version ever returns a different `session_id`, close the child immediately and fail with `AgentControlError("runtime_unavailable", ...)` rather than silently tailing the wrong file.
   - **Send turn:** Clear `runtime.interruptRequested`, mark `runtime.status = "running"`, and write `{ type: "user", message: { role: "user", content: text } }` to stdin. Multiple sequential turns reuse the same child while stdin stays open.
   - **Interrupt (`interruptTurn` — unified across `running`, `waiting_approval`, and `waiting_question`):**
     - Requires an active AM `managed` runtime (otherwise throws `AgentControlError("turn_not_running", ...)` → `409`).
     - Set `runtime.interruptRequested = true` (cleared on the next `result` frame or when the next turn starts).
     - **If any pending `can_use_tool` requests exist for this session** (approval or `AskUserQuestion`): reply to each with `{ behavior: "deny", message: "Cancelled via Agent Maestro Podium", interrupt: true }`, delete from `pendingInteractions`, and emit cursorless `interaction_resolved` (`outcome: "cancelled"`) + `session_upsert`. Do **not** send a separate `interrupt` control request.
     - **Otherwise**: send `{ type: "control_request", request_id, request: { subtype: "interrupt" } }`.
     - Verified: Claude aborts the running tool/turn, emits `{ type: "result", subtype: "error_during_execution", is_error: true }`, and **keeps the child alive** for subsequent turns while stdin stays open. When `result` arrives while `runtime.interruptRequested === true`, clear the flag and set `runtime.status = "idle"` (not `"error"`).
   - **Managed turns run one at a time (`steerTurn: false`).** In a later `claude 2.1.322` print-mode fixture, Claude consumed [streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) between tool calls in the same turn. Podium rejects concurrent sends (see §4). The [external session research](2026-12-14-podium-external-session-reply-design.md#evidence-and-limits) covers separate CLI and Desktop processes.
   - **Interactive approvals & `AskUserQuestion` (`control_request` with `subtype: "can_use_tool"`):**
     - Tool approvals (`Bash`, `Write`, `Edit`, MCP tools, etc.) arrive as:
       ```json
       {
         "type": "control_request",
         "request_id": "<uuid>",
         "request": {
           "subtype": "can_use_tool",
           "tool_name": "Bash",
           "input": { "command": "...", "description": "..." },
           "description": "...",
           "permission_suggestions": [
             {
               "type": "setMode",
               "mode": "acceptEdits",
               "destination": "session"
             }
           ],
           "tool_use_id": "toolu_..."
         }
       }
       ```
     - **Session-only `permission_suggestions` filter (enforces Phase 3a non-goal):** Filter `permission_suggestions` strictly to entries with `destination === "session"` (never forward `userSettings` / `projectSettings` / `localSettings` rules that would mutate disk settings files). Always populate `pending.actions` explicitly:
       - When at least one session-scoped suggestion remains: `["accept", "accept_session", "decline", "cancel"]`.
       - Otherwise: `["accept", "decline", "cancel"]`.
     - Approval reply wire format:
       - `accept` → `{ behavior: "allow", updatedInput: originalInput }`
       - `accept_session` → `{ behavior: "allow", updatedInput: originalInput, updatedPermissions: sessionScopedSuggestions }`
       - `decline` → `{ behavior: "deny", message: "Declined via Agent Maestro Podium", interrupt: false }`
       - `cancel` (or `{ kind: "cancel" }`) → `{ behavior: "deny", message: "Cancelled via Agent Maestro Podium", interrupt: true }` + set `runtime.interruptRequested = true`
     - **`AskUserQuestion` round-trip contract** (`tool_name === "AskUserQuestion"`, `input.questions: [{ question, header, options: [{ label, description }], multiSelect }]`):
       - Emit `PendingInteraction` (`kind: "user_input"`, `actions: ["cancel"]`) where each question uses `id: String(index)` and each option uses `id: opt.label`, `label: opt.label`, `description: opt.description`, plus `multiSelect: Boolean(q.multiSelect)`.
       - Driver stores a per-request `questionTextById: Map<string, string>` (`String(index) -> q.question`).
       - On `InteractionReply` (`kind: "user_input"`): map each `qId` back via `questionTextById` and encode `answers[questionText] = values.join(", ")` (empirically verified against `claude 2.1.333` with `multiSelect: true`: Claude's `AskUserQuestion` contract expects `Record<string, string>` with `", "` joined labels; labels containing `", "` share Claude's native ambiguity). Reply wire format: `{ behavior: "allow", updatedInput: { ...originalInput, answers } }`.
       - On `InteractionReply` (`kind: "cancel"`): send `{ behavior: "deny", message: "Cancelled via Agent Maestro Podium", interrupt: true }`, set `runtime.interruptRequested = true`, and emit `interaction_resolved` (`outcome: "cancelled"`).
     - Unrecognized `control_request` subtypes log at `warn` and reply with `{ type: "control_response", response: { subtype: "error", request_id, error: "Unsupported control request" } }`.

```mermaid
flowchart LR
    UI["/podium Composer & Interaction Cards"] --> Routes["Existing /api/v1/sessions/* & SSE"]
    Routes --> Hub["SessionHub"]
    Hub --> Codex["CodexDriver (Phases 1–2)"]
    Hub --> Claude["ClaudeDriver (Phase 3a)"]

    Claude -->|"Watch & read"| Tailer["JsonlTailer (~/.claude/projects/*/*.jsonl)"]
    Claude -->|"Pre-write guard"| PidCheck["Active PID check (~/.claude/sessions/*.json)"]
    PidCheck -->|"External live PID"| Busy["409 session_busy (disable composer, keep live watch)"]
    PidCheck -->|"No external owner"| Managed["ClaudeStreamClient (claude -p --resume --input/output-format stream-json)"]
```

## Architecture & Key Design Decisions

### 1. Per-Session Capability Matrix & Minimal Shared / Frontend Touch-Ups

Phase 1–2 already abstracted `AgentDriver`, `SessionHub`, `UnifiedSession`, `UnifiedEvent`, `PendingInteraction`, REST routes, and `/podium` UI cleanly. `ProxyServer.ts` registers `[new CodexDriver(...), new ClaudeDriver(...)]` (session IDs are namespaced as `claude:<sessionId>`).

**Phase 3a capability matrix.** See [Phase 3b](2026-12-10-podium-phase3b-design.md) for external approvals and [Session Fork](2026-12-11-podium-session-fork-design.md) for later changes to fork availability.

| Session State                                                     | `discoverSessions` | `liveTail` | `sendMessage` | `steerTurn` | `approveInteraction` | `interruptTurn` | `forkSession` |
| ----------------------------------------------------------------- | :----------------: | :--------: | :-----------: | :---------: | :------------------: | :-------------: | :-----------: |
| `discovered` (CLI available, non-busy, local OS)                  |       `true`       |   `true`   |    `true`     |   `false`   |       `false`        |     `false`     |    `false`    |
| `managed` (AM owns active runtime)                                |       `true`       |   `true`   |    `true`     |   `false`   |        `true`        |     `true`      |    `false`    |
| Read-only (CLI missing / `lockState === "busy"` / cross-OS mount) |       `true`       |   `true`   |    `false`    |   `false`   |       `false`        |     `false`     |    `false`    |

Three minimal shared/frontend touch-ups:

1. **Explicit `{ kind: "cancel" }` reply variant (`src/agents/types.ts`, `src/server/schemas/podium.ts`, `web/src/types.ts`):**
   - Extend `InteractionReply` and `InteractionReplyRequestSchema` with `{ kind: "cancel" }` so cancelling a `user_input` prompt has an unambiguous, kind-safe contract.
   - `ClaudeDriver` maps `{ kind: "cancel" }` to `deny + interrupt: true` + `outcome: "cancelled"`.
   - `CodexDriver` maps `{ kind: "cancel" }` on approval cards to `decision: "cancel"`, and on `user_input` returns `400 unsupported` (Codex's `ToolRequestUserInputResponse` has no cancel response; users interrupt the turn instead).
2. **Capability- and agent-aware `Composer.tsx`:**
   - Replace hardcoded `"Open in another Codex window — live watch only"` with agent-neutral `"Open in another window — live watch only"` (backend `lockReason` supplies agent-specific wording).
   - Condition all three `Steer` strings (`placeholder`, button `aria-label`, and button label at `Composer.tsx:70, 189, 197`) on `session.capabilities.steerTurn`: when `status === "running"` and `!capabilities.steerTurn`, keep the button label `"Send"`, disable textarea & Send button, and show placeholder `"Running — wait for completion or click Stop"`. Existing 409 error handling (`Composer.tsx:86-90`) already preserves draft text and displays the inline error banner.
   - Enable the **Stop** button whenever `session.capabilities.interruptTurn` is true AND `session.status` is `"running"`, `"waiting_approval"`, or `"waiting_question"`.
3. **`InteractionCard.tsx` multi-select & `Cancel` button + `agent-maestro.claudeHome` setting:**
   - Add optional `multiSelect?: boolean` on `InteractionQuestion` (backend + frontend types + Zod schema).
   - When `q.multiSelect` is `true`: start with **no options preselected**, allow toggling multiple chips, combine selected chips + optional trimmed custom text (deduped), and require at least one selection/text before enabling Submit. Single-select (`!q.multiSelect`) keeps Phase 2 behavior.
   - On `UserInputCard`, render a **Cancel** button whenever `interaction.actions?.includes("cancel")` that submits `{ kind: "cancel" }`.
   - Add VS Code setting `agent-maestro.claudeHome` in `package.json` & `src/utils/config.ts` (defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`).

### 2. Bounded Discovery, Deep-Link Resolution & Fast Metadata Indexing (`ClaudeDriver`)

Because `<claudeHome>/projects/` is organized by project folder (not date) and transcripts can exceed 10 MB:

- **List discovery (`listSessions(limit)`) with directory-mtime caching:**
  - Cache `{ dirMtimeMs, files }` per project directory so unchanged project folders are not re-listed or re-statted on every `listSessions` call.
  - Only consider top-level `*.jsonl` files directly inside each project folder (skipping `<uuid>/subagents/`, `tool-results/`, `memory/`).
  - Sort candidate files by `mtimeMs` descending and take the top `limit` (`<= 500`, default 50). Cache `{ mtimeMs, size, session }` per `filePath`.
- **Deep-link / non-top-N lookup (`resolveFilePath(sessionId)`):**
  - Check `idToPath` cache first (verifying `fsPromises.access(R_OK)`). On miss (e.g., direct URL deep-link to an older session outside top-N), iterate project subdirectories under `<claudeHome>/projects/` checking `<projectDir>/<sessionId>.jsonl` by exact filename (O(project dirs), zero JSONL reads) and cache on hit.
- **Fast metadata scan (`scanClaudeSessionMetadata`):**
  - **Head scan:** Read sequentially in 64 KB chunks up to a hard cap of **512 KB**, stopping as soon as `cwd`, `entrypoint`, `createdAt`, and the first displayable user prompt title are found (avoids failing when `file-history-snapshot` / `attachment` headers exceed 64 KB).
  - **Tail scan:** Read the last **64 KB** of the file, discard the first partial line when `fileSize > 64 KB`, and extract the latest `custom-title` and last turn-completion signal (`system:turn_duration` / `assistant` `end_turn` / interruption marker vs unfinished `user`/`tool_use`). If the 64 KB tail contains no complete JSON line (e.g., a single >64 KB `tool_result` or `api-request-blob`), treat the tail turn signal as unknown and rely on `sessions/<pid>.json` + file mtime.
- **File watching (`startWatching` / `stopWatching`):**
  - Watch `<claudeHome>/projects/` plus the top 16 most recently modified project subdirectories (plus any directory containing an actively viewed session via `watchSession`), with 150 ms debounce and 2 s fallback poll (essential on WSL-mounted paths where `fs.watch` can drop events).
- **Authoritative status inference:**
  - While an AM `managed` runtime is open for `sessionId`: runtime state is authoritative (`user` written → `"running"`, pending `can_use_tool` → `"waiting_approval"` / `"waiting_question"`, `result` received → `"idle"` [if `interruptRequested` or `!is_error`] or `"error"`).
  - When no AM runtime is open (`discovered`):
    - If **no live external PID** in `<claudeHome>/sessions/<pid>.json` owns `sessionId` → always `"idle"` (prevents stuck `"running"` on interrupted/crashed `-p` runs).
    - If a live external PID owns `sessionId`:
      - `entry.status === "busy"` → `"running"` (also covers external sessions waiting on a prompt in their own window, since `lockReason` indicates handling prompts there or closing the window to retry).
      - `entry.status === "idle"` → `"idle"`.
      - Any other / missing `entry.status` → `"running"` only if JSONL mtime is within 2 minutes and tail turn signal is not explicitly idle; otherwise `"idle"`.

### 3. `ClaudeStreamClient` & Runtime Lifecycle (`src/agents/drivers/claudeStreamClient.ts`)

Zero external dependencies. Extract cross-platform CLI spawn & `PATH` probing (`buildCliSpawnSpec`, `isCliAvailable`) from `codexAppServerClient.ts` into `src/utils/cliSpawn.ts`, alongside a newly added Windows `.cmd` process-tree termination helper (`terminateChildProcess` using `taskkill /T /F /PID` when a `.cmd` wrapper was spawned on `win32`) shared by both `ClaudeStreamClient` and `CodexAppServerClient`. Keep agent-specific env mutations local to each client (`CODEX_INTERNAL_ORIGINATOR_OVERRIDE` in Codex; `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SSE_PORT` stripping + `CLAUDE_CONFIG_DIR` injection in Claude).

Lifecycle invariants (matching `CodexDriver`):

- **Lazy spawn + in-flight deduplication:** Viewing never spawns `claude`. `ensureSessionRuntime` caches in-flight `Promise<ClaudeRuntimeState>` per `sessionId` to prevent double-spawns on concurrent sends, and honors a `disposed` guard after every `await` so mid-connect `dispose()` always closes the child immediately.
- **Pending interaction expiration:** If the child exits unexpectedly or `dispose()` runs while `can_use_tool` requests are pending, clear all entries for that client and emit cursorless `interaction_resolved` (`outcome: "expired"`) + `session_upsert`.
- **Idle release (60 s):** Starts only when `result` arrives AND `pendingInteractions` for that session is empty; cleared immediately when a new turn starts or an interaction arrives. Closing stdin lets `claude` exit cleanly and remove its `sessions/<pid>.json` (followed by `terminateChildProcess` after grace timeout).
- **Decoupled watcher vs. runtime lifecycle:** `stopWatching()` stops directory watchers only; it never kills active managed runtimes or drops pending interactions. `dispose()` closes all managed children.
- **Transcript deduplication:** Rollout JSONL (`JsonlTailer`) remains the single source of truth for transcript messages/tools; `assistant`, `user` (tool_result), and `result` frames on stdout trigger an immediate `JsonlTailer` poll for low latency without duplicate events.

### 4. Concurrent `sendMessage` While Running (`steerTurn: false`)

Decision:

- `sendMessage` with `mode: "steer"` → throws `AgentControlError("unsupported", "Claude Code does not support mid-turn steering")` (`400`).
- `sendMessage` with `mode: "auto"` or `"start"` while the managed runtime is already running (`runtime.status === "running"` or awaiting an interaction) → throws `AgentControlError("turn_in_progress", "A turn is already running; wait for completion or interrupt first")`, mapped to HTTP `409` in `podiumRoutes.ts`'s exhaustive `controlErrorStatus` switch (updating the OpenAPI `409` description accordingly). Unlike `session_busy`, this does **not** set `session.lockState = "busy"`, so the Composer preserves the user's draft text and stays usable once the turn completes.

## Codebase Layout (Phase 3a Delta)

```text
src/
├── utils/
│   ├── config.ts                             # + claudeHome setting
│   └── cliSpawn.ts                           # Shared cross-platform spawn (.cmd safe, Win tree-kill) & PATH probe
├── agents/
│   ├── types.ts                              # + multiSelect?, { kind: "cancel" } reply, turn_in_progress error code
│   └── drivers/
│       ├── codexAppServerClient.ts           # Reuse shared cliSpawn helpers
│       ├── codexDriver.ts                    # Handle { kind: "cancel" } reply (cancel approval, 400 on user_input)
│       ├── claudeStreamClient.ts             # NEW: bidirectional stream-json + control_request client
│       └── claudeDriver.ts                   # NEW: bounded projects/ discovery, JSONL normalizer, PID guard, managed runtime
├── server/
│   ├── ProxyServer.ts                        # Register ClaudeDriver alongside CodexDriver
│   ├── schemas/podium.ts                     # + multiSelect?, { kind: "cancel" } in InteractionReplyRequestSchema
│   └── routes/podiumRoutes.ts                # Map turn_in_progress -> 409 in controlErrorStatus
web/src/
├── types.ts                                  # + multiSelect?, { kind: "cancel" } reply
└── components/
    ├── Composer.tsx                          # Agent-neutral busy text, steerTurn === false UX (3 sites), Stop on waiting_*
    └── InteractionCard.tsx                   # multiSelect? chips + Cancel button ({ kind: "cancel" }) for user_input
src/test/agents/
├── claudeDriver.test.ts                      # NEW: JSONL normalization, head/tail scans, dir-mtime cache, deep-link lookup, live tail
├── claudeStreamClient.test.ts                # NEW: initialize (with pid), session_id mismatch, user turns, interrupt, can_use_tool, tree-kill/crash cleanup
└── claudeDriverControl.test.ts               # NEW: capability matrix, PID guard (alive/stale/Win wrapper/WSL mount/pidDomain), session-only accept_session, AskUserQuestion + cancel, Stop during waiting_*, turn_in_progress, JSONL reset, idle release, dispose race
.changeset/
└── podium-claude-code-integration.md         # NEW: minor changeset for Phase 3a
```

## Verification Plan

- **Unit tests (Mocha, fake stdio transport + isolated temp `CLAUDE_CONFIG_DIR`, zero live LLM quota):**
  - `claudeDriver.test.ts`: real-shape Claude JSONL normalization (multi-line same `message.id` with `stop_reason: null`, `thinking`, `tool_use` semantic `ToolKind`, `tool_result` error/output, `phase: commentary` vs `final` vs untagged, filtering `isMeta`/`isCompactSummary`/`isSidechain`/`<local-command-*>`, `[Request interrupted by user]` → `turn_status: idle`, `custom-title` precedence), streaming head scan >64 KB, tail partial-line discard & >64 KB single-line fallback, directory-mtime caching, deep-link `resolveFilePath` outside top-N, live tailing, and external PID `status` (`busy` / `idle` / unknown / absent) inference.
  - `claudeStreamClient.test.ts`: `initialize` control handshake (capturing real `pid`), `system/init` `session_id` mismatch rejection, `user` turn framing, `interrupt` control request, `can_use_tool` approval & `AskUserQuestion` responses, unsupported control request error reply, process exit / timeout / Windows tree-kill helper tests.
  - `claudeDriverControl.test.ts`: viewing never spawns `claude`; capability matrix (`discovered` `interruptTurn: false` vs `managed` `interruptTurn: true`); `CLAUDE_CONFIG_DIR` passed and `CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT` / `CLAUDE_CODE_SSE_PORT` stripped; missing `cwd` → `503 runtime_unavailable`; WSL `/mnt/<drive>/` mount degrades to watch-only and mismatched `pidDomain` treats entry as busy; external live PID triggers `409 session_busy` & `lockState: "busy"` while stale PIDs and AM's own real `pid` (even when differing from wrapper `child.pid` on Windows) do not; Retry recovers after external PID exits; concurrent `sendMessage` deduplication; `turn_in_progress` `409` while running; `accept_session` filters out non-`"session"` `permission_suggestions` and omits `accept_session` action when none remain; `AskUserQuestion` single-select, multi-select (`", "` join), and `{ kind: "cancel" }`; `interruptTurn` during running, `waiting_approval`, and `waiting_question` (denying pending `can_use_tool` with `interrupt: true`, emitting `cancelled`, and mapping resulting `error_during_execution` to `idle`); pending interactions survive JSONL `reset` and expire (`outcome: "expired"`) on unexpected child exit; 60 s idle timer starts at `result` and exits cleanly; `dispose()` mid-connect closes child cleanly.
  - `podiumControlRoutes.test.ts`: validate `{ kind: "cancel" }` schema/route and `turn_in_progress` → `409` mapping.
- **Live Browser E2E (extending `.agents/skills/podium-e2e/SKILL.md`):**
  - Against VS Code Insiders (`:33333`) + Playwright headless browser + real `claude` CLI pointing at AM `:33333/api/anthropic` (using isolated temp `CLAUDE_CONFIG_DIR` via `agent-maestro.claudeHome` so user's `~/.claude` stays clean):
    - Verify Claude sessions appear alongside Codex sessions in `/podium` sidebar (`claude · cli` badge).
    - Live watch a running `claude -p` task streaming tool calls and reply without reload.
    - Send a follow-up from `/podium` Composer (`Managed`) → verify streaming + completion.
    - Trigger a `Bash`/`Write` permission approval card → verify session-only actions, click **Accept**, verify execution & dismissal.
    - Trigger **Stop** (`interrupt`) on `sleep 20` → verify clean abort back to `idle` and subsequent follow-up still works.
    - Hold an external live `claude` process on a session (`sessions/<pid>.json` alive) → verify `409` busy lock state + Retry recovery after closing it.
