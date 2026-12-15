# Agent Maestro v3 Requirements

> **Scope as of 2026-12-15.** The [Podium guide](../README.md#podium-remote-companion-ui) describes the current checkout. The [design records](README.md#design-records) distinguish implemented features from proposals.
> Branch `v3` follows PR #292, which removed legacy extension orchestration and the MCP task server.

## Problem

A developer starts work with several local coding agents, then steps away from the computer. Podium should let the developer do three things from a phone or another computer.

1. **Watch progress** across local agents and sessions in real time.
2. **Approve or reject tool requests** and answer questions when a session needs input.
3. **Continue a conversation** when Podium can send a follow-up, or steer a running turn when the driver supports it.

Agent Maestro (AM) serves one self-hosted web UI at `/podium` on its local server (default port `23333`). VS Code port forwarding provides HTTPS access. Agents can use their own accounts or AM’s LLM proxy.

## Target Users & Platforms

- Primary hosts are VS Code on macOS and Windows, with basic Linux support. WSL cross-host Desktop scenarios remain out of scope.
- Podium targets desktop browsers, iOS Safari and Android Chrome.

## Core Capabilities & Scope

### In Scope

1. **Multi-agent Session Hub** (`SessionHub` and `AgentDriver`)
   - Use a shared session model, action capabilities and typed events across drivers.
   - Three control modes describe how AM interacts with a session. Check each action against the current capabilities, turn status and writer lock.
     - `discovered` sessions expose saved history and live updates. An eligible unlocked session can become managed when the user sends a follow-up.
     - `attached` sessions share selected interactions with the original process. A shared Codex daemon can support replies and steering. A Claude `PermissionRequest` hook can surface an approval or question.
     - `managed` sessions use a runtime AM starts or resumes through Codex app-server, Claude streaming input or ACP. Drivers check for external ownership before resuming.
2. **Built-in responsive web UI** (`/` redirects to `/podium`)
   - Serve Podium directly from the AM web server with same-origin authentication.
   - Stream session changes, conversation history, collapsible reasoning and tool calls to the browser.
   - Show actions according to the session’s capabilities, including approval cards, follow-ups, Codex steering, interruption and Fork. A fork creates an independent conversation.
3. **Environment Doctor**
   - Report installed agents, CLI versions, storage locations, capabilities and warnings.
4. **Authentication and safety**
   - **Incoming requests.** Follow [AM’s access policy](../README.md#access-and-authentication). Remote control requires Admin authentication, including through private tunnels. The browser signs in to AM after any tunnel login.
   - **Outgoing peer connections.** Updated hosts require their own Admin API Key for peer requests. For older hosts, the [pairing rules](2026-12-11-podium-multi-endpoint-design.md#34-mandatory-handshake-collapsed-pre-auth-error-oracle--unauthenticated-peer-consent) allow a keyless loopback destination or explicit consent for an exact non-loopback URL. The primary cannot complete an interactive tunnel login. The [external reply path](2026-12-14-podium-external-session-reply-design.md#local-trust-and-remote-access) requires an authenticated destination even for an existing keyless pairing.
   - Allow same-origin access on trusted hosts and explicitly configured origins. See [browser origins](../README.md#browser-origins).
   - No native C++ addons (`node-pty`, `sqlite3`, etc.) in the VS Code extension bundle.

### Non-Goals (v3.0)

- Controlling cloud-only sessions that do not execute or persist locally (e.g., Claude web / Copilot cloud coding agent).
- Screen-scraping TUI / full remote terminal emulator (`xterm`/`tmux`) as the primary interface.
- Direct injection into desktop applications without a supported integration.
- Third-party chat and webhook delivery such as Telegram, Feishu and ntfy. Podium already supports [Web Push](2026-12-12-podium-notifications-pwa-design.md).
- Reintroducing v1/v2 Roo Code / Cline orchestration or the MCP task server.

## Target Agent Matrix

The table describes the current branch. A session can be idle while an external client still holds the writer lock. Podium can watch the transcript and offer Fork for eligible saved sessions. Only a supported connection to the owner can provide additional control.

| Agent                       | Current managed control                                            | When another client still owns the session                                                                   |
| --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| **Codex**                   | App-server follow-ups, approvals, steering and interruption        | Shared daemon control where supported. Eligible macOS terminal and Desktop writers can receive idle replies. |
| **Claude Code**             | Streaming follow-ups, approvals, questions and interruption        | Opt-in remote approvals and questions through the hook and Away Mode. Free-text replies remain unavailable.  |
| **GitHub Copilot**          | Managed ACP follow-ups, approvals and cancellation through the CLI | An authorized extension can accept idle replies in the same session. Otherwise watch the external owner.     |
| **Antigravity CLI (`agy`)** | Managed ACP follow-ups, approvals and cancellation                 | Watch while the external owner holds the session.                                                            |

## Phased Roadmap

The table summarizes what each phase delivered on `v3`. The [documentation index](README.md#design-records) tracks later features including New Chat, Fork, multi-machine endpoints and notifications.

| Phase             | Milestone                 | Delivered on `v3`                                                                   |
| ----------------- | ------------------------- | ----------------------------------------------------------------------------------- |
| **Phase 0**       | Dependency refresh        | Updated extension dependencies for the VS Code runtime.                             |
| **Phase 1 (MVP)** | Podium Live Watch         | Session hub, Codex transcript streaming and responsive web UI.                      |
| **Phase 2**       | Codex Interactive Control | Shared daemon attachment, managed follow-ups, steering, approvals and interruption. |
| **Phase 3**       | Claude Code               | Managed sessions, external approval hook and Away Mode.                             |
| **Phase 4**       | Copilot and Antigravity   | Live observation and managed control using a shared ACP client.                     |

### External session replies

[External session replies](2026-12-14-podium-external-session-reply-design.md) let the user send a follow-up while a supported Codex or Copilot client holds the conversation open and idle. Existing controls for running turns, Claude Code and Antigravity are unchanged.

## Podium session experience backlog

Checked items are implemented on `v3`. Reading positions use the existing event stream and last for the lifetime of the browser tab. History paging was brought forward from P3 and preserves those positions.

### Remote access and sign-in

- [x] Require Admin authentication before remote access to history, live streams, New Chat, external replies and endpoint management. Apply the same policy on private tunnels and LAN connections. Retain driver eligibility checks after sign-in.
- [x] Show **Agent Maestro: Set Admin API Key** on the login screen when setup is needed. Show the sign-in form when the host has an Admin key. Offer a retry if the status check fails.
- [x] Keep local model clients working when an Admin key is added. Direct local requests require a model credential only when the LLM key is set, and local control requires sign-in only when the Admin key is set. Remote inference always requires a credential. See the [upgrade table](../README.md#access-and-authentication).

### P0 — Reading position

- [x] Open a conversation at the latest message even when history arrives in rapid batches. Keep following the end as content changes height, including late diagrams and composer resizing.
- [x] Stop following when the reader scrolls up. Show a way to return to new messages without moving the reader. Resume following when the reader returns to the bottom.
- [x] On a return visit, restore the visible message and its offset for a reader looking back through history. Readers who left at the bottom should see the latest message. Keep positions separate by machine and session.
- [x] Exercise long replays, deliberate scrolling during replay, switching between two conversations, delayed rendering and reconnection in a real browser at desktop and phone widths. Reproduce the [transcript](../web/src/components/TranscriptPane.tsx) timing issue with 240 events arriving in 12 batches of 20. Check both rapid and slow arrivals. See the [scroll behavior](../web/src/components/useTranscriptScroll.ts) and [regression tests](../web/src/components/TranscriptPane.test.tsx).

### P1 — Finding and switching sessions

- [x] Add Activity, All and By project views. Keep machine and agent filters available across views. Surface pending approvals and questions first, then unread results and running work. Offer a shortcut to the next pending request. Make the scope of counts clear when only part of the history is loaded.
- [x] Group by machine and project root, retaining the actual working directory for each checkout or worktree. Keep independent clones distinct even if they share a Git remote. Fall back to the workspace or working directory outside Git.
- [x] Share pins across All and By project without duplicate rows. In Activity, pinned sessions still have to qualify for the view.
- [x] Store ordered pins in `~/.agent-maestro/podium.json` on the primary AM host. Browsers connected to that host share the same pins. Verify that copying this file to a new host restores pin order as the corresponding sessions become available. Keep unresolved pins until their targets can be matched. For remote sessions, match the verified peer node ID and session ID after pairing.
- [x] Show up to three recently visited sessions, ordered by the user's visits. Background output should not reorder these shortcuts.
- [x] Restore unsent replies when switching sessions. Keep drafts separate by destination and recheck the current delivery path before sending. Preserve recoverable text on uncertain delivery.

The file holds portable Podium preferences only. Agent history, machine identity, endpoint credentials and pairing state stay separate. Keep reply drafts and reading positions in tab memory. Clear transient state on sign-out and discard entries for removed or replaced destinations.

### P2 — Working within a conversation

- [ ] Quote a selection from an assistant reply into an editable draft, preserving existing text. Send only on explicit submission.
- [x] Navigate by user prompt with previews and direct jumps, including a touch-friendly turn list.
- [x] Summarize changed files at the end of a turn and link to the relevant diffs. Show net line counts only when supported by reliable before and after data.

### P3 — History and handoff

- [x] Open with the latest five turns. Load ten older turns on upward scroll within 300 CSS pixels of the top or by button. Keep the visible message in place while adding history. On return, include the saved reading position and intervening turns. See the [event API](2026-12-09-podium-phase1-design.md#history-paging).
- [ ] Search message bodies across sessions, identify the coverage of the search and jump to the matching message.
- [ ] Let another agent continue from a completed turn through an editable New Chat draft. Show the destination, context and omissions before sending. Preserve the source conversation.

### Follow-ups without a scheduled priority

- [ ] Link a fork back to its source when the relationship is known. Revisit branching from a specific completed turn before considering a full tree.
- [ ] Evaluate Queue and Steer separately for AM-managed Claude Code and Antigravity sessions. Distinguish native same-turn input from starting a later turn. Keep independently owned sessions subject to their own capabilities.
- [ ] Preview local resources linked in a conversation. This proposal is deferred. The stages below describe the scope within this feature.
  - **First release.** Handle explicit Markdown links and images across agents and endpoints. Resolve relative paths against the session's working directory on the owning AM. Keep line and range references such as `src/app.ts:42` and `#L42-L50`. Show read-only code and text with line numbers, rendered Markdown with a Raw toggle, and inline images with zoom. Offer explicit downloads for artifacts such as VSIX and ZIP files. Leave ordinary HTTPS links alone.
  - **Navigation.** Use a side panel on desktop and a full-screen preview on mobile. Back restores the conversation and reading position. Reuse the viewer from Files changed while preserving links to historical diffs. Label current file contents separately from the recorded edit.
  - **Access.** Route through the primary AM to the session owner with existing Podium authorization. Have the owner enforce allowed workspace boundaries and file limits. Never fall back to a same-named local file. Decide how to authorize individual generated files outside workspaces (including temporary screenshots) before supporting those locations.
  - **Later.** Consider inline code path recognition, hover previews and Open in VS Code, then PDF and media support. Keep localhost web previews and port forwarding separate. See [CodexHost](https://github.com/BytePioneer-AI/codex-host), [T3 Code](https://github.com/pingdotgg/t3code) and [Orca](https://github.com/stablyai/orca) for examples.
