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

- [ ] **Open local Markdown links and images** across agents and endpoints. For example, tapping **Podium Roadmap** should render `docs/podium/roadmap.md` in Podium. Handle absolute paths on the session's computer and resolve relative paths against the session's working directory. Preserve line and range references such as `src/app.ts:42` and `#L42-L50`. Leave ordinary HTTPS links alone.
- [ ] **Preview current files.** Reuse the [Files changed viewer](experience.md#reviewing-changes) for read-only code and text with line numbers. Distinguish current contents from recorded edits. Support rendered Markdown with a Raw toggle, zoomable images and explicit downloads for artifacts such as VSIX and ZIP files.
- [ ] **Preserve reading position.** Use a side panel on desktop and a full-screen preview on mobile. Back should return to the same point in the conversation.
- [ ] **Define access limits.** Route requests through the primary to the session owner. Have the owner enforce workspace and file limits. Never substitute a same-named local file. Decide how to authorize individual artifacts outside the workspace, including temporary screenshots.

### Conversations

- [ ] **Quote a reply (P3).** Let the user select part of an assistant reply and choose **Quote**. Prefix each selected line with the Markdown quote marker `>` and a space. Insert the quote into the editable draft, preserve existing text and leave a blank line before the response. Send the combined text only when the user submits it.
- [ ] **Search conversations (P3).** Search message bodies across sessions, show how much history was searched and jump to the matching message.
- [ ] **Hand off a turn (P3).** Let another agent continue from a completed turn. Prepare an editable New Chat draft showing the destination, included context and omissions. Preserve the source conversation.
- [ ] **Link forks to their source.** Let readers return to the original session when the relationship is known.

## Exploring

- [ ] **Queue and Steer.** Evaluate both actions for AM-managed Claude Code and Antigravity sessions. Verify whether each client can accept input in the current turn or must wait for a new turn. Respect the capabilities of independently owned sessions.
- [ ] **Branch from a turn.** Evaluate starting a fork at a specific completed turn before considering a full conversation tree.
- [ ] **Extend local previews.** Consider inline paths, hover previews, Open in VS Code, PDF and media support. Keep localhost previews and port forwarding separate. See [CodexHost](https://github.com/BytePioneer-AI/codex-host), [T3 Code](https://github.com/pingdotgg/t3code) and [Orca](https://github.com/stablyai/orca) for examples.
