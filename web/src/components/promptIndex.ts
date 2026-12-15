import type { UnifiedEvent } from "../types";

export interface Prompt {
  id: string;
  seq: number;
  ts: string;
  preview: string;
  turn: number;
  occurrence: number;
}
/** Ordinals are relative to the loaded window. Every prompt is a jump target. */
export function promptIndex(events: UnifiedEvent[]): Prompt[] {
  const prompts: Prompt[] = [];
  let lastTurn: string | undefined;
  let turn = 0,
    occurrence = 0;
  for (const event of events) {
    if (event.type !== "user_message") continue;
    if (!event.turnId || lastTurn !== event.turnId) {
      turn++;
      occurrence = 0;
    }
    lastTurn = event.turnId;
    prompts.push({
      seq: event.seq,
      id: event.id,
      ts: event.ts,
      turn,
      occurrence: ++occurrence,
      preview:
        event.text.slice(0, 240).replace(/\s+/g, " ").trim() ||
        "Untitled prompt",
    });
  }
  return prompts;
}
