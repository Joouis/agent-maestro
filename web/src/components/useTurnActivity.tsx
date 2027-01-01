import { ChevronDown, ChevronRight } from "lucide-react";
import {
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useState,
} from "react";

import type { DiffChoices } from "./DiffView";
import {
  type PairedToolStep,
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

export type ToolChoices = Map<
  number,
  {
    open: boolean;
    resultOpen?: boolean;
    mode?: "raw" | "diff";
    files: DiffChoices;
  }
>;
export type GroupChoices = Map<number, boolean>;
interface Choices {
  generation?: string;
  renderKey: string;
  open: Map<string, boolean>;
  tools: ToolChoices;
  review: Map<string, GroupChoices>;
  displayed: Map<string, boolean>;
}
export type ActivityMemory = Map<string, Choices>;

function restoreChoices(saved: Choices, pending: Choices): Choices {
  // Opening the tool during replay doesn't choose a view. Interacting with
  // a file does choose Diff, even if the reader never clicked the Diff tab.
  const tools = new Map(saved.tools);
  for (const [seq, choice] of pending.tools) {
    const prior = saved.tools.get(seq);
    const files = new Map(prior?.files);
    for (const [key, file] of choice.files)
      files.set(key, { ...files.get(key), ...file });
    tools.set(seq, {
      open: choice.open,
      ...(choice.resultOpen !== undefined || prior?.resultOpen !== undefined
        ? { resultOpen: choice.resultOpen ?? prior?.resultOpen }
        : {}),
      mode: choice.mode ?? (choice.files.size ? "diff" : prior?.mode),
      files,
    });
  }
  const review = new Map(saved.review);
  for (const [turn, calls] of pending.review) {
    const prior = review.get(turn);
    review.set(turn, prior ? new Map([...prior, ...calls]) : calls);
  }
  return {
    ...saved,
    renderKey: pending.renderKey,
    open: new Map([...saved.open, ...pending.open]),
    tools,
    review,
  };
}

export function useTurnActivity(
  sessionId: string | undefined,
  replayEpoch: number,
  index: TurnIndex,
  blocks: TranscriptBlock[],
  memory: ActivityMemory | undefined,
  position: ReadingPosition | undefined,
  content: RefObject<HTMLDivElement | null>,
  pin: (row: HTMLElement) => void,
  summaries?: ReadonlyMap<TranscriptBlock, unknown>,
) {
  const prefix = useId();
  const [local] = useState<ActivityMemory>(() => new Map());
  const sessions = memory ?? local;
  const [, refresh] = useReducer((n) => n + 1, 0);
  const { generation, replayComplete, connected } = index.evidence;
  // A first replay may expose rows before its generation marker. Keep those
  // local interactions separate from the last verified session snapshot.
  const replay = useMemo<{ current?: Choices }>(
    () => ({}),
    [sessionId, replayEpoch],
  );
  const identified = generation !== undefined || replayComplete;
  const choices = useMemo<Choices>(() => {
    const saved = sessionId ? sessions.get(sessionId) : undefined;
    const active = replay.current;
    const pending = active !== saved && active?.generation === undefined;
    if (identified && saved && saved.generation === generation)
      return active && pending ? restoreChoices(saved, active) : saved;
    if (active && (pending || active.generation === generation)) return active;
    return {
      generation,
      renderKey: JSON.stringify([sessionId, replayEpoch, generation]),
      open: new Map(),
      tools: new Map(),
      review: new Map(),
      displayed: new Map(),
    };
  }, [sessions, sessionId, generation, identified, replay, replayEpoch]);
  useLayoutEffect(() => {
    if (!sessionId) return;
    choices.generation = generation;
    replay.current = choices;
    if (replayComplete) sessions.set(sessionId, choices);
  }, [sessionId, replayComplete, sessions, choices, replay, generation]);
  const groups = activityGroups(blocks, index, choices.displayed);
  const headers = new Map<TranscriptBlock, React.ReactNode>();
  const hidden = new Set<WorkLogBlock>();
  const collapsed = new Map<TranscriptBlock, WorkLogBlock>();
  const review = new Map<WorkLogBlock, GroupChoices>();
  const liveGroups = new Map<string, GroupChoices>();
  const blockIndex = new Map(blocks.map((block, i) => [block, i]));
  let liveTool: PairedToolStep | undefined;
  if (index.current?.active || index.agent === "antigravity") {
    for (const block of blocks) {
      if (block.kind !== "work_log") continue;
      const first = block.steps[0];
      const owner = index.owners.get(first.seq);
      const batch = block.steps.some(
        (step) => step.kind === "tool" && step.agyBatch,
      );
      if (!owner || owner.uncertain) continue;
      // Agy can have a handoff and ordinary calls in the same log. Keep
      // their tool summaries when replay has no confirmed turn outcome.
      if (
        !batch &&
        (owner.reconciling ||
          (!owner.active &&
            !block.steps.some((step) => index.exposed.has(step.seq))) ||
          block.steps.every((step) => index.exposed.has(step.seq)))
      )
        continue;
      const expanded =
        liveGroups.get(owner.key) ??
        choices.review.get(owner.key) ??
        new Map<number, boolean>();
      liveGroups.set(owner.key, expanded);
      review.set(block, expanded);
      if (!owner.active) continue;
      if (batch) {
        liveTool = undefined;
        continue;
      }
      for (const step of block.steps) {
        if (
          step.kind !== "tool" ||
          step.backgrounded ||
          step.orphan ||
          step.unavailable
        )
          continue;
        if (step.status === "running" && owner.pending.has(step.seq))
          liveTool = step;
      }
    }
    // A result can arrive together with the call (notably Codex shell commands).
    // Reuse only the trailing non-passive tool row, never a range above newer prose.
    let lastIndex = blocks.length - 1;
    while (lastIndex >= 0) {
      const candidate = blocks[lastIndex];
      if (candidate.kind !== "agent_notice" || candidate.opensTurn) {
        break;
      }
      lastIndex -= 1;
    }
    const last = lastIndex >= 0 ? blocks[lastIndex] : undefined;
    if (
      index.current?.active &&
      !liveTool &&
      last?.kind === "work_log" &&
      review.has(last)
    ) {
      const tail = last.steps.at(-1);
      if (
        tail?.kind === "tool" &&
        tail.status === "done" &&
        !tail.unavailable &&
        !tail.orphan &&
        !tail.backgrounded
      )
        liveTool = tail;
    }
  }
  const rangeId = (block: WorkLogBlock) =>
    prefix + "-range-" + block.steps[0].seq;
  const protectedTurns: string[] = [];
  const displayed = new Map<string, boolean>();
  for (const { turn, first, ranges } of groups.values()) {
    const chosen = choices.open.get(turn.key);
    // The top edge of a folded log can carry the key of its hidden first
    // call even when the reader is between visible handoffs.
    const readingKey =
      position?.groupHeader && choices.displayed.get(turn.key) === false
        ? undefined
        : position?.key;
    const inspecting =
      chosen === undefined &&
      ranges.some((b) =>
        b.steps.some(
          (s) =>
            !index.exposed.has(s.seq) &&
            (readingKey === workStepReadingKey(s) ||
              (s.kind === "tool" && readingKey === "tools:" + s.callId) ||
              choices.tools.get(s.seq)?.open ||
              choices.tools.get(s.seq)?.resultOpen ||
              choices.review.get(turn.key)?.get(s.seq)),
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
      // A mixed log keeps its reading anchor even if its first tool folds.
      // The visible rows must stay mounted under the original React key.
      for (const b of ranges) {
        const steps = b.steps.filter(
          (step) =>
            index.exposed.has(step.seq) ||
            (step.kind === "tool" && step.agyBatch),
        );
        if (steps.length)
          collapsed.set(b, {
            ...b,
            steps,
            readingKey: workStepReadingKey(b.steps[0]),
          });
        else hidden.add(b);
      }
    } else {
      const expanded = liveGroups.get(turn.key) ?? choices.review.get(turn.key);
      if (expanded) for (const b of ranges) review.set(b, expanded);
    }
    const Icon = open ? ChevronDown : ChevronRight;
    const completion = turn.reconciling
      ? turn.notice?.completion
      : turn.completion;
    let continues = false;
    if (!open) {
      const start = blockIndex.get(first);
      if (start !== undefined) {
        for (let i = start; i < blocks.length; i++) {
          const next = blocks[i];
          if (next.kind === "agent_notice" && !next.opensTurn) {
            continue;
          }
          if (next.kind === "work_log" && hidden.has(next)) {
            if (summaries?.has(next)) {
              continues = true;
              break;
            }
            continue;
          }
          const seq = next.kind === "work_log" ? next.steps[0].seq : next.seq;
          continues =
            next.kind !== "user_message" &&
            !(next.kind === "agent_notice" && next.opensTurn) &&
            index.owners.get(seq) === turn;
          break;
        }
      }
    }
    headers.set(
      first,
      <button
        type="button"
        aria-controls={controls.join(" ")}
        aria-expanded={open}
        data-reading-key={"activity:" + turn.opener.id}
        data-reading-seq={turn.opener.seq}
        data-turn-continues={continues ? "" : undefined}
        className="podium-activity-label flex items-center gap-1 tabular-nums"
        onClick={({ currentTarget }) => {
          currentTarget.focus({ preventScroll: true });
          pin(currentTarget);
          choices.open.set(turn.key, !open);
          refresh();
        }}
      >
        {outcomeLabel(completion, open)}
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      </button>,
    );
  }
  useLayoutEffect(() => {
    choices.displayed = displayed;
    for (const [key, expanded] of liveGroups) choices.review.set(key, expanded);
    for (const [key, open] of displayed) {
      if (!open && !choices.review.has(key)) choices.review.set(key, new Map());
    }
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
      const seq = Number(row.dataset.readingSeq);
      // An unpaired result has no event owner. Preserve focus via its containing
      // work log without assigning the result to a call or a turn.
      const result = row.dataset.readingStep?.startsWith("result:");
      const anchor = result
        ? row.closest<HTMLElement>("[data-reading-group]")?.dataset.readingSeq
        : undefined;
      const t = index.owners.get(anchor ? Number(anchor) : seq);
      if (!t || (!result && index.exposed.has(seq))) return;
      if (result || row.dataset.readingStep?.startsWith("tool:")) {
        let group = choices.review.get(t.key);
        if (!group) choices.review.set(t.key, (group = new Map()));
        group.set(seq, true);
      }
      choices.open.set(t.key, true);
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
  return {
    renderKey: choices.renderKey,
    headers,
    hidden,
    collapsed,
    review,
    liveTool,
    rangeId,
    tools: choices.tools,
    reveal,
  };
}
