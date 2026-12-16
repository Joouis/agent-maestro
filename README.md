# Agent Maestro

[![Visual Studio Marketplace installs](https://badgen.net/vs-marketplace/i/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)
[![Visual Studio Marketplace downloads](https://badgen.net/vs-marketplace/d/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)
[![Visual Studio Marketplace rating](https://badgen.net/vs-marketplace/rating/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)

Use your preferred coding client with the GitHub Copilot models available in VS Code. Agent Maestro provides a local API bridge for Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity CLI, Grok Build, and other compatible clients. Model requests use VS Code's Copilot connection and remain subject to your account's model access and usage limits.

[Podium](#podium-remote-companion-ui) lets you watch local coding sessions, review requests and send follow-ups from your phone or another computer. Your agents can keep their existing model providers.

![Claude Code setup](https://media.githubusercontent.com/media/Joouis/agent-maestro/main/assets/configure-claude-code-demo.gif)

## Features

- **Choose your client and model.** Connect through Anthropic Messages, OpenAI Chat Completions/Responses, or Gemini-compatible endpoints, with setup commands for five clients and a picker of available Copilot models.
- **Work with tools and images.** Supported tool histories and image inputs are converted to VS Code messages. Ordinary client tools still execute in the client; AM does not run them on its behalf.
- **Discover Codex tools on demand.** Client-executed Responses `tool_search` calls and their returned tool definitions are preserved, so deferred MCP tools do not all need to be exposed upfront. Server-executed tool search is not supported.
- **Replay Responses reasoning on compatible hosts.** Agent Maestro detects the host's optional thinking runtime and preserves encrypted state across tool continuations without enabling proposed APIs. See [reasoning compatibility](docs/openai-responses-api-design.md#reasoning-state).
- **Search for current information.** Exa-backed search supports declared Anthropic/Responses web-search tools and experimental Codex standalone search, with source links and protocol-specific limits.
- **Configure longer conversations.** Claude Code, Codex, and Grok Build setup uses the selected model's advertised context window. Streaming heartbeats keep supported clients connected while a response is pending.
- **Monitor and approve local agents remotely with [Podium](#podium-remote-companion-ui).** Watch Codex, Claude Code, GitHub Copilot CLI and Antigravity CLI sessions from a phone or desktop browser. Send follow-ups in available sessions, approve tools and stop managed turns. Enable Remote Approvals and Away Mode to answer permission requests in external Claude sessions.

This README and the [documentation index](docs/README.md) describe this checkout. Features in pending `.changeset/` entries may not yet be available in the installed Marketplace release; check the [changelog](CHANGELOG.md) for released versions.

## Quick Start

### Prerequisites

- VS Code **1.142.0 or newer**, with GitHub Copilot signed in and eligible models available. The LLM proxy currently selects models from the `copilot` vendor.
- Install the client you want to use: Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity CLI, or Grok Build. Installing a client alone does not provide proxy models.

For source development, use Node.js 22 or newer and the pnpm version specified in [package.json](package.json).

Responses reasoning replay has been verified with VS Code **1.142.0 / Copilot 0.70.0**. Availability still depends on the host runtime and provider, so Agent Maestro checks the capability at runtime.

### 1. Install and Start the Proxy

Install [Agent Maestro from VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro) or [Open VSX](https://open-vsx.org/extension/Joouis/agent-maestro).

Open your project in VS Code and keep that window running while using the client. The API server starts when Agent Maestro activates, normally at `http://127.0.0.1:23333`.

Run **Agent Maestro: Get API Server Status** from the Command Palette to confirm the server and active port. If it is stopped, run **Agent Maestro: Start API Server**.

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

Open a new terminal before running `agy`. If you have set an Agent Maestro LLM API Key, the configurator writes it, since agy needs it to authenticate; otherwise it writes a placeholder. With only an Admin API Key, local agy keeps using a placeholder. If both keys are identical, choose a separate LLM API Key first. An existing `GEMINI_API_KEY` is replaced; the confirmation says so.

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

Use VS Code settings for the following options. The port can be set per workspace; the other settings have application scope.

| Setting                                     | Default | Purpose                                                                                                                      |
| ------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `agent-maestro.proxyServerPort`             | `23333` | Proxy HTTP port                                                                                                              |
| `agent-maestro.fallbackModelId`             | `""`    | Fallback model; configure through the command above                                                                          |
| `agent-maestro.allowOutsideWorkspaceAccess` | `false` | Permit filesystem access, Podium New Chat directories, and remote workspace folder updates outside currently open workspaces |
| `agent-maestro.proxyServerCorsOrigins`      | `[]`    | Browser origins allowed; see [Browser Origins](#browser-origins)                                                             |
| `agent-maestro.codexHome`                   | `""`    | Optional override for Codex home directory (defaults to `CODEX_HOME` or `~/.codex`)                                          |
| `agent-maestro.claudeHome`                  | `""`    | Optional override for Claude Code home directory (defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`)                            |
| `agent-maestro.copilotHome`                 | `""`    | Optional override for GitHub Copilot CLI home directory (defaults to `COPILOT_HOME` or `~/.copilot`)                         |
| `agent-maestro.agyHome`                     | `""`    | Optional override for Antigravity CLI data directory (defaults to `~/.gemini/antigravity-cli`)                               |

The `AGENT_MAESTRO_PROXY_PORT` environment variable overrides the port setting. Restart the extension host after changing the port.

### Gemini Settings and Existing Overrides

The configurator writes `GOOGLE_GEMINI_BASE_URL`, `GEMINI_API_KEY`, `GEMINI_MODEL`, and `GEMINI_TELEMETRY_ENABLED=false` to the chosen `.gemini/.env`, preserving an existing API key. It also sets `security.auth.selectedType` to `gemini-api-key` in the adjacent `settings.json`.

The configurator warns about a workspace-root `.env` that can override user settings. If Gemini still connects to an old endpoint, check that file and the launching environment as well as `.gemini/.env`.

## Podium (Remote Companion UI)

Open `http://127.0.0.1:23333/podium` (or forward port `23333` via VS Code Port Forwarding / Dev Tunnels) to live-watch, start, and manage local **Codex**, **Claude Code**, **GitHub Copilot CLI** (`copilot --acp`), and **Antigravity CLI** (`agy acp --stdio`) sessions from a desktop or mobile browser. Remote Podium requires an **Admin API Key**, even through a private Dev Tunnel. Run **Agent Maestro: Set Admin API Key** on the host and sign in on the phone. Podium uses an `HttpOnly` session cookie after sign-in.

- **Write a message.** In a new chat or an existing session, press `Enter` to send or `Shift+Enter` to insert a line break. `Ctrl+Enter` and `Cmd+Enter` still send. When using an input method, `Enter` confirms the current composition without sending.
- **New Chat:** Click **New chat** in the sidebar to start a brand-new native session for any available agent with workspace picking, model, reasoning effort, and permission mode controls (defaulting to safe permission modes unless explicitly changed). When `agent-maestro.allowOutsideWorkspaceAccess` is `false` (default), New Chat folder browsing is confined to open local VS Code workspace folders, session creation allows open workspaces or exact eligible recent project directories, and remote `POST /api/v1/workspace/updateWorkspaceFolders` is gated. Starting a new headless Claude Code session also requires the target directory to be trusted in Claude Code's active profile (`.claude.json`) or open in a trusted VS Code workspace.
  - If the selected machine is disabled or removed while drafting, Podium keeps the prompt and asks you to choose an available machine before sending.
  - If the connection changes during creation, check the session list before retrying. An unchanged draft reuses its request ID so the same AM can recognize the retry within its two-minute deduplication window.
- **Session list.** A refresh keeps the current conversation visible even if it falls outside the returned list. Confirmed removal closes it. Podium hides Codex subagents by default. Ordinary forks and independent sessions with the same title remain separate.
- **Find sessions.** Switch between Activity, All and By project without resetting search or machine and agent filters. Activity shows pending approvals and questions, unseen results observed in this tab, then running sessions. Use Next pending to move between requests. Counts cover loaded sessions. By project uses each machine’s checkout root, with workspace or working directory fallback. SDK and Exec sessions are hidden by default. When present, use **Show SDK & Exec** beside the loaded count to include them in all three views, pins and recent visits. The filter applies to all four agents in this tab. It depends on recorded source metadata. An automated run identified only as CLI stays visible.
- **Pin sessions.** Keep the same ordered pins in All and By project. Copy `~/.agent-maestro/podium.json` to move your pins to a new host. Recently visited keeps three shortcuts in this tab.
- **Go back on a phone.** Use the back gesture or the header arrow to return to the sessions list. Switching directly between conversations keeps the list one step away.
- **Review approvals.** On a phone, scroll the command, file details and permission scope inside the card. For a four-choice request, **Accept** and **Decline** stay visible. Tap **…** for remembered approvals or **Cancel turn**. Check the permission scope before allowing future requests. Use the arrows to switch between simultaneous requests.
- **Keep a reply draft.** Switch between conversations without losing unsent text. Drafts stay in this tab until reload or sign-out. Check the conversation before retrying a message whose delivery is uncertain.
- **Navigate turns.** Open Turns to jump to a prompt, step back or forward, or load ten earlier turns without losing your place.
- **Review steps.** An expanded work log uses up to about two-thirds of the screen. Scroll inside it to read earlier steps while the heading stays in place. At either end, keep scrolling over the steps to move through the conversation. Return to the bottom to follow new steps. The steps have no visible scrollbar. The conversation scrollbar appears briefly as you scroll.
- **Review files changed.** Expand Files changed at the end of a turn to jump to recognized edits. Counts appear only for a single edit with reliable line statistics.
- **Browse history.** Podium opens the latest five turns, including work in progress. Scroll up near the top to load ten earlier turns at a time, or choose **Load earlier messages**. Returning to an older reading position also loads the intervening turns. Paired machines need the updated host to limit the initial transfer.
- **Keep your place.** Podium follows the latest message until you scroll up. Use **Scroll to latest** to resume following. When you switch conversations in the same tab, Podium returns to the message you were reading or follows the latest reply if you left at the bottom. Refreshing the page clears saved positions.
- **Steer a running Codex turn.** Podium waits for the active turn ID, then ties the draft to that turn. If the turn changes, check your draft before sending it again. Update the AM serving the conversation if an older endpoint cannot supply the turn ID.
- **Reply to an idle session.** Podium checks whether the open client can accept a reply. While recent history loads, you can draft a reply to an open Codex session. Send becomes available after that history arrives. If the availability check fails before you send, **Retry** checks again without sending. Only an idle session ready for a reply shows a placeholder such as **Work with Codex**. The name follows the selected agent. On macOS, Podium can send to a supported open Codex TUI or Desktop thread through its native queue. For Copilot, enable the local extension below. A reply to an open Codex session appears immediately with a dashed border and a blank, disabled input. The composer keeps its round action button in place. It spins during submission, while waiting for the recorded message, and while checking the next reply. During a turn it offers Stop if available or keeps spinning while you wait. The dashed border gently pulses after acceptance and turns solid when the message appears. Both animations respect reduced motion. Podium announces acceptance to screen readers for both Codex and Copilot. The receipt survives switching conversations in the same tab. If the client closes and the receipt remains, **Retry** checks the lock without resending your message. Podium clears it when the client advances or the session becomes available for an ordinary follow-up. A refreshed offer for the same verified client and idle turn keeps your draft ready to send. If the destination or delivery path changes, review the draft and press Send explicitly. If delivery is uncertain, check the original conversation before sending again. Podium never automatically replays a message.
- **When a session is locked.** The original client keeps control. If it cannot receive an idle reply, continue watching, close the session there and choose **Retry**, or choose **Fork** where available. Claude remote approvals handle pending prompts only. Antigravity requires an unlocked session for managed follow-ups.
- **Session Fork (Busy or Idle).** Choose **Fork** in the transcript header to start an independent conversation from eligible saved history. Podium carries over an unsent draft and leaves the original process running. Forks follow the same workspace and Claude trust checks as New Chat and reset elevated permissions to safe defaults.
- **Session Controls, Diff/Mermaid Rendering & Diagnostics:** Supported sessions (Codex, Claude Code, and GitHub Copilot CLI) can be renamed inline from the sidebar or header, writing directly back to each agent's native session metadata. Interactive sessions display and allow switching the active **Model**, **Reasoning Effort**, and **Permission Mode** directly from the toolbar below the composer (with an amber warning for editable elevated permissions and a warning icon on muted read-only labels). File edit tool cards and fenced `diff`/`patch` blocks render as clean unified diffs (with a **Diff / Raw** toggle, collapsible large patches, and one-click copy), while fenced `mermaid` blocks render offline via a lazy-loaded, sanitized `<img src="blob:...">` sandbox with Light/Dark theming, **Source / Diagram** toggle, and an accessible zoomable lightbox under a strict Podium Content-Security-Policy. Click **Environment Doctor** at the bottom of the sidebar to inspect locally installed agents, CLI versions, session storage paths, capabilities, and active warnings.
- **Multi-Machine Endpoints (`/podium` Peer Hub):** Click **Endpoints** in the sidebar footer to pair additional machines running Agent Maestro (via Public VS Code Dev Tunnels, Tailscale/LAN, or SSH port forwarding) using each remote host's Admin API Key (stored strictly in VS Code `SecretStorage`, never browser storage). Paired machines merge seamlessly into one unified sidebar with a compact machine filter strip, per-session machine badges, isolated offline banners, cross-OS Target Machine selection in **New chat**, remote machine tabs in **Environment Doctor**, and zero background idle overhead when no Podium browser tab or unmuted Web Push device is active. Use **Agent Maestro: Regenerate Podium Node ID** from the Command Palette if you clone a VM or profile.
  - Podium retries interrupted live updates automatically. A brief interruption shows a pulsing amber dot. Repeated stream timeouts show **Live updates paused** until the stream reopens. Open **Endpoints** for the technical error. Authentication or machine verification failures appear immediately. **Test** checks that the saved machine is reachable and retries a pending live connection immediately. Its status changes to **Connected** when the live stream opens. If the stream is still active after a temporary read failure, a successful verified list refresh restores the status.
- **Remote Notifications & Mobile PWA:** Click the bell icon in the sidebar footer to enable zero-account standard **Web Push** alerts (encrypted with RFC 8291 `aes128gcm` and RFC 8292 ES256 VAPID using built-in Node crypto — no third-party push SaaS account required) or install Podium to your phone's Home Screen as a PWA. Notifications default to **Approvals / input needed** and **Errors** (with **Reply finished** opt-in) and always display strictly redacted lock-screen text (agent name + event type only — never commands, paths, prompts, or session titles). Enabling Web Push on a Portal host aggregates alerts for both local sessions and all paired remote endpoints even when all browser tabs are closed (with zero background overhead when no device is enrolled). Note:
  - **Admin API Key required over remote tunnels:** Remote push enrollment requires an **Admin API Key** (`Agent Maestro: Set Admin API Key`) when accessed outside loopback.
  - **Reload Podium.** After updating the extension, open **Environment Doctor** to see the version and build of the loaded page. **Reload Podium** refreshes this tab or installed app and clears unsent drafts. **Re-check** only runs diagnostics for the selected machine.
  - **iOS Home Screen PWA:** On iOS/iPadOS 16.4+, tap Safari's **Share → Add to Home Screen** and open Podium from the Home Screen icon before enabling push; iOS standalone apps use a separate cookie jar from Safari, so sign in once inside the Home Screen app.
  - **Dev Tunnel URL changes:** Because Web Push subscriptions are bound to a browser origin, changing your Dev Tunnel URL requires opening the new URL and clicking **Enable** once in the Notifications dialog.
  - **Corporate HTTP proxies & local Away Mode:** Outbound push delivery dials verified public push gateway IPs directly (bypassing `HTTPS_PROXY` to enforce strict DNS-pinned SSRF protection). When **Away Mode** is enabled for local external Claude Code hooks, a recently verified push-enrolled device keeps Away Mode active even after closing the browser tab; local Claude Away Mode remains scoped to the local host. Use **Agent Maestro: Clear Podium Push Subscriptions** from the Command Palette to revoke all enrolled devices on the current port.

### Copilot external replies

1. Open Podium directly on the machine running Copilot. In **Environment Doctor → GitHub Copilot**, choose **Install**. A user extension is written to `extensions/agent-maestro/extension.mjs` under the configured Copilot home (normally `~/.copilot`). Desktop and CLI can use the same installation if they share that home.
2. Allow the extension in the original client. In CLI, enable experimental features if needed with `/settings experimental on`. This setting persists. Reopen the session if needed. Wait for a local turn to finish so the connector observes idle. The packaged connector has been tested end to end on macOS with both Copilot CLI and GitHub Copilot Desktop.
3. Select the conversation in Podium. An eligible idle session shows an enabled reply field. **Repair** reinstalls the managed files and rotates the local credential. **Uninstall** revokes the credential and removes AM’s connector files. Copilot preferences and prior approvals stay under your control.

Remote external replies require Admin authentication even through a private tunnel. For paired machines, configure the target AM's Admin API Key. A remote Doctor view cannot install or remove files. [Delivery details and tested clients](docs/2026-12-14-podium-external-session-reply-design.md)

### Opt-in Claude Code Remote Approvals & Away Mode

Proxy-only users are completely unaffected on upgrade — Agent Maestro never edits Claude `hooks` automatically and adds no extra VS Code status bar or Command Palette items.

To approve blocked permission prompts or `AskUserQuestion` dialogs from already-running external Claude CLI or Desktop sessions while away from your desk:

1. In `/podium`, open any busy external Claude session and click **Enable remote approvals** in the banner above the composer, then click **Enable Remote Approvals** in the dialog.
   - Agent Maestro stores a dedicated random hook secret in VS Code `SecretStorage` (isolated from your Admin API Key) and atomically merges a loopback `PermissionRequest` HTTP hook into `<claudeHome>/settings.json` (`0o600` on POSIX, preserving all other settings and hooks; symlinked or cross-OS WSL-mounted settings files are refused safely).
   - Start a new Claude Code session (or restart existing sessions) so Claude loads the hook.
2. Toggle **Away: On** in `/podium` when stepping away from your desk:
   - **Away Mode OFF** (the default), or whenever **no Podium browser tab or recently verified Web Push device is active**, external Claude hooks receive an immediate `200 {}` pass-through so desktop terminal/Desktop prompts behave identically to having no hook installed.
   - **Away Mode ON with Podium connected (or a verified push responder active)** surfaces external Claude tool approvals and `AskUserQuestion` cards directly in `/podium` (with `Attached` badge). If you return to your desk and answer locally in Claude, Podium automatically clears the card once the tool result or turn completion lands in the transcript.
3. Click the settings icon next to **Away** → **Remove Hook** at any time to cleanly remove the hook entry from `<claudeHome>/settings.json`, delete the secret from `SecretStorage`, and reset Away Mode to OFF.

## Access and Authentication

Only direct loopback requests can use AM without credentials. Remote Podium requires the host’s Admin API Key before it loads history, subscribes to events, starts a new chat or sends a reply. A tunnel sign-in alone does not grant access to AM. VS Code SecretStorage holds two optional keys.

- **Agent Maestro: Set LLM API Key** grants only the LLM routes. Choose **Generate a random key** (copied to the clipboard and not shown again), enter one manually, or clear it.
- **Agent Maestro: Set Admin API Key** grants every route, including `/api/v1` (files, workspace, model discovery). Choose **Generate a random key** (copied to the clipboard and not shown again), enter one manually (at least 16 printable ASCII characters, no spaces), or clear it.

Generated placeholder client keys do not configure the server keys. Use separate values; AM warns if both keys are identical. The Antigravity and Grok Build configurators refuse to write a model credential that matches the Admin key.

| Configured keys | Local model API  | Remote model API | Local Podium and control API | Remote Podium and control API |
| --------------- | ---------------- | ---------------- | ---------------------------- | ----------------------------- |
| None            | No key           | Blocked          | No key                       | Set Admin key on host         |
| LLM only        | LLM key          | LLM key          | No key                       | Set Admin key on host         |
| Admin only      | No key           | Admin key        | Admin login                  | Admin login                   |
| Both            | LLM or Admin key | LLM or Admin key | Admin login                  | Admin login                   |

**Upgrading to v3.** Setting an Admin key alone now leaves direct local model clients working with their existing configuration. Set an LLM key to require credentials for local inference. An LLM key alone now leaves local Podium and control APIs open to local processes. Set an Admin key to protect workspace access. Remote Podium requires Admin authentication even on a private tunnel. Remote model access needs a key. Use an LLM key for remote model clients and keep the Admin key out of their configuration.

`GET /health` is always public. Send the key with:

| Route prefix                 | Header                                              |
| ---------------------------- | --------------------------------------------------- |
| `/api/anthropic/*`           | `x-api-key: <key>`                                  |
| `/api/openai/*`              | `Authorization: Bearer <key>`                       |
| `/api/gemini/*`              | `x-goog-api-key: <key>`                             |
| `/api/v1/*`, `/openapi.json` | `Authorization: Bearer <key>` or `x-api-key: <key>` |

If a stored key cannot be read at startup, the routes it protects return 503 until you set it again; AM never falls back to open access.

See [complete request examples](docs/llm-compatibility.md#request-examples).

### Claude Code with Authentication Enabled

Set `ANTHROPIC_API_KEY` in the chosen settings file's `env` section and remove `ANTHROPIC_AUTH_TOKEN` there and from the launching environment. AM requires `x-api-key`; the configurator's `ANTHROPIC_AUTH_TOKEN` sends a bearer header instead. Keep `ANTHROPIC_BASE_URL` pointing to AM. Rerunning the configurator can reintroduce the token setting, so recheck these fields afterward. See Claude Code's [gateway authentication guidance](https://code.claude.com/docs/en/llm-gateway-rollout).

### Remote Access

AM listens on all interfaces. Set an Admin API Key on each remote host. Remote model requests must present a valid API key. Use a separate LLM API Key for model clients. The login screen, its assets, authentication endpoints and `/health` remain reachable before login.

AM checks the connection address, Host and forwarding information to identify direct loopback traffic. Requests carrying an Origin must also be same-origin to qualify. A browser app on another port requires credentials even if its origin is on the CORS allowlist. Transparent TCP forwarding (including SSH local port forwarding) can make remote clients indistinguishable from local processes. Set **both** keys before using it. An Admin key alone leaves local inference open.

To reach AM from another machine with VS Code port forwarding, forward port `23333` and keep the Ports-panel protocol at **HTTP**: AM serves plain HTTP and the tunnel supplies HTTPS. A private tunnel adds its own login before AM sign-in. A public tunnel lets anyone reach the login page. For LAN browser access, also configure the exact origin described below.

### Browser Origins

Requests that carry an `Origin` header (browsers) are rejected with 403 unless the origin is same-origin on a trusted local/tunnel host (`localhost`, `127.0.0.1`, `[::1]`, or HTTPS `*.devtunnels.ms` / `*.github.dev`) or listed in `agent-maestro.proxyServerCorsOrigins`. To protect against DNS rebinding, `/api/v1/*` and `/podium*` also validate the `Host` (and `X-Forwarded-Host`) header even when `Origin` is absent, while LLM proxy routes and `/health` remain unaffected for CLIs and SDKs. If you open `/podium` or call `/api/v1/*` over a LAN IP (such as `http://192.168.x.x:23333`), add that exact origin (`scheme://host[:port]`) to `agent-maestro.proxyServerCorsOrigins`. Changes apply without a restart. `*` allows any origin; combine it with keys, because AM logs a warning when `*` is used without any key. Origin and Host checks stop drive-by web pages and DNS rebinding, but are not a substitute for setting an Admin API Key when exposing the port beyond localhost.

## API and Commands

The default HTTP origin is `http://127.0.0.1:23333`. Inspect the running instance's [`/openapi.json`](http://127.0.0.1:23333/openapi.json) for routes and schemas; use the compatibility guides for supported protocol behavior and limits.

| Interface               | Paths                                                                                                                      | Reference                                                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Anthropic               | `/api/anthropic/v1/messages`, `/api/anthropic/v1/messages/count_tokens`, `/api/anthropic/v1/models`                        | [LLM compatibility](docs/llm-compatibility.md#endpoints)                                                                 |
| OpenAI                  | `/api/openai/v1/models`, `/api/openai/v1/models/{model_id}`, `/api/openai/v1/chat/completions`, `/api/openai/v1/responses` | [LLM compatibility](docs/llm-compatibility.md#endpoints), [Responses compatibility](docs/openai-responses-api-design.md) |
| Gemini                  | `/api/gemini/v1beta/models/{model}:generateContent`, `:streamGenerateContent`, `:countTokens`                              | [LLM compatibility](docs/llm-compatibility.md#endpoints)                                                                 |
| Codex standalone search | `/api/openai/v1/alpha/search`                                                                                              | [Search compatibility](docs/llm-compatibility.md#web-search)                                                             |
| Files and workspace     | `/api/v1/fs/read`, `/api/v1/fs/write`, `/api/v1/workspace/*`, `/api/v1/info`                                               | Running OpenAPI document                                                                                                 |
| Model discovery         | `/api/v1/lm/chatModels`, `/api/v1/lm/tools`                                                                                | Running OpenAPI document                                                                                                 |

Use these Command Palette actions to manage the extension:

- **Agent Maestro: Start API Server**, **Stop API Server**, **Restart API Server**, **Get API Server Status**.
- **Agent Maestro: Set LLM API Key** and **Set Admin API Key** to configure server authentication; see [Access and Authentication](#access-and-authentication).
- **Agent Maestro: Regenerate Podium Node ID** to rotate this machine's Podium peer identity (useful after cloning a VM or VS Code profile).
- **Agent Maestro: Set Exa API Key** to configure or clear an optional search-provider key.
- **Agent Maestro: Configure Copilot Prompt Cache** to choose **Implicit** (`false`, recommended for AM) or **Explicit** (`true`, uses prompt cache breakpoints). Startup cache warnings use a modal dialog; settings change only after confirmation. Successfully applying implicit mode resets the reminder, so a later mode change can trigger a new warning.

## Troubleshooting and Diagnostics

| Symptom                                       | First check                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Connection refused                            | Keep the VS Code window open; check **Get API Server Status** and the client's configured port.                          |
| No models in the setup picker                 | Check Copilot sign-in, model access, and model-discovery messages in AM Output.                                          |
| HTTP 401                                      | Match the server key and provider-specific header; see the Claude Code authentication note above.                        |
| HTTP 403 from a remote model client           | Set an LLM API Key on the host and use the correct provider header on the client.                                        |
| HTTP 403 from a browser app                   | Check the allowed origin and AM credentials. CORS permission alone cannot grant API access.                              |
| HTTP 403 on `/api/v1`                         | For remote access, set an Admin key on the host, then sign in or send the key.                                           |
| Client answers but AM has no matching request | Start a new client session and inspect its active provider/base URL and project/environment overrides.                   |
| GPT requests always show `cache_read: 0`      | Run **Configure Copilot Prompt Cache** and choose **Implicit** (`false`, recommended for AM); see the explanation below. |

Start with the **Agent Maestro** Output channel. Supported LLM request failures also append diagnostics to a timestamped `*-debug.log` in the first workspace folder when file logging succeeds; the error response includes the path when available.

**GPT-5.6 / GPT-6 cache misses:** Copilot experiments can enable explicit prompt caching even if you have never configured it. AM's LM API requests do not carry the required cache breakpoints, so supported models can repeatedly report `cache_read: 0` despite sharing a long prefix after warm-up, increasing token costs.

In **the VS Code window running AM**, open the Command Palette (`Ctrl+Shift+P` on Windows/Linux, `Cmd+Shift+P` on macOS), run **Agent Maestro: Configure Copilot Prompt Cache**, and choose **Implicit** (`false`, recommended for AM), the first option. This saves User settings and clears the current Workspace override after confirmation. It also affects native Copilot Chat and other windows using those User settings; other workspaces' overrides remain unchanged. New requests use the updated mode without a reload. See [GPT prompt cache](docs/copilot-gpt-prompt-cache.md) for details and other causes of zero cache hits.

**Review every log before sharing it.** Known Anthropic message fields are redacted in diagnostic files, but system prompts, tool definitions, unknown fields, and error details can remain. Raw OpenAI/Gemini request bodies are not redacted. Debug-level Output logs are a separate channel and can contain request or response content. See the [logging scope](docs/llm-compatibility.md#diagnostic-logs).

## Development and Further Reading

- [Documentation index](docs/README.md): current guides, runbooks, and dated design records.
- [Testing guide](docs/testing.md) and [contributor instructions](AGENTS.md).
- [Changelog](CHANGELOG.md), including migration details for older versions.

### Migrating from Roo, Cline, or MCP Task Orchestration

Version 3 removes the Roo and Cline task APIs and the MCP task server. The model proxy and client setup commands remain available. Review the [access changes](#access-and-authentication) before upgrading a remote client.

- Remove the **Agent Maestro** entry (`http://localhost:23334/mcp`) from Roo Code or Kilo Code if you used **Install MCP Configuration**. For scripted tasks use the client's own CLI.
- Remove obsolete `agent-maestro.mcpServerPort`, `agent-maestro.mcpServerCorsOrigins`, `agent-maestro.rooVariantIdentifiers` and `agent-maestro.defaultRooIdentifier` entries from user and workspace settings. Remove `AGENT_MAESTRO_MCP_PORT` from your launch environment if set.

Potential future work includes code-server deployment support. Roadmap items are not supported interfaces.

[Report a bug or request a feature](https://github.com/Joouis/agent-maestro/issues).

## License

[MIT](LICENSE).
