---
"agent-maestro": patch
---

Improve Podium notification filtering, defaults, and completion triggers:

- Filter out confirmed subagent sessions and programmatic runs (`exec`, `sdk`, `sdk-cli`) from all Web Push and foreground browser fallback notifications, and pass through Claude Away Mode permission hooks for those sessions (parent sessions still alert when a child subagent approval bubbles up).
- Enable **Reply finished** by default for new devices and simplify notification settings to **Mute (Do Not Disturb)** plus **Reply finished**, with approvals, questions, and run errors always delivered while unmuted (normalizing legacy stored preferences so hidden switches cannot leave a device muted for approvals or errors).
- Trigger **Reply finished** after a short (~2s) debounce when a session transitions from foreground `waiting_approval` / `waiting_question` directly to `idle`, and prevent double error + completion alerts on the same update.
