import { useEffect, useMemo, useState } from "react";

import { isProgrammaticSource } from "../agentMeta";
import { fetchSessionProjects } from "../api";
import {
  type EndpointPublicView,
  type UnifiedSession,
  getSessionEndpointId,
  isConfirmedSubagentSession,
} from "../types";

export type SessionView = "activity" | "all" | "projects";
export interface PendingTarget {
  sessionId: string;
  requestId?: string;
}
export interface SessionGroup {
  key: string;
  label: string;
  machine?: string;
  path?: string;
  rows: UnifiedSession[];
}
export function waiting(s: UnifiedSession) {
  return (
    s.status === "waiting_approval" ||
    s.status === "waiting_question" ||
    !!s.pendingInteractions?.length
  );
}
function foregroundWaiting(s: UnifiedSession) {
  return (
    s.status === "waiting_approval" ||
    s.status === "waiting_question" ||
    !!s.pendingInteractions?.some((p) => !p.origin)
  );
}
function newest(a: UnifiedSession, b: UnifiedSession) {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}
export function pendingTargets(rows: UnifiedSession[]): PendingTarget[] {
  return rows
    .filter((s) => !isConfirmedSubagentSession(s) && waiting(s))
    .sort(newest)
    .flatMap<PendingTarget>((s) =>
      s.pendingInteractions?.length
        ? s.pendingInteractions.map((p) => ({
            sessionId: s.id,
            requestId: p.requestId,
          }))
        : [{ sessionId: s.id }],
    );
}
export function nextPending(
  targets: PendingTarget[],
  selected: string | null,
  current?: PendingTarget,
) {
  const i = targets.findIndex(
    (t) =>
      t.sessionId === selected &&
      (!current ||
        current.sessionId !== selected ||
        current.requestId === t.requestId),
  );
  if (i >= 0 && !current && targets[i + 1]?.sessionId === selected)
    return targets[i];
  return targets[i + 1] ?? targets[0];
}
interface Results {
  active: Set<string>;
  unread: Set<string>;
}
export function observeResults(
  last: Results,
  rows: UnifiedSession[],
  viewed: string | null,
  retired?: (id: string) => boolean,
): Results {
  // A bounded discovery snapshot can omit an active session until it finishes.
  const active = new Set(last.active),
    unread = new Set(last.unread);
  for (const s of rows) {
    if (isProgrammaticSource(s.source) || isConfirmedSubagentSession(s)) {
      active.delete(s.id);
      unread.delete(s.id);
      continue;
    }
    if (foregroundWaiting(s) || s.status === "running") {
      active.add(s.id);
      unread.delete(s.id);
    } else if (active.delete(s.id)) unread.add(s.id);
  }
  if (viewed) unread.delete(viewed);
  if (retired)
    for (const set of [active, unread])
      for (const id of set) if (retired(id)) set.delete(id);
  return { active, unread };
}
export type SessionProgress = Pick<
  UnifiedSession,
  "status" | "pendingInteractions" | "activeTurnId"
>;
export function applyProgress(
  row: UnifiedSession,
  changes?: Partial<SessionProgress>,
): UnifiedSession {
  if (!changes) return row;
  const pendingInteractions =
    changes.pendingInteractions ?? row.pendingInteractions;
  // Only a discovered session gets status from the transcript. For managed
  // sessions the owner's list controls status after an approval is resolved.
  const status =
    row.controlMode === "discovered"
      ? (changes.status ?? row.status)
      : row.status;
  const foregroundPendingCount = changes.pendingInteractions?.filter(
    (p) => !p.origin,
  ).length;
  return {
    ...row,
    ...(row.controlMode === "discovered" && "activeTurnId" in changes
      ? { activeTurnId: changes.activeTurnId }
      : {}),
    pendingInteractions,
    status:
      !row.observedRequestId &&
      foregroundPendingCount === 0 &&
      status.startsWith("waiting_")
        ? "running"
        : status,
  };
}
export function useUnreadResults(
  rows: UnifiedSession[],
  selected: string | null,
  retired?: (id: string) => boolean,
  streamObserver?: React.MutableRefObject<
    ((row: UnifiedSession) => void) | null
  >,
) {
  const [results, setResults] = useState<Results>(() => ({
    active: new Set(),
    unread: new Set(),
  }));
  useEffect(() => {
    const observe = () =>
      setResults((prior) =>
        observeResults(
          prior,
          rows,
          document.visibilityState === "hidden" ? null : selected,
          retired,
        ),
      );
    // React may batch a catch-up run and its completion in the same render.
    if (streamObserver)
      streamObserver.current = (row) => {
        const viewed = document.visibilityState === "hidden" ? null : selected;
        setResults((previous) =>
          observeResults(previous, [row], viewed, retired),
        );
      };
    observe();
    document.addEventListener("visibilitychange", observe);
    return () => {
      if (streamObserver) streamObserver.current = null;
      document.removeEventListener("visibilitychange", observe);
    };
  }, [rows, selected, retired, streamObserver]);
  return results.unread;
}
export function activityGroups(
  rows: UnifiedSession[],
  unread: Set<string>,
): SessionGroup[] {
  const groups: SessionGroup[] = [
    { key: "waiting", label: "Needs you", rows: [] },
    { key: "unread", label: "New results", rows: [] },
    { key: "running", label: "Running", rows: [] },
  ];
  for (const row of rows) {
    if (isConfirmedSubagentSession(row)) continue;
    if (waiting(row)) groups[0].rows.push(row);
    else if (unread.has(row.id)) groups[1].rows.push(row);
    else if (row.status === "running") groups[2].rows.push(row);
  }
  for (const group of groups) group.rows.sort(newest);
  return groups.filter((g) => g.rows.length);
}

interface ProjectHint {
  node?: string;
  root: string;
  cwd: string;
}
export function projectGroups(
  rows: UnifiedSession[],
  roots: ReadonlyMap<string, ProjectHint>,
): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const s of rows) {
    const machine = getSessionEndpointId(s);
    const hint = roots.get(s.id);
    const path = hint?.cwd === s.cwd ? hint.root : s.cwd;
    const key = JSON.stringify([machine, path]);
    if (!groups.has(key)) {
      const label =
        path?.split(/[\\/]/).filter(Boolean).at(-1) ||
        path ||
        "No working directory";
      groups.set(key, {
        key,
        label,
        path,
        machine: s.endpointName ?? (machine === "local" ? "Local" : machine),
        rows: [],
      });
    }
    groups.get(key)!.rows.push(s);
  }
  const result = Array.from(groups.values());
  // Prefer short folder names. Add just enough parent segments for same-name clones.
  const paths = result.map((g) => g.path?.split(/[\\/]/).filter(Boolean) ?? []);
  const machineOrder = new Map<string, number>();
  result.forEach((group, i) => {
    const owner = getSessionEndpointId(group.rows[0]);
    if (!machineOrder.has(owner)) machineOrder.set(owner, machineOrder.size);
    for (let count = 1; count <= paths[i].length; count++) {
      const suffix = paths[i].slice(-count).join("/");
      group.label = suffix;
      if (
        !paths.some(
          (other, j) =>
            i !== j &&
            owner === getSessionEndpointId(result[j].rows[0]) &&
            other.slice(-count).join("/") === suffix,
        )
      )
        break;
    }
  });
  result.sort(
    (a, b) =>
      machineOrder.get(getSessionEndpointId(a.rows[0]))! -
      machineOrder.get(getSessionEndpointId(b.rows[0]))!,
  );
  return result;
}

export function useProjectRoots(
  active: boolean,
  rows: UnifiedSession[],
  endpoints: EndpointPublicView[],
  refresh: number,
) {
  const [roots, setRoots] = useState<Map<string, ProjectHint>>(new Map());
  // A live status or title update must not trigger another filesystem walk.
  const locations = useMemo(
    () =>
      active
        ? JSON.stringify(
            rows
              .filter((s) => s.cwd)
              .map((s) => {
                const endpoint = getSessionEndpointId(s);
                const peer = endpoints.find((e) => e.id === endpoint);
                return {
                  id: s.id,
                  cwd: s.cwd,
                  endpoint,
                  node: peer?.nodeId,
                  connected: peer?.status === "connected",
                };
              })
              .sort((a, b) => a.id.localeCompare(b.id)),
          )
        : "",
    [active, rows, endpoints],
  );
  useEffect(() => {
    if (!locations) return;
    const controller = new AbortController();
    const { signal } = controller;
    const entries = JSON.parse(locations) as {
      id: string;
      cwd: string;
      endpoint: string;
      node?: string;
    }[];
    const batches = new Map<string, Map<string, string>>();
    for (const { id, endpoint } of entries) {
      if (!batches.has(endpoint)) batches.set(endpoint, new Map());
      batches
        .get(endpoint)!
        .set(
          endpoint === "local" ? id : id.slice(("ep:" + endpoint + ":").length),
          id,
        );
    }
    // Retain valid roots while a new row or a slow peer is resolving.
    setRoots(
      (prev) =>
        new Map(
          entries.flatMap(({ id, cwd, node }) => {
            const hint = prev.get(id);
            return hint && hint.cwd === cwd && hint.node === node
              ? [[id, hint] as const]
              : [];
          }),
        ),
    );
    for (const [machine, map] of batches) {
      const node = entries.find((s) => s.endpoint === machine)?.node;
      void (async () => {
        const ids = [...map.keys()];
        while (ids.length && !signal.aborted) {
          const batch = ids.splice(0, 50);
          const hints = await fetchSessionProjects(machine, batch, signal);
          if (signal.aborted) return;
          setRoots((prev) => {
            const next = new Map(prev);
            for (const local of batch) next.delete(map.get(local)!);
            for (const hint of hints) {
              const id = map.get(hint.id);
              if (id) next.set(id, { ...hint, node });
            }
            return next;
          });
        }
      })().catch(() => {
        /* Unavailable owners keep the last matching hint or cwd. */
      });
    }
    return () => controller.abort();
  }, [locations, refresh]);
  return roots;
}
