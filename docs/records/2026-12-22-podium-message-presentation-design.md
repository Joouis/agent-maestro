# Podium message presentation

> **Proposed · 2026-12-22.** Baseline [Agent Maestro 3.0.1 at 9b89236](https://github.com/Joouis/agent-maestro/tree/9b89236376724406fc759fae3db751a56cd2404c). The [browser experience guide](../podium/experience.md#nested-scrolling-and-approvals) describes the shipped work log. This proposal covers Codex, Claude Code, Antigravity CLI (Agy) and GitHub Copilot.

[Phone walkthrough](#one-turn-on-a-phone) · [Folding rules](#when-a-turn-folds) · [Driver evidence](#evidence-by-driver) · [Completion and time](#completion-and-time) · [Acceptance tests](#acceptance-tests)

## Decision

Show the agent's work directly in the conversation as it happens. When the turn completes, fails or stops, collapse its activity by default under **one expandable line above the result**. Keep the answer or any partial reply visible, together with the reason for failure or interruption when available. Opening the line restores each activity in its original position. A reader already inspecting a command keeps their place.

Today [TranscriptItem](../../web/src/components/TranscriptItem.tsx) marks only the trailing work log active. An answer, recorded question or approval can displace it while the agent is still running. The card can then close, reopen when an unmarked reply is reclassified, or hide the only useful output. Its inner scrolling also makes long commands awkward to follow on a phone.

Use the same default wherever the outcome is confirmed. The [CLI observations](#cli-observations-on-2026-12-23-utc) explain why evidence differs. Managed requests can use runtime results. Observed and cold Claude, Copilot and Agy sessions without those results offer manual review for apparent successes. Reconstruct durable stops and failures on every read. A fold based solely on runtime evidence can reopen after eviction, a fresh visit or a host restart. Preserve valid explicit reader choices. Cold Codex can still use its recorded completion. Keep [four-agent validation](../podium/roadmap.md#conversations) open through implementation. This proposal does not authorize a partial release.

Keep the current composer, session controls, notification rules, native logs and [ownership checks](../podium/architecture.md#control-decisions). The display decision never enables Send, Stop, approval or steering. No new preference or per-agent theme is needed.

## One turn on a phone

A developer asks Claude Code to preserve the destination after login. The following snapshots use illustrative text and timing. Each chevron is a disclosure button.

**Working.** A single tool opens directly. Multiple calls in the same range share one expandable row. The latest activity updates in place.

```text
                 Keep the return path after login.

I'll check how the callback chooses a destination.

Running pnpm test login  3 calls ›
```

**Answer arriving.** The test finishes and the first answer appears. The earlier content stays where it was, even when the first answer block is marked final.

```text
                 Keep the return path after login.

I'll check how the callback chooses a destination.

1 file read, 1 edit, 1 command ›

Login now returns you to the page you requested.

Working…
```

**Complete.** The user was following the end. Both parts of the answer survive. The file summary belongs to the turn and remains reachable in both states.

```text
                 Keep the return path after login.

Worked for 2m 34s ›

Login now returns you to the page you requested.
An expired session still opens the sign-in page.
All 8 login tests passed.

› Files changed · 1
```

**Reviewing.** Tapping the elapsed time restores the progress messages and summaries of consecutive successful calls. Open a summary to inspect individual rows. Choosing **Diff** from **Files changed** also opens the matching edit, selects its recorded diff and moves focus there. Closing the activity leaves the answer and file summary in place.

```text
Worked for 2m 34s ⌄

I'll check how the callback chooses a destination.

1 file read, 1 edit, 1 command ⌄
  Read     src/login.ts
  Edited   src/login.ts ⌄
      Diff   Raw
      − return homePath
      + return savedPath ?? homePath
  Ran      pnpm test login

Login now returns you to the page you requested.
An expired session still opens the sign-in page.
All 8 login tests passed.

⌄ Files changed · 1
    src/login.ts   +1 −1   Diff
```

## Reading surface

Follow the [Podium design system](../../DESIGN.md#typography). Keep the 48rem reading column, existing user bubbles, day and time dividers, 12px phone gutters and 24px gutters from 48rem. The transcript owns vertical scrolling through the work. Existing bounded raw output, diff and request viewers keep their own controls.

| Content                                                         | Presentation                                                                                                                                                            | When the activity closes                                                                                                                                   |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Progress commentary                                             | Left-aligned, 14px regular, wrap prose and preserve line breaks. Same margin as the answer.                                                                             | Hide only confirmed progress.                                                                                                                              |
| Thinking                                                        | Keep `assistant_thinking` events for turn tracking. Omit their text from the conversation.                                                                              | No row, heading or disclosure.                                                                                                                             |
| Tool call                                                       | One row with a verb and target. Use 13px monospace for paths or commands. **Running** becomes **Ran**, **Reading** becomes **Read**, and a failed call says **Failed**. | Fold resolved calls and unfinished foreground calls belonging to a confirmed failure or stop. Keep unowned results and known live background work visible. |
| Answer                                                          | Existing 15px Markdown at 1.65 line height, with copy, timestamps, previews and diagrams. Keep the same message identity across transitions.                            | Preserve every part of the final reply, in order.                                                                                                          |
| Human input, questions, approvals, turn errors and file summary | Keep each component outside all ranges the disclosure hides. Attach **Files changed** after the last visible result, or after the outcome row if it stands alone.       | Always visible.                                                                                                                                            |

**Spacing and hierarchy.** Use 4px between adjacent tool rows, 12px between prose groups and 16px before the answer. Align the elapsed-time row with the answer. Use regular 14px muted gray text and tabular digits for all outcomes. Place a small chevron just after the label and leave the rest of the row clear. The full row is one target. A right-facing chevron opens it, a downward one closes it. Keep the label free of step counts and command previews.

**Tool groups.** During execution and when reopening a folded range, summarize consecutive foreground calls, counting each paired call once. When several are active, show the active count. With one active tool, show its verb and target, followed by the group size for multiple calls. Expanding moves the highlight to the latest pending tool. While waiting for more events, reuse the last tool row for **Working…** and a count. Separate the count from the label with an 8px gap. Keep an in-progress inspection open across grouping changes. A run can start before any progress message. End it at visible prose, a range boundary or a call with an error, background handoff or uncertain result. Leave live activity and work under inspection in place. A file jump opens the corresponding group and tool.

**Tool details.** Keep the verb visible and truncate long targets with an ellipsis on one line. Use the elapsed-time label’s text colors without a hover or expanded fill. Reveal a detail chevron on hover, keyboard focus or expansion. Expanding reveals the input, output, exit status and existing Diff/Raw views as available. Make the full target reachable on touch and keyboard. Place input and output in separate tinted blocks. Each copies only its own content. Show the exit code at the lower right of the output even when the command produced no text. Omit the code if the driver supplied none.

**Progress.** Readers must be able to tell that the agent is working, even before the first entry and between updates. Distinguish active work from waiting for input, loss of connection and a finished turn. Convey this without relying on color or motion alone. The visual treatment of the running state is a separate design decision.

## When a turn folds

A **turn** is the work for one accepted request, including any confirmed steers. **Activity** consists of the progress prose and tools eligible to be hidden. An **answer** is user-facing assistant prose retained after folding. A visible message can arrive before the driver knows its role.

Apply the following rules in order for each turn. A pending interaction or an agent still working on this request prevents automatic folding. A newer turn's session status cannot settle an older turn. If multiple turns could own a live request, leave all plausible owners open until attribution is clear.

| Condition                                                                          | Default presentation                                                        | Disclosure                                                                          |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| No foldable activity                                                               | Render available content directly, including any error or stop notice.      | None.                                                                               |
| Working, awaiting interaction, receiving content or reconciling an incomplete turn | Keep prose and requests visible. Group attributable tools during execution. | None.                                                                               |
| Ambiguous ownership                                                                | Keep the affected rows visible.                                             | None until attribution is clear.                                                    |
| Inconclusive outcome                                                               | Leave activity open.                                                        | Offer manual **Hide activity** / **View activity** only under the conditions below. |
| Success without a usable answer                                                    | Preserve the only output, including tool-only results.                      | Keep the work visible.                                                              |
| Reader inspecting activity when the turn ends                                      | Keep that turn open for all three outcomes.                                 | Expanded outcome row until the reader closes it.                                    |
| Completed                                                                          | Fold once. Leave the final reply visible.                                   | **Worked for 2m 34s** or **View activity**.                                         |
| Failed                                                                             | Fold once. Leave any partial reply and a concise failure reason visible.    | **Failed after 32s** or **Failed**.                                                 |
| Stopped                                                                            | Fold once. Leave any partial reply and an available stop reason visible.    | **Stopped after 32s** or **Stopped**.                                               |

Failure and interruption can close the work even when the agent never produced an answer. The outcome line alone is sufficient if no reason or partial reply exists. Do not invent an assistant message or repeat the outcome as a separate notice. Keep the existing file summary outside the fold.

**Manual review.** For an uncertain outcome, offer a neutral toggle only when the opener is unique, a retained answer will remain after folding, and there is activity to hide. Commentary and tools alone do not qualify. Wait for complete interaction replay and no current work or request for that range. Require an independent later prompt or an end candidate with an inactive owner. Candidate examples include Claude final text, a Copilot trailing reply with step end, or Agy planner prose with synthetic idle. This permits manual review only. Disconnection cannot prove inactivity.

A manually opened turn stays open. A deliberate close survives rerenders and a new independent prompt. If a late error corrects a completed turn, update its label and reason without changing the disclosure state. Resumed work or a live request for that turn overrides a close. An explicit reveal, such as a Diff jump, also opens the target without changing the outcome. Re-evaluate after fresh end evidence. A duplicate event or a late paired result does not start another turn.

```mermaid
flowchart TD
    Start[New or replayed activity] --> Open[Show work inline]
    Open --> Check{Evidence for this turn}
    Check -->|Active or uncertain| Open
    Check -->|Success| Ready{Answer complete and safe to hide work?}
    Ready -->|No| Open
    Ready -->|Yes| Reading{Inspecting this work?}
    Check -->|Stopped or failed| Reading
    Reading -->|Yes| Expanded[Expanded activity with result]
    Reading -->|No| Folded[Outcome row with result]
    Folded -->|Open or reveal edit| Expanded
    Expanded -->|Close| Folded
    Folded -->|New work or request| Open
```

## Deriving the display from history

Build the presentation from ordered [UnifiedEvent](../../src/agents/types.ts) records plus the current requests, replay state and reader choices. Keep the original events intact. Resolve ownership before classifying prose, then choose visibility. Keep the five existing block kinds, including `question_answer`, as rendering inputs. A block kind alone cannot establish a successful turn.

### Assign events to turns

1. Scope identity to the verified host, full endpoint-qualified session ID and current transcript generation. Prefer a native request ID. For Copilot use the request mapping below, even when raw step IDs are present. Otherwise anchor to the recorded opening prompt ID and disambiguate repeated IDs within the generation. Reconcile a later native ID to the existing key when the match is unique. [Turns](../../web/src/components/promptIndex.ts) numbers change when history is prepended. Keep them for navigation only.
2. Accept a Codex running event just before the prompt, and a Copilot start after the prompt under the request ownership rules below. Exclude optimistic previews, command wrappers and tool-derived question replies from prompt boundaries.
3. Match tool results to the original call by call ID and compatible turn ID, including results arriving after another prompt. Update the original row. Reuse [file-change attribution](../../web/src/components/turnChanges.ts) and handle duplicate or conflicting IDs conservatively. A result without a unique owner stays visible. A late terminal for A can resolve A only.
4. Group additional prompts with the same confirmed request ID as steers. Never infer a steer from a repeated Copilot step number. Preserve each prompt and the reply it addressed. Split the activity at each visible interruption. Place one button before the earlier of the first hidden row and the first retained reply and toggle the separate ranges **in place**. Never move work across a prompt. If an untagged prompt could be a steer or a new turn, break the scan there and leave the uncertain range open.
5. A matching request terminal, change of request identity or independent new prompt ends a range. A step end may stop prose lookahead without ending the request. Never scan through an untagged idle or error to reclassify earlier text. Activity before the first loaded opener stays visible until paging establishes ownership.

### Identify the answer

- First recognize [recorded interactions](../podium/drivers.md#recorded-interactions). An `assistant_final` block can contain a question or permission receipt. Exclude those, empty text and standalone browser directives from answer evidence. Keep the question, the prose needed to understand it, and any response outside the fold.
- Retain every explicit `final` message. Fold native Codex `commentary` with the work. If a producer resumes after a final message, leave that message visible and wait for a fresh end.
- Show untagged prose on arrival. Retain the trailing consecutive group of assistant prose in each range, including replies just before a steer or question. Earlier untagged text followed by thinking or a new tool call in that range can become activity. A paired result alone cannot demote a reply.
- On failure or stop, keep the last potential reply visible even when a tool followed it. Include untagged prose and prose marked `commentary` solely because of Claude `tool_use`, Agy tool calls or Copilot tool requests. These heuristics cannot rule out a partial finding. If a later answer exists, fold the earlier progress. Never promote thinking or tool arguments to an answer.
- A failed tool followed by recovery remains an inspectable step. A stale `running` flag cannot overrule a confirmed failure or interruption. Show **No result recorded** in place of **Running** on any owned unfinished call once its turn stops or fails, or when its range is bounded and inactive. While disconnected or unable to establish the state of a previously active call, replace **Running** with **Status unknown**. Leave confirmed results intact. A late matched result updates that row in place.

For example, given `work A → answer A → steer → work B → answer B → success` with one native ID, the collapsed order is `time row → answer A → steer → answer B`. Opening the row puts work A and B back on their respective sides of the steer. This keeps one elapsed time for the whole request and a separate navigation target for each user message.

### Evidence by driver

The owner establishes the outcome from original records, before filling in missing IDs or times. A native ID or an unambiguous request boundary must tie the end to its opener. The browser checks for one matching turn in its loaded window. An inherited ID, relative turn number or current session status cannot resolve competing owners. Success also needs a complete answer, settled foreground tools and no pending request.

Use foreground rules for pending calls unless the driver reports a background handoff. For Agy `GENERIC` results, add an optional boolean `backgrounded` to `tool_result`. Set it to true for a native `RUNNING` handoff, false for a recognized terminal result such as `DONE`, and omit it for unknown states. Show **Started in background** outside the fold for a handoff. It proves neither continued execution nor a successful edit.

| Driver                                                  | What the current reader observes                                                                                                     | Required evidence                                                                                                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Codex](../../src/agents/drivers/codexDriver.ts)        | `final_answer` maps to `final`. Older records may omit the phase. The normalizer can copy the current ID onto an untagged terminal.  | Use a matching `task_complete` after the reply. Check its error before certifying success. Treat `turn_aborted` as interruption. With overlapping turns, require the original terminal ID. Preserve existing batch interleaving of legacy messages. |
| [Claude Code](../../src/agents/drivers/claudeDriver.ts) | `tool_use` and `end_turn` classify text. A duration or interruption can yield idle. The tested managed CLI omitted duration records. | For managed success, join the result to the last stdio assistant UUID and disk `end_turn` text. Preserve all text blocks. Handle an interruption marker before considering a generic error.                                                         |
| [Agy](../../src/agents/drivers/agyDriver.ts)            | Tool-free planner prose generates synthetic idle. ACP chunks identify steps.                                                         | Require successful ACP completion and a matching last planner step as specified below. `ERROR_MESSAGE` can confirm failure.                                                                                                                         |
| [Copilot](../../src/agents/drivers/copilotDriver.ts)    | The reader projects every model step end as idle and silently consumes `abort`. A request may span multiple steps.                   | Use `interactionId` for the request. For managed success match ACP completion and final content. Honor `abort` and `session.error` independently of step ends.                                                                                      |

**Copilot identity.** On transcript events only, represent a verified `data.interactionId` with the namespaced `turnId` value `copilot-interaction:<interactionId>`. Treat unprefixed Copilot IDs from older peers as step hints. Split independent user messages by opener even if their numbers repeat. Only an explicitly shared request identity can establish a steer. Preserve native control identifiers separately.

Prefer the record's own interaction ID. A bare `assistant.turn_start`, including the first step after a prompt and later steps after a consumed end, may bind to the single unambiguous open request. Require an identifiable opener and no unresolved predecessor, queued competitor or conflicting native evidence. Otherwise keep the start unassigned. A step end consumes the step start, never the enclosing request.

Other records lacking an interaction ID may inherit one through a unique compatible active step or matched tool call. If B queues while A runs, keep both candidates. Never transfer a step to the latest prompt by position. With two active steps numbered 0, a bare end for 0 settles neither. Clear the request on a confirmed request boundary or reset.

In passive history a later independent opener can bound a previous range for display without proving success. Require the previous reply and matching step end, no outstanding tools or requests, and evidence of independent delivery rather than a queue or steer. A new fully identified interaction can establish its own range directly. When only bare starts survive and overlap cannot be excluded, leave the rows unassigned and visible. Manual review can be unavailable for that ambiguous range. Do not let one uncertain range block later independently identified requests.

Use the same grouping for [history paging](../../src/server/utils/transcriptWindow.ts), Turns, file attribution and display. Respect explicit step identity on interleaved events. For older hosts, a page may contain extra prompts. Recompute navigation on the loaded records without rewriting history. A step-level idle cannot finish a file summary, clear a pending request, retire a running cue or certify success.

### CLI observations on 2026-12-23 UTC

These are observations of the baseline, before this proposal. On macOS we ran 49 requests in 17 fresh CLI sessions in a disposable workspace. For each of Claude, Copilot and Agy, the first prompt required two file reads, the second exercised a cancellation or controlled edge case and the third requested another read. Capture the native log and the stdio stream independently. Use an isolated Podium host to replay those logs. Compare JSON with initial SSE and a resume after a middle sequence. The counts below describe this sample only.

| Source                                                                           | Observed boundary                                                                                                                                                                                                                                                                                                         | Consequence                                                                                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.322 · live Sonnet 5.5 and Opus 5.5 · 3 sessions                  | Six successes had `terminal_reason=completed`, `stop_reason=end_turn` and a disk answer matching the last stdio assistant UUID. Zero `turn_duration` records, including after exit. All three requested interrupts returned `aborted_tools` with an error flag and wrote an interruption marker.                          | Requiring a duration would miss all six successes. The result envelope's own UUID never matched the reply. An error flag alone would mislabel stops.                 |
| Copilot CLI 1.0.129-5 · live GPT-6.2 Sol, GPT-6 Luna and Sonnet 5.5 · 3 sessions | Nine requests produced 22 `assistant.turn_end` events. Each initial request used steps 0, 1 and 2. All nine prompts started at 0 and had distinct `interactionId` values. The six normal replies matched the last ACP message ID. Four had `final_answer`, two had no phase. All three aborts followed the last step end. | The current prompt index numbered each session's prompts 1, 1, 1. A step end cannot settle a user request. Waiting for an end after abort can miss the stop.         |
| Agy 1.6.3 · native ACP with local Gemini-format responses · 10 sessions          | 22 successful requests had a final ACP `messageId=step-N` matching a tool-free planner record at `step_index=N`. Seven requests returned cancelled. An injected HTTP 400 also returned `end_turn`, but its last chunk had no matching planner record.                                                                     | A background run produced tool-free replies at 11 and 13 around a system message. Only step 13 matched the last chunk. Never accept synthetic idle or ACP end alone. |
| Codex CLI 0.172.0 · native exec with local Responses fixture · 1 session         | A read, a final answer and `task_complete` shared one request. The end carried the original ID and `duration_ms`.                                                                                                                                                                                                         | Confirms the ordinary shape. No conclusion about approval time or delayed failures.                                                                                  |

The 44 Agy calls yielded 39 DONE, three CANCELED, one RUNNING and one INVALID generic records. None carried a native call ID. The observed batches drained before the next prompt. Cross-prompt mispairing was reproduced only with synthetic reordering. One invalid call was followed by recovery. Never count INVALID as a successful tool or equate it with turn failure.

In all six Claude successes the receiver processed the result before its first observation of the disk reply. The immediate read already included that reply. This measures observation order, not which write happened first. Across all 17 histories, 338 normalized events preserved order through JSON, SSE replay and cursor resume. These checks exercised the current readers. They do not prove the proposed fold or the behavior of untested versions, live Gemini, remote peers or approval timing.

## Completion and time

### Ordered evidence

Extend the existing `turn_status` variant with optional completion metadata. Keep `status` and `error` for existing consumers. The separate background flag belongs to `tool_result`.

```typescript
interface TurnStatusMetadata {
  completion?: {
    outcome: "completed" | "interrupted" | "failed";
    durationMs?: number;
  };
}
```

The optional field attests to both ownership and outcome. Only set it on an existing terminal event after emitting earlier complete records in file order. Never insert, hold back, renumber or rewrite a published event to attach evidence. The owner's event list, snapshots and SSE expose the same ordered records. New work invalidates prior success for that request. A duplicate terminal cannot undo a confirmed failure or stop.

Copilot `abort` can follow the last step end. At that position in the native log, reconstruct an interruption for the unique active or just-ended request with no competing opener. Do so during live reading, passive discovery and cold rebuild. Publish the supplemental outcome below for the matched opener. Do not await shutdown, change existing sequences or carry an untagged abort across a prompt. Without unique attribution leave the range open.

The [Codex](https://github.com/Joouis/agent-maestro/blob/9b89236376724406fc759fae3db751a56cd2404c/src/agents/drivers/codexDriver.ts#L5673-L5701) and [Claude](https://github.com/Joouis/agent-maestro/blob/9b89236376724406fc759fae3db751a56cd2404c/src/agents/drivers/claudeDriver.ts#L6140-L6177) runtime callbacks can precede the last [complete JSONL line](https://github.com/Joouis/agent-maestro/blob/9b89236376724406fc759fae3db751a56cd2404c/src/agents/jsonlTailer.ts#L44-L51). A poll, timeout, `session.status` change or `replay_complete` cannot establish content completeness. For an ordered log, the matching terminal event follows the answer and already carries a sequence. Keep the ordered terminal free of duplicate sequence fields or lists of final IDs. Supplemental frames below need explicit anchors because they have no event cursor. The current UI's `isStreaming` flag is a presentation hint.

### Reconciling runtime results

**Correlate on the owner.** Capture session, runtime instance, generation, dispatch and pre-send cursor. Prefer a verified native request ID or an independently correlated dispatch-to-opener acknowledgement. A first opener after the cursor is eligible only with an exclusive writer, one outstanding dispatch, no preexisting unread prompt and no earlier dispatch missing its opener. A shared cursor or identical text cannot disambiguate two requests. This applies equally to stops without an answer.

Retain a missing-opener flag across subsequent dispatches within that generation, even after abandoning an old result. Clear it only once earlier openers are accounted for independently or a fresh, verified baseline excludes them. Until then withhold ambiguous outcomes. An independent native link may still identify an individual request. Reject callbacks from retired runtimes or generations.

For success require a matching runtime result and a unique recorded answer after that opener in either arrival order, with no later foreground work or unresolved request. Keep all retained answer blocks through that boundary. Do not hold text or infer success from a timeout. Abandon unmatched results on reset, replacement, a new dispatch or release. A Stop click alone is pending. A confirmed failure or interruption takes precedence.

**Claude Code.** In [the stream reader](../../src/agents/drivers/claudeStreamClient.ts), retain the last top-level assistant UUID per dispatch and read the result's terminal and stop reasons. For the tested shape, require non-error success, `terminal_reason=completed` and `stop_reason=end_turn`. Match the assistant UUID to the native record before block IDs acquire suffixes. Require visible disk text with `end_turn`. A matching user interrupt or requested cancellation acknowledged as `aborted_tools` is stopped. Surface any other confirmed failure with its reason. Duration and stop-hook summaries alone cannot certify success.

**Copilot.** Match ACP `stopReason=end_turn` to the last identified assistant reply in that dispatch and to a nonempty `assistant.message` with the same `messageId` and request owner, no tool requests and its matching step end. A chunk can lack an ID. Ignore empty formatting chunks, but an unidentifiable final reply leaves success uncertain. Honor explicit `final_answer` where present. A missing phase alone must not exclude a verified reply. A cancelled ACP result or attributable abort takes precedence.

**Agy.** Capture the last assistant message ID from [ACP updates](../../src/agents/drivers/acpManagedController.ts) for this dispatch. For the observed `step-N` format, require `stopReason=end_turn` and a unique corresponding native `PLANNER_RESPONSE` with a real `step_index=N`, DONE status, visible prose and no tool calls. Reject generated fallback indices and IDs outside the request. Earlier tool-free steps remain provisional. Missing or conflicting evidence, including the HTTP 400 sample, stays unconfirmed. Never show **Worked** from an unmatched executor message. Preserve any available failure notice. A cancelled ACP result confirms interruption for a matched opener. Apply the content checks below before hiding work.

### Delivering a late outcome

Some requests have no numbered terminal. Others finish after text was published. Add a presentation-only `turn_outcome` frame to the existing session SSE stream. Include generation, opener ID and sequence, completion fields, `phase` (`reconciling` or `confirmed`), an optional reason and the last matched content ID and sequence when present. Success requires the final text anchor. Only apply a frame to its uniquely matched request. It never authorizes actions or changes session status.

**Immediate notice.** On a matched failure or cancellation send `reconciling` with the reason, even if the final JSONL line is incomplete. Show it beside the known opener. A provisional notice cannot cause a new fold. If it corrects an earlier confirmed success, update the label and reason in place, keeping the disclosure state. Preserve explicit disclosure choices under the same rules as a confirmed turn. Otherwise keep the work open until confirmation, then apply the normal defaults. While the opener is unknown, surface a session notice only. Never send a provisional success.

**Confirmation.** Send `confirmed` only after publishing all referenced rows. If the request produced any reply, include the last reply block's ID and sequence, even for a partial reply followed by a stop or failure. Omit the text anchor only when the request produced no reply. For a stop or failure require a durable ordered boundary, or a verified dispatch end matched to the last emitted content and settled foreground tool evidence. If a line is incomplete or expected content is missing, keep the notice provisional. A timeout cannot establish success or completeness.

Before any new automatic fold, the browser must resolve the opener and every supplied content anchor by ID and sequence in the same request and generation. Show an available reason immediately. If a partial reply is still queued, wait until the reply is included in the displayed transcript. Another request's text cannot satisfy this check. A confirmed stop or failure with no reply requires no text anchor.

If the runtime retires or a later independent prompt bounds an incomplete turn, clear the working cue and keep the available reason. Preserve any outstanding request and its waiting state. A correction to a previously confirmed result keeps the existing disclosure state. Otherwise apply the inconclusive outcome rules and respect reader choices. A reset invalidates old notices. Restore only reasons that match again.

**Merge.** Key the notice by verified session, generation and opener ID plus sequence. Update the same notice in place when `confirmed` supersedes `reconciling`. Keep the reason if omitted from the update. A duplicate or delayed provisional frame cannot downgrade confirmation or trigger a second announcement. A failure or stop overrides success. New work invalidates stale success. Never announce a replayed notice.

**Live delivery.** A `turn_outcome` carries no SSE ID and never advances the cursor. Buffer changes across the snapshot handoff. Send the latest stage of all retained runtime facts on subscribe and resume, including provisional notices and facts outside the initial window. Retain up to 50 recent distinct openers per loaded session on the owner and cache unmatched facts under the same bound in the browser. Reconcile on row arrival or page insertion and after interaction replay. Keep the visible turn's applied state separate from this pending cache. Eviction of a runtime-only fact leaves a newly loaded unconfirmed turn open.

**Durable stops beyond the cache.** Reconstruct native outcomes independently of the 50-entry runtime limit. Include facts for each initial window. On resume, cover every opener from the earliest loaded sequence supplied by the browser **through the new replay head**, including requests that began and stopped entirely while disconnected. An abort can also arrive without changing the numbered cursor. Without a lower bound or verified continuity, reopen from zero with the saved reading anchor.

Handle `turn_outcome` like other unnumbered notifications during snapshot replay. Only numbered events are eligible for cursor-based pruning. A buffered outcome must still reach the reader once when the cursor stays unchanged. If the connection closes, use the same resume rules.

For older pages, advertise `outcomePages` in `replay_complete` only when the route and every peer hop support it. With `includeOutcomes=1` and the expected generation, return an envelope `{ generation, events, outcomes }`. Reconstruct durable facts for every opener in that exact page, even after cache eviction, and include any retained runtime facts for it. Match the rows and facts atomically, without a second subscription. Ordinary requests retain the JSON array. A legacy array has no supplemental outcomes. Never assume an unadvertised hop can serve them.

**Reset and versioning.** Rotate the owner's opaque generation on reset, tail rebuild or restart. Scope it to the verified peer and session. Include it in `replay_complete`, supplemental frames and negotiated page envelopes. On **any** live `reset`, including the existing frame containing only a session ID, retire that subscription immediately. Abort reads, increment the local subscription epoch, discard stale ranges and facts, and resubscribe at zero with the saved stable reading key and its sequence. Re-resolve the key in the new generation, falling back to the newest window when it is absent or ambiguous. Never wait for the retired stream to deliver another replay marker. Check the epoch again at commit, even if a page was already validated. Preserve independent drafts and unresolved delivery receipts.

On resume, stage incoming facts and records until the generation matches. A mismatch or loss of previously advertised support triggers the same fresh-window recovery. Retry a missing generation at most once, then use legacy behavior with supplemental facts disabled. Check the page generation on the owner throughout the read and again on the client. Reject stale responses and refresh the stream. Extend [stream types](../../src/agents/types.ts), [the route](../../src/server/routes/podiumRoutes.ts), [page requests](../../web/src/api.ts), peer forwarding, [page insertion](../../web/src/components/useEarlierTurns.ts) and [browser subscription](../../web/src/App.tsx) together. Forward the generation, range and capability explicitly. Validate new payloads against the subscribed session. Keep the manual fallback when evidence is missing.

### Agy tool attribution

Agy currently pairs `GENERIC` results by position. A new prompt or `ERROR_MESSAGE` clears pending calls. If an earlier result arrives after a new call, that call can receive the older output. Keep the existing request controller separate from display attribution.

1. Before either queue clear, note whether any calls were unresolved. Carry a single ambiguity flag across further clears until the next tool batch. An error alone cannot prove that all output arrived. Keep results with no candidate visible as orphans.
2. For the first overlapping batch, pair only independently identified results. Give each uncertain result a distinct orphan ID, keep it visible and exclude it from edit counts. No ambiguous result completes a newer call. On replay from an older peer, apply the same rule to a synthetic call ID if a prior unmatched call in loaded history could own the result.
3. End the overlap at the next planner continuation after that batch. Retire the old candidate set even if a cancelled call never reports. Resume positional pairing for fresh batches only on clients where traces establish that results cannot cross that continuation. Otherwise display later results with their recorded batch as unverified, without a specific call or file credit. Explicit native matches always remain usable. A reset discards pending attribution and rebuilds it from the new history.

The controlled traces included parallel reads, cancellation before and during a command and a background handoff. None demonstrated cross-prompt delivery. They cannot establish that late or missing results are impossible. On an unverified client the conservative fallback can cost later calls their exact links and edit credit until attribution recovers. Keep raw output accessible. An older peer sending only a synthetic ID cannot reveal mismatches outside the loaded window.

### Errors and uncertain history

Create a visible `turn_error` for every recorded turn failure reason, including Codex idle with `error`, Agy or Copilot `status: "error"` and a failed completion with `error`. For a confirmed failure without text, use the outcome label alone, or a standalone **Failed** notice if there is no foldable activity. For a confirmed stop with no work or reason, show **Stopped**. Match the session banner by confirmed owner and reason. Keep distinct errors, announce each new failure once and keep replay silent. Update [history anchor lookup](../../src/server/utils/transcriptWindow.ts) alongside the browser so an error remains reachable after paging.

Without a trusted completion or matching supplemental outcome, show the recorded reason in place. A reasonless `status: "error"` still gets one standalone **Failed** notice at its event position. Do not attribute it to a turn or fold any work on that basis. An older peer's normalized ID may already have been filled from a newer turn. Never let that error settle the newer turn or suppress its own banner.

### Peer compatibility

Update [extension types](../../src/agents/types.ts), [Web types](../../web/src/types.ts) and the [event schema](../../src/server/schemas/podium.ts) for `turn_outcome`, `turn_status.completion` and `tool_result.backgrounded`. Exercise [peer snapshots and SSE](../../src/server/endpoints/endpointManager.ts). Keep validating the base event. Ignore an invalid duration independently of the outcome. Missing or contradictory completion evidence leaves the outcome uncertain.

For Agy, a missing or invalid background flag means **unknown**, including when an older peer stripped it. Display the recorded output using the existing detail viewer. Never infer handoff or success from the text, age or field absence. Count an edit only with reliable attribution and a confirmed successful foreground result, or independent native confirmation of that exact edit. Mark the file summary partial when evidence for an edit is incomplete. Other drivers retain their existing rules.

### Elapsed time

Measure wall time from the original accepted start through the matching end, including tool execution, approvals and questions. A steer never restarts the clock. A queued draft contributes no time. Freeze the value at settlement. Subsequent rendering, late background results and reconnects cannot extend it.

1. Use a validated native duration only when its scope includes the same waits. Otherwise subtract trustworthy native boundary times. A recorded prompt time can substitute for a missing start only if it marks acceptance.
2. Compute the optional duration in the driver while timestamp provenance is still available. Codex and Claude can reuse a previous timestamp. Agy and Copilot can substitute the read time. Reject substituted, missing, reversed or otherwise implausible boundaries. Never subtract browser receipt times.
3. Format positive intervals below one second as **<1s**. Otherwise truncate to whole seconds, for example **32s**, **2m 34s** or **1h 02m 03s**. For zero or unknown duration, use **View activity** when closed and **Hide activity** when open. Use **Stopped** or **Failed** for confirmed exceptional outcomes without time. Timing quality affects the label only.

## Interaction, continuity and accessibility

- **Following the end.** Keep the latest answer clear of the measured dock through insertions, folding and late Markdown layout. Collapse without a height animation. If a long reply is already being read, preserve the visible text and its viewport offset.
- **Reading earlier work.** A deliberate scroll off the end with a visible activity anchor, focus or selection inside the work, an opened detail, or an explicit jump protects that turn. On completion, keep it expanded until the reader closes it. A mere render or automatic scroll does not count. When an unrelated turn folds above the viewport, restore the same anchor before paint.
- **Opening and closing.** Keep the disclosure at the same screen position when feasible. Expand the member ranges in document order. Keep child detail choices across a close and reopen. Before hiding focused content, move focus to the disclosure without scrolling. A file jump overrides a previous close, opens exactly the target tool and preserves its Diff/Raw destination. Never jump to a different edit with a similar path.
- **Switching and paging.** Save explicit choices in tab memory under the same verified identity as [reading positions](../podium/experience.md#where-state-lives). Restore the required group before restoring a step. Keep a matched choice on prepend and ordinary reconnect. On reset discard sequence-based choices, re-resolve a unique saved anchor, and never reuse an old ordinal. Retire state on deletion, sign-out or a changed destination. Reload may lose local choices.
- **Replaying.** Preserve current rows while reconnecting. Render partial batches open. Defer new automatic folds until the relevant range and interaction replay are ready. A replay boundary alone cannot close a turn. Reconcile any buffered live events by sequence in the current generation. Never reannounce history, animate an initial replay or change unread state because of a disclosure.
- **Requests on phones.** Keep [the existing narrow approval and question layout](../podium/experience.md#nested-scrolling-and-approvals), including **Review request**, fixed actions and visibility checks. Scroll directly to a new request when following. Keep an earlier reader's anchor and the existing request affordance otherwise. Remove the compact layout's forced collapse of active steps. A recorded card never gains new controls through expansion.
- **Accessible controls.** Use native buttons with stable labels, visible focus, `aria-expanded` and `aria-controls` for all controlled ranges. Enter and Space toggle one disclosure. Hidden content leaves the tab order. Use 44px touch targets, 32px minimum on fine pointers, theme-aware text and reduced-motion behavior. Do not announce each tool update. Keep long commands and mixed-language output readable at 320px without horizontal page scrolling.

## Delivery plan

1. **Model the turn.** Add ordered fixtures for each driver and derive turn membership, retained answers and folding eligibility as pure data. Index calls and owners once, then classify within each range. Avoid the current forward scan for every untagged message. Preserve the file summary's exact edit links, partial flag and per-file count rules. Share attribution with [turnChanges](../../web/src/components/turnChanges.ts) where the rules agree.
2. **Preserve end evidence.** Extend the four [drivers](../../src/agents/drivers/), [managed controller](../../src/agents/drivers/acpManagedController.ts) and event contract above. Test parity between snapshots, live delivery and replay of the same published records. Verify time provenance. Keep unsupported evidence absent.
3. **Render and restore.** Change [TranscriptItem](../../web/src/components/TranscriptItem.tsx) and [TranscriptPane](../../web/src/components/TranscriptPane.tsx). Preserve the [App](../../web/src/App.tsx) replay safeguards. Update [scroll restoration](../../web/src/components/useTranscriptScroll.ts) for inline steps, keeping reading keys and original sequences. Reuse Markdown, tool inspection, [Files changed](../../web/src/components/TurnFiles.tsx) and navigation. Defer expensive diff rendering until requested. Keep folded content out of the layout.
4. **Validate and ship.** Add a changeset with the implementation. Update the browser guide, design system and component examples when behavior changes. Track the shipped presentation and outstanding driver verification separately on the [roadmap](../podium/roadmap.md#conversations). If end evidence proves unreliable, keep the uncertain range open with manual review when eligible.

## Acceptance tests

These are proposed tests. Use synthetic records for deterministic ordering and separate real-client observations from fixture results.

| Case                       | Stimulus                                                                                                                                                                                                    | Required result                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1 · normal                | For each supported success path, deliver two reply blocks and matching evidence in both orders. Include legacy Codex text and terminal in one and separate reads.                                           | No early collapse. One outcome row. Keep both blocks and file links. No repeated fold when more evidence arrives.                                                                              |
| A2 · sparse                | Replay answer-only, successful tool-only, thinking-only, marker-only and orphan-only history. Repeat an Agy handoff with its flag present and stripped.                                                     | Preserve visible output. Thinking alone creates no row or disclosure. Show the handoff only when known. Neither version alone earns file credit.                                               |
| A3 · boundary              | Append thinking after untagged prose and idle without a turn ID. Repeat with same-turn work before idle.                                                                                                    | Prior answer survives the boundary. Same-range preliminary prose can become activity without a close/reopen flash.                                                                             |
| A4 · late events           | Receive A's result and error after B's first reply. Repeat with an older peer that filled in B's ID on A's ID-less terminal.                                                                                | Route reliable matches to A. Show the uncertain reason once without closing B, settling B's calls or suppressing B's own error.                                                                |
| A5 · steering              | Two steers share an ID. Prepend an older page, then navigate to each steer.                                                                                                                                 | One duration, independent prompt targets, unchanged choices. Expansion never reorders work.                                                                                                    |
| A6 · interruptions         | Replay Codex abort, Claude `aborted_tools`, Agy cancellation and Copilot abort after the last step. Include failures and tool-bearing findings. Rebuild observed stops from disk.                           | Confirmed failures and stops default closed. Keep partial prose, reasons and links. Recover a uniquely owned disk abort without waiting for shutdown. Ambiguous aborts stay open.              |
| A7 · requests              | Present two approvals, a recorded question and an idle Desktop question. Resize with a draft and resolve only one request.                                                                                  | Decisions and drafts stay attached to their intended request. Hidden approval details require review. The remaining request still prevents folding.                                            |
| A8 · delayed disk          | Delay Agy step 13 after step 11 with final ID step-13. Repeat with a missing match and with commentary only. Start B after manually closing A. Resume A.                                                    | Only the exact final match folds automatically. No empty toggle. B preserves A's choice. New work on A reopens A.                                                                              |
| A9 · history               | Rebuild observed history and simulate a missed reset with reused IDs. Evict runtime evidence. Round-trip `backgrounded: false` over JSON and SSE, then strip it and corrupt duration separately.            | No stale fold. Durable stops survive. Missing runtime evidence can reopen a turn. Explicit false survives a current peer, absence stays unknown. Invalid time affects only labels.             |
| A10 · time                 | Include a known approval wait. Test subsecond, minute and hour boundaries, missing, substituted and reversed timestamps.                                                                                    | Include the wait once. Omit untrusted durations. A file jump or reconnect never changes the displayed interval.                                                                                |
| A11 · reader               | Inspect a command as a turn completes, fails or stops. Repeat while following the end. Jump to a repeated edit, switch sessions and return.                                                                 | Preserve the open detail and reading offset while inspecting. Otherwise all three outcomes default to closed. Reveal the exact edit.                                                           |
| A12 · running state        | Observe a quiet start, active tool, answer delivery, waiting, disconnect and inactive range with a missing result. Disable motion.                                                                          | Active work is identifiable. On disconnect show **Status unknown** for unresolved active calls. After an inactive boundary show **No result recorded**.                                        |
| A13 · managed result       | Reverse Claude disk and runtime order. Omit duration. Start identical A and B at one cursor. Cancel B after only A's opener is visible.                                                                     | A unique UUID match works in either order. No stale runtime, cursor match or cancellation can close A for B.                                                                                   |
| A14 · request boundary     | Reuse step 0 across Copilot prompts. Try bare starts after passive replies, queued B, overlapping step 0 and older peers.                                                                                   | Bind a bare start only to a unique request. Bound an inactive predecessor without claiming success. Preserve ambiguous rows. Verify navigation and file ownership.                             |
| A15 · replayed errors      | Fail or stop A mid-line. Reconnect between phases. Deliver B's reply first. Repeat with a manual close, a crash during a request, a legacy error without a reason and a stop without text.                  | Show the reason once, immediately. B cannot close A. Keep A's partial reply and reason visible after folding. Honor manual choices. Retirement clears work cues and preserves pending input.   |
| A16 · Agy result ownership | Leave a call pending in A, optionally emit an error, then start B. Deliver A's result after B calls a tool, including an older peer assigning B's ID. Repeat with A's result missing and two later batches. | Do not settle B or credit an uncertain edit. Never wait for A indefinitely. After a verified planner boundary, pair clean batches normally. Without verification keep later matches tentative. |
| A17 · supplemental outcome | Disconnect while a request starts and aborts. Overflow at a fixed cursor. Prepend a stop older than 50 facts. Test a legacy array and a page arriving after reset.                                          | Recover stops once through the new replay head, even without cursor growth. Keep legacy messages. Ignore retired pages and restore the reading position.                                       |

Run `pnpm check-types`, `pnpm lint`, `pnpm test:web` and `pnpm test` for the implementation. In an isolated host check a short and a long turn on desktop and phone, light and dark appearance, keyboard and touch, reduced motion, mixed-language replies and a slow reconnect. Record client versions and evidence for normal completion and cancellation for all four agents. A real browser is needed to judge anchoring, focus and dock clearance.

## Design references

The interaction target comes from the described Codex Desktop workflow. These pinned examples informed specific decisions.

- [codex-host disclosure](https://github.com/BytePioneer-AI/codex-host/blob/bf52a614ecaf6bfb9085a767ae866dc445addd79/apps/web-ui/packages/client/ui-chat/src/client/chat/TurnProcessNodeView.tsx#L20-L69) and [answer steps](https://github.com/BytePioneer-AI/codex-host/blob/bf52a614ecaf6bfb9085a767ae866dc445addd79/apps/web-ui/packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts#L151-L205) inform the timing and placement of the control.
- Orca separates [turn ownership](https://github.com/stablyai/orca/blob/8fcd81749d3976dffedcf25ec505f638eff57b8e/src/shared/native-chat/transcript/turns/native-chat-turn-grouping.ts#L24-L93) from [answer retention](https://github.com/stablyai/orca/blob/8fcd81749d3976dffedcf25ec505f638eff57b8e/src/shared/native-chat/transcript/folding/native-chat-turn-fold.ts#L218-L339). Podium preserves tool-only output on a successful turn with no answer.
- T3 Code [protects active and interactive entries](https://github.com/pingdotgg/t3code/blob/2bbc7032c52663b11d3869ade66b1a7d92eb7917/apps/web/src/components/chat/MessagesTimeline.logic.ts#L1456-L1516) and [splits work at steers](https://github.com/pingdotgg/t3code/blob/2bbc7032c52663b11d3869ade66b1a7d92eb7917/apps/web/src/components/chat/MessagesTimeline.logic.ts#L1582-L1622). Podium groups these ranges under one control to keep the phone view concise.
