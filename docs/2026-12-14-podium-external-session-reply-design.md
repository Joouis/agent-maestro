# Podium External Session Reply Support

> **Implemented on v3** · 2026-12-14 · Based on `edb9fc3`. The [user guide](../README.md#podium-remote-companion-ui) covers setup. This record separates transport experiments from the checks run against Podium.

## Goal

A developer starts a task in a terminal or desktop app and leaves the computer. When the agent finishes, the developer opens the same conversation on a phone and sends “Run the tests”. The original app starts the next turn and shows the same conversation as Podium. The developer can return to the computer and continue there.

The first change covers **one text reply to an idle, externally owned Codex or Copilot session**. Use the existing Send button and shortcut. Leave running turns, Steer, Stop, approvals, managed sessions and unlocked history unchanged. A user-facing queue and new ways to steer running agents remain out of scope.

## What the current branch does

An idle agent may still have a terminal holding its session open. [Session types](../src/agents/types.ts) describe three independent facts. `status` describes the turn, `lockState` records whether another writer blocks a managed resume, and `controlMode` describes how AM observes or controls the session. A transcript tells Podium what happened. The driver determines which actions are available.

Today the [composer](../web/src/components/Composer.tsx) normally disables sending on a busy lock. [Codex](../src/agents/drivers/codexDriver.ts) can attach to a thread already loaded in a shared daemon. With a private client, a failed resume may be the first indication of an exclusive writer. The [ACP controller](../src/agents/drivers/acpManagedController.ts) rechecks for another owner before sending. The [Claude approval hook](2026-12-10-podium-phase3b-design.md) can answer a specific permission request or question while ordinary messages remain blocked.

## Evidence and limits

Tests ran on macOS. Versions identify the tested clients. The browser tests used a loopback-only Insiders host. The CLI checks used isolated agent homes, real clients and local model fixtures because the fresh Insiders profile had no live models. The Codex CLI check also covered a separate authenticated peer. The Desktop checks used dedicated conversations in the signed-in apps with live responses.

| Agent                          | What was verified                                                                                                                                                                                                                                                                                                                                                                               | Current scope                                                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Codex CLI 0.172.0              | A private interactive TUI processed a native queue message without a shared daemon. Podium then delivered a follow-up to a separate idle TUI through the browser and through a paired endpoint.                                                                                                                                                                                                 | macOS only. The selected thread must have an identifiable Codex terminal writer and pass the native checks.                           |
| Codex Desktop                  | The initial experiment submitted during an active turn. A second, dedicated Desktop thread (embedded client 0.177.4) was confirmed idle with a live writer, completed last turn and empty queue. Direct submission worked. A later 390 × 844 Podium send on the same idle thread returned a receipt, created exactly one additional turn and displayed the expected live reply in both clients. | Support the tested macOS writer layout. Recheck each environment and release.                                                         |
| GitHub Copilot CLI and Desktop | The packaged connector delivered an idle follow-up in CLI 1.0.127-0 and, separately, Desktop 1.7.0. In Desktop, a 390 × 844 Podium send returned a native receipt and added exactly one turn. Both clients displayed the same reply. The original session stayed locked and became eligible again. Uninstall removed the reply capability.                                                      | Require a live authorized connection. The earlier shared-installation experiment used a prototype with CLI 1.0.126 and Desktop 1.7.0. |
| Claude Code 2.1.322            | A [Stop hook](https://code.claude.com/docs/en/hooks#stop) in print mode caused two model calls within one result. [Streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) can reach the current turn between tool calls. Both tests used a local fixture.                                                                                                         | Preserve managed replies and opt-in external approvals. Neither experiment demonstrated a new user turn in a separate idle TUI.       |
| Antigravity CLI 1.5.30         | The [Stop hook](https://antigravity.google/docs/hooks/) continued execution in interactive and print modes against a local fixture. Print mode reported one turn. The hook fires when execution ends and cannot wake an already idle session.                                                                                                                                                   | Preserve managed ACP replies and external observation. Never forward user text as a system continuation reason.                       |

Claude [Channels](https://code.claude.com/docs/en/channels) provide two-way events with session opt-in, provider requirements and organization controls. Custom channel admission and compatibility with AM proxy users still need testing. [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) describes delivery by another Claude session. Neither provides a verified Podium reply path in this phase.

Antigravity's [Remote Control](https://antigravity.google/docs/remote-control/) serves its own UI. Its [ACP steering](https://antigravity.google/docs/ide/extensions/acp/) applies to an established ACP session. We found no documented way for AM to join an arbitrary running Antigravity terminal.

## When to offer Send

| Session at the target host                                                                       | Proposed behavior                                                                               |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| AM already controls the session, including a writable Codex daemon attachment                    | Keep the existing controls and delivery path.                                                   |
| Saved history with no external owner                                                             | Keep the existing managed resume on send.                                                       |
| External owner, confirmed idle, eligible Codex thread or connected Copilot session               | Offer Send in the original thread. Preserve the writer lock.                                    |
| External owner, running, waiting for approval or waiting for input                               | Keep current controls. Show any available interaction cards. Do not offer a new external reply. |
| External owner with missing, stale or conflicting state, unsupported client or disconnected host | Keep the draft and show the reason. Offer Retry or Fork where currently supported.              |

### The minimum delivery contract

Reuse the composer, the selected session detail request and the existing messages route. The owning AM decides whether to offer the action. A sidebar snapshot, an old lock error and the UI's idle heuristic cannot establish eligibility.

- On an authorized session detail read, the host can supply `capabilities.replyToExternalSession` and a short-lived opaque `externalReplyToken` for one idle observation. Require a known owner, a completed turn and no pending interaction, managed runtime, pre-turn fork, unapplied configuration or storage boundary conflict. Check again at dispatch. Preserve the native writer and its permission mode. Keep existing actions for all other sessions.
- The detail response also includes an opaque `externalReplyContext` for comparing drafts across offer renewals. It represents the owning AM instance, session, client and idle turn. After submission the marker can remain on a locked detail without an offer while the hold lasts, the original idle state remains consumed or the native queue still contains work. No new offer is issued for a nonempty queue. When recent completions arrive out of order, match the latest identifiable start within the bounded rollout tail and verify it against the client. It cannot authorize sending. Only the current single-use offer is accepted. Lists and event streams omit both fields.
- Post `mode: "externalReply"`, the text, the token and a fresh `clientRequestId` to `POST /api/v1/sessions/{id}/messages`. Absent capability means unavailable. Never downgrade to `auto` or use another transport after a rejection. Old peers already reject an unknown mode.
- Each ID represents one user action. Coalesce exact duplicates in bounded host memory. A single idle token covers multiple tabs. Reserve it once before dispatch, reject stale or conflicting requests, and invalidate it on host restart or owner or turn change. Suppress repeat submissions during native pickup. A short timeout prompts a new native check. Elapsed time alone never proves a message was lost.
- Clear the composer and show **Submitted** as the disabled input placeholder only on native acceptance. The existing transcript shows actual execution. If the original client disappears after the hold, a cached Codex lock can outlive the marker. Preserve the receipt and expose Retry to check the lock explicitly. Retry does not resubmit the message. On definite rejection keep the draft. After a lost acknowledgment or possible dispatch, keep the text recoverable, show **Delivery unconfirmed**, and ask the user to check the original conversation. Never replay automatically. A new deliberate message after an ambiguous result can duplicate work, particularly after restart.

The original app can start a turn after the last check, in which case native delivery can be delayed. No independent delivery database, manual acknowledgment endpoint, status lookup mode, version field or second event stream is planned. Revisit this if a real trial shows duplicate execution or prolonged lockout.

## Codex delivery

Prefer an existing writable daemon connection. Check the writer for the selected native thread without resuming it. Preserve the ordinary managed path for unlocked history. Use a short-lived [app-server client](../src/agents/drivers/codexAppServerClient.ts) with the configured Codex home and experimental APIs to check [native queue support](https://github.com/openai/codex/pull/38456), current turn evidence and an empty queue. Require positive evidence of completion. Never dispatch on an unmatched start, unknown owner or ambiguous activity.

Use `thread/queue/add` once and leave [pickup](https://github.com/openai/codex/pull/39034) to the original process. Queue receipt is sufficient to show submission. A transcript item or new turn can arrive later. Do not write to rollouts, force a start or fall back to resume. Verify [native queue delivery](https://learn.chatgpt.com/docs/developer-commands.md?surface=cli) independently for each client before enabling the path.

## Copilot delivery and setup

One opt-in [user extension](https://docs.github.com/en/copilot/tutorials/create-an-extension) under the configured Copilot home serves authorized clients using that home. Desktop 1.7.0 needed no CLI command. CLI 1.0.126 needed experimental features and launch approval. AM leaves these preferences to the user. Installation alone cannot prove a session is connected.

The extension calls [`joinSession()`](https://github.com/github/copilot-sdk/blob/main/nodejs/docs/examples.md) and registers its session with local AM. On confirmed idle it may accept one [`session.send({ prompt, mode: "enqueue" })`](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/steering-and-queueing) for that session. Do not infer release of the original writer from a disconnect. Prevent managed takeover, rename and configuration until release is confirmed. No CLI executable is required for a connected Desktop session.

Environment Doctor provides local install, repair through reinstall and uninstall. Only replace and remove AM-owned files. Rotate the dedicated secret on repair and revoke it on removal. Preserve unrelated files, settings and approvals. A separate upgrade workflow and detailed diagnostics can wait until a demonstrated need.

## Local trust and remote access

Use a local connection from the extension to AM. Authenticate with a dedicated random secret separate from Claude, LLM and Admin credentials. Keep AM's copy in VS Code SecretStorage. Restrict the connector copy to the local user. Trust the local account and installed code. The experiment used signing, which is outside this feature's scope.

Require strict direct loopback for connector and installation routes. Reject peer hops and proxy forwarding. Accept only the direct local browser origin for installation and no browser origin for connector traffic. Authenticate remote Podium callers as Admin. For paired endpoints verify the pinned destination requires its own Admin key and authenticate there, including previously keyless pairs. Only the target AM talks to its local agent. Keep the existing keyless exception limited to direct local callers.

## Acceptance and regression checks

- Verify original client, Podium and original session ID agree on a single new turn while the original app stays open. Test Codex CLI and Desktop separately. Qualify Copilot CLI and Desktop with one installation.
- Exercise stale tabs, duplicate submissions, a lost acknowledgment, a silent running turn, approvals, fork safeguards, a disconnected extension and unsupported clients. Verify no automatic replay or takeover.
- Exercise local install, repair, removal and secret revocation, an authenticated peer and rejection of forwarded management and keyless remote delivery.
- Preserve normal managed messages, Codex steering, Claude approvals and Antigravity behavior. Run the [Podium smoke workflow](../.agents/skills/podium-e2e/SKILL.md) before the final review and report unverified combinations.
