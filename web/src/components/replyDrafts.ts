import { useSyncExternalStore } from "react";

import { isDeliveryUncertain } from "../api";
import { type EndpointPublicView, getSessionEndpointId } from "../types";

export interface ReplyDraft {
  text: string;
  route?: string;
  pending?: symbol;
  submitted?: string;
  preview?: { text: string; afterSeq: number };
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
  hasUnsavedWork(): boolean {
    return this.entries.size > 0;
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
  // A reset starts a different sequence space. Forget the old match boundary
  // without cancelling an in-flight submission or releasing its receipt.
  resetPreview(id: string): void {
    const entry = this.read(id);
    if (entry.preview) this.put(id, { ...entry, preview: undefined });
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
    external?: { context: string; previewAfterSeq?: number },
  ) {
    if (
      !revision.text.trim() ||
      revision.pending ||
      revision.uncertain ||
      this.read(id) !== revision ||
      (revision.route && revision.route !== route)
    )
      return false;
    const preview =
      external?.previewAfterSeq === undefined
        ? undefined
        : {
            text: revision.text.trim().replace(/\r\n/g, "\n"),
            afterSeq: external.previewAfterSeq,
          };
    const pending = Symbol();
    this.put(id, { text: revision.text, route, pending, preview });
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
      this.put(id, {
        text: revision.text,
        route,
        uncertain: isDeliveryUncertain(err),
        failure: err instanceof Error ? err.message : "Failed to send message",
      });
      throw err;
    }
  }
}
export function useReplyDraft(store: ReplyDrafts, id: string) {
  return useSyncExternalStore(store.subscribe, () => store.read(id));
}
