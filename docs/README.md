# Documentation Index

Start with the [project README](../README.md) for installation and client setup. Current guides describe the checked-out implementation; [CHANGELOG.md](../CHANGELOG.md) records released versions, and [.changeset](../.changeset/) holds unreleased notes. A design marked implemented is not by itself a Marketplace release announcement.

## Current Guides

| Guide                                                    | Use it for                                                                             |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [LLM compatibility](llm-compatibility.md)                | Endpoint examples, content/history support, search differences, usage, and log privacy |
| [OpenAI Responses](openai-responses-api-design.md)       | Responses-specific support/rejection rules and streaming semantics                     |
| [Context-window handling](claude-code-context-window.md) | Copilot prompt budgets and Claude Code compaction                                      |
| [SSE heartbeats](2026-08-11-sse-heartbeats.md)           | Authoritative heartbeat formats and serializer constraints                             |
| [Image MIME workaround](vscode-image-mime-defect.md)     | Top-level resize workaround and Anthropic tool-result exception                        |
| [GPT prompt cache](copilot-gpt-prompt-cache.md)          | Copilot explicit cache mode causing GPT cache misses, and the setting that fixes it    |

The running `/openapi.json` supplies route schemas. It complements these guides; permissive LLM body schemas do not imply support for every upstream option.

## Runbooks and Contribution

- [Testing](testing.md): local checks, suite locations, manual validation, and pre-release live CLI regression.
- [v3 Pre-Release Checklist](v3-release-checklist.md): P0/P1 release gates for v3.0.0 (startup latency, VSIX size vs. v2, resource leaks, security, cross-platform, and upgrade checks).
- [v3 Startup Latency & VSIX Size Evaluation](2026-12-11-v3-startup-size-evaluation.md): Quantitative P0 #1 comparison of v3 vs. v2.18.1 (`dist/extension.cjs`, `dist/web/` code-splitting, `.vscodeignore` audit, VS Code cold/warm activation, and zero-idle verification).
- [Codex collaboration E2E](codex-multi-agent-e2e.md): authenticated manual test.
- [Contributor instructions](../AGENTS.md), [release procedure](../.claude/commands/release.md), and [issue tracker](agents/issue-tracker.md).
- [Code-review workflow](../.agents/skills/code-review/SKILL.md), [Review-council workflow](../.agents/skills/review-council/SKILL.md), [LLM proxy E2E workflow](../.agents/skills/proxy-e2e/SKILL.md), and [Podium live browser E2E workflow](../.agents/skills/podium-e2e/SKILL.md).

## Design Records

The [v3 requirements and agent matrix](v3-requirements.md) summarize current behavior. The [Podium session experience backlog](v3-requirements.md#podium-session-experience-backlog) tracks delivered and planned work from P0 through P3. The records below explain why a feature was built or deferred. Check the status and baseline before using a record as implementation guidance.

| Record                                                                                                 | Status                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [Gemini routes, 2025-11-15](2025-11-15-gemini-routes-design.md)                                        | Historical proposal; generation shipped in v2.4.0, counting/history later changed                                                            |
| [Native VS Code proxy survey, 2026-07-10](2026-07-10-vscode-openai-language-model-proxy-survey.md)     | Dated upstream survey; proposed v2 integration, not implemented                                                                              |
| [Anthropic search, 2026-08-26](2026-08-26-anthropic-server-web-search-design.md)                       | Implemented; released in v2.13.0                                                                                                             |
| [Responses search, 2026-08-30](2026-08-30-openai-responses-web-search-design.md)                       | Implemented in #243; consult release notes for availability                                                                                  |
| [Codex standalone search, 2026-08-31](2026-08-31-codex-standalone-web-search-design.md)                | Implemented in #247, including open/find and configuration gate                                                                              |
| [Tool-history normalization, 2026-09-04](2026-09-04-tool-history-normalization-design.md)              | Implemented in #252; current-checkout history rules                                                                                          |
| [API authentication, 2026-11-15](2026-11-15-api-authentication-design.md)                              | Historical v2 policy. See [v3 access rules](../README.md#access-and-authentication)                                                          |
| [Antigravity CLI configurator, 2026-12-03](2026-12-03-antigravity-cli-configurator-design.md)          | Implemented; cross-platform user env persistence                                                                                             |
| [Podium Phase 1 (Live Watch MVP), 2026-12-09](2026-12-09-podium-phase1-design.md)                      | Implemented on `v3`; includes multi-agent hub ecosystem survey & build-vs-adopt rationale                                                    |
| [Podium Phase 2 (Codex Interactive Control), 2026-12-09](2026-12-09-podium-phase2-design.md)           | Implemented on `v3`; `codex app-server` (Unix WS daemon attach + lazy managed), approvals, steer, interrupt                                  |
| [Podium Phase 3 (Claude Code Integration), 2026-12-10](2026-12-10-podium-phase3-design.md)             | Implemented on `v3`; Phase 3a `~/.claude/projects` live tail, PID guard, and `stream-json` managed control                                   |
| [Podium Phase 3b (Claude Approval Hook & Away Mode), 2026-12-10](2026-12-10-podium-phase3b-design.md)  | Implemented on `v3`; opt-in HTTP `PermissionRequest` hook, Away Mode, and remote external approvals                                          |
| [Podium Phase 4 (Copilot CLI, Antigravity CLI, & ACP), 2026-12-10](2026-12-10-podium-phase4-design.md) | Implemented on `v3`; shared ACP client/controller, Copilot & Antigravity drivers, 4-agent UI & Remote gating                                 |
| [Podium New Chat (Multi-Agent Session Creation), 2026-12-11](2026-12-11-podium-new-chat-design.md)     | Implemented on `v3`; deferred Draft View, Workspace Picker, safe defaults, 4-agent creation                                                  |
| [Podium Session Fork (Busy or Idle), 2026-12-11](2026-12-11-podium-session-fork-design.md)             | Implemented on `v3`; busy/idle multi-agent fork across Codex, Claude, Copilot, Antigravity with safe defaults                                |
| [Podium Diff & Mermaid Rendering, 2026-12-11](2026-12-11-podium-diff-mermaid-design.md)                | Implemented on `v3`; unified tool/Markdown diffs, lazy `beautiful-mermaid` sandboxed `<img src="blob:">`, strict CSP                         |
| [Podium Multi-AM Endpoints Support, 2026-12-11](2026-12-11-podium-multi-endpoint-design.md)            | Implemented on `v3`; server-side Peer Hub, DNS-pinned SSRF guard, SecretStorage credentials, 1-hop anti-loop, unified multi-machine UI       |
| [Podium Remote Notifications & Mobile PWA, 2026-12-12](2026-12-12-podium-notifications-pwa-design.md)  | Implemented on `v3`; zero-dependency RFC 8291/8292 Web Push, strict SSRF transport, PWA shell, Portal aggregation, per-device controls       |
| [Podium External Session Replies, 2026-12-14](2026-12-14-podium-external-session-reply-design.md)      | Implemented on `v3`. Idle replies for supported macOS Codex owners and connected Copilot sessions. Includes Claude and Antigravity research. |
| [Podium P1.1 · Find sessions](2026-12-15-podium-session-views.md)                                      | Implemented on `v3`                                                                                                                          |
| [Podium P1.2 · Pin sessions](2026-12-15-podium-pins-and-recents.md)                                    | Implemented on `v3`                                                                                                                          |
| [Podium P1.3 · Keep a reply draft](2026-12-15-podium-reply-drafts.md)                                  | Implemented on `v3`                                                                                                                          |
| [Podium P2.1 · Navigate turns](2026-12-15-podium-turn-navigation.md)                                   | Implemented on `v3`                                                                                                                          |
| [Podium P2.2 · Review files changed](2026-12-15-podium-turn-file-changes.md)                           | Implemented on `v3`                                                                                                                          |

## Maintaining Documentation

Update the relevant current guide when behavior changes. Keep experimental findings separate from implemented capabilities. When a later design changes a conclusion, link to it from the earlier record and retain the original baseline. Keep setup instructions in the project README, heartbeat frames in the heartbeat note, and full protocol rationale in the design records. Link instead of copying type inventories, test counts, or long configuration examples. Keep source diagrams and their rendered images synchronized.
