# Podium browser experience

The [user guide](../../README.md#podium-remote-companion-ui) describes gestures and controls. This guide explains how a browser keeps the right conversation visible and sends to the right destination as the list, connection and history change.

## Where state lives

| State                                               | Owner and lifetime                                                                                 | Identity                                                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Transcript, title and working directory             | Native client on the machine running the session                                                   | Agent and native session ID                                          |
| Ordered pins                                        | [Primary AM preferences](../../src/server/utils/podiumPreferences.ts) across browsers and restarts | Agent-qualified session ID, plus stable peer node ID for remote pins |
| New Chat model and reasoning effort                 | [Primary AM preferences](../../src/server/utils/podiumPreferences.ts) across browsers and restarts | Agent ID                                                             |
| Endpoint registration                               | [Primary AM](endpoints.md)                                                                         | Saved endpoint and paired node                                       |
| Recent visits, unread results and reading positions | This browser tab                                                                                   | Full session identity within the current host and endpoint set       |
| Reply draft, submission and delivery warning        | This tab while the destination remains valid                                                       | Primary identity, session, verified destination and draft revision   |
| New Chat                                            | [Draft pane](../../web/src/components/NewChatPane.tsx) until creation or dismissal                 | Target machine, agent, folder, configuration and request ID          |

On narrow screens, pulling down from the top of the sessions list runs the same refresh as the toolbar button. The list follows the finger with increasing resistance. Three dots brighten at the release threshold and pulse while refreshing. Screen readers announce the gesture state. Preserve the current view, filters, pins and drafts.

A list refresh can omit an open session. Keep the conversation and unsent text through a partial response, temporary disconnect or delayed detail request. Retire state on confirmed deletion, endpoint replacement, sign-out or a change of primary identity. A reload loses in-memory state. [Updating an installed app](notifications.md#updates-and-caching) explains the reload warning.

## Finding sessions

[SessionSidebar](../../web/src/components/SessionSidebar.tsx) applies search, machine and agent filters across views. The row ID includes the owning endpoint. Never use the title as a key. Preserve independent sessions and forks that happen to share a title. The Codex driver excludes subagents from discovery and list updates while retaining direct lookup by ID. The browser hides programmatic sessions by default. **Show SDK & Exec** includes `sdk`, `sdk-cli` and `exec` sources across views, pins and recent visits. An automated run recorded only as CLI stays visible.

- **All** starts with the newest sessions. Keep selection independent of visible membership. Apply an incoming list snapshot without overwriting newer stream changes.
- **Activity** puts each matching session in one bucket. Pending approvals and questions take priority, followed by unseen results and running work. Pending interaction data outweighs an older summary. Counts describe loaded sessions. **Next pending** uses the session and request ID together so two cards in one session remain reachable. Navigation never answers the request.
- **By project** groups by machine and checkout root. Two clones of the same remote can have unrelated histories. A worktree with a `.git` file and a nested repository each keep their own root. Outside Git, use the innermost containing VS Code workspace, then the recorded directory. Retain the original working directory for commands. Disambiguate equal folder names by parent path.

The [view logic](../../web/src/components/sessionViews.ts) marks an initially idle session read. A running or waiting session observed completing or failing while out of view can produce one unread result. A new run supersedes it. A visible visit marks it read. A rename, idle-to-idle refresh or reconnect alone cannot invent a result. Reconcile missed transitions against the last known state without fetching every transcript.

[Project discovery](../../src/server/utils/sessionProjects.ts) runs on demand. Batch the loaded session IDs per machine through `POST /api/v1/podium/projects`. The owner looks up recorded directories, walks ancestors to a Git marker and observes filesystem, home and agent storage boundaries. A grouping hint never authorizes filesystem operations. Use it only while both the ID and working directory still match. An unavailable or older peer leaves the list usable with fallback grouping.

### Pins and recent visits

[Pin updates](../../web/src/components/useSessionPins.ts) go to `/api/v1/podium/pins` on the primary. The primary serializes changes to `~/.agent-maestro/podium.json` with a shared file lock, deduplicates pins and atomically replaces the file. Unknown model entries stay on disk and do not prevent access to pins. A missing file means empty preferences. An invalid or unsupported file must survive for recovery. The store accepts up to 50 pins and bounds the file at 64 KiB.

Local pins omit `nodeId`. A remote pin keeps the verified peer node ID and its original agent-qualified ID. Never persist a browser endpoint prefix as a portable reference. When moving the file, pair the corresponding remote hosts again. An unresolved pin stays on disk until matched or explicitly removed. A similarly named host cannot claim it.

- Reconcile pins on load, reconnect, machine changes, manual refresh and return to a visible tab. A change notification prompts other tabs to fetch the order again. Ignore responses from a retired destination.
- A pin outside the current list page can trigger a metadata lookup without opening a transcript. Keep failures local to that pin. Allow unpinning an unavailable target by its stored reference.
- New pins go first in All and By project. Remove pinned rows from their original groups. A pinned session must independently qualify for Activity.
- Recently visited tracks up to three distinct visits in this tab. A background update, pin refresh or focus change alone cannot reorder the strip.

## Drafts and delivery

[Reply drafts](../../web/src/components/replyDrafts.ts) keep exact text, including blank lines. Drafts survive switching sessions, mobile Back, temporary failures and a trip to New Chat. Before submission, text stays out of persistent browser storage, URLs and host preferences. Sign-out invalidates the tab's drafts. A sign-out notice to another tab needs no draft data.

| Event                                           | What the composer must preserve                                                                                                                             |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial lookup or reconnect                     | Verify the primary and selected peer. A refreshed sidebar alone cannot validate the destination. Keep text while checking.                                  |
| Offer renewed for the same client and idle turn | Keep the verified draft ready. Compare `externalReplyContext` separately from the single-use token. An older peer lacking context may require confirmation. |
| Client, delivery route or active turn changed   | Preserve text and require explicit review. A steer remains bound to its original turn.                                                                      |
| User submits                                    | Bind the attempt to the exact destination and draft revision. Prevent duplicate submission across remounts. A late success can clear only its own revision. |
| Definite rejection                              | Restore the recoverable text to its original session.                                                                                                       |
| Unknown delivery                                | Keep the warning even after navigation or edits. Ask the user to check the original conversation. Never resend on reconnect.                                |

[Composer state](../../web/src/components/composerState.ts) and [external reply lookup](../../web/src/components/useExternalReply.ts) coordinate with the [owner's receipt](drivers.md#external-reply-protocol). A user can type while recent Codex history loads. Wait for replay to finish before sending so a historical copy of the same words cannot confirm the new message.

For an open Codex client, render a temporary dashed message on explicit Send. Record the last observed sequence. Match the real user message by session, later sequence and matching text even if it arrives before the receipt. Running status alone cannot replace it. A transcript reset discards the obsolete sequence-based preview while retaining pending delivery and failure recovery. Keep previews out of turn numbering, files, history and reading anchors.

New Chat and replies give the text area the full width of the composer. The bottom row holds the model, effort and permission controls alongside a single round action button. The button keeps a 28px circle inside a 44px target through checking, submission and execution. When a running turn supports interruption and steering, an empty or whitespace-only draft shows Stop. Typing text switches the button to Steer. Clearing the draft or successfully submitting it restores Stop if the turn is still running. When checking the session would add a line above an empty input, use the placeholder instead. Keep the explanation above a draft so typing cannot hide it. Only an idle reply-ready session shows **Work with** and the agent name. Progress and acceptance remain available to assistive technology with reduced motion enabled.

Group the first history replay before rendering messages and steps. If it takes more than 1.5 seconds after the first event, show the history received so far in batches. Live events still appear immediately. Keep the current transcript visible during a reconnect.

When opening a session, allow 15 seconds without transcript progress for the initial history and connection checks. Reconnect once from the last received sequence. If the second attempt stalls for 15 seconds, offer **Retry**. A healthy session does not restart just because a running agent is quiet.

After startup, when waiting for session state without new transcript events for 30 seconds, the composer offers a read-only refresh. Connection retries alone do not reset that wait. Returning to the foreground after that wait also reconnects the streams. A manual lock recheck stops waiting after 30 seconds and leaves Retry available. Resume from the last received sequence, verify the owner again and retain drafts and submission receipts. The timeout never proves a turn finished or releases an acknowledged message. A send with no response after 90 seconds enters the uncertain-delivery path and requires explicit review.

New Chat and replies share a [keyboard handler](../../web/src/utils/messageInput.ts). When the primary pointer is coarse, plain Enter keeps the native textarea newline. This also applies to a tablet that still reports a coarse pointer with a keyboard attached. Otherwise Enter sends. Shift+Enter inserts a newline and Ctrl/Cmd+Enter sends in both modes. Input method confirmation never submits the message.

## Reading and navigating

### Local file previews

Select an explicit Markdown link or image in an agent reply to open the current file. The browser keeps the conversation mounted and preserves its draft. On phones Back steps through linked documents before returning to the conversation. **Raw** displays Markdown or HTML source. Line references such as `src/app.ts:42` or `#L42-L50` open the source at that line. Jumps to source lines or Markdown headings scroll only the preview body, keeping both headers and your place in the conversation fixed. Opening a link again reads the current file.

`POST /api/v1/sessions/{id}/preview` routes to the session owner. The owner resolves relative paths from the session working directory or from the referring document. A supported file in any open local folder is eligible even when the session started elsewhere. The session directory alone and recent folders grant no access. The owner checks `agent-maestro.allowOutsideWorkspaceAccess` on every request. When unset or `false`, out-of-workspace links show which computer owns the file. Signed-in admins can choose **Review access** to see the permissions for all sessions on that computer. Only **Enable and retry** changes the setting. **Set up manually** reveals the setting ID to copy into VS Code Settings search. Without an Admin key, Podium shows the manual instructions directly. Podium retries the preview after the owner confirms the change. The setting persists across sessions and affects file writes, New Chat and workspace updates. Turn it off in VS Code to restore the workspace limit. Paired hosts must support previews and authenticate with an Admin key. A missing peer file never falls back to another computer.

`PATCH /api/v1/podium/settings/workspace-access` accepts only `ownerNodeId`, a boolean `allowOutsideWorkspaceAccess`, and an optional `endpointId`. Read the node ID from `GET /api/v1/endpoints`. Omit `endpointId` for the primary. The response includes the owner ID and effective value. The primary and any destination must have configured Admin keys and authenticate the operation. Browser requests must come from the same origin. Keyless local clients can still preview workspace files and change the setting manually in VS Code. If a response is lost, refresh the preview to check the result before trying again.

Podium skips symbolic links and hard-linked files. Preview supports UTF-8 text and source up to 512 KiB and PNG, JPEG, GIF and WebP up to 4 MiB and 16 megapixels. Use standalone HTML with inline CSS and embedded images. Scripts, form submission, navigation and external assets are disabled. Markdown images open on request. Links to a local web server show the owning machine and a copy action. Podium does not proxy the server.

[Transcript scrolling](../../web/src/components/useTranscriptScroll.ts) separates following the end from reading earlier material. While following, changes in diagram height, the composer or the work log keep the latest message in view. A deliberate upward scroll pauses following. Returning to the bottom or selecting **Scroll to latest** resumes it.

1. On session switch save a visible message or step and its offset, or remember that the reader was at the end. The [history window](sessions.md#history-paging) can include a saved anchor outside the default five turns.
2. An upward gesture within 300 CSS pixels of the top can trigger [older history](../../web/src/components/useEarlierTurns.ts). The explicit button also works. Preserve the visible anchor as events are prepended. Reject stale responses after a session change or reset.
3. [Turns](../../web/src/components/TurnNavigator.tsx) indexes loaded user prompts. Consecutive prompts with a shared turn ID get the same relative turn number but separate jump targets, including steers. Identify the destination by message and occurrence. Ordinals change when history is prepended. A jump scrolls the transcript and must not snap back to the end during layout changes.
4. On phones, Back returns from a conversation to the list. Back from New Chat keeps the form mounted while inspecting the list, including the original request ID for an untouched retry. Selecting a conversation closes the form. [Session navigation](../../web/src/components/useSessionHistory.ts) keeps that return path one step away even when switching directly between conversations. The turn picker uses a bottom sheet on narrow screens.

[Recorded interactions](drivers.md#recorded-interactions) use one question card across all four agents. Show numbered options and descriptions when present. Show answers with the original question above each value. Answers derived from tool results do not introduce new turns or shift the file-change summary. Ordinary Markdown and unrecognized tool output remain readable. Live requests that accept answers still use the interaction tray. The latest unanswered Codex card can offer choices and custom text. Require a verified owner and completed replay. A managed turn can receive a steer while the same question is still open. Completed turns keep their cards read-only. A regular idle reply still uses the composer. A verified Desktop question uses **Queue answer**. Wait for explicit submission and preserve the normal composer draft. Observed prompts without a response route direct the user to the original client.

When a recorded Codex user message consists entirely of a valid `send_user_message_question_reply`, show each question in muted text above its answer in the same bubble. Copy and Turns use readable text. Keep quoted examples, incomplete replies and messages from other agents verbatim. This display rule leaves the original transcript and pending interactions intact.

### Nested scrolling and approvals

[Work logs](../../web/src/components/TranscriptItem.tsx) cap the expanded steps at half the dynamic viewport height, also accounting for the available conversation height. The green indicator on an active work log cycles between 25% and 100% opacity over three seconds. With reduced motion it stays solid. Keep the header and composer reachable. Follow newly appended steps only when the inner list was at the bottom. Let scrolling pass to the transcript at either edge. The inner scrollbar stays hidden and the outer one fades after scrolling.

The [interaction tray](../../web/src/components/InteractionTray.tsx) targets the exact request. On narrow screens keep important actions visible while the [card body](../../web/src/components/InteractionCard.tsx) scrolls. A remembered approval has a wider scope than a one-time acceptance. Offer only the choices supplied by the driver. Local resolution can remove the current card while another request is still open.

## Reviewing changes

[Files changed](../../web/src/components/TurnFiles.tsx) summarizes recognized edits in a finished turn. It is a view of loaded history. It does not inspect the working tree or claim to include edits made by arbitrary commands.

- [Turn attribution](../../web/src/components/turnChanges.ts) correlates calls and results by call ID. A late result belongs to its original call even after a later prompt. Prefer native turn IDs and use positional inference only when unambiguous. Exclude failed or incomplete evidence from confirmed edits.
- Group exact recorded paths within a turn. Keep the ordered edit links for repeated changes and show both paths for a rename. Show counts only for one unambiguous edit with reliable statistics. Adding successive patches together would overcount overwritten lines.
- A jump reveals the corresponding tool detail. It requires no current file access. [Local file previews](#local-file-previews) show current files separately.

### Diffs and diagrams

The [diff parser](../../web/src/utils/diff.ts) recognizes unified patches, Codex patch operations and structured edit arguments. It limits input, file count, rendered lines and the line comparison budget. Preserve incomplete evidence as raw content. The [viewer](../../web/src/components/DiffView.tsx) offers Diff and Raw, expandable large patches and copy. Fenced `diff` and `patch` blocks use the same rendering machinery.

[Markdown rendering](../../web/src/components/MarkdownContent.tsx) delegates Mermaid fences to [MermaidBlock](../../web/src/components/MermaidBlock.tsx). The [loader](../../web/src/utils/mermaidLoader.ts) loads `beautiful-mermaid` on demand, bounds input and graph complexity, schedules a limited queue and cancels obsolete work. Loading it only for a requested diagram keeps the layout engine out of the initial application bundle. The diagram needs no external rendering service. [SVG sanitization](../../web/src/utils/svgSanitize.ts) and an image backed by a blob URL keep generated diagrams separate from the document DOM. Release obsolete URLs when the source, theme or component changes. On unsupported syntax or excessive complexity the reader can still inspect the source.

See [view tests](../../web/src/components/SessionSidebar.test.tsx), [draft tests](../../web/src/components/replyDrafts.test.ts), [transcript tests](../../web/src/components/TranscriptPane.test.tsx) and the [mobile browser checks](../../.agents/skills/podium-e2e/SKILL.md).
