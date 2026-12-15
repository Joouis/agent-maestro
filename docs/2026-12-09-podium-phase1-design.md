# Podium Phase 1 Design (Live Watch MVP), 2026-12-09

> **Status:** Implemented (Phase 1 MVP, commit `b3b6d00`). Baseline: `v3` (`1971524`). See [v3 Requirements](v3-requirements.md) and [Phase 2 Design](2026-12-09-podium-phase2-design.md).

## Problem & Phase 1 Goal

When working on a dev machine with **Codex Desktop** or **Codex CLI**, the user wants to open AM's web page (`/podium`) from a phone or another computer (directly or over VS Code Dev Tunnel) and watch conversations update in real time — without refreshing the page or changing how they launch Codex.

Phase 1 delivers this read-only MVP while locking in the **multi-agent architecture** (`AgentDriver`, `SessionHub`, normalized event stream, SSE/auth/static-hosting infrastructure, and the `web/` SPA) so Phases 2–4 plug in writes, approvals, Claude Code, and GitHub Copilot without rewriting the core or UI shell.

## Goals & Non-goals (Phase 1)

Goals:

- **Live watch for Codex Desktop & CLI:** Discover local Codex sessions and stream new turns, messages, reasoning summaries, and tool calls/outputs to `/podium` automatically.
- **Multi-agent foundation:** Route handlers, SSE transport, and `/podium` UI consume only agent-agnostic schemas (`UnifiedSession`, `UnifiedEvent`, `AgentInfo`).
- **Low-overhead watching on large histories:** Handle months of historical sessions (`~/.codex/sessions/YYYY/MM/DD/`) without watching every old directory or reparsing whole files.
- **Zero-deployment Web UI:** Serve bundled static assets from AM's existing Hono server at `/podium` (with `/` redirecting to `/podium`), using same-origin requests and `HttpOnly` cookie sessions when Admin API Key is set.
- **Cross-platform:** macOS and Windows primary, Linux supported; zero native C++ addons.

Non-goals (deferred to Phase 2+):

- Sending messages, steering, interrupting, or answering approval prompts (all Phase 1 sessions report write capabilities as `false`).
- Connecting to `codex app-server` daemon / spawning managed agent processes.
- Claude Code and GitHub Copilot drivers.
- WSL cross-filesystem discovery.

## Architecture Overview

```mermaid
flowchart LR
    Browser["Phone / Desktop Browser<br/>(/podium SPA)"] <-->|"HTTPS (Dev Tunnel) or HTTP localhost<br/>REST + SSE + HttpOnly Cookie"| Server["ProxyServer (Hono :23333)<br/>Origin Guard + Auth + Conditional Compress"]

    Server --> Static["Static Assets<br/>dist/web/ (/podium)"]
    Server --> Routes["/api/v1/auth/session<br/>/api/v1/agents<br/>/api/v1/events (Global SSE)<br/>/api/v1/sessions/* (REST + SSE)"]

    Routes --> Hub["SessionHub<br/>(Index, Fan-out, Capabilities)"]
    Hub --> Codex["CodexDriver (Phase 1)<br/>Bounded Dir Watcher + Rollout Parser"]
    Hub -.-> Future["Phase 2–4 Drivers<br/>(Codex RPC, Claude, Copilot)"]
    Codex --> Tailer["Shared JsonlTailer<br/>(Byte-offset incremental read, no held fd)"]
```

## Core Domain Model (`src/agents/types.ts`)

All API responses are defined with Zod (`@hono/zod-openapi`) so `/openapi.json` stays authoritative.

### Agent Identity & Capabilities

```ts
export type AgentId = "codex" | "claude" | "copilot";

export interface AgentCapabilities {
  discoverSessions: boolean;
  liveTail: boolean;
  sendMessage: boolean;
  steerTurn: boolean;
  approveInteraction: boolean;
  interruptTurn: boolean;
  forkSession: boolean;
}

export interface AgentInfo {
  id: AgentId;
  displayName: string;
  installed: boolean;
  storagePath?: string;
  storageReadable: boolean;
  sessionCount: number;
  capabilities: AgentCapabilities;
  warnings: string[];
}
```

### Unified Session & Events

```ts
export type SessionControlMode = "discovered" | "attached" | "managed";
export type SessionStatus =
  "idle" | "running" | "waiting_approval" | "waiting_question" | "error";

export interface UnifiedSession {
  /** Globally unique within AM: `${agentId}:${nativeId}` */
  id: string;
  agentId: AgentId;
  nativeId: string;
  title: string;
  cwd: string;
  source: string; // e.g. "cli", "desktop", "vscode", "exec"
  controlMode: SessionControlMode;
  status: SessionStatus;
  capabilities: AgentCapabilities;
  createdAt: string;
  updatedAt: string;
}

export type ToolKind =
  | "command"
  | "file_read"
  | "file_edit"
  | "search"
  | "web"
  | "mcp"
  | "subagent"
  | "other";

export type AssistantMessagePhase = "commentary" | "final";

export type UnifiedEvent =
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "user_message";
      id: string;
      text: string;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "assistant_text";
      id: string;
      text: string;
      phase?: AssistantMessagePhase;
      delta?: boolean;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "assistant_thinking";
      id: string;
      text: string;
      delta?: boolean;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "tool_call";
      callId: string;
      name: string;
      kind: ToolKind;
      summary?: string;
      input?: unknown;
      meta?: Record<string, unknown>;
      status: "running" | "done" | "error";
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "tool_result";
      callId: string;
      output: string;
      isError?: boolean;
      exitCode?: number;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "turn_status";
      status: SessionStatus;
      error?: string;
    };
// Interactive prompts in Phase 2 use separate cursorless SSE events (`interaction_request` / `interaction_resolved`); see Phase 2 Design.
```

### `AgentDriver` Contract (`src/agents/driver.ts`)

```ts
export interface SessionDelta {
  type: "session_upsert" | "session_removed";
  session?: UnifiedSession;
  sessionId: string;
}

export type SessionStreamEvent =
  { kind: "event"; event: UnifiedEvent } | { kind: "reset" };

export interface AgentDriver {
  readonly id: AgentId;
  probe(): Promise<AgentInfo>;
  listSessions(limit?: number): Promise<UnifiedSession[]>;
  getSession(nativeId: string): Promise<UnifiedSession | undefined>;
  getEvents(nativeId: string, afterSeq?: number): Promise<UnifiedEvent[]>;
  watchSession?(nativeId: string): void;
  unwatchSession?(nativeId: string): void;
  /** Start background observation; only active while at least one client or warm window needs it. */
  startWatching(
    onSession: (delta: SessionDelta) => void,
    onEvent: (nativeId: string, streamEvent: SessionStreamEvent) => void,
  ): void;
  stopWatching(): void;
}
```

**On-demand watching:** `SessionHub` starts drivers' watchers lazily when the first SSE client connects and stops them after a short idle grace period (e.g., 60s) once the last SSE client disconnects. When Podium is not open, AM does zero background file-watching work.

## Scaling Strategy for Directory & File Watching

A busy developer accumulates hundreds or thousands of rollout files across many `YYYY/MM/DD/` subdirectories. Watching the entire tree recursively or scanning all files would waste file descriptors and CPU. We bound cost strictly:

1. **Bounded directory watch (Codex date layout):**
   - Codex writes sessions to `<codexHome>/sessions/YYYY/MM/DD/rollout-*.jsonl` (default `<codexHome>` = `process.env.CODEX_HOME || path.join(os.homedir(), ".codex")`, overridable via VS Code setting).
   - Never register recursive watchers over historical date folders. Watch only:
     - the top-level `sessions/` dir (detects new year),
     - current year & month dirs,
     - **today's and yesterday's `DD/` dirs** (handles midnight rollover and sessions started before midnight).
   - On startup / `listSessions`, traverse `YYYY` → `MM` → `DD` in **reverse lexicographical order** and stop after finding `N` visible sessions (default `N = 50`, configurable via `?limit=`).
   - Codex rollouts marked as subagents in the first header are excluded from the default list, live list updates and discovery count. They remain readable by ID. Ordinary forks and same-title sessions keep their own entries.
2. **Metadata-only indexing for list view:**
   - For each discovered rollout file not yet opened in chat view, stream prefix chunks (32 KB chunks, capped at 256 KB to accommodate `base_instructions` + `AGENTS.md` before the first `UserMessage`) plus `fs.stat().mtimeMs` and a 16 KB tail slice when recently modified. Never parse full multi-megabyte JSONL files just to render the sidebar.
3. **Byte-offset incremental tailing without held fds (`JsonlTailer`):**
   - Only sessions currently viewed by an SSE subscriber (plus files modified in the watched today/yesterday dirs) are tailed.
   - Each tailed file keeps `{ byteOffset, partialLine, nextSeq }` in memory.
   - On a `fs.watch` change event (debounced ~150 ms) — or a lightweight 2 s fallback `stat` check _only on currently active/viewed files_ (protects against missed Windows/macOS `fs.watch` events) — open the file, read `[byteOffset, size)`, **immediately close the fd**, split on `\n`, retain any trailing incomplete line in `partialLine`, and emit parsed events.
   - Closing the fd after each read prevents file-locking issues on Windows and keeps open fd count near zero regardless of session count.
   - If `size < byteOffset` (truncation/rewrite), reset offset to `0` and emit a `reset` event so clients re-fetch cleanly.

## Codex Rollout Normalization (`CodexDriver`)

The first `session_meta` record identifies the rollout in both discovery and live replay. A Codex child thread can inherit its parent's history, including another `session_meta`. Replaying that history must preserve the child's identity and the parent's original file mapping. Codex Desktop 0.177.4 can record `source: "vscode"` with `originator: "Codex Desktop"`. Prefer that explicit Desktop origin for both the list and transcript. Subagent markers still take precedence.

Verified against real `codex-cli 0.172.0` rollout files under `~/.codex/sessions/`:

| Rollout record                                                                                                                                      | Mapping to `UnifiedEvent` / Session state                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_meta`                                                                                                                                      | Populates `nativeId` (`id`), `cwd`, `source` (normalized from `source` / `originator`), `createdAt`.                                                                                                                                         |
| `event_msg` (`task_started`)                                                                                                                        | Emits `turn_status: "running"`.                                                                                                                                                                                                              |
| `event_msg` (`task_complete` / `turn_aborted`)                                                                                                      | Emits `turn_status: "idle"`.                                                                                                                                                                                                                 |
| `event_msg` (`item_completed`: `UserMessage`)                                                                                                       | Emits `user_message` (and sets session `title` from the first user message, truncated).                                                                                                                                                      |
| `event_msg` (`item_completed`: `AgentMessage`)                                                                                                      | Emits `assistant_text` (concatenating `content[].text`).                                                                                                                                                                                     |
| `event_msg` (`item_completed`: `Reasoning`)                                                                                                         | Emits `assistant_thinking` when `summary_text` or `raw_content` is non-empty (skips empty encrypted-only reasoning items).                                                                                                                   |
| `event_msg` (`item_completed`: `CommandExecution`)                                                                                                  | Emits `tool_call` (`name: "shell"`, `input: { command, cwd }`, `status: status === "failed" ? "error" : "done"`) + `tool_result` (`output: aggregated_output`, `exitCode`, `isError`).                                                       |
| `response_item` (`function_call` / `custom_tool_call`)                                                                                              | Emits `tool_call` (`status: "running"`) keyed by `call_id`, skipped if superseded by a `CommandExecution` for the same turn/call; paired with `function_call_output` / `custom_tool_call_output` to emit `tool_result` and mark done.        |
| `response_item` (`message` with `role: "developer"` / `"user"` / `"assistant"`), `world_state`, `turn_context`, `token_usage_record`, `token_count` | Filtered from chat transcript (prevents duplicate messages and hides system prompt boilerplate). Fallback: if an older Codex rollout lacks `event_msg:item_completed`, fall back to `response_item:message` (`role: "user" \| "assistant"`). |

**Status inference on initial load:** If the last `turn_status` record is `task_started` with no matching `task_complete` / `turn_aborted` and file `mtime` is recent (< 2 min), report `status: "running"`; otherwise report `idle` (prevents crashed sessions from appearing stuck forever). When Phase 2's live runtime connection is active for a thread, runtime notifications take precedence over this heuristic (see [Phase 2 Design](2026-12-09-podium-phase2-design.md#1-separating-pending-interactions-from-jsonl-seq-srcagentstypests)).

## HTTP, SSE, Auth & Origin Changes (`ProxyServer`)

### 1. Endpoints

| Method   | Path                          | Auth                               | Purpose                                                                                                                                                  |
| -------- | ----------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/`                           | None                               | Redirect `302` to `/podium`                                                                                                                              |
| `GET`    | `/podium`, `/podium/*`        | None (static shell)                | Serve bundled SPA from `dist/web/` (SPA fallback to `index.html`); API calls carry auth                                                                  |
| `GET`    | `/api/v1/auth/status`         | None                               | Returns `{ authRequired: boolean, authenticated: boolean, adminKeyConfigured: boolean }` so the SPA knows whether to show login or an info banner        |
| `POST`   | `/api/v1/auth/session`        | Admin Key (JSON body `{ apiKey }`) | Validates Admin Key via `constantTimeEqual`, sets `HttpOnly; SameSite=Strict; Path=/` session cookie (`Secure` when `X-Forwarded-Proto: https` or HTTPS) |
| `DELETE` | `/api/v1/auth/session`        | Cookie / Admin Key                 | Invalidates cookie session                                                                                                                               |
| `GET`    | `/api/v1/agents`              | Admin policy                       | Returns `AgentInfo[]` across registered drivers                                                                                                          |
| `GET`    | `/api/v1/events`              | Admin policy                       | Global SSE stream: `session_upsert`, `session_removed`, plus periodic `: keep-alive` comments                                                            |
| `GET`    | `/api/v1/sessions`            | Admin policy                       | Lists `UnifiedSession[]` (`?agentId=&limit=50`) sorted by `updatedAt` desc                                                                               |
| `GET`    | `/api/v1/sessions/:id`        | Admin policy                       | Single `UnifiedSession` metadata                                                                                                                         |
| `GET`    | `/api/v1/sessions/:id/events` | Admin policy                       | JSON array (`?afterSeq=0`) or SSE stream (`Accept: text/event-stream` or `?stream=1`, supports `Last-Event-ID`)                                          |

#### History paging

The current [events route](../src/server/routes/podiumRoutes.ts) supports optional turn windows for JSON snapshots and the initial SSE replay. Both keep the original ascending event sequence numbers. Drivers still read and normalize full histories. Limiting the window reduces transfer and initial rendering work.

- The Podium browser requests `stream=1&turnLimit=5` on first open. Count user prompts, including a turn still running. Multiple prompts sharing the same native turn ID count once. Keep tool events and the leading running status with the turn. For saved positions, `includeSeq` extends the window back to the selected turn. An optional `anchorKey` identifies the message or work step if the sequence changed. If that identifier has disappeared, use the latest window. Recovery depends on the stability of native identifiers. Legacy Codex messages without an ID use a digest of the role, text and record time. When the timestamp is missing, the digest uses an explicit turn ID if present.
- Scrolling up within 300 CSS pixels of the top or selecting **Load earlier messages** requests a JSON array with `turnLimit=10&beforeSeq=<oldest loaded seq>`. The upper bound is exclusive. The browser preserves the first visible message, leaves live updates subscribed and stops paging at sequence 1. It discards responses for a retired session or a reset stream.
- Without `turnLimit` the full history remains available. Valid limits range from 1 to 50. A positive `afterSeq` or `Last-Event-ID` always resumes all later events. A resume cursor beyond the current history head or a reset observed during the initial read triggers a reset before the replacement history and pending controls. The fresh window keeps the requested turn limit. Pending interactions are independent of the history limit.
- The primary forwards paging parameters to the owning AM. Older peers may still send their full history. The primary checks ordering and reapplies JSON page boundaries. An older page over the peer response limit is retried with fewer turns down to one. A single oversized turn remains unavailable through that page without taking the live connection offline.

### 2. Three Required Fixes in Existing `ProxyServer` Middleware

1. **Same-origin pass-through in `originMiddleware.ts`:**
   - Currently, any request with an `Origin` header fails with `403` unless `proxyServerCorsOrigins` lists it. Browsers send `Origin` on same-origin `POST` requests (like `POST /api/v1/auth/session`).
   - Fix: compute the request's effective origin from `X-Forwarded-Proto` + `X-Forwarded-Host` (falling back to request URL scheme + `Host`). Allow when `origin === requestOrigin` **in addition to** `proxyServerCorsOrigins`. Cross-origin browser pages remain blocked by default.
2. **Cookie session support in `authMiddleware.ts`:**
   - Browser `EventSource` cannot attach `Authorization` headers.
   - Maintain an in-memory `SessionTokenStore` (`Map<token, { expiresAt }>` using 32-byte `crypto.randomBytes`, 24h sliding TTL, cleared immediately whenever the Admin API Key changes or is cleared).
   - `readAdminCredentials` checks `Authorization: Bearer`, `x-api-key`, and the `am_session` cookie (the cookie is accepted only when `apiKeys.admin.status === "set"`).
   - Only direct local clients can use the keyless policy. Remote clients must authenticate to AM even if the tunnel has its own login. See [current access rules](../README.md#access-and-authentication).
3. **Bypass `compress()` on SSE responses:**
   - `ProxyServer.ts` applies `compress()` globally, which buffers small SSE frames.
   - Apply `compress()` conditionally so requests with `Accept: text/event-stream` or `?stream=1` (and `/api/v1/events`) skip compression.
   - Emit `: keep-alive\n\n` every 15 s on Podium SSE streams to keep Dev Tunnel and mobile cellular connections alive (consistent with [SSE heartbeats](2026-08-11-sse-heartbeats.md)).

## Frontend Design (`web/` → `dist/web/`)

- **Stack:** Independent pnpm workspace package in `web/` using **React 19 + Vite 8 + TypeScript + Tailwind CSS v4**, with `lucide-react` icons and `react-markdown` + `remark-gfm` for safe Markdown rendering. Completely isolated from VS Code extension Node/CJS dependencies.
- **Build & Packaging:**
  - Dev: `pnpm --dir web dev` runs Vite HMR with `/api` proxied to `http://127.0.0.1:23333`.
  - Build: root `pnpm build` / `build:prod` builds `web/` into `dist/web/` alongside `dist/extension.cjs`; `.vscodeignore` includes `dist/web/**`.
- **Responsive Layout:**
  - **Desktop (`>= 768px`):** Two-pane split — left session list sidebar (280–320 px), right live transcript pane.
  - **Mobile (`< 768px`):** Opening a conversation or New Chat adds one browser history entry above the session list. The header arrow and browser Back both return to the list. A cold session link seeds the list entry first. Session switches, reloads, and creating a session from New Chat reuse the detail entry. Touch devices below 1024px keep this behavior in landscape. Desktop session switches replace the selected URL in place.
- **UX Details:**
  - Auto-scroll to bottom when live events arrive, **pausing** auto-scroll if the user scrolls up (with a floating "Jump to latest" pill).
  - Collapsible **Turn Work Log** groups: intermediate reasoning (`assistant_thinking`), preamble updates (`phase: "commentary"`), and semantically classified tool cards (`command`, `file_read`, `file_edit`, `search`, `web`, `mcp`, `subagent`, `other`) stay expanded while a turn is running and auto-collapse into a single summary bar (e.g., `Worked · 4 steps · 2 commands, 2 reads`) once the final reply arrives, keeping mobile transcripts scannable.
  - The sidebar retains its running indicator. Beside the active work log’s step count, a green dot eases from 20% to 100% opacity over 1.5 seconds and back over the next 1.5 seconds. It stays solid with reduced motion. The title only shows action requests such as `Approval needed` or `Input needed`.
  - Individual tool cards inside a work log show their semantic badge, one-line `summary`, and `exitCode` badge when collapsed, expanding to full `Input` / `Output` on tap.
  - The transcript header shows the agent, machine when paired, and working directory. Hover over the agent for session ownership details. The composer indicates whether you can reply. A connection notice appears only while updates are interrupted. Automatic `EventSource` reconnect uses the `afterSeq` cursor.
  - Auth flow: on load, call `GET /api/v1/auth/status`; if `authRequired && !authenticated`, render a clean Admin API Key login screen.

## Codebase Layout

```text
src/
├── agents/
│   ├── types.ts              # AgentId, Capabilities, UnifiedSession, UnifiedEvent
│   ├── driver.ts             # AgentDriver interface
│   ├── jsonlTailer.ts        # Shared byte-offset incremental JSONL reader
│   ├── sessionHub.ts         # Multi-driver registry, on-demand watching, SSE fan-out
│   └── drivers/
│       └── codexDriver.ts    # Bounded ~/.codex/sessions discovery + rollout normalizer
├── server/
│   ├── middleware/
│   │   ├── authMiddleware.ts # + HttpOnly cookie session support
│   │   └── originMiddleware.ts # + same-origin pass-through
│   ├── routes/
│   │   ├── authRoutes.ts     # /api/v1/auth/{status,session}
│   │   ├── podiumRoutes.ts   # /api/v1/{agents,events,sessions/*}
│   │   └── staticRoutes.ts   # / -> /podium, /podium/* static serving
│   └── schemas/
│       └── podium.ts         # Zod OpenAPI schemas
web/                          # Independent React + Vite + Tailwind v4 SPA -> dist/web/
```

New VS Code setting (optional override):

- `agent-maestro.codexHome` (`string`, default `""` → uses `CODEX_HOME` env or `~/.codex`).

## Build vs. Adopt: Multi-Agent Hub Ecosystem Survey

Before locking in AM's `UnifiedEvent` contract and built-in `web/` SPA, we evaluated adopting or adapting existing open-source multi-agent web hubs rather than maintaining our own UI and event model:

| Project (2026-12)                                                                                                       | License      | Architecture & Focus                                                                                                                                  | Fit for Agent Maestro Podium                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[T3 Code](https://github.com/pingdotgg/t3code)** (~94k stars)                                                         | MIT          | Standalone full control plane: Effect RPC, Orchestration V2, 100+ contract modules, 400+ web components, Ghostty WASM, Git worktrees/PRs, Clerk/Relay | **Not a fit to embed.** Emulating its RPC contracts inside a VS Code extension would turn AM into a heavy server reimplementation and inflate the VSIX by tens of MB.                                                                        |
| **[Vibe Kanban](https://github.com/BloopAI/vibe-kanban)** (~29k stars)                                                  | Apache-2.0   | Rust server + SQLite + Kanban/worktree task orchestration + ts-rs WebSocket patches                                                                   | **Not a fit.** Task-board centric rather than live-watching existing Desktop/CLI sessions; tightly coupled to Rust server types.                                                                                                             |
| **[CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui)** (~15k stars)                                    | **AGPL-3.0** | Express + WebSocket + managed CLI sessions                                                                                                            | **License incompatible** with AM's MIT license; primarily manages its own spawned sessions.                                                                                                                                                  |
| **[HAPI](https://github.com/tiann/hapi)** (~5.6k stars)                                                                 | **AGPL-3.0** | Bun + custom Relay + mobile/web clients                                                                                                               | **License incompatible** with AM's MIT license; relies on proprietary relay/socket protocol.                                                                                                                                                 |
| **[ACP UI](https://github.com/formulahendry/acp-ui)** / **[acp-components](https://github.com/zvzuola/acp-components)** | MIT          | Thin clients for Agent Client Protocol (`acp`)                                                                                                        | **Scope gap.** ACP covers managed subprocess execution, not passive discovery/live-tailing of already-running Codex/Claude Desktop apps or HTTP `PermissionRequest` hooks (though AM plans an `AcpDriver` in Phase 4 for ACP-native agents). |

### Architectural Decision & AM's Differentiated Value

1. **Why AM builds its own lightweight contract + SPA:**
   - **Zero extra runtime or relay:** Users who already run VS Code + Agent Maestro get `/podium` inside the existing ~500 KB VSIX over VS Code's built-in Dev Tunnel — no standalone daemon, database, or third-party cloud relay required.
   - **Non-invasive workflow:** Unlike full IDE replacements (T3 Code, Vibe Kanban) that ask users to move into a new desktop app and worktree workflow, Podium **co-exists with the user's normal Codex/Claude/Copilot Desktop & CLI sessions** and acts as a lightweight remote companion when stepping away from the desk.
   - **License & maintainability:** Keeps the entire extension and `web/` SPA MIT-licensed and decoupled from upstream hub churn.
2. **What we intentionally adopt from mature hubs:**
   - **Semantic tool classification (`ToolKind`)** (inspired by Vibe Kanban's `ActionType` and T3 Code's `ToolLifecycleItemType`): each `AgentDriver` maps vendor-specific tool names (`CommandExecution` + `parsed_cmd`, Claude `Read`/`Edit`/`Bash`/`Grep`, ACP tools) into a small semantic enum (`command`, `file_read`, `file_edit`, `search`, `web`, `mcp`, `subagent`, `other`) plus a human `summary` and optional `meta` escape hatch.
   - **Turn-scoped Work Log grouping** (matching Codex Desktop, Claude Desktop, and T3 Code): group `assistant_thinking`, `phase: "commentary"`, and tool calls per turn into a collapsible step summary that stays open while active and collapses once the final reply lands.

## Verification Plan

- **Unit tests (Mocha, temp fixtures, no live Codex required):**
  - `jsonlTailer.test.ts`: incremental appends, partial UTF-8/JSON lines split across writes, truncation reset, fd closed after read.
  - `codexDriver.test.ts`: reverse-date bounded scanning (verifies old date folders beyond `limit` are not read), golden fixtures from real Codex CLI/Desktop rollouts (deduplication of `event_msg` vs `response_item`, filtering developer prompts, running vs idle inference).
  - `sessionHub.test.ts`: lazy watcher start/stop lifecycle, global + per-session SSE fan-out, `afterSeq` replay.
  - `src/test/server/podiumAuthAndSse.test.ts`: same-origin POST allowed (including `X-Forwarded-Proto/Host`), cross-origin still 403, cookie login/logout, cookie invalidated on Admin Key change, SSE skips `compress()`.
- **Manual E2E verification:**
  - Start AM in VS Code on macOS/Windows, expose `:23333` via VS Code Dev Tunnel (both Private and Public + Admin Key).
  - Run a multi-step task in Codex CLI and Codex Desktop; verify `/podium` on phone and another desktop updates the session list and chat transcript automatically in real time.
