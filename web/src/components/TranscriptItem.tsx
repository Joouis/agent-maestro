import {
  AlertCircle,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleStop,
  Clock,
  Copy,
  FilePenLine,
  FileText,
  Globe,
  Layers,
  Plug,
  Search,
  Shield,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

import { isVisualizationMessage } from "../../../src/agents/codexVisualization";
import type { ResolvedTheme } from "../theme";
import type {
  AgentId,
  AgentNoticeOrigin,
  PendingInteraction,
  SessionTask,
  SessionTaskSnapshot,
  SessionTaskState,
  ToolKind,
  ToolTaskRef,
  UnifiedEvent,
} from "../types";
import { copyTextToClipboard } from "../utils/clipboard";
import { extractToolStepDiff } from "../utils/diff";
import { type DiffChoices, DiffView } from "./DiffView";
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
import { useAutoHideScrollbar } from "./useAutoHideScrollbar";
import {
  formatCompactTokenCount,
  formatElapsedDuration,
  useElapsedNow,
} from "./useElapsedTicker";
import type { GroupChoices, ToolChoices } from "./useTurnActivity";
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
  task?: ToolTaskRef;
  orphan?: boolean;
  agyBatch?: boolean;
  startsGroup?: boolean;
  unavailable?: "Status unknown" | "No result recorded";
}

export interface CommentaryStep {
  kind: "commentary";
  seq: number;
  ts: string;
  id: string;
  text: string;
}

export type WorkStep = PairedToolStep | CommentaryStep;

export interface WorkLogBlock {
  kind: "work_log";
  key: string;
  readingKey?: string;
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
      readingKey?: string;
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
      visualizationMessageId?: string;
      failure?: boolean;
      readingKey?: string;
      seq: number;
      ts: string;
      id: string;
      text: string;
    }
  | {
      kind: "agent_notice";
      readingKey?: string;
      seq: number;
      ts: string;
      id: string;
      origin: AgentNoticeOrigin;
      taskId?: string;
      status?: SessionTaskState;
      label?: string;
      text: string;
      opensTurn?: boolean;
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

// Keep parallel calls under one render parent from the start. A native
// handoff and an unpaired result can arrive in either order while a reader
// is inspecting another input.
function agyBatches(
  events: UnifiedEvent[],
  { questions, owners, paired }: TurnIndex,
) {
  type Batch = {
    id: string;
    first: number;
    parallel?: boolean;
    unpaired: boolean;
  };
  const batches = new Map<number, Batch>();
  let batch: Batch | undefined;
  for (const event of events) {
    if (
      (event.type !== "tool_call" && event.type !== "tool_result") ||
      questions?.has(event.callId)
    ) {
      batch = undefined;
      continue;
    }
    if (event.type === "tool_call") {
      const id = /^agy-step-(\d+)-\d+$/.exec(event.callId)?.[1];
      if (!id || paired.has(event.seq)) batch = undefined;
      else if (
        batch?.id !== id ||
        owners.get(batch.first) !== owners.get(event.seq)
      )
        batch = { id, first: event.seq, unpaired: false };
      else {
        batch.parallel = true;
        batches.set(batch.first, batch);
        batches.set(event.seq, batch);
      }
      continue;
    }
    if (!batch) continue;
    if (event.turnId && owners.get(batch.first)?.id !== event.turnId) {
      batch = undefined;
      continue;
    }
    if (
      event.backgrounded !== false ||
      event.isError ||
      event.exitCode ||
      /^agy-batch-(\d+)-result-\d+$/.exec(event.callId)?.[1] !== batch.id
    )
      continue;
    batch.unpaired = true;
    batches.set(batch.first, batch);
    batches.set(event.seq, batch);
  }
  return batches;
}

/**
 * Groups raw normalized events into clean conversation blocks:
 * - User prompts
 * - Foldable progress commentary and paired tool calls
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
  const batches =
    agentId === "antigravity" ? agyBatches(events, index) : undefined;
  let currentWorkLog: WorkLogBlock | null = null;

  const ensureWorkLog = (
    seq: number,
    turnId?: string,
    isSubagentCall = false,
  ): WorkLogBlock => {
    const first = currentWorkLog?.steps[0]?.seq;
    const last = currentWorkLog?.steps.at(-1);
    const batch = batches?.get(seq);
    const prior = last && batches?.get(last.seq);
    // The second call or an anonymous result can reveal a batch after its
    // first input has mounted. Split the summary without moving that input.
    const splitBatch =
      prior !== batch &&
      (prior !== undefined || last?.kind !== "tool" || exposed.has(last.seq));
    // Keep consecutive subagent calls in their own stable `work_log` boundary:
    // - never split a consecutive subagent run when one sibling completes while
    //   another stays unresolved (`keepParallelSubagentRun`), AND
    // - never merge a leading subagent call into a preceding non-subagent tool
    //   step (or vice versa), so completing the first sibling cannot change the
    //   work_log's React key (`tools-<firstSeq>`) and remount a focused sibling.
    const lastIsSubagent =
      last?.kind === "tool" && last.toolKind === "subagent";
    const keepParallelSubagentRun = isSubagentCall && lastIsSubagent;
    const sameParallelBatch = Boolean(batch?.parallel && batch === prior);
    const splitSubagentBoundary =
      !sameParallelBatch &&
      last?.kind === "tool" &&
      isSubagentCall !== lastIsSubagent;
    if (
      !currentWorkLog ||
      splitSubagentBoundary ||
      // A new planner step after a missing result can later acquire its own
      // anonymous output. Give it a stable parent before that output arrives.
      (batches &&
        (!batch || batch !== prior) &&
        !commentary.has(seq) &&
        last?.kind === "tool" &&
        last.status === "running" &&
        last.callId.startsWith("agy-step-")) ||
      (!commentary.has(seq) &&
        last?.kind === "commentary" &&
        currentWorkLog.steps.some((step) => step.kind === "tool")) ||
      (first !== undefined &&
        (owners.get(first) !== owners.get(seq) ||
          splitBatch ||
          (!batch?.parallel &&
            !keepParallelSubagentRun &&
            exposed.has(first) !== exposed.has(seq))))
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
        if (agentId === "codex" && prompt.tool === "request_user_input_async")
          continue;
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
          // Copilot also emits idle between model steps in a single request.
          // ensureWorkLog still splits calls when their request owner changes.
          const stepEnd =
            agentId === "copilot" &&
            event.status === "idle" &&
            !event.error &&
            !event.completion;
          if (!stale && !stepEnd) closeWorkLog();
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

      case "agent_notice": {
        if (event.opensTurn && event.turnId) {
          latestTurnId = event.turnId;
        }
        closeWorkLog();
        blocks.push({
          kind: "agent_notice",
          readingKey: "notice:" + event.id,
          seq: event.seq,
          ts: event.ts,
          id: event.id,
          origin: event.origin,
          taskId: event.taskId,
          status: event.status,
          label: event.label,
          text: event.text,
          opensTurn: event.opensTurn,
        });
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

      case "assistant_thinking":
        // The turn index still tracks resumed work, but it has no visible row.
        break;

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
            ...(event.task ? { task: event.task } : {}),
          };
          existingLoc.log.steps[existingLoc.stepIndex] = updated;
          break;
        }
        const log = ensureWorkLog(
          event.seq,
          event.turnId,
          event.kind === "subagent" || event.task?.kind === "subagent",
        );
        const batch = batches?.get(event.seq);
        const step: PairedToolStep = {
          agyBatch: batch?.unpaired,
          startsGroup: batch?.first === event.seq,
          kind: "tool",
          seq: event.seq,
          ts: event.ts,
          callId: event.callId,
          name: event.name,
          toolKind: event.kind ?? "other",
          summary: event.summary,
          input: event.input,
          ...(event.task ? { task: event.task } : {}),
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
            ...(event.task ? { task: event.task } : {}),
            ...(agentId === "antigravity" &&
            event.backgrounded === undefined &&
            !event.isError &&
            !event.exitCode
              ? { unavailable: "Status unknown" as const }
              : {}),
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
          const batch = batches?.get(event.seq);
          const orphan: PairedToolStep = {
            agyBatch: batch !== undefined,
            orphan: true,
            backgrounded: event.backgrounded,
            ...(event.task ? { task: event.task } : {}),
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
          const log =
            batch === undefined
              ? ensureWorkLog(event.seq, event.turnId)
              : toolLocations.get(batch.first)!.log;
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
            ...(agentId === "codex" && isVisualizationMessage(event)
              ? { visualizationMessageId: event.id }
              : {}),
            prompt:
              agentId === "codex" &&
              questions?.get(event.id)?.tool === "request_user_input_async"
                ? questions.get(event.id)
                : undefined,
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
    // A late failure can promote leading commentary into a separate reply.
    // Keep the following calls mounted while the reader inspects a detail.
    const firstTool = block.steps.find((step) => step.kind === "tool");
    if (firstTool) block.key = "tools-" + firstTool.seq;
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
      else if (owner && !owner.active) step.unavailable = "Status unknown";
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
      readingKey: "outcome:" + t.opener.id,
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

const toolIcons = {
  command: Terminal,
  file_read: FileText,
  file_edit: FilePenLine,
  search: Search,
  web: Globe,
  mcp: Plug,
  subagent: Bot,
  other: Wrench,
} satisfies Record<ToolKind, typeof Terminal>;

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

const COMPANION_TOOL_VERBS: Record<string, [string, string]> = {
  list_agents: ["Checking agents", "Checked agents"],
  wait_agent: ["Waiting for agents", "Waited for agents"],
  wait: ["Waiting for agents", "Waited for agents"],
  send_message: ["Messaging agent", "Messaged agent"],
  send_input: ["Sending input", "Sent input"],
  close_agent: ["Closing agent", "Closed agent"],
  resume_agent: ["Resuming agent", "Resumed agent"],
  manage_task: ["Managing task", "Managed task"],
  manage_subagents: ["Managing subagents", "Managed subagents"],
  define_subagent: ["Defining subagent", "Defined subagent"],
  schedule: ["Scheduling reminder", "Scheduled reminder"],
  read_bash: ["Reading output", "Read output"],
  read_powershell: ["Reading output", "Read output"],
  write_bash: ["Sending input", "Sent input"],
  write_powershell: ["Sending input", "Sent input"],
  stop_bash: ["Stopping task", "Stopped task"],
  stop_powershell: ["Stopping task", "Stopped task"],
  list_bash: ["Listing shells", "Listed shells"],
  list_powershell: ["Listing shells", "Listed shells"],
  taskstop: ["Stopping task", "Stopped task"],
  taskoutput: ["Reading output", "Read output"],
  taskcreate: ["Updating checklist", "Updated checklist"],
  taskupdate: ["Updating checklist", "Updated checklist"],
  tasklist: ["Checking checklist", "Checked checklist"],
  taskget: ["Checking checklist", "Checked checklist"],
  monitor: ["Monitoring task", "Monitored task"],
  croncreate: ["Scheduling reminder", "Scheduled reminder"],
  crondelete: ["Removing schedule", "Removed schedule"],
  cronlist: ["Checking schedules", "Checked schedules"],
};

function normalizeCompanionToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  const withoutPrefix = lower.replace(
    /^(?:collaboration\.|functions\.|multi_tool_use\.)/,
    "",
  );
  return withoutPrefix;
}

export interface TaskLookup {
  byId: ReadonlyMap<string, SessionTask>;
  byOriginCallId: ReadonlyMap<string, SessionTask>;
  byNativeId: ReadonlyMap<string, SessionTask>;
}

export function buildTaskLookup(
  snapshot: SessionTaskSnapshot | null | undefined,
): TaskLookup | undefined {
  if (!snapshot || snapshot.tasks.length === 0) {
    return undefined;
  }
  const byId = new Map<string, SessionTask>();
  const byOriginCallId = new Map<string, SessionTask>();
  const byNativeId = new Map<string, SessionTask>();
  for (const task of snapshot.tasks) {
    byId.set(task.id, task);
    if (task.originCallId && !byOriginCallId.has(task.originCallId)) {
      byOriginCallId.set(task.originCallId, task);
    }
    if (task.nativeTaskId && !byNativeId.has(task.nativeTaskId)) {
      byNativeId.set(task.nativeTaskId, task);
    }
  }
  return { byId, byOriginCallId, byNativeId };
}

function resolveStepTask(
  step: PairedToolStep,
  lookup: TaskLookup | undefined,
): SessionTask | undefined {
  if (!lookup) {
    return undefined;
  }
  const byOrigin = lookup.byOriginCallId.get(step.callId);
  if (byOrigin) {
    return byOrigin;
  }
  if (step.task?.taskId) {
    const byId = lookup.byId.get(step.task.taskId);
    if (byId && (!byId.originCallId || byId.originCallId === step.callId)) {
      return byId;
    }
  }
  return undefined;
}

function isSupersededStep(
  step: PairedToolStep,
  lookup: TaskLookup | undefined,
): boolean {
  if (!lookup || !step.task?.taskId) {
    return false;
  }
  if (lookup.byOriginCallId.has(step.callId)) {
    return false;
  }
  const byId = lookup.byId.get(step.task.taskId);
  return Boolean(byId?.originCallId && byId.originCallId !== step.callId);
}

function isSubagentStep(
  step: PairedToolStep,
  task: SessionTask | undefined,
): boolean {
  return (
    !step.orphan && (step.toolKind === "subagent" || task?.kind === "subagent")
  );
}

function isUnresolvedBackgroundTask(
  step: PairedToolStep,
  task: SessionTask | undefined,
  superseded = false,
): boolean {
  if (task) {
    return (
      task.kind !== "subagent" &&
      (task.state === "running" || task.state === "unknown")
    );
  }
  if (superseded) {
    return false;
  }
  if (step.backgrounded) {
    return true;
  }
  if (step.task) {
    // Completed Codex `CommandExecution` shells attach a `shell` taskRef with
    // terminal status/exitCode and never set `backgrounded: true`; if evicted
    // by the 20-item finished snapshot cap, do not treat them as unresolved.
    const isCompletedInlineShell =
      step.task.kind === "shell" &&
      (step.exitCode !== undefined ||
        step.isError === true ||
        step.status === "done" ||
        step.status === "error");
    return !isCompletedInlineShell;
  }
  return false;
}

function computeTaskDurationMs(
  task: SessionTask,
  nowMs: number,
): number | undefined {
  if (task.state === "running" && task.stateEvidence === "runtime") {
    if (!task.startedAt) {
      return undefined;
    }
    const startMs = Date.parse(task.startedAt);
    if (!Number.isFinite(startMs)) {
      return undefined;
    }
    return Math.max(0, nowMs - startMs);
  }
  if (task.durationMs !== undefined) {
    return task.durationMs;
  }
  if (task.startedAt && task.endedAt) {
    const startMs = Date.parse(task.startedAt);
    const endMs = Date.parse(task.endedAt);
    if (
      Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      endMs >= startMs
    ) {
      return endMs - startMs;
    }
  }
  return undefined;
}

function formatBackgroundShellStatus(
  task: SessionTask,
  nowMs: number,
): { verb: string; isError: boolean; isRunning: boolean; isUnknown: boolean } {
  const durationMs = computeTaskDurationMs(task, nowMs);
  const isTimer = task.kind === "timer";
  const suffix = isTimer ? "" : " in background";
  if (task.state === "running" && task.stateEvidence === "runtime") {
    const elapsed =
      durationMs !== undefined
        ? ` · ${formatElapsedDuration(durationMs, { live: true })}`
        : "";
    return {
      verb: `${isTimer ? "Scheduled" : "Running"}${suffix}${elapsed}`,
      isError: false,
      isRunning: true,
      isUnknown: false,
    };
  }
  if (task.state === "unknown") {
    return {
      verb: isTimer
        ? "Scheduled reminder · No completion recorded"
        : "No completion recorded",
      isError: false,
      isRunning: false,
      isUnknown: true,
    };
  }
  if (task.state === "completed") {
    const parts = [`Finished${suffix}`];
    if (task.exitCode !== undefined) {
      parts.push(`exit ${task.exitCode}`);
    }
    if (durationMs !== undefined) {
      parts.push(formatElapsedDuration(durationMs));
    }
    return {
      verb: parts.join(" · "),
      isError: false,
      isRunning: false,
      isUnknown: false,
    };
  }
  if (task.state === "failed") {
    const parts = [`Failed${suffix}`];
    if (task.exitCode !== undefined) {
      parts.push(`exit ${task.exitCode}`);
    }
    if (durationMs !== undefined) {
      parts.push(formatElapsedDuration(durationMs));
    }
    return {
      verb: parts.join(" · "),
      isError: true,
      isRunning: false,
      isUnknown: false,
    };
  }
  const parts = [`Stopped${suffix}`];
  if (durationMs !== undefined) {
    parts.push(formatElapsedDuration(durationMs));
  }
  return {
    verb: parts.join(" · "),
    isError: false,
    isRunning: false,
    isUnknown: false,
  };
}

function toolTitle(
  step: PairedToolStep,
  task?: SessionTask,
  nowMs = Date.now(),
  superseded = false,
) {
  if (step.agyBatch && step.orphan)
    return { verb: "Unpaired result", summary: step.callId.split("-").at(-1)! };
  const companionPair =
    step.toolKind !== "subagent"
      ? COMPANION_TOOL_VERBS[normalizeCompanionToolName(step.name)]
      : undefined;
  const bgStatus =
    task && task.kind !== "subagent"
      ? formatBackgroundShellStatus(task, nowMs)
      : undefined;
  const status =
    step.agyBatch && step.status === "running" ? "Input" : step.unavailable;
  const verb = bgStatus
    ? bgStatus.verb
    : step.backgrounded
      ? superseded
        ? "Ran in background"
        : "Started in background"
      : (status ??
        (step.status === "error"
          ? "Failed"
          : step.orphan
            ? "Result"
            : (companionPair ?? verbs[step.toolKind] ?? verbs.other)[
                step.status === "running" ? 0 : 1
              ]));
  const data =
    step.input && typeof step.input === "object"
      ? (step.input as Record<string, unknown>)
      : undefined;
  const target =
    step.toolKind === "command"
      ? (data?.command ?? data?.cmd ?? data?.CommandLine)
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
  const rawSummary =
    typeof target === "string" && target.trim()
      ? target
      : (path ??
        task?.label ??
        (companionPair && !step.summary ? "" : summarizeToolInput(step)));
  const trimmedSummary = rawSummary.trim();
  const lowerSummary = trimmedSummary.toLowerCase();
  const lowerVerb = verb.toLowerCase();
  let title = trimmedSummary;
  if (lowerSummary === lowerVerb) {
    title = "";
  } else if (lowerSummary.startsWith(lowerVerb + " ")) {
    title = trimmedSummary.slice(verb.length + 1).trim();
  } else if (lowerSummary.startsWith(lowerVerb + ":")) {
    title = trimmedSummary.slice(verb.length + 1).trim();
  }
  return { verb, summary: step.orphan ? step.callId : title, bgStatus };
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

function ToolPayload({
  label,
  text,
  footer,
}: {
  label: "Input" | "Output" | "Error output";
  text?: string;
  footer?: ReactNode;
}) {
  const error = label === "Error output";
  const showScrollbar = useAutoHideScrollbar();
  return (
    <div
      role="group"
      aria-label={label}
      className={
        "group min-w-0 rounded-lg border px-2.5 pt-0.5 pb-2 " +
        (error
          ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200"
          : "border-neutral-200 bg-neutral-100 text-neutral-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300")
      }
    >
      <div className="flex min-h-8 items-center justify-between gap-2 pointer-fine:min-h-6">
        <span className="font-medium">{label}</span>
        {text && (
          <CopyAction
            className="-me-1.5"
            compact
            label={label === "Input" ? "Copy input" : "Copy output"}
            text={text}
          />
        )}
      </div>
      {text && (
        <pre
          onScroll={(event) => showScrollbar(event.currentTarget)}
          className={
            "scrollbar-auto-hide overflow-auto font-mono text-xs leading-snug wrap-anywhere whitespace-pre-wrap " +
            (label === "Input" ? "max-h-48" : "max-h-72")
          }
        >
          {text}
        </pre>
      )}
      {footer}
    </div>
  );
}

function ToolStepDetails({
  step,
  reveal,
  files,
  viewMode,
  setViewMode,
}: {
  step: PairedToolStep;
  reveal?: EditLink;
  files: DiffChoices;
  viewMode: "diff" | "raw";
  setViewMode: (mode: "diff" | "raw") => void;
}) {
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
  const exit = step.exitCode !== undefined && (
    <div
      className={
        "mt-1 flex items-center justify-end gap-1 tabular-nums " +
        (isErrorOutput || step.exitCode !== 0
          ? "text-red-700 dark:text-red-300"
          : "text-neutral-600 dark:text-slate-400")
      }
    >
      {step.exitCode === 0 &&
        !isErrorOutput &&
        !step.backgrounded &&
        !step.unavailable &&
        !step.orphan && <Check aria-hidden="true" className="size-3.5" />}
      exit {step.exitCode}
    </div>
  );
  const outputFirstLine = useMemo(
    () =>
      showDiffView && !isErrorOutput
        ? extractFirstNonBlankLine(step.output)
        : "",
    [showDiffView, isErrorOutput, step.output],
  );

  return (
    <div className="min-w-0 space-y-1.5 text-xs text-slate-700 dark:text-slate-300">
      {parsedDiff !== null && (
        <div
          data-testid="tool-diff-toggle"
          role="group"
          aria-label="Tool details view"
          className="flex gap-1 border-b border-slate-200 dark:border-slate-800"
        >
          {(["diff", "raw"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={viewMode === mode}
              onClick={() => setViewMode(mode)}
              className="-mb-px min-h-8 min-w-12 border-b-2 border-transparent px-2.5 text-podium-detail font-medium text-slate-600 hover:text-slate-900 focus-visible:-outline-offset-2 aria-pressed:border-indigo-600 aria-pressed:text-indigo-700 pointer-fine:min-h-6 dark:text-slate-400 dark:hover:text-slate-100 dark:aria-pressed:border-indigo-400 dark:aria-pressed:text-indigo-300"
            >
              {mode === "diff" ? "Diff" : "Raw"}
            </button>
          ))}
        </div>
      )}

      {showDiffView ? (
        <DiffView
          diff={parsedDiff}
          hasRawToggle={true}
          compact={true}
          reveal={reveal}
          choices={files}
        />
      ) : (
        step.input !== undefined && (
          <ToolPayload label="Input" text={formatPrettyInput(step.input)} />
        )
      )}
      {showDiffView && !isErrorOutput ? (
        <>
          {outputFirstLine && (
            <div
              data-testid="tool-diff-output-summary"
              title={step.output}
              className="line-clamp-2 font-mono text-xs wrap-anywhere text-slate-600 dark:text-slate-400"
            >
              {outputFirstLine}
            </div>
          )}
          {exit}
        </>
      ) : (
        (step.output || exit) && (
          <ToolPayload
            label={isErrorOutput ? "Error output" : "Output"}
            text={step.output}
            footer={exit}
          />
        )
      )}
    </div>
  );
}

function followSweep(element: HTMLSpanElement) {
  // Keep the sweep in phase when it moves between the group and a child.
  const animation = element.getAnimations?.()[0];
  if (animation && document.timeline?.currentTime != null)
    animation.currentTime = document.timeline.currentTime;
  let visible = true;
  const sync = () => {
    element.style.animationPlayState =
      visible && !document.hidden ? "running" : "paused";
  };
  const observer =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(([entry]) => {
          visible = entry.isIntersecting;
          sync();
        })
      : undefined;
  observer?.observe(element);
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    observer?.disconnect();
    document.removeEventListener("visibilitychange", sync);
    element.style.animationPlayState = "";
  };
}

export function ActivityText({
  live,
  children,
}: {
  live: boolean;
  children: ReactNode;
}) {
  return (
    <span
      ref={live ? followSweep : undefined}
      className={
        "inline-flex min-w-0 items-baseline gap-1.5" +
        (live ? " podium-sweep" : "")
      }
    >
      {children}
    </span>
  );
}

function ToolLabel({
  step,
  live,
  task,
  superseded,
  nowMs,
}: {
  step: PairedToolStep;
  live: boolean;
  task?: SessionTask;
  superseded?: boolean;
  nowMs: number;
}) {
  const { verb, summary, bgStatus } = toolTitle(step, task, nowMs, superseded);
  const failed = bgStatus ? bgStatus.isError : step.status === "error";
  const Icon = failed
    ? AlertCircle
    : task?.kind === "timer"
      ? Clock
      : (toolIcons[step.toolKind] ?? Wrench);
  return (
    <>
      <Icon
        aria-hidden="true"
        className={
          failed
            ? "size-3.5 shrink-0 text-red-700 dark:text-red-300"
            : bgStatus?.isRunning
              ? "size-3.5 shrink-0 text-indigo-600 dark:text-indigo-400"
              : "size-3.5 shrink-0"
        }
        strokeWidth={1.75}
      />
      <ActivityText live={live || Boolean(bgStatus?.isRunning)}>
        <span className="shrink-0 whitespace-nowrap tabular-nums">{verb}</span>
        <bdi className="min-w-0 truncate font-mono text-podium-detail">
          {summary}
        </bdi>
      </ActivityText>
    </>
  );
}

export interface TaskTranscriptTarget {
  taskId: string;
  label: string;
  detail?: string;
  childSessionId?: string;
  originCallId?: string;
}

function SubagentStepCard({
  step,
  task,
  superseded,
  expandedGroups,
  live,
  reveal,
  tools,
  resolvedTheme,
  nowMs,
  onOpenTaskTranscript,
}: {
  step: PairedToolStep;
  task?: SessionTask;
  superseded?: boolean;
  expandedGroups?: GroupChoices;
  live: boolean;
  reveal?: EditLink;
  tools: ToolChoices;
  resolvedTheme: ResolvedTheme;
  nowMs: number;
  onOpenTaskTranscript?: (target: TaskTranscriptTarget) => void;
}) {
  const detailsId = useId();
  const resultId = useId();
  const [, refresh] = useReducer((n) => n + 1, 0);
  const choice = tools.get(step.seq);
  const rawOpen = choice?.open ?? false;
  const resultExpanded = choice?.resultOpen ?? false;
  function updateRaw(open: boolean, mode = choice?.mode) {
    tools.set(step.seq, {
      open,
      ...(choice?.resultOpen !== undefined
        ? { resultOpen: choice.resultOpen }
        : {}),
      mode,
      files: choice?.files ?? new Map(),
    });
    refresh();
  }
  function updateResultOpen(nextOpen: boolean) {
    tools.set(step.seq, {
      open: choice?.open ?? false,
      resultOpen: nextOpen,
      mode: choice?.mode,
      files: choice?.files ?? new Map(),
    });
    refresh();
  }
  useLayoutEffect(() => {
    if (reveal) updateRaw(true, reveal.index === undefined ? "raw" : "diff");
  }, [reveal]);

  const inputRec =
    step.input && typeof step.input === "object"
      ? (step.input as Record<string, unknown>)
      : undefined;
  const inputRole =
    typeof inputRec?.Role === "string"
      ? inputRec.Role
      : typeof inputRec?.name === "string"
        ? inputRec.name
        : typeof inputRec?.subagent_type === "string"
          ? inputRec.subagent_type
          : typeof inputRec?.agent_type === "string"
            ? inputRec.agent_type
            : undefined;
  const inputDescription =
    typeof inputRec?.description === "string"
      ? inputRec.description
      : typeof inputRec?.Prompt === "string"
        ? inputRec.Prompt
        : typeof inputRec?.prompt === "string"
          ? inputRec.prompt
          : typeof inputRec?.message === "string"
            ? inputRec.message
            : undefined;

  const title = task?.label || inputRole || step.summary || step.name;
  const isRuntimeRunning =
    task?.state === "running" && task.stateEvidence === "runtime";
  const isStepRunning = !task && step.status === "running" && !step.unavailable;
  const isActiveLive = isRuntimeRunning || isStepRunning;
  const durationMs = task ? computeTaskDurationMs(task, nowMs) : undefined;

  let statusLabel: string;
  let badgeTone: string;
  if (isRuntimeRunning) {
    statusLabel =
      durationMs !== undefined
        ? `Running · ${formatElapsedDuration(durationMs, { live: true })}`
        : "Running";
    badgeTone =
      "border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200";
  } else if (task?.state === "completed") {
    statusLabel =
      durationMs !== undefined
        ? `Completed · ${formatElapsedDuration(durationMs)}`
        : "Completed";
    badgeTone =
      "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200";
  } else if (task?.state === "failed" || (!task && step.status === "error")) {
    statusLabel =
      durationMs !== undefined
        ? `Failed · ${formatElapsedDuration(durationMs)}`
        : "Failed";
    badgeTone =
      "border-red-200 bg-red-50 text-red-700 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200";
  } else if (task?.state === "cancelled") {
    statusLabel =
      durationMs !== undefined
        ? `Stopped · ${formatElapsedDuration(durationMs)}`
        : "Stopped";
    badgeTone =
      "border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300";
  } else if (task?.state === "unknown") {
    statusLabel = "No completion recorded";
    badgeTone =
      "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200";
  } else if (isStepRunning) {
    statusLabel = "Running";
    badgeTone =
      "border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200";
  } else if (step.unavailable) {
    statusLabel = step.unavailable;
    badgeTone =
      "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200";
  } else if (superseded) {
    statusLabel = "Earlier run";
    badgeTone =
      "border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300";
  } else if (step.backgrounded || Boolean(step.task)) {
    statusLabel = "No completion recorded";
    badgeTone =
      "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-200";
  } else {
    statusLabel = "Completed";
    badgeTone =
      "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200";
  }

  const statParts: string[] = [];
  if (task?.usage?.toolCalls !== undefined) {
    statParts.push(
      `${task.usage.toolCalls} ${task.usage.toolCalls === 1 ? "tool" : "tools"}`,
    );
  }
  if (task?.usage?.tokens !== undefined) {
    statParts.push(`${formatCompactTokenCount(task.usage.tokens)} tokens`);
  }
  const description =
    inputDescription && inputDescription.trim() !== title.trim()
      ? inputDescription.trim()
      : undefined;
  const liveSnippet =
    task?.detail &&
    task.detail.trim() !== title.trim() &&
    task.detail.trim() !== description
      ? task.detail.trim()
      : undefined;
  const resultSummary = task?.resultSummary?.trim();
  const hasRawDetails =
    step.input !== undefined || !!step.output || step.exitCode !== undefined;
  const openableTaskId = task?.id ?? step.task?.taskId;
  const canOpenTranscript = Boolean(
    onOpenTaskTranscript &&
    openableTaskId &&
    (task?.capabilities.openTranscript || step.task?.openTranscript),
  );
  const handleOpenTranscript = () => {
    if (!onOpenTaskTranscript || !openableTaskId) return;
    onOpenTaskTranscript({
      taskId: openableTaskId,
      label: title,
      ...(liveSnippet || description
        ? { detail: liveSnippet ?? description }
        : {}),
      ...(task?.childSessionId
        ? { childSessionId: task.childSessionId }
        : step.task?.childSessionId
          ? { childSessionId: step.task.childSessionId }
          : {}),
      originCallId: task?.originCallId ?? step.callId,
    });
  };

  return (
    <div
      data-reading-step={workStepReadingKey(step)}
      data-reading-seq={step.seq}
      data-testid="subagent-step-card"
      data-task-id={task?.id}
      className="my-1 min-w-0 rounded-xl border border-slate-200/90 bg-slate-50/70 px-3 py-2 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900/55 dark:text-slate-300"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Bot
            aria-hidden="true"
            className={
              "size-3.5 shrink-0 " +
              (isActiveLive
                ? "text-indigo-600 dark:text-indigo-400"
                : task?.state === "failed" || (!task && step.status === "error")
                  ? "text-red-700 dark:text-red-300"
                  : "text-slate-500 dark:text-slate-400")
            }
            strokeWidth={1.75}
          />
          <ActivityText live={live || isActiveLive}>
            <span className="min-w-0 wrap-anywhere font-medium text-slate-900 dark:text-slate-100">
              {title}
            </span>
          </ActivityText>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {statParts.length > 0 && (
            <span className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
              {statParts.join(" · ")}
            </span>
          )}
          <span
            data-testid="subagent-status-badge"
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums ${badgeTone}`}
          >
            {statusLabel}
          </span>
        </div>
      </div>

      {description && (
        <p className="mt-1 line-clamp-2 wrap-anywhere text-slate-600 dark:text-slate-400">
          {description}
        </p>
      )}

      {liveSnippet && (
        <p
          data-testid="subagent-live-snippet"
          className="mt-1 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400"
        >
          {liveSnippet}
        </p>
      )}

      {(resultSummary || hasRawDetails || canOpenTranscript) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-3">
          {canOpenTranscript && (
            <button
              type="button"
              data-testid="subagent-open-transcript"
              onClick={handleOpenTranscript}
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-indigo-200/90 bg-white px-2 py-0.5 text-[11px] font-medium text-indigo-700 transition-colors hover:bg-indigo-50 pointer-fine:min-h-6 dark:border-indigo-500/35 dark:bg-slate-950/70 dark:text-indigo-300 dark:hover:bg-indigo-500/15"
            >
              <span>Open</span>
              <ArrowRight aria-hidden="true" className="size-3" />
            </button>
          )}
          {resultSummary && (
            <button
              type="button"
              aria-expanded={resultExpanded}
              aria-controls={resultId}
              onClick={({ currentTarget }) => {
                currentTarget.focus({ preventScroll: true });
                if (!resultExpanded) expandedGroups?.set(step.seq, true);
                updateResultOpen(!resultExpanded);
              }}
              className="inline-flex min-h-7 items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline pointer-fine:min-h-5 dark:text-indigo-300"
            >
              {resultExpanded ? (
                <ChevronDown aria-hidden="true" className="size-3" />
              ) : (
                <ChevronRight aria-hidden="true" className="size-3" />
              )}
              {resultExpanded ? "Hide result" : "Show result"}
            </button>
          )}
          {hasRawDetails && (
            <button
              type="button"
              aria-expanded={rawOpen}
              aria-controls={detailsId}
              onClick={({ currentTarget }) => {
                currentTarget.focus({ preventScroll: true });
                if (!rawOpen) expandedGroups?.set(step.seq, true);
                updateRaw(!rawOpen);
              }}
              className="inline-flex min-h-7 items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-800 pointer-fine:min-h-5 dark:text-slate-400 dark:hover:text-slate-200"
            >
              {rawOpen ? (
                <ChevronDown aria-hidden="true" className="size-3" />
              ) : (
                <ChevronRight aria-hidden="true" className="size-3" />
              )}
              Details
            </button>
          )}
        </div>
      )}

      {resultSummary && (
        <div
          id={resultId}
          hidden={!resultExpanded}
          data-testid="subagent-result-summary"
          className="podium-markdown mt-1.5 min-w-0 rounded-lg border border-slate-200/80 bg-white/80 px-2.5 py-2 text-xs text-slate-800 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-200"
        >
          {resultExpanded && (
            <MarkdownContent
              text={resultSummary}
              resolvedTheme={resolvedTheme}
            />
          )}
        </div>
      )}

      {hasRawDetails && (
        <div id={detailsId} hidden={!rawOpen} className="mt-1.5 min-w-0">
          {choice?.open && (
            <ToolStepDetails
              step={step}
              reveal={reveal}
              files={choice.files}
              viewMode={choice.mode ?? "raw"}
              setViewMode={(mode) => updateRaw(true, mode)}
            />
          )}
        </div>
      )}
    </div>
  );
}

function ToolStepRow({
  step,
  task,
  superseded,
  expandedGroups,
  live,
  single,
  reveal,
  tools,
  nowMs,
}: {
  step: PairedToolStep;
  task?: SessionTask;
  superseded?: boolean;
  expandedGroups?: GroupChoices;
  live: boolean;
  single: boolean;
  reveal?: EditLink;
  tools: ToolChoices;
  nowMs: number;
}) {
  const id = useId();
  const [, refresh] = useReducer((n) => n + 1, 0);
  const choice = tools.get(step.seq);
  const open = choice?.open ?? false;
  function update(open: boolean, mode = choice?.mode) {
    tools.set(step.seq, { open, mode, files: choice?.files ?? new Map() });
    refresh();
  }
  useLayoutEffect(() => {
    if (reveal) update(true, reveal.index === undefined ? "raw" : "diff");
  }, [reveal]);
  const fullTarget =
    step.input === undefined && step.summary
      ? toolTitle(step, task, nowMs, superseded).summary
      : undefined;
  const hasDetails =
    step.input !== undefined ||
    !!fullTarget ||
    !!step.output ||
    step.exitCode !== undefined;
  const gap = live && step.status === "done";
  const Chevron = open ? ChevronDown : ChevronRight;
  const label = (
    <>
      {gap && hasDetails ? (
        <>
          <ActivityText live>Working…</ActivityText>
          <span className="shrink-0 text-xs">1 {toolNouns[step.toolKind]}</span>
        </>
      ) : (
        <ToolLabel
          step={step}
          live={live && !gap}
          task={task}
          superseded={superseded}
          nowMs={nowMs}
        />
      )}
      {gap && !hasDetails && <ActivityText live>Working…</ActivityText>}
      {hasDetails && (
        <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
      )}
    </>
  );
  const rowClass =
    "podium-activity-label flex items-center gap-1.5" +
    (single && live ? "" : " podium-tool-row");
  return (
    <div
      data-reading-step={workStepReadingKey(step)}
      data-reading-seq={step.seq}
      data-task-id={task?.id}
      className="min-w-0"
    >
      {hasDetails ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          className={rowClass}
          onClick={({ currentTarget }) => {
            currentTarget.focus({ preventScroll: true });
            if (!open) expandedGroups?.set(step.seq, true);
            update(!open);
          }}
        >
          {label}
        </button>
      ) : (
        <div className={rowClass}>{label}</div>
      )}
      {hasDetails && (
        <div id={id} hidden={!open} className="min-w-0 px-1 pt-0.5 pb-1.5">
          {choice?.open && (
            <>
              {fullTarget && (
                <pre className="mb-1.5 font-mono text-xs leading-snug wrap-anywhere whitespace-pre-wrap">
                  {fullTarget}
                </pre>
              )}
              <ToolStepDetails
                step={step}
                reveal={reveal}
                files={choice.files}
                viewMode={choice.mode ?? "diff"}
                setViewMode={(mode) => update(true, mode)}
              />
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
  return "assistant:" + step.id;
}

interface ToolGroup {
  kind: "group";
  seq: number;
  calls: PairedToolStep[];
  subagentGroup?: boolean;
}

function groupTools(
  steps: WorkStep[],
  previous?: ReadonlySet<number>,
  taskLookup?: TaskLookup,
): (WorkStep | ToolGroup)[] {
  const start = steps.findIndex(
    (step) => step.kind === "tool" && step.agyBatch,
  );
  if (start > 0) {
    return [
      ...groupTools(steps.slice(0, start), previous, taskLookup),
      ...groupTools(steps.slice(start), previous, taskLookup),
    ];
  }
  if (start === 0) {
    const hasSubagentInBatch = steps.some(
      (step) =>
        step.kind === "tool" &&
        isSubagentStep(step, resolveStepTask(step, taskLookup)),
    );
    if (hasSubagentInBatch) {
      // Keep mixed Antigravity parallel batches (e.g. command + invoke_subagent
      // with anonymous batch results) ungrouped so anonymous results are not
      // miscounted under a subset of inputs (e.g. "1 tool call · 2 results").
      return steps;
    }
    const calls: PairedToolStep[] = [];
    const separate: WorkStep[] = [];
    for (const step of steps) {
      const task =
        step.kind === "tool" ? resolveStepTask(step, taskLookup) : undefined;
      const superseded =
        step.kind === "tool" ? isSupersededStep(step, taskLookup) : false;
      if (
        step.kind === "tool" &&
        (!previous || previous.has(step.seq) || step.orphan) &&
        step.status !== "error" &&
        task?.state !== "failed" &&
        !isSubagentStep(step, task) &&
        !isUnresolvedBackgroundTask(step, task, superseded) &&
        !(step.status === "done" && step.unavailable)
      )
        calls.push(step);
      else separate.push(step);
    }
    if (calls.length < 2 || calls[0].orphan) return steps;
    return [{ kind: "group", seq: steps[0].seq, calls }, ...separate];
  }
  const rows: (WorkStep | ToolGroup)[] = [];
  let calls: PairedToolStep[] = [];
  let subagents: PairedToolStep[] = [];
  const flushCalls = () => {
    if (calls.length > 1)
      rows.push({ kind: "group", seq: calls[0].seq, calls });
    else if (calls.length) rows.push(calls[0]);
    calls = [];
  };
  const flushSubagents = () => {
    if (subagents.length > 1)
      rows.push({
        kind: "group",
        seq: subagents[0].seq,
        calls: subagents,
        subagentGroup: true,
      });
    else if (subagents.length) rows.push(subagents[0]);
    subagents = [];
  };
  for (const step of steps) {
    if (step.kind === "tool" && step.startsGroup) {
      flushCalls();
      flushSubagents();
    }
    const task =
      step.kind === "tool" ? resolveStepTask(step, taskLookup) : undefined;
    const superseded =
      step.kind === "tool" ? isSupersededStep(step, taskLookup) : false;
    if (step.kind === "tool" && isSubagentStep(step, task)) {
      flushCalls();
      if (!previous || previous.has(step.seq)) {
        subagents.push(step);
      } else {
        flushSubagents();
        rows.push(step);
      }
      continue;
    }
    flushSubagents();
    if (
      step.kind === "tool" &&
      (!previous || previous.has(step.seq)) &&
      step.status !== "error" &&
      task?.state !== "failed" &&
      !step.unavailable &&
      !isUnresolvedBackgroundTask(step, task, superseded) &&
      !step.orphan
    ) {
      calls.push(step);
    } else {
      flushCalls();
      rows.push(step);
    }
  }
  flushCalls();
  flushSubagents();
  return rows;
}

const toolNouns: Record<ToolKind, string> = {
  command: "command",
  file_read: "file read",
  file_edit: "edit",
  search: "search",
  web: "web request",
  mcp: "MCP call",
  subagent: "subagent",
  other: "tool call",
};

function groupTitle(calls: PairedToolStep[]) {
  const counts = new Map<ToolKind, number>();
  for (const { toolKind } of calls)
    counts.set(toolKind, (counts.get(toolKind) ?? 0) + 1);
  if (counts.size === 1 && counts.has("command"))
    return "Ran " + calls.length + " commands";
  return Array.from(
    counts,
    ([kind, n]) =>
      n +
      " " +
      toolNouns[kind] +
      (n === 1 ? "" : kind === "search" ? "es" : "s"),
  ).join(", ");
}

function summarizeSubagentGroup(
  calls: PairedToolStep[],
  taskLookup: TaskLookup | undefined,
): { text: string; hasRunning: boolean } {
  let running = 0;
  let failed = 0;
  let unknown = 0;
  let stopped = 0;
  let completed = 0;
  for (const call of calls) {
    const task = resolveStepTask(call, taskLookup);
    if (task) {
      if (task.state === "running" && task.stateEvidence === "runtime") {
        running += 1;
      } else if (task.state === "failed") {
        failed += 1;
      } else if (task.state === "cancelled") {
        stopped += 1;
      } else if (task.state === "unknown") {
        unknown += 1;
      } else {
        completed += 1;
      }
    } else if (call.status === "running" && !call.unavailable) {
      running += 1;
    } else if (call.status === "error") {
      failed += 1;
    } else if (isSupersededStep(call, taskLookup)) {
      // Earlier superseded invocation whose taskId was reused: don't count as unverified or completed.
    } else if (call.unavailable || call.backgrounded || Boolean(call.task)) {
      unknown += 1;
    } else {
      completed += 1;
    }
  }
  const parts: string[] = [];
  if (running > 0) parts.push(`${running} running`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (unknown > 0) parts.push(`${unknown} unverified`);
  if (stopped > 0) parts.push(`${stopped} stopped`);
  if (parts.length === 0 && completed === calls.length) {
    parts.push("completed");
  }
  const suffix = parts.length > 0 ? ` · ${parts.join(", ")}` : "";
  return {
    text: `${calls.length} subagents${suffix}`,
    hasRunning: running > 0,
  };
}

function ToolGroupLabel({
  calls,
  open,
  liveTool,
  subagentGroup,
  taskLookup,
  nowMs,
}: {
  calls: PairedToolStep[];
  open: boolean;
  liveTool?: PairedToolStep;
  subagentGroup?: boolean;
  taskLookup?: TaskLookup;
  nowMs: number;
}) {
  if (subagentGroup) {
    const summary = summarizeSubagentGroup(calls, taskLookup);
    return (
      <>
        <Bot
          aria-hidden="true"
          className={
            "size-3.5 shrink-0 " +
            (summary.hasRunning ? "text-indigo-600 dark:text-indigo-400" : "")
          }
          strokeWidth={1.75}
        />
        <ActivityText live={summary.hasRunning && !open}>
          <span className="tabular-nums">{summary.text}</span>
        </ActivityText>
      </>
    );
  }
  if (calls[0].agyBatch) {
    const inputs = calls.filter((step) => !step.orphan).length;
    const results = calls.filter((step) => step.output !== undefined).length;
    return (
      <>
        <Layers
          aria-hidden="true"
          className="size-3.5 shrink-0"
          strokeWidth={1.75}
        />
        <span>
          {inputs} tool {inputs === 1 ? "call" : "calls"} · {results}{" "}
          {results === 1 ? "result" : "results"}
        </span>
      </>
    );
  }
  const pending = calls.filter((call) => call.status === "running");
  const live = !!liveTool && calls.includes(liveTool);
  const gap = live && !pending.length;
  const Icon = calls.every((call) => call.toolKind === calls[0].toolKind)
    ? (toolIcons[calls[0].toolKind] ?? Wrench)
    : Layers;
  if (gap || (!open && pending.length === 1)) {
    return (
      <>
        {gap ? (
          <ActivityText live>Working…</ActivityText>
        ) : (
          <ToolLabel
            step={pending[0]}
            live={live}
            task={resolveStepTask(pending[0], taskLookup)}
            superseded={isSupersededStep(pending[0], taskLookup)}
            nowMs={nowMs}
          />
        )}
        <span className="shrink-0 text-xs">{calls.length} calls</span>
      </>
    );
  }
  if (pending.length) {
    return (
      <>
        <Layers
          aria-hidden="true"
          className="size-3.5 shrink-0"
          strokeWidth={1.75}
        />
        <ActivityText live={live && !open}>
          {open
            ? calls.length + " tool calls"
            : "Running " + pending.length + " tools"}
        </ActivityText>
      </>
    );
  }
  return (
    <>
      <Icon
        aria-hidden="true"
        className="size-3.5 shrink-0"
        strokeWidth={1.75}
      />
      <span>{groupTitle(calls)}</span>
    </>
  );
}

function InlineActivity({
  block,
  expandedGroups,
  deferGrouping,
  liveTool,
  reveal,
  jumpCallSeq,
  rangeId,
  hidden,
  tools,
  taskLookup,
  resolvedTheme,
  nowMs,
  onOpenTaskTranscript,
}: {
  block: WorkLogBlock;
  expandedGroups?: GroupChoices;
  deferGrouping?: boolean;
  liveTool?: PairedToolStep;
  reveal?: EditLink;
  jumpCallSeq?: number;
  rangeId?: string;
  hidden?: boolean;
  tools?: ToolChoices;
  taskLookup?: TaskLookup;
  resolvedTheme: ResolvedTheme;
  nowMs: number;
  onOpenTaskTranscript?: (target: TaskTranscriptTarget) => void;
}) {
  const first = block.steps[0];
  const prefix = useId();
  const [localTools] = useState<ToolChoices>(() => new Map());
  const details = tools ?? localTools;
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [previous] = useState(() => new Set<number>());
  const focusedGroup = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const group = focusedGroup.current;
    if (!group || group.isConnected) return;
    focusedGroup.current = null;
    // An error or disconnect can replace a focused summary with individual rows.
    if (document.activeElement !== document.body) return;
    for (const id of group.getAttribute("aria-controls")?.split(" ") ?? []) {
      const button = document.getElementById(id)?.querySelector("button");
      if (!button) continue;
      button.focus({ preventScroll: true });
      break;
    }
  });
  const hasConsecutiveSubagents = useMemo(() => {
    let run = 0;
    for (const step of block.steps) {
      if (
        step.kind === "tool" &&
        isSubagentStep(step, resolveStepTask(step, taskLookup))
      ) {
        run += 1;
        if (run >= 2) return true;
      } else {
        run = 0;
      }
    }
    return false;
  }, [block.steps, taskLookup]);
  const [localSubagentGroups] = useState<GroupChoices>(() => new Map());
  const effectiveGroupChoices =
    expandedGroups ??
    (hasConsecutiveSubagents ? localSubagentGroups : undefined);
  useLayoutEffect(() => {
    if (reveal) effectiveGroupChoices?.set(reveal.seq, true);
  }, [effectiveGroupChoices, reveal]);
  useLayoutEffect(() => {
    if (jumpCallSeq !== undefined) {
      effectiveGroupChoices?.set(jumpCallSeq, true);
    }
  }, [effectiveGroupChoices, jumpCallSeq]);
  const rows = hidden
    ? []
    : effectiveGroupChoices
      ? groupTools(
          block.steps,
          deferGrouping ? previous : undefined,
          taskLookup,
        )
      : block.steps;
  // Reconnect may deliver a partial batch. Only keep groups already on screen.
  useLayoutEffect(() => {
    if (deferGrouping) return;
    previous.clear();
    for (const row of rows)
      if (row.kind === "group")
        for (const call of row.calls) previous.add(call.seq);
  });
  const rendered: ReactNode[] = [];
  const rowId = (step: PairedToolStep) => prefix + "-tool-" + step.seq;
  // Keep tool rows as keyed siblings so adding a second call or splitting a
  // group on late failure preserves the reader's focused detail and selection.
  for (const [i, row] of rows.entries()) {
    const space =
      i === 0
        ? ""
        : row.kind !== "commentary" && rows[i - 1].kind !== "commentary"
          ? ""
          : "mt-1.5";
    if (row.kind === "commentary") {
      rendered.push(
        <div key={row.seq} className={space}>
          <p
            data-reading-step={workStepReadingKey(row)}
            data-reading-seq={row.seq}
            className="px-1 whitespace-pre-wrap"
          >
            {row.text}
          </p>
        </div>,
      );
      continue;
    }
    const grouped =
      row.kind === "group" &&
      (expandedGroups !== undefined || row.subagentGroup === true);
    const calls = row.kind === "group" ? row.calls : [row];
    const open =
      !grouped ||
      calls.some(
        (call) =>
          call.seq === reveal?.seq ||
          call.seq === jumpCallSeq ||
          (effectiveGroupChoices?.get(call.seq) ??
            (details.get(call.seq)?.open || details.get(call.seq)?.resultOpen)),
      );
    if (grouped && effectiveGroupChoices) {
      const Chevron = open ? ChevronDown : ChevronRight;
      rendered.push(
        <button
          key={"group-" + row.seq}
          type="button"
          aria-expanded={open}
          aria-controls={calls.map(rowId).join(" ")}
          data-reading-step={"tools:" + calls[0].callId}
          data-reading-seq={row.seq}
          data-testid={row.subagentGroup ? "subagent-group-toggle" : undefined}
          onFocus={({ currentTarget }) => {
            focusedGroup.current = currentTarget;
          }}
          onBlur={() => {
            focusedGroup.current = null;
          }}
          className={"podium-activity-label flex items-center gap-1.5 " + space}
          onClick={({ currentTarget }) => {
            currentTarget.focus({ preventScroll: true });
            for (const call of calls)
              effectiveGroupChoices.set(call.seq, !open);
            refresh();
          }}
        >
          <ToolGroupLabel
            calls={calls}
            open={open}
            liveTool={liveTool}
            subagentGroup={row.subagentGroup}
            taskLookup={taskLookup}
            nowMs={nowMs}
          />
          <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
        </button>,
      );
    }
    for (const [j, step] of calls.entries()) {
      const stepTask = resolveStepTask(step, taskLookup);
      const stepSuperseded = isSupersededStep(step, taskLookup);
      const isSub = isSubagentStep(step, stepTask);
      const stepLive =
        liveTool === step && (!grouped || step.status === "running");
      const stepReveal = step.seq === reveal?.seq ? reveal : undefined;
      rendered.push(
        <div
          id={rowId(step)}
          key={step.seq}
          hidden={!open}
          className={
            grouped
              ? "ms-2.5 border-s border-neutral-200 ps-2 sm:ps-2.5 dark:border-neutral-800" +
                (j ? "" : " mt-0.5")
              : space
          }
        >
          {open &&
            (isSub ? (
              <SubagentStepCard
                step={step}
                task={stepTask}
                superseded={stepSuperseded}
                expandedGroups={effectiveGroupChoices}
                live={stepLive}
                reveal={stepReveal}
                tools={details}
                resolvedTheme={resolvedTheme}
                nowMs={nowMs}
                onOpenTaskTranscript={onOpenTaskTranscript}
              />
            ) : (
              <ToolStepRow
                step={step}
                task={stepTask}
                superseded={stepSuperseded}
                expandedGroups={effectiveGroupChoices}
                single={!grouped}
                live={stepLive}
                tools={details}
                reveal={stepReveal}
                nowMs={nowMs}
              />
            ))}
        </div>,
      );
    }
  }
  return (
    <div
      className={hidden ? "mb-0!" : "min-w-0"}
      data-reading-hidden={hidden ? "" : undefined}
      data-reading-key={
        hidden ? undefined : (block.readingKey ?? workStepReadingKey(first))
      }
      data-reading-seq={first.seq}
      data-reading-group={hidden ? undefined : ""}
    >
      <div
        id={rangeId}
        hidden={hidden}
        className="min-w-0 text-sm leading-snug wrap-anywhere text-slate-700 dark:text-slate-300"
      >
        {rendered}
      </div>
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
  const parsedDate = parseValidDate(ts);
  const timeLabel = parsedDate ? formatFullShortTimestamp(parsedDate) : "";
  const fullLocalTitle = parsedDate?.toLocaleString();

  return (
    <CopyAction
      text={text}
      label="Copy message"
      className={
        "-mb-4 h-11 gap-1 pointer-fine:h-8 " +
        (align === "right" ? "-me-2 flex-row-reverse" : "-ms-2 justify-start")
      }
    >
      {timeLabel && (
        <time
          dateTime={ts}
          title={fullLocalTitle}
          className="select-none text-xs tabular-nums text-slate-500 dark:text-slate-400"
        >
          {timeLabel}
        </time>
      )}
    </CopyAction>
  );
}

function CopyAction({
  text,
  label,
  className,
  compact = false,
  children,
}: {
  text: string;
  label: string;
  className: string;
  compact?: boolean;
  children?: ReactNode;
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

  const copyTitle =
    copyState === "copied"
      ? "Copied"
      : copyState === "failed"
        ? "Copy failed"
        : "Copy";

  return (
    <div
      className={
        className +
        " flex items-center motion-safe:transition-opacity " +
        (copyState !== "idle"
          ? "opacity-100"
          : "opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100")
      }
    >
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={label}
        title={copyTitle}
        className={
          "inline-flex items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200 " +
          (compact
            ? "size-8 focus-visible:-outline-offset-2 pointer-fine:size-6"
            : "size-11 pointer-fine:size-8")
        }
      >
        {copyState === "copied" ? (
          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
        ) : copyState === "failed" ? (
          <AlertCircle className="h-3.5 w-3.5 text-red-500 dark:text-red-400" />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>

      {children}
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
          className={`max-w-full rounded-2xl rounded-br-sm border bg-indigo-50/90 px-4 py-2.5 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-slate-900 dark:bg-indigo-500/20 dark:text-slate-100 ${
            pending
              ? "border-dashed border-indigo-400 dark:border-indigo-300/70"
              : "border-indigo-100 dark:border-indigo-400/20"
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
          <div className="-mb-4 h-11 pointer-fine:h-8" aria-hidden="true" />
        ) : (
          <MessageActionBar text={text} ts={ts} align="right" />
        )}
      </div>
    </div>
  );
}

export function TranscriptBlockView({
  block,
  expandedGroups,
  deferGrouping,
  liveTool,
  questionAction,
  questionPromptOverride,
  questionReadOnlyHint,
  latestQuestion,
  reveal,
  jumpCallSeq,
  loadedToolCallIds,
  loadedToolCallSeqs,
  noticeBackLinkCallId,
  now = new Date(),
  resolvedTheme = "light",
  isStreaming,
  rangeId,
  hidden,
  tools,
  taskSnapshot,
  taskLookup: providedTaskLookup,
  elapsedNowMs,
  onJumpToCall,
  onOpenTaskTranscript,
}: {
  block: TranscriptBlock;
  expandedGroups?: GroupChoices;
  deferGrouping?: boolean;
  liveTool?: PairedToolStep;
  rangeId?: string;
  hidden?: boolean;
  tools?: ToolChoices;
  questionAction?: QuestionAction;
  questionPromptOverride?: RecordedPrompt;
  questionReadOnlyHint?: string;
  latestQuestion?: boolean;
  reveal?: EditLink;
  jumpCallSeq?: number;
  loadedToolCallIds?: ReadonlySet<string>;
  loadedToolCallSeqs?: ReadonlyMap<string, number>;
  noticeBackLinkCallId?: string | null;
  now?: Date;
  resolvedTheme?: ResolvedTheme;
  isStreaming?: boolean;
  taskSnapshot?: SessionTaskSnapshot | null;
  taskLookup?: TaskLookup;
  elapsedNowMs?: number;
  onJumpToCall?: (callId: string) => void;
  onOpenTaskTranscript?: (target: TaskTranscriptTarget) => void;
}) {
  const localTaskLookup = useMemo(
    () => (providedTaskLookup ? undefined : buildTaskLookup(taskSnapshot)),
    [providedTaskLookup, taskSnapshot],
  );
  const taskLookup = providedTaskLookup ?? localTaskLookup;
  const hasRunningTaskInBlock = useMemo(() => {
    if (
      elapsedNowMs !== undefined ||
      block.kind !== "work_log" ||
      !taskLookup
    ) {
      return false;
    }
    return block.steps.some((step) => {
      if (step.kind !== "tool") return false;
      const task = resolveStepTask(step, taskLookup);
      return task?.state === "running" && task.stateEvidence === "runtime";
    });
  }, [elapsedNowMs, block, taskLookup]);
  const fallbackNowMs = useElapsedNow(hasRunningTaskInBlock);
  const effectiveNowMs = elapsedNowMs ?? fallbackNowMs;

  switch (block.kind) {
    case "turn_error": {
      const Icon = block.stopped ? CircleStop : AlertCircle;
      return (
        <div
          data-reading-key={block.readingKey ?? "error:" + block.id}
          data-reading-seq={block.seq}
          className="group px-1 py-0.5"
        >
          <p
            className={
              "flex items-start gap-2 text-sm leading-relaxed wrap-anywhere " +
              (block.stopped
                ? "text-slate-600 dark:text-slate-300"
                : "text-red-700 dark:text-red-300")
            }
          >
            <Icon aria-hidden="true" className="mt-1 size-4 shrink-0" />
            <span className="min-w-0">
              {!block.stopped && <span className="sr-only">Error: </span>}
              {block.text}
            </span>
          </p>
          <MessageActionBar text={block.text} ts={block.ts} align="left" />
        </div>
      );
    }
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
                className="select-none text-xs font-medium tabular-nums text-slate-500 dark:text-slate-400"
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
        </div>
      );
    }

    case "agent_notice": {
      const NoticeIcon =
        block.origin === "subagent"
          ? Bot
          : block.origin === "background_task"
            ? Terminal
            : Layers;
      const matchedTask =
        block.taskId && taskLookup
          ? (taskLookup.byId.get(block.taskId) ??
            taskLookup.byNativeId.get(block.taskId))
          : undefined;
      const snapshotCallId = matchedTask?.originCallId;
      const snapshotCallSeq = snapshotCallId
        ? loadedToolCallSeqs?.get(snapshotCallId)
        : undefined;
      // Prefer sequence-resolved preceding launch when provided (handles reused
      // shell/agent IDs cleanly); fall back to snapshot `originCallId` only when
      // it does not post-date this notice.
      const backLinkCallId =
        noticeBackLinkCallId !== undefined
          ? (noticeBackLinkCallId ?? undefined)
          : snapshotCallId &&
              (snapshotCallSeq === undefined || snapshotCallSeq < block.seq)
            ? snapshotCallId
            : undefined;
      const canJumpToCall =
        Boolean(backLinkCallId) &&
        Boolean(onJumpToCall) &&
        (!loadedToolCallIds || loadedToolCallIds.has(backLinkCallId!));
      return (
        <div
          data-reading-key={block.readingKey ?? "notice:" + block.id}
          data-reading-seq={block.seq}
          data-testid="agent-notice-row"
          className="px-1 py-1"
        >
          <div className="flex items-start gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-3 py-2 text-xs leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300">
            <NoticeIcon
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 text-slate-500 dark:text-slate-400"
            />
            <div className="min-w-0 flex-1">
              {block.label && (
                <p className="wrap-anywhere font-medium text-slate-700 dark:text-slate-200">
                  {block.label}
                </p>
              )}
              <p
                className={
                  block.label
                    ? "mt-0.5 wrap-anywhere text-slate-500 dark:text-slate-400"
                    : "wrap-anywhere font-medium text-slate-700 dark:text-slate-200"
                }
              >
                {block.text}
              </p>
            </div>
            {canJumpToCall && backLinkCallId && onJumpToCall && (
              <button
                type="button"
                data-testid="agent-notice-jump-to-call"
                onClick={() => onJumpToCall(backLinkCallId)}
                className="shrink-0 self-center rounded-md px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50 focus-visible:outline-2 dark:text-indigo-300 dark:hover:bg-indigo-500/15"
              >
                Jump to call
              </button>
            )}
          </div>
        </div>
      );
    }

    case "work_log":
      return (
        <InlineActivity
          block={block}
          expandedGroups={expandedGroups}
          deferGrouping={deferGrouping}
          liveTool={liveTool}
          rangeId={rangeId}
          hidden={hidden}
          tools={tools}
          reveal={reveal}
          jumpCallSeq={jumpCallSeq}
          taskLookup={taskLookup}
          resolvedTheme={resolvedTheme}
          nowMs={effectiveNowMs}
          onOpenTaskTranscript={onOpenTaskTranscript}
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
                  ? JSON.stringify([
                      block.id,
                      (questionPromptOverride ?? block.prompt).questions,
                    ])
                  : "recorded"
              }
              action={questionAction}
              prompt={questionPromptOverride ?? block.prompt}
              resolvedTheme={resolvedTheme}
              readOnlyHint={questionReadOnlyHint}
            />
          ) : (
            <div className="podium-markdown text-slate-900 dark:text-slate-100">
              <MarkdownContent
                text={block.text}
                visualizationMessageId={block.visualizationMessageId}
                resolvedTheme={resolvedTheme}
                isStreaming={isStreaming}
              />
            </div>
          )}
          <MessageActionBar
            text={questionPromptOverride?.text ?? block.text}
            ts={block.ts}
            align="left"
          />
        </div>
      );
  }
}
