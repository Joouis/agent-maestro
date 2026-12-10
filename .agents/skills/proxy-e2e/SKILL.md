---
name: proxy-e2e
description: Run a pre-release live LLM proxy E2E smoke test of Agent Maestro across Codex CLI, Claude Code, and Antigravity CLI (agy) on an isolated port (33333) using a sibling ../vscode checkout. Each client performs a bounded code review and behavior-preserving refactor on a selected module, followed by a clean reset before the next client. Opt-in only — consumes live Copilot model quota.
---

# Agent Maestro Live LLM Proxy E2E Smoke Test

Run this workflow only when the user explicitly requests a live LLM proxy E2E smoke test (it consumes live Copilot model quota and launches VS Code Insiders). Follow the safety and privacy rules in `docs/testing.md#pre-release-live-cli-regression`.

## Defaults

- **Proxy port:** `33333` (never stop, restart, or target an existing user AM instance on `23333`).
- **MCP port (when the branch includes MCP server):** `33334` (never bind, monitor, or disturb an existing user MCP listener on `23334`).
- **Host:** VS Code Insiders (`code-insiders`) loading the current repo via `--extensionDevelopmentPath`.
- **Fixture repo:** Sibling `../vscode` (relative to the `agent-maestro` repo root). Overridable if the user specifies another repo or module.
- **Clients (sequential):** Codex CLI (`responses`) → Claude Code (`anthropic`) → Antigravity CLI `agy` (`gemini`).

## Process

### 1. Pre-flight checks

1. Build the candidate extension first (`pnpm build` or `pnpm build:prod`).
2. Confirm the fixture repository exists (`../vscode`) and its working tree is clean (`git -C ../vscode status --short` must be empty). If missing or dirty, stop and ask the user before proceeding. Record the fixture commit SHA (`git -C ../vscode rev-parse --short HEAD`).
3. Confirm port `33333` — and `33334` if this branch runs the MCP server — are free (or already owned by a dedicated Insiders dev host for this test). Never disturb `:23333` or `:23334`.
4. Record candidate commit, AM version, CLI versions (`codex --version`, `claude --version`, `agy --version`), and choose one bounded, self-contained module in `../vscode` (e.g., a small utility under `src/vs/base/common/` with a matching unit test file).

### 2. Launch isolated VS Code Insiders host

Launch VS Code Insiders against the fixture repo (or an empty window if keeping diagnostics out of the fixture) with the candidate extension on isolated ports:

- Set `AGENT_MAESTRO_PROXY_PORT=33333` and (when this branch includes the MCP server) `AGENT_MAESTRO_MCP_PORT=33334` (or verify `agent-maestro.proxyServerPort` / `agent-maestro.mcpServerPort` in the Insiders profile are `33333` / `33334`; never mutate shared user settings without approval).
- Pass `--extensionDevelopmentPath <repo-root>`.
- Wait until the public health endpoint `GET http://127.0.0.1:33333/health` responds `200`, and locate the Insiders **Agent Maestro** extension output log file so every client round can be correlated by timestamp and path.
- Discover available models (respecting server authentication):
  - When no Admin/LLM keys are configured, or when an **Admin API Key** is available (`Authorization: Bearer <admin-key>`), query `GET http://127.0.0.1:33333/api/v1/lm/chatModels` (and optionally verify `/openapi.json` responds `200`).
  - When **only an LLM API Key** is configured (so `/api/v1/*` and `/openapi.json` return `403`), query the LLM-key-protected model endpoints instead — `GET /api/openai/v1/models` (`Authorization: Bearer <llm-key>`) and `GET /api/anthropic/v1/models` (`x-api-key: <llm-key>`) — or use user-supplied model IDs, so discovery auth never blocks smoke testing inference routes.
- Pick an available model for each protocol family:
  - OpenAI Responses (Codex): a current GPT model (e.g., `gpt-*`).
  - Anthropic Messages (Claude Code): a current Claude model (e.g., `claude-sonnet-*`).
  - Gemini (Antigravity CLI): a current Gemini model (e.g., `gemini-*`).

### 3. Shared prompt

Give all three clients the **same bounded prompt** against the same fixture commit and module:

```text
Perform a concise code review of <module-path> (and its tests at <test-path> if present),
identifying concrete readability, maintainability, or edge-case issues.
Then apply a small, focused, behavior-preserving refactor directly to <module-path>
addressing the highest-value review findings. Keep changes scoped to that file only,
and summarize both the review findings and the applied refactor.
```

Enforce a 5-minute timeout per client.

### 4. Run clients sequentially with clean reset between runs

Create a temporary working directory (e.g., `mktemp -d`) for isolated client configs and raw transcripts, and remove it at cleanup. Run **every client with the fixture repository (`../vscode`) as its working directory** (`cd ../vscode`, or `-C ../vscode` for Codex) so workspace-write sandboxes and relative `<module-path>` arguments resolve against the fixture checkout rather than the Agent Maestro repo. Run one client at a time:

1. **Codex CLI** (`POST /api/openai/v1/responses`)
   - Run from `../vscode` (`codex exec -C ../vscode ...`) and override the provider base URL to `http://127.0.0.1:33333/api/openai/v1` via `--config` (`model_providers.am.base_url`, `model_providers.am.wire_api="responses"`, `model_provider="am"`, `model="<gpt-model>"`), with `--ignore-user-config --ephemeral --sandbox workspace-write --json`.
   - When AM authentication is enabled, also pass a per-process test env var (e.g., `AM_E2E_KEY=<llm-or-admin-key>`) and set `--config 'model_providers.am.env_key="AM_E2E_KEY"'` so Codex sends `Authorization: Bearer` despite `--ignore-user-config`.
   - Use an isolated `CODEX_HOME` if needed so `~/.codex` is untouched.
2. **Claude Code** (`POST /api/anthropic/v1/messages`)
   - **Isolation and auth header:** run from `../vscode`, unset any inherited `ANTHROPIC_AUTH_TOKEN` (`env -u ANTHROPIC_AUTH_TOKEN`), set `CLAUDE_CONFIG_DIR` to a temp directory, and pass `--settings '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:33333/api/anthropic","ANTHROPIC_API_KEY":"<key-or-dummy>"}}'` alongside env `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`. Using `ANTHROPIC_API_KEY` (never `ANTHROPIC_AUTH_TOKEN`) ensures Claude sends `x-api-key`, which AM's Anthropic auth middleware requires when keys are enabled; isolating `CLAUDE_CONFIG_DIR` + `--settings` stops `~/.claude/settings.json` from overriding env vars and sending traffic to `:23333`.
   - Pass `--bare --strict-mcp-config --mcp-config '{"mcpServers":{}}' --model <claude-model> --allowedTools Read,Grep,Glob,Edit --permission-mode acceptEdits --output-format stream-json --verbose -p "$PROMPT"`.
3. **Antigravity CLI (`agy`)** (`POST /api/gemini/v1beta/models/<model>:streamGenerateContent`)
   - Run from `../vscode` and unset any inherited `ANTIGRAVITY_*` env vars (`env -u ...`) so nested invocation does not attach to a parent `agy` session.
   - Set `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:33333/api/gemini` and `GEMINI_API_KEY=<key-or-dummy>`.
   - Ensure `agy` selects the Gemini API provider without modifying shared user settings: pass `--settings '{"modelProvider":"gemini"}'` (or verify `"modelProvider": "gemini"` is already set in `~/.gemini/antigravity-cli/settings.json` before launching; otherwise `agy` ignores `GEMINI_API_KEY` and falls back to Google sign-in).
   - Pass `--model <gemini-model> --mode accept-edits --output-format stream-json -p "$PROMPT"` (**note:** `-p` takes the prompt string as its immediate argument).

**After each client finishes (before running the next client):**

1. Verify the client actually edited `<module-path>` (`git -C ../vscode diff --stat`).
2. Correlate the Insiders Agent Maestro log for that time window:
   - Confirm every inference request hit `:33333` on the expected endpoint with HTTP `200` and zero AM errors/warnings.
   - Record request round count, streaming completion, and the `cache_read` sequence across rounds.
3. Reset the fixture repository cleanly and verify `git -C ../vscode status --short` is empty:
   ```bash
   git -C ../vscode checkout -- . && git -C ../vscode clean -fd
   ```

### 5. Cleanup and report

1. Stop only the test-owned VS Code Insiders host on `:33333` (and `:33334` if MCP ran) and verify neither test port is listening while `:23333` and `:23334` (if previously active) remain untouched.
2. Confirm `../vscode` is clean at its original commit SHA and remove temporary config/transcript directories.
3. Present a concise summary table:
   - Client & version, model, endpoint, elapsed time, request rounds, diff stats, `cache_read` sequence, AM log errors/warnings, and pass/fail status.
   - Follow `docs/llm-compatibility.md#diagnostic-logs` before sharing any raw log excerpts.
