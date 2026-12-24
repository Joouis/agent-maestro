import { anchor, turnCompletion } from "../turnJournal";
import type { TurnAnchor, UnifiedEvent } from "../types";

interface Request {
  id: string;
  opener: TurnAnchor;
  started?: number;
  last?: TurnAnchor;
  answered?: boolean;
  ended?: boolean;
  pending: Set<string>;
}

/** Copilot numbers model steps from zero again at each user request. */
export class CopilotTurns {
  private readonly requests = new Map<string, Request>();
  private readonly steps = new Map<string, Set<string>>();
  private readonly calls = new Map<string, string>();
  private unique() {
    return this.requests.size === 1
      ? this.requests.values().next().value
      : undefined;
  }

  owner(
    type: string,
    interaction?: string,
    step?: string,
    call?: string,
  ): string | undefined {
    const tagged = interaction
      ? "copilot-interaction:" + interaction
      : undefined;
    const known = call ? this.calls.get(call) : undefined;
    const candidates = this.steps.get(step ?? "");
    if (known && tagged && known !== tagged) {
      return;
    }
    if (type === "user.message") {
      return tagged;
    }
    if (tagged || known) {
      return tagged ?? known;
    }
    if (
      type === "abort" ||
      type === "session.error" ||
      type === "assistant.turn_start"
    ) {
      return this.unique()?.id;
    }
    if (!step && this.steps.size === 1) {
      const active = this.steps.values().next().value;
      if (active?.size === 1) {
        return active.values().next().value;
      }
    }
    if (candidates?.size === 1) {
      return candidates.values().next().value;
    }
    return undefined;
  }

  observe(
    event: UnifiedEvent,
    type: string,
    step?: string,
    recordedAt?: string,
    queued = false,
  ) {
    const id = event.turnId;
    const key =
      step ??
      (this.steps.size === 1 && type === "assistant.turn_end"
        ? this.steps.keys().next().value
        : undefined) ??
      "";
    if (event.type === "user_message") {
      if (!queued) {
        this.retireEnded("prompt", id);
      }
      const requestId = id ?? "copilot-prompt:" + event.seq;
      if (!this.requests.has(requestId)) {
        this.requests.set(requestId, {
          id: requestId,
          opener: anchor(event),
          pending: new Set(),
        });
      }
      return;
    }
    if (!id) {
      return;
    }
    const req = this.requests.get(id);
    if (!req) {
      return;
    }
    if (type === "assistant.turn_start") {
      const active = this.steps.get(key) ?? new Set<string>();
      active.add(id);
      this.steps.set(key, active);
      req.started ??= recordedAt ? Date.parse(recordedAt) : undefined;
      req.answered = false;
      req.ended = false;
    } else if (type === "assistant.turn_end") {
      const active = this.steps.get(key);
      if (active?.delete(id)) {
        req.ended = !Array.from(this.steps.values()).some((owners) =>
          owners.has(id),
        );
      }
      if (!active?.size) {
        this.steps.delete(key);
      }
    } else if (event.type === "assistant_text") {
      req.last = anchor(event);
      req.answered = event.phase !== "commentary";
    } else if (event.type === "tool_call") {
      req.pending.add(event.callId);
      this.calls.set(event.callId, id);
      req.answered = false;
    } else if (event.type === "tool_result") {
      req.pending.delete(event.callId);
      this.calls.delete(event.callId);
    } else if (type === "session.error" && event.type === "turn_status") {
      event.completion = turnCompletion(
        "failed",
        req.started,
        Date.parse(recordedAt ?? ""),
      );
      this.close(id);
    }
  }
  stillWorking(): boolean {
    if (this.steps.size) {
      return true;
    }
    for (const req of this.requests.values()) {
      if (
        req.pending.size ||
        (req.id.startsWith("copilot-interaction:") && !req.ended)
      ) {
        return true;
      }
    }
    return false;
  }
  // A checkpoint can fall between tool steps. Only an independent prompt
  // bounds a tool-only predecessor. Neither boundary certifies success.
  retireEnded(boundary: "prompt" | "checkpoint", keep?: string): void {
    for (const req of this.requests.values()) {
      if (
        req.id !== keep &&
        req.ended &&
        !req.pending.size &&
        (boundary === "prompt" || req.answered)
      ) {
        this.close(req.id);
      }
    }
  }
  abort(id?: string) {
    const request = id ? this.requests.get(id) : undefined;
    if (request) {
      this.close(request.id);
    }
    return request;
  }
  private close(id: string) {
    const req = this.requests.get(id);
    req?.pending.forEach((c) => this.calls.delete(c));
    this.requests.delete(id);
    for (const [key, ids] of this.steps) {
      ids.delete(id);
      if (!ids.size) {
        this.steps.delete(key);
      }
    }
  }
}
