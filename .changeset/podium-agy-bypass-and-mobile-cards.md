---
"agent-maestro": patch
---

Improve Podium mobile ergonomics and Antigravity permission controls:

- Add `Bypass Permissions` (`--dangerously-skip-permissions`, marked high-risk) to Antigravity (`agy`) permission modes for both New Chat creation and idle session switching, restarting the ACP child cleanly when toggling into or out of bypass mode while keeping forks fail-closed on `default`.
- Remove the duplicate model/effort pill from the transcript header so model and reasoning effort live exclusively in the bottom composer toolbar.
- Prevent long commands, titles, and option labels in Approval and Question interaction cards from overflowing horizontally on narrow mobile screens.
