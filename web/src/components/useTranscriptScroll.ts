import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { type TranscriptBlock, workStepReadingKey } from "./TranscriptItem";

const LOAD_EARLIER_DISTANCE_PX = 300;

// A missing entry means follow the live end. A group shares its first step's key.
export interface ReadingPosition {
  readonly key: string;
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
  const rows = content.children;
  const cached = rows[row.index];
  const sameRow = cached?.getAttribute("data-reading-key") === row.key;
  function findStep(container: Element) {
    if (groupHeader || !container.hasAttribute("data-reading-group")) return;
    return Array.from(container.querySelectorAll("[data-reading-step]")).find(
      (el) => el.getAttribute("data-reading-step") === key,
    );
  }

  let step = sameRow ? findStep(cached) : undefined;
  // On a new render the old group may still exist after the reply moved out.
  if (!sameRow || (rendered && row.key !== key && !step)) {
    if (!replayComplete) return;
    const elements = Array.from(rows);
    const indexOf = (id: string) =>
      elements.findIndex((el) => el.getAttribute("data-reading-key") === id);
    let index = indexOf(key);
    if (index < 0 && rendered) {
      // Collapsed groups have no step elements in the DOM.
      const group = rendered.find(
        (b) =>
          b.kind === "work_log" &&
          b.steps.some((s) => workStepReadingKey(s) === key),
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
  replayComplete: boolean;
  onNearTop?: () => void;
  blocks: TranscriptBlock[];
  bottomDockHeight: number;
  hasHistoryButton: boolean;
}

export function useTranscriptScroll({
  sessionId,
  positions,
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

  const rememberPosition = useCallback(() => {
    const view = scrollRef.current;
    const content = contentRef.current;
    if (!view || !content || !sessionId) return;
    const position = firstVisible(content, view.getBoundingClientRect().top);
    if (position) memory.set(sessionId, position);
  }, [memory, sessionId]);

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
      setShowJumpButton(end - view.scrollTop > 2);
    },
    [sessionId, memory, onScroll, jumpToLatest, replayComplete],
  );

  useLayoutEffect(() => {
    lastTop.current = 0;
    setShowJumpButton(false);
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

  return {
    scrollRef,
    contentRef,
    onScroll,
    showJumpButton,
    jumpToLatest,
    rememberPosition,
  };
}
