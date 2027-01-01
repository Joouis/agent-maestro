import { useEffect, useMemo, useRef, useState } from "react";

import {
  ApiError,
  type SessionPin,
  fetchPins,
  fetchSession,
  setPin,
} from "../api";
import {
  type EndpointPublicView,
  type UnifiedSession,
  getSessionEndpointId,
  isConfirmedSubagentSession,
} from "../types";

export function pinTarget(ref: SessionPin, endpoints: EndpointPublicView[]) {
  if (!ref.nodeId) return ref.sessionId;
  const endpoint = endpoints.find(
    (ep) => ep.nodeId === ref.nodeId && ep.enabled && ep.status === "connected",
  );
  return endpoint ? `ep:${endpoint.id}:${ref.sessionId}` : undefined;
}
export function pinReference(
  s: UnifiedSession,
  endpoints: EndpointPublicView[],
): SessionPin | undefined {
  const owner = getSessionEndpointId(s);
  if (owner === "local") return { sessionId: s.id };
  const nodeId = endpoints.find(
    (ep) => ep.id === owner && ep.enabled && ep.status === "connected",
  )?.nodeId;
  if (nodeId && s.id.startsWith("ep:" + owner + ":"))
    return { sessionId: s.id.slice(owner.length + 4), nodeId };
}
export const sidebarEligible = (s: UnifiedSession) =>
  !isConfirmedSubagentSession(s);
export function visits(
  prev: UnifiedSession[],
  visible: UnifiedSession[],
  selected: string | null,
  retired: (id: string) => boolean,
) {
  const rows = new Map<string, UnifiedSession>();
  for (const row of visible)
    if (sidebarEligible(row) && !rows.has(row.id)) rows.set(row.id, row);
  const keep = prev
    .filter((s) => !retired(s.id))
    .map((s) => rows.get(s.id) ?? s);
  const current =
    selected && (rows.get(selected) ?? keep.find((s) => s.id === selected));
  const next =
    current && !retired(current.id)
      ? [current, ...keep.filter((s) => s.id !== current.id)].slice(0, 3)
      : keep;
  return next.length === prev.length && next.every((s, i) => s === prev[i])
    ? prev
    : next;
}
export function useSessionPins(
  active: boolean,
  node: string | undefined,
  endpoints: EndpointPublicView[],
  sessions: UnifiedSession[],
  selected: string | null,
  revision: number,
  retired: (id: string) => boolean,
) {
  const [pins, setPins] = useState<SessionPin[]>();
  const [recent, setRecent] = useState<UnifiedSession[]>([]);
  const [extra, setExtra] = useState<UnifiedSession[]>([]);
  const [refresh, requestRefresh] = useState(0);
  const [readingError, setReadingError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [prunedIds, setPrunedIds] = useState<Set<string>>(new Set());
  const prunedIdsRef = useRef<Set<string>>(new Set());
  const prunedPinsRef = useRef<Map<string, SessionPin>>(new Map());
  const epoch = useRef(0);
  const primary = useRef(node);
  const endpointsRef = useRef(endpoints);
  endpointsRef.current = endpoints;
  const resolvePrunedPinRef = (
    sessionId: string,
    eps: EndpointPublicView[],
  ): SessionPin | undefined => {
    if (sessionId.startsWith("ep:")) {
      const secondColon = sessionId.indexOf(":", 3);
      if (secondColon > 3) {
        const epId = sessionId.slice(3, secondColon);
        const rawSessionId = sessionId.slice(secondColon + 1);
        const epNodeId = eps.find((ep) => ep.id === epId)?.nodeId;
        if (epNodeId && rawSessionId) {
          return { sessionId: rawSessionId, nodeId: epNodeId };
        }
      }
      return undefined;
    }
    return { sessionId };
  };
  const samePinRef = (a: SessionPin, b: SessionPin): boolean =>
    a.sessionId === b.sessionId &&
    (a.nodeId ?? undefined) === (b.nodeId ?? undefined);
  const matchesPrunedPin = (
    pin: SessionPin,
    pruned: Set<string>,
    eps: EndpointPublicView[],
  ): boolean => {
    const target = pinTarget(pin, eps);
    if (target && pruned.has(target)) return true;
    for (const ref of prunedPinsRef.current.values()) {
      if (samePinRef(ref, pin)) {
        return true;
      }
    }
    return false;
  };
  const isSessionIdPruned = (
    sessionId: string,
    eps: EndpointPublicView[],
  ): boolean => {
    if (prunedIdsRef.current.has(sessionId)) return true;
    const resolved = resolvePrunedPinRef(sessionId, eps);
    if (!resolved) return false;
    for (const ref of prunedPinsRef.current.values()) {
      if (samePinRef(ref, resolved)) return true;
    }
    return false;
  };
  const filterPrunedPins = (
    list: SessionPin[],
    pruned: Set<string>,
    eps: EndpointPublicView[],
  ): SessionPin[] => {
    if ((!pruned.size && !prunedPinsRef.current.size) || !list.length) {
      return list;
    }
    const next = list.filter((p) => !matchesPrunedPin(p, pruned, eps));
    return next.length === list.length ? list : next;
  };
  const machines = JSON.stringify(
    endpoints.map((e) => [e.id, e.nodeId, e.enabled, e.status]).sort(),
  );
  useEffect(() => {
    const replaced = primary.current && node && primary.current !== node;
    if (!active || node) primary.current = node;
    if (active && !replaced) return;
    epoch.current++;
    prunedIdsRef.current.clear();
    prunedPinsRef.current.clear();
    setPrunedIds((prev) => (prev.size ? new Set() : prev));
    setPins(undefined);
    setExtra([]);
    setRecent([]);
    setError("");
    setReadingError("");
    setSaving(false);
  }, [active, node]);
  useEffect(() => {
    if (!active) return;
    const ctrl = new AbortController();
    void fetchPins(ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) {
          setPins(data);
          setReadingError("");
        }
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (!(err instanceof ApiError && err.status === 404))
          setReadingError("Pins unavailable. Refresh to retry.");
      });
    return () => ctrl.abort();
  }, [active, node, refresh, revision, machines]);
  useEffect(() => {
    const refreshOnFocus = () => {
      if (!document.hidden) requestRefresh((n) => n + 1);
    };
    document.addEventListener("visibilitychange", refreshOnFocus);
    return () =>
      document.removeEventListener("visibilitychange", refreshOnFocus);
  }, []);
  const activePins = useMemo(
    () => (pins ? filterPrunedPins(pins, prunedIds, endpoints) : undefined),
    [pins, prunedIds, endpoints],
  );
  const byId = useMemo(() => {
    const result = new Map<string, SessionPin>();
    for (const pin of activePins ?? []) {
      const id = pinTarget(pin, endpoints);
      if (id) result.set(id, pin);
    }
    return result;
  }, [activePins, endpoints]);
  const primaryIds = useMemo(
    () => new Set(sessions.map((s) => s.id)),
    [sessions],
  );
  const wanted = JSON.stringify(
    [...byId.keys()].filter((id) => !primaryIds.has(id) && !retired(id)),
  );
  useEffect(() => {
    const ids = JSON.parse(wanted) as string[];
    const wantedIds = new Set(ids);
    setExtra((current) => current.filter((s) => wantedIds.has(s.id)));
    setPending(active ? wantedIds : new Set());
    if (!ids.length || !active) return;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    const load = async () => {
      while (ids.length && !signal.aborted) {
        const id = ids.shift()!;
        let result: UnifiedSession | undefined;
        try {
          const row = await fetchSession(id, false, signal);
          if (row.id === id) result = row;
        } catch {
          /* Keep the durable reference for a later retry. */
        }
        if (!signal.aborted) {
          setPending((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          setExtra((current) => {
            const rest = current.filter((s) => s.id !== id);
            return result ? [...rest, result] : rest;
          });
        }
      }
    };
    // Keep four requests in flight without waiting for the slowest peer.
    const workers = Math.min(4, ids.length);
    for (let i = 0; i < workers; i++) void load();
    return () => ctrl.abort();
  }, [wanted, active, node, revision, machines, refresh]);
  const visible = useMemo(
    () => [
      ...sessions,
      ...extra.filter(
        (s) => byId.has(s.id) && !primaryIds.has(s.id) && !retired(s.id),
      ),
    ],
    [sessions, extra, byId, primaryIds, retired],
  );
  const available = new Set(visible.filter(sidebarEligible).map((s) => s.id));
  const unavailable = (activePins ?? []).filter((p) => {
    const id = pinTarget(p, endpoints);
    return !id || (!available.has(id) && !pending.has(id));
  });
  useEffect(() => {
    if (!active) return;
    setRecent((prev) =>
      visits(
        prev,
        visible,
        selected,
        (id) => retired(id) || isSessionIdPruned(id, endpointsRef.current),
      ),
    );
  }, [visible, selected, node, active, retired, prunedIds]);
  const change = async (
    pin: SessionPin,
    pinned: boolean,
    endpointId?: string,
  ) => {
    if (saving) return;
    const stamp = epoch.current;
    setSaving(true);
    setError("");
    try {
      if (pinned) {
        const target = pinTarget(pin, endpointsRef.current);
        const removedTarget = target
          ? prunedIdsRef.current.delete(target)
          : false;
        let removedRef = false;
        if (target && prunedPinsRef.current.delete(target)) {
          removedRef = true;
        }
        for (const [id, ref] of prunedPinsRef.current.entries()) {
          if (samePinRef(ref, pin)) {
            prunedPinsRef.current.delete(id);
            prunedIdsRef.current.delete(id);
            removedRef = true;
          }
        }
        if (removedTarget || removedRef) {
          setPrunedIds(new Set(prunedIdsRef.current));
        }
      }
      const updated = await setPin(pin, pinned, endpointId);
      if (stamp === epoch.current && Array.isArray(updated)) {
        setPins(updated);
        setReadingError("");
      }
    } catch (err) {
      if (stamp === epoch.current)
        setError(
          err instanceof ApiError
            ? err.message
            : "Could not save pins. Try again.",
        );
    } finally {
      if (stamp === epoch.current) {
        setSaving(false);
        requestRefresh((n) => n + 1);
      }
    }
  };
  return {
    sessions: visible,
    recent,
    byId,
    unavailable,
    enabled: !!pins,
    error: error || readingError,
    saving,
    canPin: (s: UnifiedSession) => !!pinReference(s, endpoints),
    toggle: (s: UnifiedSession) => {
      const ref = byId.get(s.id) ?? pinReference(s, endpoints);
      if (ref) void change(ref, !byId.has(s.id), getSessionEndpointId(s));
    },
    unpin: (pin: SessionPin) => void change(pin, false),
    clearPrunedSessionId: (sessionId: string) => {
      let changed = prunedIdsRef.current.delete(sessionId);
      const savedRef = prunedPinsRef.current.get(sessionId);
      if (prunedPinsRef.current.delete(sessionId)) {
        changed = true;
      }
      const matchRef =
        savedRef ?? resolvePrunedPinRef(sessionId, endpointsRef.current);
      if (matchRef) {
        for (const [id, ref] of prunedPinsRef.current.entries()) {
          if (samePinRef(ref, matchRef)) {
            prunedPinsRef.current.delete(id);
            prunedIdsRef.current.delete(id);
            changed = true;
          }
        }
      }
      if (changed) {
        setPrunedIds(new Set(prunedIdsRef.current));
      }
    },
    pruneDeletedPins: (sessionIds: readonly string[]) => {
      if (!sessionIds.length) return;
      const targets = new Set(sessionIds);
      let changed = false;
      for (const id of targets) {
        if (!prunedIdsRef.current.has(id)) {
          prunedIdsRef.current.add(id);
          changed = true;
        }
        const ref =
          byId.get(id) ?? resolvePrunedPinRef(id, endpointsRef.current);
        if (ref) {
          const prevRef = prunedPinsRef.current.get(id);
          if (!prevRef || !samePinRef(prevRef, ref)) {
            prunedPinsRef.current.set(id, ref);
            changed = true;
          }
        }
      }
      if (changed) {
        setPrunedIds(new Set(prunedIdsRef.current));
      }
      setPins((prev) => {
        if (!prev?.length) return prev;
        return filterPrunedPins(
          prev,
          prunedIdsRef.current,
          endpointsRef.current,
        );
      });
      setExtra((prev) =>
        prev.filter((s) => !isSessionIdPruned(s.id, endpointsRef.current)),
      );
      setRecent((prev) =>
        prev.filter((s) => !isSessionIdPruned(s.id, endpointsRef.current)),
      );
    },
  };
}
export type SessionPins = ReturnType<typeof useSessionPins>;
