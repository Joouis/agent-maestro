# Podium session lifecycle

A session is a native conversation. Podium can discover it, create a new one or branch from persisted history. The owning machine performs the operation. [Drivers](drivers.md) determine which actions are possible now. [Browser state](experience.md) follows the destination through list refreshes and navigation.

## Identity and discovery

A local ID is `<agentId>:<nativeId>`. Use the [ID helpers](../../src/agents/types.ts) to build and parse it. A peer adds an [endpoint namespace](endpoints.md#routing-and-identity). Preserve native IDs as given by the agent. Titles, working directories, process IDs and parent references are metadata. Two sessions can share all of them and still need separate rows.

- `GET /api/v1/agents` reports the CLI, storage, warnings and host capabilities. A readable transcript can remain available without a working CLI. `GET /api/v1/sessions` returns a bounded, recency-ordered list of top-level conversations. Pass `includeSubagents=1` to also include a separate, bounded child budget (up to 50 subagent rows scoped to the returned top-level parents, bypassing parent-only peer caches on demand without polluting them). Confirmed subagent rows carry `lineage` (`parentSessionId`, `relation: "subagent"`, optional `label`, `agentPath`, and `depth`) and read-only capabilities; all mutation routes (`send`, `steer`, `interrupt`, `fork`, `rename`, `configure`, `delete`, external replies, and queue operations) and pinning fail closed on confirmed subagents (including orphaned native subagents without `parentSessionId`). The hub merges driver results and drivers keep the ability to resolve a particular ID outside that list.
- `GET /api/v1/sessions/{id}` resolves the selected conversation independently. Resolve the actual session before offering actions. [External replies](drivers.md#external-reply-protocol) require a fresh detail request and are skipped for confirmed subagents.
- A driver can use inexpensive directory or index metadata for discovery, then hydrate the selected transcript and working directory on demand. Watch notifications and fallback polling drive incremental refresh. Avoid starting a CLI per list item.
- Use `session_upsert` to reconcile metadata and `session_removed` for confirmed disappearance. A selection may outlive a list page. Keep a newly created session visible while the first records arrive, even if an older list response omitted it.

## History paging

The [events route](../../src/server/routes/podiumRoutes.ts) returns a JSON array or an SSE stream at `GET /api/v1/sessions/{id}/events`. Both use the same ascending `seq` values within a transcript generation. The browser limits transfer and initial rendering. The driver can still read and normalize the full file on the host.

| Request                                              | Meaning                                                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `stream=1&turnLimit=5`                               | Open the latest five turns and continue receiving live events. Count a turn in progress. The route also accepts an SSE request through the Accept header.                            |
| `turnLimit=10&beforeSeq=N`                           | Fetch up to ten older turns as JSON. The upper bound is exclusive. Keep the live stream open.                                                                                        |
| `turnLimit=5&includeSeq=N` with optional `anchorKey` | Extend the initial window back through the saved reading position. A stable key can locate the event after sequence changes. If the key disappeared, fall back to the latest window. |
| Positive `afterSeq` or `Last-Event-ID`               | Resume all subsequent events after the greater valid cursor. A turn limit applies to a fresh window after reset.                                                                     |
| No turn limit or resume cursor                       | Preserve the full-history behavior for existing clients.                                                                                                                             |

A window contains 1–50 requested turns. `beforeSeq` is for earlier JSON pages only and cannot be combined with a resume cursor or `includeSeq`. Group prompts with the same native turn ID and keep leading running status and associated tool events with the turn. Legacy Codex entries without message IDs use a digest of available role, text and record time, with explicit turn identity where available. A stable anchor can only be as reliable as the native evidence.

### Replay and reset

1. Subscribe before reading the snapshot so an append during the read cannot fall into a gap. Buffer live updates while sending the initial window. Preserve original sequence numbers even if the window starts in the middle of the file.
2. Replay pending interactions independently of the turn window. Emit `replay_complete` at the boundary between replay and live updates. The browser can now enable eligible sends and distinguish newly arriving work from old results.
3. Drain buffered events newer than the snapshot head. Avoid delivering the same pending request twice. If the live buffer overflowed, catch up from the transcript. Output queues are bounded and writers honor backpressure. A stalled connection can close and resume independently of the agent.
4. A reset during the read or a cursor beyond the current head invalidates the old history. Send a reset and fresh window, reconstruct outstanding controls and discard older in-flight pages from the previous generation. Preserve unresolved delivery state separately.

A paired endpoint receives the same paging parameters. The primary checks event order and reapplies JSON page bounds for an older peer that returns more history. For an oversized peer page, retry with fewer turns down to one. Failure to transfer one oversized turn should leave live updates usable.

### Subagent child transcripts

`GET /api/v1/sessions/{id}/tasks/{taskId}/events` serves a read-only subagent transcript (JSON array or SSE stream) with the same history paging and replay parameters (`stream=1`, `turnLimit`, `beforeSeq`, `afterSeq`, `includeSeq`, `anchorKey`, `includeNotices`, `includeOutcomes`, `generation`, `outcomeFrom`), skipping Host queue hydration and parent interaction replay. Each driver resolves ownership against the requested parent `{id}` before reading:

- **Codex** tails the child rollout thread and skips inherited parent history before `subagent_history_start_ordinal` when recorded.
- **Antigravity CLI** reads child transcripts lazily inside isolated child tails without populating top-level session discovery or `activeTails`.
- **Claude Code** reads `<project>/<parentId>/subagents/agent-<agentId>.jsonl` with sidechain records enabled inside isolated child tails outside `metaCache`/`idToPath`, keeping parent deletion unambiguous.
- **GitHub Copilot CLI** projects records matching the child's `agentId` (with dynamic binding for `sub-call-*` launches) from the parent `events.jsonl` in an isolated normalizer.

For paired endpoints, the primary routes `GET /api/v1/sessions/{id}/tasks/{taskId}/events` single-hop to the parent's owning peer (requiring `subagent_transcripts_v1`; older peers return HTTP `501 endpoint_feature_unsupported`).

### Background task logs and stop controls

- `POST /api/v1/sessions/{id}/tasks/{taskId}/output` returns a bounded UTF-8 plain-text tail (`{ content, truncated, totalBytes }`, default 64 KiB, maximum 256 KiB) with `Cache-Control: private, no-store`, requiring Admin authentication when enabled, verified `ownerNodeId`, and a URL-safe `taskId`. File-backed reads (Linux Claude `b*.output` shell logs and Antigravity `tasks/task-<N>.log`) enforce `readSafeBoundedTailFile` (no symlinks, hardlinks, FIFOs, devices, or group/world-writable temp roots); live Codex (`item/commandExecution/outputDelta`) and Copilot (`tool.shell_output`) tasks read from bounded 256 KiB per-task in-memory ring buffers.
- `POST /api/v1/sessions/{id}/tasks/{taskId}/stop` dispatches deterministic protocol-backed cancellation strictly on AM-managed runtimes (`{ stopped, action: "stopped" | "interrupted" }`), requiring Admin authentication when enabled, verified `ownerNodeId`, and current `generation` / `revision` (plus `expectedTurnId` for Codex child `turn/interrupt`, returning `409 task_conflict` if stale). Supported actions are Codex `thread/backgroundTerminals/terminate` (rechecked against live `thread/backgroundTerminals/list`), Codex child `turn/interrupt`, and Claude Code `stop_task` for `local_bash` tasks. External, discovered, attached, and read-only subagent sessions reject stop requests.
- For paired endpoints, both routes require Admin credentials and peer feature `task_controls_v1` (older peers return HTTP `501 endpoint_feature_unsupported`). The federated `/output` proxy enforces a 1,600 KiB response body cap (`6 * 256 KiB + 64 KiB`) to accommodate worst-case JSON control-character escaping on a full 256 KiB log tail.

## New Chat

Opening [New Chat](../../web/src/components/NewChatPane.tsx) creates a browser draft. The first explicit send requests a new native session and its first turn together. This avoids creating empty sessions while users explore models or folders.

The primary host stores one model and effort pair per agent in `~/.agent-maestro/podium.json`. A new draft reads the preferences from the primary, even when the selected machine is a peer. Explicit selections in New Chat and successful changes in an existing session update that agent’s entry. Opening an existing session never changes the preference. Changing only the effort preserves the saved model even when the current machine uses a fallback. New Chat uses the saved pair while the model catalog loads and restores only compatible values once the catalog arrives. An unavailable model falls back to the agent default without overwriting the saved choice. No permission mode, credentials or draft text are stored in the pair.

1. Select a machine and agent. Fetch agent configuration choices and workspaces for that destination. Start with a safe permission mode. An explicit **High risk** selection applies to this draft without a second confirmation. Changing the target resets the options, folder and permission mode. Preserve the prompt if a machine disappears.
2. Use [WorkspacePicker](../../web/src/components/WorkspacePicker.tsx) with `GET /api/v1/podium/workspaces` and `GET /api/v1/podium/directories`. An absolute path belongs to the selected OS. Keep its native separators. A displayed recent path is a suggestion that must be rechecked on submit.
3. Post `agentId`, `cwd`, `text`, optional `config`, destination and `clientRequestId` to `POST /api/v1/sessions`. The owner validates the request, checks workspace eligibility and applies the effective configuration before sending. A driver must never submit the first prompt to a different session after a failed handshake.
4. HTTP 201 returns the new session. The first turn can still fail after the response. Join the returned ID to the live stream. If an upsert already arrived, keep the newer state. If a removal for that ID arrived first, avoid resurrecting the session and preserve the recoverable draft.

### Workspace rules

The [working directory checks](../../src/agents/drivers/cwdValidation.ts) run on the owning host. With `agent-maestro.allowOutsideWorkspaceAccess` disabled, browse within open workspaces. Starting a session also permits an exact eligible recent project directory. That exception does not authorize browsing its parent or arbitrary descendants. The host excludes unsuitable roots and agent storage from recent suggestions.

Resolve the actual local directory and compare filesystem identity at the operation boundary. A string prefix alone cannot distinguish links, similarly named directories and replaced folders. Windows drive and path semantics differ from POSIX. Cross-OS storage can remain readable even when the host cannot safely establish process ownership. In that case keep control unavailable.

Claude's headless mode does not present an interactive project trust dialog. New Chat and Fork therefore require existing trust in the active Claude profile or a qualifying trusted VS Code workspace. Selecting a path in the web picker never records trust for Claude.

### First-turn observations

The following behavior was observed in Linux trials with Node 24.22.3. The key distinction is when a session ID becomes valid and when its history becomes readable.

| Client                 | Native start and permissions                                                                                                                           | Earliest persistent evidence                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Codex 0.175.0          | `thread/start` then `turn/start`. Supply the sandbox and approval policy at the appropriate stages. Preserve a configured safe mode such as read-only. | The thread ID and expected rollout path arrive before the file exists. The first turn writes the rollout.           |
| Claude Code 2.1.333    | Allocate a UUID for `--session-id`, initialize the stream and reconcile the permission mode before the user message. Default to `default`.             | The first user message precedes the JSONL flush. Keep creation state separate from an externally attached approval. |
| Copilot CLI 1.0.124    | ACP `session/new` followed by model, effort and permission configuration. Default `allow_all` to off.                                                  | Workspace metadata and a lock can precede `events.jsonl`. The prompt starts the event log.                          |
| Antigravity CLI 1.5.28 | ACP `session/new` with model, thought level and mode reconciled before prompt. Default to `default`.                                                   | The brain directory and native identity can precede an asynchronously written transcript.                           |

Drivers retain transient creation metadata until a native file can replace it. Keep it visible to direct reads, discovery and updates during that interval. Correlate runtime failures with the same ID. A terminal failure before any durable session exists can remove the transient row. An existing transcript can instead report `lastError`. Never treat the absence of an immediate file as permission to create another session.

## Fork

`POST /api/v1/sessions/{id}/fork` creates an independent conversation without submitting a prompt. The owner rechecks saved history, source working directory and current support. The child receives its own ID, title, provenance and safe initial permissions. The source remains open, even when it is running. Only persisted content can be inherited. A fork cannot inherit a live approval, active process or unsent browser draft as executed work.

The December 11 experiments identified a different persistence boundary for each client. Versions here refer to the fork trials. The separate New Chat trials above used different builds of Claude Code and Antigravity.

| Client tested                                                    | What happened                                                                                                                                                                 | Driver decision                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Codex 0.175.0](../../src/agents/drivers/codexDriver.ts)         | `thread/fork` succeeded while an existing writer blocked resume. The new rollout could contain a trailing source start and no `turn_context`.                                 | Use a short-lived app-server for fork and naming. A scoped `.podium-forks/<id>.json` marker records the inherited boundary and safe mode so old activity does not make the child appear running.                                                       |
| [Claude Code 2.1.3](../../src/agents/drivers/claudeDriver.ts)    | Native `--fork-session` did not materialize a file during initialization. A copied transcript resumed under a new UUID while the original process remained open.              | Build a new JSONL file atomically. Rewrite identity and directory, normalize permissions and discard unfinished trailing input or unresolved tool work. No prompt is needed to make the child visible.                                                 |
| [Copilot CLI 1.0.124](../../src/agents/drivers/copilotDriver.ts) | ACP returned method-not-found for `session/fork`. A separate session directory successfully loaded and replayed history.                                                      | Stage a new directory, rewrite session and workspace metadata, normalize the incomplete tail and copy supported auxiliary data such as checkpoints. Exclude live locks and links. Publish atomically and restore manual permissions on load.           |
| [Antigravity CLI 1.5.29](../../src/agents/drivers/agyDriver.ts)  | ACP `session/fork` worked while the source was occupied. The child database and brain directory appeared immediately. ACP retained context before a child transcript existed. | Check advertised fork support and persist `brain/<id>/.podium-fork.json` before closing the temporary client. The marker distinguishes a user fork from internal database-only sessions. A blank initial transcript does not imply lost model context. |

A native operation can succeed before naming, permission reconciliation or metadata publication finishes. Preserve a known child ID when reporting an uncertain outcome. A browser should check the list before asking to create another child.

## Delete

`DELETE /api/v1/sessions/{id}` permanently removes an idle session using each agent's native delete mechanism or verified disk contract. The request requires Admin authentication when enabled and verifies `ownerNodeId` on paired endpoints before forwarding.

- Active turns, pending interactions, externally attached or locked sessions, unknown lock probes, queued replies, and concurrent mutations fail closed with `409`.
- **Codex** runs `thread/queue/list` and `thread/delete` over a short-lived private app-server (`experimentalApi: true`) and cleans `.podium-forks/<id>.json`.
- **Claude Code** validates a single exact-case transcript, writes SHA-256 tombstones under `state/deleted-transcripts/`, removes companion files/directories while preserving `file-history/`, and unlinks `<id>.jsonl` last.
- **GitHub Copilot CLI** rechecks external locks (rejecting non-empty, non-regular, or active `.workspace-fork.lock` files — checked via `/proc/locks` on Linux and `/usr/sbin/lsof` on macOS, where any non-owned open descriptor blocks deletion; on Windows, held advisory locks on that permanent file are not probed directly and deletion relies on `inuse.<pid>.(lock|hold)` plus 0-byte regular-file verification), removes companion entries, unlinks `events.jsonl` as the commit point, cleans idle/dead lock files, and best-effort prunes `session-store.db`.
- **Antigravity CLI** runs `agy conversations clean --yes <id>` on the default Antigravity home directory and reconciles `conversations/` and `brain/` artifacts.
- Confirmed deletion emits `session_removed` with `deleted: true` and cleans up primary pins best-effort. Uncertain timeouts return `504 endpoint_outcome_unknown` without retrying automatically.

## Retries and duplicate creation

[SessionHub](../../src/agents/sessionHub.ts) keeps a bounded, in-memory record keyed separately for creation and fork. A request ID denotes one intentional operation. The creation fingerprint includes the agent, directory, trimmed text and normalized configuration. A fork uses the source ID and normalized optional title.

- Concurrent identical requests share the operation. Reusing the same ID with different input produces an idempotency conflict. A successful replay checks that the session still exists and returns current metadata.
- A definite failure before dispatch allows another attempt. An uncertain dispatch retains the outcome so a retry cannot silently send the prompt twice. Client disconnection does not prove cancellation.
- Settled entries normally last two minutes. Restarting the owning host loses them. On an ambiguous result, inspect the session list before intentionally starting over. The [external reply protocol](drivers.md#external-reply-protocol) has its own receipts and retention rules.

See [New Chat driver tests](../../src/test/agents/newChatDrivers.test.ts), [fork fixtures](../../src/test/agents/forkSession.test.ts), [working directory tests](../../src/test/agents/cwdValidation.test.ts) and [hub tests](../../src/test/agents/sessionHub.test.ts).
