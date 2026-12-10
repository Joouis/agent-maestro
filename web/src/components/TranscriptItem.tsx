import {
  AlertCircle,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FilePenLine,
  FileText,
  Globe,
  Loader2,
  MessageSquareText,
  Plug,
  Search,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

import type { ToolKind, UnifiedEvent } from "../types";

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

export type TranscriptBlock =
  | { kind: "user_message"; seq: number; id: string; text: string }
  | { kind: "assistant_final"; seq: number; id: string; text: string }
  | WorkLogBlock;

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
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  const toolByCallId = new Map<string, PairedToolStep>();
  let currentWorkLog: WorkLogBlock | null = null;

  const ensureWorkLog = (seq: number, turnId?: string): WorkLogBlock => {
    if (!currentWorkLog) {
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

  // Pre-scan to detect untagged assistant_text that precedes another tool_call
  // in the same turn (before the next user_message or turn completion).
  const untaggedCommentarySeqs = new Set<number>();
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.type !== "assistant_text" || ev.phase !== undefined) {
      continue;
    }
    for (let j = i + 1; j < events.length; j++) {
      const next = events[j];
      if (next.type === "user_message") {
        break;
      }
      if (next.turnId && ev.turnId && next.turnId !== ev.turnId) {
        break;
      }
      if (next.type === "tool_call" || next.type === "assistant_thinking") {
        untaggedCommentarySeqs.add(ev.seq);
        break;
      }
    }
  }

  for (const event of events) {
    switch (event.type) {
      case "turn_status": {
        if (event.status === "idle") {
          closeWorkLog();
        }
        break;
      }

      case "user_message": {
        closeWorkLog();
        blocks.push({
          kind: "user_message",
          seq: event.seq,
          id: event.id,
          text: event.text,
        });
        break;
      }

      case "assistant_thinking": {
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
        const existing = toolByCallId.get(event.callId);
        if (existing) {
          existing.status = event.status;
          existing.toolKind = event.kind ?? existing.toolKind;
          if (event.summary) {
            existing.summary = event.summary;
          }
          if (event.input !== undefined) {
            existing.input = event.input;
          }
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
        toolByCallId.set(event.callId, step);
        log.steps.push(step);
        break;
      }

      case "tool_result": {
        const existing = toolByCallId.get(event.callId);
        if (existing) {
          existing.output = event.output;
          existing.exitCode = event.exitCode;
          existing.isError = event.isError;
          existing.status = event.isError ? "error" : "done";
        } else {
          const log = ensureWorkLog(event.seq, event.turnId);
          const orphan: PairedToolStep = {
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
          toolByCallId.set(event.callId, orphan);
          log.steps.push(orphan);
        }
        break;
      }

      case "assistant_text": {
        const isCommentary =
          event.phase === "commentary" || untaggedCommentarySeqs.has(event.seq);
        if (isCommentary) {
          const log = ensureWorkLog(event.seq, event.turnId);
          log.steps.push({
            kind: "commentary",
            seq: event.seq,
            ts: event.ts,
            id: event.id,
            text: event.text,
          });
        } else {
          closeWorkLog();
          blocks.push({
            kind: "assistant_final",
            seq: event.seq,
            id: event.id,
            text: event.text,
          });
        }
        break;
      }
    }
  }

  // Mark the trailing work log active if the session is still running or has a running tool call.
  const lastBlock = blocks[blocks.length - 1];
  if (lastBlock && lastBlock.kind === "work_log") {
    const hasRunningStep = lastBlock.steps.some(
      (s) => s.kind === "tool" && s.status === "running",
    );
    lastBlock.isActive = sessionRunning || hasRunningStep;
  }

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

function ToolStepRow({ step }: { step: PairedToolStep }) {
  const [open, setOpen] = useState(false);
  const meta = TOOL_KIND_META[step.toolKind] ?? TOOL_KIND_META.other;
  const Icon = meta.icon;
  const summary = summarizeToolInput(step);
  const hasDetails =
    step.input !== undefined ||
    (step.output !== undefined && step.output !== "");

  return (
    <div className="rounded-lg border border-slate-200/80 bg-white dark:border-slate-800 dark:bg-slate-900/90">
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

      {open && hasDetails && (
        <div className="space-y-2 border-t border-slate-200/80 px-2.5 py-2 dark:border-slate-800">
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
        </div>
      )}
    </div>
  );
}

function ThinkingStepRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);

  return (
    <div className="rounded-lg border border-slate-200/75 bg-slate-50/70 dark:border-slate-800 dark:bg-slate-950/50">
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
        <div className="border-t border-slate-200/75 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-slate-600 dark:border-slate-800 dark:text-slate-300">
          {text}
        </div>
      )}
    </div>
  );
}

function CommentaryStepRow({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2 px-1 py-0.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
      <MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-60" />
      <p className="min-w-0 flex-1 whitespace-pre-wrap">{text}</p>
    </div>
  );
}

function WorkLogCard({ block }: { block: WorkLogBlock }) {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const isOpen = userToggled ?? block.isActive;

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
    <div className="rounded-xl border border-slate-200/85 bg-slate-100/55 dark:border-slate-800/90 dark:bg-slate-900/45">
      <button
        type="button"
        onClick={() => setUserToggled(!isOpen)}
        aria-expanded={isOpen}
        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-xs transition hover:bg-slate-100/90 dark:hover:bg-slate-800/50"
      >
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
        )}

        {block.isActive ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-500" />
        ) : hasErrors ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
        ) : (
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
        )}

        <span className="shrink-0 font-medium text-slate-700 dark:text-slate-200">
          {block.isActive ? "Working" : "Worked"} · {summary}
        </span>

        {!isOpen && latestPreview && (
          <span className="hidden min-w-0 flex-1 truncate font-mono text-[11px] text-slate-400 sm:inline">
            — {latestPreview}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="space-y-1.5 border-t border-slate-200/80 px-2.5 py-2 dark:border-slate-800">
          {block.steps.map((step) => {
            if (step.kind === "tool") {
              return (
                <ToolStepRow
                  key={`tool-${step.callId}-${step.seq}`}
                  step={step}
                />
              );
            }
            if (step.kind === "thinking") {
              return (
                <ThinkingStepRow
                  key={`think-${step.id}-${step.seq}`}
                  text={step.text}
                />
              );
            }
            return (
              <CommentaryStepRow
                key={`note-${step.id}-${step.seq}`}
                text={step.text}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export function TranscriptBlockView({ block }: { block: TranscriptBlock }) {
  switch (block.kind) {
    case "user_message":
      return (
        <div className="flex justify-end">
          <div className="max-w-[88%] rounded-2xl rounded-br-sm border border-indigo-200/80 bg-indigo-50/90 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-slate-900 shadow-2xs md:max-w-[78%] dark:border-indigo-400/25 dark:bg-indigo-500/20 dark:text-slate-100">
            {block.text}
          </div>
        </div>
      );

    case "work_log":
      return <WorkLogCard block={block} />;

    case "assistant_final":
      return (
        <div className="px-1 py-0.5">
          <div className="podium-markdown text-slate-800 dark:text-slate-100">
            <Markdown remarkPlugins={[remarkGfm]}>{block.text}</Markdown>
          </div>
        </div>
      );
  }
}
