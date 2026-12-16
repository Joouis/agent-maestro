# Agent Maestro v3 Requirements

The [user guide](../README.md#podium-remote-companion-ui) explains how to use Podium. The [driver matrix](podium/drivers.md#capability-matrix) records supported operations. The [release checklist](v3-release-checklist.md) tracks validation for a particular build.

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

- Follow multiple local agents and paired machines in one browser. Reading a conversation leaves its original client in control. [System architecture](podium/architecture.md) explains how activity reaches the browser.
- Create, resume or fork eligible native sessions. Keep user-selected workspaces and client permissions meaningful on the machine doing the work. See [session lifecycle](podium/sessions.md).
- Offer messages, questions, approvals and interruption according to the current owner and turn. Show why an action is unavailable. [Driver support](podium/drivers.md) covers the client-specific conditions and experimental evidence.
- Make long conversations usable on desktop and mobile. Preserve a reader's position, unsent text and selected destination during navigation. See [browser experience](podium/experience.md).
- Diagnose local and paired installations through Environment Doctor. Keep installation changes on the owning computer. Support optional [Web Push and installed apps](podium/notifications.md) for time away from the desk.
- Apply the [host access policy](../README.md#access-and-authentication) to both browser and control requests, including private tunnels. Keep [pairing](podium/endpoints.md) separate from model access. Keep the extension bundle free of native C++ add-ons.

### Non-Goals (v3.0)

- Controlling cloud-only sessions that do not execute or persist locally (e.g., Claude web / Copilot cloud coding agent).
- Screen-scraping TUI / full remote terminal emulator (`xterm`/`tmux`) as the primary interface.
- Direct injection into desktop applications without a supported integration.
- Third-party chat and webhook delivery such as Telegram, Feishu and ntfy. Podium already supports [Web Push](podium/notifications.md).
- Reintroducing v1/v2 Roo Code / Cline orchestration or the MCP task server.

## Podium session experience backlog

Checked items describe delivered product behavior. Priorities here indicate feature scope. The release checklist has its own P0 and P1 gates.

### Remote access and sign-in

- [x] Require Admin sign-in for remote Podium access, explain setup when the key is missing and keep direct local model clients working when only the Admin key is set.

### P0 — Reading position

- [x] Open at the latest message, pause following on upward scroll and restore the visible message when returning to a conversation in the same tab. See [reading and navigating](podium/experience.md#reading-and-navigating).

### P1 — Finding and switching sessions

- [x] Offer Activity, All and By project views with shared filters, unread results and navigation to pending requests. See [finding sessions](podium/experience.md#finding-sessions).
- [x] Share [pins](podium/experience.md#pins-and-recent-visits) across browsers on the same host and keep recent visits in the current tab.
- [x] Restore [unsent replies](podium/experience.md#drafts-and-delivery) on return and ask for review when the destination changes or delivery is uncertain.

### P2 — Working within a conversation

- [x] Jump between user prompts, browse long work logs and review [files changed in a turn](podium/experience.md#reviewing-changes).
- [ ] Quote a selection from an assistant reply into an editable draft, preserving existing text. Send only on explicit submission.

### P3 — History and handoff

- [x] Load the latest turns first and fetch [earlier history](podium/sessions.md#history-paging) without losing the reading position.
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

## V3 launch materials

**Deferred during hands-on testing.** Wait for the maintainer to explicitly confirm readiness before starting. No date is scheduled.

- [ ] Prepare a reusable introduction to Podium and the Copilot model proxy for the README, VS Code Marketplace, Open VSX, project website and GitHub release notes. Consider “Your coding agents, in concert.” as a working tagline.
  - Start with a hero image showing the same conversation on desktop and phone. Add screenshots of multiple agents across machines, mobile approvals and a conversation with steps, file changes, diffs and diagrams.
  - Storyboard a roughly 15-second GIF following a developer away from the desk. Show a phone notification, approval, live progress, file review and a follow-up message.
  - Use the real Podium UI with synthetic sessions. Consider automating capture in an isolated demo environment so the visuals can be refreshed after UI changes.
