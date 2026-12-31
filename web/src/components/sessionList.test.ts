import { expect, it } from "vitest";

import type { UnifiedSession } from "../types";
import { mergeSessionSnapshot, startSessionScan } from "./sessionList";

function row(id: string, title = id): UnifiedSession {
  return {
    id,
    title,
    status: "idle",
    controlMode: "discovered",
    updatedAt: "2026-12-15T00:00:00Z",
  } as UnifiedSession;
}

it("keeps newer stream rows, partial progress and completed edits ahead of an older list", () => {
  const edits = { ...row("edit", "Confirmed"), config: { model: "new" } };
  const active = row("active", "Live");
  const peer = row("ep:peer:codex:one");
  const changes = startSessionScan();
  changes.synced.add("peer");
  changes.updated.add(active.id);
  changes.titles.add(edits.id);
  changes.configs.add(edits.id);
  changes.progress.set(edits.id, { status: "running" });
  const merged = mergeSessionSnapshot(
    [active, peer, edits, row("old")],
    [
      row("active"),
      row("edit"),
      row("ep:peer:codex:old"),
      row("edit", "duplicate"),
    ],
    {
      changes,
      selected: null,
      created: new Set(),
      removed: new Map(),
      excluded: new Set(),
    },
  );
  expect(merged).toEqual([active, peer, { ...edits, status: "running" }]);
});

it("preserves live activity updates arriving during an in-flight snapshot scan", () => {
  const liveRow: UnifiedSession = {
    ...row("bg", "Live BG"),
    activity: {
      backgroundRunning: 1,
      subagentsRunning: 0,
      unknown: 0,
      evidence: "runtime",
    },
  };
  const changes = startSessionScan();
  changes.updated.add(liveRow.id);
  const merged = mergeSessionSnapshot([liveRow], [row("bg", "Stale BG")], {
    changes,
    selected: null,
    created: new Set(),
    removed: new Map(),
    excluded: new Set(),
  });
  expect(merged).toEqual([liveRow]);
});

it("limits a peer snapshot to its machine and retains selected and new conversations only while valid", () => {
  const local = row("codex:one"),
    selected = row("ep:peer:codex:one"),
    edited = row("ep:peer:codex:two"),
    created = row("ep:peer:codex:three"),
    removed = row("ep:peer:codex:four");
  const options = {
    endpointId: "peer",
    selected: selected.id,
    created: new Set([created.id, removed.id]),
    removed: new Map([[removed.id, {}]]),
    excluded: new Set<string>(),
    titles: new Set([edited.id]),
    configs: new Set<string>(),
  };
  const merged = mergeSessionSnapshot(
    [local, selected, edited, created, removed],
    [
      row(edited.id, "stale"),
      removed,
      row(local.id, "foreign"),
      row(edited.id),
    ],
    options,
  );
  expect(merged).toEqual([local, edited, selected, created]);
  expect(
    mergeSessionSnapshot(merged, [], {
      ...options,
      excluded: new Set(["peer"]),
    }),
  ).toEqual([local]);
});
