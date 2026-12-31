# Podium roadmap

## Experimental

### Multiple endpoints

- [ ] **Define version compatibility before enabling multiple endpoints by default.** Start with a newer Podium managing an older [peer](endpoints.md#routing-and-identity). Also test the reverse and a mix of Agent Maestro (AM) versions. Decide which protocol versions can connect and how to detect missing features within the same protocol version.
  - Check history paging, live updates, notifications, replies, approvals and questions independently. Keep supported actions available and preserve read-only access where possible.
  - When an upgrade is needed, identify the affected computer. Verify that local sessions and other peers remain usable.
- [ ] **Scan a QR code to add an endpoint.** In **Endpoints → Add Endpoint** on a phone, use the camera to scan the code displayed by [Podium Setup](../../README.md#remote-access) on the other computer.
  - Fill in the address only. Let the user confirm the destination and complete the usual [pairing steps](endpoints.md#pairing-and-storage), including the remote Admin API Key.
  - Keep manual entry available if the camera is unavailable or permission is denied. Exclude photo library access and image uploads.

## Planned

### Local resource preview (P1)

- [ ] Extend [current file previews](experience.md#local-file-previews) to the Files changed viewer and support explicit downloads for artifacts such as VSIX and ZIP files.
- [ ] Decide how to authorize individual artifacts outside the workspace, including temporary screenshots.

### Conversations

- [x] **Show work inline and fold it when the turn ends.** Collapse progress updates and tool calls by default on confirmed completion, failure or stop. Keep the result visible and let readers reopen the work from one status row. See the [message presentation design](../records/2026-12-22-podium-message-presentation-design.md).
- [ ] **Verify folding across all four agents.** Use the [CLI observations](../records/2026-12-22-podium-message-presentation-design.md#cli-observations-on-2026-12-23-utc) to test request identity, delayed outcomes, tool ownership and recovery after reset. Cover managed sessions and passive observation separately. Without runtime evidence, apparent Claude Code, Agy and Copilot successes stay open for manual review. Keep [driver verification](../records/2026-12-22-podium-message-presentation-design.md#evidence-by-driver) open through implementation.
- [ ] **[Send screenshots from the composer](../records/2026-12-23-podium-image-attachments-design.md) (P0).** Pick and preview images on a phone, then send them with or without text in New Chat or an idle managed session on the host serving Podium. Preserve drafts through mobile Back and upload failures. Prevent duplicate turns on retry.
- [x] **[Delete sessions and confirm secondary actions](../records/2026-12-26-podium-session-delete-design.md) (P1).** Permanently delete idle local or paired sessions across Codex, Claude Code, GitHub Copilot CLI and Antigravity CLI, and move Fork and Delete into a shared overflow menu with explicit confirmation dialogs.
- [ ] **[Surface background tasks, subagents and child sessions](../records/2026-12-31-podium-background-tasks-and-subagents-design.md).** Project host-side background shells, timers, subagent runs and read-only child transcripts across Codex, Claude Code, GitHub Copilot CLI and Antigravity CLI, with orthogonal foreground/background status, Delete-with-warning lifecycle protection, managed Codex child-approval parent routing and a mobile-first Activity drawer.
- [ ] **Mark all New results as read (P3).** Add a one-click action in the **Activity** view's **New results** group header to clear visible unread results without opening each session individually.
- [ ] **Quote a reply (P3).** Let the user select part of an assistant reply and choose **Quote**. Prefix each selected line with the Markdown quote marker `>` and a space. Insert the quote into the editable draft, preserve existing text and leave a blank line before the response. Send the combined text only when the user submits it.
- [ ] **Search conversations (P3).** Search message bodies across sessions, show how much history was searched and jump to the matching message.
- [ ] **Hand off a turn (P3).** Let another agent continue from a completed turn. Prepare an editable New Chat draft showing the destination, included context and omissions. Preserve the source conversation.
- [ ] **Link forks to their source.** Let readers return to the original session when the relationship is known.

## Exploring

- [ ] **First sign-in on a phone.** Explore one-time pairing from Podium Setup. After private tunnel sign-in, show a matching code on the phone and in VS Code. Require approval on the computer before signing in that browser. Expire unused requests quickly, keep the Admin API Key out of the QR code and retain manual sign-in. Treat remembering a device across restarts as a separate decision. This flow is distinct from [adding a remote endpoint](#multiple-endpoints).
- [ ] **One entry point in VS Code.** Explore an `Agent Maestro: Open` command that shows the current server state and offers common actions such as opening Podium, connecting a phone and configuring a client. Group less frequent maintenance actions separately. Keep existing commands, shortcuts and confirmations. Check whether first-time users can find the right action without reading the command list.
- [ ] **Evaluate Pele for Mermaid diagrams (P3).** After v3, compare [Pele](https://github.com/obsidianmd/pele) with the [current renderer](experience.md#diffs-and-diagrams) for VSIX size and time to the first diagram on slow connections.
  - Replay all six supported diagram types in both themes and check readability on an iPhone. Verify that diagrams in older conversations still render, especially those with unquoted node labels like `A[login()]` or edge labels like `GET /users/{id}`.
- [ ] **Queue and Steer.** Evaluate both actions for AM-managed Claude Code and Antigravity sessions. Verify whether each client can accept input in the current turn or must wait for a new turn. Respect the capabilities of independently owned sessions.
- [ ] **Branch from a turn.** Evaluate starting a fork at a specific completed turn before considering a full conversation tree.
- [ ] **Extend local previews.** Consider inline paths, hover previews, Open in VS Code, PDF and media support. Keep localhost previews and port forwarding separate. See [CodexHost](https://github.com/BytePioneer-AI/codex-host), [T3 Code](https://github.com/pingdotgg/t3code) and [Orca](https://github.com/stablyai/orca) for examples.
