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
    case "assistant_text":
      return "assistant:" + event.id;
    case "assistant_thinking":
      return "thinking:" + event.id;
    case "tool_call":
      return "tool:" + event.callId;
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

// Drivers keep the full normalized history. Page only the initial replay or an
// explicit older page, never the catch-up after a live connection drops.
export function transcriptWindow(
  events: UnifiedEvent[],
  page?: TranscriptWindow,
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
  // A truncated log may still contain the saved message under a new sequence.
  let includeSeq = page.includeSeq;
  if (page.anchorKey) {
    const key = page.anchorKey.replace(/^activity:/, "user:");
    const matches = events.filter((e) => readingKey(e) === key);
    if (!matches.length && key.startsWith("tool:")) {
      for (const e of events) {
        if (e.type === "tool_result" && key === "tool:" + e.callId) {
          matches.push(e);
        }
      }
    }
    includeSeq = matches.length === 1 ? matches[0].seq : undefined;
  }
  let start = end;
  let turns = 0;
  let newerTurn: string | undefined;
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== "user_message") {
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
