# Your coding agents, in concert.

[![Visual Studio Marketplace installs](https://badgen.net/vs-marketplace/i/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)
[![Visual Studio Marketplace downloads](https://badgen.net/vs-marketplace/d/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)
[![Visual Studio Marketplace rating](https://badgen.net/vs-marketplace/rating/Joouis.agent-maestro)](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro)

Agent Maestro is a VS Code extension that exposes the GitHub Copilot models available to your account through local APIs compatible with OpenAI, Anthropic and Gemini. It offers guided setup for Claude Code, Codex, Gemini CLI and more. Other compatible clients can use a custom endpoint.

**[Podium](#podium-remote-companion-ui)** lets you review changes, approve commands and continue supported agent sessions in a browser on your phone or computer. Your agents can keep their existing model providers.

[Install for VS Code](https://marketplace.visualstudio.com/items?itemName=Joouis.agent-maestro) · [Open VSX](https://open-vsx.org/extension/Joouis/agent-maestro) · [12-second demo](website/public/demo/handoff.gif) · [User guide](docs/user-guide.md)

![In VS Code, Agent Maestro offers to configure Claude Code. In Podium, Claude asks to run the login tests.](assets/demo/overview.png)

## Quick start

Install Agent Maestro in **VS Code 1.142 or later**. Keep your project open while you work. You can use either feature independently.

- **[Use Copilot models](#use-github-copilot-models)** — Sign in to Copilot in VS Code. Search the Command Palette for `Agent Maestro: Configure` and choose your client.
- **[Open Podium](#podium-remote-companion-ui)** — Keep your current model provider. Open `http://127.0.0.1:23333/podium` on the computer running VS Code. To [connect your phone](#remote-access), run **Agent Maestro: Set Up Podium Anywhere**.

**Upgrading from v2?** Check the [new access rules](#access-and-authentication) and [retired task APIs](#migrating-from-roo-cline-or-mcp-task-orchestration) before you switch.

## Use GitHub Copilot models

Built-in setup commands are available for Claude Code, Codex, Gemini CLI, Antigravity CLI, Grok Build and Claude Desktop. For other clients that support a custom base URL, choose the [local endpoint](docs/llm-compatibility.md#endpoints) that matches the client’s API.

### 1. Check model access

Install your preferred client. In VS Code, check that the model you want is available to your Copilot account. Your usual usage limits apply.

### 2. Configure your client

In the Command Palette (`Ctrl+Shift+P` or `Cmd+Shift+P`), run the setup command for your client. Choose a model when prompted and review the destination before saving.

If you set an **LLM API Key**, setup asks before saving it in plain text in the client’s user settings or environment. Run Configure again after changing or clearing the key. [See where each client stores the key](docs/user-guide.md#client-authentication).

Claude Code and Gemini CLI list **User Settings** first. **Project Settings** keeps the AM key out of shared files. Supply it privately when launching the client.

| Client          | Where settings change                                         | Start a new session     |
| --------------- | ------------------------------------------------------------- | ----------------------- |
| Claude Code     | User or project `.claude/settings.json`                       | `claude`                |
| Codex           | `~/.codex/config.toml`                                        | `codex`                 |
| Gemini CLI      | User or project `.gemini/.env` and `settings.json`            | `gemini`                |
| Antigravity CLI | [Settings and user environment](#antigravity-cli-environment) | `agy` in a new terminal |
| Grok Build      | `$GROK_HOME/config.toml` or `~/.grok/config.toml`             | `grok`                  |
| Claude Desktop  | Platform-specific gateway configuration                       | Quit and reopen the app |

#### Antigravity CLI environment

Setup replaces `GEMINI_API_KEY` and sets `GOOGLE_GEMINI_BASE_URL` for your user account. This can affect Gemini CLI and other Google clients. [Review the changes and how to undo them](docs/user-guide.md#antigravity-cli-environment) before confirming.

### 3. Verify the connection

Start a fresh session in the configured project. Try asking “What could cause a login page to redirect back to itself?” In VS Code, open **Output → Agent Maestro** and look for the matching request, model and completion. Your client runs the tools and handles their permissions.

[API examples](docs/llm-compatibility.md#request-examples) · [Web search](docs/llm-compatibility.md#web-search) · [Model limits](docs/user-guide.md#models-and-context-windows)

## Podium (Remote Companion UI)

Open **Activity** to find a session from **Claude Code, Codex, GitHub Copilot or Antigravity CLI**. Approvals and questions appear under **Needs you**. To start a conversation from Podium, choose **New chat**, then select an agent and workspace.

Expand an agent in **Doctor** to see its session directory and available controls. Open **Podium options** (`…`) to change the theme or sign out (and toggle Claude Away Mode on narrow screens).

Approval choices depend on the agent. **Allow once** applies to one request. Review the scope shown for **Allow for session** or **Allow and remember** before choosing it. **Decline** denies just the request. **Stop turn** ends the current turn.

While a turn is running, you can queue follow-up messages to run in order after it finishes — edit, reorder, remove, or clear them in the queue tray above the input — and change model, reasoning effort, or permission mode for queued and subsequent turns. Claude Code, GitHub Copilot, and Antigravity CLI queues pause on turn failure, stop, or restart with one-click **Continue**; Codex uses its native thread queue alongside mid-turn **Steer**.

Follow progress in the conversation. Expand a live tool summary to inspect individual calls. After a confirmed turn, choose **Worked for**, **Failed** or **Stopped** to revisit its activity. [Review a conversation](docs/user-guide.md#review-a-conversation)

When you open Podium directly on the session computer via localhost, you can [preview supported files](docs/podium/experience.md#local-file-previews) outside open folders without changing any settings. Remote connections and paired sessions follow the workspace limits on the session computer. [Codex interactive previews](docs/podium/experience.md#codex-interactive-previews) have a narrow read-only exception for visualizations shared in that conversation.

### From desk to phone

You start a Claude Code chat in Podium to fix a login redirect loop. By the time you step away, Claude has a patch ready and needs permission to test it.

On your phone, inspect `login.ts` and confirm that Claude wants to run `pnpm test login.test.ts` in `/studio/web`. Choose **Allow for session** for matching `pnpm test` commands or **Allow once** for this run. When the tests pass, ask Claude to cover expired sessions too.

![Desktop and phone show the same Claude session waiting for approval to run pnpm test login.test.ts in /studio/web. Both offer Allow for session, Allow once, and Decline.](assets/demo/handoff.png)

[Step through the demo](https://agent-maestro.joouis.dev/#demo) · [Read `login.ts` on desktop](website/public/demo/desktop.png) · [See the diff and redirect flow](assets/demo/review.png)

### Remote access

1. Run **Agent Maestro: Set Up Podium Anywhere** in the VS Code window serving Podium. If **Podium Setup** is already open, VS Code selects that tab. Set and save an **Admin API Key** if prompted.
2. Choose **Forward a Port** and enter the port shown in the guide (default `23333`). Keep visibility **Private** and protocol **HTTP**. The tunnel provides HTTPS. The guide uses the clipboard to get the forwarded address.
3. Check the address in **Ports** and scan the QR code with your phone. Sign in to the tunnel with the same GitHub account as VS Code, then sign in to Podium with the Admin key. The QR code contains only the address.

If the extension host restarts with the setup tab open, run **Agent Maestro: Set Up Podium Anywhere** again and choose **Reopen Setup** to reconnect its controls. If you miss the prompt, close the tab and run the command again.

Keep VS Code running. Closing the setup tab leaves the tunnel open. Use **Stop Forwarding** in **Ports** to disconnect. [Detailed setup and clipboard-free instructions](docs/user-guide.md#remote-access)

**After reloading VS Code** from the Command Palette or the [control API](docs/user-guide.md#reload-the-vs-code-window), port forwarding may stop working even if the port still appears in **Ports**. If Podium works locally but your phone can’t connect, stop forwarding that port and [forward it again](docs/user-guide.md#reconnect-after-a-vs-code-window-reload). Scan the new QR code if the address changes.

### Reply to an open session

Reading a conversation leaves the original client in control. If you started a session outside Podium, check which actions are available while that client stays open.

| Original client               | What you can do in Podium                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Codex CLI or Desktop on macOS | Reply when Podium confirms the client is idle and the queue is empty.                                       |
| Claude Code                   | Review pending requests with the [optional approval hook](#opt-in-claude-code-remote-approvals--away-mode). |
| Copilot CLI or Desktop        | Reply after the [connector](#copilot-external-replies) reports an idle session.                             |
| Antigravity CLI               | Watch the session. Handle approvals in the original client.                                                 |

If you edit and resend a message in Codex Desktop, Podium follows the revised conversation in the same chat. When a Codex request fails, Podium shows the error in the conversation. You can send a new message once Codex is idle and its queue is empty.

Look for **Work with** and the agent name before sending. Podium checks for a missing reply receipt when you reconnect. A queued reply is waiting for the original client. Sending again could duplicate it. [Session controls](docs/podium/drivers.md#capability-matrix) · [Starting and forking chats](docs/user-guide.md#start-or-fork-a-chat)

### Opt-in Claude Code remote approvals & Away Mode

On the host, open a busy Claude session in Podium and choose **Enable remote approvals**. Confirm the hook installation, start a fresh Claude session, then switch **Away** on. Keep a Podium tab connected or set up a verified push device. [How it works and how to remove the hook](docs/user-guide.md#opt-in-claude-code-remote-approvals--away-mode)

### Copilot external replies

In **Doctor → GitHub Copilot**, choose **Install** on the local machine or on a paired machine (when signed in to an Admin-protected Primary). Allow the extension in Copilot and reopen the session if needed. Wait for a local turn to finish. [Connector setup, repair and removal](docs/user-guide.md#copilot-external-replies)

### Install Podium and enable notifications

On iPhone or iPad with iOS or iPadOS 16.4 or later, open Podium in Safari and choose **Share → Add to Home Screen**. Sign in again from the installed app. Use the bell to enable alerts for approvals, questions, errors and finished replies. Lock-screen text shows only the agent and event type. [Notifications and updates](docs/user-guide.md#install-podium-and-enable-notifications)

### Connect another machine

Pair other Agent Maestro hosts from **Endpoints** in the Podium sidebar to manage sessions across machines in one browser — using VS Code Private Dev Tunnels (with automatic GitHub account discovery and mobile **Scan QR**), LAN, or Tailscale. Check the destination before approving a command or opening a file; each computer applies its own permissions. [Pairing, Fleet Away Mode, and Primary switching](docs/user-guide.md#connect-another-machine) · [Architecture & protocol reference](docs/podium/endpoints.md)

## Access and authentication

Agent Maestro listens on all network interfaces. **Podium Anywhere requires the host’s Admin key** even after you sign in to a private VS Code tunnel. Use a separate **LLM key** for model clients. Keep Admin credentials out of client configuration.

**Before using SSH local port forwarding or another transparent TCP tunnel, set both keys.** Forwarded requests can look local to Agent Maestro and follow the local columns below. [How Agent Maestro identifies local requests](docs/user-guide.md#remote-access)

| Configured keys | Local model API  | Remote model API | Local Podium and control API | Remote Podium and control API |
| --------------- | ---------------- | ---------------- | ---------------------------- | ----------------------------- |
| None            | No key           | Blocked          | No key                       | Set Admin key on host         |
| LLM only        | LLM key          | LLM key          | No key                       | Set Admin key on host         |
| Admin only      | No key           | Admin key        | Admin login                  | Admin login                   |
| Both            | LLM or Admin key | LLM or Admin key | Admin login                  | Admin login                   |

**Changed in v3.** An Admin key alone leaves direct local model access keyless. An LLM key alone leaves local Podium and the control API open to local processes. Set both keys to require credentials for both. [Key setup, headers and browser origins](docs/user-guide.md#access-and-authentication)

### Migrating from Roo, Cline, or MCP task orchestration

Version 3 removes the Roo and Cline task APIs and the MCP task server. The model proxy and client setup commands remain available. Review the [access changes](#access-and-authentication) before upgrading a remote client.

- Remove the **Agent Maestro** entry (`http://localhost:23334/mcp`) from Roo Code or Kilo Code if you used **Install MCP Configuration**. For scripted tasks use the client's own CLI.
- Remove obsolete `agent-maestro.mcpServerPort`, `agent-maestro.mcpServerCorsOrigins`, `agent-maestro.rooVariantIdentifiers` and `agent-maestro.defaultRooIdentifier` entries from user and workspace settings. Remove `AGENT_MAESTRO_MCP_PORT` from your launch environment if set.

## Troubleshooting and diagnostics

- **Server unreachable?** The server starts automatically on port `23333` unless you change the port. Run **Agent Maestro: Get API Server Status** to check the port. If the server is stopped, run **Agent Maestro: Start API Server**.
- **No models in the picker?** Check Copilot sign-in and model availability in the serving VS Code window.
- **Missing a session?** Check **Doctor** for the client and its history directory. Use **Automated runs** in the filters for CLI exec, print-mode, and SDK sessions.
- **Can't start a New Chat with an agent?** Podium starts new chats through each agent's CLI (`codex`, `claude`, `copilot`, or `agy`) on `PATH` — Desktop apps alone can be watched in the sidebar when local history exists, but cannot start a new chat. After installing a CLI, quit VS Code completely and reopen it (**Reload Window** keeps the old process environment).
- **Sharing a log?** Review it first. Diagnostics can include prompts, responses and file contents. [Logging details](docs/llm-compatibility.md#diagnostic-logs)

[User guide](docs/user-guide.md) · [Documentation index](docs/README.md) · [Testing](docs/testing.md) · [Contributing](AGENTS.md) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/Joouis/agent-maestro/issues)

## License

[MIT](LICENSE). Instrument Sans, JetBrains Mono and Newsreader are distributed under the [SIL Open Font License 1.1](assets/fonts/OFL.txt).
