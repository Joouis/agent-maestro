import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { App } from "./App";
import * as api from "./api";
import type { EndpointPublicView, UnifiedSession } from "./types";
import { mergeEndpointSnapshot } from "./utils/endpointSnapshot";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/podium");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderLiveConversation(
  steerable = false,
  missingIdentity = false,
) {
  const ts = "2026-12-15T00:00:00Z";
  const row: UnifiedSession = {
    id: "codex:one",
    nativeId: "one",
    title: "Live conversation",
    agentId: "codex",
    source: "desktop",
    cwd: "/project",
    status: "running",
    controlMode: "discovered",
    createdAt: ts,
    updatedAt: ts,
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: steerable,
      steerTurn: steerable,
      approveInteraction: false,
      interruptTurn: false,
      configureSession: false,
      forkSession: false,
      renameSession: false,
      createSession: false,
    },
  };
  window.history.replaceState(null, "", "/podium?session=codex%3Aone");
  let nodeId = "first";
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/auth/status"))
      return Response.json({
        authenticated: true,
        authRequired: true,
        adminKeyConfigured: true,
      });
    if (missingIdentity && nodeId === "first" && url.includes("/endpoints"))
      return Response.json({}, { status: 503 });
    if (url.includes("/endpoints"))
      return Response.json({
        local: { nodeId },
        endpoints: [],
        federationAllowed: true,
      });
    if (url.endsWith("/agents"))
      return Response.json([
        {
          id: row.agentId,
          displayName: "Codex",
          installed: true,
          cliAvailable: true,
          storageReadable: true,
          warnings: [],
          capabilities: { ...row.capabilities, createSession: true },
        },
      ]);
    if (url.includes("/workspaces"))
      return Response.json({
        vscodeWorkspaces: [
          { path: row.cwd, name: "project", source: "vscode" },
        ],
        recentWorkspaces: [],
        allowOutsideWorkspaceAccess: false,
      });
    if (url.includes("/sessions?")) return Response.json([row]);
    if (url.includes("/sessions/")) return Response.json(row);
    return Response.json(url.includes("/pins") ? [] : null);
  });
  let global!: Stream, stream!: Stream;
  class Stream extends EventTarget {
    onopen?: () => void;
    close = vi.fn();
    constructor(url: string) {
      super();
      if (url.endsWith("/events")) global = this;
      else stream = this;
    }
    send(type: string, data: unknown) {
      this.dispatchEvent(
        new MessageEvent(type, { data: JSON.stringify(data) }),
      );
    }
  }
  vi.stubGlobal("EventSource", Stream);
  render(<App />);
  await waitFor(() => expect(stream).toBeDefined());
  await screen.findByLabelText("Message input");
  await act(async () => {
    global.onopen?.();
    stream.onopen?.();
    stream.send("replay_complete", {});
  });
  let seq = 0;
  return {
    row,
    stream,
    replace: (next = "replacement") => {
      missingIdentity = false;
      nodeId = next;
      global.onopen?.();
    },
    emit: (data: object) => stream.send("event", { ...data, ts, seq: ++seq }),
  };
}

it("retires the old transcript on primary replacement even with the same session id", async () => {
  const { emit, replace, stream } = await renderLiveConversation();
  act(() => emit({ type: "user_message", id: "p", text: "old primary" }));
  await screen.findByText("old primary");
  await act(async () => replace());
  await waitFor(() => expect(stream.close).toHaveBeenCalled());
  expect(screen.queryByText("old primary")).toBeNull();
  expect(location.search).not.toContain("session=");
});

async function startPendingChat(missingIdentity: boolean) {
  const { row, replace } = await renderLiveConversation(false, missingIdentity);
  const created = {
    session: {
      ...row,
      id: "codex:late",
      nativeId: "late",
      title: "Late response",
    },
  };
  let finish!: (outcome?: "success" | "failure") => void;
  const pending = new Promise<typeof created>((resolve, reject) => {
    finish = (outcome = "success") => {
      if (outcome === "failure") reject(new Error("Connection lost"));
      else resolve(created);
    };
  });
  const create = vi
    .spyOn(api, "createSession")
    .mockReturnValueOnce(pending)
    .mockResolvedValue(created);
  fireEvent.click(screen.getByText("New chat"));
  fireEvent.change(await screen.findByLabelText("Initial prompt"), {
    target: { value: "old prompt" },
  });
  const send = screen.getByRole("button", { name: "Start new chat" });
  await waitFor(() => expect(send).toHaveProperty("disabled", false));
  fireEvent.click(send);
  expect(create).toHaveBeenCalledTimes(1);
  return { create, send, replace, finish };
}

it.each([false, true])(
  "discards a New Chat response arriving from a retired primary (initial identity missing: %s)",
  async (missing) => {
    const { create, replace, finish } = await startPendingChat(missing);
    await act(async () => replace());
    await act(async () => finish());
    expect(create).toHaveBeenCalledTimes(1);
    expect(location.search).not.toContain("late");
    expect(screen.queryByText("Late response")).toBeNull();
    if (!missing) expect(screen.queryByLabelText("Initial prompt")).toBeNull();
  },
);

it.each(["success", "failure"] as const)(
  "reuses the New Chat request ID after reconnecting without an initial primary ID (late %s)",
  async (outcome) => {
    const { create, send, replace, finish } = await startPendingChat(true);
    await act(async () => replace("first"));
    await act(async () => finish(outcome));
    expect(create).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue("old prompt")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(
      /check the session list/i,
    );
    fireEvent.click(send);
    await waitFor(() => expect(location.search).toContain("late"));
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0].clientRequestId).toBeTruthy();
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
  },
);

it("does not authorize a steer based only on a legacy transcript's ID", async () => {
  const { emit } = await renderLiveConversation(true);
  act(() => emit({ type: "turn_status", turnId: "a", status: "running" }));
  fireEvent.change(screen.getByLabelText("Message input"), {
    target: { value: "hold" },
  });
  expect(screen.getByText(/Waiting for the active turn ID/)).toBeTruthy();
});

it("retains the newly started turn through an untagged prompt", async () => {
  const { emit } = await renderLiveConversation();
  act(() => {
    emit({ type: "turn_status", status: "running", turnId: "b" });
    emit({ type: "user_message", id: "p", text: "next" });
    emit({ type: "assistant_thinking", id: "thought", text: "working" });
    emit({ type: "turn_status", status: "idle", turnId: "a" });
  });
  expect(screen.getByRole("img", { name: "Working" })).toBeTruthy();
});

it("does not settle a newer edit on a delayed completion from another turn", async () => {
  const { emit } = await renderLiveConversation();
  act(() => {
    for (const turnId of ["a", "b"]) {
      emit({ type: "user_message", id: turnId, text: "edit " + turnId });
      emit({
        type: "tool_call",
        callId: turnId,
        turnId,
        kind: "file_edit",
        name: "Write",
        status: "running",
        input: { path: turnId },
      });
      emit({ type: "tool_result", callId: turnId, output: "ok" });
    }
    emit({ type: "turn_status", status: "idle", turnId: "a" });
  });
  expect(screen.getAllByText(/Files changed/)).toHaveLength(1);
  act(() => emit({ type: "turn_status", status: "idle", turnId: "b" }));
  expect(screen.getAllByText(/Files changed/)).toHaveLength(2);
});

it("keeps Podium data and streams closed on status failure and missing Admin setup", async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error("offline"));
  for (const configured of [false, true])
    fetcher.mockResolvedValueOnce(
      Response.json({
        authRequired: true,
        authenticated: false,
        adminKeyConfigured: configured,
      }),
    );
  const stream = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("EventSource", stream);
  render(<App />);
  await screen.findByText("Could not check access");
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByText("Agent Maestro: Set Admin API Key");
  expect(screen.queryByLabelText("Admin API Key")).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  await screen.findByLabelText("Admin API Key");
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(
    Array(3).fill("/api/v1/auth/status"),
  );
  expect(stream).not.toHaveBeenCalled();
});

it("keeps a verified view on a network interruption and locks it after an HTTP refusal", async () => {
  const statuses = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        authRequired: true,
        authenticated: true,
        adminKeyConfigured: true,
      }),
    )
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 504 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", (url: string) =>
    url.endsWith("/auth/status")
      ? statuses()
      : Promise.resolve(
          Response.json(
            url.includes("agents") || url.includes("sessions") ? [] : null,
          ),
        ),
  );
  let disconnect: () => void;
  vi.stubGlobal(
    "EventSource",
    class extends EventTarget {
      onerror?: () => void;
      constructor() {
        super();
        disconnect = () => this.onerror?.();
      }
      close() {}
    },
  );
  render(<App />);
  const filter = await screen.findByLabelText("Filter sessions");
  await waitFor(() => expect(disconnect).toBeTypeOf("function"));
  vi.useFakeTimers();
  const reconnect = async () => {
    act(() => disconnect());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
  };
  for (let i = 0; i < 3; i++) {
    await reconnect();
    expect(screen.getByLabelText("Filter sessions")).toBe(filter);
  }
  await reconnect();
  expect(screen.queryByLabelText("Filter sessions")).toBeNull();
  expect(screen.getByText("Could not check access")).toBeTruthy();
});

it("keeps a replacement seen during a delayed endpoint refresh without reviving a removed peer", () => {
  const a = { id: "first", nodeId: "A" } as EndpointPublicView;
  const b = { ...a, nodeId: "B" };
  const removed = { ...a, id: "second" };
  const original = new Map([
    [a.id, a],
    [removed.id, removed],
  ]);
  expect(mergeEndpointSnapshot(original, [b, removed], [a], new Set())).toEqual(
    [b],
  );
  expect(
    mergeEndpointSnapshot(original, [{ ...a, latencyMs: 6 }], [b], new Set()),
  ).toEqual([b]);
  expect(mergeEndpointSnapshot(original, [b], [a], new Set([a.id]))).toEqual(
    [],
  );
});
