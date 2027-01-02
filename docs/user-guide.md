# Agent Maestro user guide

[Back to the quick start](../README.md#quick-start) · [Upgrading from v2](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration)

Use the Agent Maestro (AM) client setup commands to route requests through GitHub Copilot in VS Code. If you already have a working model provider and want to follow sessions from another screen, go straight to [Podium](#podium-remote-companion-ui).

- [Client configuration and first response](#2-configure-your-client)
- [Web search](#web-search) · [Models and context windows](#models-and-context-windows) · [Extension settings](#configuration)
- [Using Podium](#podium-remote-companion-ui) · [External replies](#reply-to-an-open-session) · [Connecting another machine](#connect-another-machine)
- [API keys](#access-and-authentication) · [Phone setup](#remote-access) · [API and commands](#api-and-commands) · [Troubleshooting](#troubleshooting-and-diagnostics)

## Quick Start

### Prerequisites for the model proxy

- VS Code **1.142.0 or newer**, with GitHub Copilot signed in and eligible models available. The LLM proxy currently selects models from the `copilot` vendor.
- Install the client you want to use: Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity CLI, or Grok Build. Installing a client alone does not provide proxy models.

Responses reasoning replay has been verified with VS Code **1.142.0 / Copilot 0.70.0**. Availability still depends on the host runtime and provider, so Agent Maestro checks the capability at runtime.

### 1. Install and Start the Proxy

Install [Agent Maestro from VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro) or [Open VSX](https://open-vsx.org/extension/Joouis/agent-maestro).

Open your project in VS Code and keep that window running while using the client. The API server starts when Agent Maestro activates, normally at `http://127.0.0.1:23333`.

Run **Agent Maestro: Get API Server Status** from the Command Palette to confirm the server and active port. If it is stopped, run **Agent Maestro: Start API Server**.

### 2. Configure Your Client

Choose your client in the VS Code Command Palette. The table shows what each command writes.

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

Antigravity CLI reads its API key and base URL only from environment variables, not from a config file. The configurator sets `modelProvider` to `gemini` in its settings, then persists `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL` for your user account. Before writing, it lists everything it will change and asks for confirmation.

- **Windows:** user environment variables via `setx`.
- **macOS:** a `com.agent-maestro.env` LaunchAgent, which macOS reports as a new login item, plus the shell files below.
- **macOS and Linux shells:** an Agent Maestro section (between `# >>> agent-maestro >>>` markers) in shell files that already exist (`~/.bashrc`, the bash login file, `~/.profile`, zsh, nushell `env.nu`, PowerShell profiles), and `agent-maestro.fish` in an existing fish `conf.d`. Agent Maestro never creates shell profiles; if none exist, it shows lines to add yourself.

Open a new terminal before running `agy`. If you have set an Agent Maestro LLM API Key, the configurator writes it, since agy needs it to authenticate; otherwise it writes a placeholder. With only an Admin API Key, local agy keeps using a placeholder. If both keys are identical, choose a separate LLM API Key first. Setup replaces existing `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL` values. On macOS and Linux, saving a real key restricts the listed shell profiles to the owner. Removing the variables leaves those permissions in place. If a shell profile or its parent directory is a symbolic link, setup stops before writing the key. Use a regular file in a private, unlinked directory and run Configure again. For `XDG_CONFIG_HOME` or `ZDOTDIR` outside your home directory, use the physical path.

Gemini CLI and Google GenAI SDKs read the same variables, and environment variables take precedence over Gemini CLI `.env` files; the confirmation warns when a `.env` setting would be overridden. If you change the API server port, run the command again. Run **Agent Maestro: Remove Antigravity CLI Environment** to undo. It removes the user-level variables only if Agent Maestro set them, and leaves `settings.json` unchanged. Restart VS Code and open terminals afterward, since running processes keep the old values.

#### Claude Code auto mode

Claude Code offers an optional model for its client-side auto mode classifier (`CLAUDE_CODE_AUTO_MODE_MODEL`, Claude Code 2.1.301+). Choose **Skip** to let Claude Code use its default.

The configurator also sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`. Agent Maestro cannot forward the server-side auto mode classifier's `anthropic-beta` header and `safeguards` field, so Claude Code keeps classifier requests on the client. Those requests are billed as usual, and the "auto mode classifier billing" notice does not appear. See [Auto mode classifier request charges](https://code.claude.com/docs/en/auto-mode-classifier-billing).

#### Client authentication

The Codex and Claude Code setup commands target the default personal paths in the table above. If you use a custom `CODEX_HOME` or `CLAUDE_CONFIG_DIR`, review the destination before continuing. Podium home overrides do not redirect these commands.

Run the client’s Configure command after setting, changing, or clearing the **LLM API Key**. AM only updates client settings when you run the command. For user settings, a single confirmation covers the configuration update and any replacement of credentials. It identifies the destination before saving the key in plain text. Cancel to leave the configuration unchanged.

| Client          | LLM key destination                                                 |
| --------------- | ------------------------------------------------------------------- |
| Claude Code     | `env.ANTHROPIC_API_KEY` in user settings                            |
| Claude Desktop  | `inferenceGatewayApiKey` sent in the `x-api-key` header             |
| Codex           | `experimental_bearer_token` under `[model_providers.agent-maestro]` |
| Gemini CLI      | `GEMINI_API_KEY` in `~/.gemini/.env`                                |
| Antigravity CLI | `GEMINI_API_KEY` in the user environment                            |
| Grok Build      | `api_key` under `[model.agent-maestro]`                             |

**User Settings** appears first for Claude Code and Gemini CLI. **Project Settings** never copies the AM key into the workspace. If authentication is enabled, provide `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` privately in the launching environment. Check for conflicting settings in the project. Before saving a key, AM checks the resolved personal directory against all open workspaces, including subprojects and the workspace root. If the directory is linked, check the resolved location in the confirmation and cancel if it is shared or synced. If your home directory is open as a workspace, open another folder and run Configure again. Otherwise, keep the personal settings directory outside the workspace.

After you clear the key, running Configure again removes or replaces the matching key previously saved by AM. If you switch profiles using a symbolic link, switch back to the original profile to clear its key. If Gemini setup reports duplicate or multiline assignments, keep each setting on its own line and remove duplicates before retrying. Antigravity CLI replaces its user environment value with a placeholder. Restart your client after setup. With only an Admin key, direct local model requests need no key.

### 3. Get Your First Response

Start a fresh client session so it loads the new configuration. For CLI clients, use a terminal in the configured project directory.

| Client          | Start after configuration                            |
| --------------- | ---------------------------------------------------- |
| Claude Code CLI | Run `claude`                                         |
| Codex CLI       | Run `codex`                                          |
| Gemini CLI      | Run `gemini`                                         |
| Antigravity CLI | Run `agy` in a new terminal                          |
| Grok Build      | Start a new `grok` session                           |
| Claude Desktop  | Fully quit and reopen the app, then start a new chat |

Try this short prompt.

```text
Reply with exactly AM_CONNECTED. Do not read files or use tools.
```

Look for the reply **and** the matching request in VS Code's **Output → Agent Maestro** channel. AM logs an incoming request with its resolved model and a completion with token usage; this confirms the client used the proxy rather than another configured provider. The prompt is a smoke check, not a guarantee of exact model output.

Once connected, try a normal task such as explaining a function in your project. Requests consume model quota, and any tool approvals remain part of the client workflow. If the check fails, see [troubleshooting](#troubleshooting-and-diagnostics). Direct API users can use the [complete request examples](llm-compatibility.md#request-examples).

## Web Search

Search is available when a supported client requests it. AM does not add search to every prompt.

| Client/API path    | How it is enabled                                                                        | What to expect                                                         |
| ------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Anthropic Messages | Client declares `web_search_20250305` and the model selects it                           | At most one search per request; final text with source links           |
| OpenAI Responses   | Client declares stable `web_search` and the model selects it                             | At most one search per request; hosted-search events and URL citations |
| Codex standalone   | **Configure Codex Settings** enables the experimental feature for supported CLI versions | Up to four search queries plus page `open` and `find` operations       |

After configuring a supported Codex release, try asking it to find a recent release announcement and cite its sources. An existing `web_search = "disabled"` setting is preserved; change it to `"live"` if you want to enable search.

Searches can use Exa's anonymous allowance, including domain, recency, country, and cache-only constraints on standalone search. No Exa API key is required; anonymous access remains subject to Exa's rate limits. Run **Agent Maestro: Set Exa API Key** to use your Exa account. Queries and retrieved page URLs are sent to Exa, whose usage limits and billing are separate from Copilot.

These paths have different contracts: Gemini has no hosted-search integration here, and not every native search option or Codex web command is supported. See [search compatibility and supported Codex versions](llm-compatibility.md#web-search).

## Models and Context Windows

Client configurators no longer write context-window or auto-compaction overrides, so new setups use each client's built-in defaults. Existing values in your client config files are left untouched when rerunning setup; if an earlier Agent Maestro version wrote them and you want the client's defaults, remove them manually:

- **Claude Code:** For the supported 1M tier, setup still adds the client-side `[1m]` marker to `ANTHROPIC_MODEL`. Existing `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` entries in `~/.claude/settings.json` or `.claude/settings.json` are preserved.
- **Codex:** Existing `model_context_window` values in `~/.codex/config.toml` are preserved.
- **Grok Build:** Existing `context_window` values under `[model."agent-maestro"]` are preserved. Grok Build keeps its own client web search; the command does not point that tool at the proxy.

AM prefers Copilot-provided usage metadata when available and estimates token counts otherwise. A local estimate can differ from provider usage; see [context-window handling](claude-code-context-window.md) for the exact configuration and limits.

Run **Agent Maestro: Select Fallback Model** to choose a model for requests whose model ID cannot be matched. Exact and fuzzy matches take priority. Selecting `auto` leaves automatic model selection in effect; unavailable models can fall back to another available Copilot model.

`GET /api/v1/lm/chatModels` lists models discovered by VS Code, including vendors that may not be proxy-eligible. The Output channel distinguishes eligible Copilot models.

## Configuration

The proxy port can be set per workspace. The remaining VS Code settings have application scope.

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

The configurator writes `GOOGLE_GEMINI_BASE_URL`, `GEMINI_MODEL`, and `GEMINI_TELEMETRY_ENABLED=false` to the chosen `.gemini/.env`. Only user settings receive the [AM LLM key](#client-authentication). It also sets `security.auth.selectedType` to `gemini-api-key` in the adjacent `settings.json`.

The configurator warns when a workspace `.gemini/.env` or `.env` file may override user settings. If Gemini still connects to an old endpoint, check that file and the launching environment as well as `.gemini/.env`.

## Podium (Remote Companion UI)

On the computer running AM, open `http://127.0.0.1:23333/podium` to watch, start and continue local Codex, Claude Code, GitHub Copilot and Antigravity sessions. Each agent can keep its existing model provider.

**For remote access**, run **Agent Maestro: Set Up Podium Anywhere** in the local VS Code window serving AM. The [Podium Setup](#remote-access) tab walks you through setting an Admin API Key and forwarding the port. Scan the QR code or choose **Copy link** to open Podium in a browser on a phone, tablet or computer. Sign in to AM even on a private tunnel. Podium uses an `HttpOnly` session cookie after sign-in.

[Find sessions](#find-a-session) · [Start a chat](#start-or-fork-a-chat) · [Reply and approve](#reply-to-an-open-session) · [Review history](#review-a-conversation) · [Connect machines](#connect-another-machine) · [Install and update](#install-podium-and-enable-notifications)

### Find a session

Podium opens in **Activity**. A green ring marks a running session. **Approval** and **Question** mark requests that need your attention. Use the magnifying glass to search. Open **All agents** to filter by agent or machine. Filters carry across views. Counts cover loaded sessions.

| View           | What appears                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Activity**   | Requests first, then new results, running work, pins and recent updates. **Next pending** moves between requests.                              |
| **All**        | Sessions across selected machines and agents, with pinned sessions first.                                                                      |
| **By project** | The same pins, followed by sessions grouped by machine and checkout root. Podium falls back to the workspace or working directory outside Git. |

- **Filters.** Podium hides automated runs (`sdk`, `sdk-cli`, and `exec` sources, including Antigravity CLI print-mode runs) by default and never places them in **New results**. Use **Automated runs** in the filter panel to include them across all four agents, views, pins and recent visits in this tab. Automated runs recorded only as CLI stay visible. Codex and Antigravity internal subagents stay out of the list regardless of this toggle.
- **Pins and recent visits.** Copy `~/.agent-maestro/podium.json` to move pins to a new host. **Recently visited** keeps three shortcuts in this tab.
- **Refresh.** On a phone, pull down from the top of the sessions list and release to refresh it. The refresh button works on all screens. Both keep your filters and drafts.
- **Selection.** A list refresh keeps the open conversation visible until its removal is confirmed. Forks and independent sessions with the same title stay separate. On a phone, the back gesture or header arrow returns to the list in one step.
- **Rename.** Open a supported Codex, Claude Code or Copilot CLI session and select its title. In a narrow window or on a phone, use the title at the top of the conversation. In the wide sidebar, hover over a row or move keyboard focus to it to reveal the pencil. Renaming updates the agent’s native metadata.

### Start or fork a chat

Choose **New chat** in the sidebar. If you have enabled peers, select a machine first. Then choose an agent and workspace. The AM host serving Podium remembers the last model and reasoning effort you chose for each agent in `~/.agent-maestro/podium.json`, alongside pinned sessions. New chats reuse compatible choices across browsers, ports and paired machines. With no saved choice, the agent supplies its default. Changing the model or effort in an existing session also updates the preference once the change succeeds.

An unsent first message stays in this tab when you visit another session. Choose **New chat** to return to the same form and check its destination.

When the workspace picker fills the screen, `Tab` and `Shift+Tab` stay inside it. Choose a folder or press `Escape` to return to **Workspace** without sending your prompt.

New chats start with safe permissions. Choosing a **High risk** mode lets the agent act without approval prompts when you send. Podium marks these modes with an amber icon and label in the toolbar and does not remember that choice for the next chat.

With `agent-maestro.allowOutsideWorkspaceAccess` off by default, the folder picker stays within open VS Code workspaces. A new session can also use an exact eligible recent project directory. The setting restricts remote workspace changes through `POST /api/v1/workspace/updateWorkspaceFolders`. Claude Code needs the directory to be trusted in the active Claude profile (`.claude.json`) or open in a trusted VS Code workspace.

- If the target machine becomes unavailable, select another machine. Podium keeps the draft when a machine is disabled or removed.
- If the connection drops during creation, check the list before retrying. An unchanged draft reuses its request ID so the same AM can recognize the retry for two minutes.
- Choose **Fork** in the conversation header to branch from eligible saved history, including a busy session. The original process keeps running. The fork carries over your draft, applies the same workspace and Claude trust checks, and resets elevated permissions.

### Reply to an open session

When Podium releases an idle Antigravity or Claude Code process, it keeps the model, reasoning effort and Plan mode for the next reply in that conversation. These choices last while the host stays open and the transcript remains unchanged. If another client continues the conversation, check the controls again before sending. If Antigravity cannot restore the selected model or effort, Podium stops before sending. Check the permission mode before retrying.

In both New Chat and replies, `Enter` starts a new line on touch-first devices. Tap the send button to submit. On desktops, `Enter` sends and `Shift+Enter` starts a new line. `Ctrl+Enter` or `Cmd+Enter` sends on either, including with a tablet keyboard. During input method composition, `Enter` confirms the composition. Unsent replies stay in this tab across session switches until reload or sign-out.

An idle session can still belong to another client. Look for **Work with** and the agent name when a reply is available. If Send is unavailable, check the [agent matrix](podium/drivers.md#capability-matrix) for the client holding the session. For [Codex on macOS](podium/drivers.md#codex-external-replies), check that **Doctor** can find the Codex CLI, even when using Desktop. See also [Copilot connector setup](#copilot-external-replies) and [Claude Code approvals](#opt-in-claude-code-remote-approvals--away-mode).

**Codex may still be working (last update 4m ago).** This notice means the transcript last changed four minutes ago and Podium has yet to see the turn finish. Podium rechecks automatically while the conversation is visible and connected.

If Podium cannot confirm that Codex is idle, check the original client and choose **Retry** to check again without sending your draft. If Codex is still working or already has a queued message, wait for it to finish. After a Desktop restart, late command results from earlier turns no longer prevent a reply when Codex confirms that the latest turn finished and the queue is empty.

**Sending and retrying.** Type in the full-width text area. Model, effort and permission controls share the bottom row with the action button in both New Chat and replies. You can draft an external Codex reply while recent history loads. After you send, a dashed message appears immediately. It pulses after acceptance and turns solid when the transcript catches up. The input stays blank and disabled while the button shows progress. During execution the button offers Stop where supported. Animations respect reduced motion. Screen readers announce acceptance for Codex and Copilot.

The receipt survives session switches in this tab. If the original client closes while the receipt is pending, use **Retry** when it appears. It refreshes the session without resending.

If the connection drops during an external reply, Podium checks for a receipt automatically. For Codex, it can also check the queue and recent messages. **Queued in Codex** means the message is waiting for pickup. While the reply is queued or delivery is uncertain, **Check again** only looks up the reply. A receipt from the host alone cannot confirm pickup. **Send again** may duplicate it. The check is available for the original, unedited draft in this tab.

A renewed offer for the same verified client and idle turn keeps your draft ready. If another client blocks an ordinary send, Podium keeps the draft. Once Podium verifies that you can reply in that client, choose **Send** once. Reconnecting never sends your draft. If an already verified client or turn changes, review the draft before sending. If the client cannot take a reply, close the session there and choose **Retry**, or use **Fork** to branch from eligible history.

**If the spinner stays on.** When opening a session, Podium reconnects once after 15 seconds without progress. If another 15 seconds pass without progress, choose **Retry**. Once the session is open, the refresh icon still appears after 30 seconds of stalled activity. These checks never resend a message. A send still waiting for its response has a separate timeout. If New Chat times out on a phone, go back to the session list and tap **New chat** to return to the same draft. Selecting another session discards only an empty form. If New Chat delivery is uncertain, check the session list before starting another chat.

**Steering Codex.** During a steerable turn, the round button shows **Stop** when the input is empty. Type a message to switch it to the send arrow. Sending adds the instruction to the current turn. Clear the text to bring back **Stop**. If the turn changes, review the draft before sending. Update the AM serving the conversation if an older endpoint cannot provide the active turn ID.

**Questions and approvals.** Podium shows [recorded prompts from all four agents](podium/drivers.md#recorded-interactions) and explicit approval decisions. For a live request, use its controls above the composer. If a Codex question has selectable options, choose an answer or type your own for each question, then submit. **Queue answer** sends it to the original Codex Desktop queue on macOS. The client may wait until the next turn to read it. For an immediate response to an external question, answer directly in Desktop. Use just one client to avoid duplicate replies. Past answers remain read-only.

**Codex goals.** A new `/goal` appears as a user message with the objective, including in Turns. Progress updates and automatic continuation instructions stay out of the transcript.

**Approvals on a phone.** Read each request in the conversation. Open **Session actions** in the header for turns, pending requests and supported fork actions. Commands wrap to fit and scroll after eight lines. The actions stay at the bottom. When the command or file details scroll out of view, tap **Review request** to see them again before deciding. **Allow for session** (or **Allow and remember** when the agent supplies the scope) is primary when available, alongside **Allow once** and **Decline**; use the composer **Stop** button to stop the turn. Check the scope before allowing future requests. The arrows switch between simultaneous requests.

**Questions.** Circles indicate a single choice. Checkboxes allow multiple answers. Type a custom answer when available. If the card says selecting an option sends your answer, tap once to send it. Otherwise, choose **Submit** after answering every required question (fields marked optional can be skipped as long as at least one answer is provided).

For Claude Code and GitHub Copilot sessions managed by Podium, answer live questions above the composer. Copilot requires a CLI version that supports ACP forms. Answer questions from an external Copilot session in the original client.

For an Antigravity session managed by Podium (showing **Work with Agy**), when the conversation ends with a single unanswered question, tap an option in **Agy asked** or enter your own answer. For a question with checkboxes, select the options you want and choose **Submit**. Your draft in the composer stays intact. Cards with several questions or from a closed/external session remain read-only; if another client still controls the session, answer there.

On a phone, open **Session actions** in the header to access the conversation tools. Podium restores unfinished non-secret answers after confirming the same host and pending request. Switching conversations in this tab keeps a submission in progress. If an answer or approval is still unconfirmed after 90 seconds, **Enable retry** makes the controls available again. Submitting another response may duplicate the first one. Password fields start empty when you return.

### Review a conversation

In the sample login session, open [the file beside the conversation](../website/public/demo/desktop.png) to see the line the agent changed. Then compare [the diff and sign-in diagram](../assets/demo/review.png) in the same thread.

- **Preview a file.** Tap a local link in an agent reply to read the current Markdown, static HTML, image or source file. On a phone, go Back to return to your message. On wider screens, read alongside the conversation. **Raw** shows the source. Standalone HTML can include inline CSS and embedded images up to a total of 4 MiB. Scripts stay off. When you connect directly to localhost on the session computer, Podium can preview supported files outside open folders without changing any settings. For remote connections and paired sessions, previews are limited by default to folders open in VS Code on the session computer. To preview files outside those folders, signed-in admins can choose **Review access**, check the computer and permissions, then select **Enable and retry**. Podium saves `agent-maestro.allowOutsideWorkspaceAccess` in that computer’s VS Code user settings and retries the preview. This also expands access for writes, New Chat and workspace changes. If **Review access** is unavailable, copy the setting ID and change it in VS Code on the session computer. [Preview limits](podium/experience.md#local-file-previews) still apply. Local server links offer a copy action without opening or forwarding a port.

- **Open a Codex visualization.** Choose [Interactive preview](podium/experience.md#codex-interactive-previews) in a final answer to open the current file in an isolated panel. Browsers that cannot confirm network isolation show a static preview or the HTML source. This works on paired computers without changing workspace access. Use **Raw** to inspect the HTML. Closing or refreshing the preview resets its controls.
- **History.** Podium opens the latest five turns, including work in progress. Recent messages and steps appear together, or in batches on slower connections. Scroll up near the top or choose **Load earlier messages** for ten earlier turns. Update paired hosts to limit the initial transfer. **Turns** jumps to a prompt or steps through prompts.
- **Reading position.** Scroll up to pause automatic following. **Scroll to latest** resumes it. Returning to a session in this tab restores the visible message and loads intervening turns, or follows the latest reply if you left at the bottom. Reloading clears saved positions.
- **Activity.** Follow progress in the conversation. A single tool opens directly. Expand a summary to see consecutive calls, including those still running. **Working…** covers gaps between updates and can share the same line with a call count. Progress messages separate groups. Failed calls and requests stay visible during execution. Tap a tool to see the full input, output or diff, including text shortened with an ellipsis. Use **Copy input** or **Copy output** to copy that block. The exit code, when available, appears at the bottom right of the output. Once Podium can confirm the result, the work closes under a single line such as **Worked for 2m 34s**, **Failed** or **Stopped**. The answer, any failure reason and file links stay visible. Opening a tool or reading earlier work keeps it open. If timing is missing, use **View activity**. Older records and sessions open in another client can lack completion evidence. Their work can stay open for manual review.
- **Files changed.** Expand the summary at the end of a turn to jump to recognized edits. Counts appear only for a single edit with reliable line statistics. File edits and fenced `diff` or `patch` blocks support **Diff / Raw**, collapsing large patches and copying.
- **Diagrams.** Mermaid renders offline on demand in light and dark themes. Use **Source / Diagram** or open the zoomable preview. See [how Podium renders diffs and diagrams](podium/experience.md#diffs-and-diagrams).

### Connect another machine

Podium supports managing multiple Agent Maestro hosts out of the box. With no remote endpoints paired, the sidebar stays uncluttered (no machine filter strip, no session machine badges, and zero background peer connections).

The computer serving Podium (the **Primary**) needs network reachability to each remote host over **Private VS Code Dev Tunnels**, a LAN, or Tailscale. Before using SSH port forwarding, [set both the Admin and LLM keys](#access-and-authentication) on the remote host because forwarded requests can appear local.

Open **Endpoints** in the sidebar footer and pair each remote Agent Maestro using its Admin API Key. See the [multi-endpoint reference](podium/endpoints.md) for full architecture, mixed-version compatibility, and security details.

**Private VS Code Dev Tunnels.** Keep the forwarded port **Private**. Pairing uses VS Code's built-in GitHub sign-in on the computer serving Podium. No separate Dev Tunnels CLI installation is required.

1. On the remote machine, set an AM Admin API Key and forward port `23333` (Private) in VS Code **Ports**.
2. On the computer serving Podium (with a local Admin API Key configured and signed in to the same GitHub account in VS Code), open **Endpoints → Add Endpoint** and choose **Discover from VS Code account**, tap **Scan QR** on a phone to scan the **Podium Setup** QR code, or paste the forwarded address / Podium link. Enter the remote Admin API Key, then choose **Test Connection** and **Save**. Private access is authorized automatically.
3. If the forwarded Dev Tunnel URL rotates later for the same machine, open **Edit**, pick or paste the new URL, and leave the remote Admin API Key blank to reuse the saved key after pre-auth identity verification.
4. If VS Code on the primary needs one-time GitHub consent or re-authentication, click **Allow GitHub Access** (or **Re-authenticate GitHub**) in the VS Code notification on the window serving Podium—or run **Agent Maestro: Connect Private Dev Tunnel** there (including in WSL / Remote VS Code windows, or when the primary is keyless on loopback) to sign in once or pre-authorize a single URL for ten minutes.

The host requests a connect credential for the selected port. Background renewal uses silent VS Code authentication. **Agent Maestro: Disconnect Private Dev Tunnel** retires the local grant and keeps forwarding, VS Code sign-in and the remote Admin API Key intact; use **Reconnect** in **Endpoints** (or re-authorize in Edit) to restore private tunnel access explicitly. See [troubleshooting and verification](podium/endpoints.md#private-dev-tunnels).

AM stores keys in VS Code `SecretStorage`. Paired sessions share the sidebar. Choose a machine in **New chat**, **Doctor**, or **Claude Remote Approvals**. After cloning a VM or profile, run **Agent Maestro: Regenerate Podium Node ID** on the clone.

**Switching Primary.** To move your fleet to another computer with encrypted remote keys for Private Dev Tunnels (without ever exposing keys over HTTP), run **Agent Maestro: Export Podium Fleet Bundle** in VS Code on the old Primary and **Agent Maestro: Import Podium Fleet Bundle** on the new Primary. For a keyless topology transfer from the browser, signed-in admins can use **Export** / **Import** in **Endpoints** (metadata only; enter remote Admin API Keys after import). After switching Primary, re-enable Web Push notifications on the new Primary origin and remove old device registrations on the previous Primary.

A pulsing amber dot means live updates are reconnecting. Sleeping or temporarily offline machines (including saved Private Dev Tunnels whose laptop entered sleep) stay quiet in the sidebar—marked with a muted dot in the machine switcher and an online count (such as `1/2`) on **Endpoints**—while retrying automatically in the background and waking when you return to Podium or click **Refresh** / **Retry**. When opening a session from an offline machine, Podium shows that only the session list is cached offline and live messages cannot be loaded right now. Authentication, tunnel sign-in, protocol incompatibility, and machine verification failures still show a top sidebar alert immediately so you can open **Endpoints** and fix them.

### Install Podium and enable notifications

On iOS or iPadOS 16.4+, open Podium in Safari and finish any private tunnel sign-in before choosing **Share → Add to Home Screen**. The page includes the Home Screen icon so saving it needs no separate icon request through the tunnel. Open the installed app and sign in there before enabling push. It has a separate cookie store. Remote enrollment requires the host's Admin API Key.

- **Notifications.** Use the sidebar bell to enable Web Push for this device. Approvals, questions, session errors, and **Reply finished** are all on by default; **Reply finished** can be toggled off per device while approvals, questions, and errors stay active whenever the device is unmuted. Subagent and programmatic (`exec`/`sdk`/`sdk-cli`) sessions are filtered out of notifications. Lock-screen text shows only the agent and event type. The host aggregates alerts from local and paired sessions even with all tabs closed. Without an enrolled device, push adds no background watchers. No separate push service account is needed.
- **Updates.** Podium checks the host when it connects or reconnects, returns to the foreground, or you refresh the session list or open **Doctor**. A failed check retries once after five seconds while the page is visible. A blue up-arrow on **Doctor** means the host is serving a different Podium build, including after a rollback. Choose **Update** to reload the current page. This clears unsent drafts and local delivery status in this tab. The refresh icon inside Doctor only reruns diagnostics for the selected machine.
- **Tunnel changes.** If the public URL changes, open the new address and choose **Enable** again. Push subscriptions belong to the original web origin.
- **Delivery.** Push uses direct connections to verified gateways, bypassing `HTTPS_PROXY`. Use **Agent Maestro: Clear Podium Push Subscriptions** to revoke every subscription on the current port. See the [Web Push design](podium/notifications.md) for transport details.

### Copilot external replies

1. Open Podium on the machine running Copilot (or on an Admin-protected Primary paired with it). In **Doctor → GitHub Copilot**, choose **Install**. A user extension is written to `extensions/agent-maestro/extension.mjs` under the configured Copilot home (normally `~/.copilot`) on the target machine. Desktop and CLI can use the same installation if they share that home.
2. Allow the extension in the original client. In CLI, enable experimental features if needed with `/settings experimental on`. This setting persists. Reopen the session if needed. Wait for a local turn to finish so the connector observes idle. The packaged connector has been tested end to end on macOS with both Copilot CLI and GitHub Copilot Desktop.
3. Select the conversation in Podium. An eligible idle session shows an enabled reply field. **Repair** reinstalls the managed files and rotates the local credential. **Uninstall** revokes the credential and removes AM’s connector files. Copilot preferences and prior approvals stay under your control.

Remote external replies require Admin authentication even through a private tunnel. For paired machines, configure the target AM's Admin API Key. When signed in to an Admin-protected Primary, **Doctor → GitHub Copilot** can also install, repair, or uninstall the connector on the Primary (including over a Dev Tunnel) and on online paired peers running an updated Agent Maestro (`remote_copilot_connector`). [Delivery details and tested clients](podium/drivers.md#evidence-and-limits)

### Opt-in Claude Code Remote Approvals & Away Mode

Enable this integration only if you want to approve Claude requests from Podium. Agent Maestro leaves Claude hooks untouched until you opt in.

To approve blocked permission prompts or `AskUserQuestion` dialogs from already-running external Claude CLI or Desktop sessions while away from your desk:

1. In `/podium`, open any busy external Claude session and click **Enable remote approvals** in the banner above the composer, then click **Enable Remote Approvals** in the dialog.
   - Agent Maestro stores a dedicated random hook secret in VS Code `SecretStorage` (isolated from your Admin API Key) and atomically merges a loopback `PermissionRequest` HTTP hook into `<claudeHome>/settings.json` (`0o600` on POSIX, preserving all other settings and hooks; symlinked or cross-OS WSL-mounted settings files are refused safely).
   - Start a new Claude Code session (or restart existing sessions) so Claude loads the hook.
2. Toggle **Away: On** in `/podium` on the host running Claude (or on an Admin-protected Primary with paired machines to enable **Fleet Away Mode** across Local and all online peers, with non-disruptive peer responder signaling so remote approvals route through the Primary without restarting streams). To keep approvals available with all tabs closed, keep an unmuted push device registered with the Primary. Choose **Send test**, check that the push gateway accepted the test, and confirm the phone displayed it. See [what keeps Away Mode active](podium/notifications.md#presence-and-away-mode).
   - **Away Mode OFF** (the default), or whenever **no Podium browser tab or recently verified Web Push device is active**, external Claude hooks receive an immediate `200 {}` pass-through so desktop terminal/Desktop prompts behave identically to having no hook installed.
   - **Away Mode ON with Podium connected (or a verified push responder active)** surfaces external Claude tool approvals and `AskUserQuestion` cards directly in `/podium` (with `Attached` badge). If you return to your desk and answer locally in Claude, Podium automatically clears the card once the tool result or turn completion lands in the transcript.
3. Click the settings icon next to **Away** → **Remove Hook** at any time to cleanly remove the hook entry from `<claudeHome>/settings.json`, delete the secret from `SecretStorage`, and reset Away Mode to OFF.

## Access and Authentication

AM classifies requests by the connection it receives. For requests classified as remote, Podium requires the host’s Admin API Key to load history, subscribe to events, start a chat or send a reply. **Set both keys before using SSH local forwarding or another transparent TCP tunnel.** [These connections can appear local to AM](#remote-access).

VS Code SecretStorage holds two optional keys.

- **Agent Maestro: Set LLM API Key** grants only the LLM routes. Choose **Generate a random key** (copied to the clipboard and not shown again), enter one manually, or clear it.
- **Agent Maestro: Set Admin API Key** grants every route, including `/api/v1` (files, workspace, model discovery). Choose **Generate a random key** (copied to the clipboard and not shown again), enter one manually (at least 16 printable ASCII characters, no spaces), or clear it.

Generated placeholder client keys do not configure the server keys. Use separate values; AM warns if both keys are identical. Client setup refuses to copy an LLM key that matches the Admin key.

| Configured keys | Local model API  | Remote model API | Local Podium and control API | Remote Podium and control API |
| --------------- | ---------------- | ---------------- | ---------------------------- | ----------------------------- |
| None            | No key           | Blocked          | No key                       | Set Admin key on host         |
| LLM only        | LLM key          | LLM key          | No key                       | Set Admin key on host         |
| Admin only      | No key           | Admin key        | Admin login                  | Admin login                   |
| Both            | LLM or Admin key | LLM or Admin key | Admin login                  | Admin login                   |

**Upgrading to v3.** Setting an Admin key alone now leaves direct local model clients working with their existing configuration. Set an LLM key to require credentials for local inference. An LLM key alone now leaves local Podium and control APIs open to local processes. Set an Admin key to protect workspace access. Podium Anywhere requires Admin authentication even on a private VS Code tunnel. Remote model access needs a key. Use an LLM key for remote model clients and keep the Admin key out of their configuration.

`GET /health` is always public. Use the header for your route.

| Route prefix                 | Header                                              |
| ---------------------------- | --------------------------------------------------- |
| `/api/anthropic/*`           | `x-api-key: <key>`                                  |
| `/api/openai/*`              | `Authorization: Bearer <key>`                       |
| `/api/gemini/*`              | `x-goog-api-key: <key>`                             |
| `/api/v1/*`, `/openapi.json` | `Authorization: Bearer <key>` or `x-api-key: <key>` |

If a stored key cannot be read at startup, the routes it protects return 503 until you set it again; AM never falls back to open access.

See [complete request examples](llm-compatibility.md#request-examples).

### Claude Code with Authentication Enabled

Choose **User Settings** to save the LLM key in `~/.claude/settings.json`. This replaces `ANTHROPIC_AUTH_TOKEN` with `ANTHROPIC_API_KEY` so Claude Code sends the `x-api-key` header. For **Project Settings**, provide the key privately at launch. Remove any conflicting `ANTHROPIC_AUTH_TOKEN` from the launching environment or project settings. See [Claude Code settings scopes](https://code.claude.com/docs/en/settings) and [gateway authentication](https://code.claude.com/docs/en/llm-gateway-rollout).

### Remote Access

AM listens on all interfaces. Set an Admin API Key on each remote host. Remote model requests must present a valid API key. Use a separate LLM API Key for model clients. The login screen, its assets, authentication endpoints and `/health` remain reachable before login.

AM checks the connection address, Host and forwarding information to identify direct loopback traffic. Requests carrying an Origin must also be same-origin to qualify. A browser app on another port requires credentials even if its origin is on the CORS allowlist. Transparent TCP forwarding (including SSH local port forwarding) can make remote clients indistinguishable from local processes. Set **both** keys before using it. An Admin key alone leaves local inference open.

Select **Podium Anywhere** in the server startup notification or run **Agent Maestro: Set Up Podium Anywhere** in the local VS Code window serving AM. The guide opens only on request. Opening it leaves port visibility and sign-in unchanged.

1. **Set an Admin API Key** if prompted. Save it before forwarding the port. The guide uses the clipboard to retrieve the address.
2. **Forward the port.** Choose **Forward a Port** and enter the port shown in the guide (default `23333`). Keep visibility **Private** and protocol **HTTP**. AM serves plain HTTP and the tunnel supplies HTTPS. A public tunnel lets anyone reach the login page. If the port is already listed in **Ports**, choose **Already forwarded?** to open the manual options directly.
3. **Get your QR code.** After the VS Code prompt closes, the guide asks VS Code to copy the forwarded address every 500 ms for up to 10 seconds. This reads and can replace your clipboard. The check also runs if you dismissed the prompt. As soon as a new address matches the AM port, the guide stops checking and shows the QR code. Otherwise the guide shows **Copy Address and Show QR Code** and **Paste Forwarded Address** without opening another prompt. **Back to port forwarding** lets you retry even while a manual copy is pending.
4. **Ready to connect.** Verify the address in **Ports**. Scan the QR code or choose **Copy link** and open the link in your browser. For a private tunnel, sign in with the same GitHub account as VS Code, then enter the AM Admin API Key. Both the local QR code and copied link contain only the HTTPS Dev Tunnel address and `/podium`.

To keep your clipboard untouched, start forwarding directly in **Ports** instead of using the guide's button. With the guide open, hover over the port number and click its phone icon, or right-click the row and select **Show Podium QR Code**. If the address changes, select the port again. Closing the guide stops the address check and leaves forwarding in place. Use **Stop Forwarding** in **Ports** to disconnect the tunnel. For LAN browser access, configure the exact origin described below.

#### Reconnect after a VS Code window reload

If your phone loses access after **Developer: Reload Window**, the old port can still appear in **Ports** even when the tunnel no longer works. Open **Can’t connect after reloading VS Code?** at the bottom of Podium Setup for a reminder of the recovery steps.

1. Run **Agent Maestro: Get API Server Status** and open Podium on the computer running VS Code. The default address is `http://127.0.0.1:23333/podium`. If it fails locally, [check the server](#troubleshooting-and-diagnostics) first.
2. If Podium works locally, open **Ports**. If the old entry is still there, choose **Stop Forwarding** for that port. Choose **Forward a Port** and enter the active server port. Keep visibility **Private** and protocol **HTTP**.
3. Retry on your phone. If the forwarded address changed, choose **Show Podium QR Code** on the new row and scan it. If you used [push notifications](#install-podium-and-enable-notifications), enable them again at the new address.

### Browser Origins

Requests that carry an `Origin` header (browsers) are rejected with 403 unless the origin is same-origin on a trusted local/tunnel host (`localhost`, `127.0.0.1`, `[::1]`, or HTTPS `*.devtunnels.ms` / `*.github.dev`) or listed in `agent-maestro.proxyServerCorsOrigins`. To protect against DNS rebinding, `/api/v1/*` and `/podium*` also validate the `Host` (and `X-Forwarded-Host`) header even when `Origin` is absent, while LLM proxy routes and `/health` remain unaffected for CLIs and SDKs. If you open `/podium` or call `/api/v1/*` over a LAN IP (such as `http://192.168.x.x:23333`), add that exact origin (`scheme://host[:port]`) to `agent-maestro.proxyServerCorsOrigins`. Changes apply without a restart. `*` allows any origin; combine it with keys, because AM logs a warning when `*` is used without any key. Origin and Host checks stop drive-by web pages and DNS rebinding, but are not a substitute for setting an Admin API Key when exposing the port beyond localhost.

## API and Commands

The default HTTP origin is `http://127.0.0.1:23333`. Inspect the running instance's [`/openapi.json`](http://127.0.0.1:23333/openapi.json) for routes and schemas; use the compatibility guides for supported protocol behavior and limits.

| Interface               | Paths                                                                                                                      | Reference                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Anthropic               | `/api/anthropic/v1/messages`, `/api/anthropic/v1/messages/count_tokens`, `/api/anthropic/v1/models`                        | [LLM compatibility](llm-compatibility.md#endpoints)                                                            |
| OpenAI                  | `/api/openai/v1/models`, `/api/openai/v1/models/{model_id}`, `/api/openai/v1/chat/completions`, `/api/openai/v1/responses` | [LLM compatibility](llm-compatibility.md#endpoints), [Responses compatibility](openai-responses-api-design.md) |
| Gemini                  | `/api/gemini/v1beta/models/{model}:generateContent`, `:streamGenerateContent`, `:countTokens`                              | [LLM compatibility](llm-compatibility.md#endpoints)                                                            |
| Codex standalone search | `/api/openai/v1/alpha/search`                                                                                              | [Search compatibility](llm-compatibility.md#web-search)                                                        |
| Files and workspace     | `/api/v1/fs/read`, `/api/v1/fs/write`, `/api/v1/workspace/*`, `/api/v1/info`                                               | Running OpenAPI document                                                                                       |
| Model discovery         | `/api/v1/lm/chatModels`, `/api/v1/lm/tools`                                                                                | Running OpenAPI document                                                                                       |

`PATCH /api/v1/podium/settings/workspace-access` sets `allowOutsideWorkspaceAccess` to `true` or `false`. Supply the target `ownerNodeId` and, for a paired computer, its `endpointId`. This persistent change [requires Admin authentication](podium/experience.md#local-file-previews) even on localhost.

### Reload the VS Code window

`POST /api/v1/workspace/reloadWindow` runs **Developer: Reload Window** in the VS Code window serving the request, even if another window has focus. It takes no request body and follows the [control API access rules](#access-and-authentication).

For a direct local connection without an Admin key, run

```bash
curl -X POST http://127.0.0.1:23333/api/v1/workspace/reloadWindow
```

If an Admin key is configured, add `-H "Authorization: Bearer $AM_ADMIN_KEY"`. AM sends `202 Accepted` before asking VS Code to reload and runs at most one reload command at a time. Reloading interrupts connections and can stop active turns managed by Podium. If you use a tunnel, you may need to [forward the port again](#reconnect-after-a-vs-code-window-reload).

Scripts can check when a new AM instance is ready. The old instance can still answer `GET /health` just after the POST.

1. Before the POST, record `serverInstanceId` from `GET /api/v1/podium/settings`.
2. After the POST, poll the same endpoint until the ID changes. Allow for temporary connection failures and set a timeout. If it expires, check VS Code for a pending save prompt and the **Agent Maestro** Output channel for errors.
3. If several windows share a port, another window may take over during reload. The `workspace` field in `GET /api/v1/info` gives only the first folder. Resume workspace operations automatically only if that folder uniquely identifies the expected workspace. Otherwise, pause and verify the serving window manually.

### Command Palette

Use these Command Palette actions to manage the extension:

- **Agent Maestro: Start API Server**, **Stop API Server**, **Restart API Server**, **Get API Server Status**.
- **Agent Maestro: Set Up Podium Anywhere** to [set up port forwarding and get a link or QR code](#remote-access).
- **Agent Maestro: Connect Private Dev Tunnel** and **Disconnect Private Dev Tunnel** to sign in to GitHub for Private Dev Tunnels, pre-authorize a single URL, or retire a local tunnel grant.
- **Agent Maestro: Export Podium Fleet Bundle** and **Import Podium Fleet Bundle** to transfer encrypted fleet pairings (including Private Dev Tunnel keys) locally when switching Primary.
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

In **the VS Code window running AM**, open the Command Palette (`Ctrl+Shift+P` on Windows/Linux, `Cmd+Shift+P` on macOS), run **Agent Maestro: Configure Copilot Prompt Cache**, and choose **Implicit** (`false`, recommended for AM), the first option. This saves User settings and clears the current Workspace override after confirmation. It also affects native Copilot Chat and other windows using those User settings; other workspaces' overrides remain unchanged. New requests use the updated mode without a reload. See [GPT prompt cache](copilot-gpt-prompt-cache.md) for details and other causes of zero cache hits.

**Review every log before sharing it.** Known Anthropic message fields are redacted in diagnostic files, but system prompts, tool definitions, unknown fields, and error details can remain. Raw OpenAI/Gemini request bodies are not redacted. Debug-level Output logs are a separate channel and can contain request or response content. See the [logging scope](llm-compatibility.md#diagnostic-logs).
