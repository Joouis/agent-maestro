# Documentation Index

Start with the [project README](../README.md) to install Agent Maestro and connect a client. The guides describe the checked-out branch. Check the [changelog](../CHANGELOG.md) for published versions and [pending changesets](../.changeset/) for upcoming changes.

## Current Guides

The [user guide](user-guide.md) covers client settings, Podium controls, remote access and troubleshooting.

For work across the website, VS Code and Podium, start with the [product brief](../PRODUCT.md) and the [current design system](../DESIGN.md). These shared Impeccable files record product priorities and the styles each surface uses today. Keep their [component examples](../.impeccable/design.json) in sync when the documented controls change.

### Podium and v3

| I want to                                  | Start here                                                                                                                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upgrade from v2                            | [Retired commands and settings](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration) and [local and remote access](../README.md#access-and-authentication)                         |
| Use Podium from a phone or another machine | [Open Podium](../README.md#podium-remote-companion-ui), [pair machines](../README.md#connect-another-machine) and [set up notifications](../README.md#install-podium-and-enable-notifications) |
| Understand what each agent can do          | [Agent matrix](podium/drivers.md#capability-matrix) and [replies to open sessions](../README.md#reply-to-an-open-session)                                                                      |
| Find current features and planned work     | [Product scope](podium/architecture.md#product-scope) and [Podium roadmap](podium/roadmap.md)                                                                                                  |
| Check release readiness                    | [v3 release checklist](v3-release-checklist.md) and [testing guide](testing.md)                                                                                                                |
| Understand a design decision               | [Podium architecture and design](#design-records)                                                                                                                                              |

### Model proxy

| Guide                                                | Use it for                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| [LLM compatibility](llm-compatibility.md)            | Endpoint examples, content and history support, search, usage and log privacy |
| [OpenAI Responses](openai-responses-api-design.md)   | Supported options, rejection rules and streaming behavior                     |
| [Context windows](claude-code-context-window.md)     | Copilot prompt budgets and Claude Code compaction                             |
| [SSE heartbeats](2026-08-11-sse-heartbeats.md)       | Heartbeat formats and serializer constraints                                  |
| [Image MIME workaround](vscode-image-mime-defect.md) | Top-level resize behavior and the Anthropic tool-result exception             |
| [GPT prompt cache](copilot-gpt-prompt-cache.md)      | Diagnosing cache misses and choosing the Copilot cache setting                |

The running server exposes route schemas at `/openapi.json`. For provider-specific options, check the compatibility guide as well as the schema.

## Runbooks and Contribution

- **Develop** with the [contributor instructions](../AGENTS.md), [issue tracker](agents/issue-tracker.md) and [local test commands](testing.md#commands).
- **Validate** the [Podium UI](../.agents/skills/podium-e2e/SKILL.md), [live proxy clients](../.agents/skills/proxy-e2e/SKILL.md) or [Codex collaboration](codex-multi-agent-e2e.md).
- **Review** changes using [code review](../.agents/skills/code-review/SKILL.md) or [review council](../.agents/skills/review-council/SKILL.md).
- **Release** using the [v3 checklist](v3-release-checklist.md) and [release procedure](../.claude/commands/release.md). The [performance comparison](v3-release-checklist.md#7-performance-and-optimization) covers v2.18.1, v3 and the optimized build.

## Design Records

### Podium architecture and design

Start with the [architecture overview](podium/architecture.md). The guides describe the current implementation. The [Podium roadmap](podium/roadmap.md) tracks outstanding work. The [v3 checklist](v3-release-checklist.md) covers release validation and [launch materials](v3-release-checklist.md#v3-launch-materials).

| Guide                                      | Decisions it owns                                                                 | Useful entry point                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Architecture](podium/architecture.md)     | Components, shared state, event flow and resource ownership                       | [How does Podium decide which action to offer?](podium/architecture.md#control-decisions)                                                               |
| [Drivers](podium/drivers.md)               | Agent capabilities, writer ownership, native protocols and versioned observations | [Why is Send unavailable?](podium/drivers.md#capability-matrix) · [Add an agent](podium/drivers.md#adding-a-driver)                                     |
| [Sessions](podium/sessions.md)             | Discovery, workspace selection, creation, branching and recovery                  | [History paging](podium/sessions.md#history-paging) · [Retrying a creation](podium/sessions.md#retries-and-duplicate-creation)                          |
| [Browser experience](podium/experience.md) | Views, persistence, reading position, interactions, diffs and diagrams            | [Where state lives](podium/experience.md#where-state-lives) · [Draft recovery](podium/experience.md#drafts-and-delivery)                                |
| [Endpoints](podium/endpoints.md)           | Pairing, peer identity, routing and stream recovery                               | [What happens when a machine goes offline?](podium/endpoints.md#demand-and-recovery)                                                                    |
| [Notifications](podium/notifications.md)   | Push enrollment, event selection, delivery, installed apps and updates            | [What keeps Away Mode active?](podium/notifications.md#presence-and-away-mode) · [Reload an installed app](podium/notifications.md#updates-and-caching) |

### Proxy and client design history

- **API design** includes the [Gemini proposal](2025-11-15-gemini-routes-design.md), [native VS Code proxy survey](2026-07-10-vscode-openai-language-model-proxy-survey.md) and [tool-history normalization](2026-09-04-tool-history-normalization-design.md). The native integration in the survey remains a proposal. Gemini generation shipped in v2.4.0. History handling changed in #252.
- **Web search** has separate records for [Anthropic](2026-08-26-anthropic-server-web-search-design.md), [OpenAI Responses](2026-08-30-openai-responses-web-search-design.md) and [Codex standalone search](2026-08-31-codex-standalone-web-search-design.md). Anthropic search shipped in v2.13.0. The other two implementations landed in #243 and #247 respectively.
- **Configuration** includes the [Antigravity CLI configurator](2026-12-03-antigravity-cli-configurator-design.md) and [historical v2 authentication design](2026-11-15-api-authentication-design.md). Use the [v3 access matrix](../README.md#access-and-authentication) when configuring a host.

## Maintaining Documentation

Use the main README for setup, the architecture guide for product scope and the release checklist for candidate validation. Keep only unfinished work on the Podium roadmap. When a feature ships, document its behavior in the relevant guide and remove the roadmap item.

When a client changes, update its matrix entry and dated observations in the driver guide. Preserve the original client version, result and reason for a decision. Link to the responsible guide from other pages. Keep the source diagrams in sync with the implementation. Git retains the earlier development records.
