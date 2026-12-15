import { useSyncExternalStore } from "react";

import { ApiError } from "../api";
import { type EndpointPublicView, getSessionEndpointId } from "../types";

export interface ReplyDraft {
  text: string;
  route?: string;
  pending?: boolean;
  submitted?: string;
  uncertain?: boolean;
  failure?: string;
}
const empty: ReplyDraft = { text: "" };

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
  private entries = new Map<string, ReplyDraft>();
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
    const marked = !!next.text.trim();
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
    this.put(id, {
      text,
      route: text.trim() ? (prev.route ?? route) : undefined,
      uncertain: !!text.trim() && prev.uncertain,
    });
  }
  review(id: string, route: string) {
    const prev = this.read(id);
    if (!prev.pending) this.put(id, { text: prev.text, route });
  }
  clearReceipt(id: string) {
    if (this.read(id).submitted) this.put(id, empty);
  }
  copy(source: string, destination: string) {
    const from = this.read(source);
    if (
      from.text &&
      !from.pending &&
      (!from.uncertain || !from.failure) &&
      !this.entries.has(destination)
    )
      this.put(destination, { text: from.text });
  }
  dropWhere(test: (id: string) => boolean) {
    for (const id of this.entries.keys()) if (test(id)) this.put(id, empty);
  }
  async submit(
    id: string,
    revision: ReplyDraft,
    route: string,
    send: () => Promise<void>,
    receiptContext?: string,
  ) {
    if (
      !revision.text.trim() ||
      revision.pending ||
      revision.uncertain ||
      this.read(id) !== revision ||
      (revision.route && revision.route !== route)
    )
      return false;
    const request = { text: revision.text, route, pending: true };
    this.put(id, request);
    try {
      await send();
      if (this.read(id) !== request) return false;
      this.put(
        id,
        receiptContext ? { text: "", submitted: receiptContext } : empty,
      );
      return true;
    } catch (err) {
      if (this.read(id) !== request) return false;
      const uncertain =
        !(err instanceof ApiError) ||
        err.code === "delivery_unconfirmed" ||
        err.status >= 500 ||
        err.status === 408;
      this.put(id, {
        text: revision.text,
        route,
        uncertain,
        failure: err instanceof Error ? err.message : "Failed to send message",
      });
      throw err;
    }
  }
}
export function useReplyDraft(store: ReplyDrafts, id: string) {
  return useSyncExternalStore(store.subscribe, () => store.read(id));
}
