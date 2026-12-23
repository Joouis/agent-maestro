import {
  AlertCircle,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePenLine,
  FileText,
  Globe,
  Loader2,
  MessageSquareText,
  Plug,
  Search,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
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
  /** True while the turn is actively executing and has not produced a final answer yet. */
  isActive: boolean;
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
        isActive: false,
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
    block.isActive =
      owner?.active ??
      (sessionRunning ||
        block.steps.some((s) => s.kind === "tool" && s.status === "running"));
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
    const outcome = (t.completion ?? t.notice?.completion)?.outcome;
    if (!outcome || outcome === "completed") continue;
    const reasons = errors.get(t);
    const text =
      t.notice?.reason?.trim() ||
      (!groups.has(t) && !reasons?.size
        ? outcome === "failed"
          ? "Failed"
          : "Stopped"
        : undefined);
    if (!text || reasons?.has(text)) continue;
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

const TOOL_KIND_META: Record<
  ToolKind,
  { label: string; plural: string; icon: typeof Terminal; badgeClass: string }
> = {
  command: {
    label: "Command",
    plural: "commands",
    icon: Terminal,
    badgeClass:
      "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  },
  file_read: {
    label: "Read",
    plural: "reads",
    icon: FileText,
    badgeClass: "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
  },
  file_edit: {
    label: "Edit",
    plural: "edits",
    icon: FilePenLine,
    badgeClass:
      "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
  },
  search: {
    label: "Search",
    plural: "searches",
    icon: Search,
    badgeClass:
      "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
  },
  web: {
    label: "Web",
    plural: "web calls",
    icon: Globe,
    badgeClass:
      "bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300",
  },
  mcp: {
    label: "MCP",
    plural: "MCP calls",
    icon: Plug,
    badgeClass:
      "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300",
  },
  subagent: {
    label: "Agent",
    plural: "agent calls",
    icon: Bot,
    badgeClass:
      "bg-fuchsia-50 text-fuchsia-700 dark:bg-fuchsia-950/60 dark:text-fuchsia-300",
  },
  other: {
    label: "Tool",
    plural: "tools",
    icon: Wrench,
    badgeClass:
      "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  },
};

function summarizeWorkLog(steps: WorkStep[]): string {
  const counts: Partial<Record<ToolKind, number>> = {};
  let thoughts = 0;
  let notes = 0;
  let toolCount = 0;

  for (const step of steps) {
    if (step.kind === "tool") {
      toolCount++;
      counts[step.toolKind] = (counts[step.toolKind] ?? 0) + 1;
    } else if (step.kind === "thinking") {
      thoughts++;
    } else {
      notes++;
    }
  }

  const breakdown: string[] = [];
  const orderedKinds: ToolKind[] = [
    "file_edit",
    "command",
    "search",
    "file_read",
    "web",
    "mcp",
    "subagent",
    "other",
  ];
  for (const k of orderedKinds) {
    const n = counts[k];
    if (!n) {
      continue;
    }
    const meta = TOOL_KIND_META[k];
    breakdown.push(`${n} ${n === 1 ? meta.label.toLowerCase() : meta.plural}`);
  }
  if (thoughts > 0) {
    breakdown.push(`${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}`);
  }
  if (toolCount === 0 && thoughts === 0 && notes > 0) {
    breakdown.push(`${notes} ${notes === 1 ? "update" : "updates"}`);
  }

  const totalSteps = toolCount + thoughts || notes;
  const header = `${totalSteps} ${totalSteps === 1 ? "step" : "steps"}`;
  return breakdown.length > 0 ? `${header} · ${breakdown.join(", ")}` : header;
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
}: {
  step: PairedToolStep;
  reveal?: EditLink;
}) {
  const [viewMode, setViewMode] = useState<"diff" | "raw">("diff");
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
}: {
  step: PairedToolStep;
  reveal?: EditLink;
}) {
  useLayoutEffect(() => {
    if (reveal) setOpen(true);
  }, [reveal]);
  const [open, setOpen] = useState(false);
  const meta = TOOL_KIND_META[step.toolKind] ?? TOOL_KIND_META.other;
  const Icon = meta.icon;
  const summary = summarizeToolInput(step);
  const hasDetails =
    step.input !== undefined ||
    (step.output !== undefined && step.output !== "");

  return (
    <div
      data-reading-step={workStepReadingKey(step)}
      data-reading-seq={step.seq}
      className="min-w-0 overflow-hidden rounded-lg border border-slate-200/80 bg-white dark:border-slate-800 dark:bg-slate-900/90"
    >
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => hasDetails && setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-slate-50 disabled:cursor-default disabled:hover:bg-transparent dark:hover:bg-slate-800/60"
      >
        {hasDetails ? (
          open ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          )
        ) : (
          <span className="w-3.5 shrink-0" />
        )}

        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${meta.badgeClass}`}
        >
          <Icon className="h-3 w-3" />
          {meta.label}
        </span>

        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300">
          {summary}
        </span>

        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {step.exitCode !== undefined && (
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                step.exitCode === 0
                  ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                  : "bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300"
              }`}
            >
              exit {step.exitCode}
            </span>
          )}
          {step.status === "running" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-500" />
          ) : step.status === "error" ? (
            <AlertCircle className="h-3.5 w-3.5 text-red-500" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
          )}
        </span>
      </button>

      {open && hasDetails && <ToolStepDetails step={step} reveal={reveal} />}
    </div>
  );
}

function ThinkingStepRow({ step }: { step: ThinkingStep }) {
  const { text } = step;
  const [open, setOpen] = useState(false);

  return (
    <div
      data-reading-step={workStepReadingKey(step)}
      data-reading-seq={step.seq}
      className="min-w-0 overflow-hidden rounded-lg border border-slate-200/75 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-950/50"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-600 transition hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        )}
        <Brain className="h-3.5 w-3.5 shrink-0 opacity-75" />
        <span className="font-medium">Reasoning</span>
        {!open && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-slate-400">
            {text.replace(/\s+/g, " ").trim()}
          </span>
        )}
      </button>
      {open && (
        <div className="border-t border-slate-200/75 px-3 py-2 text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-slate-600 dark:border-slate-800 dark:text-slate-300">
          {text}
        </div>
      )}
    </div>
  );
}

function CommentaryStepRow({ step }: { step: CommentaryStep }) {
  return (
    <div className="flex items-start gap-2 px-1 py-0.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
      <MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" />
      <p
        data-reading-step={workStepReadingKey(step)}
        data-reading-seq={step.seq}
        className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap"
      >
        {step.text}
      </p>
    </div>
  );
}

export function workStepReadingKey(step: WorkStep): string {
  if (step.kind === "tool") return "tool:" + step.callId;
  return (step.kind === "thinking" ? "thinking:" : "assistant:") + step.id;
}

function WorkLogCard({
  block,
  running,
  collapseSteps,
  reveal,
  footer,
}: {
  block: WorkLogBlock;
  running: boolean;
  collapseSteps?: boolean;
  reveal?: EditLink;
  footer?: ReactNode;
}) {
  useLayoutEffect(() => {
    if (reveal) setUserToggled(true);
  }, [reveal]);
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const isOpen = userToggled ?? (block.isActive && !collapseSteps);
  const listRef = useRef<HTMLDivElement>(null);
  const followSteps = useRef(true);
  const [scrollable, setScrollable] = useState(false);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) {
      followSteps.current = true;
      return;
    }
    const sync = () => {
      const end = Math.max(0, list.scrollHeight - list.clientHeight);
      setScrollable(end > 0);
      if (!end) followSteps.current = true;
      if (block.isActive && followSteps.current) list.scrollTop = end;
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(list);
    return () => observer.disconnect();
  }, [isOpen, block.isActive, block.steps.length]);

  const summary = summarizeWorkLog(block.steps);
  const hasErrors = block.steps.some(
    (s) => s.kind === "tool" && s.status === "error",
  );
  const latestStep = block.steps[block.steps.length - 1];
  const latestPreview =
    latestStep?.kind === "tool"
      ? summarizeToolInput(latestStep)
      : latestStep?.kind === "commentary"
        ? latestStep.text
        : undefined;

  return (
    <div
      data-reading-key={
        block.steps.length ? workStepReadingKey(block.steps[0]) : block.key
      }
      data-reading-seq={block.steps[0]?.seq}
      data-reading-group=""
      className="overflow-hidden rounded-xl border border-slate-200/85 bg-slate-100/55 dark:border-slate-800/90 dark:bg-slate-900/45"
    >
      <div className="flex max-h-[min(50dvh,max(6rem,100cqh_-_var(--dock-space,0px)))] flex-col">
        <button
          type="button"
          onClick={() => setUserToggled(!isOpen)}
          aria-expanded={isOpen}
          className="flex w-full min-w-0 shrink-0 items-center gap-2 rounded-xl px-3 py-2 text-left text-xs transition hover:bg-slate-100/90 dark:hover:bg-slate-800/50"
        >
          {isOpen ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
          )}

          {running ? (
            <span
              role="img"
              aria-label="Working"
              title="Working"
              className="mx-[3px] size-2 shrink-0 motion-safe:animate-podium-breathe rounded-full bg-emerald-500 ring-2 ring-emerald-500/25"
            />
          ) : block.isActive ? null : hasErrors ? (
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          ) : (
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
          )}

          <span className="min-w-0 truncate font-medium text-slate-700 sm:max-w-[65%] sm:shrink-0 dark:text-slate-200">
            {!block.isActive && "Worked · "}
            {summary}
          </span>

          {!isOpen && latestPreview && (
            <span className="hidden min-w-0 flex-1 truncate font-mono text-xs text-slate-600 sm:inline dark:text-slate-300">
              — {latestPreview}
            </span>
          )}
        </button>

        {isOpen && (
          <div
            ref={listRef}
            data-work-steps=""
            role="region"
            aria-label="Work steps"
            tabIndex={scrollable ? 0 : undefined}
            onScroll={({ currentTarget: list }) => {
              followSteps.current =
                list.scrollHeight - list.clientHeight - list.scrollTop <= 2;
            }}
            className="min-h-0 space-y-1.5 overflow-y-auto border-t border-slate-200/80 px-2.5 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-500 dark:border-slate-800"
          >
            {block.steps.map((step) => {
              if (step.kind === "tool") {
                return (
                  <ToolStepRow
                    key={`tool-${step.callId}-${step.seq}`}
                    step={step}
                    reveal={step.seq === reveal?.seq ? reveal : undefined}
                  />
                );
              }
              if (step.kind === "thinking") {
                return (
                  <ThinkingStepRow
                    key={`think-${step.id}-${step.seq}`}
                    step={step}
                  />
                );
              }
              return (
                <CommentaryStepRow
                  key={`note-${step.id}-${step.seq}`}
                  step={step}
                />
              );
            })}
          </div>
        )}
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
  collapseSteps,
}: {
  block: TranscriptBlock;
  collapseSteps?: boolean;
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
              <span className="sr-only">Error: </span>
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
        <WorkLogCard
          block={block}
          running={isStreaming ?? block.isActive}
          collapseSteps={collapseSteps}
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
