# Agent Maestro v3 Pre-Release Checklist

> **Branch:** `v3` (vs. `main` / v2.18.x baseline)
> **Purpose:** Hard release gates and audit items that must be completed and signed off before cutting `v3.0.0`.

---

## P0 — Must Pass Before v3.0.0 Release

### 1. Extension Startup Time & Package Size vs. v2 (Baseline Comparison) — PASSED

> See full quantitative report: [v3 Startup Latency & VSIX Size Evaluation](2026-12-11-v3-startup-size-evaluation.md) (measured on `main` `v2.18.1` `d545a78` vs. `v3`).

- [x] **VSIX package size comparison** (`pnpm run build:prod && pnpm run vscode:package` on both `main` and `v3`):
  - Compressed `.vsix`: `767.4 KB` (`v2.18.1`) → **`1,051.5 KB`** (`v3`, includes full Podium SPA + offline `beautiful-mermaid`/`elkjs` chunk).
  - `dist/extension.cjs` (minified prod): `2,531.2 KB` (`v2.18.1`) → **`1,317.7 KB`** (`v3`, **-47.9%** after removing legacy adapters and converting `@google/genai` enum imports to type-only, eliminating 472 KB of unused SDK/auth/ws runtime code).
  - `dist/web/` code-split: `index.js` (`230.5 KB` / `61.5 KB` gz), `react-vendor` (`218.2 KB` / `68.1 KB` gz), `markdown-vendor` (`164.4 KB` / `49.2 KB` gz), lazy modals (`DoctorModal` / `EndpointsModal` / `RemoteApprovalModal`, `10.9–22.7 KB`), and lazy Mermaid (`1,588.8 KB` / `489.5 KB` gz).
  - `.vscodeignore` hardened to explicit production allowlist (`!dist/extension.cjs`, `!dist/web/**`), verified via `vsce ls --no-dependencies` after a dev build to exclude `dist/extension.cjs.map`, `dist/meta.json`, and `scripts/podium-peer-harness.cjs`.
- [x] **Extension activation latency (`activate()` time)**:
  - Measured cold & warm activation in real VS Code `1.150.0` (headless under `xvfb-run`): **`333.4 ms` cold / `236–312 ms` warm** on `v3` vs. `537.2 ms` cold / `405–423 ms` warm on `v2.18.1` (**-37.9% faster cold**); isolated Node 5-run median `249.7 ms` (`v3`) vs. `437.9 ms` (`v2.18.1`), heap delta `14.3 MB` vs. `28.8 MB`.
  - Removed legacy `"onLanguage"` from `package.json` `activationEvents` (now `["onStartupFinished"]` only, verified in `exthost.log`).
  - Verified zero idle background I/O at activation when Podium is closed: `0` `fs.watch` handles, `0` spawned CLI/ACP processes, `0` scans of `~/.codex`, `~/.claude/projects`, `~/.copilot`, or `~/.gemini`.
  - Confirmed `ProxyServer` + 4 drivers + `OpenAPIHono` construction adds only `~6 ms` over `v2` (`37.1 ms` vs. `31.0 ms`), so lazy-loading Podium routes/drivers is unnecessary.

### 2. Idle & Active Resource Footprint (CPU / Memory / File Descriptors / Child Processes)

- [ ] **Idle footprint (Podium closed):** Confirm 0 file watchers, 0 polling timers, 0 spawned child processes (`codex app-server`, `claude`, `copilot --acp`, `agy acp`), and baseline memory comparable to v2.
- [ ] **Active footprint & leak check (Podium open -> closed):**
  - Open `/podium`, browse sessions across all 4 agents, switch configs, run turns, then close all browser tabs.
  - Verify `SessionHub` tears down all `fs.watch` handles and fallback timers after `idleGraceMs` (60s), and managed child processes exit cleanly after idle timeout with no zombie/orphan processes.
  - Verify VS Code **Reload Window** / **Quit** (`deactivate()`) cleanly kills all managed child processes and releases the HTTP server port immediately.

### 3. Security & Remote Exposure Audit (Dev Tunnels / Public Access)

- [ ] **Auth & Origin enforcement:**
  - Verify direct local and forwarded access with neither, either and both keys. Confirm a private Dev Tunnel without AM Admin setup shows instructions before loading sessions. Check login, refresh, key rotation and logout. With only Admin set, test existing local model clients without changing their configurations. Confirm nonlocal model requests still require a credential.
  - Verify `/podium` sign-in cookie (`HttpOnly`, `SameSite`, `Secure` behind HTTPS Dev Tunnel), Admin API Key protection on all `/api/v1/*` endpoints, and rejection of cross-origin requests when not allowlisted.
  - Verify Claude `PermissionRequest` HTTP hook endpoint stays strictly loopback-only (`127.0.0.1`/`::1`, rejects `X-Forwarded-*` / `Forwarded` / `Via`, enforces secret header & body cap).
  - Verify path traversal / `nativeId` validation and workspace boundary checks (especially once **New Chat** adds `cwd` selection).
  - Verify dangerous permission modes (`bypassPermissions`, `full-access`, `on`/Allow All) are clearly marked, never auto-selected by default, and cannot be triggered unintentionally.
  - Audit diagnostic logs (`info` vs `debug`) to confirm no API keys, hook secrets, session cookies, or raw prompts leak at `info` level.

### 4. Cross-Platform Compatibility (macOS, Windows, Linux)

- [ ] **Windows verification** (primary target alongside macOS):
  - `.cmd` / `.exe` CLI resolution & spawning (`buildCliSpawnSpec`, `shell` / quoting, spaces in paths).
  - Path handling (`\`, drive letters, UNC / WSL cross-OS mount detection & watch-only degradation).
  - Native storage discovery for Codex, Claude Code, Copilot CLI, and Antigravity CLI on Windows and macOS.
  - Clean child process tree termination on Windows (`taskkill` / `SIGTERM` behavior).
- [ ] **Mobile & Desktop Browser verification (iOS Safari, Android Chrome, Desktop Chrome/Safari/Firefox):**
  - Layout responsiveness (narrow portrait screens, virtual keyboard open, bottom composer & upward popover clipping/scrolling, safe-area insets).
  - SSE reconnection after mobile backgrounding / network switch (Wi-Fi <-> 5G).
  - Real-device **iOS standalone PWA (Add to Home Screen)** Web Push smoke test over an authenticated HTTPS Dev Tunnel (verify isolated cookie jar sign-in, gesture-safe permission prompt, lock-screen redacted delivery, and tap-to-open session deep-link).

### 5. v2 -> v3 Upgrade & Breaking-Change Readiness

- [ ] **v2 Proxy zero-regression:** Run full LLM Proxy E2E (`proxy-e2e` skill / `docs/testing.md`) across Claude Code, Codex, Antigravity/Gemini CLI, and Grok Build, verifying streaming, tool calls, vision/images, web search, and prompt cache metrics.
- [ ] **Upgrade path from v2.x:**
  - Confirm removed v2 features (Cline/Roo/Kilo adapters, MCP server `:23334`, legacy settings/commands) fail gracefully or have clean migration notes without noisy errors if a user still has old v2 settings in `settings.json`.
  - Confirm `package.json` metadata (`description`, `keywords`, `categories`, `engines.vscode`, `README.md`, Marketplace screenshots/banner) accurately reflects v3 + Podium.
  - Confirm `.changeset/` entries are accurate, complete, and cleanly produce the `v3.0.0` `CHANGELOG.md` (marked as `major` for v3 breaking changes).

---

- [ ] **External idle replies.** Follow the [browser smoke checklist](../.agents/skills/podium-e2e/SKILL.md#idle-replies-to-an-external-session) for each supported client. Check original owner retention, reconnect without replay, connector removal and remote authorization before marking support verified.

## P1 — Strongly Recommended Before Release

- [ ] **Long-session & scale stress test:** Session list with 200+ sessions across 4 agents, single transcript with 1,000+ events / large diffs / huge tool outputs — verify initial load latency, scroll FPS, and memory.
- [ ] **Error & offline resilience:** Missing CLIs, corrupted/truncated JSONL files, locked sessions (external Codex/Claude/Copilot/Agy window active), sudden CLI crash mid-turn, port `23333` already taken by another VS Code window.
- [ ] **Fresh-install onboarding UX:** First-time user with no API key / only 1 CLI installed / zero sessions — verify empty states, Doctor panel guidance, and `Configure ...` commands work smoothly.
- [ ] **Code-splitting & caching headers for `/podium`:** Check `Cache-Control` headers (`immutable` on hashed `/podium/assets/*`, `no-cache` on `index.html`) so Dev Tunnel mobile loads stay fast and never serve stale bundles after extension updates.
