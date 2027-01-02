import { isTurnOpener } from "../../agents/sessionSemantics";
import type { UnifiedEvent } from "../../agents/types";

export interface TranscriptWindow {
  turnLimit: number;
  beforeSeq?: number;
  includeSeq?: number;
  anchorKey?: string;
  generation?: string;
}

function readingKey(event: UnifiedEvent): string | undefined {
  switch (event.type) {
    case "user_message":
      return "user:" + event.id;
    case "agent_notice":
      return "notice:" + event.id;
    case "assistant_text":
      return "assistant:" + event.id;
    case "assistant_thinking":
      return "thinking:" + event.id;
    case "tool_result":
      return "result:" + event.callId;
    case "turn_status":
      return event.status === "error" ||
        event.completion?.outcome === "failed" ||
        (event.status === "idle" && event.error)
        ? "error:" + (event.turnId ?? String(event.seq))
        : undefined;
    default:
      return undefined;
  }
}

function anchorSequence(
  events: UnifiedEvent[],
  key: string,
): number | undefined {
  if (!key.startsWith("tool:")) {
    if (/^(?:activity|outcome|files):/.test(key)) {
      const id = key.replace(/^(?:activity|outcome|files):/, "");
      const userTarget = "user:" + id;
      const noticeTarget = "notice:" + id;
      const matches = events.filter((e) => {
        const rk = readingKey(e);
        return rk === userTarget || rk === noticeTarget;
      });
      return matches.length === 1 ? matches[0].seq : undefined;
    }
    const matches = events.filter((e) => readingKey(e) === key);
    return matches.length === 1 ? matches[0].seq : undefined;
  }

  // Updates share the first call's row. A new execution of the same ID is
  // ambiguous across a replay, even when the tool name hasn't changed.
  const id = key.slice(5);
  let first: Extract<UnifiedEvent, { type: "tool_call" }> | undefined;
  let owner: string | undefined;
  let ended = false;
  let crossedPrompt = false;
  const results: number[] = [];
  for (const e of events) {
    if (isTurnOpener(e)) {
      if (first && (!owner || owner !== e.turnId)) {
        crossedPrompt = true;
      }
      owner = e.turnId;
    } else if (e.type === "turn_status" && e.sessionEnded && first) {
      crossedPrompt = true;
    } else if (e.type === "tool_result" && e.callId === id) {
      results.push(e.seq);
      if (first) {
        ended = true;
      }
    } else if (e.type === "tool_call" && e.callId === id) {
      if (
        first &&
        (crossedPrompt ||
          first.name !== e.name ||
          (owner && e.turnId && owner !== e.turnId) ||
          (ended && e.status === "running"))
      ) {
        return undefined;
      }
      first ??= e;
      owner = e.turnId ?? owner;
      ended = e.status !== "running";
    }
  }
  return first?.seq ?? (results.length === 1 ? results[0] : undefined);
}

// Drivers keep the full normalized history. Page only the initial replay or an
// explicit older page, never the catch-up after a live connection drops.
export function transcriptWindow(
  events: UnifiedEvent[],
  page?: TranscriptWindow,
  options?: { excludeNotices?: boolean },
): UnifiedEvent[] {
  if (!page || !events.length) {
    return events;
  }
  let end = events.length;
  if (page.beforeSeq !== undefined) {
    while (end && events[end - 1].seq >= page.beforeSeq) {
      end--;
    }
  }
  // When `agent_notice` events will be stripped for a legacy caller, skip any
  // trailing run of notices at the slice boundary (e.g. a stripped autonomous
  // opener directly preceding the first visible event of the newer page) so
  // `beforeSeq` pagination never returns an empty page while older turns exist.
  if (options?.excludeNotices) {
    while (end && events[end - 1].type === "agent_notice") {
      end--;
    }
    if (!end) {
      return [];
    }
  }
  // A truncated log may still contain the saved message under a new sequence.
  const includeSeq = page.anchorKey
    ? anchorSequence(events, page.anchorKey)
    : page.includeSeq;
  let start = end;
  let turns = 0;
  let newerTurn: string | undefined;
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "turn_status" && event.sessionEnded) {
      newerTurn = undefined;
    }
    if (!isTurnOpener(event)) {
      continue;
    }
    // Same-turn steering can produce several user messages. Some drivers
    // have no native turn IDs, so a prompt is their best available boundary.
    if (!event.turnId || event.turnId !== newerTurn) {
      if (
        turns >= page.turnLimit &&
        (includeSeq === undefined || events[start].seq <= includeSeq)
      ) {
        return events.slice(start, end);
      }
      turns++;
    }
    newerTurn = event.turnId;
    start = i;
    // Codex may emit the running status just before the prompt.
    const previous = events[i - 1];
    if (
      previous?.type === "turn_status" &&
      previous.status === "running" &&
      (!previous.turnId || !event.turnId || previous.turnId === event.turnId)
    ) {
      start--;
    }
  }
  // Keep any leading history without a prompt on the oldest page.
  return end === events.length ? events : events.slice(0, end);
}

export function appendTranscriptWindow(
  query: URLSearchParams,
  page?: TranscriptWindow,
): void {
  if (!page) {
    return;
  }
  query.set("turnLimit", String(page.turnLimit));
  if (page.generation) {
    query.set("generation", page.generation);
    query.set("includeOutcomes", "1");
  }
  if (page.beforeSeq !== undefined) {
    query.set("beforeSeq", String(page.beforeSeq));
  }
  if (page.includeSeq !== undefined) {
    query.set("includeSeq", String(page.includeSeq));
  }
  if (page.anchorKey) {
    query.set("anchorKey", page.anchorKey);
  }
}
