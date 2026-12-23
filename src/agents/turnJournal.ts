import { randomUUID } from "node:crypto";

import type {
  AgentId,
  TurnAnchor,
  TurnCompletion,
  TurnOutcome,
  UnifiedEvent,
} from "./types";

export function turnCompletion(
  outcome: TurnCompletion["outcome"],
  start?: number,
  end?: number,
): TurnCompletion {
  const durationMs = start !== undefined && end !== undefined ? end - start : 0;
  return {
    outcome,
    ...(Number.isSafeInteger(durationMs) && durationMs > 0
      ? { durationMs }
      : {}),
  };
}

interface Dispatch {
  after: number;
  afterSeq: number;
  started: number;
  text: string;
  lastMessageId?: string;
  result?: TurnCompletion;
  reason?: string;
  ambiguous: boolean;
}

export function anchor({ id, seq }: TurnAnchor): TurnAnchor {
  return { id, seq };
}

/** Tied to one retained tail. Supplemental outcomes never take a JSONL cursor. */
export class TurnJournal {
  readonly generation = randomUUID();
  private readonly recorded = new Map<number, TurnOutcome>();
  private readonly live = new Map<number, TurnOutcome>();
  private dispatch?: Dispatch;
  constructor(private readonly emit: (outcome: TurnOutcome) => void) {}

  snapshot(from = 0, through = Infinity): TurnOutcome[] {
    const matches = Array.from(this.recorded.values()).filter(
      (o) => o.opener.seq >= from && o.opener.seq <= through,
    );
    for (const o of this.live.values()) {
      if (!this.recorded.has(o.opener.seq)) {
        matches.push(o);
      }
    }
    return matches;
  }

  acceptsAbort(opener: TurnAnchor): boolean {
    return (
      (!this.dispatch || opener.seq > this.dispatch.afterSeq) &&
      this.live.get(opener.seq)?.completion.outcome !== "completed"
    );
  }

  interrupt(
    opener: TurnAnchor,
    content?: TurnAnchor,
    durationMs?: number,
  ): void {
    const outcome: TurnOutcome = {
      generation: this.generation,
      opener: anchor(opener),
      ...(content ? { content: anchor(content) } : {}),
      phase: "confirmed",
      completion: { outcome: "interrupted", durationMs },
    };
    this.recorded.set(opener.seq, outcome);
    this.live.delete(opener.seq);
    this.emit(outcome);
  }

  begin(events: UnifiedEvent[], text: string, partial = false): void {
    const prior = this.dispatch;
    // A delayed opener for A must never be assigned to B on a shared cursor.
    const ambiguous =
      partial ||
      (!!prior &&
        (prior.ambiguous ||
          !events.slice(prior.after).some((e) => e.type === "user_message")));
    this.dispatch = {
      after: events.length,
      afterSeq: events.at(-1)?.seq ?? 0,
      started: Date.now(),
      text: text.trim(),
      ambiguous,
    };
  }

  message(id: string | undefined): void {
    if (this.dispatch && !this.dispatch.result) {
      this.dispatch.lastMessageId = id;
    }
  }

  finish(outcome: TurnCompletion["outcome"], reason?: string): void {
    const run = this.dispatch;
    if (!run || run.result) {
      return;
    }
    run.result = turnCompletion(outcome, run.started, Date.now());
    run.reason = reason;
  }

  reconcile(
    agent: AgentId,
    events: UnifiedEvent[],
    partial: boolean,
    agyFinal?: number,
    agyContent?: number,
  ): void {
    const run = this.dispatch;
    if (!run?.result || run.ambiguous) {
      return;
    }
    const batch = events.slice(run.after);
    const prompts = batch.filter((e) => e.type === "user_message");
    if (prompts.length !== 1) {
      return;
    }
    const opener = prompts[0];
    if (opener.text.trim() !== run.text || this.recorded.has(opener.seq)) {
      return;
    }
    const success = run.result.outcome === "completed";
    const pending = new Set<string>();
    let content: Extract<UnifiedEvent, { type: "assistant_text" }> | undefined;
    let end = false;
    let resumed = false;
    for (const e of batch) {
      if (e.seq <= opener.seq) {
        continue;
      }
      if (e.turnId && opener.turnId && e.turnId !== opener.turnId) {
        return;
      }
      if (
        e.type === "turn_status" &&
        e.status === "idle" &&
        !e.turnId &&
        agent === "copilot"
      ) {
        continue;
      }
      if (
        agent === "copilot" &&
        (!opener.turnId?.startsWith("copilot-interaction:") || !e.turnId)
      ) {
        return;
      }
      if (e.type === "tool_call") {
        if (e.status === "running") {
          pending.add(e.callId);
        } else {
          pending.delete(e.callId);
        }
        resumed = true;
      } else if (e.type === "tool_result") {
        pending.delete(e.callId);
      } else if (e.type === "assistant_text") {
        content = e;
        end = false;
        resumed = false;
      } else if (e.type === "assistant_thinking") {
        resumed = true;
      } else if (e.type === "turn_status") {
        if (e.completion || e.status === "error" || e.error) {
          return;
        }
        end = e.status === "idle";
        if (e.status === "running") {
          resumed = true;
        }
      }
    }
    const id = run.lastMessageId;
    const agyStep = success ? agyFinal : agyContent;
    const matched =
      !!id &&
      !!content &&
      (agent === "claude"
        ? content.id.startsWith(id + "_x")
        : agent === "antigravity"
          ? id === "step-" + agyStep &&
            content.id === "agy-assistant-" + agyStep
          : content.id === id);
    const ready = !partial && !pending.size && (matched || (!id && !content));
    if (
      success &&
      (!ready ||
        !matched ||
        resumed ||
        !content?.text.trim() ||
        content.phase === "commentary" ||
        (agent === "claude" ? content.phase !== "final" : !end))
    ) {
      return;
    }
    const outcome: TurnOutcome = {
      generation: this.generation,
      opener: anchor(opener),
      ...(content ? { content: anchor(content) } : {}),
      phase: ready ? "confirmed" : "reconciling",
      completion: run.result,
      ...(run.reason ? { reason: run.reason } : {}),
    };
    const prev = this.live.get(opener.seq);
    if (
      prev?.phase === outcome.phase &&
      prev.content?.seq === outcome.content?.seq
    ) {
      return;
    }
    this.live.set(opener.seq, outcome);
    if (this.live.size > 50) {
      this.live.delete(this.live.keys().next().value!);
    }
    this.emit(outcome);
  }
}
