# Product

<!-- impeccable:product-schema 1 -->

This record covers the [public website](website/src/pages/Index.tsx), [VS Code extension](src/extension.ts), [Podium Anywhere guide](src/commands/podiumSetupGuide.ts) and [Podium](web/src/App.tsx). VS Code hosts the extension and its setup webview. Podium runs in a browser or as an installed web app.

## Platform

web

## Users

- Developers evaluating the extension want to know whether their existing client and Copilot account will work, how to install it and what setup will change.
- Developers working in VS Code want to connect a coding client to available models, start the service and diagnose a failed request. They may use the proxy without ever opening Podium.
- Developers leaving agents running on a computer want to pick up a conversation on their phone, see what changed and handle a request that is blocking progress. **When Podium needs a trade-off, prioritize this mobile handoff.** Desktop browsers also support sustained work across sessions, code, files and long conversations.

## Product Purpose

Agent Maestro lets developers use the GitHub Copilot models available in VS Code from compatible clients. It also lets them follow and continue local agent sessions remotely. A developer can use either capability independently.

For a model setup, success means getting a response in the chosen client. For a phone handoff, success means finding the right session, understanding its last action and making an informed decision without losing the thread or submitting the same action twice.

## Positioning

**Your coding agents, in concert.** Agent Maestro is a VS Code extension for developers who already have a favorite coding client. It gives them a choice of Copilot models at their desk and a way to follow their agents when they step away.

Lead with the job the reader came to do. A Claude Code user should find the exact setup command and see where settings will change. Someone with a running session should be able to open Podium immediately and keep their current provider. The [client selector](website/src/components/landing/Features.tsx) answers these questions separately for each tool.

Use the login redirect example across the [website](website/src/components/landing/Demo.tsx), [README](README.md) and store listings. Claude needs permission to run a regression test. The developer checks the change, allows one run and asks about expired sessions. That sequence shows who runs the command, which decision is being made and where the reply lands.

The [API bridge](README.md#quick-start) translates OpenAI, Anthropic and Gemini requests through the VS Code Language Model API. Model availability and usage limits follow the connected account. Client tools run in the client.

Podium reads native session history and uses each agent's supported controls. Agents can keep their existing model providers. Reading a session leaves the original client in control. Closing Podium leaves the agent running. The serving VS Code window must stay available for remote access.

## Operating Context

| Where                          | What the developer does                                                     | What matters at the transition                                                          |
| ------------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Public site and listings       | Evaluate the extension, watch setup, install from Marketplace or Open VSX   | Match claims to the published release. The v3 site shows the proxy and Podium together. |
| VS Code                        | Run a setup command, choose a model or inspect Agent Maestro output         | Identify the client, destination and configuration being changed.                       |
| Podium Anywhere                | Set up the host, forward a port, scan the QR code or copy the URL           | The link carries the address only. Tunnel login and AM sign-in are separate.            |
| Phone browser or installed app | Open Activity or a notification, inspect the request, reply or return       | Expect interrupted connectivity, narrow screens, touch keyboards and system Back.       |
| Desktop browser                | Switch sessions, navigate turns and inspect a file next to the conversation | Preserve the draft, reading position and identity of the session being controlled.      |

## Capabilities and Constraints

- The [proxy client list](README.md#2-configure-your-client) and the [Podium agent matrix](docs/podium/drivers.md#capability-matrix) differ. Podium supports Codex, Claude Code, GitHub Copilot and Antigravity CLI. Controls depend on the client, owner and current turn. An idle conversation may still be read-only.
- [Multiple endpoints](docs/podium/endpoints.md) are built into Podium while keeping the sidebar uncluttered when no peers are paired. The owning computer resolves file paths, applies permissions and executes actions. Two sessions can have the same title.
- Remote Podium requires an Admin API Key. Direct local model access can remain keyless when only an Admin key is configured. Follow the [access matrix](README.md#access-and-authentication) for every other combination.
- [Direct local previews](docs/podium/experience.md#local-file-previews) can read supported files outside open folders. Remote connections and paired sessions need the owner’s persistent setting for ordinary file links. [Codex visualizations](docs/podium/experience.md#codex-interactive-previews) shared in a final answer have a read-only exception limited to that thread. The setting also affects writes, New Chat directories and workspace changes. Show the computer and scope before confirmation.
- [Reading positions and drafts](docs/podium/experience.md#where-state-lives) live in the current tab. Pins and New Chat preferences live on the serving host. A reload can discard unsent work. A suspended browser may need [Web Push](docs/podium/notifications.md) to alert its user.

## Brand Commitments

**Agent Maestro** names the extension. **Podium** names its browser companion. **Podium Anywhere** opens the connection guide in a **Podium Setup** tab. Use the [agent and source labels](web/src/agentMeta.ts) where they identify a session. The wand and sparkles appear across the product. [DESIGN.md](DESIGN.md) records their current treatments. Future visual direction remains open until the design review.

## Evidence on Hand

The [walkthrough](website/public/demo/handoff.gif) uses the production Podium UI with a fictional session and an illustrated alert. The [desktop view](website/public/demo/desktop.png) and [code review](assets/demo/review.png) show the same fix. The [earlier setup recording](assets/configure-claude-code-demo.gif) covers Claude Code configuration. Check the [changelog](CHANGELOG.md) for released capabilities, the [v3 launch results](docs/v3-release-checklist.md) for historical evidence and the [roadmap](docs/podium/roadmap.md) for unfinished work. Use the [release validation checklist](docs/testing.md#release-validation) for a new candidate.

## Product Principles

1. **Keep the destination clear.** A person answering from a phone should know which agent, session and computer will receive the action.
2. **Distinguish observation from control.** Show what happened even when the current client cannot act. Offer only actions that can reach the intended request.
3. **Preserve continuity.** Let readers return from files, interruptions and reconnects to the same work. Recheck identity before sending.
4. **Make consequences explicit.** Distinguish a one-time approval from a lasting permission, and a submitted message from a confirmed reply. Check uncertain delivery before asking someone to resend.

## Accessibility & Inclusion

Podium supports desktop browsers, iOS Safari and Android Chrome. Account for touch, keyboard navigation, input method composition, long paths, mixed-language messages and reduced motion. Preserve accessible names and visible focus for icon controls. VS Code provides native controls and high-contrast themes. Current implementation details and differences by surface are in [DESIGN.md](DESIGN.md).
