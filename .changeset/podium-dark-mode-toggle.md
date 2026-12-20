---
"agent-maestro": patch
---

- Add a 3-state theme toggle (System / Light / Dark) to the Podium Web UI sidebar and login screen with class-based Tailwind dark mode, `localStorage` + cross-tab persistence, system theme syncing, and flicker-free initial paint.
- Adopt the Agent Maestro emblem across the Podium sidebar header, login screen, empty state, and browser favicon.
- Refine the Podium Web UI layout and visual polish: align sidebar and transcript headers, remove card framing around assistant replies for cleaner reading, show compact monospace workspace paths, float the composer with a frosted-glass backdrop, and add a translucent auto-hiding scroll-to-latest button.
- Improve Podium accessibility and reliability: unify `slate-*` palette tokens and dark code surfaces, fix dark-mode search focus and fenced-code styling, add keyboard focus trapping/restoration in `RemoteApprovalModal`, show full expandable `sessionScopeRules` on `Accept for session`, and guard against stale session-switch and reconnect races.
