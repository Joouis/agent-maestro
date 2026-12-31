import { useSyncExternalStore } from "react";

import type { ReplyStatus } from "../../../src/agents/types";
import { ApiError, isDeliveryUncertain } from "../api";
import {
  type ApprovalAction,
  type EndpointPublicView,
  type PendingInteraction,
  getSessionEndpointId,
} from "../types";

interface ExternalAttempt {
  clientRequestId: string;
  context: string;
  previewAfterSeq?: number;
}

export interface ReplyAttempt {
  action: "send" | "steer" | "queue" | "externalReply";
  clientRequestId: string;
}

export interface ReplyDraft {
  text: string;
  route?: string;
  pending?: symbol;
  submitted?: string;
  preview?: { text: string; afterSeq: number; clientRequestId: string };
  lookup?: ExternalAttempt;
  queued?: { text: string; route?: string; lookup: ExternalAttempt };
  edited?: ExternalAttempt;
  attempt?: ReplyAttempt;
  uncertain?: boolean;
  failure?: { message: string; busy: boolean };
}
const empty: ReplyDraft = { text: "" };

function previewFor(text: string, external?: ExternalAttempt) {
  if (external?.previewAfterSeq === undefined) return;
  return {
    text: text.trim().replace(/\r\n/g, "\n"),
    afterSeq: external.previewAfterSeq,
    clientRequestId: external.clientRequestId,
  };
}

export type QuestionAnswers = Record<
  string,
  { selected: string[]; text: string }
>;
export interface RequestDraft {
  signature: string;
  answers: QuestionAnswers;
  phase?: "sending" | "cancelling" | "sent" | "queued";
  decision?: ApprovalAction;
  error?: string;
  uncertain?: boolean;
}

export function requestSignature(request: PendingInteraction): string {
  return JSON.stringify([
    request.sessionId,
    request.requestId,
    request.turnId,
    request.kind,
    request.kind === "user_input"
      ? request.questions
      : [
          request.ts,
          request.title,
          request.command,
          request.detail,
          request.cwd,
          request.reason,
          request.actions,
          request.sessionScopeSummary,
          request.sessionScopeRules,
        ],
  ]);
}

/** Tab lifetime only. Object identity binds delivery to the submitted revision. */
export class ReplyDrafts {
  private primary?: string;
  private peers = new Map<string, string | undefined>();
  clear() {
    this.dropWhere(() => true);
    this.peers.clear();
    this.primary = undefined;
  }
  reconcile(primary: string | undefined, endpoints: EndpointPublicView[]) {
    const changed = this.primary && primary && primary !== this.primary;
    const peers = new Map(
      endpoints
        .filter((e) => e.enabled)
        .map((e) => [e.id, e.nodeId ?? this.peers.get(e.id)]),
    );
    this.dropWhere((id) => {
      if (changed) return true;
      const owner = getSessionEndpointId({ id });
      const previous = this.peers.get(owner),
        current = peers.get(owner);
      return (
        owner !== "local" &&
        this.peers.has(owner) &&
        (!peers.has(owner) || (!!previous && !!current && previous !== current))
      );
    });
    this.peers = peers;
    if (primary) this.primary = primary;
  }
  // Pending requests share the tab and owner lifetime of replies but never fork with them.
  private requests = new Map<string, Map<string, RequestDraft>>();
  readRequest(sessionId: string, requestId: string, signature: string) {
    const draft = this.requests.get(sessionId)?.get(requestId);
    return draft?.signature === signature ? draft : undefined;
  }
  findRequest(
    sessionId: string,
    match: (requestId: string, draft: RequestDraft) => boolean,
  ): { requestId: string; draft: RequestDraft } | undefined {
    const requests = this.requests.get(sessionId);
    if (!requests) return undefined;
    for (const [requestId, draft] of requests) {
      if (match(requestId, draft)) return { requestId, draft };
    }
    return undefined;
  }
  editRequest(
    sessionId: string,
    requestId: string,
    signature: string,
    answers: QuestionAnswers,
  ) {
    const current = this.readRequest(sessionId, requestId, signature);
    if (current?.phase) return;
    this.saveRequest(sessionId, requestId, {
      signature,
      answers,
      uncertain: current?.uncertain,
    });
  }
  reviewRequest(sessionId: string, requestId: string, signature: string) {
    const current = this.readRequest(sessionId, requestId, signature);
    if (current?.uncertain)
      this.saveRequest(sessionId, requestId, {
        signature,
        answers: current.answers,
      });
  }
  private saveRequest(
    sessionId: string,
    requestId: string,
    draft: RequestDraft,
  ) {
    if (
      !draft.phase &&
      !draft.error &&
      !draft.uncertain &&
      !Object.values(draft.answers).some((a) => a.selected.length || a.text)
    ) {
      this.pruneRequests(sessionId, (id) => id !== requestId);
      return;
    }
    const requests =
      this.requests.get(sessionId) ?? new Map<string, RequestDraft>();
    requests.set(requestId, draft);
    this.requests.set(sessionId, requests);
    for (const listener of this.listeners) listener();
  }
  // A remount may happen while the original client is still processing the answer.
  async submitRequest(
    sessionId: string,
    requestId: string,
    signature: string,
    mode: "send" | "queue" | ApprovalAction,
    send: () => Promise<void>,
  ): Promise<void> {
    const current = this.readRequest(sessionId, requestId, signature);
    if (current?.phase || current?.uncertain) return;
    const pending: RequestDraft = {
      signature,
      answers: current?.answers ?? Object.create(null),
      phase: mode === "cancel" ? "cancelling" : "sending",
      decision: mode === "send" || mode === "queue" ? undefined : mode,
    };
    this.saveRequest(sessionId, requestId, pending);
    const stillCurrent = () =>
      this.readRequest(sessionId, requestId, signature) === pending;
    try {
      await send();
      if (stillCurrent())
        this.saveRequest(sessionId, requestId, {
          signature,
          answers: Object.create(null),
          phase: mode === "queue" ? "queued" : "sent",
          decision: pending.decision,
        });
    } catch (err) {
      if (!stillCurrent()) return;
      this.saveRequest(sessionId, requestId, {
        signature,
        answers: pending.answers,
        uncertain: isDeliveryUncertain(err),
        error: err instanceof Error ? err.message : "Unable to send response.",
      });
    }
  }
  pruneRequests(
    sessionId: string,
    keep: (requestId: string, signature: string) => boolean,
  ) {
    const requests = this.requests.get(sessionId);
    if (!requests) return;
    const originalSize = requests.size;
    for (const [id, draft] of requests)
      if (!keep(id, draft.signature)) requests.delete(id);
    if (!requests.size) this.requests.delete(sessionId);
    if (originalSize !== requests.size)
      for (const listener of this.listeners) listener();
  }
  private entries = new Map<string, ReplyDraft>();
  hasUnsavedWork(): boolean {
    if (this.entries.size) return true;
    for (const requests of this.requests.values()) {
      for (const { phase } of requests.values())
        if (phase !== "sent" && phase !== "queued") return true;
    }
    return false;
  }
  private listeners = new Set<() => void>();
  private marked = new Set<string>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  markers = () => this.marked;
  read(id: string) {
    return this.entries.get(id) ?? empty;
  }
  private put(id: string, next: ReplyDraft) {
    if (next.text || next.submitted) this.entries.set(id, next);
    else this.entries.delete(id);
    const marked = !next.preview && !!next.text.trim();
    if (this.marked.has(id) !== marked) {
      this.marked = new Set(this.marked);
      if (marked) this.marked.add(id);
      else this.marked.delete(id);
    }
    for (const listener of this.listeners) listener();
  }
  edit(id: string, text: string, route?: string) {
    const prev = this.read(id);
    if (prev.pending) return;
    const textChanged = text !== prev.text;
    this.put(id, {
      text,
      route: text.trim() ? (prev.route ?? route) : undefined,
      attempt: text.trim() && !textChanged ? prev.attempt : undefined,
      uncertain: !!text.trim() && prev.uncertain,
      failure: text.trim() && prev.failure?.busy ? prev.failure : undefined,
    });
  }
  review(id: string, route: string) {
    const prev = this.read(id);
    if (!prev.pending) this.put(id, { text: prev.text, route });
  }
  // A reset starts a different sequence space. Forget the old match boundary
  // without cancelling an in-flight submission or releasing its receipt.
  resetPreview(id: string): void {
    const entry = this.read(id);
    if (!entry.preview && entry.lookup?.previewAfterSeq === undefined) return;
    this.put(id, {
      ...entry,
      preview: undefined,
      lookup: entry.lookup && { ...entry.lookup, previewAfterSeq: undefined },
    });
  }
  recheckReceipt(id: string, revision: ReplyDraft) {
    const lookup = revision.queued?.lookup ?? revision.edited;
    if (!lookup || this.read(id) !== revision) return;
    this.put(id, { ...revision, lookup });
  }
  resolveDelivery(id: string, revision: ReplyDraft, status: ReplyStatus) {
    const { lookup } = revision;
    if (
      this.read(id) !== revision ||
      (!lookup && !revision.queued && !revision.edited)
    )
      return;
    if (status === "delivered") this.put(id, empty);
    else if (revision.queued && status === "edited") {
      const { text, route, lookup: original } = revision.queued;
      this.put(id, {
        text,
        route,
        uncertain: true,
        edited: {
          clientRequestId: original.clientRequestId,
          context: original.context,
        },
      });
    } else if (revision.queued || (revision.edited && status !== "queued")) {
      // A host receipt alone cannot supersede stronger native evidence.
      this.put(id, { ...revision, lookup: undefined });
    } else if (lookup && (status === "queued" || status === "submitted")) {
      this.put(id, {
        text: "",
        submitted: lookup.context,
        queued:
          status === "queued"
            ? { text: revision.text, route: revision.route, lookup }
            : undefined,
        preview: previewFor(revision.text, lookup),
      });
    } else if (status === "rejected") {
      this.put(id, {
        text: revision.text,
        route: revision.route,
        failure: { message: "Message wasn’t sent.", busy: false },
      });
    }
  }
  clearReceipt(id: string) {
    if (this.read(id).submitted) this.put(id, empty);
  }
  copy(source: string, destination: string) {
    const from = this.read(source);
    if (
      from.text &&
      !from.pending &&
      (!from.uncertain || (!from.failure && !from.edited)) &&
      !this.entries.has(destination)
    )
      this.put(destination, { text: from.text });
  }
  dropWhere(test: (id: string) => boolean) {
    for (const id of this.requests.keys())
      if (test(id)) this.pruneRequests(id, () => false);
    for (const id of this.entries.keys()) if (test(id)) this.put(id, empty);
  }
  async submit(
    id: string,
    revision: ReplyDraft,
    route: string,
    send: () => Promise<void>,
    external?: ExternalAttempt,
    retry = false,
    options?: {
      attempt?: ReplyAttempt;
      rebindToRoute?: boolean;
    },
  ) {
    const allowRebind =
      options?.rebindToRoute === true && !revision.uncertain && !retry;
    if (
      !revision.text.trim() ||
      revision.pending ||
      (revision.uncertain && !retry) ||
      this.read(id) !== revision ||
      (!allowRebind && revision.route && revision.route !== route)
    )
      return false;
    const preview = previewFor(revision.text, external);
    const pending = Symbol();
    const attempt = options?.attempt;
    this.put(id, { text: revision.text, route, pending, preview, attempt });
    try {
      await send();
      if (this.read(id).pending !== pending) return false;
      this.put(
        id,
        external
          ? {
              text: "",
              submitted: external.context,
              preview: this.read(id).preview,
            }
          : empty,
      );
      return true;
    } catch (err) {
      if (this.read(id).pending !== pending) return false;
      const uncertain = isDeliveryUncertain(err);
      // Refusing a retry tells us nothing about delivery of the first attempt.
      if (revision.uncertain && !uncertain) {
        const reset = preview && !this.read(id).preview;
        this.put(
          id,
          reset && revision.lookup
            ? {
                ...revision,
                lookup: { ...revision.lookup, previewAfterSeq: undefined },
              }
            : revision,
        );
        throw err;
      }
      this.put(id, {
        text: revision.text,
        route,
        attempt,
        uncertain,
        lookup:
          uncertain && external
            ? { ...external, previewAfterSeq: this.read(id).preview?.afterSeq }
            : undefined,
        failure: {
          message:
            err instanceof Error ? err.message : "Failed to send message",
          busy:
            err instanceof ApiError &&
            err.status === 409 &&
            err.code === "session_busy",
        },
      });
      throw err;
    }
  }
}
export function useReplyDraft(store: ReplyDrafts, id: string) {
  return useSyncExternalStore(store.subscribe, () => store.read(id));
}

const noSubscription = () => () => {};
export function useRequestDraft(
  store: ReplyDrafts | undefined,
  sessionId: string | undefined,
  requestId: string | undefined,
  signature: string,
) {
  return useSyncExternalStore(store?.subscribe ?? noSubscription, () =>
    sessionId && requestId
      ? store?.readRequest(sessionId, requestId, signature)
      : undefined,
  );
}
