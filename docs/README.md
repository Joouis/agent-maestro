# Documentation Index

Start with the [project README](../README.md) to install Agent Maestro. The guides below describe the checked-out branch. See the [changelog](../CHANGELOG.md) for released versions and [pending changesets](../.changeset/) for upcoming changes.

[Use and troubleshoot](#current-guides) · [Model proxy](#model-proxy) · [Podium](#podium-architecture-and-design) · [Contribute and test](#runbooks-and-contribution) · [Decisions and history](#design-records)

## Current Guides

| Task               | Start here                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect a client   | [User guide](user-guide.md) · [Client configuration](user-guide.md#2-configure-your-client) · [First response](user-guide.md#3-get-your-first-response) |
| Configure access   | [Access matrix](../README.md#access-and-authentication) · [API keys and client authentication](user-guide.md#access-and-authentication)                 |
| Diagnose a failure | [Troubleshooting](user-guide.md#troubleshooting-and-diagnostics) · [Diagnostic logs](llm-compatibility.md#diagnostic-logs)                              |

### Podium and v3

| Task                                       | Start here                                                                                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upgrade from v2                            | [Retired commands and settings](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration) · [Local and remote access](../README.md#access-and-authentication)                          |
| Use Podium from a phone or another machine | [Open Podium](../README.md#podium-remote-companion-ui) · [Pair machines](../README.md#connect-another-machine) · [Set up notifications](../README.md#install-podium-and-enable-notifications) |
| Reply to an open session                   | [Supported actions by agent](podium/drivers.md#capability-matrix) · [Reply instructions](../README.md#reply-to-an-open-session)                                                               |

## Model proxy

| Guide                                                            | Use it for                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [LLM compatibility](llm-compatibility.md)                        | Endpoint examples, content and history support, search, usage and log privacy |
| [OpenAI Responses API reference](openai-responses-api-design.md) | Supported options, rejection rules and streaming behavior                     |
| [Context windows](claude-code-context-window.md)                 | Copilot prompt budgets and Claude Code compaction                             |
| [SSE heartbeats](sse-heartbeats.md)                              | Heartbeat formats and serializer constraints                                  |
| [Image MIME workaround](vscode-image-mime-defect.md)             | Top-level resize behavior and the Anthropic tool-result exception             |
| [GPT prompt cache](copilot-gpt-prompt-cache.md)                  | Diagnosing cache misses and choosing the Copilot cache setting                |

The running server exposes route schemas at `/openapi.json`. For provider-specific options, check the compatibility guide as well as the schema.

## Podium architecture and design

The [product scope](podium/architecture.md#product-scope) describes what Podium supports today. Use the guides below to trace a feature across the extension, its drivers and the browser.

| Guide                                      | Decisions it owns                                                                 | Useful entry point                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Architecture](podium/architecture.md)     | Components, shared state, event flow and resource ownership                       | [How does Podium decide which action to offer?](podium/architecture.md#control-decisions)                                                               |
| [Drivers](podium/drivers.md)               | Agent capabilities, writer ownership, native protocols and versioned observations | [Why is Send unavailable?](podium/drivers.md#capability-matrix) · [Add an agent](podium/drivers.md#adding-a-driver)                                     |
| [Sessions](podium/sessions.md)             | Discovery, workspace selection, creation, branching and recovery                  | [History paging](podium/sessions.md#history-paging) · [Retrying a creation](podium/sessions.md#retries-and-duplicate-creation)                          |
| [Browser experience](podium/experience.md) | Views, persistence, reading position, interactions, diffs and diagrams            | [Where state lives](podium/experience.md#where-state-lives) · [Draft recovery](podium/experience.md#drafts-and-delivery)                                |
| [Endpoints](podium/endpoints.md)           | Pairing, peer identity, routing and stream recovery                               | [What happens when a machine goes offline?](podium/endpoints.md#demand-and-recovery)                                                                    |
| [Notifications](podium/notifications.md)   | Push enrollment, event selection, delivery, installed apps and updates            | [What keeps Away Mode active?](podium/notifications.md#presence-and-away-mode) · [Reload an installed app](podium/notifications.md#updates-and-caching) |

For **planned work and experiments**, see the [Podium roadmap](podium/roadmap.md). The [capability matrix](podium/drivers.md#capability-matrix) lists the actions each agent supports today.

## Runbooks and Contribution

- **Develop** with the [contributor instructions](../AGENTS.md), [issue tracker](agents/issue-tracker.md) and [testing guide](testing.md). Start with the [local test commands](testing.md#commands).
- **Validate** the [Podium UI](../.agents/skills/podium-e2e/SKILL.md), [live proxy clients](../.agents/skills/proxy-e2e/SKILL.md) or [Codex collaboration](codex-multi-agent-e2e.md).
- **Review** changes using [code review](../.agents/skills/code-review/SKILL.md) or [review council](../.agents/skills/review-council/SKILL.md).
- **Prepare a release** with the [release procedure](../.claude/commands/release.md) and [release validation steps](testing.md#release-validation). The [live CLI regression](testing.md#pre-release-live-cli-regression) requires explicit approval and uses Copilot quota.

For work across the website, VS Code and Podium, start with the [product brief](../PRODUCT.md) and the [design system](../DESIGN.md). Keep the [component examples](../.impeccable/design.json) in sync with documented controls.

## Design Records

### Proxy and client design history

The documents in `records/` explain the decisions and constraints at the time. Use the current guide in the last column when configuring a client or implementing a change.

| Record                                                                                         | Status                                                                  | Current guide                                                                |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [Gemini routes](records/2025-11-15-gemini-routes-design.md)                                    | Shipped in v2.4.0                                                       | [Endpoints](llm-compatibility.md#endpoints)                                  |
| [Native VS Code proxy survey](records/2026-07-10-vscode-openai-language-model-proxy-survey.md) | Proposed integration                                                    | [Responses API reference](openai-responses-api-design.md)                    |
| [Tool history normalization](records/2026-09-04-tool-history-normalization-design.md)          | Implemented in [#252](https://github.com/Joouis/agent-maestro/pull/252) | [Content, tools and history](llm-compatibility.md#content-tools-and-history) |
| [Anthropic web search](records/2026-08-26-anthropic-server-web-search-design.md)               | Shipped in v2.13.0                                                      | [Web search](llm-compatibility.md#web-search)                                |
| [Responses web search](records/2026-08-30-openai-responses-web-search-design.md)               | Implemented in [#243](https://github.com/Joouis/agent-maestro/pull/243) | [Hosted web search](openai-responses-api-design.md#hosted-web-search)        |
| [Codex standalone search](records/2026-08-31-codex-standalone-web-search-design.md)            | Implemented in [#247](https://github.com/Joouis/agent-maestro/pull/247) | [Codex configuration](llm-compatibility.md#codex-standalone-configuration)   |
| [Antigravity CLI configurator](records/2026-12-03-antigravity-cli-configurator-design.md)      | Shipped in v2.18.0                                                      | [Antigravity CLI environment](user-guide.md#antigravity-cli-environment)     |
| [v2 authentication and origin policy](records/2026-11-15-api-authentication-design.md)         | Superseded in v3                                                        | [Current access matrix](../README.md#access-and-authentication)              |

### v3 release snapshot

The [v3.0.0 pre-release checklist](v3-release-checklist.md) preserves the December 2026 validation results, [performance comparison](v3-release-checklist.md#7-performance-and-optimization) and [launch materials](v3-release-checklist.md#v3-launch-materials). For a new release, follow the [current release procedure](../.claude/commands/release.md).

## Maintaining Documentation

- **Current guides** describe the checked-out code. Give new pages short, lowercase names with hyphens, such as `sse-heartbeats.md`. Keep one primary reference per behavior, link to it from related pages and update its diagrams with the implementation. Only change a verification date after checking the behavior.
- **Design records** go in `records/YYYY-MM-DD-topic.md`. Keep the original date. Start with the status (proposed, implemented or superseded), relevant version or PR, and a link to the current guide. Preserve the original evidence and trade-offs when the status changes. Label release evidence as a dated snapshot.
- **Podium plans** belong on the roadmap until they ship. Then update the relevant guide and remove the completed item. When a client changes, update the driver matrix and retain dated observations with the tested versions and results.
- **Stable links** matter to installed extensions, the website and repository skills. Keep public paths and linked headings intact. The [Responses reference](openai-responses-api-design.md) retains its original filename for this reason. Check relative links in both directions when moving a page.

The author of a change updates the affected guides and record status in the same PR. Reviewers check the links and examples. Git history tracks authorship.
