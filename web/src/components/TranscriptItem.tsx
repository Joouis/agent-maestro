import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Shield,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { ResolvedTheme } from "../theme";
import type {
  AgentId,
  PendingInteraction,
  ToolKind,
  UnifiedEvent,
} from "../types";
import { copyTextToClipboard } from "../utils/clipboard";
import { extractToolStepDiff } from "../utils/diff";
import { DiffView } from "./DiffView";
import { MarkdownContent } from "./MarkdownContent";
import { type QuestionAction, RecordedQuestions } from "./RecordedQuestions";
import { type RecordedPrompt, approvalText } from "./recordedInteractions";
import type { EditLink } from "./turnChanges";
import {
  type Turn,
  type TurnIndex,
  activityGroups,
  indexTurns,
  visibleProse,
} from "./turnPresentation";
import type { ToolChoices } from "./useTurnActivity";
import { type QuestionReply, presentUserMessage } from "./userMessage";

export interface PairedToolStep {
  kind: "tool";
  seq: number;
  ts: string;
  callId: string;
  name: string;
  toolKind: ToolKind;
  summary?: string;
  input?: unknown;
  status: "running" | "done" | "error";
  output?: string;
  exitCode?: number;
  isError?: boolean;
  backgrounded?: boolean;
  orphan?: boolean;
  unavailable?: "Status unknown" | "No result recorded";
}

export interface ThinkingStep {
  kind: "thinking";
  seq: number;
  ts: string;
  id: string;
  text: string;
}

export interface CommentaryStep {
  kind: "commentary";
  seq: number;
  ts: string;
  id: string;
  text: string;
}

export type WorkStep = PairedToolStep | ThinkingStep | CommentaryStep;

export interface WorkLogBlock {
  kind: "work_log";
  key: string;
  steps: WorkStep[];
}

interface UserBubbleBlock {
  seq: number;
  ts: string;
  id: string;
  text: string;
  replies?: QuestionReply[];
  showTimeDivider: boolean;
}
export type TranscriptBlock =
  | (UserBubbleBlock & { kind: "user_message" })
  | (UserBubbleBlock & { kind: "question_answer"; readingKey: string })
  | {
      kind: "turn_error";
      confirmed?: boolean;
      stopped?: boolean;
      seq: number;
      ts: string;
      id: string;
      turnId?: string;
      text: string;
    }
  | {
      kind: "assistant_final";
      prompt?: RecordedPrompt;
      approval?: boolean;
      failure?: boolean;
      readingKey?: string;
      seq: number;
      ts: string;
      id: string;
      text: string;
    }
  | WorkLogBlock;

const TIME_DIVIDER_GAP_MS = 60 * 60 * 1000;

function parseValidDate(iso: string): Date | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatShortDate(d: Date): string {
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}/${pad2(d.getFullYear() % 100)}`;
}

function formatShortTime(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatFullShortTimestamp(d: Date): string {
  return `${formatShortDate(d)} ${formatShortTime(d)}`;
}

function formatDividerTimestamp(d: Date, now: Date): string {
  if (isSameLocalDay(d, now)) {
    return formatShortTime(d);
  }
  return formatFullShortTimestamp(d);
}

/**
 * Groups raw normalized events into clean conversation blocks:
 * - User prompts
 * - Collapsible Turn Work Log groups (thinking, commentary preambles, paired tool calls)
 * - Final Assistant Markdown answers
 *
 * When an assistant message carries no `phase` (legacy rollouts or agents that
 * do not emit phases), messages followed by more tool calls in the same turn
 * are treated as commentary steps while the trailing message stays a final reply.
 */
export function buildTranscriptBlocks(
  events: UnifiedEvent[],
  sessionRunning = false,
  agentId?: AgentId,
  pending: PendingInteraction[] = [],
  index: TurnIndex = indexTurns(events, agentId, sessionRunning, pending),
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  const { questions, owners, paired, commentary, exposed } = index;
  const toolLocations = new Map<
    number,
    { log: WorkLogBlock; stepIndex: number }
  >();
  const permissions = new Map<
    string,
    {
      block: Extract<TranscriptBlock, { kind: "assistant_final" }>;
      label: string;
    }
  >();
  let currentWorkLog: WorkLogBlock | null = null;

  const ensureWorkLog = (seq: number, turnId?: string): WorkLogBlock => {
    const first = currentWorkLog?.steps[0]?.seq;
    if (
      !currentWorkLog ||
      (first !== undefined &&
        (owners.get(first) !== owners.get(seq) ||
          exposed.has(first) !== exposed.has(seq)))
    ) {
      currentWorkLog = {
        kind: "work_log",
        key: `work-${turnId ?? seq}-${seq}`,
        steps: [],
      };
      blocks.push(currentWorkLog);
    }
    return currentWorkLog;
  };

  const closeWorkLog = () => {
    currentWorkLog = null;
  };
  let latestTurnId: string | undefined;

  // Pre-collect `(ms, order)` of activity events, excluding `turn_status: "running"`
  // (which Codex emits right before the user message at the start of a resumed turn).
  // Sorting chronologically lets each user prompt locate the latest prior activity
  // even when legacy Codex replay flushes buffered messages after newer tool events.
  const activityTimeline: Array<{
    ms: number;
    order: number;
    turnId?: string;
    isUser: boolean;
  }> = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type === "turn_status" && ev.status === "running") {
      continue;
    }
    const ms = Date.parse(ev.ts);
    if (!Number.isNaN(ms)) {
      activityTimeline.push({
        ms,
        order: i,
        turnId: ev.turnId,
        isUser: ev.type === "user_message",
      });
    }
  }
  activityTimeline.sort((a, b) => a.ms - b.ms || a.order - b.order);

  const findLatestPriorActivityMs = (
    targetMs: number,
    targetOrder: number,
    targetTurnId: string | undefined,
  ): number | null => {
    let lo = 0;
    let hi = activityTimeline.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const entry = activityTimeline[mid];
      if (
        entry.ms < targetMs ||
        (entry.ms === targetMs && entry.order < targetOrder)
      ) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    // Walk back past any non-user events at the exact same timestamp belonging
    // to the same turn (e.g. legacy Codex replay flushing a buffered prompt
    // after a tool call that shares its millisecond).
    for (let idx = lo - 1; idx >= 0; idx--) {
      const entry = activityTimeline[idx];
      if (
        entry.ms === targetMs &&
        !entry.isUser &&
        targetTurnId &&
        entry.turnId === targetTurnId
      ) {
        continue;
      }
      return entry.ms;
    }
    return null;
  };

  let seenTimedUserMessage = false;

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.type === "tool_call" || event.type === "tool_result") {
      const prompt = questions?.get(event.callId);
      if (prompt) {
        if (agentId === "codex") continue;
        if (event.type === "tool_call") {
          if (
            !prompt.replies &&
            pending.some(
              (p) =>
                p.kind === "user_input" &&
                p.questions?.length === prompt.questions.length &&
                p.questions.every(
                  (q, index) => q.question === prompt.questions[index].title,
                ),
            )
          )
            continue;
          closeWorkLog();
          blocks.push({
            kind: "assistant_final",
            id: event.callId,
            readingKey: "tool:" + event.callId,
            seq: event.seq,
            ts: event.ts,
            text: prompt.text,
            prompt,
          });
        } else if (prompt.replies) {
          closeWorkLog();
          blocks.push({
            kind: "question_answer",
            id: "reply:" + event.callId,
            readingKey: "result:" + event.callId,
            seq: event.seq,
            ts: event.ts,
            text: prompt.replies
              .map((r) => r.question + "\n" + r.answer)
              .join("\n\n"),
            replies: prompt.replies,
            showTimeDivider: false,
          });
        }
        continue;
      }
    }
    if (
      agentId === "copilot" &&
      event.type === "tool_call" &&
      event.name === "permission.requested" &&
      event.meta?.permission === true
    ) {
      const label = event.summary ?? "Tool access";
      closeWorkLog();
      const block = {
        kind: "assistant_final" as const,
        id: event.callId,
        readingKey: "tool:" + event.callId,
        seq: event.seq,
        ts: event.ts,
        text: `Permission requested · ${label}`,
        approval: true,
      };
      permissions.set(event.callId, { block, label });
      blocks.push(block);
      continue;
    }
    if (event.type === "tool_result") {
      const request = permissions.get(event.callId);
      if (request) {
        request.block.text = event.approval
          ? approvalText(event.approval, request.label)
          : `Permission result · ${event.output}`;
        continue;
      }
    }
    switch (event.type) {
      case "turn_status": {
        if (event.status === "running") {
          latestTurnId = event.turnId;
        } else {
          const stale = Boolean(
            event.turnId && latestTurnId && event.turnId !== latestTurnId,
          );
          if (!stale) closeWorkLog();
          const text =
            event.error?.trim() ||
            (event.status === "error" && !event.completion
              ? "Failed"
              : undefined);
          if (text) {
            const error: TranscriptBlock = {
              kind: "turn_error",
              seq: event.seq,
              ts: event.ts,
              id: event.turnId ?? String(event.seq),
              turnId: event.turnId,
              text,
              confirmed: !!event.completion,
            };
            if (stale && currentWorkLog)
              blocks.splice(blocks.indexOf(currentWorkLog), 0, error);
            else blocks.push(error);
          }
        }
        break;
      }

      case "user_message": {
        if (event.turnId) {
          latestTurnId = event.turnId;
        }
        closeWorkLog();
        const currentMs = Date.parse(event.ts);
        let showTimeDivider = false;
        if (!Number.isNaN(currentMs)) {
          if (!seenTimedUserMessage) {
            showTimeDivider = true;
          } else {
            const priorMs = findLatestPriorActivityMs(
              currentMs,
              i,
              event.turnId,
            );
            if (priorMs !== null) {
              const crossedDay = !isSameLocalDay(
                new Date(priorMs),
                new Date(currentMs),
              );
              const exceededGap = currentMs - priorMs > TIME_DIVIDER_GAP_MS;
              showTimeDivider = crossedDay || exceededGap;
            }
          }
          seenTimedUserMessage = true;
        }
        blocks.push({
          kind: "user_message",
          seq: event.seq,
          ts: event.ts,
          id: event.id,
          ...presentUserMessage(event.text, agentId),
          showTimeDivider,
        });
        break;
      }

      case "assistant_thinking": {
        if (!event.text.trim()) break;
        const log = ensureWorkLog(event.seq, event.turnId);
        log.steps.push({
          kind: "thinking",
          seq: event.seq,
          ts: event.ts,
          id: event.id,
          text: event.text,
        });
        break;
      }

      case "tool_call": {
        const existingLoc = toolLocations.get(
          paired.get(event.seq) ?? event.seq,
        );
        if (existingLoc) {
          const prev = existingLoc.log.steps[
            existingLoc.stepIndex
          ] as PairedToolStep;
          const updated: PairedToolStep = {
            ...prev,
            status: event.status,
            toolKind: event.kind ?? prev.toolKind,
            ...(event.summary ? { summary: event.summary } : {}),
            ...(event.input !== undefined ? { input: event.input } : {}),
          };
          existingLoc.log.steps[existingLoc.stepIndex] = updated;
          break;
        }
        const log = ensureWorkLog(event.seq, event.turnId);
        const step: PairedToolStep = {
          kind: "tool",
          seq: event.seq,
          ts: event.ts,
          callId: event.callId,
          name: event.name,
          toolKind: event.kind ?? "other",
          summary: event.summary,
          input: event.input,
          status: event.status,
        };
        const stepIndex = log.steps.length;
        log.steps.push(step);
        toolLocations.set(event.seq, { log, stepIndex });
        break;
      }

      case "tool_result": {
        const existingLoc = toolLocations.get(
          paired.get(event.seq) ?? event.seq,
        );
        if (existingLoc) {
          const prev = existingLoc.log.steps[
            existingLoc.stepIndex
          ] as PairedToolStep;
          const updated: PairedToolStep = {
            ...prev,
            output: event.output,
            exitCode: event.exitCode,
            isError: event.isError,
            backgrounded: event.backgrounded,
            status: event.isError || event.exitCode ? "error" : "done",
          };
          existingLoc.log.steps[existingLoc.stepIndex] = updated;
          if (
            agentId === "claude" &&
            event.approval &&
            prev.name !== "AskUserQuestion"
          ) {
            const text = approvalText(event.approval, prev.name);
            closeWorkLog();
            blocks.push({
              kind: "assistant_final",
              id: "permission:" + event.callId,
              readingKey: "result:" + event.callId,
              seq: event.seq,
              ts: event.ts,
              text,
              approval: true,
            });
          }
        } else {
          const log = ensureWorkLog(event.seq, event.turnId);
          const orphan: PairedToolStep = {
            orphan: true,
            backgrounded: event.backgrounded,
            kind: "tool",
            seq: event.seq,
            ts: event.ts,
            callId: event.callId,
            name: "tool",
            toolKind: "other",
            status: event.isError ? "error" : "done",
            output: event.output,
            exitCode: event.exitCode,
            isError: event.isError,
          };
          const stepIndex = log.steps.length;
          log.steps.push(orphan);
          toolLocations.set(event.seq, { log, stepIndex });
        }
        break;
      }

      case "assistant_text": {
        const text = visibleProse(event.text, agentId);
        if (!text.trim()) break;
        const isCommentary = commentary.has(event.seq);
        if (isCommentary) {
          const log = ensureWorkLog(event.seq, event.turnId);
          log.steps.push({
            kind: "commentary",
            seq: event.seq,
            ts: event.ts,
            id: event.id,
            text,
          });
        } else {
          closeWorkLog();
          blocks.push({
            kind: "assistant_final",
            prompt: agentId === "codex" ? questions?.get(event.id) : undefined,
            seq: event.seq,
            ts: event.ts,
            id: event.id,
            text,
          });
        }
        break;
      }
    }
  }

  const groups = activityGroups(blocks, index);
  const ends = new Map<Turn, TranscriptBlock>();
  const errors = new Map<Turn, Set<string>>();
  for (const block of blocks) {
    const first = block.kind === "work_log" ? block.steps[0].seq : block.seq;
    const owner = owners.get(first);
    if (owner) ends.set(owner, block);
    if (owner && block.kind === "turn_error") {
      const reasons = errors.get(owner) ?? new Set();
      reasons.add(block.text);
      errors.set(owner, reasons);
    }
    if (block.kind !== "work_log") continue;
    for (const step of block.steps) {
      if (step.kind !== "tool" || step.status !== "running") continue;
      if (
        (owner?.completion && owner.completion.outcome !== "completed") ||
        (owner?.bounded && !owner.active)
      )
        step.unavailable = "No result recorded";
      else if (
        index.evidence.connected === false ||
        (!owner && !sessionRunning)
      )
        step.unavailable = "Status unknown";
      else if (owner && !owner.active && owner.candidate)
        step.unavailable = "No result recorded";
    }
  }
  const notices = new Map<TranscriptBlock, TranscriptBlock>();
  for (const [t, end] of ends) {
    const outcome = t.notice?.completion.outcome ?? t.completion?.outcome;
    if (!outcome || outcome === "completed") continue;
    const reasons = errors.get(t);
    const text =
      t.notice?.reason?.trim() ||
      (!t.reconciling && !groups.has(t) && !reasons?.size
        ? outcome === "failed"
          ? "Failed"
          : "Stopped"
        : undefined);
    if (!text || reasons?.has(text)) continue;
    if (
      end.kind === "assistant_final" &&
      !end.prompt &&
      !end.approval &&
      end.text.trim() === text
    ) {
      // Some Claude errors are mirrored as the entire assistant reply.
      end.failure = true;
      continue;
    }
    notices.set(end, {
      kind: "turn_error",
      seq: t.opener.seq,
      ts: t.opener.ts,
      id: "outcome-" + t.opener.seq,
      turnId: t.id,
      confirmed: true,
      stopped: outcome === "interrupted",
      text,
    });
  }
  if (notices.size)
    return blocks.flatMap((b) => (notices.has(b) ? [b, notices.get(b)!] : [b]));
  return blocks;
}

function summarizeToolInput(step: PairedToolStep): string {
  if (step.summary) {
    return step.summary;
  }
  const { input } = step;
  if (
    typeof input === "object" &&
    input !== null &&
    "command" in input &&
    typeof (input as { command?: unknown }).command === "string"
  ) {
    return (input as { command: string }).command;
  }
  if (typeof input === "string") {
    return input;
  }
  if (input === undefined || input === null) {
    return step.name;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function formatPrettyInput(input: unknown): string {
  if (typeof input === "string") {
    return input;
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

const verbs: Record<ToolKind, [string, string]> = {
  command: ["Running", "Ran"],
  file_read: ["Reading", "Read"],
  file_edit: ["Editing", "Edited"],
  search: ["Searching", "Searched"],
  web: ["Browsing", "Browsed"],
  mcp: ["Calling", "Called"],
  subagent: ["Delegating", "Delegated"],
  other: ["Using", "Used"],
};
function toolTitle(step: PairedToolStep) {
  const verb = step.backgrounded
    ? "Started in background"
    : (step.unavailable ??
      (step.status === "error"
        ? "Failed"
        : step.orphan
          ? "Result"
          : (verbs[step.toolKind] ?? verbs.other)[
              step.status === "running" ? 0 : 1
            ]));
  const data =
    step.input && typeof step.input === "object"
      ? (step.input as Record<string, unknown>)
      : undefined;
  const target =
    step.toolKind === "command"
      ? (data?.command ?? data?.cmd)
      : step.toolKind === "file_read" || step.toolKind === "file_edit"
        ? (data?.file_path ??
          data?.path ??
          data?.AbsolutePath ??
          data?.TargetFile)
        : undefined;
  const patch = typeof step.input === "string" ? step.input : data?.patch;
  const path =
    step.toolKind === "file_edit" && typeof patch === "string"
      ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(patch)?.[1]
      : undefined;
  const summary =
    typeof target === "string" && target.trim()
      ? target
      : (path ?? summarizeToolInput(step));
  const title = summary.startsWith(verb + " ")
    ? summary.slice(verb.length + 1)
    : summary;
  return { verb, summary: step.orphan ? step.callId : title };
}

function extractFirstNonBlankLine(text: string | undefined): string {
  if (!text) {
    return "";
  }
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end === -1) {
      end = len;
    }
    const trimmed = text.slice(start, end).trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    start = end + 1;
  }
  return "";
}

function ToolStepDetails({
  step,
  reveal,
  tools,
}: {
  step: PairedToolStep;
  reveal?: EditLink;
  tools?: ToolChoices;
}) {
  const [viewMode, changeView] = useState<"diff" | "raw">(
    tools?.get(step.seq) ?? "diff",
  );
  const setViewMode = (mode: "diff" | "raw") => {
    tools?.set(step.seq, mode);
    changeView(mode);
  };
  useLayoutEffect(() => {
    if (reveal) setViewMode(reveal.index === undefined ? "raw" : "diff");
  }, [reveal]);
  const parsedDiff = useMemo(
    () =>
      extractToolStepDiff({
        name: step.name,
        toolKind: step.toolKind,
        input: step.input,
        output: step.output,
      }),
    [step.name, step.toolKind, step.input, step.output],
  );

  const showDiffView = parsedDiff !== null && viewMode === "diff";
  const isErrorOutput = Boolean(step.isError || step.status === "error");
  const outputFirstLine = useMemo(
    () =>
      showDiffView && !isErrorOutput
        ? extractFirstNonBlankLine(step.output)
        : "",
    [showDiffView, isErrorOutput, step.output],
  );

  return (
    <div className="space-y-2 border-t border-slate-200/80 px-2.5 py-2 dark:border-slate-800">
      {parsedDiff !== null && (
        <div className="flex items-center justify-between gap-2">
          <div
            data-testid="tool-diff-toggle"
            role="group"
            aria-label="Tool details view"
            className="inline-flex rounded-md border border-slate-200 bg-slate-100/80 p-0.5 text-[10px] font-medium dark:border-slate-700 dark:bg-slate-800/80"
          >
            <button
              type="button"
              aria-pressed={viewMode === "diff"}
              onClick={() => setViewMode("diff")}
              className={`rounded px-2 py-0.5 transition ${
                viewMode === "diff"
                  ? "bg-white text-slate-900 shadow-2xs dark:bg-slate-700 dark:text-slate-100"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              Diff
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "raw"}
              onClick={() => setViewMode("raw")}
              className={`rounded px-2 py-0.5 transition ${
                viewMode === "raw"
                  ? "bg-white text-slate-900 shadow-2xs dark:bg-slate-700 dark:text-slate-100"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
              }`}
            >
              Raw
            </button>
          </div>
        </div>
      )}

      {showDiffView ? (
        <>
          <DiffView diff={parsedDiff} hasRawToggle={true} reveal={reveal} />
          {step.output !== undefined &&
            step.output !== "" &&
            (step.isError || step.status === "error" ? (
              <div>
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-red-600 dark:text-red-400">
                  Error output
                </div>
                <pre className="max-h-72 overflow-auto rounded-md border border-red-200 bg-red-950/90 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-red-100 dark:border-red-900/70">
                  {step.output}
                </pre>
              </div>
            ) : outputFirstLine ? (
              <div
                data-testid="tool-diff-output-summary"
                title={step.output}
                className="truncate rounded-md bg-slate-50 px-2 py-1 font-mono text-[10px] text-slate-500 dark:bg-slate-900/70 dark:text-slate-400"
              >
                {outputFirstLine}
              </div>
            ) : null)}
        </>
      ) : (
        <>
          {step.input !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Input
              </div>
              <pre className="max-h-48 overflow-auto rounded-md bg-slate-900 p-2 font-mono text-[11px] leading-relaxed text-slate-100 dark:border dark:border-slate-800 dark:bg-slate-950">
                {formatPrettyInput(step.input)}
              </pre>
            </div>
          )}
          {step.output !== undefined && step.output !== "" && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Output
              </div>
              <pre className="max-h-72 overflow-auto rounded-md bg-slate-900 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-slate-100 dark:border dark:border-slate-800 dark:bg-slate-950">
                {step.output}
              </pre>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ToolStepRow({
  step,
  reveal,
  tools,
}: {
  step: PairedToolStep;
  reveal?: EditLink;
  tools?: ToolChoices;
}) {
  const id = useId();
  const [open, setOpen] = useState(() => tools?.has(step.seq) ?? false);
  useLayoutEffect(() => {
    if (reveal) {
      tools?.set(step.seq, reveal.index === undefined ? "raw" : "diff");
      setOpen(true);
    }
  }, [reveal, tools, step.seq]);
  const { verb, summary } = toolTitle(step);
  const hasDetails =
    step.input !== undefined || !!step.output || step.exitCode !== undefined;
  const Icon = open ? ChevronDown : ChevronRight;
  const label = (
    <>
      {hasDetails ? (
        <Icon
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-slate-500 dark:text-slate-400"
        />
      ) : (
        <span className="w-4 shrink-0" />
      )}
      <span
        className={
          step.status === "error"
            ? "font-medium text-red-700 dark:text-red-300"
            : "font-medium"
        }
      >
        {verb}
      </span>
      <bdi className="min-w-0 flex-1 font-mono text-[13px] wrap-anywhere whitespace-pre-wrap text-slate-600 dark:text-slate-400">
        {summary}
      </bdi>
    </>
  );
  const rowClass =
    "flex min-h-11 w-full items-start gap-2 rounded py-3 text-left text-sm pointer-fine:min-h-8 pointer-fine:py-1.5";
  return (
    <div
      data-reading-step={workStepReadingKey(step)}
      data-reading-seq={step.seq}
      className="min-w-0 text-slate-700 dark:text-slate-300"
    >
      {hasDetails ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className={
            rowClass +
            " hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-indigo-500 dark:hover:bg-slate-800/60"
          }
          onClick={() => {
            if (open) tools?.delete(step.seq);
            else tools?.set(step.seq, "diff");
            setOpen(!open);
          }}
        >
          {label}
        </button>
      ) : (
        <div className={rowClass}>{label}</div>
      )}
      {hasDetails && (
        <div id={id} hidden={!open} className="min-w-0 overflow-hidden">
          {open && (
            <>
              {step.exitCode !== undefined && (
                <div className="px-2.5 pb-1 font-mono text-xs">
                  exit {step.exitCode}
                </div>
              )}
              <ToolStepDetails step={step} reveal={reveal} tools={tools} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function workStepReadingKey(step: WorkStep): string {
  if (step.kind === "tool")
    return (step.orphan ? "result:" : "tool:") + step.callId;
  return (step.kind === "thinking" ? "thinking:" : "assistant:") + step.id;
}

function InlineActivity({
  block,
  reveal,
  footer,
  rangeId,
  hidden,
  tools,
}: {
  block: WorkLogBlock;
  reveal?: EditLink;
  footer?: ReactNode;
  rangeId?: string;
  hidden?: boolean;
  tools?: ToolChoices;
}) {
  const first = block.steps[0];
  return (
    <div
      className={hidden && !footer ? "mb-0!" : "min-w-0 px-1"}
      data-reading-key={hidden ? undefined : workStepReadingKey(first)}
      data-reading-seq={first.seq}
      data-reading-group={hidden ? undefined : ""}
    >
      <div
        id={rangeId}
        hidden={hidden}
        className="min-w-0 text-sm leading-[1.5] wrap-anywhere text-slate-700 dark:text-slate-300"
      >
        {!hidden &&
          block.steps.map((step, i) => (
            <div
              key={step.seq}
              className={
                i === 0
                  ? ""
                  : step.kind === "tool" && block.steps[i - 1].kind === "tool"
                    ? "mt-1"
                    : "mt-3"
              }
            >
              {step.kind === "tool" ? (
                <ToolStepRow
                  step={step}
                  tools={tools}
                  reveal={step.seq === reveal?.seq ? reveal : undefined}
                />
              ) : (
                <div
                  data-reading-step={workStepReadingKey(step)}
                  data-reading-seq={step.seq}
                  className={
                    step.kind === "thinking"
                      ? "border-l-2 border-slate-200 pl-3 text-slate-600 dark:border-slate-700 dark:text-slate-400"
                      : undefined
                  }
                >
                  {step.kind === "thinking" && (
                    <div className="mb-1 text-xs font-medium">Reasoning</div>
                  )}
                  <p className="whitespace-pre-wrap">{step.text}</p>
                </div>
              )}
            </div>
          ))}
      </div>
      {footer}
    </div>
  );
}

function MessageActionBar({
  text,
  ts,
  align,
}: {
  text: string;
  ts: string;
  align: "left" | "right";
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const mountedRef = useRef(true);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(text);
    if (!mountedRef.current) {
      return;
    }
    setCopyState(ok ? "copied" : "failed");
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      if (mountedRef.current) {
        setCopyState("idle");
      }
      timerRef.current = undefined;
    }, 1500);
  };

  const parsedDate = parseValidDate(ts);
  const timeLabel = parsedDate ? formatFullShortTimestamp(parsedDate) : "";
  const fullLocalTitle = parsedDate?.toLocaleString();

  const copyTitle =
    copyState === "copied"
      ? "Copied"
      : copyState === "failed"
        ? "Copy failed"
        : "Copy";

  return (
    <div
      className={`mt-1 -mb-3 flex h-6 items-center gap-1.5 transition-opacity duration-150 ${
        copyState !== "idle"
          ? "opacity-100"
          : "opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100"
      } ${align === "right" ? "flex-row-reverse pr-0.5" : "justify-start"}`}
    >
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label="Copy message"
        title={copyTitle}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 transition hover:bg-slate-200/70 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
      >
        {copyState === "copied" ? (
          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
        ) : copyState === "failed" ? (
          <AlertCircle className="h-3.5 w-3.5 text-red-500 dark:text-red-400" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>

      {timeLabel && (
        <time
          dateTime={ts}
          title={fullLocalTitle}
          className="select-none text-[11px] tabular-nums text-slate-500 dark:text-slate-400"
        >
          {timeLabel}
        </time>
      )}

      <span className="sr-only" aria-live="polite">
        {copyState === "copied"
          ? "Copied to clipboard"
          : copyState === "failed"
            ? "Failed to copy to clipboard"
            : ""}
      </span>
    </div>
  );
}

export function UserMessageBubble({
  text,
  replies,
  ts,
  sending,
}: {
  text: string;
  replies?: QuestionReply[];
  ts?: string;
  sending?: boolean;
}) {
  const pending = ts === undefined;
  return (
    <div
      data-reading-content={pending ? undefined : true}
      className="flex justify-end"
    >
      <div className="group flex max-w-[88%] min-w-0 flex-col items-end md:max-w-[78%]">
        <div
          data-testid={pending ? "pending-codex-reply" : undefined}
          role={pending ? "status" : undefined}
          aria-label={pending ? "Pending Codex reply" : undefined}
          className={`max-w-full rounded-2xl rounded-br-sm border bg-indigo-50/90 px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-slate-900 shadow-2xs dark:bg-indigo-500/20 dark:text-slate-100 ${
            pending
              ? "border-dashed border-indigo-400 dark:border-indigo-300/70"
              : "border-indigo-200/80 dark:border-indigo-400/25"
          } ${pending && !sending ? "motion-safe:animate-podium-reply" : ""}`}
        >
          {replies ? (
            <dl className="space-y-3">
              {replies.map(({ question, answer }, index) => (
                <div key={index}>
                  <dt className="text-slate-600 dark:text-slate-400">
                    {question}
                  </dt>
                  <dd className="mt-1">{answer}</dd>
                </div>
              ))}
            </dl>
          ) : (
            text
          )}
        </div>
        {pending ? (
          <div className="mt-1 -mb-3 h-6" aria-hidden="true" />
        ) : (
          <MessageActionBar text={text} ts={ts} align="right" />
        )}
      </div>
    </div>
  );
}

export function TranscriptBlockView({
  block,
  questionAction,
  latestQuestion,
  footer,
  reveal,
  now = new Date(),
  resolvedTheme = "light",
  isStreaming,
  rangeId,
  hidden,
  tools,
}: {
  block: TranscriptBlock;
  rangeId?: string;
  hidden?: boolean;
  tools?: ToolChoices;
  questionAction?: QuestionAction;
  latestQuestion?: boolean;
  footer?: ReactNode;
  reveal?: EditLink;
  now?: Date;
  resolvedTheme?: ResolvedTheme;
  isStreaming?: boolean;
}) {
  switch (block.kind) {
    case "turn_error":
      return (
        <div
          data-reading-key={"error:" + block.id}
          data-reading-seq={block.seq}
          className="group px-1 py-0.5"
        >
          <p className="flex items-start gap-1.5 text-sm leading-relaxed wrap-anywhere text-red-700 dark:text-red-300">
            <AlertCircle
              aria-hidden="true"
              className="mt-1 size-3.5 shrink-0 text-red-600 dark:text-red-400"
            />
            <span className="min-w-0">
              {!block.stopped && <span className="sr-only">Error: </span>}
              {block.text}
            </span>
          </p>
          <MessageActionBar text={block.text} ts={block.ts} align="left" />
          {footer}
        </div>
      );
    case "question_answer":
    case "user_message": {
      const parsedDate = block.showTimeDivider
        ? parseValidDate(block.ts)
        : null;
      const dividerLabel = parsedDate
        ? formatDividerTimestamp(parsedDate, now)
        : "";
      return (
        <div
          data-reading-key={
            block.kind === "question_answer"
              ? block.readingKey
              : "user:" + block.id
          }
          data-reading-seq={block.seq}
        >
          {dividerLabel && (
            <div className="mb-3 flex justify-center">
              <time
                dateTime={block.ts}
                title={parsedDate?.toLocaleString()}
                className="select-none text-[11px] font-medium tabular-nums text-slate-500 dark:text-slate-400"
              >
                {dividerLabel}
              </time>
            </div>
          )}
          <UserMessageBubble
            text={block.text}
            replies={block.replies}
            ts={block.ts}
          />
          {footer}
        </div>
      );
    }

    case "work_log":
      return (
        <InlineActivity
          block={block}
          rangeId={rangeId}
          hidden={hidden}
          tools={tools}
          footer={footer}
          reveal={reveal}
        />
      );

    case "assistant_final":
      return (
        <div
          data-reading-key={block.readingKey ?? "assistant:" + block.id}
          data-reading-seq={block.seq}
          className="group px-1 py-0.5"
        >
          {block.approval ? (
            <div className="flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm text-slate-700 dark:border-slate-700 dark:text-slate-300">
              <Shield className="size-4 shrink-0" />
              {block.text}
            </div>
          ) : block.prompt ? (
            <RecordedQuestions
              key={
                latestQuestion
                  ? JSON.stringify([block.id, block.prompt.questions])
                  : "recorded"
              }
              action={questionAction}
              prompt={block.prompt}
              resolvedTheme={resolvedTheme}
            />
          ) : (
            <div className="podium-markdown text-slate-800 dark:text-slate-100">
              <MarkdownContent
                text={block.text}
                resolvedTheme={resolvedTheme}
                isStreaming={isStreaming}
              />
            </div>
          )}
          <MessageActionBar text={block.text} ts={block.ts} align="left" />
          {footer}
        </div>
      );
  }
}
