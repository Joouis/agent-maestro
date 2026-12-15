# Agent Maestro v3 Requirements

> **Scope as of 2026-12-14.** The [Podium guide](../README.md#podium-remote-companion-ui) describes the current checkout. The [design records](README.md#design-records) distinguish implemented features from proposals.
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
   - **Incoming requests.** Follow [AM’s access policy](../README.md#access-and-authentication). A keyless primary accepts federation requests only from strict loopback callers. A browser can complete a private tunnel sign-in.
   - **Outgoing peer connections.** The primary uses the destination’s Admin API Key when required. Current [pairing rules](2026-12-11-podium-multi-endpoint-design.md#34-mandatory-handshake-collapsed-pre-auth-error-oracle--unauthenticated-peer-consent) allow a keyless loopback destination or explicit consent for an exact non-loopback URL. The primary cannot complete an interactive tunnel login. The [external reply path](2026-12-14-podium-external-session-reply-design.md#local-trust-and-remote-access) requires an authenticated destination even for an existing keyless pairing.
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
