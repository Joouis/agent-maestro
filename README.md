# Agent Maestro

[![Visual Studio Marketplace installs](https://badgen.net/vs-marketplace/i/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)
[![Visual Studio Marketplace downloads](https://badgen.net/vs-marketplace/d/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)
[![Visual Studio Marketplace rating](https://badgen.net/vs-marketplace/rating/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)

Use your preferred coding client with the GitHub Copilot models available in VS Code. Agent Maestro provides a local API bridge for Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity CLI, Grok Build, and other compatible clients. Model requests use VS Code's Copilot connection and remain subject to your account's model access and usage limits.

For automation, Agent Maestro also exposes Roo Code tasks through REST and MCP: start work, follow progress, and respond to tool approvals from another application. Cline integration currently supports basic task creation.

![Claude Code setup](https://media.githubusercontent.com/media/Joouis/agent-maestro/main/assets/configure-claude-code-demo.gif)

## Features

- **Choose your client and model.** Connect through Anthropic Messages, OpenAI Chat Completions/Responses, or Gemini-compatible endpoints, with setup commands for five clients and a picker of available Copilot models.
- **Work with tools and images.** Supported tool histories and image inputs are converted to VS Code messages. On Copilot’s OpenAI Responses route, AM estimates the size of images after VS Code conversion and reserves space for text and tools. It resizes older PNG and JPEG screenshots first, keeping the newest image intact. For ordinary Responses requests, a 413 before any model output triggers one retry only if older images can be reduced further. The estimates cannot guarantee acceptance. If you see `request_too_large`, compact the conversation or start a new one with a summary. Ordinary client tools still execute in the client; AM does not run them on its behalf.
- **Discover Codex tools on demand.** Client-executed Responses `tool_search` calls and their returned tool definitions are preserved, so deferred MCP tools do not all need to be exposed upfront. Server-executed tool search is not supported.
- **Replay Responses reasoning on compatible hosts.** Agent Maestro detects the host's optional thinking runtime and preserves encrypted state across tool continuations without enabling proposed APIs. See [reasoning compatibility](docs/openai-responses-api-design.md#reasoning-state).
- **Search for current information.** Exa-backed search supports declared Anthropic/Responses web-search tools and experimental Codex standalone search, with source links and protocol-specific limits.
- **Configure longer conversations.** Claude Code, Codex, and Grok Build setup uses the selected model's advertised context window. Streaming heartbeats keep supported clients connected while a response is pending.
- **Automate Roo tasks.** Use HTTP/SSE for task progress and interaction, or the MCP task tool for up to 20 concurrent tasks.

This README and the [documentation index](docs/README.md) describe this checkout. Features in pending `.changeset/` entries may not yet be available in the installed Marketplace release; check the [changelog](CHANGELOG.md) for released versions.

## Quick Start

### Prerequisites

- VS Code **1.142.0 or newer**, with GitHub Copilot signed in and eligible models available. The LLM proxy currently selects models from the `copilot` vendor.
- Install the client you want to use: Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity CLI, or Grok Build. Installing a client alone does not provide proxy models.
- Install Roo Code or a compatible variant such as Kilo Code only if you need task orchestration. Cline is optional and currently supports task creation only.

For source development, use Node.js 22 or newer and the pnpm version specified in [package.json](package.json).

Responses reasoning replay has been verified with VS Code **1.142.0 / Copilot 0.70.0**. Availability still depends on the host runtime and provider, so Agent Maestro checks the capability at runtime.

### 1. Install and Start the Proxy

Install [Agent Maestro from VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro) or [Open VSX](https://open-vsx.org/extension/Joouis/agent-maestro).

Open your project in VS Code and keep that window running while using the client. The API server starts when Agent Maestro activates, normally at `http://127.0.0.1:23333`.

Run **Agent Maestro: Get API Server Status** from the Command Palette to confirm the server and active port. If it is stopped, run **Agent Maestro: Start API Server**. You do not need the separate MCP server for LLM proxy requests.

### 2. Configure Your Client

Open the Command Palette and run the relevant command:

| Client          | Command                                               | Configuration written                                                                                                |
| --------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Claude Code     | **Agent Maestro: Configure Claude Code Settings**     | Choose `~/.claude/settings.json` or `<workspace>/.claude/settings.json`                                              |
| Claude Desktop  | **Agent Maestro: Configure Claude Desktop Settings**  | Platform-specific `Claude-3p/configLibrary` gateway configuration                                                    |
| Codex           | **Agent Maestro: Configure Codex Settings**           | `~/.codex/config.toml`                                                                                               |
| Gemini CLI      | **Agent Maestro: Configure Gemini CLI Settings**      | Choose `~/.gemini/.env` or `<workspace>/.gemini/.env`, plus `settings.json` in the same directory                    |
| Antigravity CLI | **Agent Maestro: Configure Antigravity CLI Settings** | `~/.gemini/antigravity-cli/settings.json`, plus user environment variables ([details](#antigravity-cli-environment)) |
| Grok Build      | **Agent Maestro: Configure Grok Build Settings**      | `~/.grok/config.toml`, or `$GROK_HOME/config.toml` when that variable is set                                         |

For Claude Code, Codex, Gemini CLI, or Grok Build, choose a model from the picker. If the list is empty, check Copilot sign-in and model availability in VS Code before continuing. Claude Code and Gemini CLI also offer project settings when you want the configuration limited to this workspace. Grok Build reads custom models only from its user config, so that command always writes there.

#### Antigravity CLI Environment

Antigravity CLI reads its API key and base URL only from environment variables, not from a config file. The configurator sets `modelProvider` to `gemini` in its settings, then persists `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL` for your user account. Before writing, it lists everything it will change and asks for confirmation:

- **Windows:** user environment variables via `setx`.
- **macOS:** a `com.agent-maestro.env` LaunchAgent, which macOS reports as a new login item, plus the shell files below.
- **macOS and Linux shells:** an Agent Maestro section (between `# >>> agent-maestro >>>` markers) in shell files that already exist (`~/.bashrc`, the bash login file, `~/.profile`, zsh, nushell `env.nu`, PowerShell profiles), and `agent-maestro.fish` in an existing fish `conf.d`. Agent Maestro never creates shell profiles; if none exist, it shows lines to add yourself.

Open a new terminal before running `agy`. If you have set an Agent Maestro LLM API Key, the configurator writes it, since agy needs it to authenticate; otherwise it writes a placeholder. If only an Admin API Key is set, or the two keys are the same, it asks you to set a separate LLM API Key first. An existing `GEMINI_API_KEY` is replaced; the confirmation says so.

Gemini CLI and Google GenAI SDKs read the same variables, and environment variables take precedence over Gemini CLI `.env` files; the confirmation warns when a `.env` setting would be overridden. If you change the API server port, run the command again. Run **Agent Maestro: Remove Antigravity CLI Environment** to undo. It removes the user-level variables only if Agent Maestro set them, and leaves `settings.json` unchanged. Restart VS Code and open terminals afterward, since running processes keep the old values.

Claude Code also offers an optional model for its client-side auto mode classifier (`CLAUDE_CODE_AUTO_MODE_MODEL`, Claude Code 2.1.301+). Choose **Skip** to let Claude Code use its default.

The configurator also sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`. Agent Maestro cannot forward the server-side auto mode classifier's `anthropic-beta` header and `safeguards` field, so Claude Code keeps classifier requests on the client. Those requests are billed as usual, and the "auto mode classifier billing" notice does not appear. See [Auto mode classifier request charges](https://code.claude.com/docs/en/auto-mode-classifier-billing).

If you have enabled AM's optional LLM API key, apply the [client authentication settings](#access-and-authentication) before the first request. Otherwise, the generated placeholder credentials are sufficient for the default local setup.

### 3. Get Your First Response

Start a fresh client session so it loads the new configuration. For CLI clients, use a terminal in the configured project directory:

| Client          | Start after configuration                            |
| --------------- | ---------------------------------------------------- |
| Claude Code CLI | Run `claude`                                         |
| Codex CLI       | Run `codex`                                          |
| Gemini CLI      | Run `gemini`                                         |
| Antigravity CLI | Run `agy` in a new terminal                          |
| Grok Build      | Start a new `grok` session                           |
| Claude Desktop  | Fully quit and reopen the app, then start a new chat |

Send this small connectivity check:

```text
Reply with exactly AM_CONNECTED. Do not read files or use tools.
```

Look for the reply **and** the matching request in VS Code's **Output → Agent Maestro** channel. AM logs an incoming request with its resolved model and a completion with token usage; this confirms the client used the proxy rather than another configured provider. The prompt is a smoke check, not a guarantee of exact model output.

Once connected, try a normal task such as explaining a function in your project. Requests consume model quota, and any tool approvals remain part of the client workflow. If the check fails, see [troubleshooting](#troubleshooting-and-diagnostics). Direct API users can use the [complete request examples](docs/llm-compatibility.md#request-examples).

## Web Search

Search is available when a supported client requests it. AM does not add search to every prompt.

| Client/API path    | How it is enabled                                                                        | What to expect                                                         |
| ------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Anthropic Messages | Client declares `web_search_20250305` and the model selects it                           | At most one search per request; final text with source links           |
| OpenAI Responses   | Client declares stable `web_search` and the model selects it                             | At most one search per request; hosted-search events and URL citations |
| Codex standalone   | **Configure Codex Settings** enables the experimental feature for supported CLI versions | Up to four search queries plus page `open` and `find` operations       |

After configuring a supported Codex release, try asking it to find a recent release announcement and cite its sources. An existing `web_search = "disabled"` setting is preserved; change it to `"live"` if you want to enable search.

Searches can use Exa's anonymous allowance, including domain, recency, country, and cache-only constraints on standalone search. No Exa API key is required; anonymous access remains subject to Exa's rate limits. Run **Agent Maestro: Set Exa API Key** to use your Exa account. Queries and retrieved page URLs are sent to Exa, whose usage limits and billing are separate from Copilot.

These paths have different contracts: Gemini has no hosted-search integration here, and not every native search option or Codex web command is supported. See [search compatibility and supported Codex versions](docs/llm-compatibility.md#web-search).

## Models and Context Windows

- **Claude Code:** Setup writes the selected model's compaction window and defaults the compaction threshold to 85% unless you already set one. For the supported 1M tier, it adds the client-side `[1m]` marker.
- **Codex:** Setup writes `model_context_window` from the selected model's advertised `maxInputTokens`.
- **Grok Build:** Setup writes `context_window` from the selected model's advertised `maxInputTokens`. Grok Build keeps its own client web search; the command does not point that tool at the proxy.

AM prefers Copilot-provided usage metadata when available and estimates token counts otherwise. A local estimate can differ from provider usage; see [context-window handling](docs/claude-code-context-window.md) for the exact configuration and limits.

Run **Agent Maestro: Select Fallback Model** to choose a model for requests whose model ID cannot be matched. Exact and fuzzy matches take priority. Selecting `auto` leaves automatic model selection in effect; unavailable models can fall back to another available Copilot model.

`GET /api/v1/lm/chatModels` lists models discovered by VS Code, including vendors that may not be proxy-eligible. The Output channel distinguishes eligible Copilot models.

## Configuration

Use VS Code settings for the following options. Port and default-Roo settings can be set per workspace; the other settings have application scope.

| Setting                                     | Default                      | Purpose                                             |
| ------------------------------------------- | ---------------------------- | --------------------------------------------------- |
| `agent-maestro.proxyServerPort`             | `23333`                      | Proxy HTTP port                                     |
| `agent-maestro.mcpServerPort`               | `23334`                      | MCP port                                            |
| `agent-maestro.defaultRooIdentifier`        | `rooveterinaryinc.roo-cline` | Default Roo-compatible extension                    |
| `agent-maestro.rooVariantIdentifiers`       | `["kilocode.kilo-code"]`     | Additional Roo variants to discover                 |
| `agent-maestro.fallbackModelId`             | `""`                         | Fallback model; configure through the command above |
| `agent-maestro.allowOutsideWorkspaceAccess` | `false`                      | Permit filesystem access outside the workspace      |

`AGENT_MAESTRO_PROXY_PORT` and `AGENT_MAESTRO_MCP_PORT` environment variables override the corresponding settings. Restart the extension host after changing ports or extension identifiers.

### Roo/Kilo and MCP Setup

The MCP server normally uses port `23334` and requires the configured default Roo extension to provide a task manager. If only Kilo Code is installed, set `agent-maestro.defaultRooIdentifier` to `kilocode.kilo-code` and reload VS Code before starting MCP. HTTP task requests can also select an installed variant explicitly with `extensionId`.

**Install MCP Configuration** currently writes `http://localhost:23334/mcp` regardless of the configured port. If you use a custom MCP port, update that URL in the generated client configuration manually after installation.

### Gemini Settings and Existing Overrides

The configurator writes `GOOGLE_GEMINI_BASE_URL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, and `GEMINI_TELEMETRY_ENABLED=false` to the chosen `.gemini/.env`, preserving an existing API key. It also sets `security.auth.selectedType` to `gemini-api-key` in the adjacent `settings.json`.

The configurator warns about a workspace-root `.env` that can override user settings. If Gemini still connects to an old endpoint, check that file and the launching environment as well as `.gemini/.env`.

## Access and Authentication

Authentication is disabled by default. Two optional keys are stored in VS Code SecretStorage:

- **Agent Maestro: Set LLM API Key** grants only the LLM routes. An empty value clears it.
- **Agent Maestro: Set Admin API Key** grants every route, including `/api/v1` (tasks, files, workspace) and the MCP server. Choose **Generate a random key** (copied to the clipboard and not shown again), enter one manually (at least 16 printable ASCII characters, no spaces), or clear it.

Generated placeholder client keys do not configure the server keys. Use separate values; AM warns if both keys are identical.

| Configured keys | LLM routes           | `/api/v1/*`, `/openapi.json`, MCP |
| --------------- | -------------------- | --------------------------------- |
| None            | Allowed              | Allowed                           |
| LLM only        | LLM key or Admin key | Rejected (403)                    |
| Admin only      | Admin key            | Admin key                         |
| Both            | LLM key or Admin key | Admin key                         |

`GET /health` is always public. Send the key with:

| Route prefix                 | Header                                              |
| ---------------------------- | --------------------------------------------------- |
| `/api/anthropic/*`           | `x-api-key: <key>`                                  |
| `/api/openai/*`              | `Authorization: Bearer <key>`                       |
| `/api/gemini/*`              | `x-goog-api-key: <key>`                             |
| `/api/v1/*`, `/openapi.json` | `Authorization: Bearer <key>` or `x-api-key: <key>` |
| MCP server                   | `Authorization: Bearer <key>` or `x-api-key: <key>` |

If a stored key cannot be read at startup, the routes it protects return 503 until you set it again; AM never falls back to open access. Changing either key restarts the MCP server, so connected MCP clients must reconnect.

See [complete request examples](docs/llm-compatibility.md#request-examples).

### Claude Code with Authentication Enabled

Set `ANTHROPIC_API_KEY` in the chosen settings file's `env` section and remove `ANTHROPIC_AUTH_TOKEN` there and from the launching environment. AM requires `x-api-key`; the configurator's `ANTHROPIC_AUTH_TOKEN` sends a bearer header instead. Keep `ANTHROPIC_BASE_URL` pointing to AM. Rerunning the configurator can reintroduce the token setting, so recheck these fields afterward. See Claude Code's [gateway authentication guidance](https://code.claude.com/docs/en/llm-gateway-rollout).

### Remote Access

Both servers listen on all interfaces. **Without keys, AM trusts anything that can reach its ports**, including LAN peers. Set an Admin API Key before exposing either port beyond your machine.

To reach AM from another machine with VS Code port forwarding, forward ports `23333` and `23334` and keep the Ports-panel protocol at **HTTP**: AM serves plain HTTP and the tunnel supplies HTTPS. A **public** tunnel lets anyone reach AM, so the keys are the only protection. A **private** tunnel requires a dev tunnels sign-in that CLI clients cannot complete without extra tokens.

### Browser Origins

Requests that carry an `Origin` header (browsers) are rejected with 403 unless the origin is allowed. CLIs and SDKs send no `Origin` and are unaffected. To allow a web app, add its exact origin (`scheme://host[:port]`, such as `http://localhost:5173` or `https://xxxx.devtunnels.ms`) to:

- `agent-maestro.proxyServerCorsOrigins` for the API server.
- `agent-maestro.mcpServerCorsOrigins` for the MCP server.

Changes apply without a restart. `*` allows any origin; combine it with keys, because AM logs a warning when `*` is used without any key. Origin checks stop drive-by web pages but are not authentication, and they do not cover DNS rebinding when no key is set. See the [remote demo requirements](examples/demo-site/README.md#remote-access).

## API and Commands

The default HTTP origin is `http://127.0.0.1:23333`. Inspect the running instance's [`/openapi.json`](http://127.0.0.1:23333/openapi.json) for routes and schemas; use the compatibility guides for supported protocol behavior and limits.

| Interface               | Paths                                                                                                                      | Reference                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Anthropic               | `/api/anthropic/v1/messages`, `/api/anthropic/v1/messages/count_tokens`, `/api/anthropic/v1/models`                        | [LLM compatibility](docs/llm-compatibility.md#endpoints)                                                                 |
| OpenAI                  | `/api/openai/v1/models`, `/api/openai/v1/models/{model_id}`, `/api/openai/v1/chat/completions`, `/api/openai/v1/responses` | [LLM compatibility](docs/llm-compatibility.md#endpoints), [Responses compatibility](docs/openai-responses-api-design.md) |
| Gemini                  | `/api/gemini/v1beta/models/{model}:generateContent`, `:streamGenerateContent`, `:countTokens`                              | [LLM compatibility](docs/llm-compatibility.md#endpoints)                                                                 |
| Codex standalone search | `/api/openai/v1/alpha/search`                                                                                              | [Search compatibility](docs/llm-compatibility.md#web-search)                                                             |
| Roo and Cline           | `/api/v1/roo/*`, `/api/v1/cline/task`                                                                                      | [Roo HTTP/SSE](docs/roo-routes-events.md)                                                                                |
| Model discovery         | `/api/v1/lm/chatModels`, `/api/v1/lm/tools`                                                                                | Running OpenAPI document                                                                                                 |

Use these Command Palette actions to manage the extension:

- **Agent Maestro: Start API Server**, **Stop API Server**, **Restart API Server**, **Get API Server Status**.
- **Agent Maestro: Start MCP Server**, **Stop MCP Server**, **Get MCP Server Status**, **Install MCP Configuration**.
- **Agent Maestro: Get Extensions Status**.
- **Agent Maestro: Set LLM API Key** and **Set Admin API Key** to configure server authentication; see [Access and Authentication](#access-and-authentication).
- **Agent Maestro: Set Exa API Key** to configure or clear an optional search-provider key.
- **Agent Maestro: Configure Copilot Prompt Cache** to choose **Implicit** (`false`, recommended for AM) or **Explicit** (`true`, uses prompt cache breakpoints). Startup cache warnings use a modal dialog; settings change only after confirmation. Successfully applying implicit mode resets the reminder, so a later mode change can trigger a new warning.

## Troubleshooting and Diagnostics

| Symptom                                       | First check                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Connection refused                            | Keep the VS Code window open; check **Get API Server Status** and the client's configured port.                          |
| No models in the setup picker                 | Check Copilot sign-in, model access, and model-discovery messages in AM Output.                                          |
| HTTP 401                                      | Match the server key and provider-specific header; see the Claude Code authentication note above.                        |
| HTTP 403 from a browser app                   | Add the app's exact origin to `agent-maestro.proxyServerCorsOrigins` or `mcpServerCorsOrigins`.                          |
| HTTP 403 on `/api/v1` or MCP                  | Only the LLM key is set; run **Set Admin API Key** and send that key.                                                    |
| Client answers but AM has no matching request | Start a new client session and inspect its active provider/base URL and project/environment overrides.                   |
| MCP unavailable with Kilo                     | Select Kilo as the default Roo extension and reload; check the generated MCP URL for custom ports.                       |
| GPT requests always show `cache_read: 0`      | Run **Configure Copilot Prompt Cache** and choose **Implicit** (`false`, recommended for AM); see the explanation below. |

Start with the **Agent Maestro** Output channel. Supported LLM request failures also append diagnostics to a timestamped `*-debug.log` in the first workspace folder when file logging succeeds; the error response includes the path when available.

**GPT-5.6 / GPT-6 cache misses:** Copilot experiments can enable explicit prompt caching even if you have never configured it. AM's LM API requests do not carry the required cache breakpoints, so supported models can repeatedly report `cache_read: 0` despite sharing a long prefix after warm-up, increasing token costs.

In **the VS Code window running AM**, open the Command Palette (`Ctrl+Shift+P` on Windows/Linux, `Cmd+Shift+P` on macOS), run **Agent Maestro: Configure Copilot Prompt Cache**, and choose **Implicit** (`false`, recommended for AM), the first option. This saves User settings and clears the current Workspace override after confirmation. It also affects native Copilot Chat and other windows using those User settings; other workspaces' overrides remain unchanged. New requests use the updated mode without a reload. See [GPT prompt cache](docs/copilot-gpt-prompt-cache.md) for details and other causes of zero cache hits.

**Review every log before sharing it.** Known Anthropic message fields are redacted in diagnostic files, but system prompts, tool definitions, unknown fields, and error details can remain. Raw OpenAI/Gemini request bodies are not redacted. Debug-level Output logs are a separate channel and can contain request or response content. See the [logging scope](docs/llm-compatibility.md#diagnostic-logs).

## Development and Further Reading

- [Documentation index](docs/README.md): current guides, runbooks, and dated design records.
- [Testing guide](docs/testing.md) and [contributor instructions](AGENTS.md).
- [Roo extension API notes](docs/roo-code/README.md) and [remote demo](examples/demo-site/README.md).
- [Changelog](CHANGELOG.md), including migration details for older versions.

Potential future work includes code-server deployment support, richer orchestration for Claude Code/Codex, and task scheduling. These are roadmap items, not supported interfaces.

[Report a bug or request a feature](https://github.com/Joouis/agent-maestro/issues).

## License

[MIT](LICENSE).
