# AGENTS.md

Guidance for AI coding agents working in this repository. Human contributors should read `README.md` first.

## Project overview

Agent Maestro is a VS Code extension that:

- Exposes a local proxy server (default port `23333`) presenting OpenAI-, Anthropic-, and Gemini-compatible APIs backed by the VS Code Language Model API (GitHub Copilot models), used by clients such as Claude Code, Codex, and Gemini.
- Configures those clients, and serves a small control API for files, workspace, and model discovery. See the [v3 access matrix](README.md#access-and-authentication) for direct local and remote requirements.

Task orchestration of third-party extensions (Roo Code, Cline, Kilo Code) and the MCP task server were removed in v3; do not reintroduce them.

Primary language: **TypeScript** (ESM). Runtime and package-manager requirements are defined in `package.json` (`engines` and `packageManager`).

## Repository layout

- `src/extension.ts` — extension entry point.
- `src/commands/` — VS Code command handlers registered in `package.json`.
- `src/server/` — the proxy server.
  - `routes/anthropicRoutes.ts`, `routes/openai/` — API-compatible endpoints.
  - `schemas/` — Zod request/response schemas (also drive OpenAPI).
  - `utils/` — request conversion helpers between Anthropic/OpenAI and the VS Code LM API.
- `src/agents/` — multi-agent Podium session hub, `JsonlTailer`, shared ACP client/controller (`drivers/acpClient.ts`, `drivers/acpManagedController.ts`), and agent drivers (`codexDriver.ts`, `claudeDriver.ts`, `copilotDriver.ts`, `agyDriver.ts`).
- `src/utils/` — shared utilities (logger, config, chat-model resolution, Claude Code helpers).
- `src/test/` — Mocha tests run via `@vscode/test-electron`.
- `web/` — bundled Podium SPA (React + Vite + Tailwind v4, pnpm workspace member built into `dist/web/`).
- `.agents/skills/` — repo skills (`code-review`, `review-council`, `proxy-e2e`, `podium-e2e`).
- `docs/README.md` — index of current guides, runbooks, and historical designs; `website/` contains the landing page.
- `.changeset/` — pending release notes (Changesets).

## Known upstream (VS Code) issues

- **Image MIME re-encode** — the VS Code LM API re-encodes images to PNG when both dimensions exceed 768px without updating their declared MIME type, which breaks providers that sniff bytes (e.g. Anthropic vision) and expands large JPEGs into lossless PNGs. Worked around in `src/server/utils/imageMime.ts` and budgeted in `src/server/utils/responseImages.ts` (`projectedBytes`). **Re-check both whenever bumping `engines.vscode`** — if upstream starts preserving the source format, remove the MIME workaround (or it will cause a new mismatch) and revisit `projectedBytes` / JPEG pre-shrinking. See `docs/vscode-image-mime-defect.md`.
- **Copilot strips `tool_search` tools** — Copilot's Responses API path (GPT models) drops any LM tool named `tool_search`, which it reserves for its own agent. Client Responses `tool_search` is therefore registered as `agent_maestro_tool_search` in `src/server/utils/openaiResponses.ts` and mapped back to native items. **Re-check when bumping `engines.vscode`** if Copilot changes this behavior.
- **Tool-result images are never resized** — VS Code's `_chat.resizeImage` command (`chatImageUtils.ts`) returns a bare `Uint8Array` instead of a `VSBuffer`, so it reaches Copilot Chat as a plain object; Copilot's `VSCodeImageServiceImpl.resizeImage` then fails its `instanceof Uint8Array` check and sends the original bytes. Top-level user images go through `$sendChatRequest`, which wraps the result and resizes correctly. Effects on Copilot's `/chat/completions` path: tool-result images above about 1.1 MiB fail with `400 invalid_request_body` or 413, and Gemini ignores smaller ones. Copilot's own `/responses` path (GPT) already moves tool-result images into a user message. `toolHistoryToVSCode` in `src/server/utils/toolResultPairing.ts` therefore promotes tool-result media into a following user message. **Re-check when bumping `engines.vscode`**: once `_chat.resizeImage` returns a `VSBuffer`, large images no longer need promotion (Gemini may still ignore tool-result images).
- **Copilot Gemini rejects valid MCP JSON Schema constructs** — Copilot's `/chat/completions` path for Gemini models rejects array-level `enum`, `anyOf` + sibling `type`/`properties`/`required` (and `oneOf` + sibling `properties`/`required`), `type: [...]` arrays anywhere inside `allOf`, top-level union/`allOf` schemas without `properties`, and bare boolean schemas (`true` / `false`) in `properties`/`items`/`prefixItems`/`anyOf`/`oneOf`/`allOf` with HTTP 400 `invalid_request_body`. Worked around in `src/utils/copilotToolSchema.ts` (wired via `withCopilotConfiguration` in `src/utils/chatModels.ts`). **Re-check when bumping `engines.vscode`** or if Copilot/Gemini relaxes tool schema validation.

## Commands

Run via pnpm. Do not use npm or yarn.

| Task                | Command            |
| ------------------- | ------------------ |
| Install deps        | `pnpm install`     |
| Type-check          | `pnpm check-types` |
| Lint                | `pnpm lint`        |
| Build (dev)         | `pnpm build`       |
| Build (prod)        | `pnpm build:prod`  |
| Run tests (ext)     | `pnpm test`        |
| Run tests (web)     | `pnpm test:web`    |
| Watch (build + tsc) | `pnpm watch`       |
| Add a changeset     | `pnpm changeset`   |

`pnpm test` boots a VS Code test host and is slow; prefer `pnpm check-types` + `pnpm lint` for fast feedback during edits, and only run the full test suite when behavior changes.

Default validation checklist before opening or updating a PR:

- `pnpm check-types`
- `pnpm lint`
- `pnpm test:web` (when `web/` changes)
- `pnpm test` (when extension behavior changes)

Pre-commit runs ESLint and Prettier via Husky + lint-staged. Do not bypass with `--no-verify`.

## Code style

- Prettier (`.prettierrc`) and ESLint (`eslint.config.mjs`) are authoritative — let them format. Imports are sorted by `@trivago/prettier-plugin-sort-imports`.
- TypeScript strict mode. Prefer explicit types on exported APIs; let inference handle locals.
- ESM only (`"type": "module"`). Use `import`/`export`, never `require` in source.
- Logging goes through `src/utils/logger.ts` (`logger.info` / `logger.warn` / `logger.debug` / `logger.error`). Do not use `console.*` in `src/`.
- Avoid emojis in source, logs, and commit messages unless the user requests them.

## Editing conventions

- Prefer editing existing files over creating new ones.
- For behavior changes, review and update existing user-facing docs first (especially `README.md`) instead of creating new docs unless clearly needed.
- Don't add comments that restate the code. Reserve comments for non-obvious _why_ (constraint, workaround, surprising invariant).
- Don't add backwards-compatibility shims, dead exports, or "// removed" markers when deleting code — just remove it.
- Don't introduce new abstractions or refactors outside the scope of the requested task.
- Validate at system boundaries (request handlers, external APIs). Trust internal calls.

## Tests

- Extension tests live under `src/test/` and use Mocha + Node `assert`. Match the existing `suite` / `test` style.
- Podium web UI tests live alongside components under `web/src/**/*.test.{ts,tsx}` and run via Vitest + `happy-dom` + `@testing-library/react` (`pnpm test:web`).
- Add tests for new request-conversion logic, new route behavior, Podium UI logic, and any bug fix with a reproducible case.
- UI/extension-host behavior cannot be covered by unit tests alone — if the change affects VS Code commands or UI, say so explicitly rather than claiming verification.

## Commits, changesets, and releases

- Commit message style follows Conventional Commits (`fix(scope): …`, `feat(scope): …`, `refactor: …`). See `git log` for examples.
- **Every user-visible change needs a changeset.** User-visible includes anything users can see or feel (UI text/behavior, API behavior, bug fixes, performance improvements). Developer-only internal changes (e.g., tests-only updates or refactors/tooling changes with no user-facing effect) generally do not need a changeset. Run `pnpm changeset`, pick `patch` / `minor` / `major`, and commit the generated file in `.changeset/`.
- Release flow: a maintainer runs `pnpm changeset:version` (bumps `package.json`, regenerates `CHANGELOG.md`, deletes consumed changesets) and opens a release PR. Agents should not bump versions or edit `CHANGELOG.md` directly unless explicitly asked to cut a release.
- Never force-push or push directly to `main`.
- When the user explicitly asks to open a PR, you may push the task's feature branch without further confirmation. For an open PR, you may push requested follow-up changes to its source branch without further confirmation.

## Risky actions — confirm first

Ask before doing any of these, even if a prior similar action was approved:

- Any other permitted `git push`.
- Branch deletion or tag creation.
- Editing CI workflows in `.github/`.
- Publishing to VS Code Marketplace / Open VSX (`publish:vs-marketplace`, `publish:open-vsx`).
- Deleting or rewriting `.changeset/` entries, `CHANGELOG.md`, or version fields.
- Adding, removing, or bumping dependencies, or changing package/runtime versions.

## Pull requests

- Keep PRs scoped to one logical change. Split release-prep commits from feature/fix commits.
- PR title mirrors the primary commit (`fix(anthropic): …`).
- PR body: short summary + test plan checklist. Reference the changeset.

### After opening or updating a PR

Do this proactively for PRs you opened or pushed to in the current task:

- **Check CI and reviews.** Inspect CI checks and all review feedback on the latest commit, including GitHub Copilot and other inline review threads (`gh pr view --comments` omits inline threads). Automated reviews can land after CI; wait up to 10 minutes after CI finishes, then report anything still pending. Fix CI failures introduced by the PR and report unrelated or flaky ones.
- **Triage for real impact and convergence.** Treat each comment as a claim to verify against the actual code, not an instruction. Change code only for confirmed issues with a realistic trigger and meaningful impact (rare but severe security/data-loss risks still count). Decline contrived edge cases, speculative hardening, and out-of-scope churn so the PR converges instead of expanding scope.
- **Batch fixes and validate.** Add targeted regression tests where warranted, rerun the relevant validation checks, and batch each round's fixes into one push (`git push` still requires confirmation unless explicitly authorized for the task).
- **Reply and resolve inline threads.** Reply to every inline comment once addressed — citing the pushed commit SHA when fixed, or concise code-backed evidence when declining or deferring. Reply directly to automated reviewers (e.g., Copilot); draft replies to human reviewers for user confirmation unless explicitly authorized. Resolve fixed threads and evidence-backed declined bot threads; leave deferred threads and declined human threads open.
- **Know when to stop.** Finish once CI is green and no confirmed issue remains — zero comments is not the goal. If automated reviews keep churning or yield only marginal/contrived edge cases, summarize the remaining items and hand back to the user.
