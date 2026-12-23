import { ChevronDown, ChevronRight } from "lucide-react";
import {
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
} from "react";

import {
  type TranscriptBlock,
  type WorkLogBlock,
  workStepReadingKey,
} from "./TranscriptItem";
import {
  type TurnIndex,
  activityGroups,
  outcomeLabel,
} from "./turnPresentation";
import type { ReadingPosition } from "./useTranscriptScroll";

export type ToolChoices = Map<number, "raw" | "diff">;
interface Choices {
  generation?: string;
  open: Map<string, boolean>;
  tools: ToolChoices;
  displayed: Map<string, boolean>;
}
export type ActivityMemory = Map<string, Choices>;

export function useTurnActivity(
  sessionId: string | undefined,
  index: TurnIndex,
  blocks: TranscriptBlock[],
  memory: ActivityMemory | undefined,
  position: ReadingPosition | undefined,
  content: RefObject<HTMLDivElement | null>,
  pin: (row: HTMLElement) => void,
) {
  const prefix = useId();
  const [local] = useState<ActivityMemory>(() => new Map());
  const sessions = memory ?? local;
  const [, refresh] = useReducer((n) => n + 1, 0);
  const { generation, replayComplete, connected } = index.evidence;
  const choices = useMemo<Choices>(() => {
    const saved = sessionId && sessions.get(sessionId);
    if (saved && (!replayComplete || saved.generation === generation))
      return saved;
    return {
      generation,
      open: new Map(),
      tools: new Map(),
      displayed: new Map(),
    };
  }, [sessions, sessionId, generation, replayComplete]);
  useLayoutEffect(() => {
    if (sessionId && replayComplete) sessions.set(sessionId, choices);
  }, [sessionId, replayComplete, sessions, choices]);
  const groups = activityGroups(blocks, index, choices.displayed);
  const headers = new Map<TranscriptBlock, React.ReactNode>();
  const hidden = new Set<WorkLogBlock>();
  const rangeId = (block: WorkLogBlock) =>
    prefix + "-range-" + block.steps[0].seq;
  const protectedTurns: string[] = [];
  const displayed = new Map<string, boolean>();
  for (const { turn, first, ranges } of groups.values()) {
    const chosen = choices.open.get(turn.key);
    const inspecting =
      chosen === undefined &&
      ranges.some((b) =>
        b.steps.some(
          (s) =>
            position?.key === workStepReadingKey(s) || choices.tools.has(s.seq),
        ),
      );
    if (inspecting) protectedTurns.push(turn.key);
    if (
      (!connected || !replayComplete || turn.reconciling) &&
      chosen === undefined &&
      !choices.displayed.has(turn.key)
    )
      continue;
    const open =
      chosen ??
      (turn.reconciling
        ? choices.displayed.get(turn.key) === true
        : inspecting || !turn.completion);
    displayed.set(turn.key, open);
    const controls = ranges.map(rangeId);
    if (!open) {
      for (const b of ranges) hidden.add(b);
    }
    const Icon = open ? ChevronDown : ChevronRight;
    headers.set(
      first,
      <button
        type="button"
        aria-controls={controls.join(" ")}
        aria-expanded={open}
        data-reading-key={"activity:" + turn.opener.id}
        data-reading-seq={turn.opener.seq}
        className="flex min-h-11 w-full items-center gap-2 rounded px-1 text-left text-sm font-medium text-slate-600 tabular-nums hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-indigo-500 pointer-fine:min-h-8 dark:text-slate-400 dark:hover:text-slate-100"
        onClick={({ currentTarget }) => {
          currentTarget.focus({ preventScroll: true });
          pin(currentTarget);
          choices.open.set(turn.key, !open);
          refresh();
        }}
      >
        <Icon aria-hidden="true" className="size-4 shrink-0" />
        {outcomeLabel(
          turn.reconciling ? turn.notice?.completion : turn.completion,
          open,
        )}
        <span
          aria-hidden="true"
          className="ml-1 h-px grow bg-slate-200/80 dark:bg-slate-800"
        />
      </button>,
    );
  }
  useLayoutEffect(() => {
    choices.displayed = displayed;
    for (const key of protectedTurns) choices.open.set(key, true);
  });
  // Capture selection and keyboard inspection before a terminal update can remove the row.
  useLayoutEffect(() => {
    const root = content.current;
    if (!root) return;
    const protect = (node: Node | null) => {
      const row = (
        node instanceof Element ? node : node?.parentElement
      )?.closest<HTMLElement>("[data-reading-step]");
      if (!row || !root.contains(row)) return;
      const t = index.owners.get(Number(row.dataset.readingSeq));
      if (t) choices.open.set(t.key, true);
    };
    const focus = (event: FocusEvent) => protect(event.target as Node);
    const selection = () => {
      const s = document.getSelection();
      if (s && !s.isCollapsed) {
        protect(s.anchorNode);
        protect(s.focusNode);
      }
    };
    root.addEventListener("focusin", focus);
    document.addEventListener("selectionchange", selection);
    return () => {
      root.removeEventListener("focusin", focus);
      document.removeEventListener("selectionchange", selection);
    };
  }, [content, choices, index]);
  function reveal(seq: number) {
    const t = index.owners.get(seq);
    if (t) choices.open.set(t.key, true);
    refresh();
  }
  return { headers, hidden, rangeId, tools: choices.tools, reveal };
}
