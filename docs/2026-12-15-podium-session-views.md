# P1.1 · Find a session by activity or project

Implemented on v3 · 2026-12-15 · [Session requirements](v3-requirements.md#p1--finding-and-switching-sessions)

Pins, recent visits and drafts have separate P1 designs.

## Interaction

Show the agent and source together, such as `Codex Desktop` and `Claude CLI`. Hide SDK and Exec sources by default, using the source field alone. When these sources are loaded, a **Show SDK & Exec** checkbox beside the loaded count restores them. Use the same filter for activity, projects, pending navigation, pins, recent visits and text search. Keep the current selection and direct links working. The checkbox resets on reload. All four agents share this rule. Codex can identify Exec, Claude can identify SDK, and Copilot uses explicit client metadata when available. Antigravity CLI records describe message roles, so its driver currently reports CLI. A CLI label alone never implies automation. The loaded count includes hidden sessions.

Keep All as the initial view and keep the existing newest-first list, search, machine and agent filters, rename, selection and mobile Back behavior. A segmented control adds Activity and By project. Changing view keeps the filters. Deduplicate by the full machine-qualified session ID and hide Codex subagents before computing any groups or counts. Label counts as matching loaded sessions since discovery is bounded.

Activity uses one bucket per session. Show waiting approvals and questions first, then unread completions and errors, then running work. Pending interactions win over a stale status. Sort each bucket by latest update with a stable ID tie break. A Next pending action available from the list and transcript cycles through the matching pending requests on desktop and phone. Use the full session ID and request ID together. Scroll the matching interaction card into view, including a second request in the same session. Fall back to opening a waiting session if the request ID is unavailable. Never answer automatically. Hide the action when nothing is waiting. Reading an updated result must not remove the transcript from the right pane.

## Read state

Track observed transitions in tab memory at the app level. Initial idle history starts read. A session observed running or waiting that becomes idle or errored while not being viewed produces one unread result. A newer run supersedes a previous unread result. Renames and reconnects alone cannot create results. Mark read on viewing the conversation in a visible tab. Compare later snapshots and live deltas against previously observed activity, including changes missed while reconnecting. An idle-to-idle refresh adds nothing. A list request started before a newer live update cannot overwrite that update. Include selected-session turn status when the agent publishes it. Opening via Next pending counts as viewing. Show a clear empty state when there is no matching activity. Track complete session IDs across machine filters. Clear on sign-out, deletion and machine retirement. No background transcript fetches.

## Project identity

The owner resolves a project's Git checkout root from the recorded working directory. Walk ancestors to the nearest .git marker. A .git file marks a worktree checkout, so keep that checkout's own root and directory visible. A nested repository gets a separate group. Never compare remote URLs. Outside Git, use the innermost containing VS Code workspace or the original directory. Unknown locations get a named fallback. Group keys include the machine and full root. Disambiguate equal folder names with parent paths. Show the machine and allow collapsing project groups. The actual cwd remains on the row and is never rewritten for commands.

Fetch project metadata on demand in By project. For every represented machine, batch the loaded session IDs in an authenticated `POST /api/v1/podium/projects` request with an optional endpoint selector. It follows the same Admin policy as listing sessions and returns hints keyed by the session’s own ID and cwd. Include older loaded sessions. Use the existing endpoint routing and one-hop policy. Only process owning-driver directories, with bounded work and no client filesystem path input, Git processes or remote-config reads. Canonicalize local paths using the owner’s existing path checks. Skip unsupported, missing or unsafe paths. Stop before filesystem root, home and agent-home boundaries unless explicitly opened as a workspace. Never let an ancestor dotfiles repo group unrelated projects. Normalize Windows drive letters. Display lookup does not grant workspace access and is independent of the outside-workspace mutation setting. Old peers and errors fall back to the recorded cwd. Refresh on newly observed locations or machine replacement. Retire stale responses. Project hints are display-only, never workspace authorization.

## Verification

Exercise duplicate snapshots, same titles and native IDs on different machines, pending priority, background completion, returning from a hidden tab, unchanged idle updates, filters and the pending shortcut. Use nested and distinct Git directories with equal leaf names, a main checkout and worktrees, non-Git workspace fallback, an older peer and unavailable roots. Verify desktop and phone selection, Back, refresh, accessible controls and no horizontal overflow.
