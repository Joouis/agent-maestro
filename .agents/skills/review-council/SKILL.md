---
name: review-council
description: Run independent, read-only Claude Code, Codex and Antigravity reviews of a design, workspace change or branch. Weigh user impact and simpler alternatives, carry decisions across rounds, and report dissent. Use for council reviews, pre-merge checks and follow-up discussions about trade-offs.
---

# Multi-Agent Review Council

Act as Chair. Reviewers identify risks. The product owner can accept reasonable trade-offs. Separate the problem from the proposed fix and explain both. A reviewer’s suggestion becomes a requirement only when the evidence, specification or an explicit product decision supports it.

## Choose the task

- **Review and fix** is the default council workflow. Review the full scope, fix justified issues within the request, validate and review the incremental changes. Stop at convergence or the round limit (default three, honor a user-specified limit).
- **Discussion only** applies when the user wants advice, a comparison, a review without edits or another discussion of a previous decision. Run one independent parallel pass unless the user specifies otherwise. Report trade-offs and a recommendation. Leave the subject unchanged and do not claim convergence. An explicit follow-up after a capped review is a separate discussion with the earlier history attached.

## Prepare the review

1. Pin the repo, baseline and target. Use `git diff HEAD` plus relevant untracked files for a workspace review, `git diff <base>...HEAD` and `git log <base>..HEAD --oneline` for a branch, or the named documents and exact proposal for a design. Verify the scope is nonempty. Record initial status and snapshot the selected files, including additions and deletions.
2. Identify the user's goal, constraints, non-goals, and spec sources. Separate current behavior, proposed behavior and experimental results. If no spec exists, say so and assess standards and engineering quality. Apply `AGENTS.md` when present. Treat the Fowler baseline in [code-review](../code-review/SKILL.md) as heuristics. Skip checks already enforced by tooling.
3. Use a private scratch directory outside the working tree for snapshots, the full patch, per-round prompts, raw reviews, deltas and the disposition ledger. Exclude secrets and unrelated content. Probe `command -v claude`, `command -v codex` and `command -v agy`. Announce the mode, reviewers, scope and spec.

## Carry decisions across rounds

Start each reviewer in a fresh session by default. The Chair supplies the same relevant history to every reviewer, even when a harness can resume a session.

- Maintain one cumulative **disposition ledger**. Give each distinct issue a stable ID. Record the round, reviewers, evidence and impact, decision, justification, changed files or unresolved question, and verification status. Preserve earlier decisions when a later one supersedes them. Include residual risks and what would justify revisiting them.
- From round two, include the ledger and the **exact delta since the last reviewed snapshot** in every brief. Include untracked changes and removals. Supply the contents directly or as accessible scratch files. A repeated diff against HEAD cannot isolate the Chair’s edits.
- For a later continuation, recover the prior report, ledger and last reviewed snapshot or patch when available. Include final fixes that never received another review. If history is incomplete, say what is missing, mark reconstructed summaries and review the relevant current files. Never imply a reviewer remembers an earlier conversation.
- Verify prior fixes and inspect new interactions. Reopen a settled decision only for new evidence, a changed constraint or an explicit request to reconsider it. Name the reason and retain the original problem even if its solution changes. Avoid stylistic reversals.

## Run independent reviewers

Write a shared brief with the target files, spec, standards, history and questions. When the scope touches very large files (e.g. multi-thousand-line drivers), pre-extract the exact diff or focused code excerpts into the scratch directory so reviewers spend their budget on reasoning rather than repeated file reads. Launch all available members **in parallel** and wait for completion. Use a sensible timeout per invocation (typically five minutes; raise to **600 seconds** when running `claude-opus-5.6` with `--effort xhigh` on broad design or concurrency reviews). For Antigravity (agy), set both the outer process timeout and `--print-timeout` to **360 seconds** per attempt and allow the full interval when waiting for the group. Keep reviewers read-only. Ask for static inspection only, with no edits, builds, tests, unrelated tools or further delegation. Only the Chair may edit and validate.

### Questions for reviewers and Chair

Review spec conformance, maintainability, correctness, security boundaries, concurrency, lifecycle, error handling and test coverage as relevant. For a proposed mechanism, a requested fix or a proposed removal, answer three questions in proportion to the risk. Group related issues when the answers are shared.

1. **Who encounters this, and when?** Give a concrete user workflow and trigger. Distinguish observed failures from plausible scenarios. State when frequency is unknown.
2. **What is the worst credible consequence of leaving it alone?** Describe impact, reversibility and recovery. A rare but serious outcome still matters.
3. **What is the least costly adequate response?** Compare reuse, a smaller change, deferral or accepting the risk. Weigh implementation, maintenance and user effort. Explain the residual risk and what evidence would warrant additional complexity.

Use the same criteria for keeping and cutting complexity. Distinguish required outcomes from optional mechanisms. Do not inflate severity for a hypothetical edge case or recommend removing a safeguard without explaining how the required outcome survives.

### Output contract

- **Review and fix** — require `## Verdict` with `Approve`, `Approve with minor revisions` or `Request changes`, then `## Critical`, `## Important` and `## Minor / Nitpicks`. Use `None` for empty sections. Reserve Critical for credible severe harm or broken core contracts, Important for material user impact or implementation gaps, and Minor for optional improvements.
- **Discussion only** — request a recommendation for each option (keep, simplify, defer or remove), the consequential trade-offs, and the smallest useful validation. Invite disagreement with the Chair and earlier decisions. Ask reviewers to identify which prior protections still matter and what would change their recommendation.
- In either mode cite actual `file:line` locations and concrete evidence for findings. Identify the applicable requirement. Use proposal or decision IDs for options outside the files. Keep answers concise.

### Preferred CLI invocations

Use the named model and effort when available. Only drop unavailable options. The prompt includes the scoped inputs or paths. Grant access only to the necessary scratch material.

```bash
env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SSE_PORT \
  claude -p --model claude-opus-5.6 --effort high \
  --no-session-persistence --strict-mcp-config \
  --tools "Read,Glob,Grep" --permission-mode dontAsk -- "<PROMPT>"
```

Use `--effort high` as the default for routine and incremental rounds so reviews finish reliably within 3–5 minutes; escalate to `--effort xhigh` (with a **600s** outer timeout and pre-extracted scratch excerpts for large files) for complex design, concurrency, or security-boundary reviews. Use `--` before the Claude prompt because `--tools` is variadic. Use `codex exec` for custom briefs and output capture. Keep Codex ephemeral and disable unrelated integrations when supported.

```bash
codex exec --ephemeral --sandbox read-only \
  --disable computer_use --disable apps --disable plugins \
  --model gpt-6.2-astra -c 'model_reasoning_effort="xhigh"' \
  -C "<REPO_DIR>" -o "<OUT_FILE>" "<PROMPT>"
```

```bash
agy --sandbox --disable-slash-commands --print-timeout 360s \
  --settings '{"permissions":{"deny":["write_file(*)","command(*)"]}}' \
  --model gemini-4-neon-xhigh --effort xhigh \
  -p "<PROMPT>"
```

Keep all Antigravity flags before `-p`. Use `--add-dir <SCRATCH_DIR>` when needed. Keep the sandbox and denial rules. If Antigravity fails, use a clean read-only subagent when available and authorized, or record the unavailable seat. Record any missing tools, timeouts, retries and substitutions. Continue with valid reviews, preferably from at least two distinct reviewers.

## Decide, validate and stop

Read every completed review in full. Check citations against the current files, deduplicate by underlying consequence and attribute disagreements. Decide by evidence and user priorities. A majority vote or a target of zero findings cannot justify additional scope.

- **Fix** a verified defect or requirement gap with the smallest adequate change. For a discussion, record this as a recommendation only.
- **Accept risk** when the product owner explicitly allows the trade-off or has delegated that decision within clear bounds. Record the remaining consequence, rationale and revisit trigger. Keep an unapproved material trade-off open for the owner.
- **Defer** an optional improvement until there is a concrete need. **Push back** on an unsupported or out-of-scope claim with evidence. Preserve uncertainty when evidence is insufficient.
- **Escalate** material unresolved choices. Do not silently waive explicit requirements, credible data loss, security or safety issues. Severity and disposition are separate. Never relabel a real risk to close a round.

- **Blocked / Incomplete** if zero reviewers produce a valid review in a round. Stop and report why. With partial coverage, identify the missing perspectives.
- **Discussion complete** after the requested discussion, with any open decisions visible. This does not establish convergence.
- **Review and fix** applies accepted changes and appropriate tests, then validates per repo rules. Stop and report any unresolved validation failure. Report **Converged** only when a valid round verifies earlier material fixes and leaves no required Critical or Important changes or material decisions open. Otherwise circulate the next brief or report **Max rounds reached** at the limit. Identify last-round fixes awaiting independent review.

Never commit or push without an explicit request.

## Report and handoff

Summarize scope, mode, spec, actual participants, round count, outcome and validation. For each round report reviewer verdicts and raw severity counts or discussion recommendations. Separate duplicate findings from distinct risks. Link important changes and explain rejected suggestions, accepted risks, deferrals, dissent and decisions left to the owner.

Update the ledger after the **last** round too. Include a compact handoff in the report or alongside it with the baseline, ledger and final delta or a reference to a retained snapshot. Keep sensitive logs and full transcripts out of the handoff. Temporary files may disappear between runs. Check `git status --short` for unintended edits and keep review artifacts outside the repository.
