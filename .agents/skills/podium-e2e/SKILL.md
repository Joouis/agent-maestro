---
name: podium-e2e
description: Run an automated browser E2E test of Agent Maestro Podium (/podium) using @playwright/cli against a VS Code Insiders development host on port 33333 while executing real Codex CLI and Claude Code tasks. Verifies initial session discovery, zero-refresh real-time session & transcript streaming (user message, tool calls, assistant reply), Phase 2 Codex interactive control (Composer send/steer, Stop interrupt, daemon attach, writer-lock conflict busy state & Retry recovery), Phase 3a Claude Code integration (live watch, managed follow-up, session-scoped approval card, unified Stop interrupt, external PID conflict & Retry recovery), Phase 3b opt-in Claude PermissionRequest HTTP hook & Away Mode (one-click install/uninstall, Away OFF pass-through, Away ON remote approval/decline/cancel, return-to-desk local resolution clearing card, tunnel-header rejection, restart rebind), mobile responsiveness, and clean teardown. Opt-in only — consumes live Copilot model quota.
---

# Agent Maestro Podium Live Browser E2E Test

Run this workflow when explicitly requested to verify Podium's real-time web UI and Phase 2 interactive control end to end. It launches VS Code Insiders with the candidate extension on port `33333` (never disturbing `:23333`), opens `http://127.0.0.1:33333/podium` in a real browser via `@playwright/cli`, runs a real **persistent** `codex exec` task (no `--ephemeral`), exercises live streaming + Composer follow-up / Stop / lock-conflict recovery, and asserts that the page updates live **without refreshing**.

## Defaults

- **Proxy port:** `33333` (isolated Insiders host; never stop or target `:23333`).
- **Browser automation:** `pnpm dlx @playwright/cli` with dedicated session `-s=podium-e2e` (never adds Playwright to repo `package.json`).
- **Browser selection (auto):**
  1. If a local system browser (`google-chrome`, `chromium`, `microsoft-edge`, or macOS Chrome/Edge app) is available in the current OS environment, pass `--browser chrome` or `--browser msedge`.
  2. Otherwise (e.g., WSL/Linux container without a native Linux browser), install Playwright's lightweight headless shell once (`pnpm dlx @playwright/cli install-browser chromium --only-shell` — cached under `~/.cache/ms-playwright/chromium_headless_shell-*`) and pass a small `--config` JSON pointing `browser.launchOptions.executablePath` to that `chrome-headless-shell` binary (note: `@playwright/cli`'s default `open` looks for full Chrome/chrome-for-testing unless `executablePath` is set).
- **Codex session storage:** Uses the real `~/.codex/sessions` directory (so the live-watch path matches production Codex CLI/Desktop behavior).
- **Fixture workspace:** `../vscode` (sibling checkout) or the current repo root in `--sandbox read-only` mode so no repo files are modified.

## Process

### 1. Pre-flight checks & build

1. Build both the extension and web SPA:
   ```bash
   pnpm build:prod
   ```
2. Verify port `33333` is free (`ss -tlnp | grep 33333` or `lsof -i :33333`). Never stop `:23333`.
3. Verify `codex --version` is available and check whether a browser is ready:
   - If native Chrome/Edge exists in the OS environment, note `--browser chrome` / `--browser msedge`.
   - Else check `~/.cache/ms-playwright/chromium_headless_shell-*`; if absent, run `pnpm dlx @playwright/cli install-browser chromium --only-shell`.

### 2. Launch isolated VS Code Insiders host on `:33333`

Launch VS Code Insiders loading the current repo via `--extensionDevelopmentPath`:

- Ensure `AGENT_MAESTRO_PROXY_PORT=33333` (or confirm Insiders User settings already have `"agent-maestro.proxyServerPort": 33333`).
- On WSL, pass `</dev/null` when invoking Windows `code-insiders` so stdin does not hang.
- Wait until all three checks return HTTP `200`:
  - `GET http://127.0.0.1:33333/health`
  - `GET http://127.0.0.1:33333/podium` (HTML shell)
  - `GET http://127.0.0.1:33333/api/v1/lm/chatModels` (pick an available `gpt-*` model for Codex)
- Also verify `GET http://127.0.0.1:33333/` returns `302` with `Location: /podium`.
- Check `GET http://127.0.0.1:33333/api/v1/auth/status`. If `authRequired && !authenticated`, the user must supply the Admin API Key to test the login form; otherwise Podium opens directly.

### 3. Open `/podium` with `@playwright/cli` and verify baseline UI

Use a named session `-s=podium-e2e` and write any temporary snapshots/screenshots into a `mktemp -d` folder (never pollute the repo root):

1. Open Podium at desktop size:
   ```bash
   PW="pnpm dlx @playwright/cli -s=podium-e2e"
   # Native browser option:
   $PW open --browser=chrome http://127.0.0.1:33333/podium
   # Or headless-shell option (write a temp config pointing to chrome-headless-shell):
   SHELL_BIN=$(ls ~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell | head -n 1)
   cat > "$TMPDIR/pw.config.json" <<EOF
   {"browser":{"browserName":"chromium","launchOptions":{"headless":true,"executablePath":"${SHELL_BIN}"}}}
   EOF
   $PW open --config="$TMPDIR/pw.config.json" http://127.0.0.1:33333/podium
   $PW resize 1280 800
   ```
   (Pass `--headed` with a native browser if the user wants to watch interactively.)
2. Verify baseline state:
   - Run `$PW snapshot` — confirm the sidebar shows **Podium**, connection indicator shows **Live**, and existing sessions (if any) are rendered.
   - Run `$PW console error` — assert **zero** console errors.
   - Run `$PW requests` — confirm `/api/v1/auth/status`, `/api/v1/agents`, `/api/v1/sessions`, and `/api/v1/events` succeeded (`200`).
   - If historical sessions exist, click one via `$PW click <ref>` and verify its transcript renders cleanly (no React errors).

### 4. Run a live persistent Codex CLI task & verify zero-refresh updates

Pick a unique marker string (e.g., `PODIUM_LIVE_TEST_<timestamp>`) so you can unambiguously locate the new session and its messages on the page.

1. Start a short, real, multi-step **read-only** `codex exec` task **in the background** pointing at `:33333` — **do NOT pass `--ephemeral`** (ephemeral mode skips writing `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`):
   ```bash
   PROMPT="Tag ${MARKER}: Inspect package.json and src/server/ProxyServer.ts (use a shell command to read the first 40 lines of each), then summarize in 2 concise bullets what port Agent Maestro listens on and what /podium serves."
   codex exec \
     --ignore-user-config \
     --sandbox read-only \
     --config 'model_provider="am"' \
     --config 'model_providers.am.name="Agent Maestro"' \
     --config 'model_providers.am.base_url="http://127.0.0.1:33333/api/openai/v1"' \
     --config 'model_providers.am.wire_api="responses"' \
     --config "model=\"${GPT_MODEL}\"" \
     --json \
     "$PROMPT"
   ```
2. **Without calling `reload`**, poll `$PW snapshot` / `$PW find "$MARKER"` every ~2–3 seconds while Codex runs:
   - Assert the new session with `$MARKER` appears automatically in the left sidebar via `/api/v1/events` SSE (`session_upsert`).
   - Click the new session in the sidebar (`$PW click <ref>`).
   - Capture mid-flight evidence: verify the **Running** indicator, user message (`$MARKER`), and incoming tool call card(s) (`shell`) appear automatically without page reload.
   - Take a screenshot (`$PW screenshot --filename ...`) during or right after completion.
   - Click a collapsed tool card (`$PW click <ref>`) to verify it expands and displays `Input` / `Output` and `exit 0`.
3. Once `codex exec` exits `0`, confirm (still without reloading):
   - The final assistant Markdown reply appears in the transcript pane.
   - The **Running** status transitions back to idle (`task_complete`).
   - `$PW console error` remains empty.
4. _(Phase 2 — Interactive Control: Mode A `attached`, Mode B `managed`, Interrupt, Approval & Lock Conflict)_ Verify all Phase 2 control paths directly from the browser UI (without reloading):
   - **Mode B (`managed`) — Follow-up via Composer on an unlocked session**:
     - Type a follow-up prompt (e.g., `Tag <FOLLOWUP>: reply with just the word PONG`) into the Podium Composer textarea and click **Send**. Confirm:
       - `POST /api/v1/sessions/<id>/messages` returns `200` (`action: "started"`).
       - Header mode badge transitions to **Managed**, status shows **Running**, and the new user message + assistant `PONG` reply stream into the transcript automatically.
       - Status returns to idle once the turn completes.
   - **Mode B (`managed`) — Interrupt via Stop button**:
     - Send a prompt instructing Codex to run a shell command `sleep 30`, wait until status shows **Running** and the **Stop** button appears, click **Stop**, and verify `POST /api/v1/sessions/<id>/interrupt` returns `200` and the turn aborts cleanly back to idle.
   - **Mode A (`attached`, Unix/macOS) — Shared `codex app-server daemon` co-control**:
     - Start the official local daemon (`codex app-server daemon start`), or use it if already running (remember whether it was started by the test so Step 5 stops it only if the test started it).
     - Load a persistent Codex thread into the daemon from a peer client (e.g., connect over the daemon Unix WebSocket `<codexHome>/app-server-control/app-server-control.sock` and call `initialize` -> `initialized` -> `thread/resume` for that `threadId`, verifying it appears in `thread/loaded/list`).
     - Select that thread in `/podium`, send a follow-up message from the Composer, and confirm:
       - Header mode badge transitions to **Attached** (not `Managed` and not `Busy`).
       - Both `/podium` and the peer daemon client receive the turn live without any writer-lock conflict (`409`).
     - Also select a **second unloaded** thread (NOT in the daemon's `thread/loaded/list`), send a follow-up from `/podium`, and verify it uses **Managed** (NOT `Attached`) — confirming AM never leaks permanent locks into the shared daemon for unloaded threads.
   - **Writer-lock conflict (`409 session_busy`) & Retry recovery**:
     - Spawn a separate private `codex app-server --stdio` holding a fresh thread open (`initialize` -> `initialized` -> `thread/resume` for that `threadId`). Attempt to send a message from Podium's Composer and confirm:
       - `POST /api/v1/sessions/<id>/messages` returns `409`.
       - Composer becomes disabled with lock icon, busy placeholder, **Busy · live watch** badge, and a **Retry** button while preserving the user's draft text.
       - Terminate the external lock holder, click **Retry**, click **Send** again, and confirm the message succeeds (`200`) and streams normally.
   - **Approval card (`item/commandExecution/requestApproval`)**:
     - Note: `codex exec` always persists `approval_policy: "never"`. To seed a thread that asks for approvals, start a fresh thread via `codex app-server --stdio` calling `thread/start` with `{ cwd, approvalPolicy: "on-request", sandbox: "read-only" }`, run one short harmless turn so the rollout exists on disk, then exit the seed child so the lock releases.
     - Open that thread in `/podium` and send a prompt requesting an escalated shell command (e.g., `Run a shell command with elevated permissions (sandbox_permissions: require_escalated) to run 'echo PODIUM_APPROVED_CMD_OK' and return its stdout.`).
     - Confirm the amber approval card appears in the tray above Composer (`Approval needed` header badge + sidebar amber dot + `Accept` / `Accept for session` / `Decline` / `Cancel` buttons), click **Accept**, and verify the card dismisses cleanly and the command output streams into the transcript.
5. _(Phase 3a — Claude Code Live Watch & Managed Control)_ Verify Claude Code integration directly from the browser UI (without reloading), using an isolated temp `CLAUDE_CONFIG_DIR` (configured temporarily via Insiders `agent-maestro.claudeHome` so `~/.claude` stays clean, and restored in Step 5) pointing `ANTHROPIC_BASE_URL=http://127.0.0.1:33333/api/anthropic` and `ANTHROPIC_API_KEY=dummy`:
   - **Discovery & Live Watch**:
     - Run a real `claude -p "<MARKER>: inspect package.json and reply briefly"` task in the background with `CLAUDE_CONFIG_DIR=<tmpClaudeHome>`.
     - Confirm the new Claude session (`claude · cli` badge) appears automatically in the left sidebar alongside Codex sessions, and its user message, tool calls (e.g., `Read`), and final reply stream into the transcript without reloading.
   - **Managed Follow-up (`claude -p --resume <id>` stdio `stream-json`)**:
     - Send a follow-up from Podium's Composer (`reply with just the word CLAUDE_PONG`). Confirm `POST /api/v1/sessions/<id>/messages` returns `200` (`action: "started"`), header badge transitions to **Managed**, button stays **Send** (no Steer while running), and the reply streams cleanly back to idle.
   - **Inline Permission Approval Card (session-only actions)**:
     - Send a prompt that invokes a permission-gated tool (e.g., `Run bash command 'echo PODIUM_CLAUDE_APPROVED'`).
     - Confirm the amber approval card appears above Composer (`Approval needed`, `Accept` / `Decline` / `Cancel` — and `Accept for session` only when `destination: "session"` suggestions exist), click **Accept**, and confirm the card dismisses cleanly and the tool output streams in.
   - **Unified Stop Interrupt (`interrupt` control_request)**:
     - Send a prompt instructing Claude to run `sleep 20` via Bash; once approved/running, click **Stop**, confirm `POST /api/v1/sessions/<id>/interrupt` returns `200`, the turn transitions cleanly to **idle** (not `error`), and a subsequent follow-up still succeeds on the same session.
   - **External PID Conflict (`409 session_busy`) & Retry Recovery**:
     - Hold the session open with an external `claude` process (or live PID record in `<tmpClaudeHome>/sessions/<pid>.json` backed by a live process). Confirm Podium shows **Busy · live watch** and disables Composer with Lock + **Retry** (`409` on send); stop the external process, click **Retry**, send again, and confirm `200` recovery.
6. _(Phase 3b — Opt-in Claude PermissionRequest HTTP Hook & Away Mode)_ Using the same isolated temp `CLAUDE_CONFIG_DIR` (`agent-maestro.claudeHome`), verify remote external approvals directly in `/podium` (without reloading):
   - **Baseline & One-Click Install**:
     - Confirm the sidebar shows **Remote** (hook `not_installed`) and Away Mode is OFF by default.
     - Click **Remote** → **Enable Remote Approvals**; verify `<tmpClaudeHome>/settings.json` is written (`0o600` on POSIX) with `hooks.PermissionRequest` pointing at `http://127.0.0.1:33333/api/v1/hooks/claude/permission-request`, `X-Agent-Maestro-Hook-Secret`, and `allowedEnvVars: ["AGENT_MAESTRO_MANAGED_SESSION"]`.
   - **Away Mode OFF Pass-Through vs Away Mode ON Remote Decisions**:
     - Launch an external `claude -p` (no `--permission-prompt-tool`, same `CLAUDE_CONFIG_DIR`) requesting a gated `Bash` tool call while Away Mode is **OFF** → verify no card appears in `/podium` (hook returns `200 {}` immediately).
     - Toggle **Away: On** in `/podium` → launch external `claude -p` requesting a gated `Bash` command (`touch` / `echo`) → verify amber badge, **Attached** header label, and `InteractionCard` appear live → click **Accept** → verify tool executes and session finishes cleanly. Repeat to verify **Decline** (`interrupt: false`).
   - **Return-to-Desk Local Resolution (`resolved_elsewhere`)**:
     - Launch an external `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` (simulating an interactive CLI/Desktop host alongside the HTTP hook) with Away Mode **ON**. Wait for the approval card to appear in `/podium`, then answer `allow` directly on the external host's stdin → confirm the `/podium` card dismisses automatically within ≤2 s without clicking in the browser.
   - **Tunnel-Header Rejection & Clean Removal**:
     - Verify a loopback `POST /api/v1/hooks/claude/permission-request` carrying `X-Forwarded-For` / `X-Forwarded-Host: test.devtunnels.ms` / `X-Forwarded-Port: 443` is rejected with `403`.
     - Open hook settings → click **Remove Hook** → verify `<tmpClaudeHome>/settings.json` has `hooks` cleanly removed, Away Mode resets to OFF, and replaying the old secret returns `401`.
7. Test responsive mobile viewport:
   - `$PW resize 390 844`, verify single-column transcript view + Composer + Back button (`aria-label="Back to sessions"`), click Back, and confirm the sidebar returns.

### 5. Cleanup and report

1. Close the Playwright browser session:
   ```bash
   pnpm dlx @playwright/cli -s=podium-e2e close
   ```
2. Stop the `codex app-server daemon` (`codex app-server daemon stop`) **only if this test started it**, and confirm no leftover `codex app-server` (including `pid-update-loop` updater helpers from temp/test runs) or test `claude` child processes remain.
3. Stop only the test-owned VS Code Insiders server on `:33333` and verify port `33333` is no longer listening while `:23333` remains untouched.
4. Restore Insiders `settings.json` (removing any temporary `agent-maestro.claudeHome` override) and remove temporary screenshot/log/Claude-home directories created for the run (keep or report any generated `~/.codex/sessions/.../rollout-*.jsonl` paths).
5. Report a concise verification table covering:
   - Browser engine used, Insiders version & port, Codex & Claude versions/models
   - Baseline checks (`/` redirect, `/podium`, console errors, SSE `/api/v1/events`)
   - Live update timeline (session auto-appeared without reload, tool card streamed & expanded, final reply streamed, status `running -> idle`)
   - Phase 2 Codex interactive checks: Mode A (`Attached` co-control on daemon-loaded thread + unloaded thread staying `Managed`), Mode B (`Managed` Send + `Stop` interrupt), writer-lock `409` busy UI + Retry recovery, approval card
   - Phase 3a Claude Code checks: discovery & live watch, `Managed` follow-up, inline approval card, unified `Stop` interrupt + post-stop follow-up, external PID `409` busy UI + Retry recovery
   - Phase 3b Claude Hook & Away Mode checks: one-click install (`0o600`), Away OFF pass-through, Away ON live Accept/Decline, return-to-desk local answer auto-clearing card (`resolved_elsewhere`), Dev Tunnel `X-Forwarded-*` `403` rejection, Remove Hook cleanup & `401` secret revocation
   - Mobile layout check and cleanup confirmation.
