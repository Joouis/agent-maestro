import type { AgentId, UnifiedEvent } from "../types";
import { requestId } from "./turnPresentation";
import { presentUserMessage } from "./userMessage";

export interface Prompt {
  id: string;
  seq: number;
  ts: string;
  preview: string;
  turn: number;
  occurrence: number;
}
/** Ordinals are relative to the loaded window. Every prompt is a jump target. */
export function promptIndex(
  events: UnifiedEvent[],
  agentId?: AgentId,
): Prompt[] {
  const prompts: Prompt[] = [];
  let lastTurn: string | undefined;
  let turn = 0,
    occurrence = 0;
  for (const event of events) {
    if (event.type === "turn_status" && event.sessionEnded)
      lastTurn = undefined;
    if (event.type !== "user_message") continue;
    const id = requestId(agentId, event.turnId);
    if (!id || lastTurn !== id) {
      turn++;
      occurrence = 0;
    }
    lastTurn = id;
    const { text } = presentUserMessage(event.text, agentId);
    prompts.push({
      seq: event.seq,
      id: event.id,
      ts: event.ts,
      turn,
      occurrence: ++occurrence,
      preview:
        text.slice(0, 240).replace(/\s+/g, " ").trim() || "Untitled prompt",
    });
  }
  return prompts;
}
