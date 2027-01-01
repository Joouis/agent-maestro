import {
  type EndpointPublicView,
  type UnifiedSession,
  getSessionEndpointId,
  isConfirmedSubagentSession,
} from "../types";
import { type SessionProgress, applyProgress } from "./sessionViews";

function newestFirst(a: UnifiedSession, b: UnifiedSession): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

export function upsertSession(
  rows: UnifiedSession[],
  incoming: UnifiedSession,
): UnifiedSession[] {
  return [...rows.filter((s) => s.id !== incoming.id), incoming].sort(
    newestFirst,
  );
}

/** Only changes arriving after a list request started can supersede its rows. */
export function startSessionScan() {
  return {
    updated: new Set<string>(),
    synced: new Set<string>(),
    progress: new Map<string, Partial<SessionProgress>>(),
    titles: new Set<string>(),
    configs: new Set<string>(),
  };
}

export function excludedEndpoints(
  endpoints: EndpointPublicView[],
  deleted: ReadonlySet<string>,
): Set<string> {
  const result = new Set(deleted);
  for (const ep of endpoints) if (!ep.enabled) result.add(ep.id);
  return result;
}

interface Fields {
  titles: ReadonlySet<string>;
  configs: ReadonlySet<string>;
  progress?: ReadonlyMap<string, Partial<SessionProgress>>;
}

export function mergeSessionFields(
  row: UnifiedSession,
  live: UnifiedSession | undefined,
  fields: Fields,
): UnifiedSession {
  let next = applyProgress(row, fields.progress?.get(row.id));
  if (live && fields.titles.has(row.id)) next = { ...next, title: live.title };
  if (live && fields.configs.has(row.id))
    next = { ...next, config: live.config };
  return next;
}

type SnapshotOptions = {
  selected: string | null;
  created: ReadonlySet<string>;
  removed: ReadonlyMap<string, unknown>;
  excluded: ReadonlySet<string>;
  preserveSubagents?: boolean;
} & (
  | { changes: ReturnType<typeof startSessionScan> }
  | ({ endpointId: string } & Fields)
);

/** A bounded snapshot replaces only its own scope. Omission never closes an open session. */
export function mergeSessionSnapshot(
  previous: UnifiedSession[],
  incoming: UnifiedSession[],
  options: SnapshotOptions,
): UnifiedSession[] {
  const { selected, created, removed, excluded, preserveSubagents } = options;
  const changes = "changes" in options ? options.changes : undefined;
  const fields = "changes" in options ? options.changes : options;
  const old = new Map(previous.map((s) => [s.id, s]));
  const rows = new Map<string, UnifiedSession>();
  const outside = (owner: string) =>
    "endpointId" in options && owner !== options.endpointId;
  for (const row of previous) {
    const owner = getSessionEndpointId(row);
    if (removed.has(row.id) || excluded.has(owner)) continue;
    if (
      outside(owner) ||
      changes?.updated.has(row.id) ||
      changes?.synced.has(owner)
    )
      rows.set(row.id, row);
  }
  for (const row of incoming) {
    const { id } = row;
    const owner = getSessionEndpointId(row);
    if (
      rows.has(id) ||
      removed.has(id) ||
      excluded.has(owner) ||
      outside(owner) ||
      changes?.synced.has(owner)
    )
      continue;
    rows.set(id, mergeSessionFields(row, old.get(id), fields));
  }
  for (const [id, row] of old) {
    if (
      (id === selected ||
        created.has(id) ||
        (preserveSubagents &&
          isConfirmedSubagentSession(row) &&
          (!row.lineage?.parentSessionId ||
            rows.has(row.lineage.parentSessionId)))) &&
      !rows.has(id) &&
      !removed.has(id) &&
      !excluded.has(getSessionEndpointId(row))
    )
      rows.set(id, row);
  }
  return [...rows.values()].sort(newestFirst);
}
