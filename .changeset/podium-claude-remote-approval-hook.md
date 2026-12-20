---
"agent-maestro": minor
---

Add Podium Phase 3b opt-in remote approvals and Away Mode for external Claude Code CLI and Desktop sessions: one-click `PermissionRequest` HTTP hook install/repair/uninstall in `<claudeHome>/settings.json` (`0o600` atomic write with cross-process locking and dedicated `SecretStorage` secret), strict Away Mode gated by both saved preference (default OFF) and active Podium SSE connections, correlated JSONL local-resolution cleanup (`resolved_elsewhere`), pre-parse loopback/anti-proxy hook guard, and unified Web UI controls in `/podium` with zero impact on proxy-only users.
