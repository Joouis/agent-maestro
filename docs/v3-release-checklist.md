# Agent Maestro v3 Pre-Release Checklist

> **Branch:** `v3` (vs. `main` / v2.18.x baseline)
> **Purpose:** Hard release gates and audit items that must be completed and signed off before cutting `v3.0.0`.

---

## P0 — Must Pass Before v3.0.0 Release

### 1. Extension Startup Time & Package Size vs. v2 (Baseline Comparison)

- [ ] **VSIX package size comparison** (`pnpm run build:prod && pnpm run vscode:package` on both `main` and `v3`):
  - Compare total `.vsix` size (compressed) and unpacked `dist/` size.
  - Break down `dist/extension.cjs` (minified prod) and `dist/web/` (JS + CSS gzipped & raw) using `esbuild` metafile and Vite bundle analysis.
  - **Check right now:** Verify `.vscodeignore` excludes dev artifacts (`dist/meta.json`, `dist/*.map`) in case someone runs `vsce package` after a dev build, and consider code-splitting `web/` (Vite currently warns about the single ~517 KB JS chunk, e.g., lazily loading Markdown/syntax highlighting or Doctor modal).
  - Verify `dist/extension.cjs` stays lean (no accidental bundling of unused heavy deps or native modules).
- [ ] **Extension activation latency (`activate()` time)**:
  - Measure cold & warm activation time in VS Code (`Developer: Show Running Extensions` -> Activation Time) comparing `v2` vs. `v3` on the same machine/workspace.
  - Verify `package.json` `activationEvents`: check whether `"onLanguage"` is still needed or whether `"onStartupFinished"` alone is better (avoid competing with editor startup).
  - Verify zero background I/O at activation when Podium is closed: confirm `SessionHub` drivers do **not** scan `~/.codex`, `~/.claude`, `~/.copilot`, `~/.gemini`, or spawn any CLI/ACP child processes until a Podium client connects or an explicit API request arrives.
  - Check `ProxyServer` construction overhead (creating 4 driver objects + `OpenAPIHono` routes) and lazy-load Podium routes/drivers if startup time regresses noticeably.

### 2. Idle & Active Resource Footprint (CPU / Memory / File Descriptors / Child Processes)

- [ ] **Idle footprint (Podium closed):** Confirm 0 file watchers, 0 polling timers, 0 spawned child processes (`codex app-server`, `claude`, `copilot --acp`, `agy acp`), and baseline memory comparable to v2.
- [ ] **Active footprint & leak check (Podium open -> closed):**
  - Open `/podium`, browse sessions across all 4 agents, switch configs, run turns, then close all browser tabs.
  - Verify `SessionHub` tears down all `fs.watch` handles and fallback timers after `idleGraceMs` (60s), and managed child processes exit cleanly after idle timeout with no zombie/orphan processes.
  - Verify VS Code **Reload Window** / **Quit** (`deactivate()`) cleanly kills all managed child processes and releases the HTTP server port immediately.

### 3. Security & Remote Exposure Audit (Dev Tunnels / Public Access)

- [ ] **Auth & Origin enforcement:**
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

### 5. v2 -> v3 Upgrade & Breaking-Change Readiness

- [ ] **v2 Proxy zero-regression:** Run full LLM Proxy E2E (`proxy-e2e` skill / `docs/testing.md`) across Claude Code, Codex, Antigravity/Gemini CLI, and Grok Build, verifying streaming, tool calls, vision/images, web search, and prompt cache metrics.
- [ ] **Upgrade path from v2.x:**
  - Confirm removed v2 features (Cline/Roo/Kilo adapters, MCP server `:23334`, legacy settings/commands) fail gracefully or have clean migration notes without noisy errors if a user still has old v2 settings in `settings.json`.
  - Confirm `package.json` metadata (`description`, `keywords`, `categories`, `engines.vscode`, `README.md`, Marketplace screenshots/banner) accurately reflects v3 + Podium.
  - Confirm `.changeset/` entries are accurate, complete, and cleanly produce the `v3.0.0` `CHANGELOG.md` (marked as `major` for v3 breaking changes).

---

## P1 — Strongly Recommended Before Release

- [ ] **Long-session & scale stress test:** Session list with 200+ sessions across 4 agents, single transcript with 1,000+ events / large diffs / huge tool outputs — verify initial load latency, scroll FPS, and memory.
- [ ] **Error & offline resilience:** Missing CLIs, corrupted/truncated JSONL files, locked sessions (external Codex/Claude/Copilot/Agy window active), sudden CLI crash mid-turn, port `23333` already taken by another VS Code window.
- [ ] **Fresh-install onboarding UX:** First-time user with no API key / only 1 CLI installed / zero sessions — verify empty states, Doctor panel guidance, and `Configure ...` commands work smoothly.
- [ ] **Code-splitting & caching headers for `/podium`:** Check `Cache-Control` headers (`immutable` on hashed `/podium/assets/*`, `no-cache` on `index.html`) so Dev Tunnel mobile loads stay fast and never serve stale bundles after extension updates.
