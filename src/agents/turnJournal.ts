import { randomUUID } from "node:crypto";

import { isPassiveAgentNotice, isTurnOpener } from "./sessionSemantics";
import type {
  AgentId,
  SessionStreamEvent,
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

interface DispatchCursor {
  after: number;
  afterSeq: number;
  text: string;
}

interface TrackedDispatch extends DispatchCursor {
  started: number;
  ambiguous: boolean;
  // null means text arrived without an ID. undefined means no reply yet.
  lastMessageId?: string | null;
}

interface FinishedDispatch extends TrackedDispatch {
  state: "finished";
  result: TurnCompletion;
  reason?: string;
}

type Dispatch =
  | (DispatchCursor & { state: "unverified" })
  | (TrackedDispatch & { state: "running" })
  | FinishedDispatch;

export function anchor({ id, seq }: TurnAnchor): TurnAnchor {
  return { id, seq };
}

type SessionListener = (nativeId: string, event: SessionStreamEvent) => void;

// A managed journal can outlive the watcher that first opened the session.
export function createJournalFactory(
  listener: () => SessionListener | undefined,
): (nativeId: string) => TurnJournal {
  return (nativeId) =>
    new TurnJournal((outcome) =>
      listener()?.(nativeId, { kind: "turn_outcome", outcome }),
    );
}

interface DispatchTail {
  events: UnifiedEvent[];
  tailer: { readonly hasPartialLine: boolean };
}

export function createTurnStarter(
  tails: ReadonlyMap<string, DispatchTail>,
  lookup: (nativeId: string) => TurnJournal | undefined,
  create: (nativeId: string) => TurnJournal,
): (
  nativeId: string,
  text: string,
  verified: boolean,
) => TurnJournal | undefined {
  return (nativeId, text, verified) => {
    const tail = tails.get(nativeId);
    const journal = lookup(nativeId) ?? create(nativeId);
    return journal.begin(tail?.events ?? [], text, {
      verified,
      partial: tail?.tailer.hasPartialLine,
    });
  };
}

/** Tied to one retained tail. Supplemental outcomes never take a JSONL cursor. */
export class TurnJournal {
  readonly generation = randomUUID();
  private readonly recorded = new Map<number, TurnOutcome>();
  private readonly live = new Map<number, TurnOutcome>();
  private readonly missingOpeners = new Map<string, number>();
  private readonly unverifiedPrompts = new Set<string>();
  private dispatch?: Dispatch;
  private attached = false;
  constructor(private readonly emit: (outcome: TurnOutcome) => void) {}

  // A new session can dispatch before its transcript exists. Only that first
  // reader may inherit the runtime's journal and its pending dispatch.
  static attach(
    runtime: { journal?: TurnJournal } | undefined,
    create: () => TurnJournal,
  ): TurnJournal {
    const prior = runtime?.journal;
    const journal = prior && !prior.attached ? prior : create();
    journal.attached = true;
    if (runtime && prior) {
      runtime.journal = journal;
    }
    return journal;
  }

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

  private retireDispatch(events: UnifiedEvent[]): void {
    const prior = this.dispatch;
    if (!prior || prior.state === "unverified") {
      return;
    }
    const missing = this.missingOpeners;
    missing.set(prior.text, (missing.get(prior.text) ?? 0) + 1);
    const seen = new Set<string>();
    for (const event of events.slice(prior.after)) {
      if (event.type !== "user_message" || seen.has(event.id)) {
        continue;
      }
      seen.add(event.id);
      const prompt = event.text.trim();
      const count = missing.get(prompt);
      if (count === 1) {
        missing.delete(prompt);
      } else if (count) {
        missing.set(prompt, count - 1);
      }
    }
  }

  begin(
    events: UnifiedEvent[],
    text: string,
    baseline: { verified: boolean; partial?: boolean } = { verified: true },
  ): TurnJournal | undefined {
    this.retireDispatch(events);
    const cursor = {
      after: events.length,
      afterSeq: events.at(-1)?.seq ?? 0,
      text: text.trim(),
    };
    // Unread data can contain an older copy of this prompt. Unlike a missing
    // opener after a verified cursor, it cannot be settled by counting rows.
    if (!baseline.verified || baseline.partial) {
      this.unverifiedPrompts.add(cursor.text);
    }
    if (!baseline.verified) {
      this.dispatch = { ...cursor, state: "unverified" };
      return undefined;
    }
    this.dispatch = {
      ...cursor,
      state: "running",
      started: Date.now(),
      ambiguous:
        this.missingOpeners.size > 0 || this.unverifiedPrompts.has(cursor.text),
    };
    return this;
  }

  message(id: string | undefined): void {
    if (this.dispatch?.state === "running") {
      this.dispatch.lastMessageId = id ?? null;
    }
  }

  finish(outcome: TurnCompletion["outcome"], reason?: string): void {
    const run = this.dispatch;
    if (run?.state !== "running") {
      return;
    }
    this.dispatch = {
      ...run,
      state: "finished",
      result: turnCompletion(outcome, run.started, Date.now()),
      reason,
    };
  }

  private matchTranscript(
    run: FinishedDispatch,
    agent: AgentId,
    events: UnifiedEvent[],
    partial: boolean,
    agyFinal?: number,
    agyContent?: number,
  ): { opener: TurnAnchor; content?: TurnAnchor; ready: boolean } | undefined {
    const rawBatch = events.slice(run.after);
    const firstUserIdx = rawBatch.findIndex((e) => e.type === "user_message");
    if (firstUserIdx === -1) {
      return;
    }
    const opener = rawBatch[firstUserIdx] as Extract<
      UnifiedEvent,
      { type: "user_message" }
    >;
    if (opener.text.trim() !== run.text || this.recorded.has(opener.seq)) {
      return;
    }
    // End the human dispatch batch at the next turn opener (`user_message` or
    // autonomous `agent_notice` with `opensTurn: true`) so a subsequent
    // autonomous wake-up never causes `prompts.length !== 1` or leaks into this
    // human turn's outcome. Reject if a second human prompt exists after the opener.
    let batchEnd = rawBatch.length;
    for (let i = firstUserIdx + 1; i < rawBatch.length; i++) {
      const candidate = rawBatch[i];
      if (candidate.type === "user_message") {
        return;
      }
      if (isTurnOpener(candidate)) {
        batchEnd = i;
        // Mirror `transcriptWindow`: if the autonomous turn emitted its
        // `turn_status: running` record immediately before its opener notice,
        // exclude that start record from the preceding human batch.
        const previous = rawBatch[i - 1];
        if (
          i - 1 > firstUserIdx &&
          previous?.type === "turn_status" &&
          previous.status === "running" &&
          (!previous.turnId ||
            !candidate.turnId ||
            previous.turnId === candidate.turnId)
        ) {
          batchEnd = i - 1;
        }
        break;
      }
    }
    const batch = rawBatch.slice(0, batchEnd);
    const success = run.result.outcome === "completed";
    const pending = new Set<string>();
    let content: Extract<UnifiedEvent, { type: "assistant_text" }> | undefined;
    let end = false;
    let resumed = false;
    for (const e of batch) {
      if (e.seq <= opener.seq) {
        continue;
      }
      // Passive notices are turn-neutral; skip BEFORE turn-ID checks so an
      // untagged Copilot background notification inside a human dispatch batch
      // never invalidates confirmed completion.
      if (isPassiveAgentNotice(e)) {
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
    const ready =
      !partial && !pending.size && (matched || (id === undefined && !content));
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
    return { opener, content, ready };
  }

  reconcile(
    agent: AgentId,
    events: UnifiedEvent[],
    partial: boolean,
    agyFinal?: number,
    agyContent?: number,
  ): void {
    const run = this.dispatch;
    if (run?.state !== "finished") {
      return;
    }
    const match = this.matchTranscript(
      run,
      agent,
      events,
      partial,
      agyFinal,
      agyContent,
    );
    if (!match) {
      return;
    }
    // The independently matched final reply bounds future dispatches even
    // when the current dispatch began with an uncertain cursor.
    if (run.result.outcome === "completed") {
      this.missingOpeners.clear();
      this.unverifiedPrompts.clear();
    }
    if (run.ambiguous) {
      return;
    }
    const { opener, content, ready } = match;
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
