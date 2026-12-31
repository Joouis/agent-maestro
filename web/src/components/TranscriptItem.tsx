import {
  AlertCircle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleStop,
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
  SessionTaskState,
  ToolKind,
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

  const ensureWorkLog = (seq: number, turnId?: string): WorkLogBlock => {
    const first = currentWorkLog?.steps[0]?.seq;
    const last = currentWorkLog?.steps.at(-1);
    const batch = batches?.get(seq);
    const prior = last && batches?.get(last.seq);
    // The second call or an anonymous result can reveal a batch after its
    // first input has mounted. Split the summary without moving that input.
    const splitBatch =
      prior !== batch &&
      (prior !== undefined || last?.kind !== "tool" || exposed.has(last.seq));
    if (
      !currentWorkLog ||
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
          (!batch?.parallel && exposed.has(first) !== exposed.has(seq))))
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
          };
          existingLoc.log.steps[existingLoc.stepIndex] = updated;
          break;
        }
        const log = ensureWorkLog(event.seq, event.turnId);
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
function toolTitle(step: PairedToolStep) {
  if (step.agyBatch && step.orphan)
    return { verb: "Unpaired result", summary: step.callId.split("-").at(-1)! };
  const status =
    step.agyBatch && step.status === "running" ? "Input" : step.unavailable;
  const verb = step.backgrounded
    ? "Started in background"
    : (status ??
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

function ToolLabel({ step, live }: { step: PairedToolStep; live: boolean }) {
  const { verb, summary } = toolTitle(step);
  const failed = step.status === "error";
  const Icon = failed ? AlertCircle : (toolIcons[step.toolKind] ?? Wrench);
  return (
    <>
      <Icon
        aria-hidden="true"
        className={
          failed
            ? "size-3.5 shrink-0 text-red-700 dark:text-red-300"
            : "size-3.5 shrink-0"
        }
        strokeWidth={1.75}
      />
      <ActivityText live={live}>
        <span className="shrink-0 whitespace-nowrap">{verb}</span>
        <bdi className="min-w-0 truncate font-mono text-podium-detail">
          {summary}
        </bdi>
      </ActivityText>
    </>
  );
}

function ToolStepRow({
  step,
  expandedGroups,
  live,
  single,
  reveal,
  tools,
}: {
  step: PairedToolStep;
  expandedGroups?: GroupChoices;
  live: boolean;
  single: boolean;
  reveal?: EditLink;
  tools: ToolChoices;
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
      ? toolTitle(step).summary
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
        <ToolLabel step={step} live={live && !gap} />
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
}

function groupTools(
  steps: WorkStep[],
  previous?: ReadonlySet<number>,
): (WorkStep | ToolGroup)[] {
  const start = steps.findIndex(
    (step) => step.kind === "tool" && step.agyBatch,
  );
  if (start > 0) {
    return [
      ...groupTools(steps.slice(0, start), previous),
      ...groupTools(steps.slice(start), previous),
    ];
  }
  if (start === 0) {
    const calls: PairedToolStep[] = [];
    const separate: WorkStep[] = [];
    for (const step of steps) {
      if (
        step.kind === "tool" &&
        (!previous || previous.has(step.seq) || step.orphan) &&
        step.status !== "error" &&
        !step.backgrounded &&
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
  const flush = () => {
    if (calls.length > 1)
      rows.push({ kind: "group", seq: calls[0].seq, calls });
    else if (calls.length) rows.push(calls[0]);
    calls = [];
  };
  for (const step of steps) {
    if (step.kind === "tool" && step.startsGroup) flush();
    if (
      step.kind === "tool" &&
      (!previous || previous.has(step.seq)) &&
      step.status !== "error" &&
      !step.unavailable &&
      !step.backgrounded &&
      !step.orphan
    ) {
      calls.push(step);
    } else {
      flush();
      rows.push(step);
    }
  }
  flush();
  return rows;
}

const toolNouns: Record<ToolKind, string> = {
  command: "command",
  file_read: "file read",
  file_edit: "edit",
  search: "search",
  web: "web request",
  mcp: "MCP call",
  subagent: "delegation",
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

function ToolGroupLabel({
  calls,
  open,
  liveTool,
}: {
  calls: PairedToolStep[];
  open: boolean;
  liveTool?: PairedToolStep;
}) {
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
          <ToolLabel step={pending[0]} live={live} />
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
  rangeId,
  hidden,
  tools,
}: {
  block: WorkLogBlock;
  expandedGroups?: GroupChoices;
  deferGrouping?: boolean;
  liveTool?: PairedToolStep;
  reveal?: EditLink;
  rangeId?: string;
  hidden?: boolean;
  tools?: ToolChoices;
}) {
  const first = block.steps[0];
  const prefix = useId();
  const [localTools] = useState<ToolChoices>(() => new Map());
  const details = tools ?? localTools;
  const [, refresh] = useReducer((n) => n + 1, 0);
  useLayoutEffect(() => {
    if (reveal) expandedGroups?.set(reveal.seq, true);
  }, [expandedGroups, reveal]);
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
  const rows = hidden
    ? []
    : expandedGroups
      ? groupTools(block.steps, deferGrouping ? previous : undefined)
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
    const grouped = row.kind === "group";
    const calls = grouped ? row.calls : [row];
    const open =
      !grouped ||
      calls.some(
        (call) =>
          call.seq === reveal?.seq ||
          (expandedGroups?.get(call.seq) ?? details.get(call.seq)?.open),
      );
    if (grouped && expandedGroups) {
      const Chevron = open ? ChevronDown : ChevronRight;
      rendered.push(
        <button
          key={"group-" + row.seq}
          type="button"
          aria-expanded={open}
          aria-controls={calls.map(rowId).join(" ")}
          data-reading-step={"tools:" + calls[0].callId}
          data-reading-seq={row.seq}
          onFocus={({ currentTarget }) => {
            focusedGroup.current = currentTarget;
          }}
          onBlur={() => {
            focusedGroup.current = null;
          }}
          className={"podium-activity-label flex items-center gap-1.5 " + space}
          onClick={({ currentTarget }) => {
            currentTarget.focus({ preventScroll: true });
            for (const call of calls) expandedGroups.set(call.seq, !open);
            refresh();
          }}
        >
          <ToolGroupLabel calls={calls} open={open} liveTool={liveTool} />
          <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
        </button>,
      );
    }
    for (const [j, step] of calls.entries()) {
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
          {open && (
            <ToolStepRow
              step={step}
              expandedGroups={expandedGroups}
              single={!grouped}
              live={
                liveTool === step && (!grouped || step.status === "running")
              }
              tools={details}
              reveal={step.seq === reveal?.seq ? reveal : undefined}
            />
          )}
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
  now = new Date(),
  resolvedTheme = "light",
  isStreaming,
  rangeId,
  hidden,
  tools,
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
  now?: Date;
  resolvedTheme?: ResolvedTheme;
  isStreaming?: boolean;
}) {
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
