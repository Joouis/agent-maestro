---
name: podium-e2e
description: Run an automated browser E2E test of Agent Maestro Podium (/podium) using @playwright/cli against a VS Code Insiders development host on port 33333 while executing a real Codex CLI task. Verifies initial session discovery, zero-refresh real-time session & transcript streaming (user message, tool calls, assistant reply), mobile responsiveness, and clean teardown. Opt-in only — consumes live Copilot model quota and writes a real Codex rollout under ~/.codex/sessions.
---

# Agent Maestro Podium Live Browser E2E Test

Run this workflow when explicitly requested to verify Podium's real-time web UI end to end. It launches VS Code Insiders with the candidate extension on port `33333` (never disturbing `:23333`), opens `http://127.0.0.1:33333/podium` in a real browser via `@playwright/cli`, runs a real **persistent** `codex exec` task (no `--ephemeral`), and asserts that the page updates live **without refreshing**.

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
4. _(Recommended)_ Verify live streaming onto an **already-open** transcript tab by running a quick follow-up `codex exec resume <session-id> "Tag <FOLLOWUP>: ..."` against `:33333` while the browser stays on `/podium?session=codex:<session-id>` without clicking or reloading, and confirm the new user message, tool card, and final reply stream into the open transcript automatically.
5. Test responsive mobile viewport:
   - `$PW resize 390 844`, verify single-column transcript view + Back button (`aria-label="Back to sessions"`), click Back, and confirm the sidebar returns.

### 5. Cleanup and report

1. Close the Playwright browser session:
   ```bash
   pnpm dlx @playwright/cli -s=podium-e2e close
   ```
2. Stop only the test-owned VS Code Insiders server on `:33333` and verify port `33333` is no longer listening while `:23333` remains untouched.
3. Remove temporary screenshot/log directories created for the run (keep or report the generated `~/.codex/sessions/.../rollout-*.jsonl` path).
4. Report a concise verification table covering:
   - Browser engine used, Insiders version & port, Codex model & version
   - Baseline checks (`/` redirect, `/podium`, console errors, SSE `/api/v1/events`)
   - Live update timeline (session auto-appeared without reload, tool card streamed & expanded, final reply streamed, status `running -> idle`, mobile layout check)
   - Rollout file path created under `~/.codex/sessions/`.
