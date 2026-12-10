---
name: proxy-e2e
description: Run a pre-release live LLM proxy E2E smoke test of Agent Maestro across Codex CLI, Claude Code, and Antigravity CLI (agy) on an isolated port (33333) using a sibling ../vscode checkout. Each client performs a bounded code review and behavior-preserving refactor on a selected module, followed by a clean reset before the next client. Opt-in only — consumes live Copilot model quota.
---

# Agent Maestro Live LLM Proxy E2E Smoke Test

Run this workflow only when the user explicitly requests a live LLM proxy E2E smoke test (it consumes live Copilot model quota and launches VS Code Insiders). Follow the safety and privacy rules in `docs/testing.md#pre-release-live-cli-regression`.

## Defaults

- **Proxy port:** `33333` (never stop, restart, or target an existing user AM instance on `23333`).
- **Host:** VS Code Insiders (`code-insiders`) loading the current repo via `--extensionDevelopmentPath`.
- **Fixture repo:** Sibling `../vscode` (relative to the `agent-maestro` repo root). Overridable if the user specifies another repo or module.
- **Clients (sequential):** Codex CLI (`responses`) → Claude Code (`anthropic`) → Antigravity CLI `agy` (`gemini`).

## Process

### 1. Pre-flight checks

1. Build the candidate extension first (`pnpm build` or `pnpm build:prod`).
2. Confirm the fixture repository exists (`../vscode`) and its working tree is clean (`git -C ../vscode status --short` must be empty). If missing or dirty, stop and ask the user before proceeding. Record the fixture commit SHA (`git -C ../vscode rev-parse --short HEAD`).
3. Confirm port `33333` is free (or already owned by a dedicated Insiders dev host for this test). Never disturb `:23333`.
4. Record candidate commit, AM version, CLI versions (`codex --version`, `claude --version`, `agy --version`), and choose one bounded, self-contained module in `../vscode` (e.g., a small utility under `src/vs/base/common/` with a matching unit test file).

### 2. Launch isolated VS Code Insiders host

Launch VS Code Insiders against the fixture repo (or an empty window if keeping diagnostics out of the fixture) with the candidate extension on port `33333`:

- Set `AGENT_MAESTRO_PROXY_PORT=33333` (or verify `agent-maestro.proxyServerPort` in the Insiders profile is `33333`; never mutate shared user settings without approval).
- Pass `--extensionDevelopmentPath <repo-root>`.
- Wait until `http://127.0.0.1:33333/openapi.json` and `http://127.0.0.1:33333/api/v1/lm/chatModels` respond `200`, and locate the Insiders **Agent Maestro** extension output log file so every client round can be correlated by timestamp and path.
- Pick an available model from `/api/v1/lm/chatModels` for each protocol family:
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

Create a temporary working directory (e.g., `mktemp -d`) for isolated client configs and raw transcripts, and remove it at cleanup. Run one client at a time:

1. **Codex CLI** (`POST /api/openai/v1/responses`)
   - Override provider base URL to `http://127.0.0.1:33333/api/openai/v1` via `--config` (`model_providers.am.base_url`, `model_providers.am.wire_api="responses"`, `model_provider="am"`, `model="<gpt-model>"`), with `--ignore-user-config --ephemeral --sandbox workspace-write --json`.
   - Use an isolated `CODEX_HOME` if needed so `~/.codex` is untouched.
2. **Claude Code** (`POST /api/anthropic/v1/messages`)
   - **Isolation is mandatory:** set `CLAUDE_CONFIG_DIR` to a temp directory AND pass `--settings '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:33333/api/anthropic","ANTHROPIC_AUTH_TOKEN":"<key-or-dummy>"}}'` alongside env `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`. Without this, `~/.claude/settings.json` can override env vars and send traffic to `:23333`.
   - Pass `--bare --strict-mcp-config --mcp-config '{"mcpServers":{}}' --model <claude-model> --allowedTools Read,Grep,Glob,Edit --permission-mode acceptEdits --output-format stream-json --verbose -p "$PROMPT"`.
3. **Antigravity CLI (`agy`)** (`POST /api/gemini/v1beta/models/<model>:streamGenerateContent`)
   - Unset any inherited `ANTIGRAVITY_*` env vars (`env -u ...`) so nested invocation does not attach to a parent `agy` session.
   - Set `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:33333/api/gemini` and `GEMINI_API_KEY=<key-or-dummy>`.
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

1. Stop only the test-owned VS Code Insiders host on `:33333` and verify port `33333` is no longer listening while `:23333` (if previously active) remains untouched.
2. Confirm `../vscode` is clean at its original commit SHA and remove temporary config/transcript directories.
3. Present a concise summary table:
   - Client & version, model, endpoint, elapsed time, request rounds, diff stats, `cache_read` sequence, AM log errors/warnings, and pass/fail status.
   - Follow `docs/llm-compatibility.md#diagnostic-logs` before sharing any raw log excerpts.
