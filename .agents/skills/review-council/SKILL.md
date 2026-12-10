---
name: review-council
description: Run a multi-agent, multi-model adversarial review council (Claude Code CLI, Codex CLI, and Antigravity CLI) in parallel read-only mode, synthesize findings & verdicts as Chair, fix accepted issues, and loop up to 3 rounds until only nitpicks or push-backs remain. Produces a final human-readable multi-round report. Use when reviewing major features, architecture/design docs, or before merging a branch/PR.
---

# Multi-Agent Review Council

Orchestrate an independent multi-agent review council (**Claude Code CLI**, **Codex CLI**, and **Antigravity CLI**), act as **Chair** to triage and fix accepted issues, and iterate automatically up to **3 rounds** until the change converges (zero Critical/Important accepted issues remaining, only Nitpicks or documented Push-backs).

Unlike `/code-review` (fast single-pass, same-model two-axis check), this workflow intentionally pairs **different models and agent harnesses** to counter single-model blind spots and self-confirmation bias.

## Core Design Principles

1. **Read-only reviewers, single-writer Chair:** Every council member runs strictly read-only so parallel reviewers never edit files or conflict with each other. Only the Chair edits code, runs builds/tests, and commits (if asked).
2. **Evidence-based triage, never blind majority vote:**
   - Objective bugs, security/safety flaws, crash paths, resource leaks, and clear spec violations → **Accept & fix**.
   - Style opinions, speculative abstractions, or trade-offs conflicting with repo rules (`AGENTS.md`) or verified runtime facts → **Push back** with concrete evidence.
3. **Anti-oscillation & incremental convergence:**
   - Round 1 reviews the full scope (Spec + Standards/Smells + Bugs/Security/Lifecycle).
   - Rounds 2 and 3 pass the prior round's **Disposition Ledger** (`Accepted & Fixed` + `Pushed Back with Rationale`) and the **incremental diff since the previous round** to every reviewer.
   - Reviewers are explicitly instructed **not** to re-raise pushed-back items unless they present new counter-evidence, and **not** to flip-flop on stylistic choices fixed in an earlier round.
4. **Hard convergence bound:** Stop automatically when any of the following holds:
   - **Blocked / Incomplete:** **Zero** council members completed a valid review in the current round (all unavailable/errored/timed out) → do **not** declare convergence; stop immediately and report the incomplete review and errors to the human.
   - **Converged:** At least one council member completed a valid review in the current round **and** zero remaining `Critical` or `Important` accepted items across all completed reviews (only `Minor/Nitpick` or documented `Push-back`), OR
   - **Cap reached:** **3 rounds** completed (remaining unresolved disputes are escalated to the human in the final report).

## Inputs & Defaults

Determine from the user request (ask only if truly ambiguous):

- **Target (`scope`):**
  - Uncommitted workspace changes (`git diff HEAD` + untracked files), OR
  - Branch/commit range (`git diff <base>...HEAD`, plus `git log <base>..HEAD --oneline`), OR
  - Specific document/design file(s) (e.g., `docs/YYYY-MM-DD-*-design.md`).
- **Spec source:** Linked issue, design doc under `docs/`, or explicit user prompt. If absent, reviewers run Standards + Engineering Quality only and note "No spec".
- **Standards sources:** `AGENTS.md` (always include if present), plus Fowler code smells baseline (from `.agents/skills/code-review/SKILL.md` if present).
- **Council roster (auto-detected, graceful degradation):**
  1. **Claude Code (`claude`)** — preferred invocation:
     ```bash
     env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SSE_PORT \
       claude -p --model claude-opus-5.5 --effort xhigh \
       --tools "Read,Glob,Grep" --permission-mode dontAsk -- "<PROMPT>"
     ```
     _(Always pass `--` before the prompt because `--tools` is variadic. Omit `--model` / `--effort` only if unavailable in the local environment.)_
  2. **Codex CLI (`codex`)** — preferred invocation:
     ```bash
     codex exec --ephemeral --sandbox read-only \
       --model gpt-6.2-astra -c 'model_reasoning_effort="xhigh"' \
       -C "<REPO_DIR>" -o "<OUT_FILE>" "<PROMPT>"
     ```
     _(Use `--ephemeral` so review runs never pollute `~/.codex/sessions/`. Omit `--model` / `-c model_reasoning_effort` only if unavailable in the local environment. Do NOT use `codex exec review` when passing custom spec/ledger instructions + file paths, because `codex exec` gives full control over prompt + `-o` output capture.)_
  3. **Antigravity CLI (`agy`)** — preferred invocation:
     ```bash
     agy --sandbox --disable-slash-commands \
       --settings '{"permissions":{"deny":["write_file(*)","command(*)"]}}' \
       --model gemini-4-neon-xhigh --effort xhigh \
       -p "<PROMPT>"
     ```
     _(Note: `--settings '{"permissions":{"deny":["write_file(*)","command(*)"]}}'` enforces hard read-only isolation because `Deny` overrides `auto` / `allow` rules and prevents workspace writes or shell execution; `-p` takes the prompt string as its immediate value, so place all flags **before** `-p "<PROMPT>"`. Pass `--add-dir <SCRATCH_DIR>` if the prompt references files outside the repo. Do not pass `--mode plan` together with `--disable-slash-commands`, as `agy` warns it has no effect in print mode. Omit `--model` / `--effort` only if unavailable in the local environment; if `agy` is unavailable or fails, fall back to a clean read-only subagent if supported by the host, or note the unavailable seat.)_
  - **Graceful degradation:** Before Round 1, probe `command -v claude`, `command -v codex`, and `command -v agy` availability. Run all available members in parallel (minimum 2 distinct reviewers recommended). If any CLI is missing or fails (auth/quota/timeout), record the error in the report and proceed with the remaining reviewers rather than blocking indefinitely.
- **Max rounds:** `3` (default; overridable if the user specifies fewer/more).

## Process

### Step 0: Prepare Scratch Workspace & Preflight

1. Create a temporary scratch directory (e.g., inside the conversation scratch dir or `mktemp -d /tmp/review-council-XXXXXX`) to hold per-round patches, prompts, and raw reviewer outputs so the repository stays clean.
2. Verify the target diff or file is non-empty. Capture:
   - List of modified + untracked files (`git status --short` / `git diff --name-only`).
   - Full patch file (`round1.patch`) for code reviews (and list untracked files explicitly, since `git diff` omits them).
3. Detect available reviewers and announce the council roster, target scope, and spec source.

### Step 1: Run Council Round $k \in \{1, 2, 3\}$ (Parallel Read-Only)

Build a shared review brief written to `<scratch>/round-<k>-prompt.md` containing:

- **Repository path & scope:** Exact diff/patch path, list of modified & untracked files, or target doc path(s).
- **Axes to cover:**
  1. **Spec conformance** (quote exact spec sections for missing, partial, wrong, or out-of-scope behavior).
  2. **Standards & Code Smells** (cite `AGENTS.md` rules and Fowler smells; skip anything lint/typecheck already enforces).
  3. **Correctness, Security, Concurrency & Lifecycle** (crashes, path/command injection, race conditions, resource leaks, error handling, test gaps).
- **For Round $k \ge 2$ — Incremental Context & Anti-Oscillation Contract:**
  - Include `<scratch>/round-<k>-delta.patch` (the exact changes made since Round $k-1$).
  - Include the **Disposition Ledger** from Rounds $1 \dots k-1$:
    - Every **Accepted & Fixed** item (ID, summary, files changed).
    - Every **Pushed Back** item (ID, summary, concrete rationale).
  - Add explicit rules:
    > 1. Verify that every previously Accepted item is actually and cleanly fixed without regressions.
    > 2. Check the incremental changes for newly introduced bugs or edge cases.
    > 3. Do NOT re-raise items marked Pushed Back unless you have concrete new counter-evidence (code path, runtime behavior, or spec quote not previously addressed).
    > 4. Do NOT suggest stylistic reversals that oscillate against earlier accepted fixes.
- **Review discipline (keep rounds fast & read-only):**
  - Instruct reviewers to inspect code statically and NOT run build/test suites themselves (the Chair already runs the project's full validation suite between rounds).
- **Required Output Format (enforced for every reviewer):**
  - `## Verdict`: exactly one of `Approve`, `Approve with minor revisions`, or `Request changes`.
  - `## Critical` (bugs, security/safety flaws, crash paths, data corruption, broken spec contracts).
  - `## Important` (race conditions, edge cases, missing spec behavior, lifecycle leaks, significant test gaps).
  - `## Minor / Nitpicks` (style, clarity, smells, small suggestions).
  - Every finding must cite exact `file:line` and concrete evidence.

Launch all available council members **in parallel** and wait for all to complete (set sensible timeouts, e.g., 5 minutes per CLI call).

### Step 2: Chair Synthesis & Triage

Once all reviewers finish Round $k$:

1. **Read every raw review output** in full and verify every cited `file:line` against the actual codebase — never take a finding on faith (reviewers sometimes hallucinate line numbers or miss surrounding guards).
2. **Deduplicate & cross-reference** overlapping findings across reviewers (note which reviewers raised each issue, e.g., `[Claude + Codex]`, `[Antigravity + Codex]`, `[Codex]`).
3. **Classify every finding** into a unified Round $k$ Disposition Table:
   - `Accept (Fix)` — valid Critical/Important issue (or low-risk, high-value Minor worth fixing alongside).
   - `Push back` — false positive, intentional trade-off, out-of-scope, or contradicted by repo rules / verified runtime behavior (must state a clear technical reason).
   - `Nitpick (Defer)` — purely cosmetic/optional suggestion not worth code churn.
4. **Check termination condition:**
   - First verify that **at least one** council member produced a complete, valid review for Round $k$. If **zero** reviewers succeeded (all unavailable, errored, or timed out), do **not** mark the round as converged — stop immediately, report status `Blocked / Incomplete`, and list each failure in Step 4.
   - If at least one review succeeded and **zero** `Critical` and **zero** `Important` items are classified as `Accept (Fix)` → **CONVERGED**. Stop the loop and jump to Step 4.
   - If $k = \text{max\_rounds}$ (default 3) → Apply any clear `Accept (Fix)` items? **Policy:**
     - If remaining `Accept (Fix)` items exist in Round 3, either fix + validate them and stop (reporting them as fixed in Round 3 without a Round 4 review), OR if anything is high-risk/ambiguous, leave it for human decision and clearly flag it. Prefer fixing clear objective bugs in Round 3 and running full validation before closing.

### Step 3: Implement Fixes & Validate (Before Next Round)

1. Apply all `Accept (Fix)` items for Round $k$ cleanly, adding/updating unit tests for every fixed bug or security boundary.
2. Run project validation commands (per `AGENTS.md` — e.g., formatter, `pnpm check-types`, `pnpm lint`, and `pnpm test` when behavior changes). Do **not** proceed to Round $k+1$ with broken builds or failing tests.
3. Generate `<scratch>/round-<k+1>-delta.patch` capturing all edits made in Round $k$ (including newly added files) and update the Disposition Ledger.
4. Proceed to Round $k+1$.

### Step 4: Produce Final Human Review Report

Present a clear, concise, structured report for the human reviewer covering:

1. **Executive Summary**
   - Target scope, spec source, active council members & models/harnesses used.
   - Total rounds executed, final verdicts per reviewer, and convergence status (`Converged`, `Max rounds reached`, or `Blocked / Incomplete`).
   - Validation status (typecheck, lint, test counts, E2E if run).
2. **Round-by-Round Progression**
   - For each round ($1 \dots N$):
     - Per-reviewer verdicts and finding counts (`Critical / Important / Minor`).
     - Key accepted findings (noting cross-reviewer consensus) and how they were fixed (with clickable `file://` links).
     - Key push-backs and their technical rationale.
3. **Final Disposition Summary**
   - **Resolved across rounds** (high-signal list of bugs/risks eliminated).
   - **Remaining Nitpicks / Deferred items** (short bullet list).
   - **Pushed-back or Human-Decision Items** (explicitly surfaced so the human can override the Chair on any judgment call).
4. **Cleanup**
   - Confirm no temporary review files were left inside the git working tree (`git status --short` shows only intended changes).

## Guardrails

- Never run reviewers with write permissions (`--dangerously-bypass-approvals-and-sandbox`, `accept-edits`, etc.).
- Never commit or `git push` automatically as part of the review loop unless the user explicitly requested it.
- Keep reviewer prompts focused and self-contained; paste only relevant context rather than dumping unrelated repository files.
- If a reviewer returns an ungrounded finding (wrong line, already handled elsewhere), verify in code and mark it `Push back (verified false positive)` with the exact file/line proof.
