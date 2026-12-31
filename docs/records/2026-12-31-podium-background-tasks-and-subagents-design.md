# Podium background tasks, subagents and child sessions

> **Proposed · 2026-12-31.** Baseline Agent Maestro at `b13eaff` (`main`). Covers Codex CLI (`0.180.0`), Claude Code (`2.1.358`), GitHub Copilot CLI (`1.0.129`) and Antigravity CLI (`agy 1.6.7`). Current shipped behavior lives in [architecture](../podium/architecture.md), [drivers](../podium/drivers.md), [sessions](../podium/sessions.md) and [browser experience](../podium/experience.md). Track implementation on the [Podium roadmap](../podium/roadmap.md#conversations).

[Scope & decisions](#scope-and-decisions) · [Evidence across agents](#evidence-across-the-four-agents) · [Unified model & protocol](#unified-data-model-and-protocol) · [Display & mobile UX](#display-and-mobile-ux) · [Lifecycle & control boundaries](#managed-lifecycle-and-control-boundaries) · [Phased roadmap](#phased-roadmap) · [Open experiments](#phase-0a-validation-experiments)

## Scope and decisions

Agents routinely run work outside the main foreground turn: long-running background shell scripts or dev servers, scheduled timers, delegated subagents, and separate child conversations. Today Podium only models two narrow fields (`tool_call.kind: "subagent"` and `tool_result.backgrounded`, the latter emitted only by Antigravity), filters out Codex and Antigravity child sessions without offering a parent entry point, and drops or misclassifies completion notices across all four drivers.

This proposal establishes one shared model, mobile-first presentation, and a dependency-ordered delivery plan across all four drivers.

### Locked product decisions

1. **Three distinct but linked primitives.** Model **background tasks** (`shell` / `timer`), **subagent runs** (`subagent`), and **child sessions** (`UnifiedSession.lineage`) separately instead of conflating them.
2. **Orthogonal to foreground turn `status`.** A session whose foreground turn is `idle` while a background dev server runs **stays out of** the Activity view's **Running** group; background work is surfaced via a compact parent-row badge and a conversation-header **Activity chip** that remains visible while idle.
   - **Unread / New results rule**: Child subagent completion alone (or resolving a bubbled-up subagent approval while the parent foreground turn stays idle) **never** creates an unread **New results** entry or fires a parent `turn_complete` push (matching automated runs in [experience.md](../podium/experience.md)). By contrast, when a background completion wakes an idle parent into an **autonomous follow-up turn** that produces a new parent assistant reply, that new parent turn **does** mark **New results** as usual because it contains the answer the user is waiting for.
3. **Flat sidebar by default (desktop and mobile).** Child sessions do not occupy sidebar rows by default. Parent rows show a compact activity indicator **only while runtime-confirmed active background work exists** (`backgroundRunning + subagentsRunning > 0`); disk-only `unknown` tasks stay inside the conversation Header Activity drawer so old interrupted tasks never create permanent sidebar noise. An optional **Show subagents** filter toggle (opt-in server discovery, delivered in Phase 3) exposes child rows without breaking mobile layout.
4. **Host-side projection, evidence-honest states.** No Podium-owned task database. Each driver on the owning host projects `SessionTask[]` and `SessionLineage` from native history plus live runtime state, because browsers load only the latest 5 turns by default (`turnLimit=5`) and would miss earlier long-running tasks. Only live runtime evidence may display **Running**; disk-only sessions without a recorded completion display **No completion recorded** (`unknown`).
5. **Deterministic protocol-backed controls only (managed runtimes only).** Show **Stop** only for verified **managed** runtimes when the agent exposes a deterministic cancellation RPC (starting with Codex `thread/backgroundTerminals/terminate`). Never inject natural-language prompts to ask an agent to kill a process. External, discovered, and attached sessions remain strictly read-only for background controls.
6. **Correctness and live-CLI proof before UI (Phase 0a → 0b first).** Run bounded live-CLI verification experiments (Phase 0a) and ship correctness fixes — idle-release deferral with explicit Delete-with-warning confirmation and config-restart protection, Codex child approval parent-routing with origin isolation, opt-in minimal `agent_notice`, and per-driver normalization across live/cold/fork readers (Phase 0b) — before building new UI surfaces.
7. **Owner-confirmed Delete policy (D3) & child route (D4).**
   - **Delete with active background work (D3)**: When the foreground turn is `idle` (no foreground turn or foreground pending interaction), **Delete remains available** (`capabilities.deleteSession` stays `true`). `DeleteSessionDialog` warns the user explicitly about active managed background tasks/subagents (listing count/labels and noting POSIX child-signal boundaries); confirming sends `DELETE /api/v1/sessions/{id}?confirmBackgroundStop=1`, which tears down the idle managed runtime (`closeAndWait`) and deletes the session. Unconfirmed `DELETE` calls (e.g. older primary hubs or stale dialogs that did not see newly launched tasks) fail closed with `409 background_tasks_running`.
   - **Dedicated read-only child sub-resource (D4)**: Child transcripts use `GET /api/v1/sessions/{id}/tasks/{taskId}/events` uniformly across all four agents rather than synthetic derived session IDs.

### Non-goals

- Creating a Podium-owned persistent task/process table or polling host OS process tables (`/proc`) to guess liveness of discovered external shells.
- Replacing native agent terminals with a full interactive PTY emulator (`write_stdin` / `resizePty`) in Podium.
- Making child sessions independently forkable, renamable, writable, or deletable (child sessions stay read-only views under their parent's lifecycle).
- Sending Web Push notifications for every background task completion by default (if added later, strictly opt-in).
- Multi-hop / cross-agent workflow orchestration (explicitly retired in v3 per `AGENTS.md`).

---

## Evidence across the four agents

Observed on Linux against real local storage (`~/.codex`, `~/.claude`, `~/.copilot`, `~/.gemini/antigravity-cli`), official generated protocol types (`codex app-server generate-ts --experimental`), bundled Copilot SDK definitions (`copilot-sdk/generated/{session-events,rpc}.d.ts`), and the current codebase at `b13eaff`.

### Cross-agent matrix

| Dimension                                                     | Codex (`0.180.0`)                                                                                                                                                                                                                                                   | Claude Code (`2.1.358`)                                                                                                                                                                                                                                 | GitHub Copilot CLI (`1.0.129`)                                                                                                                                                                                                                                          | Antigravity (`agy 1.6.7`)                                                                                                                                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Background shell / timer start**                            | `exec_command` + `write_stdin`; disk writes **only on completion** (`CommandExecution` with `process_id`), no start record                                                                                                                                          | `Bash {run_in_background:true}` or timeout auto-background → `toolUseResult` carries `backgroundTaskId`, `timedOutAfterMs`; also `Monitor`, `Cron*`, `claude --bg`                                                                                      | `bash {mode:"async", detach?}` → output carries `shellId`; companion tools `read_bash`/`write_bash`/`stop_bash`/`list_bash`; also `session.schedule_*`                                                                                                                  | `run_command` exceeding `WaitMsBeforeAsync` or `IsDaemon:true` → `GENERIC status:"RUNNING"` with `<conv>/task-<step>` and log URI; `schedule` timers/crons are tasks                             |
| **Background completion signal**                              | Only the terminal `CommandExecution` record (`exit_code`, `aggregated_output`)                                                                                                                                                                                      | `type:"user"` with `origin.kind:"task-notification"`, `turnOrigin:"task_notification"`, XML `<task-notification>` body; or mid-turn `attachment` (`commandMode:"task-notification"`) + `queue-operation`                                                | Persisted `system.notification` (`shell_completed {shellId, exitCode}`, `shell_detached_completed`)                                                                                                                                                                     | Appended `SYSTEM_MESSAGE` (`sender=<conv>/task-N`) and `messages/<uuid>.json` (`exit code`, `Duration`, `canceled`, or server-restart stop-all notice)                                           |
| **Disk log file**                                             | None (aggregated output on completion only)                                                                                                                                                                                                                         | `/tmp/claude-<uid>/<enc-proj>/<sid>/tasks/<id>.output` on Linux (ephemeral; agent `a*` entries are symlinks to `subagents/agent-*.jsonl`; verify macOS root in Phase 0a)                                                                                | None on disk (`TaskShellInfo.logPath` only via SDK RPC)                                                                                                                                                                                                                 | `brain/<id>/.system_generated/tasks/task-<N>.log` (persistent)                                                                                                                                   |
| **Live protocol & stop**                                      | **Strongest**: `app-server --experimental` has `thread/backgroundTerminals/{list,terminate,clean}` returning `ThreadBackgroundTerminal {itemId, processId, command, cwd, osPid, cpuPercent, rssKb}`, plus `item/commandExecution/{outputDelta,terminalInteraction}` | `stream-json` has `--forward-subagent-text` (currently disabled by Podium); `system` task frames and any stop control request require Phase 0a verification                                                                                             | SDK RPC has `session.tasks.{list,readOutput,cancel}` (**not in ACP**); ephemeral events include `session.background_tasks_changed`, `tool.shell_output`; distinguishes `assistant.idle` vs `session.idle`                                                               | ACP exposes `session/update` only; `manage_task` is a model tool, not a client RPC                                                                                                               |
| **Subagent lifecycle & parent link**                          | Parent rollout `collaboration.*` (`spawn_agent`, `send_message`, `list_agents`, `wait_agent`) + `event_msg/item_completed` `SubAgentActivity {id=call_id, kind, agent_thread_id, agent_path}` + `response_item/agent_message` replies                               | Parent `toolUseResult` `{isAsync, status:"async_launched"\|"forked", agentId, outputFile}`; `system/turn_duration` has `pendingBackgroundAgentCount`; child `.meta.json` has `toolUseId`, `agentType`, `description`, `model`, `spawnDepth`, `finished` | Inline in parent `events.jsonl`: `subagent.{started,configured,completed,failed}` (`toolCallId`, `agentName`, `agentDisplayName`, `executionMode`, `model`, `parentId`, `durationMs`, `totalTokens`, `totalToolCalls`, `error`) + `system.notification agent_completed` | Parent `invoke_subagent` returns `{conversationId, logAbsoluteUri}`; `subagents/<childId>.json` has `spawnStepIndex`, `typeName`, `role`; replies arrive as `SYSTEM_MESSAGE sender=<childId>`    |
| **Child session storage**                                     | **Full separate thread**: rollout JSONL + `state_5.sqlite` (`threads.parent_thread_id`, `agent_nickname`, `agent_path`, `thread_spawn_edges`). Prefix copied from parent up to `subagent_history_start_ordinal`                                                     | **Separate file under parent dir**: `<proj>/<sid>/subagents/agent-<agentId>.jsonl` + `.meta.json` (`isSidechain:true`, `agentId`, parent `sessionId`)                                                                                                   | **Inline in parent `events.jsonl`**: attributed by top-level envelope `agentId` (and `data.parentToolCallId` on `assistant.turn_{start,end}` / `hook.*`; absent on `tool.execution_start`)                                                                              | **Full separate conversation**: `brain/<childId>/` + `conversation_summaries.db` (`parent_conversation_id`, `spawner_conversation_id`, `nesting_depth`, `agent_name`, `coordinator`, `group_id`) |
| **Stale/unreliable native fields (do NOT trust as liveness)** | `thread_spawn_edges.status` remains `"open"` after child completion                                                                                                                                                                                                 | `/tmp` output file mtime is weak; `meta.finished` may be absent on crash                                                                                                                                                                                | No disk liveness at all                                                                                                                                                                                                                                                 | `subagents/<id>.json` `state` was `SUBAGENT_STATE_ALIVE` in 107/107 observed files; `conversation_summaries.status` can stay `RUNNING` without a lock                                            |

### Verified Podium defects and gaps (current `b13eaff`)

1. **Managed runtime teardown ignores background work across all four drivers** — Idle timers (`claudeDriver.ts:8122-8162`, `codexDriver.ts:9537-9568`, `acpManagedController.ts:2162-2183`), `deleteSession` idle-runtime teardown (`codexDriver.ts:7435-7467`, `claudeDriver.ts:6253-6282`, `acpManagedController.ts:562-574`), and config-switch restarts (`agyDriver.ts:4576-4586`) only inspect foreground `turnInFlight` / `status === "running"` / `pendingInteractions`. Closing an idle managed process 60 seconds after the foreground turn finishes — or on delete/config change — can kill Podium-launched background scripts/subagents and drop completion notices. Additionally, when all browser clients disconnect, `SessionHub.maybeScheduleStop` (`sessionHub.ts:1753-1785`) stops watchers and Claude drops tails (`claudeDriver.ts:6560-6565`), while idle-timer checks currently omit `sendAdmissions` (`claudeDriver.ts:8135-8141`, `codexDriver.ts:9544-9549`).
2. **Claude `<task-notification>` renders as a fake human turn across live AND cold discovery** — `LOCAL_COMMAND_TAG_PATTERN` (`claudeDriver.ts:326-327`), `handleUserRecord` (`claudeDriver.ts:1284-1395`), and cold metadata scans (`claudeDriver.ts:1044-1058, 1631-1652, 1747-1801`) do not check `rec.origin?.kind === "task-notification"` or `rec.turnOrigin`. Raw XML becomes a `user_message` bubble, opens a fake user turn, and overwrites the session title. In addition: `toolUseResult` is read only for `AskUserQuestion` (`claudeDriver.ts:1314-1318`); `backgrounded` is never set; `lower.startsWith("task")` (`claudeDriver.ts:681`) misclassifies `TaskStop`, `TaskOutput`, `TaskCreate`, `TaskUpdate`, `TaskList`, and `TaskGet` as `subagent`; `handleResult` (`claudeDriver.ts:7813-7832`) drops non-human results without tracking autonomous wake-up turns or draining messages queued during a standalone autonomous turn (`sessionQueue.ts:1667-1680, 2282`); `claudeDriver.ts:1136-1138` discards all `isSidechain` records (empty child views); and `getProjectDirFiles` (`claudeDriver.ts:8244-8245`) ignores `subagents/` (which must stay out of `metaCache`, otherwise parent Delete rejects as ambiguous at `claudeDriver.ts:6183-6233`).
3. **Copilot ignores `agentId` across live parsing AND fork reconstruction** — `normalizeCopilotEventLine` (`copilotDriver.ts:798-1197`) drops `subagent.*`, `system.notification`, `workflow.run_*`, and `session.schedule_*`, and never inspects top-level `record.agentId` or `data.parentToolCallId`. Subagent `assistant.message` and `tool.execution_*` events leak into the parent transcript and collide with parent step numbers in `CopilotTurns` (`copilotTurns.ts:72-115`), while the separate fork/permission scanner (`copilotDriver.ts:2336-2347, 2892-2921, 2992-3007`) counts agent user messages and child turn endings (existing forks persist that earlier count at `L3076`, so changing counting requires versioning the persisted baseline). `user.message` skips only `source === "memory"` (`copilotDriver.ts:902`) rather than `agent-*`; `COPILOT_ACP_META` (`copilotDriver.ts:273-277`) subscribes only to 3 events; `SHELL_EXIT_CODE_PATTERN` (`copilotDriver.ts:1029-1037`) misattributes background exit codes to `read_bash`; and attached async shells keep ACP `session/prompt` pending (`turnInFlight === true`, `acpManagedController.ts:1170-1175, 1356-1382`, separate from idle-timer deferral).
4. **Antigravity drops all completion and subagent-reply notices** — `agyDriver.ts:941-945` skips every `SYSTEM_MESSAGE`, so `backgrounded: true` rows (`agyDriver.ts:915`) stay `"Started in background"` permanently and subagent replies disappear. `readConversationSummaries` (`agyDriver.ts:5278`) reads only 4 columns; `isConfirmedNestedSubagent` (`agyDriver.ts:5811-5850`) hides child sessions even from direct `getSession(nativeId)` lookups; `manage_task` and `schedule` fall through to `kind: "other"` (`agyDriver.ts:559-613`); and emission fingerprints (`agyDriver.ts:6179-6195`) do not include `activity`.
5. **Codex drops subagent lifecycle/messages, mislabels spawns as forks, and hides child-thread approvals** — `codexDriver.ts:1327-1329` sets `forkedFrom` from `forked_from_id` even when `source === "subagent"`; `codexDriver.ts:1668` drops `SubAgentActivity` and `CollabAgentToolCall`; `codexDriver.ts:1230-1260` & `1797` drop `inter_agent_communication_metadata` and `response_item/agent_message`; `codexDriver.ts:1007-1016` maps every `collaboration.*` call to `"Delegated"`; `codexDriver.ts:9005-9008` returns early on any app-server notification whose `threadId` is not in `this.runtimes`; and `codexDriver.ts:9224-9254, 9603` store child approvals under the suppressed child session ID, stalling subagents on invisible requests.
6. **Common UI / Hub / Federation gaps** — `TranscriptPane.tsx:1111-1131` ties activity display strictly to foreground `status === "running"` and unfiltered `pendingInteractions`; `TranscriptItem.tsx:806-815` renders a static `"Started in background"` with `status: "done"` (`L585`); `InteractionTray.tsx` has no subagent-origin badge; `useSessionHistory.ts:32-49` reuses one `replaceState` detail entry and cannot unwind nested child views; `SessionHub` mutation paths (`sendMessage` externalReply at `sessionHub.ts:486-501`, `deleteSession` at `sessionHub.ts:999-1056`) bypass `requireSessionDriver` and `getSessionDetail` (`sessionHub.ts:404-408`) runs `externalReplies.detail` without subagent checks; `mergeSessionSnapshot` (`sessionList.ts:44-90`) does not preserve live `activity`; and `AgentDriver` (`src/agents/driver.ts:36-154`) has no task-query, child-transcript, log-read, or stop-task methods.

---

## Unified data model and protocol

### Core types (`src/agents/types.ts`, `src/server/schemas/podium.ts`, `web/src/types.ts`)

All new optional fields are negotiated or parsed leniently so mixed-version paired endpoints degrade cleanly (absent field = unknown, never "zero tasks").

```typescript
export interface SessionLineage {
  parentSessionId?: string; // agent-qualified local ID (`${agentId}:${parentNativeId}`) when resolved, rewritten on peer federation; optional because orphaned native subagents may lack parent metadata
  relation: "subagent"; // distinct from `forkedFrom`
  spawnCallId?: string; // parent transcript tool_call.callId for return-anchor scrolling
  label?: string; // nickname, role, or agentType (e.g. "Hubble", "Explore", "research")
  agentPath?: string; // e.g. Codex "/root/ui"
  depth?: number;
}

export interface SessionActivitySummary {
  backgroundRunning: number; // runtime-confirmed running background shells/timers
  subagentsRunning: number; // runtime-confirmed running subagents
  unknown: number; // started with no recorded completion and no runtime liveness proof
  evidence: "runtime" | "transcript";
}

export type SessionTaskKind = "shell" | "subagent" | "timer";
export type SessionTaskState =
  "running" | "idle" | "completed" | "failed" | "cancelled" | "unknown";

export interface SessionTask {
  id: string; // opaque URL-safe ID matching SAFE_TASK_ID_PATTERN (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/`), e.g. `shell-b6rhac7i7`, `shell-task-72`, `sub-a1b2c3`
  kind: SessionTaskKind;
  nativeTaskId: string; // host-internal native identifier (e.g. Codex `itemId`, Claude `b6rhac7i7`, Agy `task-72`, Copilot `shellId`, agentId)
  label: string; // concise bounded display title (<= 160 chars)
  detail?: string; // optional bounded secondary line (<= 240 chars: command, model, agentPath)
  originCallId?: string; // launching tool_call.callId in parent transcript
  childSessionId?: string; // native child session ID ONLY for agents with real native child sessions (Codex `codex:<id>`, Antigravity `antigravity:<id>`)
  activeChildTurnId?: string; // current child turn ID when a managed child thread supports turn-scoped interruption (e.g. Codex `turn/interrupt`)
  state: SessionTaskState;
  stateEvidence: "runtime" | "transcript" | "inferred";
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
  usage?: { toolCalls?: number; tokens?: number };
  pendingInteractionIds?: string[];
  capabilities: {
    stop: boolean;
    readOutput: boolean;
    openTranscript: boolean; // true whenever `GET /api/v1/sessions/{id}/tasks/{taskId}/events` can serve a child transcript
  };
}

export interface SessionTaskSnapshot {
  sessionId: string; // agent-qualified (rewritten on federation), matching SessionQueueSnapshot (`types.ts:498-504`)
  generation: string; // independent task-projection generation (runtime tasks can outlive a transcript tail reset)
  revision: number; // monotonic per-session counter within `generation`
  counts: SessionActivitySummary; // authoritative full aggregate counts independent of `tasks` array truncation
  tasks: SessionTask[]; // bounded by priority to fit <= 64 KiB serialized cap (see deterministic overflow rule below)
  truncatedActive?: number; // count of older runtime-active tasks omitted due to the 64 KiB cap (including any trimmed waiting tasks)
  truncatedUnknown?: number; // count of older `unknown` tasks omitted
  truncatedFinished?: number; // count of older finished tasks omitted
}
```

- **URL-safe opaque `taskId` rule**: `SessionTask.id` never contains `/` or `:`. Antigravity's `<conv>/task-72` normalizes to `shell-task-72` (never putting a slash in a path parameter). Codex keys background shells by `itemId` (not `processId`, which can be reused).
- **Deterministic `SessionTaskSnapshot` overflow rule (`<= 64 KiB` hard serialized cap)**: Populate `tasks` in strict priority order: (1) runtime-active tasks with pending interactions (newest-first), (2) remaining runtime-active tasks newest-first, (3) up to 20 newest `unknown` tasks, (4) up to 20 newest finished tasks. If serialized bytes would exceed 64 KiB, trim in strict reverse order: finished first, then `unknown`, then oldest non-waiting active tasks, and finally oldest waiting active tasks if waiting tasks alone exceed 64 KiB — recording exact omitted counts in `truncatedFinished`, `truncatedUnknown`, and `truncatedActive` (which includes any trimmed waiting tasks). Waiting tasks' actionable `PendingInteraction` cards remain independently delivered over `interaction_request` / `session_upsert` so no approval is ever lost, and `counts` always reflects the full unclipped totals.

### Transcript events, mixed-version negotiation & autonomous turns

1. **Lenient `tool_call` / `tool_result` task reference**:
   - Add optional `task?: { taskId: string; kind: string; openTranscript?: boolean; childSessionId?: string }` parsed leniently on the wire (matching `backgrounded` at `src/server/schemas/podium.ts:594-597` — an unrecognized future `kind` string drops only the optional `task` metadata, never the surrounding tool event).
2. **Opt-in `agent_notice` event variant** (prevents `502` on older federated hubs):
   - `UnifiedEventSchema` (`src/server/schemas/podium.ts:550`) is a strict `z.discriminatedUnion`. An older primary silently drops unknown SSE events (`endpointManager.ts:4708-4715`), **but fails an entire JSON history page with `502 endpoint_invalid_response`** (`endpointManager.ts:3538-3545, 3989-3995`).
   - Therefore, servers emit `agent_notice` **only when the requester explicitly opts in via query parameter `includeNotices=1`** on both JSON and SSE `GET /api/v1/sessions/{id}/events` (mirroring `includeOutcomes=1` at `podiumRoutes.ts:1015`), and nodes advertise `"background_tasks_v1"` in `PodiumNodeInfo.features` (`schemas/podium.ts:729`). `EndpointManager` forwards `includeNotices=1` only when both primary and peer support it; older hubs omit `includeNotices=1` and receive legacy-compatible pages with zero `502` errors. When `includeNotices !== "1"`, `podiumRoutes.ts:4040-4048` and `endpointManager.ts:4023-4035` also omit any `TurnOutcome` whose opener was a filtered-out `agent_notice`.
   ```typescript
   {
     seq: number;
     ts: string;
     turnId?: string;
     type: "agent_notice";
     id: string;
     origin: "background_task" | "subagent" | "system";
     taskId?: string;
     status?: SessionTaskState;
     label?: string;
     text: string;
     opensTurn?: boolean; // true ONLY when a completion woke an idle session into an autonomous follow-up turn
   }
   ```
3. **Shared autonomous turn-opener contract (`isTurnOpener`) & passive-notice neutrality**:
   - **Passive notices (`opensTurn !== true`) are turn-neutral**: a completion notice arriving mid-turn or after an already-completed parent reply (without starting an autonomous turn) **never** updates `owner.lastWork`, **never** clears `owner.completion` or `owner.candidate` (`turnPresentation.ts:228-232`), and **never** alters answer classification or folding eligibility (`turnPresentation.ts:288-296, 409-419`). In `TurnJournal.matchTranscript` (`src/agents/turnJournal.ts:246-265`), skip passive notices **before** turn-ID validation so an untagged Copilot background notification inside a human dispatch batch never invalidates confirmed completion.
   - **Autonomous openers (`isTurnOpener(event)` = `event.type === "user_message" || (event.type === "agent_notice" && event.opensTurn === true)`)** are handled consistently across every server and browser consumer:
     - **`src/server/utils/transcriptWindow.ts`**: counts `isTurnOpener` events toward `turnLimit` (preventing repeated wake-ups from exceeding the 10 MiB peer page limit at `endpointManager.ts:4038-4045`), adds `"notice:" + event.id` to `readingKey`, and updates `anchorSequence` (`L32-37`) so `activity:`, `outcome:`, and `files:` prefixes resolve against **both** `"user:"` and `"notice:"` openers (preserving scroll-anchor recovery on autonomous turns).
     - **`src/server/routes/podiumRoutes.ts` (`L4040-4048`) & `src/server/endpoints/endpointManager.ts` (`L4023-4035`)**: recognize `isTurnOpener` for `TurnOutcome` filtering (and drop autonomous outcomes when `includeNotices !== "1"`).
     - **`src/agents/turnJournal.ts` (`L161, 233, 246-265`)**: `TurnJournal` reconciles only managed human dispatches started by `SessionHub.sendMessage` (`begin`), so `retireDispatch` stays human-only, `matchTranscript` skips passive notices before turn-ID checks, and slices the human dispatch batch to end at the next `isTurnOpener` (preventing a following autonomous wake-up from causing `prompts.length !== 1` or leaking into the human turn's outcome).
     - **`web/src/components/turnPresentation.ts`**: widens `Turn.opener` to `UserMessageEvent | AgentNoticeEvent` with stable `turn.key`, preserving immutable published events and reader expansion state.
     - **`web/src/components/turnChanges.ts`**: keys `byTurn` by `turn.key` (not human `prompts` ordinal) so edits made during an autonomous wake-up turn still produce their own **Files changed** footer.
     - **`web/src/App.tsx` (`L2100-2114`), `web/src/components/useTurnActivity.tsx` (`L262`), `web/src/components/TranscriptPane.tsx` (`L522, 577`)**: use `isTurnOpener` for live `latestTurnId`/`awaitingTurnPrompt` clearing, activity-block boundary detection, and Codex trailing user-input prompt boundary stops (while optimistic user-message clearing at `App.tsx:2104` stays strictly `user_message`).
     - **`web/src/components/promptIndex.ts` (`TurnNavigator`) & session title derivation**: remain **human-prompt only** (`user_message`), so autonomous notices never shift user turn numbers or overwrite session titles.
4. **`SessionStreamEvent` adds cursorless `task_state` with non-blocking replay & reset**:
   - `{ kind: "task_state"; snapshot: SessionTaskSnapshot }` (mirroring `queue_state` at `types.ts:536-542` and `podiumRoutes.ts:4595-4675`).
   - **Replay split**: emit cached/projected `task_state` synchronously **before** `replay_complete` (never blocking transcript open on CLI RPCs); trigger live RPC refresh (e.g., Codex `thread/backgroundTerminals/list`) asynchronously **after** `replay_complete`.
   - **Reset & disconnect**: re-emit fresh `task_state` inside the SSE `reset` replay branch (`podiumRoutes.ts:4745-4765`). On SSE disconnect or generation change, the browser retires live `stop` controls and marks stale runtime evidence unverified until the fresh snapshot arrives.
   - Coalesce rapid updates by `(generation, revision)`; verify `incoming.sessionId === activeSessionId` before applying.
5. **`UnifiedSession` adds optional `lineage?: SessionLineage` and `activity?: SessionActivitySummary`**:
   - Included in `GET /api/v1/sessions`, `GET /api/v1/sessions/{id}`, and global `session_upsert`.
   - `SessionActivitySummary` ships in **Phase 0b** for runtime-confirmed active counts (driving Delete confirmation warnings immediately; sidebar badges render it in Phase 2) and expands in Phase 1–2 with disk `unknown` counts.
   - Drivers include `activity` in their session-emission fingerprint (e.g. `agyDriver.ts:6179-6195`), and coalesce `session_upsert` emissions to edge-triggered summary changes (`backgroundRunning`, `subagentsRunning`, `unknown`, `evidence` only, ~500ms debounce — never on output or elapsed-time ticks).
   - `web/src/components/sessionList.ts` (`mergeSessionFields` / `mergeSessionSnapshot`) preserves live `activity` across list refreshes.
   - Elapsed task durations (`Running · 3m`) are computed client-side from `startedAt` using **one shared 15–30s visibility-aware timer** (paused when `document.visibilityState === "hidden"`, `tabular-nums`, respecting `prefers-reduced-motion`).
6. **Parent-owned subagent interaction invariant (`PendingInteraction`, shipped in Phase 0b)**:
   - Add optional `origin?: { taskId?: string; childSessionId?: string; label?: string }` and render at least a concise plain-text `"From subagent <label>"` header immediately in **Phase 0b** (richer link/badge polish follows in Phase 4).
   - **Mixed-version federation negotiation (prevents stripped `origin` restoring wrong-target Stop)**: Older primaries parse `PendingInteractionSchema` (`src/server/schemas/podium.ts:238-255`) with strict key stripping, which drops `origin` on `GET /sessions`, `GET /sessions/{id}`, global `session_upsert`, and transcript SSE `interaction_request` (`endpointManager.ts:4717-4733`). Therefore, servers emit child-origin `PendingInteraction` entries **only when the requester opts in** (`includeSubagentInteractions=1` on session list/detail/global SSE/session SSE, negotiated via `"background_tasks_v1"` in `PodiumNodeInfo.features`), withholding actionable child cards from incompatible older primaries (users can still answer them directly on the upgraded owner host) instead of delivering stripped cards that would trigger parent Stop. When serving federated sessions out of `EndpointManager`'s shared `state.sessionsCache`, `EndpointManager` requests `includeSubagentInteractions=1` from supporting peers (so upgraded local browsers and `NotificationManager` see them) and strips `Boolean(p.origin)` interactions at the outbound HTTP/SSE edge whenever a downstream requester omits `includeSubagentInteractions=1`.
   - **Routing**: Any bubbled-up subagent approval/question sets `PendingInteraction.sessionId = parentSessionId` and emits `interaction_request` / `interaction_resolved` on the **parent's** SSE stream and `session_upsert`. The owning driver maps `requestId` internally to the child thread/RPC on `POST /api/v1/sessions/{parentId}/interactions/{requestId}`.
   - **Foreground turn, async question, narrow-layout composer & interrupt isolation (prevents interrupting the parent turn, blocking parent questions, or disabling mobile sends)**:
     - Child-origin (`Boolean(p.origin)`) interactions **do not** mutate the parent session's foreground `status` (an idle parent stays `status: "idle"` with `pendingInteractions.length > 0`, which already places it in **Needs you** and shows `Approval`/`Question` via `sessionViews.ts:24-28`; an independently running parent keeps `status: "running"`). In Codex `decorateSession` (`codexDriver.ts:3384-3413`), filter foreground pending interactions (`!p.origin`) before computing `observedRequestId` and `status` so a child approval never suppresses the parent's `observedRequestId` or flips `status` to `waiting_*`; likewise filter foreground interactions in Codex async-question reply admission (`codexDriver.ts:5018, 5043, 5086`), Delete foreground guards (`codexDriver.ts:7358, 7445`), and the Host message queue manager's `getPendingInteractions` dependency (`sessionHub.ts:194` — passing `!p.origin` interactions to `SessionQueueManager` so `sessionQueue.ts:875-876, 1665, 2072, 2106, 2275, 2315, 2572` never block queued parent messages or `canResume` on child-only approvals once Host-queued drivers emit child interactions, while keeping the full unfiltered list for UI and lifecycle guards).
     - `web/src/components/turnPresentation.ts` (`L321-330`) **skips** `p.origin` interactions completely so they never fall into the `else` branch and pin an unrelated parent turn `waiting = true`.
     - Partition `foregroundPendingInteractions = pendingInteractions.filter((p) => !p.origin)` in `TranscriptPane.tsx` (`L1111-1137, 1281, 1666, 2071, 2105-2106`) so:
       - `Composer` receives `hasPendingInteractions={foregroundPendingInteractions.length > 0}` (`composerState.ts:181-212`) and never exposes parent **Stop** (`interruptSessionTurn(parentSessionId)` at `App.tsx:3976`) for a child-only request.
       - Parent `working` / `isStreaming` indicators (`TranscriptPane.tsx:1111-1126, 1918`), parent async question readiness (`questionReady` at `L1133-1137`), `trailingReadOnlyHint` (`L1281`), and observed-request banner (`L1666`) stay accurate and unblocked when a parent foreground turn or async question runs concurrently with a child approval.
       - **Narrow layouts (`< 64rem`, phones & tablets)**: `compactRequest` composer replacement (`Composer.tsx:642-674`) and `SessionQueueTray` hiding (`TranscriptPane.tsx:2071`) are driven **only by `foregroundPendingInteractions.length > 0`**, so a child-only request never removes the parent message input or queue tray on phones/tablets (child cards stay accessible in `InteractionTray` above the intact composer, with header space saved via the existing compact header actions when needed).
     - In `InteractionCard.tsx`, bypass `hasComposerStop` suppression for `Boolean(interaction.origin)` in **both** `ApprovalCard` (`L162-166`) and `UserInputCard` (`L504-505`), while keeping Cancel strictly conditional on `interaction.actions?.includes("cancel")` (because Codex `user_input` rejects direct cancel at `codexDriver.ts:5441-5446` and resolves via answer or child turn interrupt).
     - `web/src/components/sessionViews.ts` (`observeResults` `L81-84` and `applyProgress` `L115-120`) ignore `p.origin` interactions when arming unread `active` or transitioning `waiting_* → running`. In `NotificationManager` (`notificationManager.ts:3108-3176`), keep all `pending` requests (including child-origin ones) for step 1 (`approval` / `question` push notifications), but filter step 3 (`turn_complete` at `L3166-3176`) to foreground pending requests (`!p.origin`) so a child approval never suppresses a genuine parent `running → idle` completion push (while an idle parent with only a child approval still never fires `turn_complete` because `prev.status` never entered `"running"`).
7. **Consistent federation ID rewriting**:
   - `EndpointManager` (`federateSession`, `handleRemoteSessionSseFrame`, and JSON detail/events handlers) rewrites `session.lineage.parentSessionId`, `taskSnapshot.sessionId`, `task.childSessionId`, `toolEvent.task.childSessionId`, and `interaction.origin.childSessionId` with `ep:<endpointId>:`, preserving the 1-hop anti-loop guard (`endpointManager.ts:355` — rejecting/stripping any already-`ep:`-prefixed nested ID).

### Child transcript addressing: dedicated read-only sub-resource

Rather than minting synthetic derived session IDs (`<parent>--sub--<agentId>`), child transcripts use a **dedicated read-only sub-resource route** uniformly across all four agents:

- **`GET /api/v1/sessions/{id}/tasks/{taskId}/events`**
  - Accepts the full replay/paging parameter set of `/sessions/{id}/events` (`stream=1`, `afterSeq`, `outcomeFrom`, `turnLimit`, `beforeSeq`, `anchorKey`, `includeSeq`, `includeOutcomes=1`, `includeNotices=1`, `generation`, `podiumRoutes.ts:1012-1035`) and reuses the existing `transcriptWindow` and SSE replay helpers in `podiumRoutes.ts`.
  - **Federation**: `EndpointManager` resolves and rewrites only the parent `{id}` once, forwarding `{taskId}` as an opaque URL-safe identifier (`SAFE_TASK_ID_PATTERN`).
  - **Zero mutation surface**: No `POST`/`PATCH`/`DELETE` routes exist under `/tasks/{taskId}/events`, and the handler never hydrates Host queues (`podiumRoutes.ts:4651-4668`).
  - **Nested subagents (depth ≥ 2)**: A child event stream may itself emit `task_state` with nested child tasks. For agents with native child sessions (Codex `codex:<childId>`, Antigravity `antigravity:<childId>`), deeper drill-down opens `/sessions/{childId}/tasks/{grandchildTaskId}/events`; for Claude/Copilot nested subagents (if observed in Phase 0a), the root parent's task projection addresses them via unique `taskId`.
  - **Driver resolution**:
    - **Codex**: reads child rollout JSONL, skipping the copied parent prefix up to `subagent_history_start_ordinal`.
    - **Antigravity**: reads child `brain/<childId>/` transcript lazily on demand (never pre-scanned during `listSessions`).
    - **Claude Code**: reads `<proj>/<parentSid>/subagents/agent-<agentId>.jsonl` using an **isolated child parsing mode** that accepts `isSidechain: true` records (`claudeDriver.ts:1136-1138`) while staying completely outside `metaCache` (so parent Delete never rejects as ambiguous at `claudeDriver.ts:6183-6233`).
    - **Copilot CLI**: filters the parent `events.jsonl` stream to records matching the task's `agentId` / `parentToolCallId`.
- **Authoritative read-only guard on native child sessions (even without resolved `parentSessionId`)**:
  - Native child classification must **not** depend on resolving `parentSessionId`: Codex rollouts can carry `source === "subagent"` with no parent ID (`src/test/agents/codexDriver.test.ts:1773-1788`), and Antigravity confirms nested subagents from `nestingDepth > 0` alone (`agyDriver.ts:5811-5818`).
  - Define one authoritative helper `isConfirmedSubagentSession(session)` (true whenever `session.lineage?.relation === "subagent"` OR native subagent indicators such as Codex `source === "subagent"` / Antigravity `nestingDepth > 0` are present, regardless of whether `parentSessionId` is known).
  - Any confirmed subagent advertises only `discoverSessions: true` and `liveTail: true` (`sendMessage`, `queueMessage`, `replyToExternalSession`, `steerTurn`, `approveInteraction`, `interruptTurn`, `forkSession`, `renameSession`, `configureSession`, `createSession`, `deleteSession` all `false`).
  - Enforce one centralized `assertNotSubagentSession` write guard across **every** `SessionHub` mutation entry point — including `sendMessage` externalReply (`sessionHub.ts:486-501`) and `deleteSession` (`sessionHub.ts:999-1056`), plus skipping `externalReplies.detail` in `getSessionDetail` (`sessionHub.ts:404-408`) and skipping Host queue hydration (`podiumRoutes.ts:4651-4668`) on child SSE opens. (UI hides Pin on child rows; no server-side remote pin rejection is needed.)
- **Opt-in `Show subagents` sidebar discovery (Phase 3)**:
  - Default `GET /api/v1/sessions` and global `session_upsert` continue to exclude child sessions (older hubs would strip `lineage` and display them as ordinary sessions).
  - When the user toggles **Show subagents** ON, the browser requests `GET /api/v1/sessions?includeSubagents=1`. Servers and peers advertising `"background_tasks_v1"` return bounded child rows scoped to **children of the returned parent sessions** using a **separate child budget** (up to 50 child rows total, outside the 50-row top-level parent cap at `podiumRoutes.ts:2756` and `sessionHub.ts:387-390`).
  - **Federation cache handling**: because connected peers normally serve parent-only rows directly from `state.sessionsCache` (`endpointManager.ts:3696-3702`), requests with `includeSubagents=1` bypass the parent-only cache for supporting peers via an on-demand `?includeSubagents=1` peer fetch (without writing child rows back into the default parent-only `sessionsCache`). Older peers degrade gracefully to parent-only rows.
  - **Sidebar eligibility**: broaden `sidebarEligible` (`web/src/components/useSessionPins.ts:35-36`) to exclude `isConfirmedSubagentSession(s)` from pins, unread counts, and recent-visit caches, while `SessionSidebar.tsx:347` lets confirmed subagent rows render strictly when `showSubagents` is enabled. Disclose the search scope (_"Includes subagents of loaded sessions"_) in the filter popover.

```mermaid
flowchart LR
  subgraph Host["Owning Host (Driver)"]
    Disk["Native Transcript / events.jsonl"]
    Meta["SQLite / meta.json / subagents"]
    Live["Live Runtime (app-server / stream-json / ACP)"]
    Proj["Driver Task & Lineage Projector"]
    Disk --> Proj
    Meta --> Proj
    Live --> Proj
  end

  Proj -->|"tool_call/result.task + opt-in agent_notice"| Ev["Parent SSE: event"]
  Proj -->|"SessionTaskSnapshot (bounded + counts)"| Ts["Parent SSE: task_state"]
  Proj -->|"parent-owned PendingInteraction + origin"| Int["Parent SSE: interaction_request"]
  Proj -->|"activity summary (coalesced)"| Up["Global SSE & listSessions"]
  Proj -->|"read-only sub-resource"| Sub["GET /sessions/{id}/tasks/{taskId}/events"]

  Ev --> Inline["Inline rows & subagent cards"]
  Ts --> Drawer["Header Activity chip & drawer / sheet"]
  Int --> Tray["Parent InteractionTray & Needs you"]
  Up --> Side["Sidebar runtime-confirmed badge"]
  Sub --> ChildView["Parent-scoped child transcript stack"]
```

---

## Display and mobile UX

Designed directly against [DESIGN.md](../../DESIGN.md) and current [SessionSidebar.tsx](../../web/src/components/SessionSidebar.tsx) / [TranscriptPane.tsx](../../web/src/components/TranscriptPane.tsx) layouts, with explicit budgets for phones (`< 48rem`, `390×844` coarse pointer), tablets (`48rem–64rem`), and desktops (`>= 64rem`).

### 1. Sidebar: desktop & mobile (`390×844`)

Current `SessionSidebar` rows (`min-h-[68px]`, `SessionSidebar.tsx:969-1097`) already pack two lines tightly (Line 2's left metadata `<span>` at `L1050` uses `flex-wrap`, where a wide right-hand pill would force `cwd` onto a third line even inside desktop's `20rem` sidebar):

- **Default flat list (both desktop and mobile)**: child sessions are hidden from sidebar rows by default.
- **Parent-row activity indicator (runtime-confirmed active work ONLY: `backgroundRunning + subagentsRunning > 0`)**:
  - Disk-only `unknown` tasks do **not** badge the sidebar; they appear inside the conversation Header Activity chip/drawer.
  - **Priority hierarchy in the Line 2 right-hand status slot**:
    1. `Approval` / `Question` (includes bubbled-up subagent requests) — always wins, matching **Needs you**.
    2. Foreground `Running` spinner — if background/subagent tasks are also active, append one compact count beside the spinner (`spinner · 2`, capped at `9+`).
    3. Foreground `idle` + runtime-confirmed background work — show **one compact icon + single total count** (`~36px` max width, capped at `9+`, e.g., `Terminal 2` or `Bot 2` or `Layers 3`) on **both desktop and mobile**, preserving `Agent · Machine · cwd` width without wrapping Line 2. Full breakdown (`"2 subagents running, 1 background command"`) lives in the accessible `aria-label`/tooltip and one tap away in the Header Activity drawer.
- **Activity view grouping**:
  - Pending approvals/questions originating from a subagent bubble up onto the parent row into **Needs you**.
  - A parent whose foreground turn is `idle` with only background tasks running **does not** enter **Running**.
- **Optional `Show subagents` filter toggle (Phase 3, default OFF)**:
  - Placed alongside **Automated runs** in the sidebar filter popover/drawer (with scope hint: _"Includes subagents of loaded sessions"_).
  - **Desktop (`>= 48rem`)**: child rows render beneath their loaded parent with a `16px` left indent and connecting guide line.
  - **Mobile (`< 48rem`)**: **zero horizontal indentation** (preserves full `390px` row width). Child rows display a truncated `↳ Parent title` prefix on Line 2 and a compact `Subagent` label, with Pin hidden.

### 2. Conversation header Activity chip & task drawer (`TranscriptPane.tsx`)

- **Header trigger** (`#session-actions`, beside `TurnNavigator`):
  - **Desktop (`>= 64rem`)**: visible whenever `tasks.length > 0` (even when foreground turn is `idle`). Compact pill when active or unknown (`"2 active"`, or `"1? unverified"` with distinct accessible text/icon when only `unknown`), or subtle `32px` icon button with muted count when only finished tasks exist.
  - **Tablet (`48rem–64rem`, where `useNarrowLayout` `< 64rem` activates `compactRequest` while `menuMode === "popover"` per `TranscriptPane.tsx:249, 1114`)**:
    - Normal header: compact icon + numeric badge button (`36px`).
    - When `compactRequest` is active (pending approval/question needs header width): fold **Tasks (N)** into the top section of the `Ellipsis` **popover**, which closes before opening the Activity overlay sheet.
  - **Mobile (`< 48rem`, `390×844`, `menuMode === "sheet"`)**:
    - Active or unknown tasks present, normal header: unframed `36px` icon button with tiny numeric badge (capped `9+`), keeping the header single-row.
    - Finished-only tasks on mobile: no extra header button — access **Finished tasks (N)** inside the `Ellipsis` bottom sheet so mobile headers stay uncluttered.
    - When `compactRequest` is active: fold **Tasks (N)** into the top section of the `Ellipsis` bottom sheet alongside **Turns** and **Next pending** — zero extra header buttons, zero stacked `<dialog>` conflicts (reusing the close-sheet-then-open pattern).
- **Task drawer / sheet surface**:
  - **Wide desktop (when available pane width supports a split side panel, matching [ResourcePreview.tsx](../../web/src/components/ResourcePreview.tsx) slot behavior)**: opens in the right split-pane slot (`~360px`), mutually exclusive with file/log preview so the reading pane keeps comfortable width (never promising a `48rem` reading column at `64rem` alongside a `20rem` sidebar + `360px` drawer).
  - **Intermediate desktop / tablet (`48rem` up to wide split breakpoint)**: right-edge overlay drawer/sheet.
  - **Mobile (`< 48rem`)**: native `<dialog>` `rounded-t-2xl` bottom sheet (`44px` touch targets, backdrop/Escape close). **Crucial `<dialog>` layering rule**: selecting **View log** or **Open transcript** closes the `<dialog>` sheet _before_ opening `ResourcePreview` or pushing onto the child transcript stack so full-screen views never render behind the top layer.
  - **Drawer sections**:
    1. **Needs you** (if any subagent has a pending approval/question — jumps straight to the parent `InteractionTray` card).
    2. **Active & unverified** — kind icon (`Terminal` / `Bot` / `Clock`), label, evidence-honest status (`Running · 3m` vs `No completion recorded`, updated by the shared 15–30s timer), overflow notice if `truncatedActive > 0` or `truncatedUnknown > 0`, and contextual actions (`Open transcript` when `capabilities.openTranscript`, `View log` when `capabilities.readOutput`, `Stop` only when `capabilities.stop`, `Jump to call`).
    3. **Finished** — collapsed by default with count (`Finished · 5` plus `+N older omitted` if `truncatedFinished > 0`); expanding shows exit code, duration, token/tool summary, and `Open transcript` / `View log` / `Jump to call`.

### 3. Inline transcript presentation (`TranscriptItem.tsx`, `turnPresentation.ts`)

1. **In-place background shell evolution** (bound directly to `SessionTaskSnapshot` in Phase 1 — no throwaway browser-only pairing pass):
   - Launch row updates in place via `tool_call`/`tool_result.task.taskId` → `SessionTask`:
     - `Started in background` → `Running in background · 3m` (runtime evidence) or `No completion recorded` (disk-only/disconnected) → `Finished in background · exit 0 · 12s` (or `Failed in background · exit 1` / `Stopped in background`).
   - While unresolved (`running` / `unknown`), the row stays outside turn folding (`exposed`, preserving `turnPresentation.ts:169-172`). Once confirmed terminal, it becomes eligible to fold with its turn.
2. **Subagent cards** (replacing generic `"Delegated"` rows):
   - Displays role/nickname, task description, status badge, elapsed duration, tool count/tokens when recorded, latest live activity snippet when streaming, collapsible Markdown result summary, and an **`Open →`** button (added in Phase 3 when `capabilities.openTranscript` is true).
   - Parallel spawns in the same turn group cleanly into a compact summary row when collapsed (`3 subagents · 2 running`, expanding to individual cards).
3. **Accurate verbs for companion management tools**:
   - `list_agents`, `wait_agent`, `send_message`, `close_agent`, `manage_task`, `schedule`, `read_bash`, `write_bash`, `stop_bash`, `list_bash`, `TaskStop`, `TaskOutput`, `TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet` render as normal tool rows with accurate verbs (`Checked agents`, `Waited for agents`, `Read output`, `Stopped task`, `Scheduled reminder`, `Updated checklist`) instead of `"Delegated"`.
4. **`agent_notice` compact system row**:
   - Styled as a subtle muted system event (not a right-aligned user bubble), showing source icon, concise summary, and a back-link to the launching call when `taskId` matches.
   - Passive notices (`opensTurn !== true`) leave prior completed turns untouched; autonomous follow-up turns (`opensTurn: true`) group and fold cleanly under their notice via the shared `isTurnOpener` contract without shifting `TurnNavigator` user turn numbers or altering the session title.
5. **Copilot inline subagent grouping**:
   - Events tagged with non-root `agentId` are routed out of the parent foreground Work Log / final answer and summarized inside their parent `subagent.started` (`toolCallId`) card (and viewable in full via `/tasks/{taskId}/events` in Phase 3).

### 4. Child transcript drill-down & background log viewer

- **Parent-scoped child navigation stack & single active transcript SSE stream**:
  - Because `useSessionHistory.ts:32-49` reuses a single `podiumDetail` history entry via `replaceState` (and `App.tsx:2123-2127` looks up `selectedSessionId` inside the flat sidebar `sessionsRef.current`), child drill-down does **not** mutate `selectedSessionId`.
  - Instead, `TranscriptPane` / `App.tsx` maintains a bounded in-memory **child navigation stack** scoped to `(ownerNodeId, parentSessionId)` (`[{ taskId, label, endpointPath, savedParentAnchor: { seq, anchorKey, offset } }, ...]`), integrated into `useSessionHistory` (`L53-77`) with **one ordered `popstate` unwind chain**: **`ResourcePreview` first → `childStack` (popping one level and re-pushing the history sentinel while remaining depth > 0) → Parent conversation → Session list**.
    - Phone Back cleanly unwinds **Log viewer → Depth-2 subagent → Depth-1 subagent → Parent conversation → Session list** without skipping levels on a second Back press.
    - Because `selectedSessionId` never changes, the parent's unsent composer draft, focus restoration target, and exact saved reading position (`{ seq, anchorKey, offset }`, falling back to `spawnCallId` only when jumping from the Activity drawer) survive intact.
    - **Separate viewed-parent tracking for unread results**: distinguish sidebar selection (`selectedSessionId`) from the actually viewed parent transcript so `SessionSidebar` → `useUnreadResults` (`SessionSidebar.tsx:578-583`, `sessionViews.ts:123-152`) receives `viewedSessionId = isCreatingChat || childStack.length > 0 ? null : selectedSessionId` (passing `null` while any child transcript is open). That way, a new parent reply arriving while the user inspects a child transcript is not silently marked read before the user returns to the parent.
    - **Single active transcript SSE stream**: while a child transcript view is open, close the parent session's transcript SSE stream and keep only the child's `/tasks/{taskId}/events?stream=1` stream open (at most 2 SSE streams per tab — global + active transcript — preventing HTTP/1.1's 6-connection per-origin exhaustion across multiple tabs). Parent approvals and session updates continue arriving over global SSE; popping back to the parent reopens the parent stream with `afterSeq` resume.
    - Child live status derives directly from the child's own `/tasks/{taskId}/events` SSE stream (never from `sessionsRef.current`).
    - If the parent session is deleted or switches owner while viewing a child, the child stack clears cleanly with a clear return notice.
  - Header shows a compact breadcrumb (`Parent title › Hubble (/root/ui)` on desktop; `← Parent title` back button + child role subtitle on mobile), and the composer is replaced by a subtle footer notice (`Read-only subagent transcript · Return to parent`).
- **Background log viewer (Phase 4)**:
  - Reuses [ResourcePreview.tsx](../../web/src/components/ResourcePreview.tsx)'s bounded plain-text source viewer (`PreviewSource`), adding a **Refresh** button and optional tail-follow polling while `state === "running"`. Rendered strictly as plain text (never HTML/Markdown).

---

## Managed lifecycle and control boundaries

### 1. Authoritative background-work guard, bounded idle-release deferral & Delete-with-warning (Phase 0b)

All four drivers today release idle managed runtimes after ~60 seconds (`DEFAULT_IDLE_TIMEOUT_MS = 60_000`) and tear down idle runtimes during `deleteSession` and config switches. Deferral must be **empirically gated**, **wake-up safe**, **watcher-independent**, **bounded**, **external-owner safe**, and **explicitly confirmed before destructive teardown**:

1. **Empirical gate (all 4 agents)**: Phase 0a Experiment 1 tests stdio close survival for **all four CLIs** (Codex, Claude, Copilot, Antigravity). Idle-release deferral is enabled only for drivers where closing the managed client actually kills running background work or drops completion delivery.
2. **Wake-up race fix & autonomous queue draining**:
   - When the last tracked background task finishes, **restart the full 60-second idle timer** instead of releasing immediately.
   - Treat autonomous follow-up turns woken by a completion notice (including Claude's non-human `result` at `claudeDriver.ts:7813-7832`) as `running` in the runtime guard until their own turn result settles, so the CLI is never killed while reporting the completion.
   - **Queue drain invariant**: Narrow Claude's background-result rule (`claudeDriverControl.test.ts:2165-2194`) so a background result never settles or drains for an active **human** turn, **while** when a standalone tracked autonomous turn settles with no human turn active, `handleResult` emits `onTurnFinished` once so messages queued while the agent was reporting the completion (`sessionQueue.ts:1667-1680, 2282`) drain automatically instead of stranding.
3. **Browser-close watcher independence & `sendAdmissions` recheck**:
   - Because `SessionHub.maybeScheduleStop` (`sessionHub.ts:1753-1785`) stops watchers and Claude drops tails (`claudeDriver.ts:6560-6565`) when browser subscribers drop to 0, each idle-deferral timer tick must actively refresh task liveness and external ownership directly from the runtime/transcript before deciding — e.g., `thread/backgroundTerminals/list` (Codex) or `triggerImmediateTailPoll` + `scanExternalSessionOwners` (Claude, `claudeDriver.ts:8167-8178`) — and **re-verify all release guards (`status`, `turnInFlight`, `dispatching`, `sendAdmissions`, `pendingInteractions`, active background tasks, and runtime instance `connSeq`) after `await`** before tearing down (`claudeDriver.ts:6258, 8135-8141`, `codexDriver.ts:9544-9549`).
4. **Per-agent deferral condition & hard safety ceiling**:
   - **Never defer** for disk-only `unknown` tasks (only tasks observed active in this managed runtime lifetime).
   - **Codex**: authoritative `thread/backgroundTerminals/list` (plus live child subagent threads on the same runtime) queried on each 60s tick; releases automatically once empty and idle for 60s.
   - **Claude Code / Copilot CLI / Antigravity** (where no liveness-query RPC exists over the Podium transport): defer while runtime-tracked unresolved `backgroundTaskId` / `agentId` / `pendingBackgroundAgentCount > 0` / ACP background tasks remain open, subject to a **hard inactivity ceiling of 30 minutes** with zero runtime stdout, disk-transcript growth, **known task-log size/mtime growth** (counted as activity to avoid killing an actively logging dev server, though never as standalone proof of liveness), or task-event updates — releasing and marking remaining tasks `unknown` on expiry so crashed/forgotten tasks cannot leak a CLI process indefinitely.
   - **Copilot pending ACP `session/prompt` (separate issue)**: when an attached async shell keeps `session/prompt` open (`turnInFlight === true`), the idle timer is not even eligible (`acpManagedController.ts:1170-1175, 1356-1382`). Phase 0a Experiment 3 probes this separately; preserve existing send serialization until a safe protocol transition is verified.
   - **Clean shutdown honesty**: extension `dispose()` terminates managed child processes via existing `cliSpawn.ts` teardown; on POSIX (`cliSpawn.ts:497-503`) this signals the direct child process only (do not assume grandchild daemon cleanup unless verified).
5. **Unified guard across `deleteSession`, config restarts & external handoff**:
   - **External handoff — external ownership always wins**: when an external CLI owner (e.g., `claude --resume <id>` at `claudeDriver.ts:4300-4335`) is detected on send or during an idle-deferral tick, **tear down Podium's idle managed child** (never keep a second writer alive on the same JSONL!), downgrade its runtime-tracked tasks to `unknown`, emit `session_upsert` + `task_state`, and return the existing `409 session_busy`.
   - **Config switches requiring runtime restart** (e.g. `agyDriver.ts:4576-4586`): defer config application until next turn where the driver supports it; otherwise reject with `409 session_busy` rather than silently killing running tasks.
   - **Delete with active managed background work (owner-confirmed D3 policy)**:
     - **Foreground still fail-closed**: an active foreground turn, `sendAdmissions > 0`, spawning/closing runtime, or any pending foreground interaction still blocks Delete (`capabilities.deleteSession = false`, `409 turn_in_progress`; Codex delete guards at `codexDriver.ts:7358, 7445` check foreground interactions only so child-only approvals follow the confirmed background path). Background work **never** sets `lockState: "busy"` (which would lock the composer at `composerState.ts:172-179` and pause queues at `sessionQueue.ts:2502-2534`). Note: unlike idle-release deferral, the Delete warning guard applies to **all four drivers regardless of Experiment 1** (even if a driver's tasks survive stdio close, deleting the session can still orphan them).
     - **Idle foreground + active managed background work (including child-only pending approvals)**: Delete remains enabled (`capabilities.deleteSession = true`). `DeleteSessionDialog` (`web/src/components/SessionActionMenu.tsx:1100-1315`) reads the live session row from `sessions` (falling back to the opening snapshot, fixing `App.tsx:3436-3437, 3751-3760`), displays a prominent caution callout naming active background work (count from `session.activity` in Phase 0b, enriched with task labels from `SessionTaskSnapshot` in **Phase 2**), and states honestly that deleting closes the managed CLI runtime to stop them while detached grandchild processes on POSIX may still need manual cleanup. The browser sends `confirmBackgroundStop=1` **only when that background warning was actually visible to the user on confirmation**.
     - **Two-phase safety on the wire (`DELETE /api/v1/sessions/{id}?ownerNodeId=...&confirmBackgroundStop=1`)**:
       - Thread optional `confirmBackgroundStop` through `web/src/api.ts:764`, `DeleteSessionQuerySchema` (`src/server/schemas/podium.ts:870`, used by `deleteSessionRoute` at `podiumRoutes.ts:933`), `EndpointManager.proxyDeleteSession` (`endpointManager.ts:4053-4073`), `SessionHub.deleteSession`, and `AgentDriver.deleteSession` (`src/agents/driver.ts:124`).
       - If the owning driver's `hasActiveManagedBackgroundWork()` is `true` at delete time (rechecked inside `inFlightDeletes` exclusion after any async probe, `sessionHub.ts:1020-1045`):
         - Without `confirmBackgroundStop=1` (e.g. an older primary hub that does not forward the flag at `endpointManager.ts:4067-4073`, or a stale dialog opened before a background task started): **fail closed with `409`** using a single explicit error code **`background_tasks_running`** (registered in `AgentControlErrorCode` at `src/agents/types.ts:259` and mapped to HTTP `409` in `controlErrorStatus` at `podiumRoutes.ts:1572-1595`) with a clear summary message. On `background_tasks_running`, `DeleteSessionDialog` refreshes the session row (`activity`) and switches to the background-warning confirmation state requiring a second user click.
         - With `confirmBackgroundStop=1`:
           1. For **Codex**, preflight `thread/queue/list` on the live managed client **before** tearing down background work (keeping the post-close check at `codexDriver.ts:7520-7561`) so a paused message queue never stops the user's running tasks and then refuses Delete.
           2. Proceed through the existing delete teardown (`closeAndWait` + `closingClients` retention until OS exit; for Codex, also run best-effort `thread/backgroundTerminals/clean` and **unconditionally expire** all bubbled child interactions **before** the post-close `assertCanDeleteThreadState` check at `codexDriver.ts:7471`, regardless of cleanup RPC success — because `codexAppServerClient.ts:856-863, 997-1000` suppresses `onClose` during `closeAndWait`; abort with `409 session_busy` if the managed child fails to exit within the grace timeout so files are never unlinked under a live writer), then execute native session deletion as documented in `docs/records/2026-12-26-podium-session-delete-design.md`.
       - Because Delete already provides an explicit confirmed stop-and-delete path, a separate `POST .../release-runtime` endpoint is **not** required in Phase 0b (deferring any keep-session "Release idle runtime" action until concrete user demand arises).

### 2. Log-reading endpoint security boundary (Phase 4)

**`POST /api/v1/sessions/{id}/tasks/{taskId}/output`** (JSON body `{ ownerNodeId, tailBytes? }`, response header `Cache-Control: private, no-store`, routed to the verified session owner):

- **Authorization policy (aligned with the v3 access matrix in `README.md:130-150`)**:
  - Uses standard **`createAdminAuthMiddleware`** (`authMiddleware.ts:171-194, 352-368`) + global **`createOriginGuardMiddleware`** (`originMiddleware.ts:355-410`, matching `deleteSession` and Codex visualizations in `/preview`): direct localhost callers work in default keyless local mode per `README.md:130-150`, **any non-local / remote peer request (such as Dev Tunnels or non-loopback network access) requires a configured and verified Admin API Key**, plus verified `ownerNodeId` + **`requireAdmin: true` on `EndpointManager` federation** (rejecting keyless remote peers at `endpointManager.ts:3432-3437`). Consistent with the README access matrix caveat (`README.md:131`), **SSH local port forwarding and other transparent TCP tunnels** can appear local to Agent Maestro and follow the local column — operators must configure an Admin API Key on the host before exposing Podium or task logs through any transparent TCP tunnel.
  - **Relationship to `allowOutsideWorkspaceAccess` and `/preview`**: authorized strictly by **verified session ownership + control auth**, independent of `allowOutsideWorkspaceAccess` (matching Codex visualizations at `sessionPreview.ts:103` rather than workspace file previews at `podiumRoutes.ts:3174` / `sessionPreview.ts:224`), because the host never accepts a client-supplied path, never falls back to `previewFromParent`, and never trusts path strings parsed from transcript text — it computes the log path solely from the owning driver's verified `(sessionId, taskId)` projection.
  - **Federated response budget**: specify an explicit `maxBodyBytes` allowance of `6 * MAX_TASK_OUTPUT_BYTES + 64 * 1024` (1,600 KiB for the 256 KiB tail cap), because `DEFAULT_JSON_MAX_BYTES` (`endpointManager.ts:123`) is 256 KiB and valid NUL-free terminal logs rich in ASCII control characters (e.g., repeated `\r\x1b[K` ANSI progress redraws) can expand up to 6× under JSON `\u00xx` escaping plus envelope overhead.
- **Hardened bounded tail reader (`readSafeBoundedTailFile` in `src/agents/drivers/pathSafety.ts`)**:
  - Existing `openSafeRegularFile` (`pathSafety.ts:369-375`) rejects files larger than `maxBytes` and does not check hard links or directory ownership. Add a dedicated `readSafeBoundedTailFile(rootDir, relativeSegments, tailBytes)` helper that:
    1. Verifies the canonical root directory (`<agyHome>/brain/<nativeId>/.system_generated/tasks` or `/tmp/claude-<uid>`) is a real directory (not a symlink), owned by `process.getuid()` on POSIX, and for `/tmp/claude-<uid>` has `(mode & 0o022) === 0` (not group/world-writable).
    2. Walks every intermediate directory component via `assertSafeDescendantDir` (rejecting symlinks and recording `(dev, ino)`).
    3. Checks the leaf with `lstat(..., { bigint: true })` (rejecting symlinks and non-regular files) before opening with `O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG` (`O_NONBLOCK_FLAG` prevents a swapped FIFO from blocking the Node event loop before `fstat()`).
    4. Checks `fstat({ bigint: true })`: `isFile()`, `nlink === 1` (rejects hard links), `uid === process.getuid()` on POSIX, leaf identity parity against `lstat` (`lst.dev === fst.dev && lst.ino === fst.ino`, **failing closed** whenever `O_NOFOLLOW_FLAG === 0` and either `lstat`/`fstat` inode is `0n` so platforms without kernel no-follow or reliable file identity cannot bypass the root boundary via a leaf symlink), and runs `reverifyDirIdentity` after `open`.
    5. Seeks to `max(0, size - tailBytes)` on the already-verified file handle (`tailBytes` default 64 KiB, hard cap `MAX_TASK_OUTPUT_BYTES = 256 KiB`), rejects NUL/binary payloads, trims any split leading UTF-8 codepoint cleanly, and returns `{ content, truncated, totalBytes }`.
- **Platform boundary**:
  - **Antigravity**: persistent `brain/<nativeId>/.system_generated/tasks/task-<step>.log` (supported across OSes with canonical root + `nlink === 1` + symlink checks).
  - **Claude Code**: Linux `/tmp/claude-<uid>/<enc-proj>/<nativeId>/tasks/<taskId>.output` **only for `shell` tasks** (`b*` regular files; never `a*` agent symlinks). Verify macOS temp root (`$TMPDIR` vs `/private/tmp`) in Phase 0a. **Disable Claude `/tmp` log reads (`capabilities.readOutput = false`) on Windows and cross-OS mounts** until safe ownership semantics are verified.
- **Privacy**: rendered strictly as plain text, never persisted to `localStorage`/caches, and excluded from logs and telemetry.

### 3. Deterministic Stop ownership contract & subagent approval routing

**`POST /api/v1/sessions/{id}/tasks/{taskId}/stop`** (JSON body `{ ownerNodeId, generation, revision, expectedTurnId? }`, protected by standard `createAdminAuthMiddleware` + global `createOriginGuardMiddleware` + `ownerNodeId` + `requireAdmin: true` federation, matching `deleteSession` and `POST .../output`):

- **Managed-only ownership contract**:
  - Permitted **only** for verified **managed** runtimes (external, discovered, and attached sessions — including attached Codex threads — always advertise `capabilities.stop = false`).
  - Driver validates `(ownerNodeId, runtimeInstance/connSeq, threadId, task.nativeTaskId [Codex itemId], snapshot generation)` before dispatch.
  - **Pre-dispatch live recheck (anti-PID-reuse)**: for Codex `thread/backgroundTerminals/terminate`, immediately query `thread/backgroundTerminals/list`, verify the exact `itemId` still matches the active `processId`, and only then dispatch `terminate`.
  - **Turn-scoped child interruption (anti-stale-turn)**: for Codex child `turn/interrupt` (`codexDriver.ts:5387-5405`), require `expectedTurnId` (`task.activeChildTurnId`), revalidate the child thread's live `activeTurnId === expectedTurnId` immediately before dispatch, and return `409` on mismatch so a stale drawer can never interrupt a subsequent turn on a reusable child thread.
  - Return `409` on any stale/mismatched state.
  - **Graceful experimental degradation**: if an `--experimental` RPC returns JSON-RPC `-32601` (`Method not found`), degrade cleanly (`capabilities.stop = false`, keep transcript-only projection) without failing the runtime or SSE stream.
  - **Accurate child interruption labeling**: label child `turn/interrupt` according to the behavior observed in Phase 0a Experiment 4 (e.g., `"Interrupt turn"` if the child thread stays reusable, `"Stop subagent"` only if it terminates the subagent).

| Agent                         | Stop background shell                                                                            | Interrupt / stop subagent                                                               | Read disk/live log                                                                                              | Subagent approval routing                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex** (**managed only**)  | `thread/backgroundTerminals/terminate` (`--experimental`, after live `list` recheck on `itemId`) | `turn/interrupt` on child `(threadId, expectedTurnId)` _(verify semantics in Phase 0a)_ | Live `item/commandExecution/outputDelta` ring buffer; completion output on disk                                 | **Phase 0b**: parent-owned `PendingInteraction` + `origin` + foreground/interrupt isolation + plain-text origin label (card link polish in Phase 4) |
| **Claude Code** (managed)     | Unsupported unless Phase 0a confirms a deterministic `stream-json` control request               | Same                                                                                    | Hardened bounded tail read of `/tmp/claude-<uid>/.../tasks/<id>.output` (Linux/verified macOS shell tasks only) | Check `can_use_tool` payload in Phase 0a for `agent_id` / `parent_tool_use_id`                                                                      |
| **Copilot CLI** (managed ACP) | Unsupported (SDK `session.tasks.cancel` not in ACP)                                              | Unsupported                                                                             | Live `tool.shell_output` if vendor event subscription works _(verify in Phase 0a)_                              | Inspect ACP permission `_meta` in Phase 0a                                                                                                          |
| **Antigravity** (managed ACP) | Unsupported (`manage_task` is model-only)                                                        | Unsupported                                                                             | Hardened bounded tail read of `tasks/task-N.log`                                                                | Verify `has_waiting_steps` / ACP permission routing in Phase 0a                                                                                     |

---

## Phased roadmap

Each user-visible phase ships with its corresponding `docs/podium/*` updates and a `.changeset/` entry.

```mermaid
flowchart LR
  P0a["Phase 0a<br/>Live-CLI experiments &<br/>sanitized fixtures"] --> P0b["Phase 0b<br/>Correctness fixes, deferral,<br/>Delete warning & Codex approvals"]
  P0b --> P1["Phase 1<br/>Task projection, task_state<br/>& inline presentation"]
  P1 --> P2["Phase 2<br/>Activity chip/drawer &<br/>sidebar badges"]
  P2 --> P3["Phase 3<br/>Sub-resource child drill-down<br/>& Show subagents"]
  P3 --> P4["Phase 4<br/>Hardened log viewer,<br/>managed Stop & approvals"]
```

### Phase 0a — Bounded live-CLI validation & sanitized fixtures (no production code)

- **Scope**: Run the 5 bounded experiments below on a disposable temp workspace, record dated results in this record (or companion notes), and commit sanitized JSONL/RPC fixtures for all four drivers.
- **Dependencies**: None.

### Phase 0b — Driver correctness fixes, deferral, Delete-with-warning & Codex child approvals (one PR per driver + shared minimal core)

- **Scope**:
  - Introduce the minimal shared runtime task tracker and authoritative `hasActiveManagedBackgroundWork()` guard across idle-release (idle-release deferral itself gated per driver on Phase 0a Experiment 1; config-restart and Delete warning guards apply to all four drivers), config-restart paths, and `deleteSession` (includes 60s wake-up timer reset, autonomous-turn `running` tracking, watcher-independent poll + external-owner check + post-`await` `sendAdmissions`/`connSeq` reverify, and 30-minute hard inactivity ceiling counting known log growth; never sets `lockState: "busy"`). Enforce external-owner-wins teardown on `claudeDriver.ts:4300-4335` and deferral ticks.
  - Wire **Delete-with-warning (`confirmBackgroundStop=1`)** and runtime `UnifiedSession.activity` (`GET /sessions`, `GET /sessions/{id}`, `session_upsert`, `EndpointManager` federation, driver fingerprints, `mergeSessionSnapshot`): keep `capabilities.deleteSession = true` when foreground is idle; thread `confirmBackgroundStop` through `web/src/api.ts:764`, `DeleteSessionQuerySchema` (`schemas/podium.ts:870`), `proxyDeleteSession`, `SessionHub.deleteSession`, and `AgentDriver.deleteSession`; fail closed with `409 background_tasks_running` when unconfirmed (refreshing live `DeleteSessionDialog` state and requiring a second confirmation); preflight Codex `thread/queue/list` before teardown and unconditionally expire bubbled child interactions before `codexDriver.ts:7471`; tear down via `closeAndWait` inside `inFlightDeletes` exclusion before native deletion.
  - Route managed Codex child-thread approval/question `serverRequest`s to the parent session under the complete Phase 0b parent-owned `PendingInteraction` + `origin` contract: `includeSubagentInteractions=1` mixed-version opt-in (outbound edge stripping for non-opted-in consumers), plain-text `"From subagent <label>"` label, foreground-only filtering in `codexDriver.ts` (`decorateSession` `L3384-3413`, async-question reply admission `L5018, 5043, 5086`, and Delete foreground guards `L7358, 7445`), `SessionHub` → `SessionQueueManager` (`sessionHub.ts:194`, `sessionQueue.ts:875-876, 1665, 2072, 2106, 2275, 2315, 2572`), and `NotificationManager` `turn_complete` (`notificationManager.ts:3166-3176`, keeping child requests for approval/question pushes), `foregroundPendingInteractions` partitioning in `TranscriptPane.tsx` (`L1111-1137, 1281, 1666, 2071, 2105-2106`: preserving narrow-layout parent composer, `SessionQueueTray`, parent `working`/`isStreaming`, and parent async question `questionReady`), exclusion from `turnPresentation.ts:321-330`, `composerState.ts:181-212`, `observeResults`, and `applyProgress`, and bypassing `hasComposerStop` in both `ApprovalCard` (`L162-166`) and `UserInputCard` (`L504-505`) while keeping Cancel conditional on `interaction.actions?.includes("cancel")`.
  - Add opt-in minimal `agent_notice` (`includeNotices=1` + `"background_tasks_v1"` feature), passive-notice neutrality (`turnPresentation.ts:228-232, 288-296, 409-419` and skipping passive notices before turn-ID checks in `turnJournal.ts:246-265`), and the shared `isTurnOpener` contract across `transcriptWindow.ts` (including `"user:"` / `"notice:"` `anchorSequence` resolution), `podiumRoutes.ts` / `endpointManager.ts` (filtering suppressed autonomous `TurnOutcome`s when `includeNotices !== "1"`), `turnJournal.ts` (ending human dispatch batch at next opener, keeping `retireDispatch` human-only), `turnPresentation.ts`, `turnChanges.ts`, `App.tsx:2100-2114`, `useTurnActivity.tsx:262`, and `TranscriptPane.tsx:522, 577` (keeping `promptIndex.ts` human-only).
  - **Claude**: share `<task-notification>` classification across live tailing and cold metadata scans (`claudeDriver.ts:1044-1058, 1631-1652, 1747-1801`), read `toolUseResult` background fields (`backgrounded: true`), replace `startsWith("task")` with exact subagent tool matching (`agent`, `task`, `skill`), and narrow `handleResult` so background results never settle/drain an active **human** turn (`claudeDriverControl.test.ts:2165-2194`) while a standalone tracked autonomous turn emits `onTurnFinished` once to drain messages queued during the wake-up.
  - **Copilot**: share `agentId` / `user.message.source = "agent-*"` isolation across live normalization, `CopilotTurns`, and fork/permission reconstruction (`copilotDriver.ts:2336-2347, 2892-2921, 2992-3007`), **versioning the persisted fork `userTurnCount` baseline** (`copilotDriver.ts:3076`) so existing forks with inherited agent messages remain upgrade-compatible; fix `read_bash` exit-code misattribution.
  - **Codex**: fix `forkedFrom` mislabeling when `source === "subagent"`, fix `collaboration.*` tool classification, and ingest child-thread live notifications.
  - **Antigravity**: fix `manage_task` / `schedule` tool classification and parse `SYSTEM_MESSAGE` task completion / subagent reply headers into opt-in `agent_notice`.
- **Dependencies**: Phase 0a fixtures.
- **Validation**: Per-driver unit tests (live, cold-scan, Copilot legacy-fork upgrade fixture, managed Copilot completion with untagged passive notice, Claude enqueue-during-autonomous-turn drain, simultaneous parent-running / parent-async-question + child-approval isolation on wide and narrow `< 64rem` layouts, mixed-version JSON/SSE without `includeNotices=1` / `includeSubagentInteractions=1`, unconfirmed delete-while-background-running `409 background_tasks_running` with dialog refresh vs. `confirmBackgroundStop=1` teardown-and-delete including Codex queue preflight and unconditional child expiry, and foreground-turn-running delete still blocked); `pnpm check-types`, `pnpm lint`, `pnpm test`; patch changeset + `docs/podium/drivers.md` update.

### Phase 1 — Host `SessionTaskSnapshot` projection, `task_state` SSE & inline presentation

- **Scope**:
  - Implement bounded `SessionTaskSnapshot` projection (`sessionId`, independent `generation`, `revision`, authoritative `counts`, deterministic `<= 64 KiB` priority trimming including final waiting-task overflow tier with `truncatedActive`/`truncatedUnknown`/`truncatedFinished`) in all four drivers, honoring stale-field discipline (never treating Codex `thread_spawn_edges.status === "open"` or Agy `SUBAGENT_STATE_ALIVE` / unlocked `RUNNING` as liveness proof).
  - Wire `task_state` SSE replay (cached synchronous before `replay_complete`, async Codex `thread/backgroundTerminals/list` refresh after `replay_complete` with `-32601` degradation, re-emit on `reset`, retire stale controls on disconnect) and lenient `tool_call`/`tool_result.task` refs with federation ID rewriting.
  - Render in-place evolving background shell rows bound directly to `SessionTask` (kept `exposed` until terminal, then foldable; shared 15–30s client elapsed timer), Subagent cards (role, description, status, stats, collapsible result preview; no drill-down yet), accurate companion tool verbs, `agent_notice` compact system rows, and Copilot inline `agentId` card grouping.
- **Dependencies**: Phase 0b.
- **Validation**: Projection unit tests (restarts, cancellations, duplicates, resets, deterministic 64 KiB overflow including all-waiting overflow + `counts`), Vitest coverage for `TranscriptItem`/`turnPresentation`/`turnChanges`/`promptIndex` (including passive notices after completed turns), mixed-version federation JSON+SSE tests, `390×844` mobile check; changeset + `docs/podium/experience.md` & `architecture.md` updates.

### Phase 2 — Header Activity chip/drawer & Sidebar runtime-confirmed indicators

- **Scope**:
  - Expand `SessionActivitySummary` (shipped in Phase 0b for runtime counts) with disk-projected `unknown` counts and `evidence` on `GET /api/v1/sessions`, `GET /api/v1/sessions/{id}`, and coalesced edge-triggered `session_upsert`.
  - Build Conversation Header Activity chip across desktop (`>= 64rem`), tablet (`48rem–64rem` `compactRequest` popover), and mobile (`< 48rem` icon+badge, finished-only inside `Ellipsis` sheet, `compactRequest` bottom-sheet integration).
  - Build Activity drawer (split right pane on wide screens, overlay on intermediate widths, native `<dialog>` bottom sheet on `< 48rem`) with **Needs you**, **Active & unverified**, and **Finished** (plus enriching `DeleteSessionDialog` with active task labels from `SessionTaskSnapshot`).
  - Add compact Sidebar Line 2 runtime-confirmed parent-row indicator (single icon + count, capped `9+`, zero `unknown` sidebar noise).
- **Dependencies**: Phase 1.
- **Validation**: Vitest tests for `SessionSidebar`, `TranscriptPane`, `sessionList`; desktop (`>= 64rem`), tablet (`48rem–64rem`), and mobile (`390×844`) responsive + accessibility + reduced-motion checks; changeset + `docs/podium/experience.md` update.

### Phase 3 — Sub-resource child transcript drill-down & optional `Show subagents`

- **Scope**:
  - Add read-only `GET /api/v1/sessions/{id}/tasks/{taskId}/events` (full replay params including `outcomeFrom`, JSON + SSE + `EndpointManager` single-hop parent federation, skipping Host queue hydration) backed by: Codex child rollout reader (skipping `subagent_history_start_ordinal`), Antigravity lazy child reader, Claude isolated `isSidechain` child reader (outside `metaCache`), and Copilot `agentId` filtered projector.
  - Add `UnifiedSession.lineage` (optional `parentSessionId`, federation rewriting) and `isConfirmedSubagentSession` + centralized `assertNotSubagentSession` write guard across every `SessionHub` mutation entry point (`send`, `steer`, `interrupt`, `fork`, `rename`, `configure`, `delete`, `externalReplies`, `queue`) plus skipping `externalReplies.detail` in `getSessionDetail` (`sessionHub.ts:404-408`).
  - Wire **`Open →`** on Subagent cards and Activity drawer rows to the parent-scoped child navigation stack (ordered `useSessionHistory` unwind chain `preview → childStack → parent → list` with sentinel re-push, single active transcript SSE stream, exact `{ seq, anchorKey, offset }` parent anchor & draft preservation, separate `viewedSessionId` so `useUnreadResults` does not mark incoming parent replies read while a child view is open, child SSE live status, deleted-parent recovery).
  - Add opt-in `GET /api/v1/sessions?includeSubagents=1` (separate bounded child budget scoped to loaded parents, bypassing parent-only `EndpointManager` `sessionsCache` on demand) and the **Show subagents** sidebar toggle (desktop indented, mobile flat with `↳ Parent`, excluded from pins/unread via broadened `sidebarEligible`).
- **Dependencies**: Phase 2.
- **Validation**: Driver child-reader & mutation-rejection tests (including orphaned native subagent without `parentSessionId`), Claude parent-Delete non-ambiguity test, mobile nested Back (preview → depth 2 → depth 1 → parent) E2E check; changeset + `docs/podium/{sessions,experience}.md` updates.

### Phase 4 — Hardened log viewer, managed-only Stop & remaining subagent approvals

- **Scope**:
  - Add `readSafeBoundedTailFile` in `src/agents/drivers/pathSafety.ts` and `POST /api/v1/sessions/{id}/tasks/{taskId}/output` (`createAdminAuthMiddleware` + global `createOriginGuardMiddleware` + verified `ownerNodeId` + `no-store` + `requireAdmin: true` federation with `6 * MAX_TASK_OUTPUT_BYTES + 64 KiB` body cap for worst-case JSON control-character escaping; Linux/verified macOS Claude shell logs + Antigravity task logs); wire to `ResourcePreview` plain-text viewer (closing mobile Activity `<dialog>` before opening).
  - Add `POST /api/v1/sessions/{id}/tasks/{taskId}/stop` (`createAdminAuthMiddleware` + global `createOriginGuardMiddleware` + `ownerNodeId` + `requireAdmin: true` federation, verified managed ownership + `connSeq` + `generation`, live `thread/backgroundTerminals/list` recheck on `itemId` before `terminate`, live `activeTurnId === expectedTurnId` recheck before child `turn/interrupt`, accurate child interruption labeling, graceful `-32601` degradation).
  - Upgrade `InteractionCard` origin presentation (deep-link badge to child task/drawer) and wire any additional agent subagent-approval channels confirmed in Phase 0a (Claude, Copilot, Antigravity) under the Phase 0b parent-owned interaction invariant.
- **Dependencies**: Phase 3.
- **Validation**: Security & route tests (`podiumControlRoutes.test.ts`: symlink/hardlink/UID/FIFO/large-log tail/256 KiB federated escaping/auth/stale-stop & stale-`expectedTurnId` `409`), live CLI E2E smoke test, changeset + full `docs/podium/*` review.

---

## Phase 0a validation experiments

Before locking Phase 0b driver implementations, run one bounded live-CLI matrix (disposable temp workspace, minimal token budget) to replace every remaining inference with dated observations:

1. **Idle-release & wake-up survival test (all 4 CLIs)**: launch a 90s background `sleep`/script and a short async subagent via Podium's managed transport; verify (a) whether closing the client after foreground turn idle kills the background process/subagent or lets it survive, (b) whether completion notices reach disk after browser disconnect, and (c) on Claude specifically, verify the exact stdout/disk frame sequence when a completion wakes an idle session into an autonomous follow-up turn.
2. **Claude Code `2.1.358` `stream-json` & temp-root probe**: run one session spawning a background bash + async subagent with and without `--forward-subagent-text`; capture exact stdout frames (`system` task events, `parent_tool_use_id`, whether `--forward-subagent-text` leaks subagent text into parent `assistant_text`, `can_use_tool` fields during a subagent tool request, whether any `stop_task` control request exists, and confirm macOS temp log path if a macOS host is available).
3. **Copilot CLI `1.0.129` ACP probe**: run one `copilot --acp` session with `bash {mode:"async"}`, `bash {mode:"async", detach:true}`, and `task {mode:"background"}`; verify (a) exact `events.jsonl` `agentId` / `parentToolCallId` records, (b) whether `_meta["github.com/copilot"].events` honors `subagent.*` / `session.background_tasks_changed` / `tool.shell_output`, (c) whether `session/prompt` blocks on attached async shells and how send serialization behaves, and (d) what `session/cancel` does to running background tasks.
4. **Codex `0.180.0` app-server probe**: run one managed thread spawning **two simultaneous background `exec_command` processes** and one subagent; verify (a) `thread/backgroundTerminals/list` + targeted `terminate` kills only the chosen `itemId`/`processId` (leaving the second untouched), (b) child-thread `item/*` and approval `serverRequest` `threadId` routing, and (c) exact semantics of `turn/interrupt` on a child `(threadId, turnId)` across **two sequential child turns** (interrupts only the matching turn vs. terminates subagent thread).
5. **Antigravity `1.6.7` ACP probe**: verify `has_waiting_steps` meaning in `conversation_summaries.db`, whether `session/cancel` stops a running background `run_command` / `IsDaemon`, and whether a subagent permission request surfaces over the parent ACP stream.
