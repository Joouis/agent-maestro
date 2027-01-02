---
"agent-maestro": patch
---

- Remove the `"Draft"` badge from Podium's session sidebar while continuing to preserve unsent reply drafts per tab and warn before deleting a session with an unsent draft.
- Keep Podium's message composer enabled and focused during transient session/host re-verification checks, deferring route binding until verification succeeds and delaying the `"Checking the session before sending…"` banner (4s, or immediately on Enter) so brief reconnects no longer interrupt typing.
