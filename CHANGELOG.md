# Changelog

## v3.2.0 - 2026.12.29

### Podium

- Queue follow-up messages while Claude Code, Codex, GitHub Copilot or Antigravity CLI is working, including on updated paired machines. Edit plain-text items, reorder, remove or clear them above the composer. You can still steer Codex mid-turn. Codex queues require a CLI version with native queue support.
- Keep Claude Code, Copilot and Antigravity CLI queues across restarts. They pause after a failure, stop or restart, or when another client is using the session. Choose **Continue** to resume, or **Dismiss** or **Send again** if delivery is uncertain. For Codex, choose **Start next** to run a waiting message.
- Permanently delete sessions across all four agents from the **Session actions** (`…`) menu in the conversation header or desktop session list. The menu also includes **Rename**, **Pin** and **Fork** when available. **Fork** and **Delete** ask for confirmation first. Deleted sessions can’t be resumed from the agent’s CLI. Antigravity CLI deletion requires its default home directory. For Codex, deletion requires a CLI version with native thread deletion and queue support, removes the session’s idle subagent sessions, and may delete the synced ChatGPT copy if cloud sync deletion is enabled.
- Open interactive Codex visualizations from final replies in an isolated preview without expanding workspace access. If the browser can’t confirm that network access is blocked, Podium shows a static preview or the HTML source.
- Step through multi-question prompts one at a time. Answer Codex async questions left open after a turn finishes, and see past blocking Codex questions with their answers in the conversation.
- Make tool calls and activity more compact. Scrollbars in tool details and the wide-screen session list now appear only while scrolling.
- Prevent accidental zoom on touch devices when you double-tap or focus an input. Pinch-to-zoom still works in the browser but not in the installed app.
- Group unmatched Antigravity CLI tool results with calls from the same batch after an interruption.
- Keep new Claude Code chats started from Podium and resumed sessions originally recorded as CLI visible in the session list by default instead of hiding them under **Show SDK & Exec**. Existing Claude chats previously created from Podium remain under **Show SDK & Exec**.

### Client setup and proxy

- Save your **LLM API Key** to personal client settings or environment variables during setup, after confirming plain-text storage. Project settings never receive the key. Run the client’s Configure command again after setting, changing or clearing it.
- Log a warning without conversation content when Copilot rejects an OpenAI Responses tool result for a missing tool call, to help diagnose the error.

## v3.1.0 - 2026.12.24

### Podium

- Group consecutive tool calls and collapse completed activity into a summary showing the outcome and elapsed time when available. Keep replies and errors visible while hiding assistant thinking.
- Simplify the conversation header and composer across screen sizes, with more room for tool details on narrow screens. Expanded tool calls now include **Copy input**, **Copy output** and the exit code when available.
- Keep the message you’ve scrolled to in view as new activity arrives. Preserve expanded tool calls and fix mismatched approvals, tool results and turn outcomes after reconnects, retries and stops.
- Keep Podium in sync when you edit and resend a message in Codex Desktop. Show complete Antigravity CLI replies and Markdown tables when the full transcript is available.
- Allow read-only previews of supported files outside the workspace over a direct localhost connection on the session computer. Workspace limits for remote previews, file writes and **New Chat** are unchanged.
- **Set Up Podium Anywhere** now selects the existing Podium Setup tab. After an extension host restart, run the command again and choose **Reopen Setup** to reconnect its controls.

### Workspace API and client setup

- Add `POST /api/v1/workspace/reloadWindow` to reload the VS Code window running Agent Maestro. The server returns `202 Accepted` before requesting the reload, which may interrupt active Podium turns.
- Stop writing context window and auto-compaction overrides when configuring Claude Code, Codex or Grok Build. Existing overrides are preserved and can be removed manually to restore client defaults.

## v3.0.1 - 2026.12.21

- Honor Claude Code effort settings on supported Claude models when thinking is enabled through the Anthropic Messages API.

## v3.0.0 - 2026.12.20

### Breaking Changes & Migration

- **Retire third-party extension task orchestration and the MCP task server:** Agent Maestro now focuses on the model API proxy and Podium. Removed: `/api/v1/roo/*` and `POST /api/v1/cline/task`; the MCP server (default port `23334`) and its **Execute Roo Tasks** tool; the **Start MCP Server**, **Stop MCP Server**, **Get MCP Server Status**, **Install MCP Configuration**, and **Get Extensions Status** commands; the `agent-maestro.mcpServerPort`, `agent-maestro.mcpServerCorsOrigins`, `agent-maestro.rooVariantIdentifiers`, and `agent-maestro.defaultRooIdentifier` settings and `AGENT_MAESTRO_MCP_PORT`; the `extensions` field of `GET /api/v1/info`; and the Roo task demo site. Remove any `"Agent Maestro"` MCP entry (`http://localhost:23334/mcp`) previously added to Roo Code or Kilo Code settings, and use each client's own CLI for scripted tasks. See [Migrating from Roo, Cline, or MCP task orchestration](https://github.com/Joouis/agent-maestro#migrating-from-roo-cline-or-mcp-task-orchestration).
- **Separate Admin and LLM access rules:** Remote access to Podium (`/podium`) and the control API (`/api/v1/*`, `/openapi.json`) now requires an **Admin API Key**, including over private VS Code Dev Tunnels. Remote model inference is blocked unless an **LLM API Key** or **Admin API Key** is set. **Changed from v2:** setting only an **Admin API Key** now leaves direct local model requests keyless (while requiring Admin sign-in for local Podium and control APIs), and setting only an **LLM API Key** now leaves direct local Podium and control APIs open to local processes (whereas v2 returned `403` on `/api/v1`). Configure both keys to require credentials for both services locally and before exposing Agent Maestro over transparent TCP forwarding. See [Access and authentication](https://github.com/Joouis/agent-maestro#access-and-authentication).
- **Tighter origin, workspace, and Claude settings boundaries:** `/podium` and `/api/v1/*` now validate the `Host` header against DNS rebinding (browser access over a LAN IP requires adding that exact origin to `agent-maestro.proxyServerCorsOrigins`; non-browser `/api/v1/*` clients with a valid Admin key do not). `POST /api/v1/workspace/updateWorkspaceFolders` is now gated behind `agent-maestro.allowOutsideWorkspaceAccess`. **Configure Claude Code Settings** now refuses to overwrite a symlinked `settings.json` (use a regular file or update the target directly).

### New: Podium — Remote Companion UI (`/podium`)

- **Multi-agent session hub:** Follow and control local **Codex** (CLI & Desktop), **Claude Code** (CLI & Desktop), **GitHub Copilot** (CLI & Desktop), and **Antigravity CLI** sessions from desktop or phone at `/podium`, with optional `agent-maestro.codexHome`, `agent-maestro.claudeHome`, `agent-maestro.copilotHome`, and `agent-maestro.agyHome` directory overrides.
- **Interactive control & session lifecycle:** Start **New Chat** sessions with workspace browsing and safe default permission modes; send follow-up replies, steer running Codex turns mid-flight, stop active turns, **Fork** eligible persisted sessions across all four agents without interrupting the source session, rename sessions natively (**Codex**, **Claude Code**, and **Copilot CLI**), and switch model, reasoning effort, and permission modes (including Antigravity **Bypass Permissions** opt-in) with saved per-agent model and effort preferences.
- **Idle external replies:** Continue idle conversations still open in a supported macOS Codex client or a connected GitHub Copilot session, with delivery confirmation and draft preservation. Environment Doctor can install, repair, and remove the optional local Copilot extension.
- **Remote approvals, questions & Away Mode:** View recorded prompts across all four agents, and answer inline tool-approval cards (all four agents) and live structured questions (**Codex** and **Claude Code**). For external Claude Code CLI and Desktop sessions, install, repair, or remove a local `PermissionRequest` hook from Podium (restart Claude after installing) and toggle **Away Mode** to forward prompts while a Podium tab or verified Web Push device is active, auto-clearing cards answered locally.
- **Phone setup, PWA & Web Push notifications:** Run **Set Up Podium Anywhere** for a guided phone setup with port forwarding instructions and an offline QR code, or use **Show Podium QR Code** from a local VS Code window's **Ports** view on the Agent Maestro Dev Tunnel row. Install Podium to your phone's Home Screen and enable standard Web Push alerts with redacted lock-screen previews, per-device event and Mute controls, and **Clear Podium Push Subscriptions**.
- **Reviewing changes & previews:** Inspect file edits as unified diffs with **Diff / Raw** toggling, end-of-turn edited-file summaries linking back to tool calls, offline lazy-loaded **Mermaid** diagrams with zoom lightbox, and workspace previews for Markdown, source lines, images, and sandboxed standalone HTML files (up to 4 MiB). Previews respect `agent-maestro.allowOutsideWorkspaceAccess`; signed-in admins can choose **Review access → Enable and retry** when a file is outside the workspace to enable that setting on the session owner (which applies to file writes, New Chat directories, and workspace changes across all sessions on that computer).
- **Navigation, reading & diagnostics:** Organize sessions with **Activity**, **All**, and **By project** views, cross-browser pins, recent shortcuts, per-session drafts, incremental history loading, prompt navigation, System / Light / Dark themes, and an **Environment Doctor** panel showing installed CLIs, versions, storage status, warnings, and build updates.
- **Experimental Multi-Machine Endpoints (opt-in):** Enable `agent-maestro.experimental.multiEndpoint` on the managing computer, reload the VS Code window, and refresh Podium to manage agents across multiple machines from one tab over private VS Code Dev Tunnels (**Connect Private Dev Tunnel** / **Disconnect Private Dev Tunnel**), Tailscale/LAN, or SSH tunnels, plus **Regenerate Podium Node ID** for node identity resets.

### Proxy, Commands & Performance

- **Unified API key setup:** **Set LLM API Key** now uses the same QuickPick workflow as **Set Admin API Key** (generate a random key copied to clipboard, enter manually, or clear).
- **Faster extension loading & smaller runtime bundle:** Activate on `onStartupFinished`, trim unused runtime dependencies and validation locales, and code-split Podium web assets, cutting the extension runtime bundle (`dist/extension.cjs`) roughly in half compared to v2.18.1 even while adding the Podium web UI.

## v2.18.1 - 2026.12.10

- Fix Gemini swapping results when parallel calls to the same tool finish out of order by sending each complete batch in the original call order.
- Fix Antigravity CLI stalling on whitespace-only Gemini responses by returning empty candidate parts so empty-output auto-retry can trigger.
- Pass Gemini `thoughtSignature` bidirectionally across turns (with automatic retry without signatures on upstream 400 rejections) and stop forwarding `thought: true` reasoning text as visible assistant output.
- Fix Gemini `usageMetadata` counts so `promptTokenCount` includes cached tokens and `candidatesTokenCount` excludes reasoning tokens.

## v2.18.0 - 2026.12.04

- Add **Configure Antigravity CLI Settings** to point Antigravity CLI at Agent Maestro on Windows, macOS, and Linux. **Remove Antigravity CLI Environment** undoes it.
- Fix Gemini route compatibility with Antigravity CLI tool results and streaming.
- Apply Gemini CLI and Antigravity CLI reasoning effort, including `xhigh` on Gemini 4 Neon and Hydrogen.
- Fix Gemini reasoning replay, drop empty pre-tool messages, and mark Responses message phases.

## v2.17.1 - 2026.11.22

- Fix images returned by tools (for example Codex `view_image`): Gemini models now see them, and large images no longer fail the request (`400 invalid_request_body` / 413) or go unseen by Claude.
- Keep long Codex sessions within the context limit by no longer sending discovered tool schemas twice after `tool_search`.
- Keep text before and after a model's thinking as separate messages in OpenAI Responses output instead of merging it.

## v2.17.0 - 2026.11.17

- Add an optional Admin API Key for `/api/v1`, `/openapi.json`, and the MCP server, plus browser origin allowlists (`proxyServerCorsOrigins`, `mcpServerCorsOrigins`) and a public `GET /health`. **Note:** with only the LLM API Key set, `/api/v1` and MCP return 403 until an Admin API Key is set; cross-origin browser apps must be allowlisted; an unreadable stored key now fails closed (503).
- Add **Configure Grok Build Settings**, and Grok and MAI groups in the model picker.
- Add OpenAI-compatible `GET /api/openai/v1/models` and `GET /api/openai/v1/models/{model_id}`.
- Recover from stale Copilot model handles that failed every request with `Chat provider for model … is not registered`, often after a restart.
- Gemini `generateContent` now times out with 504 and cancels on client disconnect (499) instead of possibly hanging.
- Return 400 instead of 500 when `model` is missing on Anthropic Messages and OpenAI Chat Completions.
- Show the `auto` model in the Other picker group, and remove the outdated "No Claude models" startup warning.

## v2.16.0 - 2026.11.10

- **Configure Claude Code Settings** now offers an optional auto mode classifier model choice (`CLAUDE_CODE_AUTO_MODE_MODEL`) and sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`, so auto mode classifier requests stay on the client and the "auto mode classifier billing" notice no longer appears.
- List all available VS Code language models (GPT, Gemini, Grok, etc.), not only Claude, from the Anthropic-compatible `/v1/models` endpoints, and report the resolved model ID in Anthropic, OpenAI, and Gemini responses instead of echoing the requested ID.
- Preserve Codex client-side tool search across the Responses bridge, including streaming calls, search history, and newly discovered tool definitions, and make it work with GPT models, which previously never saw the search tool because Copilot drops tools named `tool_search`.

## v2.15.0 - 2026.10.16

- Preserve encrypted reasoning across OpenAI Responses tool continuations, including streaming, on compatible VS Code hosts. Responses may contain multiple messages; clients should process all output items in order.
- Add startup prompt-cache warnings and a `Configure Copilot Prompt Cache` command to switch between implicit and explicit mode.
- Require VS Code 1.142.0 or newer.

## v2.14.1 - 2026.09.29

- Fix GPT prompt-cache misses (`cached_tokens: 0`) with Copilot Chat 0.67 (VS Code 1.139), which enables explicit cache mode by default. On that version, Agent Maestro offers on startup to set `github.copilot.chat.responsesApi.promptCacheBreakpoint.enabled` to `false` when it has never been configured. Upgrading to VS Code 1.140 also resolves it. See [GPT prompt cache](docs/copilot-gpt-prompt-cache.md).
- Forward OpenAI `prompt_cache_key` to Copilot as the conversation ID instead of dropping it.
- Fix Codex custom tools, such as code execution, receiving JSON instead of raw input by advertising their input schema to VS Code language models, and preserve namespace instructions when flattening tool declarations.
- Keep Claude Code's tool loop running when a model emits text after a tool call, including when Anthropic web search is enabled.
- Update `image-size` to 2.0.4 to fix denial-of-service vulnerabilities where crafted JXL, HEIF, or ICNS images could hang image processing in the proxy (GHSA-5p2g-fcmc-qvqq, GHSA-w3rx-r6r6-pgpr).

## v2.14.0 - 2026.09.06

- Add experimental Codex standalone search at `/api/openai/v1/alpha/search`, with search queries, page `open`/`find`, and domain, date, country, and cache-only controls. Rerun **Agent Maestro: Configure Codex Settings** to add the required configuration; existing `web_search = "disabled"` settings are preserved.
- Add hosted search directly to `/api/openai/v1/responses`: declare `web_search` to let AM search and generate an answer with source citations within the same request, with streaming support. Both search paths work without an Exa API key, subject to anonymous rate limits.
- Fix Gemini CLI JSON parsing errors and Codex idle timeouts during slow or long-running responses.
- Fix request failures caused by missing or repeated tool results when resuming conversations, and preserve results from parallel Codex tool calls. These improvements apply across Anthropic-, OpenAI-, and Gemini-compatible APIs.
- Update client setup and troubleshooting instructions, and clarify supported search features and remote-access requirements.
- **API compatibility:** Unsupported and preview web-search tool declarations in OpenAI Responses requests now return HTTP 400 instead of being silently ignored. Use `web_search` or `web_search_2025_08_26`.

## v2.13.0 - 2026.08.28

- Add transparent Exa-powered web search to Anthropic-compatible requests, with streamed source links and support for anonymous or securely authenticated access.
- Fix Codex Multi-Agent V2 subagents receiving empty tasks through the Responses API.
- Prevent malformed compaction or replay data from breaking Anthropic and Responses conversations by preserving orphaned tool results and ignoring duplicates.
- Add MiniMax support to Roo Code without exposing its API key in settings or profile responses.

## v2.12.0 - 2026.08.20

- Add the global `agent-maestro.fallbackModelId` setting and `Agent Maestro: Select Fallback Model` command for requests whose model ID cannot be matched to an available VS Code language model.

## v2.11.2 - 2026.08.20

- Preserve images nested in OpenAI Responses tool outputs as VS Code language model data parts instead of serializing their base64 payloads as text.
- Keep Anthropic, OpenAI, and Gemini SSE responses active while waiting for slow language model output.
- Remove the nonfunctional experimental GPT-5+ web search commands and unstable Copilot bundle patching, which repeatedly broke across VS Code releases.

## v2.11.1 - 2026.07.17

- Add `Configure Claude Desktop Settings` command to point Claude Desktop at the Agent Maestro proxy.

## v2.11.0 - 2026.07.15

- Add experimental commands that patch the currently loaded Copilot Chat bundle to append the OpenAI web search tool declaration for supported GPT-5 Codex requests, and restore backups created by that patch. Tested with `ChatGPT 26.707.72221`: `GPT-5.4` and `GPT-5.5` work; `GPT-5.6` does not yet forward the web search tool declaration to the server.
- Preserve Codex custom tool source input when proxying OpenAI Responses tool calls.
- Cancel stalled Anthropic and OpenAI language model requests after ten minutes or when clients disconnect.

## v2.10.0 - 2026.07.10

- Add support for OpenAI Responses API `additional_tools`, `custom`, and `namespace` tools, enabling GPT-5.6 and Codex tool calling through Agent Maestro. Custom tool calls now preserve raw string input, and named `tool_choice` requests are enforced.
- Remove the GitHub Copilot Chat header fixer command because current VS Code builds ship Copilot Chat as a built-in extension, making the old user-extension patch path obsolete.

## v2.9.7 - 2026.07.04

- Fix Anthropic tool-result images being rejected as a media-type mismatch when large JPEG/GIF/WebP bytes were relabeled as PNG. Top-level image parts still keep the VS Code resize workaround, while nested tool-result images now preserve their declared media type.
- Stop showing an MCP startup notification during extension activation when no Roo-compatible task manager is available.

## v2.9.6 - 2026.06.23

- Forward reasoning effort settings to Copilot for OpenAI and Anthropic proxy requests. OpenAI-backed models apply the setting today; Claude/Anthropic requests forward it but require upstream Copilot support to take effect.
- Fix images sent to Copilot vision models being rejected as a media-type mismatch (e.g. "specified image/jpeg, but the image appears to be image/png"). The VS Code Language Model API re-encodes images to PNG when both dimensions exceed 768px without updating their declared MIME type; Agent Maestro now relabels affected images so the type matches the bytes. Applies to the Anthropic, OpenAI Chat, OpenAI Responses, and Gemini routes.

## v2.9.5 - 2026.06.10

- Fix Claude Code 1M model routing to preserve requested model IDs instead of rewriting them to synthetic internal Copilot variants.
- Recommend `gemini-3.5-flash` instead of `gemini-2.5-pro` in `Configure Gemini CLI Settings`.
- Sort models within each family group newest-first in the configurator model picker, so the latest models (e.g. `claude-opus-4.8`) appear at the top.
- Remove the `agent-maestro.codex.contextWindowScaleFactor` setting. `Configure Codex Settings` command now writes `model_context_window` to Codex's `config.toml` directly from the selected model's reported `maxInputTokens`. To customize the window, edit `model_context_window` in `~/.codex/config.toml`.
- Remove the `agent-maestro.anthropic.tokenCountScaleFactor` setting. Fallback Anthropic token estimates and `/v1/messages/count_tokens` responses are now reported using VS Code's raw token count instead of a configurable 1.25× multiplier. To make Claude Code compact context earlier, use its `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` env vars — rerun `Configure Claude Code Settings` to have these written for you.

## v2.9.4 - 2026.06.03

- Use advertised max input tokens to mark 1M-capable Claude Code models, and avoid rewriting non-Claude 1M model IDs to Claude-specific internal variants.
- Configure Claude Code auto-compaction from the selected model's max input tokens, with a default 85 percent compaction threshold when the user has not set one. Rerun `Configure Claude Code Settings` to apply these settings.
- Pass Copilot's advertised max input tokens as the VS Code context size for proxied model requests.

## v2.9.3 - 2026.06.02

- Opt into Copilot's long-context configuration for Claude models with larger context windows so VS Code does not fall back to the default 200K prompt budget.
- Use Copilot usage metadata for Gemini-compatible responses, including cached prompt and reasoning token counts, while retaining token counting as a fallback.

## v2.9.2 - 2026.05.23

- Use Copilot usage metadata for OpenAI-compatible chat completions and responses when available, including cached input and reasoning token details.

## v2.9.1 - 2026.05.21

- Use Copilot usage metadata from VS Code language model responses to report Anthropic-compatible input, output, and prompt cache token counts, with the previous token estimation path retained for count_tokens and fallback usage. Also raise the minimum VS Code engine to `^1.120.0`.
- Set `CLAUDE_CODE_ATTRIBUTION_HEADER=0` in generated Claude Code `settings.json` to disable the `x-anthropic-billing-header` (CCH), which can break prompt caching on non-Anthropic LLM gateways.

## v2.9.0 - 2026.05.16

- Add Anthropic-compatible model listing and retrieval endpoints to support Claude Desktop 3P gateway compatibility, including model context limits and known capability metadata from VS Code language models.
- Use the IPv4 loopback address for generated Claude Code, Codex, and Gemini CLI proxy URLs to avoid localhost resolution issues.
- Report numeric zero cache-token usage fields across Anthropic, OpenAI, and Gemini-compatible routes and strip unsupported OpenAI prompt cache hints before forwarding model options.

## v2.8.7 - 2026.05.12

- Fix Anthropic `/v1/messages` length-truncated responses from VS Code/Copilot so partial content can be returned successfully with `stop_reason: "max_tokens"` instead of a 500 error.

## v2.8.6 - 2026.05.03

- Route Claude Code 1M context requests through its 1M model signal and remove automatic oversized-prompt upgrades. For exact 1M model selection, run `Configure Claude Code Settings` and choose the desired 1M model explicitly.
- Fix `/v1/messages` failing or hanging when Claude Code (or any client) sends Anthropic server-side tool definitions such as `web_search_20250305`, `computer_20250124`, `bash_20250124`, etc. The previous tool converter stuffed the entire tool object into `inputSchema`, producing invalid JSON Schema (`tools.0.custom.input_schema.type: Input should be 'object'`) and, when no upstream error surfaced, leaving the client waiting forever for a `tool_result` that VS Code's Language Model API cannot produce. These tools are now dropped with a logged warning so the model never sees them and the request proceeds normally. Fixes #163, addresses #150.
- Fix Anthropic `tool_result` image blocks by routing image content through `LanguageModelDataPart` instead of serialized JSON text, matching top-level user-message image handling.
- Fix multi-turn Gemini tool calls failing with `the number of function response parts is equal to the number of function call parts of the function call turn`. `langchain-google-genai` 4.x emits `functionResponse` parts with only `name` (no `id`), relying on Gemini's positional pairing rules; the previous strict id check dropped those parts entirely. The converter now walks all parts in document order, assigns a stable `callId` to every `functionCall`, and uses a per-name FIFO queue to recover the matching `callId` when a `functionResponse` arrives without one.
- Fix `/v1/chat/completions` failing with `Unexpected chat message content type llm 2` when the OpenAI client sends a `system` or `developer` message whose content is an array of text blocks (deepagents, langchain-openai, etc. do this when splitting long system prompts). The converter previously mapped each block to a bare `{ value: text }` object, which Copilot Chat's `_convertMessages` does not accept. Each block is now wrapped in `LanguageModelTextPart`, mirroring the user-role branch.

## v2.8.5 - 2026.03.28

- Change default `codex.contextWindowScaleFactor` from 1.3 to 1 to better align with model context limits.
- Auto-upgrade to 1M context variant when input exceeds model's context window

## v2.8.4 - 2026.03.13

- Add image (vision) support to Chat Completions route — convert base64 data URI `image_url` parts to `LanguageModelDataPart` instead of JSON-serializing them as text, fixing token limit errors for vision requests (#154)

## v2.8.3 - 2026.03.05

- Filter supported chat models to `copilot` vendor only and log a formatted table of all discovered models with proxy-eligibility status

## v2.8.2 - 2026.03.03

- Support Claude 1M context models by detecting `context-1m` in `anthropic-beta` header — users must select the 1M variant (e.g. `Opus (1M)`) via `/model` command in Claude Code, otherwise the client remains unaware of the extended context window
- Add `sequence_number` to all Responses API streaming events and align response envelope with upstream format
- Lower minimum `tokenCountScaleFactor` from `1` to `0.1`

## v2.8.1 - 2026.02.13

- Simplify Anthropic token calibration from complex linear regression to a single configurable scale factor (`agent-maestro.anthropic.tokenCountScaleFactor`, default `1.25`)
- Return structured response with "model_context_window_exceeded" stop reason when context window is exceeded, instead of passing through a misleading generic error.
- Fix tool conversion to handle any tool naming convention by detecting built-in tools via input_schema presence instead of hardcoded name matching.

## v2.8.0 - 2026.01.31

- Added OpenAI Responses API support (`POST /api/openai/v1/responses`) with streaming and function tools
- Updated OpenAI endpoints to use `/v1` prefix for API consistency (`/v1/chat/completions`, `/v1/responses`)
- Changed Codex default wire API from `chat` to `responses` ([Deprecating `chat/completions` support in Codex #7782](https://github.com/openai/codex/discussions/7782))
- Added `model_context_window` setting to Codex configuration with configurable scale factor via `agent-maestro.codex.contextWindowScaleFactor` (default: 1.3), applied as a multiplier to the model's `maxInputTokens` to compensate for local vs API token counting differences

## v2.7.0 - 2026.01.29

- Added optional API key authentication to secure LLM API endpoints (Anthropic, OpenAI, Gemini), with keys stored securely in VS Code secrets and protected by constant-time comparison.
- Normalize Gemini schema type fields from uppercase to lowercase for VSCode Language Model API compatibility, fixing issues with LangChain and Google's official SDKs.

## v2.6.1 - 2026.01.22

- Fix Gemini 400 Bad Request by handling unsupported tool schemas

## v2.6.0 - 2026.01.21

- Add fuzzy model matching using Jaccard similarity
  - Match model IDs with date suffixes to available models (e.g., `claude-opus-4-5-20251101` → `claude-opus-4.5`)
  - Warn when no Claude models found (VPN/network issue hint)
  - Add error hints for `model_not_supported` errors
  - Improve logging format (→ request, ← response, ✕ error)
- Add trivial model-specific token calibration for Opus models

## v2.5.3 - 2026.01.17

- Mitigate "unexpected `tool_use_id` found in `tool_result` blocks" 400 errors by calibrating Anthropic token counts with linear regression to trigger auto-compact before context window limit is exceeded
- Improve token counting for Gemini and OpenAI APIs by including full request payload (tools, config, system instructions)

## v2.5.2 - 2025.12.28

- Added comprehensive error diagnostics with detailed logging for Anthropic, Gemini, and OpenAI API routes
- Enhanced Codex configuration to incrementally update TOML files, preserving existing user settings while updating only Agent Maestro provider configuration.

## v2.5.1 - 2025.12.14

- Automatically complete Claude onboarding to skip login flow during setup

## v2.5.0 - 2025.11.30

- Add `/roo/settings` and `/roo/modes` API routes
- Log request payload and error context to diagnostic files for `/v1/messages` route with user data sanitized for privacy to help diagnose "unexpected `tool_use_id` found in `tool_result` blocks" issue

## v2.4.1 - 2025.11.19

- Gemini CLI configuration now detects `.env` files at workspace root and warns that project settings will take precedence over user settings
- Recommended model `gemini-2.5-pro` is now prioritized in the Gemini model selection UI
- Improved error handling in `streamGenerateContent` API, enabling the Gemini CLI to display more accurate and descriptive error messages

## v2.4.0 - 2025.11.16

- **Gemini CLI integration** with one-click setup command and **Gemini-compatible** API endpoints
  - `POST /api/gemini/v1beta/models/{model}:generateContent` - Generate content
  - `POST /api/gemini/v1beta/models/{model}:streamGenerateContent` - Streaming generation
  - `POST /api/gemini/v1beta/models/{model}:countTokens` - Token counting
- Skip schema validation for Anthropic and OpenAI routes

## v2.3.6 - 2025.11.03

- New **"Fix GitHub Copilot Chat - Enable Additional Models"** command to fix "Model is not supported for this request" error by removing header restrictions ([reference](https://github.com/cline/cline/issues/2186#issuecomment-2727010228))

## v2.3.5 - 2025.10.18

- Fixed issue where responses from the "Execute Roo Tasks" MCP tool were being truncated

## v2.3.4 - 2025.10.15

- Add automatic port monitoring to ensure Proxy and MCP server availability
- Improved Claude model handling to prioritize user-configured models over hardcoded defaults

## v2.3.3 - 2025.10.02

- **Seamlessly support Claude Code native extension** by self-check and extra config

## v2.3.2 - 2025.09.30

- Show warning when detecting Claude Code extension versions newer than `v1.0.127` (native v2), which ignore LLM Gateway settings and may limit Agent Maestro features.
- Updated README note to clarify compatibility:
  - Agent Maestro continues to work with the Claude Code CLI (terminal).
  - Supported on legacy extension versions prior to v2.

## v2.3.1 - 2025.09.28

- Add tool handling support for non-streaming `/v1/messages` API
- Add tool calls to output token counts for `/v1/messages` API
- Prompt user to reload VS Code window after updating or creating Codex configuration to ensure changes take effect

## v2.3.0 - 2025.09.25

- Add **OpenAI-compatible** `POST /chat/completions` endpoint
- New **"Configure Codex Settings" command** for one-click setup; `GPT-5-Codex` is now the recommended top model
- Updated scope of `agent-maestro.defaultRooIdentifier`, `agent-maestro.proxyServerPort`, and `agent-maestro.mcpServerPort` to support workspace-level config via VS Code `settings.json`
- Added support for configuring user settings in Claude Code
- Default Claude Code settings now set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
- Anthropic System prompt is now treated as a user message instead of an assistant message

## v2.2.1 - 2025.09.08

- Add support for JPEG, GIF, and WebP images in Anthropic Messages API (works in VS Code Insiders, coming to stable release, see [#265553](https://github.com/microsoft/vscode/issues/265553))

## v2.2.0 - 2025.09.07

- Add PNG image support for Anthropic Messages API, enabling image-to-text capabilities
- Fix model selection bug that incorrectly used Claude-3.5 when GPT or other non-Claude models were selected
- Improve MCP server startup error handling and messaging

## v2.1.0 - 2025.08.24

- New endpoints for creating, updating, deleting, listing, and activating Roo Code configurations.
- Support for `AGENT_MAESTRO_PROXY_PORT` and `AGENT_MAESTRO_MCP_PORT` environment variables to override default server ports.
- Cache LM chat models to improve performance, especially in GitHub Codespaces environments.
- Proxy server now listens on wildcard address instead of loopback address for better connectivity.

## v2.0.2 - 2025.08.17

- Fix unsupported Claude models issues.
- Add extensive debug logging for Roo message events and Anthropic-compatible API request/response data. This detailed logging is available at the "Debug" level and can be enabled via the `Developer: Set Log Level...` command in VS Code (default level is "Info").
- Add validation for images payload of roo/cline task.
- Handle mcp server start failure gracefully when no Roo extension activated.

## v2.0.1 - 2025.08.05

### Breaking changes

- **Roo task SSE events renamed** to follow [RooCodeEventName](https://github.com/RooCodeInc/Roo-Code/blob/main/packages/types/src/events.ts) enum.
  - The most commonly used `message` event remains unchanged.
  - Removed events: `stream_closed`, `task_completed`, `task_aborted`, `tool_failed`, `task_created`, `error`, `task_resumed`.
- **OpenAPI path changed** from `/api/v1/openapi.json` to `/openapi.json`.

### New features

- **Anthropic-compatible endpoints** for GitHub Copilot API:
  - `POST /api/anthropic/v1/messages`
  - `POST /api/anthropic/v1/messages/count_tokens`
- **"Configure Claude Code Settings" command** for one-click setup, making Claude Code instantly usable
- `GET /api/v1/lm/tools` - lists all tools registered via `lm.registerTool()`.
- `GET /api/v1/lm/chatModels` - lists available VS Code Language Model API chat models.
- All Roo events now exposed in the Roo task/message SSE stream.

### Infrastructure

- Switched to Hono Framework for improved stability and performance.

## v1.3.1 - 2025.07.23

- Fix send message does not work for the inactive chat issue
- Enable response compression when content size is larger than 1KB

## v1.3.0 - 2025.07.10

- Enhanced OS data for `/info` API
- Support open VS Code workspaces and close all

## v1.2.0 - 2025.07.03

- Support `/fs/write` API
- New config to allow file access outside the current workspace

## v1.1.0 - 2025.07.03

- Make server ports configurable and code refactoring
- Fix missing init original Roo adapter

## v1.0.1 - 2025.07.02

- Enable parallel roo tasks execution feature by self-hosting MCP server
- New extension config to use Roo extension variants like Kilo Code
- Support install MCP server config to extension by command and API
- Add `/info` API for proxy server
- Fix new empty tab groups created when executing multiple roo tasks

## v0.4.0 - 2025.06.19

- Support cancel current Roo task and resume Roo task by ID
- Support get Roo task with id
- Fix 'message "number" is required' issue when requesting /roo/tasks

## v0.3.0 - 2025.06.17

- Support fetch Roo task history
- Support `newTab` argument for new Roo task creation

## v0.2.5 - 2025.06.17

- Fix logo missing issue and reduce package size by removing unnecessary files
- Do not show output panel at extension activation

## v0.2.4 - 2025.06.16

- Added file system read API for project file access
- Added configuration support when creating new Roo tasks
- Improved extension publishing and dependency management
- Added Server-Sent Events (SSE) documentation for Roo API
- Proxy server skips start if another one is already running, otherwise find an available port if default one has been used

## v0.1.0 - 2025.06.14

- Multi-agent support for RooCode and Cline extensions
- RESTful API server with OpenAPI documentation
- Interactive demo interface with real-time messaging
- Task management and streaming capabilities
- Extension auto-discovery and management
- Built-in message handling and connection stability
