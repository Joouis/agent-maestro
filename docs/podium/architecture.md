# Podium architecture

A developer can leave coding agents running on a computer and use [Podium](../../README.md#podium-remote-companion-ui) from a phone or another computer to watch progress, review approvals, answer questions and continue conversations. The original client keeps control while someone reads the transcript. Closing the browser leaves the agent running. The VS Code extension host must stay up for Podium to remain reachable.

| Question                                                  | Start here                                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Why can I read an idle session but not reply?             | [Control decisions](#control-decisions) and [agent capabilities](drivers.md#capability-matrix) |
| What happens when I open, create or fork a session?       | [Session lifecycle](sessions.md)                                                               |
| How does the browser keep my place, draft and selection?  | [Browser experience](experience.md)                                                            |
| Which computer executes an action?                        | [Endpoint routing](endpoints.md#routing-and-identity)                                          |
| How do alerts and approvals work with the browser closed? | [Notifications](notifications.md#presence-and-away-mode)                                       |
| Where would I add another agent?                          | [Driver integration](drivers.md#adding-a-driver)                                               |

## Product scope

- **Hosts and browsers.** Agent Maestro (AM) serves Podium at `/podium` on its local server (default port `23333`). The primary hosts are VS Code on macOS and Windows, with basic Linux support. Podium targets desktop browsers, iOS Safari and Android Chrome.
- **Remote access.** [Podium Anywhere](../../README.md#remote-access) uses VS Code port forwarding for HTTPS access to a single host. Remote access requires AM Admin sign-in, including through private tunnels. [Model access](../../README.md#access-and-authentication) is separate. Setting only an Admin key leaves direct local model calls available without a key.
- **Multiple computers.** Podium supports [managing paired peers](endpoints.md) by default while staying uncluttered when no peers are paired. Environment Doctor inspects paired machines and (when signed in with Admin credentials on a supported host) can manage remote Claude approval hooks and Copilot connectors with machine identity pinning.
- **Sessions.** The owner applies workspace rules and client permissions when creating, resuming or forking sessions. The driver decides whether the current turn accepts replies, steering, approvals, answers or interruption. The browser preserves the selected destination, drafts and reading position during navigation.

### Boundaries

Podium uses native session records and supported client integrations. The extension ships without native C++ add-ons. The following are outside the scope of v3.0.

- Cloud-only sessions with no local execution or history, and cross-host WSL Desktop control.
- Terminal screen scraping, full terminal emulation and direct injection into desktop applications.
- Third-party chat or webhook delivery. Podium supports [Web Push](notifications.md).
- The retired Roo Code and Cline orchestration and MCP task server.

## Components and data flow

```mermaid
flowchart TD
    Browser["Browser or installed app"] -->|"HTTP actions and snapshots"| Routes["ProxyServer and Podium routes"]
    Routes -->|"Global and conversation SSE"| Browser
    Routes -->|"Local session"| Hub["SessionHub"]
    Routes -->|"Remote session"| Peers["EndpointManager"]
    Peers -->|"One hop"| Remote["Owning Agent Maestro host"]
    Hub --> Drivers["Codex, Claude Code, Copilot, Antigravity"]
    Drivers -->|"Read and watch"| Files["Native history and metadata"]
    Drivers -->|"Start or resume on demand"| Runtime["Managed CLI runtime"]
    Drivers -->|"Supported actions only"| Owner["Existing client or shared daemon"]
    Runtime --> Files
    Owner --> Files
    Hub -->|"Local activity"| Push["NotificationManager"]
    Peers -->|"Paired activity"| Push
    Push -->|"Web Push"| Device["Enrolled device"]
```

- [Extension activation](../../src/extension.ts) starts the [server](../../src/server/ProxyServer.ts). [Static routes](../../src/server/routes/staticRoutes.ts) serve the bundled SPA at `/podium`. The same server can proxy model traffic, but agents can keep their own providers. Watching a transcript requires no model call.
- [Podium routes](../../src/server/routes/podiumRoutes.ts) validate requests against the [schemas](../../src/server/schemas/podium.ts), select the owning host and return HTTP responses or server-sent events (SSE). The [access matrix](../../README.md#access-and-authentication) applies before a control operation. An authenticated browser still needs the target session to support the action.
- [SessionHub](../../src/agents/sessionHub.ts) dispatches local operations, distributes events, tracks subscribers and coalesces retries. Each [driver](../../src/agents/driver.ts) understands its native storage layout, process and protocol.
- [App](../../web/src/App.tsx) coordinates session selection, global updates and dialogs. The [browser API](../../web/src/api.ts) speaks to the host that served the page. A paired host remains responsible for its files, processes, workspace rules and version-specific capabilities.

## Control decisions

The [session model](../../src/agents/types.ts) answers four separate questions. Combining them into a single connected or running flag would lose information.

| Field          | Question                        | Interpretation                                                                                                                                   |
| -------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `status`       | What is the turn doing?         | Idle, running, waiting for approval, waiting for an answer, or in error.                                                                         |
| `controlMode`  | How does AM participate?        | `discovered` reads native history, `attached` shares selected controls with an existing process, `managed` uses a runtime AM started or resumed. |
| `lockState`    | Can AM acquire the writer?      | Another process can hold it even while idle. An absent field gives no positive proof of ownership.                                               |
| `capabilities` | Which actions are offered here? | Per-session flags narrow what the agent supports. The driver verifies current state again at dispatch.                                           |

For example, an external Copilot window can be idle, discovered and busy at once. A live connector may offer one message to that window while the writer stays busy. The offer grants no permission to interrupt, rename or reconfigure the session.

```mermaid
flowchart TD
    Pick["Selected session on the owning host"] --> Pending{"Outstanding interaction?"}
    Pending -->|Yes| Card["Show available approvals or questions"]
    Pending -->|No| Active{"Turn running?"}
    Active -->|Yes| Live["Watch, stop or steer as capabilities allow"]
    Active -->|No| Writable{"Writable runtime or eligible unlocked history?"}
    Writable -->|Yes| Send["Use the existing runtime or resume on demand"]
    Writable -->|No| Offer{"Verified external idle offer?"}
    Offer -->|Yes| Dispatch["Submit once through the original owner"]
    Offer -->|No| Watch["Keep watching, recheck or fork eligible history"]
```

This diagram covers reply paths. Fork eligibility is independent of Send. A driver may learn of an external writer only during a resume attempt. Refresh the selected session after a conflict. A change in ownership must never silently redirect an already submitted message.

### Tracing a decision

Suppose a phone shows a finished Copilot conversation but the reply button is unavailable. Start with the full [destination ID](endpoints.md#routing-and-identity), then look at the selected session's status and any pending request. A busy writer prevents a managed resume. Check the [Copilot connector](drivers.md#copilot-external-replies) on that machine. It needs fresh idle evidence from this particular client. A healthy agent in Doctor or a connected machine in Endpoints alone cannot establish that. Once the owner offers delivery, the browser can submit and [track the receipt](experience.md#drafts-and-delivery) without taking over the session.

## Observation and interaction

1. The browser loads the session list and subscribes to `GET /api/v1/events`. The global stream carries list changes, host settings and paired endpoint updates. A partial list can omit an open conversation. Only confirmed removal closes it.
2. On selection the browser requests fresh detail and opens `GET /api/v1/sessions/{id}/events`. Initial replay and subsequent live records share the stream. Selecting a different conversation closes the previous detail stream while the global stream stays open. Returning opens a new detail stream with recent history and the saved reading anchor when available. [History paging](sessions.md#history-paging) covers cursors, reset and the replay boundary.
3. Drivers convert native records to ordered `UnifiedEvent` values. Session summaries change independently. A driver can report a running turn before the agent writes its next line to disk.
4. Approvals and questions live in the runtime. They may have no transcript record yet. The session stream replays outstanding requests and sends `interaction_request` and `interaction_resolved` without consuming transcript sequence numbers. A reconnect must recover unanswered cards even with a current transcript cursor.
5. Background shells, timers and subagents are projected on the owning host into bounded `SessionTaskSnapshot` frames (`<= 64 KiB` with authoritative unclipped `counts` and an independent `generation` + monotonic `revision`) emitted as cursorless `task_state` SSE events. Initial replay sends any cached projection synchronously before `replay_complete` and refreshes live RPC/descriptor metadata asynchronously afterward; resets re-emit fresh `task_state`, federation rewrites session and child IDs across one hop, and a stream disconnect downgrades runtime-only `running` states to unverified (`unknown`) until a fresh snapshot arrives.
6. Each answer targets a session and request ID. The driver translates only actions offered by that request. A local answer, cancellation, exit or timeout can resolve a request before the browser responds. Drop stale cards and refresh on conflict.

## Why native history matters

The same conversation can start in a terminal, continue in Podium and reopen on the desktop. Capturing terminal output would tie the UI to each client's rendering. A separate transcript database would need reconciliation with the native files. Using those files as the durable record lets clients keep their own history. The trade-off is that discovery, incomplete writes and replay differ by driver.

The shared [JSONL tailer](../../src/agents/jsonlTailer.ts) tracks byte offsets and retains partial lines across reads, including multibyte characters split between chunks. Drivers handle malformed records and truncation. A reset invalidates the old sequence space. A missing or growing file alone cannot establish that a turn finished.

## Resource ownership

| Resource                    | Starts                                                                                  | Stops                                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Driver watchers and polling | The first hub subscription starts observation.                                          | With no subscribers or pending interactions the normal grace period is 60 seconds. Removing the last background subscriber can stop watchers immediately.                              |
| Managed native child        | An action needs a writable runtime. Creation and fork can also use short-lived clients. | Idle release normally occurs after 60 seconds without pending work. Active requests keep the runtime alive.                                                                            |
| Peer subscriptions          | Local demand requires remote activity.                                                  | The endpoint manager releases upstream subscriptions when demand ends. [Peer scope](endpoints.md#demand-and-recovery) prevents reciprocal subscriptions from keeping each other awake. |
| Notifications               | An enabled subscription needs events.                                                   | Muting or removing the last eligible device releases notification demand.                                                                                                              |

The two 60-second timers have different owners. Closing a tab must not cancel ongoing work. Viewing history must not acquire a writer. On shutdown the server closes live streams, stops notification and endpoint managers, disposes the hub and releases its listener.

When VS Code windows share a port, the waiting instance periodically checks for handoff. The [port check](../../src/utils/portUtils.ts) uses the configured bind address. On macOS a wildcard bind can succeed when the requested loopback address is occupied. See the [v3 launch measurements](../v3-release-checklist.md) for performance and handoff results.

For changes to the shared contracts, start with [hub tests](../../src/test/agents/sessionHub.test.ts), [tailer tests](../../src/test/agents/jsonlTailer.test.ts) and [control route tests](../../src/test/server/podiumControlRoutes.test.ts). The [browser workflow](../../.agents/skills/podium-e2e/SKILL.md) checks interactions with installed clients.
