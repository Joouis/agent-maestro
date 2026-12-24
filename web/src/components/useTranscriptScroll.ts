import {
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { type TranscriptBlock, workStepReadingKey } from "./TranscriptItem";
import type { Prompt } from "./promptIndex";

const LOAD_EARLIER_DISTANCE_PX = 300;
const SCROLLBAR_HIDE_DELAY_MS = 600;

// A missing entry means follow the live end. A group shares its first step's key.
export interface ReadingPosition {
  readonly key: string;
  repeatedPrompt?: boolean;
  readonly groupHeader: boolean;
  readonly offset: number;
  seq: number;
  // The containing row can change when a reply moves into or out of a work log.
  row: { key: string; index: number };
}

// Inserting a page can remove a date divider above a prompt.
function readingRect(row: Element) {
  const body = row
    .querySelector("[data-reading-content]")
    ?.getBoundingClientRect();
  return body?.height ? body : row.getBoundingClientRect();
}

// Only the first visible block matters, even in very long transcripts.
function firstVisible(
  content: HTMLElement,
  top: number,
): ReadingPosition | undefined {
  const rows = content.children;
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  while (lo < rows.length && !rows[lo].hasAttribute("data-reading-key")) lo++;
  const row = rows[lo];
  const key = row?.getAttribute("data-reading-key");
  if (!key) return;
  // Anchor the step crossing the reading edge, so earlier tool output can grow.
  const group = row.hasAttribute("data-reading-group");
  const step = group
    ? Array.from(row.querySelectorAll("[data-reading-step]")).find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.top <= top && rect.bottom > top;
      })
    : undefined;
  const target = step ?? row;
  return {
    key: step?.getAttribute("data-reading-step") ?? key,
    groupHeader: group && !step,
    row: { key, index: lo },
    seq: Number(target.getAttribute("data-reading-seq")),
    offset: readingRect(target).top - top,
  };
}

function resolveReadingTarget(
  content: HTMLElement,
  position: ReadingPosition,
  replayComplete: boolean,
  rendered?: TranscriptBlock[],
) {
  const { key, groupHeader, row } = position;
  const firstTool = key.startsWith("tools:")
    ? "tool:" + key.slice(6)
    : undefined;
  const rows = content.children;
  const cached = rows[row.index];
  const matchesPrompt = (el: Element) =>
    !key.startsWith("user:") ||
    Number(el.getAttribute("data-reading-seq")) === position.seq;
  const sameRow =
    cached?.getAttribute("data-reading-key") === row.key &&
    matchesPrompt(cached);
  function findStep(container: Element) {
    if (groupHeader || !container.hasAttribute("data-reading-group")) return;
    const steps = Array.from(container.querySelectorAll("[data-reading-step]"));
    return (
      steps.find((el) => el.getAttribute("data-reading-step") === key) ??
      (firstTool
        ? steps.find((el) => el.getAttribute("data-reading-step") === firstTool)
        : undefined)
    );
  }

  let step = sameRow ? findStep(cached) : undefined;
  // On a new render the old group may still exist after the reply moved out.
  if (!sameRow || (rendered && row.key !== key && !step)) {
    if (!replayComplete) return;
    const elements = Array.from(rows);
    const indexOf = (id: string) =>
      elements.findIndex(
        (el) => el.getAttribute("data-reading-key") === id && matchesPrompt(el),
      );
    let index = indexOf(key);
    if (index < 0 && !position.repeatedPrompt && key.startsWith("user:")) {
      // A replay can renumber a unique message. Repeated IDs need exact sequences.
      const matches = elements.filter(
        (el) => el.getAttribute("data-reading-key") === key,
      );
      if (matches.length === 1) index = elements.indexOf(matches[0]);
    }
    if (index < 0 && rendered) {
      // A prepend or reclassification may have changed the containing row.
      const group = rendered.find(
        (b) =>
          b.kind === "work_log" &&
          b.steps.some((s) => workStepReadingKey(s) === (firstTool ?? key)),
      );
      if (group?.kind === "work_log")
        index = indexOf(workStepReadingKey(group.steps[0]));
    }
    if (index >= 0) {
      row.index = index;
      row.key = rows[index].getAttribute("data-reading-key")!;
      step = findStep(rows[index]);
    } else if (!sameRow) return;
  }
  const element = step ?? rows[row.index];
  const collapsed = !groupHeader && element.hasAttribute("data-reading-group");
  return { element, offset: collapsed ? 0 : position.offset };
}

interface ScrollOptions {
  sessionId?: string;
  positions?: Map<string, ReadingPosition>;
  previewCovering?: boolean;
  replayComplete: boolean;
  onNearTop?: () => void;
  blocks: TranscriptBlock[];
  bottomDockHeight: number;
  hasHistoryButton: boolean;
}

export function useTranscriptScroll({
  sessionId,
  positions,
  previewCovering,
  replayComplete,
  onNearTop,
  blocks,
  bottomDockHeight,
  hasHistoryButton,
}: ScrollOptions) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const localPositions = useRef(new Map<string, ReadingPosition>());
  const memory = positions ?? localPositions.current;
  const lastTop = useRef(0);
  const hideScrollbar = useRef<number | undefined>(undefined);
  const [showJumpButton, setShowJumpButton] = useState(false);

  const jumpToLatest = useCallback(() => {
    const view = scrollRef.current;
    if (!view || !sessionId) return;
    memory.delete(sessionId);
    const end = Math.max(0, view.scrollHeight - view.clientHeight);
    if (view.scrollTop !== end) view.scrollTop = end;
    lastTop.current = view.scrollTop;
    setShowJumpButton(false);
  }, [memory, sessionId]);

  const repeated = useMemo(() => {
    const seen = new Set<string>(),
      duplicates = new Set<string>();
    for (const block of blocks)
      if (block.kind === "user_message") {
        const key = "user:" + block.id;
        if (seen.has(key)) duplicates.add(key);
        seen.add(key);
      }
    return duplicates;
  }, [blocks]);
  const rememberPosition = useCallback(() => {
    const view = scrollRef.current;
    const content = contentRef.current;
    if (!view || !content || !sessionId) return;
    const position = firstVisible(content, view.getBoundingClientRect().top);
    if (position) {
      position.repeatedPrompt = repeated.has(position.key);
      memory.set(sessionId, position);
    }
  }, [memory, sessionId, repeated]);

  // A replay changes the rows, but only closing the preview should release its anchor.
  const capturePreviewPosition = useEffectEvent(rememberPosition);
  useLayoutEffect(() => {
    const view = scrollRef.current;
    if (!view || !previewCovering || !sessionId || memory.has(sessionId))
      return;
    capturePreviewPosition();
    const anchor = memory.get(sessionId);
    return () => {
      // Resume live following when the reader is still at the end.
      if (
        memory.get(sessionId) === anchor &&
        view.scrollHeight - view.clientHeight - view.scrollTop <= 2
      ) {
        memory.delete(sessionId);
      }
    };
  }, [previewCovering, sessionId, memory]);

  // Commit the target before the browser dispatches the programmatic scroll.
  // Even a jump clamped to the bottom is an explicit reading position.
  const jumpToElement = useCallback(
    (target: HTMLElement) => {
      const view = scrollRef.current,
        content = contentRef.current;
      const row = target.closest<HTMLElement>("[data-reading-key]");
      if (
        !view ||
        !content ||
        !sessionId ||
        !row ||
        row.parentElement !== content
      )
        return;
      const step = target.closest<HTMLElement>("[data-reading-step]");
      const element = step ?? row;
      const rect = readingRect(element);
      const top =
        target === row ? rect.top : target.getBoundingClientRect().top;
      memory.set(sessionId, {
        key: step?.dataset.readingStep ?? row.dataset.readingKey!,
        row: {
          key: row.dataset.readingKey!,
          index: Array.from(content.children).indexOf(row),
        },
        seq: Number(element.dataset.readingSeq),
        repeatedPrompt: repeated.has(row.dataset.readingKey!),
        groupHeader: !step && row.hasAttribute("data-reading-group"),
        offset: rect.top - top,
      });
      view.scrollTop += top - view.getBoundingClientRect().top;
      lastTop.current = view.scrollTop;
      setShowJumpButton(true);
    },
    [memory, sessionId, repeated],
  );
  const jumpToPrompt = (prompt: Prompt) => {
    const element = contentRef.current?.querySelector<HTMLElement>(
      `[data-reading-key^="user:"][data-reading-seq="${prompt.seq}"]`,
    );
    if (element?.dataset.readingKey === "user:" + prompt.id)
      jumpToElement(element);
  };
  const currentPrompt = () => {
    const view = scrollRef.current,
      content = contentRef.current;
    if (!sessionId || !view || !content) return;
    const position = memory.get(sessionId);
    if (!position) return;
    if (position.key.startsWith("user:") && position.offset === 0)
      return position.seq;
    const top = view.getBoundingClientRect().top;
    const prompts = content.querySelectorAll<HTMLElement>(
      '[data-reading-key^="user:"]',
    );
    let lo = 0,
      hi = prompts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (readingRect(prompts[mid]).top <= top + 1) lo = mid + 1;
      else hi = mid;
    }
    return (
      Number(prompts[Math.max(0, lo - 1)]?.dataset.readingSeq) || undefined
    );
  };
  const onScroll = useCallback(() => {
    const view = scrollRef.current;
    const content = contentRef.current;
    if (!view || !content || !sessionId) return;
    // A programmatic scroll event can arrive after the next history batch.
    // Compare the actual offset, not the distance to the newly extended bottom.
    const end = Math.max(0, view.scrollHeight - view.clientHeight);
    const top = Math.max(0, Math.min(view.scrollTop, end));
    if (Math.abs(top - lastTop.current) < 1) return;
    // Shrinking content can clamp the viewport before ResizeObserver runs.
    const movingUp = top < lastTop.current;
    const clamped = lastTop.current > end && top === end;
    lastTop.current = top;
    if (clamped) return;
    // Only reader movement reaches here. Keep scroll feedback out of React renders.
    view.toggleAttribute("data-scrolling", true);
    window.clearTimeout(hideScrollbar.current);
    hideScrollbar.current = window.setTimeout(() => {
      view.removeAttribute("data-scrolling");
    }, SCROLLBAR_HIDE_DELAY_MS);

    if (end - top <= 2) {
      memory.delete(sessionId);
      setShowJumpButton(false);
      return;
    }
    rememberPosition();
    setShowJumpButton(true);
    if (movingUp && top <= LOAD_EARLIER_DISTANCE_PX) onNearTop?.();
  }, [memory, sessionId, rememberPosition, onNearTop]);

  const align = useCallback(
    (rendered?: TranscriptBlock[]) => {
      const view = scrollRef.current;
      const content = contentRef.current;
      if (!view || !content || !sessionId || !view.clientHeight) return;
      const end = Math.max(0, view.scrollHeight - view.clientHeight);
      // Respect wheel/touch movement even if its scroll event is still pending.
      if (view.scrollTop !== lastTop.current) onScroll();
      const position = memory.get(sessionId);
      if (position && repeated.has(position.key))
        position.repeatedPrompt = true;
      if (!position) {
        jumpToLatest();
        return;
      }
      const target = resolveReadingTarget(
        content,
        position,
        replayComplete,
        rendered,
      );
      if (!target) {
        if (replayComplete) jumpToLatest();
        else lastTop.current = view.scrollTop;
        return;
      }
      position.seq = Number(target.element.getAttribute("data-reading-seq"));
      const rect = readingRect(target.element);
      const offset = -target.offset >= rect.height ? 0 : target.offset;
      const delta = rect.top - view.getBoundingClientRect().top - offset;
      if (Math.abs(delta) >= 1) view.scrollTop += delta;
      lastTop.current = view.scrollTop;
      setShowJumpButton(
        end - view.scrollTop > 2 ||
          (position.offset === 0 && position.key.startsWith("user:")),
      );
    },
    [sessionId, memory, onScroll, jumpToLatest, replayComplete, repeated],
  );

  useLayoutEffect(() => {
    lastTop.current = 0;
    setShowJumpButton(false);
    return () => window.clearTimeout(hideScrollbar.current);
  }, [sessionId]);

  useLayoutEffect(
    () => align(blocks),
    [align, blocks, bottomDockHeight, hasHistoryButton],
  );

  useLayoutEffect(() => {
    const view = scrollRef.current;
    const content = contentRef.current;
    if (!view || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => align());
    observer.observe(view);
    observer.observe(content);
    return () => observer.disconnect();
  }, [align]);

  const pin = (button: HTMLElement) => {
    const view = scrollRef.current,
      content = contentRef.current;
    if (!sessionId || !view || !content) return;
    const row = button.closest<HTMLElement>("[data-reading-key]");
    if (!row || row.parentElement !== content) return;
    const key = row.dataset.readingKey!;
    memory.set(sessionId, {
      key: button.dataset.readingStep ?? key,
      seq: Number(button.dataset.readingSeq),
      groupHeader: false,
      offset:
        button.getBoundingClientRect().top - view.getBoundingClientRect().top,
      row: { key, index: Array.from(content.children).indexOf(row) },
    });
  };
  return {
    pin,
    position: sessionId ? memory.get(sessionId) : undefined,
    scrollRef,
    contentRef,
    onScroll,
    showJumpButton,
    jumpToLatest,
    rememberPosition,
    jumpToElement,
    jumpToPrompt,
    currentPrompt,
  };
}
