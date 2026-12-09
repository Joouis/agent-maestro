# Agent Maestro v3 Requirements (Draft)

> **Status:** Draft, 2026-12-09. Temporary requirements spec for v3 planning; intended to be superseded by design specs and code.
> **Branch:** `v3` (post PR #292, which removed v1/v2 Cline & Roo orchestration and the MCP task server).

## Problem

A developer works with local coding agents (**Codex**, **Claude Code**, **GitHub Copilot** — both CLI and Desktop apps) on a dev machine during the day, then steps away from the desk for several hours. Today there is no unified, self-hosted way to:

1. **Watch progress** across local agents and sessions from a phone or another computer in real time.
2. **Approve or reject** blocked permission requests / questions remotely without stalling long-running work.
3. **Steer or continue** a session with follow-up messages when an agent drifts or finishes a step.

Transport is already solved by VS Code's built-in port forwarding (Azure Dev Tunnels) exposing Agent Maestro's local server (`:23333`) over HTTPS. Official vendor remote-control features lock users into separate apps, vendor cloud relays, and first-party billing; AM's value is **one self-hosted Web UI (`/podium`) over your own Dev Tunnel**, compatible with both direct agent accounts and AM's LLM proxy.

## Target Users & Platforms

- **Host (where AM runs):** VS Code on **macOS** and **Windows** (primary), with basic **Linux** support. WSL cross-host Desktop scenarios are out of scope for now.
- **Client (where Podium is opened):** Mobile browsers (iOS Safari / Android Chrome) and desktop browsers, responsive layout.

## Core Capabilities & Scope

### In Scope

1. **Multi-agent Session Hub (`SessionHub` + `AgentDriver`):**
   - Uniform session model, capability flags, and append-only typed event stream across agents so the Web UI renders all agents identically and degrades gracefully when a driver only supports a subset of capabilities.
   - Three interaction levels depending on what each agent's runtime allows:
     - `discovered` (read-only): discover and live-tail sessions created by external CLI / Desktop apps.
     - `attached` (co-existing live control): connect alongside a running CLI / Desktop app (e.g., Codex shared `app-server` daemon, Copilot CLI extension bridge, or Claude `PermissionRequest` HTTP Hook) for synced approvals and steering.
     - `managed` (AM-owned): spawn / resume / fork a session through the agent's native structured protocol (`codex app-server`, Claude `stream-json`, Copilot ACP/SDK) with conflict guards against active external apps.
2. **Built-in Responsive Web UI (`/podium`, `/` redirects to `/podium`):**
   - Served directly by AM's Hono server (zero separate deployment, same-origin auth).
   - Real-time session list + live conversation view (user messages, Markdown assistant replies, collapsible reasoning/thinking and tool calls, connection status).
   - Interactive controls unlocked per session capability: approval cards, free-text follow-up / steer composer, interrupt, and safe fork/takeover.
3. **Environment Self-Check (Doctor):**
   - Detect installed CLIs, Desktop apps, session storage, and hook/bridge health; expose a capability matrix to the UI.
4. **Authentication & Safety:**
   - Reuse AM's existing Admin API Key policy (compatible with both Private Dev Tunnels with AAD/GitHub sign-in and Public Dev Tunnels protected by Admin API Key).
   - Same-origin browser requests work out of the box without manual CORS whitelisting; cross-origin requests remain blocked unless allowlisted.
   - No native C++ addons (`node-pty`, `sqlite3`, etc.) in the VS Code extension bundle.

### Non-Goals (v3.0)

- Controlling cloud-only sessions that do not execute or persist locally (e.g., Claude web / Copilot cloud coding agent).
- Screen-scraping TUI / full remote terminal emulator (`xterm`/`tmux`) as the primary interface.
- Live UI injection into closed Electron Desktop renderers that expose no IPC (handle via hook approvals + conflict-aware fork/takeover instead).
- External push / webhook notifications (Telegram, Feishu, ntfy, Web Push) — deferred to a later phase.
- Reintroducing v1/v2 Roo Code / Cline orchestration or the MCP task server.

## Target Agent Matrix

| Agent                                     | CLI                                          | Desktop / IDE                                                           | Planned Integration Path                                                                                              |
| ----------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **Codex**                                 | Live watch, approve, send/steer              | Live watch; approve & send/steer when sharing daemon (or fork/takeover) | Phase 1: rollout JSONL live tail. Phase 2: `codex app-server` JSON-RPC (prefer shared daemon, fallback managed child) |
| **Claude Code**                           | Live watch, hook approve, managed send/steer | Live watch, hook approve (`PermissionRequest`), fork/resume to continue | Phase 3: `~/.claude/projects` JSONL tail + HTTP `PermissionRequest` Hook + `stream-json` runner                       |
| **GitHub Copilot**                        | Live watch, approve, send                    | Live watch (`session-state` JSONL); idle `--resume` takeover            | Phase 4: `~/.copilot/session-state` tail + Copilot CLI Extension Bridge (`joinSession`) / ACP                         |
| **Antigravity CLI (`agy`)** _(candidate)_ | Live watch, approve, send                    | Live watch (`transcript.jsonl`)                                         | Phase 4+: `transcript.jsonl` tail + generic `AcpDriver` (`agy acp --stdio`) or `stream-json` + `hooks.json`           |

## Phased Roadmap

| Phase             | Milestone                                   | User-Visible Outcome                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 0**       | **v3 Dependency Refresh**                   | Extension dependencies upgraded (keeping `hono@4.x` latest and VS Code Node 22 / CJS compatibility); stale v2 config remnants cleaned up; test suite green.                                                                                                                                           |
| **Phase 1 (MVP)** | **Podium Live Watch — Codex Desktop + CLI** | Multi-agent core (`AgentDriver`, `SessionHub`, SSE/Cookie/Origin infra), `CodexDriver` read/live-tail, and responsive `/podium` Web UI (React + Vite + Tailwind). While using Codex Desktop or CLI on the dev machine, any phone/desktop browser on `/podium` sees sessions and messages update live. |
| **Phase 2**       | **Codex Interactive Control**               | Connect `CodexDriver` to `codex app-server` (shared daemon + managed fallback): approve/deny pending tool & file-change requests, send follow-ups, `turn/steer` mid-flight, interrupt, and fork/takeover safely.                                                                                      |
| **Phase 3**       | **Claude Code (CLI + Desktop)**             | Add `ClaudeDriver` (JSONL watcher + `stream-json` managed runner + one-click `PermissionRequest` HTTP Hook with Away Mode). Mobile can watch Claude CLI/Desktop, approve blocked prompts, and continue/fork sessions.                                                                                 |
| **Phase 4**       | **GitHub Copilot, ACP & Polish**            | Add `CopilotDriver` (session-state watcher + Copilot CLI Extension Bridge / generic ACP reusable for `agy` and other ACP agents), plus optional follow-on items (push/webhook notifications, diff viewer).                                                                                            |
