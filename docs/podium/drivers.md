# Podium agent drivers

Use the [control decision diagram](architecture.md#control-decisions) to separate turn state, ownership and the action being requested. This page records the differences among native clients. The [session lifecycle](sessions.md) describes what New Chat, resume and Fork guarantee to callers.

## Capability matrix

An idle conversation can still have a live writer. Reading its history requires no control of that writer. To diagnose an unavailable action, start with the row for the client that has the conversation open.

| Agent                               | AM-managed actions                                            | While another client owns the session                                                                                       | What to check when Send is unavailable                                           |
| ----------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [Codex](#codex)                     | Send, steer, approve, answer and interrupt                    | Attach to a writable shared daemon where supported. An eligible macOS terminal or Desktop writer can accept one idle reply. | [Can AM find the CLI and verify the idle writer?](#codex-external-replies)       |
| [Claude Code](#claude-code)         | Send, approve, answer and interrupt                           | The opt-in permission hook can surface a pending request. Free-text follow-ups require the owner to release the session.    | [Is this an approval or a new message?](#claude-external-approvals)              |
| [GitHub Copilot](#github-copilot)   | Send, approve, answer and cancel via ACP                      | An authorized CLI or Desktop connector can accept an idle reply in the original session.                                    | [Has this client reported idle and kept a poll open?](#copilot-external-replies) |
| [Antigravity CLI](#antigravity-cli) | Send, approve, answer single questions and cancel through ACP | Watch the external session. Wait for release to resume, or fork eligible history.                                           | [Is there an active owner and a usable working directory?](#antigravity-cli)     |

All four support discovery, live history, New Chat, Fork and native Delete when the required native storage, client and workspace are available (Claude Code and Copilot CLI also allow local deletion when their CLI is absent; Antigravity CLI requires the default home directory). Codex, Claude Code and Copilot CLI support rename. Available models, effort levels and permission modes depend on the runtime. [Environment Doctor](../../web/src/components/DoctorModal.tsx) reports host capabilities. A selected session can expose fewer actions.

## Recorded interactions

[Native question formats](../../src/agents/interactionSignals.ts) feed the same [question card](../../web/src/components/RecordedQuestions.tsx). The [history matcher](../../web/src/components/recordedInteractions.ts) pairs answers within a session. Preserve ordinary tool details when parsing fails, the tool reports an error or the output is unfamiliar.

| Agent           | Recorded question                                                                                                       | Answer evidence                                                                                                                                    | Approval evidence                                                                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex           | `request_user_input_async` plus the matching final message ID and exact Markdown copy, or blocking `request_user_input` | A user message containing the structured reply envelope for async questions, or the JSON `answers` object in the `request_user_input` tool result. | Live app-server approval requests. The sampled rollouts had no independent user approval record.                                                                 |
| Claude Code     | `AskUserQuestion` with headers, question text, choices and multi-select flags                                           | Match `tool_use_id` and read the question-to-answer map in `toolUseResult.answers`. Keep annotated results in the work log.                        | Explicit user decisions in `permissionDecision` on a matching tool result. A configuration decision or an answer to a question does not count as human approval. |
| GitHub Copilot  | Native `ask_user` with choices or a structured form in `tool.execution_start`                                           | Match `toolCallId` to successful completion. For forms, read the field values from `human_response.recorded`.                                      | Pair `permission.requested` and `permission.completed` by request ID and label policy decisions separately.                                                      |
| Antigravity CLI | `ask_question` in `PLANNER_RESPONSE.tool_calls`, with a JSON-encoded questions array                                    | Use the driver's FIFO pairing with a `GENERIC` result and check the numbered answers in order.                                                     | Live ACP permission requests. The sampled transcript had no independent user approval record.                                                                    |

The 2026-12-17 local check covered 37 Codex question sets, five Claude Code calls and 34 Copilot calls. A dedicated Antigravity CLI 1.5.32 session recorded a single-choice prompt before selection and a result containing `A1: Blue` afterwards. The parser accepts an ordered sequence of such lines. Only the single-answer case was observed in a live Antigravity client. No private question content is needed for the regression fixtures.

A live control request takes precedence over transcript evidence. Where a driver observes an unanswered native question during an active turn, its session can carry `waiting_question` and a stable `observedRequestId`. Locked Copilot sessions can also show `waiting_approval`. These observations provide no permission to respond. A separate one-use offer can authorize a queued Codex answer. Only the live `pendingInteractions` route can resolve a native approval. A command, a permission setting, a cancellation or an ordinary sentence ending in a question mark cannot establish a pending request.

## External reply protocol

A normal send may resume saved history. An external reply must preserve the native owner. [SessionHub](../../src/agents/sessionHub.ts) routes the latter through [ExternalReplies](../../src/agents/externalReplies.ts) and the driver's `externalReplyState` and `sendExternalReply` methods. A [paired destination](endpoints.md#pairing-and-storage) also needs its own authenticated connection for the detail check and send. This path offers one text message. It provides no general queue management or same-turn steering.

1. Fetch `GET /api/v1/sessions/{id}?externalReply=1` on selection. Only authorized detail requests can receive an offer. Sidebar rows and event streams carry no offer. An idle `discovered` session or a verified external Codex Desktop question with no pending control requests can be a candidate. The driver checks the actual owner, completion and local state. A live managed runtime, incompatible pending changes or an unready fork can rule it out.
2. An eligible detail includes `capabilities.replyToExternalSession`, `externalReplyToken` and `externalReplyContext`. The context lets [drafts](experience.md#drafts-and-delivery) compare the same client and turn across renewals. Only the token authorizes this particular offer. A locked response may retain context without a token while pickup is pending.
3. Send `mode: "externalReply"`, the text, token and a fresh `clientRequestId` to `POST /api/v1/sessions/{id}/messages`. Concurrent readers of the same idle observation share an offer. AM reserves it once, coalesces matching attempts and rechecks the native state before dispatch. A stale offer must never fall through to a managed resume.
4. A native receipt produces `action: "submitted"` and a `receiptId`. The original app schedules execution. It can start other work between observation and pickup. A receipt confirms submission only. A lost acknowledgment can produce `delivery_unconfirmed`.
5. On an uncertain reply, use the read-only `POST /api/v1/sessions/{id}/reply-status` with the original `clientRequestId` and text in the body. This operation has the same authorization requirements as external replies. It cannot claim an offer or dispatch a message. Codex uses the request ID as its native client message ID. Its queue and recent user messages can confirm pickup or reveal an edit after the host cache expires. Missing records leave delivery unknown. Copilot relies on the host receipt.

Unclaimed offers and completed attempts have a two-minute retention window in bounded process memory. After submission the initial hold is 30 seconds. Elapsed time alone cannot turn the same consumed idle observation back into a new offer. A nonempty queue also keeps Send unavailable. A host restart loses these in-memory records. No browser or peer should replay an uncertain write automatically.

## Codex

[CodexDriver](../../src/agents/drivers/codexDriver.ts) reads rollout JSONL under `<codexHome>/sessions`, with session metadata and names from the native records and index. These observations affect both the initial scan and live replay.

- A child rollout can contain its parent's `session_meta` in the copied history. The first metadata record identifies the child. Later records must never overwrite that ID or reassign the parent's file mapping. Titles alone cannot identify duplicates.
- Desktop 0.177.4 could record `source: "vscode"` and `originator: "Codex Desktop"` together. Prefer the explicit Desktop origin while preserving subagent classification. Use the same rule in the list and the transcript.
- Desktop can run `thread/revert` before resending an edited prompt. The thread ID stays the same and a new rollout carries a `history_base` reference. Replay the retained prefix of each predecessor up to its byte boundary, then follow the current file. A change of file resets the event stream. Only the current file supplies evidence for external replies.
- Once Podium sees a revision, it reloads the conversation window on reconnect even if Desktop has switched back to the original file. Different versions can reuse the same event numbers.
- Podium matches the filename in the native index using either Windows or POSIX separators. Without the index, Podium checks which revisions point to earlier ones before choosing among files created on the same day. This keeps the edited message visible even when the original filename has the same or a later timestamp.

In the 0.172.0 logs, lifecycle events delimited turns. Completed items supplied user and assistant content. A shell command could also appear as a lower-level function call. Correlating by call ID keeps a single visible step and avoids duplicating echoed messages.

**Managed and attached paths.** In the Codex CLI 0.172.0 experiment, loading a thread took an exclusive writer lock even at idle. A second `thread/resume` reported an active writer. A different app-server could not interrupt the first process's thread. Unsubscribing did not immediately evict a loaded thread.

- Attach through the shared Unix daemon only for an already loaded thread. Loading an unused thread there just to read it could strand the writer on a long-lived daemon.
- For eligible saved history, create a private [app-server client](../../src/agents/drivers/codexAppServerClient.ts) on demand and resume over stdio. A writer conflict leaves live watch available. Retry refreshes the session. Some Codex locks only become apparent during the next explicit resume or send.
- Start a turn with `turn/start`. A steer targets the active turn ID. Recheck the ID if a turn completes during composition. Interrupt and interaction replies must reach the runtime owning the request. Release idle managed children once pending interactions clear.

### Codex goals

A goal update can precede `task_started` and the only user-facing copy can be an `external_goal_objective` fragment in a response item. This happens even in rollouts that normally use completed user items. Preserve the objective once with its turn ID and a stable reading key. Skip internal context, mirrored copies, status changes and token accounting. A goal prompt uses the same history window, copy and turn navigation as a regular message.

### Codex external replies

Check **Environment Doctor → Codex** on the owning machine first. Even for Codex Desktop, AM needs a discoverable `codex` CLI to run the queue checks. If Doctor reports **CLI not on PATH**, make the CLI available to VS Code and use the refresh icon in Doctor. Readable history alone cannot enable sending.

The [macOS path](../../src/agents/drivers/codexExternalReply.ts) distinguishes an interactive terminal writer or supported Desktop process from a generic app-server or automated run. It checks the selected thread without resuming it. For an ordinary message, the latest identifiable start in the rollout tail must have matching completion evidence. A delayed completion for an older turn cannot qualify the current one.

After two minutes without a log update, a discovered thread can drop out of Running while Codex is still working. If the latest turn has a start and no matching completion, Podium keeps sending disabled and shows the age of the last transcript update. The session host recalculates the age on each check. The open conversation rechecks automatically while visible and connected. **Retry** checks again without sending a message.

Codex Desktop can append final command results for earlier turns when it exits. The last 512 KiB can contain these results and the latest completion without any turn starts. Treat the completion as a candidate only if every trailing command result carries a different turn ID. Validate the entire suffix after the matching completion, even across a delayed completion from another turn. A result for the candidate itself, an untagged result, a new user-requested goal or another start blocks the reply. An unpaired tool result also blocks a reply. Desktop can append UI state after completion, so a matching pair of `untrusted_input` call and result records is treated as metadata. The native client must independently confirm that the candidate is its latest finished turn. If a verified writer is present and idle status is unclear, show that distinction and let Retry repeat the check without attempting a managed resume.

A short-lived client reads `thread/turns/list` and `thread/queue/list`. For ordinary replies require a matching turn with status `completed` or `failed` and an empty queue. A `task_complete.error.message` belongs to that turn in the transcript. It does not determine whether another reply can be sent. Send one `thread/queue/add` and retain the submission ID. The [native queue](https://github.com/openai/codex/pull/38456) and [pickup](https://github.com/openai/codex/pull/39034) are separate. Missing support or ambiguous state leaves the conversation watchable. See [client observations](#evidence-and-limits).

A [Codex asynchronous question](https://github.com/openai/codex/pull/42178) can appear while the agent continues. On macOS the external Desktop answer path checks the active writer and latest native turn, an empty queue and an unresolved question within the last 512 KiB. A second app server can report a live Desktop turn as `interrupted`. Only the question path accepts that observation, with independent writer and transcript checks. An offer binds the writer, turn and question ID. A response must carry one answer per matching question in the [Desktop envelope](https://github.com/openai/codex/blob/main/codex-rs/context-fragments/src/answered_question.rs). The driver rechecks the question before queue submission. The original client can still answer between submission and pickup. The test answer appeared in the next turn. Queue acceptance does not resolve the original request synchronously.

## Claude Code

[ClaudeDriver](../../src/agents/drivers/claudeDriver.ts) reads `<claudeHome>/projects/<encoded-project>/<sessionId>.jsonl`. Read the working directory and entry point from conversation records. The first line can be unrelated metadata. An encoded project name alone cannot reconstruct an arbitrary filesystem path.

The same assistant message ID can span multiple JSONL lines carrying different content blocks. Keep the blocks and pair `tool_use` and `tool_result` by call ID. Sidechain records, compact summaries and command wrappers must not become extra user prompts. Treat a synthetic interruption marker as a turn boundary. A `turn_duration` system record can also establish completion.

In a Claude Code 2.1.333 trial, the client registered sessions in `<claudeHome>/sessions/<pid>.json` without an exclusive writer lock. Check live PIDs before resume, exclude AM's own children and tolerate stale PID files. On Windows a launcher PID can differ from the actual Claude PID. The initialization response helps distinguish them. These checks cannot prevent another process opening the same session immediately after a check.

The [stream client](../../src/agents/drivers/claudeStreamClient.ts) exchanges bidirectional `stream-json` over stdio with `--permission-prompt-tool stdio`. Initialize the control channel and verify the reported `session_id` against the requested session. A mismatch ends that runtime. The managed path permits one active turn at a time.

- `can_use_tool` creates a pending approval. Offer **Accept for session** only for session-scoped suggestions. A remote approval must not silently update project or user settings.
- `AskUserQuestion` presents stable question IDs to the browser and maps answers back to the native question text. Keep the original question data with the pending request.
- When stopping a turn, cancel outstanding tool requests with the native interrupt decision. With no request to resolve, send the control interrupt. Clear affected cards on completion, cancellation or child exit.

### Claude external approvals

[Setup and removal](../../README.md#opt-in-claude-code-remote-approvals--away-mode) are explicit user actions. The [hook manager](../../src/agents/drivers/claudeHookConfig.ts) updates only AM's entry under `PermissionRequest`, preserves unrelated settings and coordinates changes across windows. The HTTP hook stays on the local host with its own credential. An AM-managed child uses its stdio control path and is marked to avoid a duplicate external prompt.

The 2.1.333 hook experiment established three behaviors that shape the implementation.

1. An empty successful response or `{}` leaves the decision to Claude. When [Away Mode lacks an active responder](notifications.md#presence-and-away-mode), return immediately so a local prompt remains usable.
2. A user can answer in the terminal while the HTTP request stays open. The driver correlates transcript progress with the pending call and clears the card when the tool result or turn completion arrives. Socket cancellation by itself misses that case.
3. A held request has a server deadline of 290 seconds inside the hook's 300-second timeout. Disconnect, loss of the responder, removal or expiry must release pending work. A late answer cannot be applied to a later request.

## Shared ACP behavior

The Linux trials used Node 24.22.3, Copilot CLI 1.0.112 with ACP server 1.0.124, and `agy` 1.5.28. Record the ACP server version separately when the launcher and runtime differ.

The [ACP client](../../src/agents/drivers/acpClient.ts) implements newline-delimited JSON-RPC over stdio. The [managed controller](../../src/agents/drivers/acpManagedController.ts) owns session load, prompt dispatch, pending permissions, configuration and idle release. The disk reader remains authoritative for history.

| Observed with Copilot 1.0.124 and Antigravity 1.5.28                                          | Consequence                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both negotiated ACP version 1 and offered `session/load`. Load replayed session updates.      | Suppress historical message and tool updates during load to avoid duplicating the tailed transcript. Keep configuration updates in wire order.                                |
| A prompt resolves only when the turn ends or is cancelled.                                    | Control calls have bounded waits. A live `session/prompt` can outlast the ordinary 30-second control timeout. Writing the request and finishing the turn are distinct events. |
| Copilot used numeric permission IDs and Antigravity used strings. Their option sets differed. | Preserve the native ID type and map only offered options. Reply with the chosen option ID, or cancel the request.                                                             |
| `session/cancel` is a notification. Both clients supported `session/close`.                   | Resolve pending permission requests before cancellation. Best-effort close precedes child shutdown.                                                                           |

Use [ACP configuration parsing](../../src/agents/drivers/acpConfigOptions.ts) for model choices and effort rather than inferring supported values from labels. With configuration arriving during start or load, reconcile the latest reported values before deciding which overrides to apply.

## GitHub Copilot

Managed Copilot connections advertise `clientCapabilities.elicitation.form`. Copilot CLI 1.0.130-6 sends `elicitation/create` for a structured `ask_user` call. Podium returns the selected values or custom text on that request. A question recorded by an external client stays read-only in Podium.

[CopilotDriver](../../src/agents/drivers/copilotDriver.ts) reads `<copilotHome>/session-state/<id>/events.jsonl` and `workspace.yaml`. Workspace metadata can exist before a displayable turn. Combine the native update time with event file changes when sorting, so a new turn can move the row without a metadata rewrite. Pair `tool.execution_start` and `tool.execution_complete` by `toolCallId`. An assistant message with tool requests can be commentary during an ongoing turn.

The 1.0.124 ACP server held `inuse.<pid>.lock` during ACP load. A second load could return `-32002` even though the history existed. A dead PID did not block loading. Distinguish a busy session from a genuinely missing one and recheck before control, including reuse of a managed runtime.

### Copilot external replies

The optional [user extension](../../assets/copilot/extension.mjs) and [AM connector](../../src/agents/copilotConnector.ts) operate independently of managed ACP. Desktop can receive replies without a CLI executable. Installation alone says nothing about a particular session's readiness.

- CLI and Desktop can share one installation under the same Copilot home. Each original client must authorize and load it. [Environment Doctor](../../README.md#copilot-external-replies) installs or repairs AM-owned files locally. Repair rotates the separate connector credential. Removal revokes access and preserves unrelated files and user preferences.
- The extension calls `joinSession()`. A `session.idle` event establishes a fresh observation. Input, new work, permission requests, aborts or shutdown invalidate it. A live poll binds the observation to the home, session, owner process and connection. A late poll from the previous connection cannot displace a replacement.
- On receipt of a matching command the extension calls `session.send` with `mode: "enqueue"` once. The [SDK receipt](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/steering-and-queueing) returns through the local connector. A disconnected connector gives no evidence that the native writer released the session.

## Antigravity CLI

[AgyDriver](../../src/agents/drivers/agyDriver.ts) prefers `<agyHome>/brain/<id>/.system_generated/logs/transcript_full.jsonl` for history and live updates. If the full log is missing, unreadable or has no displayable records yet, Podium falls back to `transcript.jsonl` in the same directory. That log can omit the middle of long replies and mark the gap with `<truncated … bytes>`. Podium uses the latest activity in either readable, nonempty log for background polling and the session’s last update time. A newer compact log alone does not replace the full text.

When switching logs, Podium waits until the replacement contains the previously displayed messages and tool events. If the full log is being rewritten and the compact copy is still behind, the previous replies stay visible while the files catch up. Podium reads a recreated log from the beginning, even when it has the same size as the old file.

Annotations and `history.jsonl` supply titles and working directories. When history lacks a directory, default-home ACP discovery can supply it. Conversation files and presence evidence help distinguish top-level sessions from subagent logs. This avoids a native SQLite dependency.

The 1.5.28 client joined relative home flags under the OS home directory. AM supports the default `~/.gemini/antigravity-cli` and can express an eligible two-component path under the home using the native flags. A custom storage path that the CLI cannot represent must not silently launch a runtime in the default home.

- An active external client can hold `presence/<id>.lock`. ACP load itself did not hold that lock. Where supported, check the lock non-blockingly. List checks can be cached. Sending requests a fresh check, but ownership detection is best effort. Without `flock` the default-home fallback uses `agy conversations list --limit 0`. If that command fails, the driver sees no active IDs. An enabled composer alone cannot confirm that the original terminal released the session.
- The 1.5.28 logs recorded tool calls in `PLANNER_RESPONSE` and results in separate `GENERIC` records. Match results in call order. Even a background step marked `RUNNING` consumed a position because the record remained in the log. Skipping that position would shift subsequent results onto the wrong tools. A running-looking final entry alone cannot establish a live writer.
- In 1.6.5, ACP returned `end_turn` for `ask_question` and used the next text prompt as the answer. Closing the idle process cancelled the question. Podium defers idle release while a viewer has the conversation open and the question is pending. A single question can accept one choice, several choices on one line or custom text. Calls with multiple questions stay read-only because the client repeats the same text for each answer.
- Only an existing ACP connection can drive the managed session. The [Remote Control UI](https://antigravity.google/docs/remote-control/) and [ACP steering](https://antigravity.google/docs/ide/extensions/acp/) did not establish a way to join an arbitrary external terminal.

## Evidence and limits

The December 14 macOS trials used an isolated VS Code Insiders host. The CLI reply trials used real clients with local model fixtures. Desktop trials used dedicated conversations with live responses. These observations pin behavior to client versions. See the [v3 launch results](../v3-release-checklist.md#6-external-idle-replies) for the original evidence and [manual validation](../testing.md#manual-validation) to check a new candidate.

| Client                                  | Observation                                                                                                                                                                                                           | What the observation establishes                                                                                                                                                                                                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex CLI 0.172.0                       | A private interactive terminal without a shared daemon received a queued message. Browser sends to a separate idle terminal succeeded locally and through an authenticated peer.                                      | A supported macOS terminal can retain the writer during a reply.                                                                                                                                                                     |
| Codex Desktop, embedded client 0.177.4  | An initial active-turn experiment was followed by a dedicated idle thread with a live writer, completed turn and empty queue. A 390 × 844 browser send returned a receipt and added one turn visible in both clients. | The tested macOS writer layout supported same-thread idle delivery.                                                                                                                                                                  |
| Copilot CLI 1.0.127-0 and Desktop 1.7.0 | The packaged connector reached each client. Desktop received a single turn from a 390 × 844 browser, kept the writer and became eligible again. Removing the connector removed the offer.                             | Both clients worked. The earlier shared-installation trial used a prototype and CLI 1.0.126, which needed experimental features and launch approval.                                                                                 |
| Claude Code 2.1.322                     | A [Stop hook](https://code.claude.com/docs/en/hooks#stop) in print mode caused two model calls inside one result. Streaming input reached an ongoing turn between tool calls.                                         | Neither demonstrated a new user turn in a separate idle terminal. [Channels](https://code.claude.com/docs/en/channels) and [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) remain research leads. |
| Antigravity CLI 1.5.30                  | A [Stop hook](https://antigravity.google/docs/hooks/) continued interactive and print runs. Print mode reported one turn.                                                                                             | End-of-turn continuation cannot wake an already idle conversation.                                                                                                                                                                   |

## Adding a driver

1. Define the native identity, storage root and ownership evidence. Record the client version, operating system, observed command or protocol and persistence timing. Test missing CLI and history-only installations separately.
2. Extend [agent types](../../src/agents/types.ts), [route schemas](../../src/server/schemas/podium.ts), [web types](../../web/src/types.ts) and [display metadata](../../web/src/agentMeta.ts). Register the driver in [ProxyServer](../../src/server/ProxyServer.ts). Start with probe, list, detail, normalized events and watcher cleanup.
3. Add the agent ID to both [browser navigation](../../web/src/utils/notifications.ts) and the [service worker](../../web/public/sw.js). Update the browser and [server](../../src/server/notifications/notificationManager.ts) notification labels. Verify a direct session link and a notification tap both open the intended conversation.
4. Add only proven actions from the [driver contract](../../src/agents/driver.ts). Specify busy, completion and cancellation behavior before implementing writes. Treat external delivery as a separate capability. Check [creation and fork rules](sessions.md#new-chat) before enabling either action.
5. Extend the [driver fixtures](../../src/test/agents/), [external reply tests](../../src/test/agents/idleReplies.test.ts) and [browser checks](../../.agents/skills/podium-e2e/SKILL.md). Update the matrix and evidence here when the supported behavior changes.
