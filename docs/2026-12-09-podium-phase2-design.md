# Podium Phase 2 Design (Codex Interactive Control), 2026-12-09

> **Status:** Implemented on `v3` (Phase 2). Baseline: `v3` (`95fbd5d`, Phase 1 Live Watch MVP implemented). See [v3 Requirements](v3-requirements.md) and [Phase 1 Design](2026-12-09-podium-phase1-design.md).

## Problem & Phase 2 Goal

Phase 1 lets a developer watch local Codex sessions in real time from `/podium`, but every session is read-only. When stepping away from the desk, the user also wants to:

1. **Send follow-up messages** to an idle Codex session.
2. **Steer** an active turn mid-flight (`turn/steer`) or **interrupt** it (`turn/interrupt`).
3. **Approve, decline, or answer** interactive requests (command execution approvals, file-change approvals, and structured user-input questions) directly from a phone or another computer.

Phase 2 adds full interactive control for Codex on top of the Phase 1 multi-agent hub (`SessionHub`, `AgentDriver`, SSE stream, `/podium` SPA) using **only official `codex app-server` JSON-RPC protocols** — no `CODEX_CLI_PATH` hijacking, no Electron Desktop injection, and no native C++ addons.

## Scope & Non-goals (Phase 2)

In scope:

- **Shared Daemon attach (`attached`, only for already-loaded daemon threads):** On Unix/macOS, if a local `codex app-server daemon` socket (`<codexHome>/app-server-control/app-server-control.sock`) is active and the target `threadId` is **already present in the daemon's `thread/loaded/list`**, connect directly to the daemon Unix socket over WebSocket JSON-RPC for true multi-client co-control.
- **On-demand Managed `app-server` (`managed`, zero-config default):** For all other unlocked threads, lazily spawn `codex app-server --stdio` when the user sends a message, supporting `thread/resume`, `turn/start`, `turn/steer`, `turn/interrupt`, and interactive approvals/questions; automatically release the child process after an idle grace period so local Codex Desktop is never locked out.
- **Graceful writer-lock handling (`session_busy`).** Phase 2 keeps live watch active and offers Retry after a writer conflict. The later [external reply path](2026-12-14-podium-external-session-reply-design.md#codex-delivery) uses the original writer's native queue for eligible idle sessions.
- **Agent-agnostic interactive API & UI:** Extend `AgentDriver`, `SessionHub`, `UnifiedSession`, REST endpoints, SSE transport, and `/podium` UI with approval/question cards and a bottom composer so Phase 3 (Claude Code) and Phase 4 (Copilot / ACP) plug into the exact same API and UI.

Deferred (explicitly out of Phase 2):

- [New Chat](2026-12-11-podium-new-chat-design.md) was added after Phase 2.
- [Session Fork](2026-12-11-podium-session-fork-design.md) later added a way to continue from saved history. The original process keeps its running tools and background work.
- **Hijacking Codex Desktop's private stdio child** (`CODEX_CLI_PATH` wrapper / Electron IPC patching).
- Claude Code and GitHub Copilot drivers (Phases 3 & 4).

## Codex Runtime & Writer-Lock Reality

Verified empirically against local `codex-cli 0.172.0` and informed by reviewing open-source Codex integrations (T3 Code, HAPI, Vibe Kanban, Orbis, Tuvis, `codexctl`):

1. **Private child vs. shared daemon:** By default, Codex Desktop (and the VS Code Codex extension) spawns a **private** `codex app-server --stdio` child process over stdin/stdout pipes rather than connecting to `app-server-daemon`. Only clients explicitly connected to the shared daemon (`codex app-server daemon start` / `codex --remote unix://`) share in-memory threads without lock conflicts.
2. **Thread writer lock (`<codexHome>/thread-writer-locks/<threadId>.lock`):**
   - Codex acquires an OS-level exclusive lock as soon as a process loads a thread via `thread/start` or `thread/resume` — **even while the thread is idle** (not only while running).
   - Calling `thread/unsubscribe` does not immediately evict the thread from `thread/loaded/list`; the lock persists until the owning process evicts it or exits.
   - A second `app-server` calling `thread/resume` receives JSON-RPC error `-32600`: `thread <id> already has an active writer`. Calling `turn/interrupt` from another `app-server` fails with `thread not found`.
3. **Consequences for AM's design:**
   - **Never pre-resume on view.** Opening a session in `/podium` continues using Phase 1's read-only `JsonlTailer` so viewing a thread never steals a lock from Codex Desktop.
   - **Never load an idle thread into a long-lived daemon.** Because `thread/unsubscribe` does not drop the lock on a persistent daemon, calling `thread/resume` on the shared daemon for an unloaded thread would permanently lock out Codex Desktop until the daemon exits. Therefore `attached` mode is used **only when the target thread is already in the daemon's `thread/loaded/list`**; every other thread uses a short-lived `managed` child.
   - **Acquire lazily, release promptly.** In `managed` mode, AM spawns one lightweight `codex app-server --stdio` per actively controlled thread only when the user sends a message. Once the turn returns to `idle` with no pending interactions for an idle window (default 60s), AM terminates that managed child so the OS releases its lock immediately.

```mermaid
flowchart LR
    UI["/podium Composer & Interaction Cards"] --> Routes["POST /api/v1/sessions/:id/{messages,interrupt,interactions/:reqId}"]
    Routes --> Hub["SessionHub"]
    Hub --> Codex["CodexDriver"]

    Codex -->|"Unix daemon has thread<br/>in thread/loaded/list"| Proxy["Mode A (attached)<br/>Unix socket WebSocket RPC"]
    Codex -->|"Unloaded thread;<br/>lazy on send"| Managed["Mode B (managed)<br/>codex app-server --stdio<br/>(auto-released after idle)"]
    Codex -->|"Read-only watch / busy"| Tailer["Phase 1 JsonlTailer<br/>(zero lock acquisition)"]

    Proxy <--> Daemon["Shared codex app-server daemon"]
    Managed -.->|"already has an active writer"| Busy["409 session_busy<br/>(disable composer, keep live watch)"]
```

## Protocol & Domain Extensions

### 1. Separating Pending Interactions from JSONL `seq` (`src/agents/types.ts`)

Phase 1's `UnifiedEvent` sequence (`seq`) and SSE `Last-Event-ID` cursor are strictly owned by the persisted JSONL transcript (`JsonlTailer`), which can emit `reset` on truncation and monotonically drops any event with `seq <= highestSentSeq`.

Because interactive prompts (`interaction_request`) are **ephemeral runtime state** that never appear in rollout JSONL, mixing them into `UnifiedEvent.seq` would either collide with tailer sequence numbers, break monotonic `highestSentSeq` filtering, or lose pending cards on JSONL `reset`.

Instead, Phase 2 keeps interactions completely separate from `UnifiedEvent.seq`:

```ts
export type InteractionKind =
  "command_approval" | "file_change_approval" | "user_input";

export type ApprovalAction = "accept" | "accept_session" | "decline" | "cancel";

export interface InteractionOption {
  id: string;
  label: string;
  description?: string;
}

export interface InteractionQuestion {
  id: string;
  header: string;
  question: string;
  options: InteractionOption[];
  allowCustomAnswer?: boolean;
  isSecret?: boolean;
}

export interface PendingInteraction {
  /** Globally unique across child processes/threads (e.g. `${nativeId}:${connSeq}:${rpcId}`). */
  requestId: string;
  sessionId: string;
  turnId?: string;
  ts: string;
  kind: InteractionKind;
  title: string;
  detail?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  actions?: ApprovalAction[];
  questions?: InteractionQuestion[];
}

export interface InteractionResolution {
  requestId: string;
  sessionId: string;
  outcome:
    | "accepted"
    | "declined"
    | "cancelled"
    | "answered"
    | "resolved_elsewhere"
    | "expired";
}
```

- **Driver storage:** Each driver maintains an in-memory `pendingInteractions: Map<string, PendingInteraction>` independent of `JsonlTailer` (unaffected by JSONL `reset`).
- **Session snapshot hydration:** `UnifiedSession` adds optional non-breaking fields:
  - `pendingInteractions?: PendingInteraction[]` — populated on `GET /api/v1/sessions`, `GET /api/v1/sessions/:id`, and global `session_upsert` deltas so page reload/reconnect and sidebar badges immediately reflect pending approvals.
  - `lockState?: "available" | "busy"` — set to `"busy"` when a write hits another active writer; cleared only when the user clicks Retry (which unlocks the composer locally without pre-resuming) or on the next send attempt.
  - `lockReason?: string` — short human-readable tooltip for the locked composer (e.g., `"Open in another Codex window — live watch only"`).
- **Cursorless SSE delivery (`SessionStreamEvent`):** Extend `SessionStreamEvent` with two non-sequenced variants:
  - `{ kind: "interaction_request"; interaction: PendingInteraction }` → emitted as SSE `event: interaction_request` **without an `id:` line** (never advances `highestSentSeq` or `Last-Event-ID`).
  - `{ kind: "interaction_resolved"; resolution: InteractionResolution }` → emitted as SSE `event: interaction_resolved` **without an `id:` line**.
  - When a client opens the per-session SSE stream, replay all currently pending interactions for that session right after initial `UnifiedEvent` hydration.
- **Authoritative status source:**
  - While an active `managed` or `attached` runtime connection exists for a thread, runtime notifications (`turn/started`, `turn/completed`, `thread/status/changed`) plus `pendingInteractions` (`waiting_approval` / `waiting_question`) are authoritative for `session.status`.
  - When no runtime connection exists, fall back to Phase 1's JSONL mtime/turn heuristic.

Capabilities reported per Codex session:

- When `codex` CLI is available and `lockState !== "busy"`:
  - `sendMessage: true`, `steerTurn: true`, `approveInteraction: true`, `interruptTurn: true`, `forkSession: false`.
- When `codex` CLI is unavailable or `lockState === "busy"`:
  - Write capabilities report `false` (`discoverSessions` and `liveTail` remain `true`).

### 2. Optional Write Methods on `AgentDriver` (`src/agents/driver.ts`)

Keep write operations optional so read-only drivers remain minimal:

```ts
export interface SendMessageInput {
  text: string;
  /** Default "auto": steer if a turn is currently running, otherwise start a new turn. */
  mode?: "auto" | "start" | "steer";
  expectedTurnId?: string;
}

export interface SendMessageResult {
  action: "started" | "steered";
  turnId?: string;
}

export type InteractionReply =
  | { kind: "approval"; decision: ApprovalAction }
  | { kind: "user_input"; answers: Record<string, string[]> };

export interface AgentDriver {
  // ...Phase 1 methods...
  getPendingInteractions?(nativeId: string): PendingInteraction[];
  sendMessage?(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult>;
  interruptTurn?(nativeId: string): Promise<void>;
  respondInteraction?(
    nativeId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void>;
  /** Terminate managed/proxy runtimes on server shutdown (separate from `stopWatching`). */
  dispose?(): void;
}
```

Typed domain errors (`AgentControlError`) map cleanly to HTTP status codes in routes:

- `session_not_found` → `404`
- `unsupported` → `400`
- `session_busy` (writer lock held elsewhere) → `409`
- `interaction_not_found` (already answered/expired) → `409`
- `turn_not_running` (interrupt called while idle) → `409`
- `runtime_unavailable` (`codex` CLI missing or crashed) → `503`

## REST API Endpoints (`src/server/routes/podiumRoutes.ts`)

All new routes sit under `/api/v1/sessions/*` and inherit existing Admin API Key / `HttpOnly` cookie auth and same-origin guard:

| Method | Path                                           | Request Body                                                                                        | Responses                                                                     |
| ------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `POST` | `/api/v1/sessions/:id/messages`                | `{ text: string (trimmed 1..65536), mode?: "auto" \| "start" \| "steer", expectedTurnId?: string }` | `200 { action, turnId? }`, `400`, `404`, `409` (`session_busy`), `500`, `503` |
| `POST` | `/api/v1/sessions/:id/interrupt`               | `{}` (optional)                                                                                     | `200 { interrupted: true }`, `404`, `409`, `500`, `503`                       |
| `POST` | `/api/v1/sessions/:id/interactions/:requestId` | `{ kind: "approval", decision }` or `{ kind: "user_input", answers }`                               | `200 { resolved: true }`, `400`, `404`, `409`, `500`, `503`                   |

Note: `POST /messages` does not short-circuit on cached `lockState === "busy"` — it always delegates to the driver to re-probe `thread/resume`, so clicking Retry in the UI recovers as soon as the competing Codex window closes.

## `CodexAppServerClient` (`src/agents/drivers/codexAppServerClient.ts`)

Zero external dependencies — uses Node's built-in `child_process.spawn` (for `managed` stdio children) and built-in `net` + RFC 6455 WebSocket framing over Unix domain sockets (for `daemon` mode, since `codex app-server daemon` listens via `--listen unix://` WebSocket JSON-RPC; Codex's wire format omits `"jsonrpc": "2.0"`):

1. **Cross-platform spawn (macOS / Linux / Windows):**
   - Resolve `codex` executable safely. On Windows (`process.platform === "win32"`), handle npm-installed `codex.cmd` wrappers cleanly (Node 22+ throws `EINVAL` on direct `.cmd` spawn without shell) by resolving a native `.exe` if present or spawning `.cmd`/`.bat` via `cmd.exe /d /s /c` (or `shell: true`).
   - Strip `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` from child env so managed sessions are never misattributed as Desktop.
2. **Handshake:** Send `{ id: 1, method: "initialize", params: { clientInfo: { name: "agent-maestro-podium", version } } }`, wait for response, then send notification `{ method: "initialized" }`.
3. **Two transports behind one client:**
   - **Attached daemon (`mode: "daemon"`):** Unix/macOS only (skipped on `win32`). When `<codexHome>/app-server-control/app-server-control.sock` exists, connect directly to the Unix socket via WebSocket JSON-RPC and query `thread/loaded/list`. Use this client **only for threads already in `thread/loaded/list`** (subscribe via `thread/resume` with `{ threadId, excludeTurns: true }` only for those loaded threads). Closing the client closes only AM's WebSocket connection, never the daemon.
   - **Managed child (`mode: "managed"`):** For any thread not already loaded in the daemon, spawn one lightweight `codex app-server --stdio` per actively controlled thread on first write. Closing that thread's child after idle timeout guarantees deterministic OS lock release without affecting any other running thread.
4. **Request & Notification Handling:**
   - `sendMessage(nativeId, { text, mode })`:
     - Select `attached` if `nativeId` is currently loaded in a live daemon; otherwise acquire a `managed` child for `nativeId`.
     - Call `thread/resume` with `{ threadId: nativeId, excludeTurns: true }` (retrying without `excludeTurns` only on JSON-RPC `-32602` invalid-params) — **never pass `approvalPolicy` or `sandbox` overrides**, preserving the thread's original security settings. If `attached` resumes an already-active thread (`thread.status.type === "active"`), backfill `activeTurnId` via `thread/turns/list` (`limit: 1`) or incoming `item/*` notifications.
     - If `thread/resume` fails with `already has an active writer`, close the newly spawned managed child, mark `lockState: "busy"` / `lockReason`, emit `session_upsert`, and throw `AgentControlError("session_busy", ...)`.
     - If a turn is running (`activeTurnId` known) and `mode !== "start"`, call `turn/steer` (`{ threadId, expectedTurnId: activeTurnId, input: [{ type: "text", text }] }`). If `turn/steer` fails because the turn just ended and `mode === "auto"`, fall back to `turn/start`.
     - Otherwise call `turn/start` (`{ threadId, input: [{ type: "text", text }] }`).
   - `interruptTurn(nativeId)`:
     - Call `turn/interrupt` (`{ threadId, turnId: activeTurnId }`).
   - **Server → Client approval & question requests:**
     - Handle v2 requests `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, and `item/tool/requestUserInput`. Any unsupported server request receives a JSON-RPC error response (and logs the method at `warn`) so Codex never hangs waiting on an unanswered request.
     - For `item/fileChange/requestApproval` (which carries `itemId`, `reason`, `grantRoot` without file paths), enrich `detail` with cached paths from preceding `item/started` (`fileChange`) or `item/fileChange/patchUpdated` notifications when available, otherwise display `reason`/`grantRoot`.
     - Mint a globally unique `requestId` (`${nativeId}:${connSeq}:${rpcId}`) so concurrent managed child processes never collide on per-process JSON-RPC IDs.
     - Store `{ rpcId, client, method, pending }` in the driver's pending-interaction map, emit cursorless `interaction_request` SSE event + `session_upsert` (updating `status` to `waiting_approval` / `waiting_question` and `pendingInteractions`).
     - On `POST .../interactions/:requestId`, map our reply to Codex's exact wire schema:
       - Command / File approval: `"accept" → "accept"`, `"accept_session" → "acceptForSession"`, `"decline" → "decline"`, `"cancel" → "cancel"`.
       - User input: `{ answers: { [questionId]: { answers: string[] } } }`.
     - Write `{ id: rpcId, result }` back to `app-server`, remove from the pending map, emit `interaction_resolved` + `session_upsert`.
     - Also handle `serverRequest/resolved` notification (e.g., answered from another client on a shared daemon) to immediately clear the pending map entry and dismiss the card on `/podium`.
5. **Transcript Deduplication & Low Latency:**
   - Keep **rollout JSONL (`JsonlTailer`) as the single source of truth for persisted transcript messages and tool items** (zero duplicate bubbles).
   - Trigger an immediate `JsonlTailer` poll upon `item/completed` and `turn/completed` notifications so `/podium` renders new items with near-zero latency instead of waiting for `fs.watch` debounce.
6. **Lifecycle & Clean Teardown (Decoupled from File Watchers):**
   - Runtime lifecycle is intentionally independent of `startWatching()` / `stopWatching()`: closing all browser tabs stops directory watchers after the idle grace period, but **never kills a managed child with an active turn or pending interaction**; if the user reopens `/podium`, pending interactions and runtime state are still intact.
   - Managed child idle timer (default 60s after `turn/completed` with zero pending interactions) closes stdin / terminates the child cleanly, releasing `thread-writer-locks/<id>.lock`.
   - If a child exits unexpectedly while interactions are pending, clear those entries and emit `interaction_resolved` with `outcome: "expired"` so the UI never leaves zombie cards.
   - On `SessionHub.dispose()` / extension deactivation, call `driver.dispose?.()` to close all spawned proxy/managed children cleanly (never terminating a shared daemon).

## Frontend UX Changes (`web/`)

Keep `/podium` minimal, mobile-first, and driven entirely by `session.capabilities`, `session.lockState`, and interaction SSE events:

1. **Bottom Composer (`web/src/components/Composer.tsx`):**
   - Multi-line auto-growing textarea with a Send button. `Enter` sends or steers when available. `Shift+Enter` inserts a line break. `Ctrl+Enter` and `Cmd+Enter` still send. Confirming input method composition never submits.
   - **Dynamic states:**
     - Only an idle session ready for a reply shows the placeholder `Work with Codex`. It sends with `mode: "start"` or, for a verified open client, [`externalReply`](2026-12-14-podium-external-session-reply-design.md).
     - A running steerable Codex session offers **Steer** and **Stop**. An explicit steer includes the observed `activeTurnId` as `expectedTurnId`. A mismatch returns `turn_not_running` and preserves the draft. The API accepts `expectedTurnId` only in `steer` mode.
     - A busy session without a verified external reply or pending receipt → The disabled textarea has a lock tooltip and a `Retry` button. The next send after unlocking re-probes Codex.
     - An idle session without a send or external reply capability keeps Send disabled.
2. **Interactive Approval & Question Cards (`web/src/components/InteractionCard.tsx`):**
   - Rendered in a dedicated interaction tray above the Composer (highlighted in the sidebar with an amber dot when `status` is `waiting_approval` or `waiting_question`).
   - **Command / File Approval card:** Shows reason, command / path preview, and touch-friendly buttons: **Accept**, **Accept for session**, **Decline**, **Cancel**. Disables while submitting and dismisses cleanly on `interaction_resolved`. Below 1024px the title and one row of actions frame the scrollable command, details and permission scope. For four choices, keep Accept and Decline in the row and put the other two in **More approval options**. Opening or closing the sheet leaves the request pending. Page between requests with the arrow buttons. Other requests stay mounted to keep answers and in-flight submissions. Wider screens keep the stacked tray.
   - **User Input Question card:** Renders each question with option buttons (plus custom text input when `allowCustomAnswer` is true, masked when `isSecret` is true) and a Submit button.
3. **Reload / Reconnect Safety:**
   - Initial session metadata (`session.pendingInteractions`) and cursorless SSE replay guarantee pending cards survive page refresh, mobile sleep/wake, and JSONL truncation `reset` without ever corrupting `highestSeqRef`.

## Codebase Layout (Phase 2 Delta)

```text
src/
├── agents/
│   ├── types.ts                      # + PendingInteraction, InteractionResolution, lockState, AgentControlError
│   ├── driver.ts                     # + optional getPendingInteractions, sendMessage, interruptTurn, respondInteraction
│   ├── sessionHub.ts                 # + write delegation & error propagation
│   └── drivers/
│       ├── codexAppServerClient.ts   # NEW: JSON-RPC client (Unix WebSocket daemon & stdio managed, Windows .cmd safe)
│       └── codexDriver.ts            # + loaded-only daemon attach, lazy managed runner, pending interaction map
├── server/
│   ├── schemas/podium.ts             # + interaction & message/interrupt Zod OpenAPI schemas
│   └── routes/podiumRoutes.ts        # + POST messages, interrupt, interactions/:requestId; cursorless interaction SSE
web/src/
├── types.ts                          # + PendingInteraction, InteractionResolution, lockState
├── api.ts                            # + sendMessage, interruptTurn, respondInteraction
└── components/
    ├── Composer.tsx                  # NEW: Send / Steer / Stop / disabled busy state + Retry
    ├── InteractionCard.tsx           # NEW: Command/File approval & question prompt cards
    └── TranscriptPane.tsx            # Mount InteractionCard tray + Composer
```

## Verification Plan

- **Unit tests (Mocha, fake stdio transport + isolated temp `CODEX_HOME`, zero live LLM quota):**
  - `codexAppServerClient.test.ts`: initialize/initialized handshake, request/response correlation, server-to-client approval request & response framing, Windows command resolution, process exit cleanup.
  - `codexDriverControl.test.ts`: daemon attach only for threads already in `thread/loaded/list` (unloaded threads go `managed`), lazy managed spawn on first `sendMessage` (never on view), `thread/resume` passes no approval/sandbox overrides, `already has an active writer` → `409 session_busy` & `lockState: "busy"`, `turn/steer` while running vs `turn/start` while idle, `turn/interrupt`, prefixed `requestId` isolation across concurrent threads, pending interactions preserved across JSONL `reset`, `serverRequest/resolved` remote dismissal, unexpected child exit marks pending interactions `expired`, idle lock release verified with a second `app-server` resuming afterward.
  - `podiumControlRoutes.test.ts`: REST route validation, auth/same-origin enforcement, status code mapping (`200` / `400` / `401` / `404` / `409` / `503`), cursorless `interaction_request` / `interaction_resolved` SSE frames do not disturb `highestSentSeq` / `Last-Event-ID` delivery of subsequent `UnifiedEvent`s.
- **Live Browser E2E (extending `.agents/skills/podium-e2e/SKILL.md`):**
  - Open `/podium` in Playwright against VS Code Insiders (`:33333`) on an unlocked Codex session.
  - Send a follow-up prompt from the `/podium` Composer → verify live turn starts, streams Work Log + reply, and completes without reload.
  - Trigger a command requiring approval → verify the approval card appears in `/podium`, click **Accept**, verify execution completes and card dismisses.
  - Test **Stop** (`turn/interrupt`) on a long-running sleep command → verify turn stops cleanly.
  - Hold a thread lock in a separate local `codex app-server --stdio` process → attempt to send from `/podium` → verify `409` disables the Composer with a blank placeholder and lock tooltip while live watch keeps working, and clicking Retry after closing the lock holder succeeds.
