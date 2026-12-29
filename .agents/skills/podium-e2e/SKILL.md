---
name: podium-e2e
description: Run Podium browser smoke tests before review or the full live regression on request. Use Playwright against an isolated VS Code development host, verify real Codex and Copilot external idle replies, managed sessions, Claude and Antigravity behavior, remote endpoints, notifications and mobile layouts. Live providers consume quota.
---

# Agent Maestro Podium Live Browser E2E Test

Use a real browser and an isolated host. Follow the scope the user requested. Run the relevant smoke checks on the candidate **before** handing Podium changes to review-council. Rerun affected checks after fixes. Keep separate results for a live model, a real client with simulated model responses, and a synthetic session. Never report a skipped case as passing.

## Focused smoke or full regression

For a focused smoke run, perform steps 1–3, the affected scenarios in step 4 and cleanup in step 5. For idle replies use the checklist below, including a mobile viewport and an authenticated peer. For a full regression cover every step, including managed controls, permission prompts and notifications. Keep generated keys, screenshots, transcripts and browser profiles in private scratch storage. A fresh Insiders profile may have no models. In that case use a test-owned loopback model fixture to exercise the native clients, identify that limitation and report any missing live coverage.

### Idle replies to an external session

1. Open Podium **before** starting a test-owned external client. Watch its session appear over SSE. Verify live history and wait for the original turn to finish. Keep its owner open. Do not reuse an active review, another user's thread or an unrelated session. For a real Desktop test, use a separately authorized test conversation and track its exact native ID for cleanup.
2. On macOS test Codex CLI in a private interactive terminal and Codex Desktop separately. Check the selected writer, a completed last turn and an empty native queue. A background exec task or standalone app-server holding a lock is not an interactive TUI. An idle label inferred from file age is insufficient. Do not resume, take over, or directly edit the rollout. A CLI-only queue probe is useful preflight but does not test the Podium button.
3. Use a separate temporary Copilot home shared by the test host and client. In local **Environment Doctor** check Install and Repair, a private connector file and activation after the user explicitly allows the extension. On CLI 1.0.126+ the experimental preference may persist. Keep that change inside the fixture. Check CLI and Desktop individually when available. Wait for the connector to observe an idle event. A Desktop-only installation must not require a CLI executable for connected replies.
4. Select the exact session. Wait for an enabled **Message input**. Verify the placeholder reads **Work with Codex** or **Work with Copilot** only when idle and ready. Check that it stays blank while checking, submitting, running or locked. Send a unique harmless marker once using the existing button. Inspect the POST to the session's messages route for `mode: "externalReply"` and a submitted receipt. Check that one matching user message and one reply appear on the original session and in Podium without reload. Never retry an ambiguous write. Record native acceptance separately from confirmed pickup. For Codex verify a blank disabled input and a dashed bubble. After acceptance, the dashed border begins pulsing. Check that one solid message replaces the preview. The same round button stays in place through the echo, running status and reply check. It shows a spinner while waiting, Stop where supported and an arrow when ready. Verify failure and Retry recovery, and check that reduced motion keeps the indicators still. For Copilot verify the input stays blank and disabled until pickup and the submission receipt reaches screen readers. For a simulated idle reply, rotate the offer on the same client and turn, then verify one explicit send uses the current offer without prompting. Change the owner or turn and confirm review is required. Never send a real message for this simulation.
5. Repeat via an Admin-authenticated peer and at 390 × 844. Check the destination ID, one turn, no horizontal overflow and Back navigation. Test stale state, duplicate requests, pending interactions, lost acknowledgments, invalid credentials and older peers with isolated fixtures or regression tests. Verify a dropped connection cannot initiate managed takeover. Check ordinary Send on unlocked history and existing Stop, Retry and Fork behavior for regressions.
6. Remove only test-owned connectors in local Doctor, check credential revocation, release test processes and remove endpoint registrations. Archive any test thread as requested. Report each client's version, idle evidence, actual receipt, same-thread result, skipped checks and remaining uncertainty. Never record raw credentials or live personal prompts.

## Defaults

- **Proxy port:** `33333` (isolated Insiders host; never stop or target `:23333`).
- **Browser automation:** `pnpm dlx @playwright/cli` with dedicated session `-s=podium-e2e` (never adds Playwright to repo `package.json`).
- **Browser selection (auto):**
  1. If a local system browser (`google-chrome`, `chromium`, `microsoft-edge`, or macOS Chrome/Edge app) is available in the current OS environment, pass `--browser chrome` or `--browser msedge`.
  2. Otherwise (e.g., WSL/Linux container without a native Linux browser), install Playwright's lightweight headless shell once (`pnpm dlx @playwright/cli install-browser chromium --only-shell` — cached under `~/.cache/ms-playwright/chromium_headless_shell-*`) and pass a small `--config` JSON pointing `browser.launchOptions.executablePath` to that `chrome-headless-shell` binary (note: `@playwright/cli`'s default `open` looks for full Chrome/chrome-for-testing unless `executablePath` is set).
- **Codex session storage.** Prefer a dedicated `CODEX_HOME` shared by the client and the test host. For an explicitly requested Desktop test with the normal profile, limit actions to the designated thread and keep that host private.
- **Fixture workspace:** `../vscode` (sibling checkout) or the current repo root in `--sandbox read-only` mode so no repo files are modified.

## Process

### 1. Pre-flight checks & build

1. Build both the extension and web SPA:
   ```bash
   pnpm build:prod
   ```
2. Verify ports `33333` and `33334` are free (`ss -tlnp | grep -E '33333|33334'` or `lsof -i :33333 -i :33334`). Never stop `:23333`.
3. Verify `codex --version` is available and check whether a browser is ready:
   - If native Chrome/Edge exists in the OS environment, note `--browser chrome` / `--browser msedge`.
   - Else check `~/.cache/ms-playwright/chromium_headless_shell-*`; if absent, run `pnpm dlx @playwright/cli install-browser chromium --only-shell`.

### 2. Launch isolated VS Code Insiders host on `:33333`

Launch VS Code Insiders loading the current repo via `--extensionDevelopmentPath`:

- Set `AGENT_MAESTRO_PROXY_PORT=33333` and `AGENT_MAESTRO_E2E_LOOPBACK=1` on the development host. Use private `--user-data-dir` and `--extensions-dir` paths. Configure temporary agent homes in that profile. Do not change the user’s normal profile.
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
   - Capture the sidebar's **Running** indicator, user message (`$MARKER`) and inline tool rows without reloading. The transcript header shows the agent and working directory without a running badge, control mode label or normal connection badge. Check that a dropped stream shows a single connection notice and that recovery clears it. Check that **Working…** remains readable with reduced motion. The activity stays inline while the answer arrives.
   - Take a screenshot (`$PW screenshot --filename ...`) during or right after completion.
   - Click a collapsed tool card (`$PW click <ref>`) to verify it expands and displays `Input` / `Output` and `exit 0`.
3. Once `codex exec` exits `0`, confirm (still without reloading):
   - The final assistant Markdown reply appears in the transcript pane.
   - The sidebar returns to idle (`task_complete`). A confirmed turn with an answer and work shows one **Worked for** or **View activity** button above its reply. Expand it using the keyboard. Check **Failed** and **Stopped** with fixtures and verify partial replies stay visible.
   - `$PW console error` remains empty.
4. _(Phase 2 — Interactive Control: Mode A `attached`, Mode B `managed`, Interrupt, Approval & Lock Conflict)_ Verify all Phase 2 control paths directly from the browser UI (without reloading):
   - In a synthetic running Codex session supporting Stop and Steer, verify one round button throughout. Empty or whitespace-only input shows Stop. Typing shows the send arrow for Steer. Clearing the draft or successfully steering restores Stop while the turn is still running. Verify steering never calls the interrupt endpoint.
   - Draft a steer during turn A. Switch conversations and return during turn B. Confirm review is required, confirmation alone sends nothing, and a subsequent explicit steer carries B’s `expectedTurnId`. A stale A submission must be rejected without starting a turn.
   - **Mode B (`managed`) — Follow-up via Composer on an unlocked session**:
     - Type a follow-up prompt (e.g., `Tag <FOLLOWUP>: reply with just the word PONG`) into the Podium Composer textarea and click **Send**. Confirm:
       - `POST /api/v1/sessions/<id>/messages` returns `200` (`action: "started"`).
       - The session reports `controlMode: "managed"`, the sidebar shows **Running**, and the new user message + assistant `PONG` reply stream into the transcript automatically.
       - Status returns to idle once the turn completes.
   - **Mode B (`managed`) — Interrupt via Stop button**:
     - Send a prompt instructing Codex to run a shell command `sleep 30`, wait until the sidebar shows **Running** and the **Stop** button appears, click **Stop**, and verify `POST /api/v1/sessions/<id>/interrupt` returns `200` and the turn aborts cleanly back to idle.
   - **Mode A (`attached`, Unix/macOS) — Shared `codex app-server daemon` co-control**:
     - Start the official local daemon (`codex app-server daemon start`), or use it if already running (remember whether it was started by the test so Step 5 stops it only if the test started it).
     - Load a persistent Codex thread into the daemon from a peer client (e.g., connect over the daemon Unix WebSocket `<codexHome>/app-server-control/app-server-control.sock` and call `initialize` -> `initialized` -> `thread/resume` for that `threadId`, verifying it appears in `thread/loaded/list`).
     - Select that thread in `/podium`, send a follow-up message from the Composer, and confirm:
       - Check `controlMode: "attached"` in the session response and the **Attached** agent tooltip.
       - Both `/podium` and the peer daemon client receive the turn live without any writer-lock conflict (`409`).
     - Also select a **second unloaded** thread (NOT in the daemon's `thread/loaded/list`), send a follow-up from `/podium`, and verify it uses **Managed** (NOT `Attached`) — confirming AM never leaks permanent locks into the shared daemon for unloaded threads.
   - **Writer-lock conflict (`409 session_busy`) & Retry recovery**:
     - Spawn a separate private `codex app-server --stdio` holding a fresh thread open (`initialize` -> `initialized` -> `thread/resume` for that `threadId`). Attempt to send a message from Podium's Composer and confirm:
       - `POST /api/v1/sessions/<id>/messages` returns `409`.
       - Composer becomes disabled with a lock icon, a blank placeholder, a lock reason tooltip and a **Retry** button while preserving the user's draft text.
       - Terminate the external lock holder, click **Retry**, click **Send** again, and confirm the message succeeds (`200`) and streams normally.
   - **Approval card (`item/commandExecution/requestApproval`)**:
     - Note: `codex exec` always persists `approval_policy: "never"`. To seed a thread that asks for approvals, start a fresh thread via `codex app-server --stdio` calling `thread/start` with `{ cwd, approvalPolicy: "on-request", sandbox: "read-only" }`, run one short harmless turn so the rollout exists on disk, then exit the seed child so the lock releases.
     - Open that thread in `/podium` and send a prompt requesting an escalated shell command (e.g., `Run a shell command with elevated permissions (sandbox_permissions: require_escalated) to run 'echo PODIUM_APPROVED_CMD_OK' and return its stdout.`).
     - Confirm the amber approval card appears in the tray above Composer (`Approval needed` header badge + sidebar amber dot + inline `Allow for session` / `Allow once` / `Decline` buttons, with **Stop** in the composer to cancel the turn), click **Allow once**, and verify the card dismisses cleanly and the command output streams into the transcript.
5. _(Phase 3a — Claude Code Live Watch & Managed Control)_ Verify Claude Code integration directly from the browser UI (without reloading), using an isolated temp `CLAUDE_CONFIG_DIR` (configured temporarily via Insiders `agent-maestro.claudeHome` so `~/.claude` stays clean, and restored in Step 5) pointing `ANTHROPIC_BASE_URL=http://127.0.0.1:33333/api/anthropic` and `ANTHROPIC_API_KEY=dummy`:
   - **Discovery & Live Watch**:
     - Run a real `claude -p "<MARKER>: inspect package.json and reply briefly"` task in the background with `CLAUDE_CONFIG_DIR=<tmpClaudeHome>`.
     - Confirm the new Claude session (`claude · cli` badge) appears automatically in the left sidebar alongside Codex sessions, and its user message, tool calls (e.g., `Read`), and final reply stream into the transcript without reloading.
   - **Managed Follow-up (`claude -p --resume <id>` stdio `stream-json`)**:
     - Send a follow-up from Podium's Composer (`reply with just the word CLAUDE_PONG`). Confirm `POST /api/v1/sessions/<id>/messages` returns `200` (`action: "started"`), the session reports `controlMode: "managed"`, button stays **Send** (no Steer while running), and the reply streams cleanly back to idle.
   - **Inline Permission Approval Card (session-only actions)**:
     - Send a prompt that invokes a permission-gated tool (e.g., `Run bash command 'echo PODIUM_CLAUDE_APPROVED'`).
     - Confirm the amber approval card appears above Composer (`Approval needed`, `Accept` / `Decline` / `Cancel` — and `Accept for session` only when `destination: "session"` suggestions exist), click **Accept**, and confirm the card dismisses cleanly and the tool output streams in.
   - **Unified Stop Interrupt (`interrupt` control_request)**:
     - Send a prompt instructing Claude to run `sleep 20` via Bash; once approved/running, click **Stop**, confirm `POST /api/v1/sessions/<id>/interrupt` returns `200`, the turn transitions cleanly to **idle** (not `error`), and a subsequent follow-up still succeeds on the same session.
   - **External PID Conflict (`409 session_busy`) & Retry Recovery**:
     - Hold the session open with an external `claude` process (or live PID record in `<tmpClaudeHome>/sessions/<pid>.json` backed by a live process). Confirm Podium disables Composer with Lock + **Retry** (`409` on send); stop the external process, click **Retry**, send again, and confirm `200` recovery.
6. _(Phase 3b — Opt-in Claude PermissionRequest HTTP Hook & Away Mode)_ Using the same isolated temp `CLAUDE_CONFIG_DIR` (`agent-maestro.claudeHome`), verify remote external approvals directly in `/podium` (without reloading):
   - **Baseline & Contextual Opt-In Install**:
     - Confirm the sidebar header omits a permanent **Remote** button when `claudeHook.state === "not_installed"` and Away Mode is OFF by default.
     - Open a busy external Claude session and click **Enable remote approvals** in the contextual Composer banner → **Enable Remote Approvals** in the modal; verify `<tmpClaudeHome>/settings.json` is written (`0o600` on POSIX) with `hooks.PermissionRequest` pointing at `http://127.0.0.1:33333/api/v1/hooks/claude/permission-request`, `X-Agent-Maestro-Hook-Secret`, and `allowedEnvVars: ["AGENT_MAESTRO_MANAGED_SESSION"]`, and confirm the sidebar header now displays **Away: Off** + settings gear.
   - **Away Mode OFF Pass-Through vs Away Mode ON Remote Decisions**:
     - Launch an external `claude -p` (no `--permission-prompt-tool`, same `CLAUDE_CONFIG_DIR`) requesting a gated `Bash` tool call while Away Mode is **OFF** → verify no card appears in `/podium` (hook returns `200 {}` immediately).
     - Toggle **Away: On** in `/podium` → launch external `claude -p` requesting a gated `Bash` command (`touch` / `echo`) → verify amber badge, `controlMode: "attached"` in the session response, and `InteractionCard` appear live → click **Accept** → verify tool executes and session finishes cleanly. Repeat to verify **Decline** (`interrupt: false`).
   - **Return-to-Desk Local Resolution (`resolved_elsewhere`)**:
     - Launch an external `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` (simulating an interactive CLI/Desktop host alongside the HTTP hook) with Away Mode **ON**. Wait for the approval card to appear in `/podium`, then answer `allow` directly on the external host's stdin → confirm the `/podium` card dismisses automatically within ≤2 s without clicking in the browser.
   - **Tunnel-Header Rejection & Clean Removal**:
     - Verify a loopback `POST /api/v1/hooks/claude/permission-request` carrying `X-Forwarded-For` / `X-Forwarded-Host: test.devtunnels.ms` / `X-Forwarded-Port: 443` is rejected with `403`.
     - Open hook settings → click **Remove Hook** → verify `<tmpClaudeHome>/settings.json` has `hooks` cleanly removed, Away Mode resets to OFF, sidebar header returns to hiding the Remote button, and replaying the old secret returns `401`.
7. _(Phase 4a — GitHub Copilot CLI ACP Live Watch & Managed Control)_ Using an isolated temp `COPILOT_HOME` (configured temporarily via Insiders `agent-maestro.copilotHome` so `~/.copilot/session-state/` stays clean, and restored in Step 5):
   - **Discovery & Live Watch**:
     - Seed a real external `COPILOT_HOME=<tmpCopilotHome> copilot -p "<MARKER>: inspect package.json and reply briefly" --allow-all-tools` task (note: `--allow-all-tools` is only used on the non-interactive seed command; Podium's managed `copilot --acp` never passes it).
     - Confirm the new session (`copilot · cli` badge) appears automatically in the left sidebar without reloading and its user prompt + reply stream cleanly.
   - **Managed ACP Follow-up (`copilot --acp`)**:
     - Send a follow-up from Podium's Composer (`reply with just the word COPILOT_PONG`). Confirm `POST /api/v1/sessions/<id>/messages` returns `200` (`action: "started"`), the session reports `controlMode: "managed"`, and `COPILOT_PONG` streams back to idle.
   - **Inline ACP Permission Card & Stop Interrupt**:
     - Send a prompt requesting a permission-gated shell command (e.g., `Run bash command 'echo PODIUM_COPILOT_APPROVED' and reply with its output`). Confirm the amber approval card appears above Composer (`Approval needed`, `Accept` / `Decline` / `Cancel turn` and **Allow and remember** only for `allow_always`), click **Accept**, and confirm the card dismisses cleanly and the output streams in.
     - Send a prompt instructing Copilot to run `sleep 25` via shell; once approved/running, click **Stop**, confirm `POST /api/v1/sessions/<id>/interrupt` returns `200`, and the turn returns to **idle**.
   - **External `inuse.<pid>.lock` Conflict (`409 session_busy`) & Retry Recovery**:
     - Hold a live background process PID and create `<tmpCopilotHome>/session-state/<nativeId>/inuse.<pid>.lock`. Refresh / check session in `/podium` → confirm a disabled Composer with Lock + **Retry**, clicking **Retry** while still alive keeps Composer disabled and displays the lock notice, and `POST /messages` returns `409`. Terminate the holder process, click **Retry**, send a quick follow-up, and confirm `200` recovery.
8. _(Phase 4b — Antigravity CLI (`agy`) ACP Live Watch & Managed Control)_ Using the default `~/.gemini/antigravity-cli` (never disturbing any unrelated active `agy` sessions, and cleaning up only the dedicated probe session afterwards):
   - **Discovery & Live Watch**:
     - Seed a dedicated probe session via `agy -p "<MARKER>: reply with just AGY_SEED_OK"` (capture its conversation ID from the newly created `brain/<id>` / `agy conversations list`).
     - Confirm the probe session (`agy · cli` badge) appears automatically in `/podium` without reloading, with `<USER_REQUEST>` cleanly unwrapped (no raw XML tags in the transcript) and `AGY_SEED_OK` rendered.
   - **Managed ACP Follow-up (`agy acp --stdio`)**:
     - Send a follow-up from Podium's Composer (`reply with just the word AGY_PONG`). Confirm `POST /api/v1/sessions/<id>/messages` returns `200` (`action: "started"`), the session reports `controlMode: "managed"`, and `AGY_PONG` streams cleanly back to idle.
   - **Inline ACP Permission Card & Stop Interrupt**:
     - Send a prompt requesting a permission-gated shell command (e.g., `Run the shell command 'echo PODIUM_AGY_APPROVED' and return its stdout`). Confirm the amber approval card appears (`Accept` / `Decline` / `Cancel`, no **Allow and remember** when only `allow_once`/`reject_once` are offered), click **Accept**, and verify execution completes.
     - Send a prompt instructing `agy` to run `sleep 25`; once approved/running, click **Stop**, confirm `POST /api/v1/sessions/<id>/interrupt` returns `200`, and verify the turn returns to **idle**.
   - **External `flock` Presence Lock Conflict (`409 session_busy`) & Retry Recovery**:
     - Hold an OS `flock` on `~/.gemini/antigravity-cli/presence/<probeId>.lock` (e.g. `flock <lockPath> sleep 60 &`). Confirm `/podium` shows the Composer disabled with Lock + **Retry**, clicking **Retry** while locked keeps Composer disabled with lock notice, and `POST /messages` returns `409`. Release the `flock` process, click **Retry**, send a follow-up, and confirm `200` recovery.
   - **Multi-Agent Filter Strip & Claude Remote Gating**:
     - With 2+ distinct agents visible in `/podium`, verify the compact filter pill strip (`All`, `Codex`, `Claude`, `Copilot`, `Agy`) renders under the search box, clicking a pill filters the session list accurately, typing `agy` in the search box matches `antigravity` sessions, and clicking `All` restores the full list.
   - **Probe Cleanup**:
     - Delete ONLY the test probe conversation via `agy conversations clean --yes <probeId>` (note `--yes` comes before `<probeId>`).
9. _(New Chat — Multi-Agent Session Creation)_ Before opening Draft View, configure the isolated temp `CODEX_HOME` (via Insiders `agent-maestro.codexHome`, restored in Step 5.4) with a minimal `config.toml` pointing `model_provider = "am"` to `http://127.0.0.1:33333/api/openai/v1`, `wire_api = "responses"`, `model = "${GPT_MODEL}"`, and—when `:33333` requires API-key auth—`env_key` pointing to a test API-key env var inherited by the Insiders host; restart the `:33333` test proxy (and reload `/podium`) once after switching `codexHome` so neither a real-home daemon client nor a cached 60s Codex catalog from `~/.codex` is reused. Then verify Draft View, workspace boundary enforcement, and real CLI session creation directly from the browser UI (without reloading):
   - **Draft View, Config Coupling & Security Boundaries (zero model quota)**:
     - With simulated requests in both **Initial prompt** and **Message input**, verify that `Shift+Enter` inserts a line break and confirming an IME candidate sends nothing. On desktop, `Enter` submits once. With a coarse primary pointer, `Enter` inserts a line break. Tap Send or use `Ctrl+Enter` or `Cmd+Enter` to submit once with both lines intact.
     - Click the sidebar **New chat** button (and verify `Alt+N` when focus is outside inputs) to open Draft View; confirm eligible agents are enabled while unavailable/cross-OS agents are disabled with a warning tooltip.
     - Open the **Workspace** picker (`GET /api/v1/podium/workspaces`), verify open VS Code workspace folders and eligible recent projects render cleanly, switch to **Browse folders** (`GET /api/v1/podium/directories`), and confirm `..` is hidden at the open workspace root (`parent: null`) when `agent-maestro.allowOutsideWorkspaceAccess` is `false`.
     - Verify an outside-workspace `POST /api/v1/sessions` returns `403` with `code: "workspace_forbidden"`, displays an inline error in Draft View, and **never** logs the user out or triggers the auth screen (zero new `GET /api/v1/auth/status` requests). Separately verify at the API level that `POST /api/v1/workspace/updateWorkspaceFolders` returns `403` with `code: "workspace_forbidden"` when `agent-maestro.allowOutsideWorkspaceAccess` is `false`.
     - Switch across agents to confirm `GET /api/v1/agents/:agentId/config-options` populates model/effort/permission controls and switching to a model with `supportedEfforts: []` hides/clears effort. Verify each new draft starts with a safe permission mode even if the catalog defaults to an elevated one. With a valid workspace and prompt, select a **High risk** mode. Check that the toolbar turns amber and **Start new chat** stays enabled without a second warning or checkbox. Verify selection alone sends nothing. Reload without submitting and check the safe default returns.
     - On a temporary primary, choose a model and effort, then reopen New Chat in a fresh browser context. Verify the pair comes from the primary's `~/.agent-maestro/podium.json` even if the remote model list is delayed. A different agent should retain its own choice or default. Check that changing permissions and opening an existing session leave the saved pair unchanged. Test with a temporary home only.
   - **Real Multi-Agent Creation, Optimistic-to-Live Streaming & Follow-up**:
     - **Codex** (using the isolated `<tmpCodexHome>` configured above so `codex app-server --stdio` routes strictly to `:33333` and never touches `:23333` or `~/.codex`): Select Codex + `${GPT_MODEL}` + an open workspace folder, submit a short read-only echo prompt (e.g., `Tag <MARKER>_NEW_CODEX: reply with just NEW_CODEX_OK`). Confirm `POST /api/v1/sessions` returns `201`, the managed turn hits `:33333`, the optimistic user bubble renders immediately and seamlessly hands off to the canonical streamed `user_message` (no duplicate user bubble or flicker), `NEW_CODEX_OK` streams live to `idle`, a rollout file lands under `<tmpCodexHome>/sessions/...`, and a Composer follow-up succeeds. Record the created `<newCodexId>`.
     - **Claude Code** (using isolated `<tmpClaudeHome>`): First seed/ensure an eligible recent workspace directory that is **outside** open VS Code workspaces (so Podium's workspace route allows it) and **not** trusted in `<tmpClaudeHome>/.claude.json`. Attempt creating a Claude chat in that directory and confirm `403 workspace_forbidden` returns the Claude-specific trust error inline (`Claude Code requires a trusted workspace...`) while remaining authenticated. Then grant trust for that exact directory in `<tmpClaudeHome>/.claude.json` and submit `Tag <MARKER>_NEW_CLAUDE: reply with just NEW_CLAUDE_OK` in the same directory; confirm `201`, safe default permission mode (`default`), live streaming to `idle`, persisted `<uuid>.jsonl`, and working follow-up. Record `<newClaudeId>`.
     - **GitHub Copilot CLI** (using isolated `<tmpCopilotHome>`): Submit `Tag <MARKER>_NEW_COPILOT: reply with just NEW_COPILOT_OK`; confirm `201`, safe default mode (`off`), live streaming to `idle`, persisted `events.jsonl`, and working follow-up. Record `<newCopilotId>`.
     - **Antigravity CLI (`agy`)**: Submit `Tag <MARKER>_NEW_AGY: reply with just NEW_AGY_OK`; confirm `201`, safe default mode (`default`), live streaming to `idle`, and working follow-up; record `<newAgyProbeId>` and retain it through Step 10 (for Antigravity rename-gating and config checks), then delete ONLY that probe conversation in Step 5.4 via `agy conversations clean --yes <newAgyProbeId>`.
10. _(Transcript Polish, Environment Doctor, Native Rename & Session Config Switching)_ Verify Podium's cross-agent UX & configuration features directly from the browser UI (verifying live updates without reloading, plus reload persistence where noted):
    - **Transcript Copy Button, Message Timestamps & Time Dividers**:
      - On a multi-turn session, hover both a marked user bubble and a final assistant reply (desktop hover reveals the opacity-0 message action bar) and verify each renders a `<time dateTime="...">` short timestamp (`MM/DD/YY HH:MM` with full local timestamp `title`) alongside a **Copy message** (`aria-label="Copy message"`) button.
      - Grant `clipboard-read` / `clipboard-write` for `http://127.0.0.1:33333` in Playwright (when running headless Chromium), click **Copy message** on both messages, and within the 1.5s reset window verify `title="Copied"`, `aria-live="polite"` announcing `Copied to clipboard`, and clipboard contents matching each message's source text without console errors.
      - Seed a small fixture rollout at `<tmpCodexHome>/sessions/YYYY/MM/DD/rollout-<ts>-divider-fixture.jsonl` (using local dates/timestamps) containing: (a) a prior-day user turn, (b) a local-midnight crossing (<1h gap into today), (c) a same-day user turn ≤60 minutes later (boundary check — **no** divider should render above it), and (d) a subsequent user turn >1h later; open it in `/podium` and verify centered `<time>` dividers render above turns (a) (`MM/DD/YY HH:MM`), (b) (`HH:MM`), and (d) (`HH:MM`), and are **absent** above (c).
    - **Environment Doctor Panel (`GET /api/v1/agents?refresh=1`)**:
      - Click the sidebar footer **Environment Doctor** button (`[data-doctor-trigger]`) and verify the modal dialog renders rows matching every `installed === true` entry from `GET /api/v1/agents`, showing `v<cliVersion>` whenever `cliVersion` is present, storage path, session count whenever `storageReadable` is true, warning text whenever `warnings` is non-empty, and advertised capability pills (`Live watch`, `Send`, `Steer` on Codex, `Approvals`, `Stop`, `Fork`, `Rename` omitted on Antigravity, `Model / Mode`, `New chat`).
      - Click the refresh icon (`aria-label="Re-run environment checks"`) on the local tab. Wait for both `GET /api/v1/agents?refresh=1` and `GET /api/v1/podium/settings` to return `200`. Check that the footer has no **Done** button. Close with the header X or `Escape` and verify focus returns to `[data-doctor-trigger]`.
      - For update changes, test two production builds at one URL, including a rollback. Return to the tab or reconnect the global stream. Only a different primary build should show a blue arrow and **Update**. Switching Doctor to a different peer should have no effect. Cancel the update and verify the draft remains, then accept it and verify the URL is preserved and the indicator clears. A failed check must not trigger a reload.
    - **Native Session Rename (`PATCH /api/v1/sessions/:id`)**:
      - Run Rename **before** Config Switching on the saved Step 9 idle unlocked sessions (`<newCodexId>`, `<newClaudeId>`, `<newCopilotId>`). For each session, first select `[data-session-row="<session.id>"]` and verify `aria-current="true"` (the sidebar pencil edits without selecting the row), then trigger inline rename via `[data-rename-trigger="<session.id>"]` or transcript header `button[aria-label^="Rename session: "]`, submit a new title (e.g. `E2E Renamed <Agent>`), and verify:
        - `PATCH /api/v1/sessions/<encodedId>` returns `200` with the updated `UnifiedSession` (`title`).
        - A matching `session_upsert` arrives on `/api/v1/events` SSE and both sidebar and transcript header display the new title.
        - The native disk record persists the rename (poll `<tmpCodexHome>/session_index.jsonl` briefly for Codex's async write; inspect `custom-title` in `<tmpClaudeHome>/projects/.../<uuid>.jsonl`; inspect `name` + `user_named: true` in `<tmpCopilotHome>/session-state/<uuid>/workspace.yaml`), and reloading `/podium` preserves the renamed title.
      - Note mid-turn gating: Claude and Copilot hide/disable rename while a turn is running (or approval pending), whereas Codex keeps rename enabled.
      - On the retained **Antigravity (`agy`)** probe (`<newAgyProbeId>`), verify no rename button is rendered (`capabilities.renameSession === false`) and `PATCH /api/v1/sessions/antigravity%3A<newAgyProbeId>` returns `400` (`code: "unsupported"`).
    - **Existing Session Model, Reasoning Effort & Permission Mode Switching (`GET .../config-options` + `PATCH .../config`)**:
      - Open idle unlocked sessions (`<newCodexId>`, `<newClaudeId>`, `<newCopilotId>`, and `<newAgyProbeId>`), inspect `GET /api/v1/sessions/<encodedId>/config-options`, and verify `[data-testid="session-config-toolbar"]` inside the Composer renders editable controls matching `options.editable` (`Model`, `Reasoning effort` when supported, and `Permission mode`).
      - Exercise **all three fields** (model, reasoning effort, and permission mode) across cold and hot managed sessions:
        - Cold path (e.g., `<newCodexId>` once `GET /api/v1/sessions/<encodedCodexId>` reports `controlMode: "discovered"` after its managed child releases, or another discovered session in `<tmpCodexHome>`): `PATCH /api/v1/sessions/<encodedId>/config` returns `200` with the updated `UnifiedSession` (`config`), then send a follow-up and inspect the new `turn_context` record written to the Codex rollout on disk to confirm the CLI actually executed with the selected model, reasoning effort, and sandbox/approval policy.
        - Hot managed path (e.g., idle live managed `<newClaudeId>`, `<newCopilotId>`, or `<newAgyProbeId>` right after a turn while `controlMode === "managed"`): apply a config change, assert the `PATCH` response still reports `controlMode: "managed"`, and confirm `[data-testid="session-config-toolbar"]` labels reflect model/effort changes and match `GET /api/v1/sessions/<encodedId>` (without duplicating model/effort in the header).
      - On any agent (Codex, Claude, Copilot, or Antigravity), open **Permission mode** and verify a `role="separator"` divider precedes the first dangerous option (`Full Access` / `Bypass Permissions` / `Allow All`), which displays red warning styling, the `High risk` badge, and its description. In the bottom toolbar, verify the selected elevated permission mode uses amber when editable and the same muted color as Model and Effort when read-only. Keep the warning icon and tooltip in both states without the parenthesized suffix.
      - Verify error & concurrency guards:
        - Sending `PATCH /api/v1/sessions/<encodedCodexId>/config` with `{"permissionMode":"bogus"}` on idle `<newCodexId>` returns `400` (`code: "unsupported"`) without mutating effective config.
        - During a running managed turn, toolbar editing is disabled and a valid `PATCH .../config` returns `409` (`code: "turn_in_progress"`).
        - On an externally locked session (either checked inline during Steps 4–8 while a lock fixture is held, or by acquiring a fresh external lock on a recorded Step 9 session such as a private `codex app-server --stdio` holding `<newCodexId>` under `<tmpCodexHome>`: trigger a send conflict -> `409`, wait for the lock notice in the Composer, verify toolbar editing is disabled and a valid `PATCH .../config` returns `409` (`code: "session_busy"`), then release the external writer).
    - **Session Fork (Busy Takeover & Idle Branching, `POST /api/v1/sessions/:id/fork`)**:
      - **Busy-session Fork & Takeover (source uninterrupted across active lock mechanisms):**
        - **Codex active-writer busy fork:** Wait for `<newCodexId>`'s managed child to release (`controlMode: "discovered"`), hold `<newCodexId>` open with a private external `codex app-server --stdio` (`thread/resume`) under `<tmpCodexHome>`, and trigger a send conflict (`409 session_busy`) so Podium records the observed writer lock and displays a lock notice alongside **Retry** (with the failed draft preserved in the Composer). Click the header `[data-testid="fork-session-button"]`, verify `POST /api/v1/sessions/<encodedId>/fork` returns `201` with `{ session, forkedFrom }`, Podium switches to the unlocked fork (no `busy` `lockState`, `status: "idle"`, safe permission mode, preserved draft carried into the fork Composer, immediate rename & config editing work without any lingering writer lock), the external writer process remains alive and the source session stays `lockState: "busy"`, a second SSE observer receives `session_upsert`, and submitting the carried draft succeeds (`200`) recalling pre-fork context without disturbing the source branch.
        - **Claude & Copilot active-lock busy fork:** Hold `<newClaudeId>` (live PID record in `<tmpClaudeHome>/sessions/<pid>.json`) and `<newCopilotId>` (live `inuse.<pid>.lock` in `<tmpCopilotHome>/session-state/<newCopilotId>/`), click `[data-testid="fork-session-button"]`, verify `201`, safe permission mode (`default` / `off`), cloned history renders immediately, source remains locked/uninterrupted, and a follow-up succeeds recalling prior context.
      - **Idle-session Fork across all 4 agents + Antigravity memory recall:**
        - Click `[data-testid="fork-session-button"]` on idle Codex, Claude, Copilot, and retained `<newAgyProbeId>` sessions (including verifying any elevated/dangerous permission mode on the source is sanitized to a safe mode on the fork); confirm `201`, SSE `session_upsert`, `[data-testid="forked-empty-banner"]` on pre-turn Antigravity fork, and follow-up context recall.
        - Record `<forkedAgyProbeId>` and delete it in Step 5.4 via `agy conversations clean --yes <forkedAgyProbeId>` (Codex/Claude/Copilot forks live under isolated temp homes and are cleaned up with the temp dirs).
      - **Idempotency & Security Boundary checks:**
        - Verify repeated `POST /api/v1/sessions/<encodedId>/fork` with the same `clientRequestId` returns the same forked session ID (`201`), and reusing that `clientRequestId` with a different `title` returns `409` (`code: "idempotency_conflict"`).
        - Verify forking an untrusted Claude directory returns `403` (`code: "workspace_forbidden"`) inline without logging the browser out (zero `GET /api/v1/auth/status` calls).
    - **Diff & Mermaid Rendering, Strict CSP, Lazy Splitting & Zero External Traffic**:
      - **Cold-load CSP & lazy-chunk check (before opening any Mermaid session):**
        - Verify `GET /podium` and SPA deep links return `Content-Security-Policy` containing `script-src 'self'`, `img-src 'self' data: blob:`, and `object-src 'none'` alongside `X-Content-Type-Options: nosniff`, and `/podium/theme-init.js` returns `200` (`application/javascript`).
        - Confirm before opening any session containing a Mermaid fence that `$PW requests` has **zero** requests for the lazy `beautiful-mermaid` chunk (only initial entry JS/CSS).
        - Install a page-level `MutationObserver` + request/CSP-violation/dialog recorder before opening the Mermaid fixture session.
      - **Deterministic multi-shape fixture + live Mermaid turn:**
        - Seed a fixture rollout under `<tmpCodexHome>/sessions/YYYY/MM/DD/rollout-<ts>-diff-mermaid.jsonl` containing: (a) a Codex `apply_patch` `file_edit` tool call with both `Update File` and `Add File` sections, (b) an assistant reply with a fenced ` ```diff ` block, valid `flowchart LR` + `sequenceDiagram` preceded by `%%{init: ...}%%`, a syntactically valid adversarial Mermaid diagram (`A["<img src=x onerror=alert(1)>"] --> B[Safe]` + `classDef evil fill:url(https://evil.invalid/leak)`), and an invalid/unsupported diagram (`pie`). Also run one live agent turn asking the agent to reply with a short ` ```mermaid ` flowchart to verify live rendering.
        - Expand the `apply_patch` tool card and verify `[data-testid="diff-view"]` renders with `[data-testid="diff-file-header"]`, truthful `+N`/`-M` badges, working `[data-testid="tool-diff-toggle"]` (`Diff` <-> `Raw`), and fenced ` ```diff ` renders `[data-testid="diff-view"]`.
        - Verify opening the Mermaid session fetches the single local lazy chunk (`200`, `Cache-Control: immutable`) with **zero** non-same-origin network requests (proving Google Fonts `@import` and `evil.invalid` never fired), **zero** `securitypolicyviolation` events, **zero** unexpected `<script>` / `<foreignObject>` / `<style>` DOM mutations in `document.body`, and **zero** dialogs.
        - Verify normal, adversarial, and live-turn Mermaid blocks render via `<img src="blob:...">` (`img.complete && img.naturalWidth > 0`, zero inline `<svg>` inside `[data-testid="mermaid-svg-container"]`) and Podium UI computed styles remain unaffected after rendering the adversarial diagram, toggling Light <-> Dark re-renders with a fresh `blob:` URL, **Source / Diagram** (`[data-testid="mermaid-toggle-source"]`) toggles cleanly, **Expand** (`[data-testid="mermaid-expand"]`) opens `[data-testid="mermaid-lightbox"]` with `#root` `inert`, zoom in/reset/out, bidirectional `Tab`/`Shift+Tab` trap, zero duplicate `[id]` elements, and `Escape` focus restore, and the unsupported `pie` block renders `[data-testid="mermaid-error"]` alongside its raw source.
11. _(Multi-AM Endpoints — Server-Side Peer Hub & Unified Multi-Machine Control)_ First verify the default single-host UI hides Endpoints and the machine filter. Enable `agent-maestro.experimental.multiEndpoint` only in the isolated primary's VS Code user settings, reload the window and refresh Podium. The peer can keep the default. Compile the standalone test/peer build (`pnpm run build-tests`) and launch an isolated loopback-bound second Agent Maestro peer on `127.0.0.1:33334` using `scripts/podium-peer-harness.cjs` (with a `trap` to stop it cleanly on exit), distinct `nodeId`, freshly generated per-run `--admin-key`, isolated temp `--codex-home` seeded with a remote Codex rollout fixture + dedicated `--workspace`:
    ```bash
    E2E_PEER_KEY=$(openssl rand -hex 24)
    node scripts/podium-peer-harness.cjs \
      --host 127.0.0.1 \
      --port 33334 \
      --admin-key "$E2E_PEER_KEY" \
      --codex-home "$TMP_REMOTE_CODEX_HOME" \
      --workspace "$TMP_REMOTE_WS" \
      --hostname "e2e-remote-peer"
    ```
    Verify directly in real Chromium on `:33333` (without reloading unless noted):
    - **Private Dev Tunnel:** Use a simulated gate for ordinary smoke tests. Check that a forwarded `/podium` link yields the origin, that Test distinguishes login, HTML and an AM key rejection, and that setup identifies the primary computer. Confirm that cancelling in VS Code grants nothing. On a separately authorized temporary Private tunnel, verify local consent, Add, Test, JSON, global and detail SSE, reconnect, restart and disconnect with isolated AM hosts and synthetic data. Keep secrets out of screenshots, logs and command arguments. Delete only the test tunnel and use only the authorized VS Code GitHub session. Never change an existing forward. See [private pairing](../../../docs/podium/endpoints.md#private-dev-tunnels).
    - **Zero-clutter default:** With 0 remote endpoints configured, verify `[data-testid="endpoint-filter-strip"]` and `[data-testid="session-endpoint-badge"]` are absent, and `[data-endpoints-trigger]` is visible in the sidebar footer beside **Environment Doctor**.
    - **Pairing, Security Guards & Modal Accessibility:**
      - Click `[data-endpoints-trigger]` to open `[data-testid="endpoints-modal"]` (`role="dialog"`, `aria-modal="true"`, `#root` `inert`).
      - Click **Add Endpoint**, test self-peer (`http://127.0.0.1:33333`) and confirm `self_endpoint` rejection inline.
      - Test `http://127.0.0.1:33334` with an incorrect Admin API Key and confirm `endpoint_auth_failed` appears inline without logging out local Podium (zero auth-screen bounces).
      - Test and save `http://127.0.0.1:33334` with the valid Admin API Key and display name `Remote Box`, verify the card shows `Connected`, then press `Escape` and verify modal closes cleanly and restores focus to `[data-endpoints-trigger]`.
    - **Unified Fleet Sidebar, Remote Transcript, Rename, Fork & Target Machine New Chat:**
      - Verify `[data-testid="endpoint-filter-strip"]` renders `All`, `Local`, and `Remote Box`, and the seeded remote session appears automatically with `[data-testid="session-endpoint-badge"]` (`Remote Box`).
      - Click the remote session row, verify `[data-testid="transcript-endpoint-badge"]` renders `Remote Box`, live transcript events stream cleanly over SSE, inline **Rename** (`PATCH`) updates the remote session title across sidebar & header, and **Fork** (`POST .../fork`) returns `201` with a federated `ep:<id>:...` session ID and federated `forkedFrom`.
      - Open **New chat**, switch `[data-testid="new-chat-endpoint-select"]` to `Remote Box`, open the **Workspace** picker, and confirm `$TMP_REMOTE_WS` (the remote peer's workspace — NOT the primary's workspace) is listed.
      - Open **Environment Doctor** (`[data-doctor-trigger]`), verify `[data-testid="doctor-machine-tabs"]` lists `Local` and `Remote Box`, and confirm the `Remote Box` tab omits local Claude Hook controls.
      - Verify at the API level that `GET http://127.0.0.1:33333/api/v1/endpoints` with header `X-AM-Peer-Hop: 1` returns `400` (`code: "peer_hop_forbidden"`).
    - **Isolated Failure Degradation & Clean Removal:**
      - Stop the `:33334` peer harness process and confirm `[data-testid="endpoint-degraded-banner"]` appears in the sidebar while Local sessions remain fully accessible and healthy.
      - Reopen `[data-testid="endpoints-modal"]`, click **Remove** on `Remote Box`, confirm the endpoint card, `[data-testid="endpoint-filter-strip"]`, `[data-testid="endpoint-degraded-banner"]`, and all remote sessions are cleanly purged back to single-machine state.
12. Test **PWA Shell, Service Worker, & Remote Push Notifications**:
    - **Manifest, Icons, CSP, & Zero Cold-Load Side Effects (Primary `:33333`):**
      - Verify `GET /podium` HTML includes `<link rel="manifest" href="/podium/manifest.webmanifest" crossorigin="use-credentials">` and one `apple-touch-icon` link. Decode its `data:image/png;base64,` URL without fetching the icon and compare it with `web/public/icons/apple-touch-icon.png` (180 × 180). Verify the HTML CSP allows `data:` for images and keeps `manifest-src 'self'` and `worker-src 'self'`. Report iPhone Home Screen installation behind a private tunnel separately from browser checks.
      - Verify `GET /podium/manifest.webmanifest` returns `200` with `Content-Type: application/manifest+json` and `id`/`start_url`/`scope: "/podium"`, and all 4 PNG icons (`/podium/icons/icon-192.png`, `icon-512.png`, `icon-512-maskable.png`, `apple-touch-icon.png`) return `200` `image/png`.
      - Verify `GET /podium/sw.js` returns `200`, `Content-Type: application/javascript; charset=utf-8`, `Cache-Control: no-cache`, `Service-Worker-Allowed: /podium`, and worker CSP `default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'`.
      - On a cold load of `/podium` with 0 enrolled push devices, verify `NotificationsModal` JS chunk is NOT eagerly downloaded and `POST /api/v1/notifications/vapid-key` is NOT called.
    - **Real Service Worker Registration, Controller Scope, & Warm Deep-Link Routing (Primary `:33333`):**
      - Open `[data-notifications-trigger]` in the sidebar footer, verify `[data-testid="notifications-modal"]` opens cleanly with `#root` `inert === true`, `Escape` closes and restores focus to `[data-notifications-trigger]`.
      - Confirm `navigator.serviceWorker.getRegistration("/podium")` becomes active (and controls `/podium` after reload), with zero `fetch` handler regressions.
      - Dispatch a synthetic `podium:open-session` SW message for a real session ID AND for generic `sessionId: null` (test / removed-session tap) and confirm `App.tsx` closes modals, navigates to the session, and clears mobile selection on `sessionId: null`.
    - **Production Security Guards (Primary `:33333`):**
      - Verify `GET /api/v1/notifications/config` with `X-AM-Peer-Hop: 1` returns `400` (`peer_hop_forbidden`).
      - Verify `POST /api/v1/notifications/subscriptions` rejects non-HTTPS (`http://...`), loopback (`https://127.0.0.1/...`), private IP (`https://10.0.0.1/...`), and embedded IPv6 (`https://[::ffff:10.0.0.1]/...`) endpoints with `400` (production SSRF protection stays locked down on `:33333`).
    - **End-to-End Encrypted Push Delivery, Background Event Watchers, & Lifecycle (Isolated `:33334` Harness with `--allow-loopback-push`):**
      - Launch `node scripts/podium-peer-harness.cjs --port 33334 --admin-key "$PEER_KEY" --allow-loopback-push --codex-home "$TMP_REMOTE_CODEX" --workspace "$TMP_REMOTE_WS"` alongside a temporary loopback mock push receiver (`http://127.0.0.1:<mockPort>`).
      - Authenticate with `Authorization: Bearer $PEER_KEY`, call `POST /api/v1/notifications/vapid-key` + `POST /api/v1/notifications/subscriptions` (using fresh P-256 keys generated via `node:crypto`), then `POST /api/v1/notifications/subscriptions/:id/test`: confirm mock receiver receives a `POST` with `Content-Encoding: aes128gcm` and `Authorization: vapid t=..., k=...`, decrypts RFC 8291 ciphertext to valid JSON `{ kind: "test", url: "/podium" }`, and `GET /api/v1/podium/settings` reports `pushResponderActive: true` with 0 browser tabs connected.
      - With **0 browser SSE streams connected** to `:33334`, trigger a real session event on `$TMP_REMOTE_CODEX` (e.g., append an `error` or approval rollout update / start a managed turn) and confirm the background `SessionHub` watcher automatically encrypts & pushes a strictly redacted lock-screen payload to the mock receiver (containing agent label + event kind only, zero raw title/cwd/prompt).
      - Switch mock receiver to return `410 Gone`, trigger a second test push, and verify the subscription is auto-pruned (`subscriptions: []` and `pushResponderActive: false`).
13. Test responsive mobile viewport:
    - `$PW resize 390 844`, verify single-column transcript view + Composer + Back button (`aria-label="Back to sessions"`), click Back, and confirm the sidebar returns.
    - Verify `document.documentElement.scrollWidth <= window.innerWidth` on mobile (`390x844`) for `DiffView`, `MermaidBlock`, an open `[data-testid="mermaid-lightbox"]`, `[data-testid="endpoint-filter-strip"]`, an open `[data-testid="endpoints-modal"]`, and an open `[data-testid="notifications-modal"]`.
    - Also click **New chat** in mobile viewport, verify Draft View renders full-width with bottom-anchored composer + Workspace Picker sheet (no clipped popovers), click Back, and confirm focus returns to the sidebar **New chat** button.

### P1.1 · Session views and pending requests

Verify both list and transcript use **Codex Desktop** without a separator. With SDK and Exec fixtures, verify that both are hidden by default and that **Show SDK & Exec** includes them across views, pins and recent visits. Confirm a normal session with the same title stays visible.

Use isolated local and paired fixtures on desktop (1280 × 800) and phone (390 × 844). Load same-title sessions, two separate clones with equal leaf names, nested working directories, a worktree and an inaccessible cwd. In **By project**, check owner-specific roots across All machines, path fallback and collapse. Switch views with machine, agent and text filters applied. Verify loaded counts and one row per full ID. From a running fixture, complete a turn in the background. Check **Activity** orders pending questions/approvals, unread results and running work. Open the result to clear unread. Exercise multiple cards in one conversation and a second session with **Next pending** without submitting approvals. Refresh, reconnect, use mobile Back and check for duplicate rows or horizontal overflow. Keep synthetic event feeds distinct from live clients.

### P1.2 · Pins and recent visits

Use a private AM home. Confirm the info API reports it before writing. Open two tabs. Pin a local and a paired session, including matching native IDs. Verify order, SSE delivery to the other tab, filtered All and By project without duplicates, and Activity eligibility. Verify the file contains only version and portable references. Before unpinning, copy just podium.json to a second private primary home. Restart on that home with the matching local fixture and pair the same peer hosting the original remote fixture under a fresh endpoint ID. Verify both pins and order. On the original host remove and pair the same node again, checking Unavailable pins and recovery. Unpin in the second tab and confirm both update. Check four visits, a repeat visit, unrelated live output, the three most recent shortcuts, mobile Back and reload. Disconnect the first tab during an unpin, reconnect and verify convergence. Leave the private pin lists empty.

### P1.3 · Reply drafts

Use synthetic local and paired conversations with the same native ID. Intercept messages in the test browser and fail if any request can reach an actual agent. Type a multiline draft, switch via mobile Back, open New Chat and return. Verify independent text, sidebar Draft markers, whitespace and no draft text in requests or browser storage. Hold a send, navigate away and back and check duplicate submission stays disabled. Simulate an unconfirmed response and require explicit review before retry. Check that success clears only its own draft. Use Refresh sessions during reconnect backoff. Fail the first owner lookup on the new connection and hold the retried endpoints response, including the paired host identity. Verify Send stays disabled and changing the primary ID clears the draft. Check sibling sign-out and reload erasure. Cover busy and changed external tokens, Fork, removed peers and sign-out in regression tests.

### P2.1 · Turn navigation

Use a fixture with more than fifteen turns at desktop and phone widths. Open Turns and check five loaded turns, current preview, Escape and focus return. Simulate a failed page and retry Load earlier turns. Check ten older turns appear with the previous selection retained. Choose an earlier prompt, verify its body is at the top of the scroll container and step backward and forward. Select the last prompt while near the bottom. Append enough output for a full viewport and measure the target body at the reading edge while the live end moves away. Check that automatic paging remains paused. Reset during navigation and confirm the list can be reopened after replay. Use Scroll to latest to resume. Verify no horizontal overflow.

### P2.2 · Files changed

Replay synthetic edits, failures and multiple files in the same turn with a completed transcript. Expand a long footer at the live end and check that its heading stays in view. Verify a single footer per edited turn, supported paths, conservative counts and the absence of failed or read-only operations. Open an edit in collapsed activity, including the fourth file in a patch. Confirm the requested Diff file expands, receives focus and remains above the composer. Use a Raw link for a recognized tool without a diff. Check phone and desktop overflow. No filesystem edits or calls to agents are needed.

### Mobile navigation and approval layout

Hold the initial history replay and host verification in a synthetic session. Verify one automatic reconnect after 15 seconds without progress, a visible **Retry** on a second 15-second stall, and no repeated submission. Check that a new event postpones the timeout, leaving the session cancels it, and a quiet running turn after successful startup keeps its connection. Switch A → B → A and confirm one global stream and one selected-session stream, with the latest events replayed on return.

Replay a Codex goal update, its turn start and matching objective wrapper after a normal turn. Check that Turns includes one goal with no internal context or duplicate bubble. Check that an empty interaction replay preserves an observed question. A verified Desktop question can queue one structured answer. Changing the active turn, original writer or question must reject stale submission. Check queued pickup separately and never answer the same test question in both clients. Verify the 30px circle and 44px button target.

Replay the [four native question formats](../../../docs/podium/drivers.md#recorded-interactions) with synthetic answers. Check the read-only question card, numbered options, and answer bubble. Tool answers must not add turns. Check explicit Claude decisions and Copilot policy outcomes. Unmatched Markdown, failed tools and third-party tools with similar names stay intact. Test a live approval and a live question separately. Confirm a repeated observation ID with a changed timestamp sends no duplicate alert, a new ID does notify and history replay stays silent. Verify both the browser fallback and a simulated paired Web Push recipient. Keep private data out of alert text.

At widths of 320, 390 and 768 pixels, open New Chat and a reply. Check that the input spans the composer above model, effort and permission controls. Open all available menus and confirm one circular action remains at the right edge in every state. Check touch Enter and desktop Shift+Enter.

In a touch browser tab, check the initial login and session list before focusing any input. Try dragging the page horizontally, focus the filter, and open a conversation with a wide code block. The outer page should stay aligned with the viewport while the code block scrolls independently. Repeat after a viewport height change. Verify pinch zoom remains enabled. Report real Safari toolbar and Home Screen gestures separately from mobile WebKit emulation.

Use a temporary Codex rollout with `source: "vscode"` and `originator: "Codex Desktop"`. Verify **CODEX · DESKTOP** in the sidebar and transcript. At 390 × 844 open a session from the list and use browser Back and Forward. Repeat from a direct link after reload. Confirm that the header arrow consumes the same detail entry, a second Back can leave Podium, and a saved reply survives. Check New Chat and switching directly between pending requests. Desktop session switches must keep the history length unchanged.

With a synthetic long command, record the card and action row bounds before and after scrolling through the details and expanding scope rules. Verify the available approval actions (**Allow for session** / **Allow and remember** when supported, **Allow once**, **Decline**) stay inline on the card and the composer shows **Stop** to cancel the turn. Check that ACP remembered permissions show the agent-supplied scope. With fewer options, check that only the supplied actions appear. Verify a decision is submitted once to the selected request. Repeat at 320 × 568 and in landscape, switch between two requests, and verify the wide layout still stacks them. Use only test-owned requests. Report real device gesture checks separately from browser history traversal.

### Message queues (Host and Codex native)

Use isolated agent homes and a private queue home (`--queue-home` on `scripts/podium-peer-harness.cjs`, or a temporary home on the test host) so `~/.agent-maestro/podium-queues.json` stays untouched. Keep live model checks separate from simulated loopback model fixtures.

- **Host-side queue (Claude Code, GitHub Copilot CLI, Antigravity CLI):**
  - Start a slow managed turn (or a simulated streaming turn holding the session `running`), then enqueue 2–3 follow-up messages from the Composer (`POST /api/v1/sessions/:id/queue` returns `201` with `{ item, queue, deduplicated: false }`). Verify the `[data-testid="session-queue-tray"]` renders above the Composer with FIFO badges, count, and zero console errors.
  - While the turn is still running, exercise **inline Edit** (`PATCH .../queue/:itemId`), **Move up / Move down** reorder (`POST .../queue/reorder`), and **Delete** (`DELETE .../queue/:itemId`). Verify focus restoration, SSE `queue_state` convergence in a second tab without reload, and that `~/.agent-maestro/podium-queues.json` inside the isolated home persists the exact order.
  - Let the running turn **complete** and confirm the head queued item automatically drains (`dispatching` -> sent -> removed) without clicking anything, and streams its reply cleanly in the same thread.
  - Repeat with a turn that is **Stopped** (or **fails**): verify the remaining queued messages do **not** auto-send, the tray enters the paused state (`interrupted` / `turn_failed`) with **Continue** visible, and clicking **Continue** (`POST .../queue/resume`) immediately drains the next queued item.
  - Verify **Clear** (`DELETE .../queue`) empties the tray and removes the session entry from `podium-queues.json`.
  - Verify **restart / uncertain-delivery recovery** (seed a `dispatching` head or restart the isolated host mid-queue): confirm the queue loads paused (`restarted` or `delivery_uncertain`), an uncertain head blocks plain **Continue** (`409`) and shows **Dismiss** + **Send again** requiring explicit confirmation, and a live foreign owner port renders read-only without stealing ownership.
- **Codex native queue (`thread/queue/*`, Codex CLI v0.180.0+):**
  - Start a running Codex managed turn, type a follow-up, and verify the Composer keeps mid-turn **Steer** alongside **Queue** (`POST .../queue` calls native `thread/queue/add` and renders items in the tray).
  - Verify **Edit** (`thread/queue/update`), **Move up/down** (`thread/queue/reorder` when 2+ items), **Delete** (`thread/queue/remove`), and **Clear** (`thread/queue/clear`) propagate via native `thread/queue/changed` notifications without reload.
  - Let the turn finish or stop an active turn with items queued (or open a cold Codex thread with persisted queued items): confirm **Start next** (`POST .../queue/resume` -> `thread/queue/start`) wakes and executes the head item cleanly.
  - Verify permission-override enforcement: downgrade permission mode on an idle/cold thread with queued items before **Start next**, and confirm `thread/settings/update` runs before waking the queue.
- **Federated remote queue & mobile layout (`390 × 844`):**
  - Pair a `:33334` peer hosting a queued session (`--queue-home <tmp>`), open the `ep:<id>:...` session in `/podium`, verify initial `queue_state` replay, enqueue/edit/reorder/delete/clear/resume through the primary proxy, and confirm live `queue_state` updates without reload.
  - At `390 × 844`, verify the queue tray (including inline edit textarea, reorder/delete buttons, paused banner, and uncertain-head actions) has `document.documentElement.scrollWidth <= window.innerWidth` with zero clipped controls.

### 5. Cleanup and report

1. Close the Playwright browser session:
   ```bash
   pnpm dlx @playwright/cli -s=podium-e2e close
   ```
2. Stop the `codex app-server daemon` (`codex app-server daemon stop`) **only if this test started it**, and confirm no leftover `codex app-server` (including `pid-update-loop` updater helpers from temp/test runs) or test `claude` child processes remain.
3. Stop only the test-owned VS Code Insiders server on `:33333`, any `:33334` peer harness process, and any temporary loopback mock push receiver; remove any leftover persisted test endpoints or push subscriptions on `:33333` before stopping if still registered, and verify both ports `33333` and `33334` are no longer listening while `:23333` remains untouched.
4. Restore Insiders `settings.json` (removing any temporary `agent-maestro.codexHome` / `agent-maestro.claudeHome` / `agent-maestro.copilotHome` / `agent-maestro.agyHome` overrides), delete any remaining undeleted probe `agy` session IDs (e.g. `<newAgyProbeId>`, `<forkedAgyProbeId>`; skip `<probeId>` if already deleted in Step 8) via `agy conversations clean --yes <id>`, and remove temporary screenshot/log/temp-home directories created for the run (report any generated `~/.codex/sessions/.../rollout-*.jsonl` paths from Step 4; `<tmpCodexHome>/sessions/...` rollouts are cleaned up with the temp dirs).
5. Report results for the selected scope, marking unrun scenarios. Include external idle reply and connector lifecycle results when applicable. The full regression covers the following areas.
   - Browser engine used, Insiders version & port, Codex, Claude, Copilot, & Antigravity versions/models
   - Baseline checks (`/` redirect, `/podium`, console errors, SSE `/api/v1/events`, 4 registered agents)
   - Live update timeline (session auto-appeared without reload, tool card streamed & expanded, final reply streamed, status `running -> idle`)
   - Phase 2 Codex interactive checks: Mode A (`Attached` co-control on daemon-loaded thread + unloaded thread staying `Managed`), Mode B (`Managed` Send + `Stop` interrupt), writer-lock `409` busy UI + Retry recovery, approval card
   - Phase 3a Claude Code checks: discovery & live watch, `Managed` follow-up, inline approval card, unified `Stop` interrupt + post-stop follow-up, external PID `409` busy UI + Retry recovery
   - Phase 3b Claude Hook & Away Mode checks: sidebar hides `Remote` when `not_installed`, contextual banner opt-in install (`0o600`), Away OFF pass-through, Away ON live Accept/Decline, return-to-desk local answer auto-clearing card (`resolved_elsewhere`), Dev Tunnel `X-Forwarded-*` `403` rejection, Remove Hook cleanup & `401` secret revocation
   - Phase 4a GitHub Copilot CLI checks: isolated `COPILOT_HOME` discovery & live watch, `Managed` ACP follow-up, inline ACP approval card, `Stop` cancel, external `inuse.<pid>.lock` `409` busy UI + Retry stays locked & recovers
   - Phase 4b Antigravity CLI (`agy`) checks: discovery & live watch (`<USER_REQUEST>` unwrapped), `Managed` ACP follow-up, inline ACP approval card, `Stop` cancel, external `flock` presence lock `409` busy UI + Retry stays locked & recovers, multi-agent filter strip & search aliases, probe session cleaned up
   - New Chat checks: Draft View (`New chat` / `Alt+N`), WorkspacePicker (`parent: null` root cap, `403 workspace_forbidden` non-logout handling, `updateWorkspaceFolders` 403 gate), explicit per-draft permission selection and safe defaults, real `201` creation + optimistic-to-live stream + follow-up on Codex, Claude (untrusted 403 + trusted 201), Copilot, and Antigravity (probe cleaned up)
   - Transcript polish, Doctor, Rename, Config, Fork & Diff/Mermaid checks: hover copy (`Copied` + clipboard text match) + timestamps + >1h/day-crossing time dividers, Environment Doctor modal (refresh icon `/agents?refresh=1` + `/podium/settings` + CLI versions + capability pills including `Fork` + `Escape` focus restore), native Rename (`PATCH /sessions/:id` SSE + native disk persistence + reload across Codex/Claude/Copilot + Antigravity `400 unsupported`), existing session Config Toolbar (`PATCH /sessions/:id/config` model/effort/permission cold & hot switching + `role="separator"` / `High risk` styling + `400 unsupported` + `409` running/busy guards), Session Fork (`POST /sessions/:id/fork` busy takeover across Codex/Claude/Copilot keeping source locked/alive, idle fork across all 4 agents with safe permission sanitization & context recall, idempotency `201`/`409`, untrusted Claude `403` non-logout, `<forkedAgyProbeId>` cleaned up), and Diff & Mermaid rendering (strict CSP + `/podium/theme-init.js` `200`, cold-load zero Mermaid chunk, `apply_patch` + fenced `diff` `DiffView` & `Diff`/`Raw` toggle, lazy local chunk `200 immutable`, zero external traffic / CSP violations / hostile DOM mutations, sanitized `<img src="blob:">` decode on normal + adversarial + live-turn diagrams, Light/Dark re-render, Source/Diagram toggle, accessible Portal lightbox `inert` + `Tab` trap + zoom + `Escape` focus restore, unsupported diagram fallback)
   - Multi-AM Endpoints checks: zero-clutter default, self-peer (`self_endpoint`) & wrong-key (`endpoint_auth_failed` no-logout) checks, pairing `:33334` peer + `Escape` focus restore, unified sidebar filter strip & remote badge, live remote transcript / rename / fork (`ep:` ID & `forkedFrom`), New Chat Target Machine workspace isolation, Doctor remote tab (local Claude Hook omitted), `X-AM-Peer-Hop: 1` `400 peer_hop_forbidden`, stopped-peer isolated degraded banner, and clean endpoint removal purge
   - PWA & Remote Push Notifications checks: manifest/icons/CSP/`sw.js` headers, zero cold-load chunk or VAPID creation, real SW registration & controller scope `/podium`, warm `podium:open-session` valid & `sessionId: null` routing, modal `#root` `inert` & `Escape` focus restore, `X-AM-Peer-Hop: 1` `400`, production SSRF blocks on `:33333`, and `:33334` harness RFC 8291 encrypted delivery + `pushResponderActive` + `410` auto-prune
   - Message queue checks: Host-side queue (Claude/Copilot/Agy enqueue, inline edit, reorder, delete, clear, auto-drain on turn completion, auto-pause + **Continue** on Stop/failure, `podium-queues.json` persistence, restart/uncertain recovery, two-tab SSE convergence), Codex native `thread/queue/*` alongside **Steer** (add, edit, reorder, delete, clear, cold inspection + **Start next**, permission downgrade enforcement), federated `ep:` peer queue operations + live `queue_state` SSE, and `390 × 844` mobile tray overflow
   - Mobile layout check (transcript + Diff/Mermaid/Lightbox + machine filter strip + Endpoints modal + Notifications modal zero horizontal overflow + New Chat Draft View Back focus restore) and cleanup confirmation.
