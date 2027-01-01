import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import * as api from "../api";
import type { EndpointPublicView, UnifiedSession } from "../types";
import {
  pinReference,
  pinTarget,
  sidebarEligible,
  useSessionPins,
  visits,
} from "./useSessionPins";

it("only rebinds peer pins to the paired machine, never to local or a reused endpoint", () => {
  const peer = {
    id: "new12345",
    nodeId: "node",
    enabled: true,
    status: "connected",
  } as EndpointPublicView;
  const pin = { sessionId: "codex:source", nodeId: "node" };
  expect(pinTarget(pin, [])).toBeUndefined();
  expect(pinTarget(pin, [{ ...peer, nodeId: "other" }])).toBeUndefined();
  expect(
    pinTarget(pin, [{ ...peer, status: "node_mismatch" }]),
  ).toBeUndefined();
  expect(pinTarget(pin, [peer])).toBe("ep:new12345:codex:source");
  expect(pinTarget({ sessionId: "codex:source" }, [peer])).toBe("codex:source");
  expect(
    pinReference(
      { id: "ep:new12345:codex:source", endpointId: peer.id } as UnifiedSession,
      [peer],
    ),
  ).toEqual(pin);
});
it("records at most three visits in user order", () => {
  const rows = ["a", "b", "c", "d"].map((id) => ({ id }) as UnifiedSession);
  let seen: UnifiedSession[] = [];
  for (const row of rows) seen = visits(seen, rows, row.id, () => false);
  // Mobile Back before the omitted shortcut's detail request completes.
  seen = visits(seen, [], "b", () => false);
  seen = visits(seen, [], null, () => false);
  expect(seen.map((s) => s.id)).toEqual(["b", "d", "c"]);
  expect(visits(seen, [], null, (id) => id === "d").map((s) => s.id)).toEqual([
    "b",
    "c",
  ]);
});

it("retains visits when first discovering the host identity and clears retired owners", () => {
  const spy = vi
    .spyOn(api, "fetchPins")
    .mockImplementation(() => new Promise(() => {}));
  const rows = ["a", "b"].map((id) => ({ id }) as UnifiedSession);
  const endpoints: EndpointPublicView[] = [];
  const retired = () => false;
  const { result, rerender, unmount } = renderHook(
    ({ node, id }: { node: string | undefined; id: string | null }) =>
      useSessionPins(true, node, endpoints, rows, id, 0, retired),
    {
      initialProps: {
        node: undefined as string | undefined,
        id: "a" as string | null,
      },
    },
  );
  rerender({ node: undefined, id: "b" });
  rerender({ node: "first", id: null });
  expect(result.current.recent.map((x) => x.id)).toEqual(["b", "a"]);
  rerender({ node: "replacement", id: null });
  expect(result.current.recent).toEqual([]);
  unmount();
  spy.mockRestore();
});

it("lets fast pins resolve past a slow peer and reports errors while learning primary identity", async () => {
  const pins = ["a", "b", "c", "d", "e"].map((sessionId) => ({ sessionId }));
  const list = vi.spyOn(api, "fetchPins").mockResolvedValue(pins);
  const get = vi
    .spyOn(api, "fetchSession")
    .mockImplementation(async (id) =>
      id === "a"
        ? new Promise<UnifiedSession>(() => {})
        : ({ id } as UnifiedSession),
    );
  let reject!: (err: Error) => void;
  const set = vi.spyOn(api, "setPin").mockImplementation(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  const endpoints: EndpointPublicView[] = [];
  const rows: UnifiedSession[] = [];
  const retired = () => false;
  const { result, rerender, unmount } = renderHook(
    ({ node }: { node: string | undefined }) =>
      useSessionPins(true, node, endpoints, rows, null, 0, retired),
    { initialProps: { node: undefined as string | undefined } },
  );
  try {
    await waitFor(() =>
      expect(result.current.sessions.some((s) => s.id === "e")).toBe(true),
    );
    act(() => result.current.toggle({ id: "extra" } as UnifiedSession));
    rerender({ node: "first" });
    await act(async () => reject(new api.ApiError(400, "Pin limit reached")));
    expect(result.current.error).toContain("Pin limit");
  } finally {
    unmount();
    list.mockRestore();
    get.mockRestore();
    set.mockRestore();
  }
});

it("sidebarEligible excludes any confirmed subagent across agents and lineage", () => {
  expect(
    sidebarEligible({
      id: "codex:sub1",
      agentId: "codex",
      source: "subagent",
    } as UnifiedSession),
  ).toBe(false);
  expect(
    sidebarEligible({
      id: "antigravity:sub2",
      agentId: "antigravity",
      source: "subagent",
    } as UnifiedSession),
  ).toBe(false);
  expect(
    sidebarEligible({
      id: "claude:sub3",
      agentId: "claude",
      source: "cli",
      lineage: { parentSessionId: "claude:p1", relation: "subagent" },
    } as UnifiedSession),
  ).toBe(false);
  expect(
    sidebarEligible({
      id: "codex:main",
      agentId: "codex",
      source: "cli",
    } as UnifiedSession),
  ).toBe(true);
});

it("pruneDeletedPins removes only explicitly deleted IDs without clearing unrelated unavailable pins", async () => {
  const peer = {
    id: "ep1",
    nodeId: "peer-node",
    enabled: false,
    status: "unreachable",
  } as EndpointPublicView;
  const list = vi
    .spyOn(api, "fetchPins")
    .mockResolvedValue([
      { sessionId: "codex:del" },
      { sessionId: "codex:keep" },
      { sessionId: "codex:peer-offline", nodeId: "peer-node" },
    ]);
  const get = vi
    .spyOn(api, "fetchSession")
    .mockImplementation(async (id) => ({ id }) as UnifiedSession);
  const rows = [
    { id: "codex:del" } as UnifiedSession,
    { id: "codex:keep" } as UnifiedSession,
  ];
  const endpoints = [peer];
  const retired = () => false;
  const { result, rerender, unmount } = renderHook(
    ({
      selected,
      listRows,
    }: {
      selected: string | null;
      listRows: UnifiedSession[];
    }) =>
      useSessionPins(
        true,
        "local-node",
        endpoints,
        listRows,
        selected,
        0,
        retired,
      ),
    {
      initialProps: { selected: "codex:del" as string | null, listRows: rows },
    },
  );
  try {
    await waitFor(() =>
      expect(result.current.byId.has("codex:del")).toBe(true),
    );
    expect(result.current.recent.some((s) => s.id === "codex:del")).toBe(true);
    expect(result.current.unavailable.length).toBe(1);

    act(() => {
      result.current.pruneDeletedPins(["codex:del"]);
    });
    // Selected session and rows update as App clears the deleted session.
    rerender({ selected: null, listRows: [rows[1]] });

    expect(result.current.byId.has("codex:del")).toBe(false);
    expect(result.current.byId.has("codex:keep")).toBe(true);
    expect(result.current.recent.some((s) => s.id === "codex:del")).toBe(false);
    // Disabled/offline peer pin remains intact in unavailable pins.
    expect(result.current.unavailable).toEqual([
      { sessionId: "codex:peer-offline", nodeId: "peer-node" },
    ]);
  } finally {
    unmount();
    list.mockRestore();
    get.mockRestore();
  }
});

it("keeps deleted sessions filtered across fetchPins refreshes and in-flight setPin responses until cleared", async () => {
  const peer = {
    id: "ep1",
    nodeId: "peer-node",
    enabled: true,
    status: "connected",
  } as EndpointPublicView;
  const staleServerPins = [
    { sessionId: "codex:del" },
    { sessionId: "codex:peer-del", nodeId: "peer-node" },
    { sessionId: "codex:keep" },
  ];
  const list = vi.spyOn(api, "fetchPins").mockResolvedValue(staleServerPins);
  const get = vi
    .spyOn(api, "fetchSession")
    .mockRejectedValue(new api.ApiError(404, "Not found"));
  let resolveSetPin!: (pins: api.SessionPin[]) => void;
  const set = vi.spyOn(api, "setPin").mockImplementation(
    () =>
      new Promise<api.SessionPin[]>((resolve) => {
        resolveSetPin = resolve;
      }),
  );
  const initialRows = [
    { id: "codex:del" } as UnifiedSession,
    { id: "ep:ep1:codex:peer-del", endpointId: "ep1" } as UnifiedSession,
    { id: "codex:keep" } as UnifiedSession,
    { id: "codex:other" } as UnifiedSession,
  ];
  const endpoints = [peer];
  const retired = () => false;
  const { result, rerender, unmount } = renderHook(
    ({
      listRows,
      revision,
      eps,
    }: {
      listRows: UnifiedSession[];
      revision: number;
      eps: EndpointPublicView[];
    }) =>
      useSessionPins(
        true,
        "local-node",
        eps,
        listRows,
        null,
        revision,
        retired,
      ),
    { initialProps: { listRows: initialRows, revision: 0, eps: endpoints } },
  );
  try {
    await waitFor(() => {
      expect(result.current.byId.has("codex:del")).toBe(true);
      expect(result.current.byId.has("ep:ep1:codex:peer-del")).toBe(true);
    });

    // Start an in-flight setPin for another session before deletions arrive.
    act(() => {
      result.current.toggle({ id: "codex:other" } as UnifiedSession);
    });

    // Delete both local and remote sessions (e.g. deleted directly on paired owner).
    act(() => {
      result.current.pruneDeletedPins(["codex:del", "ep:ep1:codex:peer-del"]);
    });
    const remainingRows = [initialRows[2], initialRows[3]];
    rerender({ listRows: remainingRows, revision: 0, eps: endpoints });

    // Stale in-flight setPin resolves with the old pins still present.
    await act(async () => {
      resolveSetPin([...staleServerPins, { sessionId: "codex:other" }]);
    });
    expect(result.current.byId.has("codex:del")).toBe(false);
    expect(result.current.byId.has("ep:ep1:codex:peer-del")).toBe(false);
    expect(result.current.unavailable).toEqual([]);

    // Subsequent fetchPins refresh (e.g. visibilitychange/SSE reconnect) still omits them.
    rerender({ listRows: remainingRows, revision: 1, eps: endpoints });
    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    expect(result.current.byId.has("codex:del")).toBe(false);
    expect(result.current.byId.has("ep:ep1:codex:peer-del")).toBe(false);
    expect(result.current.unavailable).toEqual([]);

    // Even if the peer temporarily disconnects, the pruned remote pin stays suppressed.
    const offlinePeer = { ...peer, status: "unreachable" as const };
    rerender({ listRows: remainingRows, revision: 2, eps: [offlinePeer] });
    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(3),
    );
    expect(result.current.unavailable).toEqual([]);

    // Re-adding the same peer (same nodeId) with a brand-new endpoint ID must keep
    // the deleted remote pin suppressed across refreshes until cleared under the new ID.
    const readdedPeer = {
      id: "ep2",
      nodeId: "peer-node",
      enabled: true,
      status: "connected",
    } as EndpointPublicView;
    rerender({ listRows: remainingRows, revision: 3, eps: [readdedPeer] });
    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(4),
    );
    expect(result.current.byId.has("ep:ep2:codex:peer-del")).toBe(false);
    expect(result.current.unavailable).toEqual([]);

    // Clearing via the new federated ID clears the old stable-reference marker too.
    act(() => {
      result.current.clearPrunedSessionId("codex:del");
      result.current.clearPrunedSessionId("ep:ep2:codex:peer-del");
    });
    rerender({
      listRows: [
        initialRows[0],
        { id: "ep:ep2:codex:peer-del", endpointId: "ep2" } as UnifiedSession,
        initialRows[2],
        initialRows[3],
      ],
      revision: 4,
      eps: [readdedPeer],
    });
    await waitFor(() => {
      expect(result.current.byId.has("codex:del")).toBe(true);
      expect(result.current.byId.has("ep:ep2:codex:peer-del")).toBe(true);
    });
  } finally {
    unmount();
    list.mockRestore();
    get.mockRestore();
    set.mockRestore();
  }
});
