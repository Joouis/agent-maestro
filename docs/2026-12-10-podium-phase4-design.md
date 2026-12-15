# Podium Phase 4 Design (Multi-ACP Architecture: GitHub Copilot CLI & Antigravity CLI), 2026-12-10

> **Status:** Implemented on `v3`, 2026-12-10. Baseline: `v3` (`47d46aa`, Phases 1–3b implemented). See [v3 Requirements](v3-requirements.md), [Phase 1 Design](2026-12-09-podium-phase1-design.md), [Phase 2 Design](2026-12-09-podium-phase2-design.md), [Phase 3 Design](2026-12-10-podium-phase3-design.md), and [Phase 3b Design](2026-12-10-podium-phase3b-design.md).

## Problem & Goals

Phases 1–3b brought **Codex** and **Claude Code** into Podium's unified `SessionHub` + `/podium` Web UI. Phase 4 adds **GitHub Copilot CLI** (`copilot`) and **Antigravity CLI** (`agy`) by introducing a reusable **Agent Client Protocol (ACP)** managed-runtime layer paired with lightweight per-agent disk discovery and live-tailing drivers.

### Goals (Phase 4)

1. **Reusable Multi-ACP Managed Runtime (`AcpClient` + `AcpManagedSessionController`):**
   - Implement a single JSON-RPC 2.0 over stdio ACP client (`src/agents/drivers/acpClient.ts`) implementing ACP protocol version `1` (`initialize`, `session/load`, `session/prompt`, `session/cancel`, `session/close`, `session/list`, and server-initiated `session/request_permission` + `session/update` notifications).
   - Provide a shared per-session managed-runtime coordinator (`src/agents/drivers/acpManagedController.ts`) so any ACP-capable `AgentDriver` reuses handshake, single-flight spawn/load deduplication, fire-and-stream `session/prompt` lifecycle (with no 30s RPC timeout on long-running turns), permission-card bridging (`allow_once`, `allow_always`, `reject_once`, `cancel`), 60s idle child release, re-checking external locks before reusing an idle child, and crash/dispose cleanup without duplicating state machines.
2. **GitHub Copilot CLI Driver (`CopilotDriver`, `agentId: "copilot"`):**
   - Bounded discovery & incremental live tailing of `<copilotHome>/session-state/<sessionId>/events.jsonl` + `workspace.yaml` (configurable via `agent-maestro.copilotHome` / `COPILOT_HOME`).
   - Active external-session lock detection via `inuse.<pid>.lock` (with stale-PID liveness filtering, Windows `.cmd`-wrapper spawn-window PID fallback, and bidirectional WSL cross-OS mount degradation).
   - Lazy managed control via `copilot --acp` (`session/load` → `session/prompt` / `session/request_permission` / `session/cancel`).
3. **Antigravity CLI Driver (`AgyDriver`, `agentId: "antigravity"`):**
   - Bounded discovery & incremental live tailing of `<agyHome>/brain/<sessionId>/.system_generated/logs/transcript.jsonl` + `history.jsonl` + `annotations/<id>.pbtxt` (configurable via `agent-maestro.agyHome`), with bounded, cached `agy acp --stdio` `session/list` metadata enrichment for missing `cwd`s.
   - Active external-session conflict guard via non-blocking lock probe on `<agyHome>/presence/<sessionId>.lock` (concurrency-capped POSIX `flock -n` where available, or throttled `agy conversations list` fallback when `flock` is absent).
   - Lazy managed control via `agy acp --stdio` (`session/load` → `session/prompt` / `session/request_permission` / `session/cancel`).
4. **4-Agent Podium UI Polish & Claude Remote-Approval Gating:**
   - Extend `AgentId` to `"codex" | "claude" | "copilot" | "antigravity"` across backend, OpenAPI/Zod schemas, and `web/`.
   - Update `Composer.tsx` `Retry` lock-recheck so **all** agents with directly observable external locks (`claude`, `copilot`, `antigravity` — driven by a clean helper rather than hardcoded `claude`-only check) stay locked with an accurate agent-specific notice while external windows are still open, instead of falsely unlocking.
   - Add a lightweight single-row **Agent filter pill strip** in the sidebar when 2+ agents have sessions, and include agent display aliases (`agy` / `antigravity`) in sidebar search filtering.
   - **Claude Remote-Approval UX decluttering (explicitly requested):**
     - Hide the sidebar's global Claude Remote/Hook controls when **no Claude CLI or storage is installed** (`claudeAgent.installed === false && !claudeAgent.storageReadable && !hasClaudeSessions`).
     - Even when Claude is installed, when `claudeHook.state === "not_installed"`, **omit the permanent `Remote` button from the sidebar header** — rely on the contextual inline banner inside external Claude sessions (`Composer.tsx`) as the opt-in trigger. Surface global sidebar controls only when `claudeHook.state === "installed"` (`Away: On/Off` + settings gear) or in a degraded/repair state (`Hook` warning pill when Claude is installed).

### Non-Goals (Phase 4)

- [New Chat](2026-12-11-podium-new-chat-design.md) shipped on the branch after Phase 4.
- **External Copilot and Antigravity sessions.** Phase 4 waits for the original client to release a session before starting managed ACP control. The later [Copilot extension](2026-12-14-podium-external-session-reply-design.md#copilot-delivery-and-setup) enables replies through a connected idle session. Antigravity remains watch-only while externally locked.
- [Session Fork](2026-12-11-podium-session-fork-design.md) later added independent branches for eligible conversations.
- **No native C++ addons** (`sqlite3`, `node-pty`, native `flock` bindings).
- [Web Push](2026-12-12-podium-notifications-pwa-design.md) was added after Phase 4. Telegram and Feishu delivery remain out of scope.

---

## Empirically Verified Runtime Reality

Verified directly against local installations (`copilot 1.0.112` / ACP server `1.0.124`, `agy 1.5.28`) on Linux (`Node v24.22.3`):

### 1. Shared ACP Protocol Matrix (`copilot --acp` vs `agy acp --stdio`)

| Aspect                           | `copilot --acp` (`1.0.124`)                                                                                                                                                                                                                                                        | `agy acp --stdio` (`1.5.28`)                                                                                                                                                                                | Shared `AcpClient` Handling                                                                                                                                                                                                                |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Transport**                    | Newline-delimited JSON-RPC 2.0 over stdio                                                                                                                                                                                                                                          | Newline-delimited JSON-RPC 2.0 over stdio                                                                                                                                                                   | Identical (`StringDecoder` + `\n` framing)                                                                                                                                                                                                 |
| **`initialize` handshake**       | `protocolVersion: 1`; returns `loadSession: true`, `sessionCapabilities: { close, list }`                                                                                                                                                                                          | `protocolVersion: 1`; returns `loadSession: true`, `sessionCapabilities: { resume, close, load, list, fork }`                                                                                               | Send `protocolVersion: 1`, `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }` + optional `_meta` hook; 30s control timeout                                                                       |
| **`session/list`**               | `rpc("session/list", {})` → `{ sessions: [{ sessionId, cwd, title, updatedAt }] }`                                                                                                                                                                                                 | `rpc("session/list", {})` → `{ sessions: [{ sessionId, cwd, title, updatedAt }] }` (~290 ms, all 54 conversations with non-empty `cwd`)                                                                     | Used by `AgyDriver` for on-demand `cwd` lookup (bounded 10s timeout + 60s failure backoff; never spawned when `agyHome` is overridden to a non-default directory)                                                                          |
| **`session/load`**               | `{ sessionId, cwd, mcpServers: [] }` replays notifications, returns `{ models, ... }`; holds `inuse.<pid>.lock` until `session/close` or exit; **rejects** with `-32002 Resource not found` if another live Copilot process holds `inuse.<pid>.lock`, succeeds if lock PID is dead | `{ sessionId, cwd, mcpServers: [] }` replays notifications, returns `{ sessionId, models, ... }`; does **not** hold `presence/<id>.lock` itself                                                             | Pass `{ sessionId, cwd, mcpServers: [] }` with 30s control timeout; ignore replay notifications during load (disk JSONL is the canonical history source); map `-32002` / busy errors to `409 session_busy` when the session exists on disk |
| **`session/prompt`**             | `{ sessionId, prompt: [{ type: "text", text }] }` → resolves `{ stopReason: "end_turn" \| "cancelled", usage }` once turn finishes; appends events to `events.jsonl`                                                                                                               | `{ sessionId, prompt: [{ type: "text", text }] }` → resolves `{ stopReason: "end_turn" \| "cancelled", usage }` once turn finishes; appends steps to `transcript.jsonl`                                     | **No 30s RPC timeout** (`prompt` runs asynchronously in the background while `sendMessage()` returns `{ action: "started" }` immediately); settles on completion, cancel, or child close                                                   |
| **`session/request_permission`** | Server→Client request with **numeric** `id`, `params: { sessionId, toolCall: { toolCallId, title, kind, status, rawInput }, options: [{ optionId, kind, name }] }` (`allow_once`, `allow_always`, `reject_once`)                                                                   | Server→Client request with **string** `id`, `params: { sessionId, toolCall: { toolCallId, name, args, title, kind, status, rawInput }, options: [{ optionId, kind, name }] }` (`allow_once`, `reject_once`) | Preserve exact `id` (`string \| number`) in JSON-RPC response; reply `{ outcome: { outcome: "selected", optionId } }` or `{ outcome: { outcome: "cancelled" } }`                                                                           |
| **`session/cancel`**             | Client→Server **notification** `{ sessionId }`; active `session/prompt` resolves `{ stopReason: "cancelled" }`                                                                                                                                                                     | Client→Server **notification** `{ sessionId }`; active `session/prompt` resolves `{ stopReason: "cancelled" }` and pending tool fails cleanly                                                               | Unified `interruptTurn`: cancel pending permission requests first (`outcome: "cancelled"`), then send `session/cancel` notification                                                                                                        |
| **`session/close`**              | Supported (`result: {}`), releases `inuse.<pid>.lock`                                                                                                                                                                                                                              | Supported (`result: {}`)                                                                                                                                                                                    | Best-effort `session/close` (short 3s timeout) before terminating idle child                                                                                                                                                               |
| **Copilot foreground events**    | Optional `_meta: { "github.com/copilot": { events: ["assistant.turn_start", "assistant.idle", "session.idle"] } }` emits `github.com/copilot/sessionEvent` notifications                                                                                                           | Not used                                                                                                                                                                                                    | Pass optional `clientCapabilitiesMeta` in `AcpClientOptions`; treat `assistant.idle` / `session.idle` as a disk poll trigger                                                                                                               |

### 2. GitHub Copilot CLI Disk Storage (`<copilotHome>/session-state/`)

Verified against `~/.copilot/session-state/` and isolated `COPILOT_HOME` runs:

1. **Home resolution:** `agent-maestro.copilotHome` VS Code setting → `process.env.COPILOT_HOME` → `path.join(os.homedir(), ".copilot")`.
2. **Directory structure & empty-session filtering:**
   - `<copilotHome>/session-state/<sessionId>/` (validate `sessionId` with shared `SAFE_NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`, reject `..`, and skip symlinks / hidden dirs such as `.session-operation-locks`).
   - Only directories containing **`events.jsonl`** AND at least one displayable turn (`user.message` with non-empty content or `assistant.message`) or `workspace.yaml` `name` are surfaced — skipping empty `vscode-agent-host` workspace stubs and zero-message abandoned sessions like `206bca04-...` (which only contain `session.start` + `session.model_change` + `session.shutdown`).
   - `workspace.yaml` (flat `key: value` YAML) provides: `id`, `cwd`, `name`, `client_name` / `last_client_name` (`github/cli` → `source: "cli"`, `vscode*` → `source: "vscode"`, else cleaned suffix), `created_at`, `updated_at`.
   - `updatedAt` uses `max(workspace.yaml updated_at, events.jsonl mtime)` so live-appended turns always bubble the session to the top even before Copilot flushes `workspace.yaml`.
3. **Lock & active-owner detection (`inuse.<pid>.lock`):**
   - Active Copilot CLI or `copilot --acp` processes create `<sessionDir>/inuse.<pid>.lock` (containing `<pid>\n`) and remove it on `session/close` or clean exit.
   - **AM-owned PID tracking (Windows `.cmd` safe):** Because ACP `initialize` does not return the child PID, `CopilotDriver` tracks:
     1. Direct `child.pid` from `AcpTransport`, plus
     2. On Windows `.cmd` wrapper spawns (`usesWindowsCmdWrapper === true`), snapshot pre-existing `inuse.<pid>.lock` PIDs before spawn; any **new** `inuse.<pid>.lock` inside `<sessionDir>` whose `mtimeMs` falls within `[spawnStartedAtMs - 2000, loadResolvedAtMs + 2000]` right after `session/load` resolves is recorded as an AM-owned PID for that runtime.
   - When scanning `inuse.<pid>.lock` files:
     - PID owned by AM → not externally busy.
     - PID alive (`defaultIsPidAlive(pid)` — `process.kill(pid, 0)` succeeds or throws `EPERM`) → external live owner → `lockState: "busy"`, `lockReason: "Open in another Copilot CLI window — live watch only"`.
     - PID dead (`ESRCH`) → stale lock (verified: `copilot --acp` `session/load` succeeds over dead-PID locks).
   - **Cross-OS WSL safety:** Use shared `isCrossOsMount(copilotHome, platform)` (checking **both** Linux `/mnt/<drive>/` AND Windows `\\wsl$\` / `\\wsl.localhost\`, extracted from `isCrossOsClaudeMount`). When true, degrade `CopilotDriver` to watch-only (`sendMessage: false`, warning in `probe().warnings`).
4. **Canonical `events.jsonl` normalization:**
   - `session.start` → metadata fallback (`cwd` from `data.context.cwd`, `createdAt` from `data.startTime`).
   - `user.message` → skip synthetic memory/system injections where `data.source === "memory"` or trimmed `data.content` is empty; otherwise emit `user_message`.
   - `assistant.turn_start` → emit `turn_status` (`status: "running"`).
   - `assistant.message` →
     - If `data.reasoningText` is trimmed non-empty → emit `assistant_thinking`.
     - If `data.content` is trimmed non-empty → emit `assistant_text` with `phase: "commentary"` when `data.toolRequests?.length > 0`, else leave `phase` omitted (`undefined`) so `TranscriptItem.tsx` promotes pre-tool prose into the Work Log and keeps trailing replies as `assistant_final`.
   - `tool.execution_start` → emit `tool_call` (`callId: data.toolCallId`, `name: data.toolName`, `kind: classifyCopilotToolKind(data.toolName, data.mcpServerName)`, `summary`, `input: data.arguments`, `status: "running"`).
   - `tool.execution_complete` → emit `tool_result`:
     - Extract `output` safely: `asString(data.result?.content) ?? extractErrorMessage(data.error) ?? ""`, where `extractErrorMessage` reads `typeof err === "string" ? err : asString(err?.message)` (empirically verified: `data.error` is `{ message, code }`, never coerce an object to `"[object Object]"`).
     - Extract `exitCode`: prefer `data.shellExecution?.exitCode` (empirically verified on bash completions), falling back to parsing `<shellId: \d+ completed with exit code (\d+)>` if absent.
     - Set `isError: data.success === false || (exitCode !== undefined && exitCode !== 0)`.
   - `permission.requested` / `permission.completed` → track pending external permission request IDs while live-watching an external CLI session so status accurately shows `waiting_approval` while the user's terminal waits on a prompt.
   - `assistant.turn_end` / `session.shutdown` → emit `turn_status` (`status: "idle"`).
   - Skip high-volume accounting/telemetry/internal records (`model.*`, `session.usage_*`, `session.model_change`, `session.info`, `instruction.*`, `system.message`).
   - **Copilot `ToolKind` mapping:**
     - `bash`, `powershell`, `shell`, `run_shell_command`, `execute` → `command`
     - `view`, `read_file`, `cat` → `file_read`
     - `edit`, `create`, `write_file`, `apply_patch`, `replace_string_in_file` → `file_edit`
     - `rg`, `grep`, `glob`, `find`, `list_dir` → `search`
     - `web_search`, `web_fetch` → `web`
     - `task`, `agent`, `subagent` → `subagent`
     - Any tool with `data.mcpServerName` (unless already mapped to `web` like builtin `web_search`) → `mcp`
     - Else → `other`

### 3. Antigravity CLI Disk Storage (`<agyHome>/`)

Verified against `~/.gemini/antigravity-cli/`:

1. **Home resolution & override semantics:**
   - `agent-maestro.agyHome` VS Code setting → default `path.join(os.homedir(), ".gemini", "antigravity-cli")`.
   - **Verified `agy` CLI path nuance:** `agy acp --stdio` does **not** accept an absolute `--app-data-dir` path (its `--gemini-dir` / `--app-data-dir` flags only join relative names under `os.homedir()`). Therefore:
     - When `agyHome` is the default (`~/.gemini/antigravity-cli`), `AgyDriver` spawns `agy acp --stdio` normally for managed control and optional `session/list` `cwd` hydration.
     - When `agyHome` is overridden to a custom path (typically for read-only inspection or isolated unit tests with an injected `transport`), `AgyDriver` reads disk files from that custom `agyHome`, skips spawning default-home `agy acp --stdio` for `session/list` (so it never leaks real `~/.gemini/antigravity-cli` metadata into an overridden home), and still allows injected transports in unit tests. If a user sets a custom `agyHome` outside `~/.gemini/antigravity-cli` with no injected transport, `probe().warnings` notes that `agy` CLI managed control only supports the default home directory and degrades to watch-only (or passes `--gemini-dir` / `--app-data-dir` only when `agyHome` is a valid relative pair under `os.homedir()`).
2. **Directory structure (zero SQLite dependency):**
   - Sessions live at `<agyHome>/brain/<sessionId>/.system_generated/logs/transcript.jsonl` (validate `sessionId` with shared `SAFE_NATIVE_ID_PATTERN`, reject symlinks).
   - **Titles:** `<agyHome>/annotations/<sessionId>.pbtxt` (`title:"..."` unescaped) → fallback to `<agyHome>/history.jsonl` latest `display` → fallback to first `USER_INPUT` stripped text.
   - **Workspaces (`cwd`):**
     - First check `<agyHome>/history.jsonl` (`{ conversationId, workspace, timestamp }`, cached by file mtime+size).
     - For sessions not in `history.jsonl` (e.g., `agy -p` print-mode or ACP-started sessions) when using default `agyHome` and `agy` CLI is available: lazily hydrate a cached `Map<sessionId, { cwd, title }>` via a single-flight `agy acp --stdio` `session/list` call (10s timeout, 60s failure backoff, **only invoked when at least one candidate session is missing `cwd`**, never spawning a new process on every refresh).
     - When `sendMessage` is called on a session whose `cwd` is still missing, perform one fresh `session/list` lookup before returning `503 runtime_unavailable`.
   - **Subagent filtering:** If `<agyHome>/conversations/` exists and contains `.db` files, include only `<sessionId>`s that have a matching `<sessionId>.db` in `conversations/` or a `presence/<sessionId>.lock` or `history.jsonl` entry — preventing ephemeral subagent brains from cluttering the main list. If `conversations/` does not exist (minimal unit-test fixture), scan all valid `brain/<sessionId>` transcripts directly.
3. **External active-session conflict guard (`presence/<sessionId>.lock`):**
   - Verified empirically: an active interactive `agy` CLI holds an OS advisory `flock(2)` on `<agyHome>/presence/<sessionId>.lock` (`flock -n` returns exit code `1` while open, `0` once closed). `agy acp --stdio` does **not** hold `presence/<sessionId>.lock` itself, so AM's own managed child never falsely trips the check.
   - **Bounded, portable probing (zero native addons):**
     - On POSIX when `flock` binary is available (`isCliAvailable("flock")` cached once):
       - During `listSessions()`, only probe locks for the top N sessions being returned (capped concurrency = 6, 1.5s timeout per call, 2s in-memory cache for list views) so listing 50 sessions never forks an unbounded burst.
       - On `getSession(nativeId)` and pre-send in `sendMessage(nativeId)` (including reused idle ACP runtimes!), always run a **fresh** non-blocking `flock -n <lockPath> true` check.
     - When `flock` is unavailable (e.g. stock macOS without GNU `flock` or Windows):
       - If `agy` CLI is installed and default `agyHome` is used, run a throttled single-flight `agy conversations list --limit 0` (5s cache during list, fresh on `sendMessage`, 5s timeout) and parse the `STATUS` column (`active` → busy, `idle` → available).
       - If neither `flock` nor `agy conversations list` can verify lock status (or fails), log a debug warning and fall back conservatively to `available` while still enforcing AM's single-turn-at-a-time guard.
   - **Cross-OS WSL safety:** Use shared `isCrossOsMount(agyHome, platform)` (checking both Linux `/mnt/<drive>/` and Windows `\\wsl$\` / `\\wsl.localhost\`). When true, degrade to watch-only (`sendMessage: false`, warning in `probe().warnings`).
4. **Canonical `transcript.jsonl` normalization:**
   - `USER_INPUT` (`source: "USER_EXPLICIT"`):
     - Strip `<USER_REQUEST>\n...\n</USER_REQUEST>` wrapper and trailing `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>` block cleanly (leaving raw text intact if no wrapper tags are present).
     - Emit `user_message`.
   - `PLANNER_RESPONSE` (`source: "MODEL"`):
     - Maintain a FIFO queue `pendingToolCallIds: Array<{ callId: string; name: string }>` for the current planner batch so subsequent `GENERIC` tool-result lines pair accurately with their preceding `tool_calls[]` in order.
     - If `entry.content` is trimmed non-empty:
       - When `entry.tool_calls?.length > 0`, emit `assistant_text` with `phase: "commentary"`.
       - When no `tool_calls`, emit `assistant_text` (phase omitted → renders as `assistant_final` unless followed by more tools in the same turn).
     - For each `tc` in `entry.tool_calls` (index `idx`):
       - Generate deterministic `callId = agy-step-${entry.step_index}-${idx}`.
       - Unquote JSON-encoded string values in `tc.args` (observed: `agy` stores `"\"/path/to/file\""`; safely `JSON.parse` when wrapped in quotes so summaries & input viewers are clean).
       - Emit `tool_call` (`kind: classifyAgyToolKind(tc.name)`, `summary`, `input`, `status: "running"`).
       - Push `{ callId, name: tc.name }` onto `pendingToolCallIds`.
   - `GENERIC` (`source: "MODEL"`):
     - **Always pop** the next `{ callId }` from `pendingToolCallIds` (verified empirically: `agy` writes one permanent `GENERIC` line per tool call, even when a backgrounded command has `status: "RUNNING"` — it is **never** updated in-place to `DONE`, and a later `manage_task` or `SYSTEM_MESSAGE` reports completion).
     - Strip the leading `Created At: ...\nCompleted At: ...\n` boilerplate header from `entry.content`, parse `Command exited with code N.` if present, and emit `tool_result`:
       - `status === "ERROR"` → `isError: true`
       - `status === "CANCELED"` → `isError: true` (output preserves `"Step was canceled"`)
       - `status === "DONE"` or `status === "RUNNING"` (backgrounded task dispatched) → `isError: exitCode !== undefined && exitCode !== 0` (emits a completed `tool_result` so FIFO pairing never drifts and historical Work Logs never show infinite spinners!).
   - `ERROR_MESSAGE` → emit `turn_status` (`status: "error"`, `error: entry.error ?? entry.content`).
   - Skip `SYSTEM_MESSAGE` and `CHECKPOINT` compaction summaries so internal orchestration notices and compaction prompts do not pollute the conversation view.
   - **Active status inference (discovered sessions):**
     - If external presence lock is held (`active`) and the latest step is `USER_INPUT`, `PLANNER_RESPONSE` with `tool_calls`, or `GENERIC` with `status === "RUNNING"` → `status: "running"`; otherwise `status: "idle"`.
     - If external presence lock is NOT held → `status: "idle"` (unless latest line is `ERROR_MESSAGE` → `"error"`).
   - **Antigravity `ToolKind` mapping:**
     - `run_command`, `command_status`, `send_command_input` → `command`
     - `read_file`, `view_file`, `view_file_outline`, `view_code_item`, `list_dir` → `file_read`
     - `edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content` → `file_edit`
     - `grep_search`, `find_by_name`, `glob`, `search_codebase` → `search`
     - `search_web`, `read_url_content`, `open_browser_url` → `web`
     - `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `run_workflow` → `subagent`
     - `mcp_*` → `mcp`
     - Else (`update_steps`, `manage_task`, `schedule`, etc.) → `other`

### 4. Doctor (`probe()`) Semantics

Both drivers expose rich `AgentInfo` matching `v3-requirements.md`:

| Field             | `CopilotDriver`                                                                              | `AgyDriver`                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `id`              | `"copilot"`                                                                                  | `"antigravity"`                                                                                                     |
| `displayName`     | `"GitHub Copilot"`                                                                           | `"Antigravity"`                                                                                                     |
| `installed`       | `cliAvailable \|\| storageReadable`                                                          | `cliAvailable \|\| storageReadable`                                                                                 |
| `storagePath`     | `<copilotHome>/session-state`                                                                | `<agyHome>/brain`                                                                                                   |
| `storageReadable` | `true` if `session-state/` is readable                                                       | `true` if `brain/` is readable                                                                                      |
| `capabilities`    | `DISCOVERED_ACP_CAPABILITIES` when `cliAvailable && !crossOs`, else `READ_ONLY_CAPABILITIES` | `DISCOVERED_ACP_CAPABILITIES` when `cliAvailable && !crossOs && supportsManagedHome`, else `READ_ONLY_CAPABILITIES` |
| `warnings`        | Missing `copilot` CLI (watch-only), cross-OS WSL mount, unreadable storage                   | Missing `agy` CLI (watch-only), cross-OS WSL mount, custom `agyHome` watch-only note, unreadable storage            |

---

## Architecture & Component Design

```mermaid
flowchart LR
    UI["/podium SPA (4 Agents + Filter Strip + Scoped Claude Remote UI)"] --> Routes["/api/v1/agents, /sessions, /events"]
    Routes --> Hub["SessionHub"]
    Hub --> Codex["CodexDriver (Phases 1–2)"]
    Hub --> Claude["ClaudeDriver (Phases 3a–3b)"]
    Hub --> Copilot["CopilotDriver (Phase 4)"]
    Hub --> Agy["AgyDriver (Phase 4)"]

    Copilot -->|"Live Watch"| CopTail["JsonlTailer (<copilotHome>/session-state/*/events.jsonl)"]
    Copilot -->|"Lock Guard"| CopLock["inuse.<pid>.lock"]
    Copilot -->|"Managed Control"| AcpCtrl["AcpManagedSessionController + AcpClient"]

    Agy -->|"Live Watch"| AgyTail["JsonlTailer (<agyHome>/brain/*/transcript.jsonl)"]
    Agy -->|"Lock Guard"| AgyLock["presence/<id>.lock (flock / list fallback)"]
    Agy -->|"Managed Control"| AcpCtrl

    AcpCtrl --> CopBin["copilot --acp"]
    AcpCtrl --> AgyBin["agy acp --stdio"]
```

### 1. Shared Utilities Extracted

- **`src/agents/drivers/pathSafety.ts`** (tiny shared module eliminating duplication across Claude, Copilot, and Antigravity):
  - `SAFE_NATIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` and `isSafeNativeId(id)` (explicitly rejecting `..`).
  - `isCrossOsMount(dirPath, platform)` (handles both Linux `/mnt/<drive>/` and Windows `\\wsl$\` / `\\wsl.localhost\`; `claudeHookConfig.ts` re-exports/delegates to it).
  - `isPidAlive(pid)` (`process.kill(pid, 0)` with `EPERM` treated as alive, `ESRCH` dead).
- **`AgentDriver` optional hook (`src/agents/driver.ts`):**
  - Add optional `setOnPendingInteractionsChanged?(cb: () => void): void` to `AgentDriver`, and wire every registered driver automatically inside `SessionHub.registerDriver()` (eliminating per-driver `instanceof` checks in `ProxyServer`).

### 2. Shared ACP Client (`src/agents/drivers/acpClient.ts`)

Follows the exact dependency-injection and transport-abstraction conventions of `ClaudeStreamClient` and `CodexAppServerClient` so every JSON-RPC path is 100% unit-testable without spawning real CLIs:

- **`AcpTransport` interface:** `{ pid?: number; usesWindowsCmdWrapper?: boolean; send(line: string): void; close(): void; onLine(cb): void; onClose(cb): void }` (default `StdioAcpTransport` uses `buildCliSpawnSpec` + `terminateChildProcess` from `src/utils/cliSpawn.ts`).
- **`AcpClient` methods:**
  - `initialize(options?: { clientCapabilitiesMeta?: Record<string, unknown> }): Promise<AcpInitializeResult>` (30s timeout)
  - `listSessions(): Promise<AcpSessionSummary[]>` (10s timeout)
  - `loadSession(params: { sessionId: string; cwd: string; mcpServers?: unknown[] }): Promise<Record<string, unknown>>` (30s timeout)
  - `prompt(params: { sessionId: string; text: string }): Promise<AcpPromptResult>` (**no RPC timeout** — resolves only on turn completion/cancellation or child exit!)
  - `cancel(sessionId: string): void` (JSON-RPC notification `session/cancel`)
  - `closeSession(sessionId: string): Promise<void>` (best-effort 3s timeout)
  - `respondPermission(rpcId: string | number, outcome: AcpPermissionOutcome): void`
  - `close(): void`
- **Server→Client handlers:**
  - `onPermissionRequest(req: AcpPermissionRequest)`: forwards `session/request_permission` with preserved `rpcId` (`string | number`), `sessionId`, `toolCall`, and `options[]`.
  - `onSessionUpdate(sessionId: string, update: Record<string, unknown>)`: live activity callback (ignored while `loading === true` during `session/load` history replay; triggers immediate disk re-poll during active turns).
  - `onVendorNotification(method: string, params: Record<string, unknown>)`: delivers `github.com/copilot/sessionEvent` notifications (`assistant.turn_start`, `assistant.idle`, `session.idle`).
  - Unrecognized server→client JSON-RPC requests receive a clean JSON-RPC `-32601 Method not found` error response so the agent never hangs waiting for a reply.

### 3. Shared Managed ACP Session Controller (`src/agents/drivers/acpManagedController.ts`)

Eliminates duplicated managed-runtime state machines across `CopilotDriver` and `AgyDriver`:

- **Per-session runtime table (`Map<string, ManagedAcpRuntime>`):**
  - Single-flight `ensureRuntime(nativeId, cwd)` prevents duplicate spawns when concurrent calls race, and checks `this.disposed` after every `await` (closing the spawned child immediately if disposed mid-connect).
  - Validates `cwd` exists on disk before spawning (`503 runtime_unavailable` if missing).
  - **Pre-send external lock re-check (both on cold spawn AND before reusing an already-open idle runtime):** invokes `checkExternalLock(nativeId)`. If an external client opened the session while our child sat idle, closes the idle child and throws `AgentControlError("session_busy", ...)` (`409`).
  - Also catches ACP `-32002` / `"not found"` / `"in use"` / `"busy"` errors from `session/load` when the session exists on disk and maps them to `409 session_busy`.
  - Enforces single-turn-at-a-time (`409 turn_in_progress` if `runtime.turnInFlight` is true; `400 unsupported` if `input.mode === "steer"`).
- **Non-blocking `sendMessage` lifecycle:**
  - Once `ensureRuntime` succeeds, sets `runtime.turnInFlight = true`, `runtime.interruptRequested = false`, `runtime.status = "running"`, emits `session_upsert`, kicks off `client.prompt({ sessionId: nativeId, text })` **without awaiting turn completion**, and returns `{ action: "started" }` immediately (matching `CodexDriver` and `ClaudeDriver` HTTP semantics!).
  - Background `.then / .catch / .finally` on the `prompt` promise triggers a final `onPollDisk(nativeId)`, resolves status to `"idle"` (or `"error"` if failed and `!runtime.interruptRequested`), resets the **60-second** idle timer (`DEFAULT_IDLE_TIMEOUT_MS = 60_000`, matching `ClaudeDriver` and `CodexDriver` so AM releases `inuse.<pid>.lock` quickly after a turn finishes), and emits `session_upsert`.
- **ACP Permission Option ↔ Podium `ApprovalAction` Mapping:**
  - Inspects `req.options` (`kind`: `allow_once`, `allow_always`, `reject_once`, `reject_always`):
    - `accept` → `allow_once` option
    - `accept_session` → `allow_always` option (only included in `pending.actions` when offered, with `sessionScopeSummary` displaying that option's `name` and `sessionScopeRules: [option.name]`). Podium labels this **Allow and remember** and shows the agent-supplied scope. The agent decides how long this permission lasts.
    - `decline` → `reject_once` (or `reject_always` fallback)
    - `cancel` → always offered; replies `{ outcome: { outcome: "cancelled" } }` AND sets `runtime.interruptRequested = true` AND sends `session/cancel` to abort the turn cleanly.
  - `respondInteraction`:
    - Handles `{ kind: "approval", decision }` and `{ kind: "cancel" }` (mapped to cancel decision above).
    - Rejects `{ kind: "user_input", ... }` with `AgentControlError("unsupported", ...)` (`400`).
  - Extracts rich approval card details (`kind`: `command_approval` vs `file_change_approval`, `title`, `command`, `detail`, `cwd`) from `toolCall.kind`, `toolCall.title`, `toolCall.rawInput`, and `toolCall.args`.
  - Globally unique `requestId`: `${nativeId}:acp:${connSeq}:${rpcId}`.
- **Unified `interruptTurn(nativeId)`:**
  - Requires an active managed runtime with `turnInFlight` or pending interactions (else throws `AgentControlError("turn_not_running", ...)` → `409`).
  - Marks `runtime.interruptRequested = true`.
  - Cancels any pending permission requests (`outcome: "cancelled"`, emits `interaction_resolved` with `outcome: "cancelled"`).
  - Sends `session/cancel` notification.
- **Crash / Dispose:** On unexpected child exit or `dispose()`, expires every pending interaction for that runtime (`outcome: "expired"`), clears timers, calls `onPendingInteractionsChanged()`, transitions status (`"error"` if a turn was running and not interrupted, else `"idle"`), and drops the runtime so `controlMode` returns to `"discovered"`.

### 4. Configuration, Types, & Registration

1. **New VS Code settings** (`package.json` with `scope: "application"` + `src/utils/config.ts`):
   - `agent-maestro.copilotHome`: optional override for Copilot CLI home (defaults to `COPILOT_HOME` or `~/.copilot`).
   - `agent-maestro.agyHome`: optional override for Antigravity CLI data directory (defaults to `~/.gemini/antigravity-cli`).
2. **`AgentId` extension:**
   - `src/agents/types.ts`, `src/server/schemas/podium.ts`, `web/src/types.ts`:
     `export type AgentId = "codex" | "claude" | "copilot" | "antigravity";`
   - Update `parseSessionId()` in `src/agents/types.ts`.
3. **`ProxyServer.ts`:**
   - Register `[new CodexDriver(...), new ClaudeDriver(...), new CopilotDriver(...), new AgyDriver(...)]` in `createDefaultSessionHub()`.
   - Bind `setOnPendingInteractionsChanged` generically for every registered driver in `bindSessionHubListeners()`.
   - Add `getCopilotHome` and `getAgyHome` options to `ProxyServerOptions` for clean isolated tests.

### 5. Web UI Updates (`web/src/`)

1. **Observable-Lock Retry Handling (`Composer.tsx`):**
   - Replace the hardcoded `fresh.agentId === "claude"` check in `handleRetryLockCheck()` with an agent helper `hasObservableExternalLock(agentId)` (returns `true` for `"claude"`, `"copilot"`, and `"antigravity"`, `false` only for `"codex"` whose writer lock cannot be probed without attempting resume) and show an agent-accurate notice (e.g., `fresh.lockReason || "Still open in another window — close it to send messages here."`).
2. **Claude Remote-Approval Visibility Gating (`SessionSidebar.tsx`, `Composer.tsx`, `RemoteApprovalModal.tsx`):**
   - Determine `claudeInstalled` from `agents.find((a) => a.id === "claude")`: `Boolean(claudeAgent?.installed || claudeAgent?.storageReadable || sessions.some((s) => s.agentId === "claude"))`.
   - In `SessionSidebar.tsx` header:
     - `claudeHook.state === "installed"` → show `Away: On/Off` switch + settings gear (always accessible globally once opted in).
     - `claudeHook.state` is a warning/repair state (`port_mismatch`, `secret_mismatch`, `secret_locked`, `invalid_settings`, `unsupported`) **and** `claudeInstalled` → show `Hook` warning pill so users can repair/inspect.
     - `claudeHook.state === "not_installed"` (or `!claudeInstalled`) → **render nothing in the sidebar header**. Users with an external busy Claude session opt in from the contextual inline banner in `Composer.tsx`.
   - In `Composer.tsx`:
     - `showClaudeHookHint` already requires `session.agentId === "claude" && session.lockState === "busy"`, so non-Claude machines never see the banner without needing extra props.
   - In `RemoteApprovalModal.tsx`:
     - Keep `[data-remote-approval-trigger]` on sidebar triggers AND add `[data-modal-focus-fallback]` on the sidebar refresh/theme button as well as `TranscriptPane`'s mobile Back button so closing the modal after installing or uninstalling always restores focus to a visible interactive control even when the sidebar `Remote` button is omitted.
3. **Compact Multi-Agent Filter Strip & Search Aliases (`SessionSidebar.tsx`, `TranscriptPane.tsx`):**
   - Export concise agent display metadata (`codex` → `Codex`, `claude` → `Claude`, `copilot` → `Copilot`, `antigravity` → `Agy` with search aliases `["antigravity", "agy"]`).
   - When 2+ distinct agents exist in `sessions`, render a compact single-row filter pill strip (`All` + each present agent) under the search input using the existing minimal Slate + Indigo aesthetic; reset selection to `"all"` if the filtered agent disappears.
   - Update empty-state copy in `SessionSidebar.tsx` and `TranscriptPane.tsx` to cover Codex, Claude Code, Copilot, and Antigravity.
4. **Docs & Changeset:**
   - Update `docs/README.md` with the Phase 4 design record entry and add a minor `.changeset/` note when Phase 4 implementation lands.

---

## Security & Robustness Considerations

1. **Path Traversal & Symlink Safety:** Both `CopilotDriver` and `AgyDriver` validate `nativeId` with shared `isSafeNativeId()` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, explicitly rejecting `..`) and verify non-symlink targets (`lstat`) before reading.
2. **Workspace Trust & `cwd` Verification:** Because Phase 4 only resumes existing user-initiated sessions (`session/load`, no `session/new`), ACP child processes strictly spawn in the session's recorded `cwd` and fail with `503 runtime_unavailable` if that directory no longer exists.
3. **Environment Isolation & Permission Safety:**
   - `CopilotDriver` passes `COPILOT_HOME` when resolved/configured so `copilot --acp` reads/writes the exact `<copilotHome>` watched by the driver.
   - Neither driver ever passes `--allow-all-tools` or `--dangerously-skip-permissions` — user permissions remain enforced via ACP `session/request_permission`.
4. **Bounded I/O:**
   - All live watching uses `JsonlTailer` (byte-offset incremental reads, immediately closed file descriptors) with bounded hot-tail caps (max 12 hot tails + actively viewed sessions, matching `CodexDriver` and `ClaudeDriver`).
   - Zero background I/O when Podium has no SSE subscribers (`SessionHub` lazy watcher lifecycle).

---

## Testing & Verification Strategy

1. **Unit Tests (Mocha + Node `assert`, zero real CLI quota):**
   - `src/test/agents/acpClient.test.ts`: JSON-RPC framing (chunked UTF-8, partial lines), `initialize`, `session/list`, `session/load`, `session/prompt` (long-running without 30s timeout), `session/cancel`, `session/close`, `session/request_permission` (numeric & string IDs), unknown server requests (`-32601`), child crash & timeout rejection.
   - `src/test/agents/copilotDriver.test.ts`: discovery (skipping empty `vscode-agent-host` dirs & zero-message `events.jsonl`), `workspace.yaml` parsing, `updatedAt = max(yaml, mtime)`, event normalization (`user.message` memory filter, `assistant.message` reasoning + commentary + final, `tool.execution_start`/`complete` with `{ message, code }` error objects & `shellExecution.exitCode`, `permission.requested`/`completed` status), `inuse.<pid>.lock` live vs dead PID + Windows wrapper PID fallback + bidirectional WSL cross-OS degradation, live tailing & truncation reset.
   - `src/test/agents/copilotDriverControl.test.ts`: managed ACP control via injected fake `AcpTransport` — non-blocking follow-up turn, single-turn `409 turn_in_progress`, `steer` `400 unsupported`, `session/request_permission` (`accept`, `accept_session` gated on `allow_always`, `decline`, `cancel`, `user_input` `400 unsupported`), unified `interruptTurn` (`running` and `waiting_approval`), external PID lock `409 session_busy` (including re-check on idle runtime) & Retry recovery, `-32002` load busy mapping, 60s idle timeout `session/close`, crash/dispose expiry.
   - `src/test/agents/agyDriver.test.ts`: discovery (`brain/` + `annotations/*.pbtxt` + `history.jsonl` + cached `session/list` `cwd` hydration), `transcript.jsonl` normalization (`<USER_REQUEST>` unwrapping, `PLANNER_RESPONSE` + FIFO `GENERIC` tool-result pairing including permanent `RUNNING` background steps and `CANCELED` steps, quoted arg unwrapping, `SYSTEM_MESSAGE`/`CHECKPOINT` filtering, `ERROR_MESSAGE`), presence lock busy detection & WSL degradation, live tailing.
   - `src/test/agents/agyDriverControl.test.ts`: managed ACP control via injected fake `AcpTransport` — non-blocking follow-up, permission request with string RPC ID (`allow_once`/`reject_once`, omits `accept_session`), unified `interruptTurn`, external presence lock `409 session_busy` (cold & idle re-check) & Retry recovery, 60s idle release, crash/dispose expiry.
   - Update `src/test/agents/sessionHub.test.ts` and `src/test/server/podiumControlRoutes.test.ts` for `"copilot"` and `"antigravity"` routing & `AgentInfo`.
2. **Live Browser E2E Tests (`.agents/skills/podium-e2e/SKILL.md`):**
   - Extend `/podium-e2e` with **Phase 4a (GitHub Copilot CLI)**, **Phase 4b (Antigravity CLI)**, and **4-Agent UI & Claude Remote gating** scenarios:
     - **Copilot CLI:** isolated `COPILOT_HOME` (`agent-maestro.copilotHome`), seed external `copilot -p` session → live appearance in `/podium` → managed ACP follow-up → inline ACP permission approval card (`Accept`) → `Stop` interrupt (`session/cancel`) → external `inuse.<pid>.lock` `409` busy + Retry stays locked while alive and recovers once released.
     - **Antigravity CLI:** seed real `agy -p` session → live appearance in `/podium` (clean unwrapped prompt + reply) → managed ACP follow-up → inline ACP permission card (`Accept`) → `Stop` interrupt (`session/cancel`) → external `flock` on `presence/<id>.lock` `409` busy + Retry stays locked while held and recovers once unlocked → clean up probe session via `agy conversations clean --yes <id>`.
     - **Multi-agent UI:** agent filter pills switch cleanly; sidebar header hides `Remote` when Claude hook is `not_installed` while preserving contextual opt-in banner inside external Claude sessions.
