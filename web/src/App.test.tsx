import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import Markdown from "react-markdown";
import { afterEach, expect, it, vi } from "vitest";

import { version } from "../../package.json";
import { App, downgradeTaskSnapshotOnDisconnect } from "./App";
import * as api from "./api";
import type {
  EndpointPublicView,
  SessionTaskSnapshot,
  UnifiedSession,
} from "./types";
import { mergeEndpointSnapshot } from "./utils/endpointSnapshot";

vi.mock("react-markdown", { spy: true });

afterEach(() => {
  cleanup();
  document.head.querySelector('meta[name="podium-build"]')?.remove();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/podium");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderLiveConversation({
  agentId = "codex",
  steerable = false,
  missingIdentity = false,
  mode = "running",
  peer = false,
  federationAllowed = true,
  endpointsPending,
  managed = false,
  pendingMetadata = false,
  hostPage,
  hostVersion = version,
  forkable = false,
  deletable,
}: {
  agentId?: "codex" | "copilot" | "antigravity";
  steerable?: boolean;
  missingIdentity?: boolean;
  mode?: "running" | "idle" | "replaying";
  peer?: boolean;
  federationAllowed?: boolean;
  endpointsPending?: Promise<void>;
  managed?: boolean;
  pendingMetadata?: boolean;
  hostPage?: () => Response | Promise<Response>;
  hostVersion?: string;
  forkable?: boolean;
  deletable?: boolean;
} = {}) {
  if (hostPage) {
    const meta = document.createElement("meta");
    meta.name = "podium-build";
    meta.content = "ab123456";
    document.head.append(meta);
  }
  const machine = {
    id: "peer1234",
    baseUrl: "https://peer.example.com",
    hasApiKey: true,
    name: "Other",
    nodeId: "second",
    version: "99.0.0",
    status: "connected",
    enabled: true,
  };
  const ts = "2026-12-15T00:00:00Z";
  const row: UnifiedSession = {
    id: (peer ? "ep:peer1234:" : "") + agentId + ":one",
    nativeId: "one",
    title: "Live conversation",
    agentId,
    source: agentId === "copilot" ? "cli" : "desktop",
    cwd: "/project",
    status: mode === "running" ? "running" : "idle",
    controlMode: managed ? "managed" : "discovered",
    createdAt: ts,
    updatedAt: ts,
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: managed || steerable || mode === "idle",
      steerTurn: steerable,
      approveInteraction: false,
      interruptTurn: false,
      configureSession: false,
      forkSession: forkable,
      renameSession: mode === "idle",
      ...(deletable !== undefined ? { deleteSession: deletable } : {}),
      createSession: false,
    },
  };
  window.history.replaceState(
    null,
    "",
    "/podium?session=" + encodeURIComponent(row.id),
  );
  let nodeId = "first";
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/podium" && hostPage) return hostPage();
    if (url.endsWith("/auth/status"))
      return Response.json({
        authenticated: true,
        authRequired: true,
        adminKeyConfigured: true,
      });
    if (missingIdentity && nodeId === "first" && url.includes("/endpoints"))
      return Response.json({}, { status: 503 });
    if (url.includes("/endpoints")) {
      if (endpointsPending) {
        await endpointsPending;
      }
      return Response.json({
        local: { nodeId, version: hostVersion },
        endpoints: peer ? [machine] : [],
        federationAllowed,
        ...(federationAllowed
          ? {}
          : { federationReason: "admin_key_required" as const }),
      });
    }
    if (url.split("?")[0] === "/api/v1/agents")
      return Response.json([
        {
          id: row.agentId,
          displayName:
            agentId === "copilot"
              ? "Copilot"
              : agentId === "antigravity"
                ? "Antigravity"
                : "Codex",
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
    if (url.includes("/sessions?"))
      return Response.json(pendingMetadata ? [] : [row]);
    if (pendingMetadata && url.includes("/sessions/"))
      return new Promise<Response>(() => {});
    if (mode === "replaying" && url.includes("externalReply=1"))
      return Response.json({
        ...row,
        lockState: "busy",
        capabilities: { ...row.capabilities, replyToExternalSession: true },
        externalReplyToken: "offer",
        externalReplyContext: "same-client",
      });
    if (url.includes("/sessions/")) return Response.json(row);
    return Response.json(url.includes("/pins") ? [] : null);
  });
  let global!: Stream, stream!: Stream;
  class Stream extends EventTarget {
    onopen?: () => void;
    onerror?: () => void;
    close = vi.fn();
    constructor(readonly url: string) {
      super();
      if (url.split("?")[0].endsWith("/api/v1/events")) global = this;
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
  if (!pendingMetadata) await screen.findByLabelText("Message input");
  await act(async () => {
    global.onopen?.();
    stream.onopen?.();
    if (mode !== "replaying") stream.send("replay_complete", {});
  });
  let seq = 0;
  return {
    row,
    global,
    currentGlobal: () => global,
    currentStream: () => stream,
    machine,
    stream,
    replace: (next = "replacement") => {
      missingIdentity = false;
      nodeId = next;
      global.onopen?.();
    },
    emit: (data: object) => stream.send("event", { ...data, ts, seq: ++seq }),
  };
}

it("keeps zero-clutter single-host UI when no remote endpoints are paired while exposing Endpoints", async () => {
  await renderLiveConversation();
  expect(screen.queryByTestId("endpoint-filter-strip")).toBeNull();
  expect(screen.queryByTestId("session-endpoint-badge")).toBeNull();
  fireEvent.click(screen.getByText("New chat"));
  expect(screen.queryByTestId("new-chat-endpoint-select")).toBeNull();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  );
  expect(await screen.findByTestId("open-add-endpoint-button")).toBeTruthy();
});

it("does not render Endpoints before initial endpoint access discovery settles", async () => {
  let resolveEndpoints!: () => void;
  const pending = new Promise<void>((resolve) => {
    resolveEndpoints = resolve;
  });
  await renderLiveConversation({ endpointsPending: pending });
  expect(
    screen.queryByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  ).toBeNull();
  await act(async () => {
    resolveEndpoints();
  });
  expect(
    await screen.findByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  ).toBeTruthy();
});

it("shows the Admin API Key required notice in Endpoints when federationReason is admin_key_required", async () => {
  await renderLiveConversation({ federationAllowed: false });
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  );
  expect(
    await screen.findByTestId("federation-key-required-notice"),
  ).toBeTruthy();
});

it.each([true, false])(
  "hides peer controls and clears remote selection if reconnecting to a pre-GA host with federation disabled (list ready: %s)",
  async (listReady) => {
    const { replace } = await renderLiveConversation({
      peer: true,
      mode: "idle",
      managed: true,
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Manage remote Agent Maestro endpoints",
      }),
    );
    await screen.findByTestId("endpoints-modal");
    const { local } = await api.fetchEndpoints();
    vi.spyOn(api, "fetchEndpoints").mockResolvedValue({
      local,
      endpoints: [],
      federationAllowed: false,
      federationReason: "disabled" as unknown as "admin_key_required",
    });
    if (listReady) vi.spyOn(api, "fetchSessions").mockResolvedValue([]);
    else
      vi.spyOn(api, "fetchSessions").mockRejectedValue(
        new api.ApiError(503, "Temporarily unavailable"),
      );
    vi.spyOn(api, "fetchSession").mockRejectedValue(
      new api.ApiError(503, "Unavailable"),
    );
    await act(async () => replace("first"));
    expect(location.search).not.toContain("session=");
    expect(screen.queryByText("Live conversation")).toBeNull();
    expect(screen.queryByTestId("endpoint-filter-strip")).toBeNull();
    expect(screen.queryByTestId("endpoints-modal")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "Manage remote Agent Maestro endpoints",
      }),
    ).toBeNull();
  },
);

it.each(["this tab", "another tab"])(
  "does not reuse peer controls after sign-out from %s while discovery is pending",
  async (source) => {
    let signOut!: { onmessage?: () => void };
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        onmessage?: () => void;
        constructor(name: string) {
          if (name === "podium:sign-out") signOut = this;
        }
        postMessage() {}
        close() {}
      },
    );
    const { machine } = await renderLiveConversation({ peer: true });
    const manage = () =>
      screen.queryByRole("button", {
        name: "Manage remote Agent Maestro endpoints",
      });
    expect(manage()).toBeTruthy();
    let completeEdit: (() => void) | undefined;
    if (source === "another tab") {
      const edit = vi.spyOn(api, "updateEndpoint").mockImplementation(
        () =>
          new Promise((resolve) => {
            completeEdit = () =>
              resolve({ ...machine, name: "Edited" } as EndpointPublicView);
          }),
      );
      fireEvent.click(manage()!);
      fireEvent.click(await screen.findByTitle("Edit endpoint"));
      fireEvent.change(screen.getByLabelText("Display Name"), {
        target: { value: "Edited" },
      });
      fireEvent.click(screen.getByTestId("save-endpoint-button"));
      await waitFor(() => expect(edit).toHaveBeenCalledOnce());
    }
    vi.spyOn(api, "logoutSession").mockResolvedValue({ authenticated: false });
    vi.spyOn(api, "fetchAuthStatus").mockResolvedValueOnce({
      authRequired: true,
      adminKeyConfigured: true,
      authenticated: false,
    });
    expect(screen.getByTestId("endpoint-filter-strip")).toBeTruthy();
    if (source === "this tab") {
      fireEvent.click(screen.getByRole("button", { name: "Podium options" }));
      fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm sign out" }));
    } else await act(async () => signOut.onmessage!());
    const input = await screen.findByLabelText("Admin API Key");
    vi.spyOn(api, "loginWithAdminKey").mockResolvedValue({
      authenticated: true,
    });
    vi.spyOn(api, "fetchEndpoints").mockImplementation(
      () => new Promise(() => {}),
    );
    fireEvent.change(input, { target: { value: "fixture" } });
    fireEvent.submit(input.closest("form")!);
    await screen.findByRole("button", { name: "Podium options" });
    await act(async () => completeEdit?.());
    expect(manage()).toBeNull();
    expect(screen.queryByTestId("endpoint-filter-strip")).toBeNull();
    fireEvent.click(
      document.querySelector<HTMLButtonElement>("[data-new-chat-trigger]")!,
    );
    expect(screen.queryByTestId("new-chat-endpoint-select")).toBeNull();
  },
);

it("keeps the machine filter when peers are enabled", async () => {
  await renderLiveConversation({ peer: true });
  expect(screen.getByTestId("endpoint-filter-strip")).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  ).toBeTruthy();
});

function hostHtml(build?: string) {
  const marker = build ? `<meta name="podium-build" content="${build}">` : "";
  return new Response(
    `<title>Podium — Agent Maestro</title>${marker}<div id="root"></div>`,
    {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    },
  );
}

it("checks the serving host on first connection and manual list refresh", async () => {
  const hostPage = vi.fn(() => hostHtml("other"));
  await renderLiveConversation({ hostPage });
  const doctor = document.querySelector<HTMLButtonElement>(
    "[data-doctor-trigger]",
  )!;
  expect(doctor).toBeTruthy();
  expect(hostPage).toHaveBeenCalledOnce();
  expect(doctor.getAttribute("aria-label")).toMatch(/update available/i);

  hostPage.mockImplementation(() => hostHtml("ab123456"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh sessions" }));
  await waitFor(() => expect(doctor.getAttribute("aria-label")).toBe("Doctor"));
  expect(hostPage).toHaveBeenCalledTimes(2);
});

it("retries a failed build check after five seconds and stops after one retry", async () => {
  const hostPage = vi.fn(() => hostHtml("ab123456"));
  const { global } = await renderLiveConversation({ hostPage });
  const doctor = document.querySelector<HTMLButtonElement>(
    "[data-doctor-trigger]",
  )!;
  expect(doctor).toBeTruthy();
  vi.useFakeTimers();
  hostPage
    .mockClear()
    .mockImplementationOnce(() => {
      throw new TypeError("offline");
    })
    .mockImplementation(() => hostHtml("other"));
  await act(async () => global.onopen?.());
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(hostPage).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(hostPage).toHaveBeenCalledTimes(2);
  expect(doctor.getAttribute("aria-label")).toMatch(/update available/i);

  hostPage
    .mockClear()
    .mockImplementation(() => new Response(null, { status: 503 }));
  await act(async () => global.onopen?.());
  await act(async () => vi.advanceTimersByTimeAsync(16_000));
  expect(hostPage).toHaveBeenCalledTimes(2);
  expect(doctor.getAttribute("aria-label")).toMatch(/update available/i);
});

it("cancels pending build retries on refresh, backgrounding and unmount", async () => {
  const hostPage = vi.fn(() => hostHtml("ab123456"));
  const { global } = await renderLiveConversation({ hostPage });
  vi.useFakeTimers();
  const unavailable = () => new Response(null, { status: 503 });
  hostPage.mockClear().mockImplementationOnce(unavailable);
  await act(async () => global.onopen?.());
  await act(async () => global.onopen?.());
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(hostPage).toHaveBeenCalledTimes(2);

  const visibility = vi.spyOn(document, "visibilityState", "get");
  hostPage.mockImplementationOnce(unavailable);
  await act(async () => global.onopen?.());
  visibility.mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(hostPage).toHaveBeenCalledTimes(3);

  visibility.mockReturnValue("visible");
  hostPage.mockImplementationOnce(unavailable);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  cleanup();
  await vi.advanceTimersByTimeAsync(5000);
  expect(hostPage).toHaveBeenCalledTimes(4);
});

it("checks the serving host on Doctor open, resume and global reconnect without reloading", async () => {
  const hostPage = vi.fn(() => hostHtml("ab123456"));
  const { global } = await renderLiveConversation({ peer: true, hostPage });
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const trigger = screen.getByRole("button", { name: "Doctor" });
  hostPage.mockClear();
  fireEvent.click(trigger);
  await waitFor(() => expect(hostPage).toHaveBeenCalledOnce());
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close Doctor" }));
  hostPage.mockImplementation(() => hostHtml("cd123456"));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(
    await screen.findByRole("button", {
      name: /^Doctor \(.*update available.*\)$/i,
    }),
  ).toBe(trigger);
  fireEvent.click(trigger);
  await screen.findByRole("button", { name: "Update" });
  hostPage.mockImplementation(() => hostHtml("ab123456"));
  await act(async () => global.onopen?.());
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull(),
  );
  expect(trigger.getAttribute("aria-label")).toBe("Doctor");
  expect(reload).not.toHaveBeenCalled();
});

it("keeps a verified update through a failed recheck until the host matches", async () => {
  const hostPage = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(hostHtml("ab123456"))
    .mockResolvedValueOnce(hostHtml("other"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    .mockResolvedValueOnce(hostHtml("ab123456"));
  const { global } = await renderLiveConversation({ hostPage });
  fireEvent.click(document.querySelector("[data-doctor-trigger]")!);
  const update = await screen.findByRole("button", { name: "Update" });
  for (let i = 0; i < 2; i++) {
    await act(async () => global.onopen?.());
    expect(screen.getByRole("button", { name: "Update" })).toBe(update);
  }
  await act(async () => global.onopen?.());
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
});

it("offers Update for a rollback to a host without a build marker", async () => {
  await renderLiveConversation({
    hostVersion: "2.0.0",
    hostPage: () => hostHtml(),
  });
  fireEvent.click(document.querySelector("[data-doctor-trigger]")!);
  expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
});

it("detects a same-version rollback to a different entry before build IDs", async () => {
  await renderLiveConversation({
    hostPage: () =>
      new Response(
        '<title>Podium — Agent Maestro</title><div id="root"></div><script type="module" src="/podium/assets/index-old.js"></script>',
        { headers: { "Content-Type": "text/html" } },
      ),
  });
  fireEvent.click(document.querySelector("[data-doctor-trigger]")!);
  expect(await screen.findByRole("button", { name: "Update" })).toBeTruthy();
});

it("ignores an offline host, login HTML and superseded checks", async () => {
  let finish!: (value: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const hostPage = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(hostHtml("ab123456"))
    .mockReturnValueOnce(delayed)
    .mockResolvedValueOnce(hostHtml("ab123456"))
    .mockResolvedValueOnce(
      new Response("<title>Sign in</title>", {
        headers: { "Content-Type": "text/html" },
      }),
    )
    .mockRejectedValueOnce(new Error("offline"));
  const { global } = await renderLiveConversation({
    hostVersion: "9.9.9",
    hostPage,
  });
  hostPage.mockClear();
  fireEvent.click(document.querySelector("[data-doctor-trigger]")!);
  await waitFor(() => expect(hostPage).toHaveBeenCalledOnce());
  await act(async () => global.onopen?.());
  await act(async () => finish(hostHtml("00000000")));
  expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /update available/i }),
    ).toBeNull();
  }
  expect(hostPage).toHaveBeenCalledTimes(4);
});

it("keeps an unsent reply when the user cancels Update", async () => {
  await renderLiveConversation({
    mode: "idle",
    hostPage: () => hostHtml("cd123456"),
  });
  const reload = vi
    .spyOn(window.location, "reload")
    .mockImplementation(() => {});
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirm);
  const input = await screen.findByPlaceholderText("Work with Codex");
  fireEvent.change(input, { target: { value: "draft" } });
  fireEvent.click(document.querySelector("[data-doctor-trigger]")!);
  const action = await screen.findByRole("button", { name: "Update" });
  fireEvent.click(action);
  expect(confirm).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
  expect(input).toHaveProperty("value", "draft");
  fireEvent.click(action);
  expect(reload).toHaveBeenCalledOnce();
});

it("retires the old transcript on primary replacement even with the same session id", async () => {
  const { emit, replace, stream } = await renderLiveConversation();
  act(() => emit({ type: "user_message", id: "p", text: "old primary" }));
  await screen.findByText("old primary");
  await act(async () => replace());
  await waitFor(() => expect(stream.close).toHaveBeenCalled());
  expect(screen.queryByText("old primary")).toBeNull();
  expect(location.search).not.toContain("session=");
});

it("never checks an uncertain draft on a replacement primary with the same session id", async () => {
  const { stream, replace } = await renderLiveConversation({
    mode: "replaying",
  });
  act(() => stream.send("replay_complete", {}));
  const input = await screen.findByPlaceholderText("Work with Codex");
  vi.spyOn(api, "sendSessionMessage").mockRejectedValue(
    new Error("lost response"),
  );
  const check = vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
  fireEvent.change(input, { target: { value: "original host only" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("Check again");
  expect(check).toHaveBeenCalledOnce();
  check.mockClear();
  await act(async () => replace());
  await waitFor(() => expect(stream.close).toHaveBeenCalled());
  expect(check).not.toHaveBeenCalled();
});

async function startPendingChat(missingIdentity: boolean) {
  const { row, replace, emit, currentGlobal } = await renderLiveConversation({
    missingIdentity,
  });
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
  return { create, send, replace, finish, emit, currentGlobal };
}

it.each([true, false])(
  "only restores a removed New Chat before its prompt reaches history (recorded: %s)",
  async (recorded) => {
    const { finish, emit, currentGlobal, create } =
      await startPendingChat(false);
    await act(async () => finish());
    expect(screen.getByTestId("optimistic-user-bubble")).toBeTruthy();
    act(() => {
      if (recorded)
        emit({ type: "user_message", id: "echo", text: "old prompt" });
      currentGlobal().send("session_removed", {
        type: "session_removed",
        sessionId: "codex:late",
      });
    });
    if (recorded) expect(screen.queryByLabelText("Initial prompt")).toBeNull();
    else
      expect(await screen.findByLabelText("Initial prompt")).toHaveProperty(
        "value",
        "old prompt",
      );
    expect(create).toHaveBeenCalledOnce();
  },
);

it("returns to the same New Chat draft after visiting another session and the list", async () => {
  await renderLiveConversation({ mode: "idle" });
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  const prompt = await screen.findByLabelText("Initial prompt");
  fireEvent.change(prompt, { target: { value: "Keep my prompt" } });
  fireEvent.click(document.querySelector('[data-session-row="codex:one"]')!);
  await screen.findByLabelText("Message input");
  fireEvent.click(screen.getByRole("button", { name: "Back to sessions" }));
  expect(screen.queryByLabelText("Message input")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  expect(screen.getByLabelText("Initial prompt")).toHaveProperty(
    "value",
    "Keep my prompt",
  );
});

it("a late creation clears the parked draft without selecting its new session", async () => {
  const { finish, create } = await startPendingChat(false);
  fireEvent.click(document.querySelector('[data-session-row="codex:one"]')!);
  await act(async () => finish());
  expect(screen.getByText("Late response")).toBeTruthy();
  expect(screen.queryByLabelText("Initial prompt")).toBeNull();
  expect(location.search).toContain("codex%3Aone");
  expect(create).toHaveBeenCalledOnce();
});

it("adds a late New Chat success without navigating away from the session list", async () => {
  const { finish } = await startPendingChat(false);
  fireEvent.click(screen.getByRole("button", { name: "Back to sessions" }));
  await act(async () => finish());
  expect(screen.getByText("Late response")).toBeTruthy();
  expect(screen.queryByLabelText("Initial prompt")).toBeNull();
  expect(location.search).not.toContain("session=");
});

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
  const { emit } = await renderLiveConversation({ steerable: true });
  act(() => emit({ type: "turn_status", turnId: "a", status: "running" }));
  fireEvent.change(screen.getByLabelText("Message input"), {
    target: { value: "hold" },
  });
  expect(screen.getByText(/Waiting for the active turn ID/)).toBeTruthy();
});

it("keeps observed Copilot status in sync when a model step arrives after the session update", async () => {
  const { global, row, emit } = await renderLiveConversation({
    agentId: "copilot",
  });
  const upsert = (status: UnifiedSession["status"]) =>
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: row.id,
        session: { ...row, status },
      });
    });
  const turnId = "copilot-interaction:a";
  const step = (status: "running" | "idle") =>
    act(() => emit({ type: "turn_status", turnId, status }));
  act(() => emit({ type: "user_message", id: "a", turnId, text: "Review" }));
  step("idle");
  expect(screen.getByText("Working…")).toBeTruthy();
  upsert("idle");
  step("running");
  step("idle");
  expect(screen.queryByText("Working…")).toBeNull();
  expect(screen.queryByTitle("Running")).toBeNull();
  upsert("running");
  expect(screen.getByText("Working…")).toBeTruthy();
  act(() => emit({ type: "turn_status", status: "idle", sessionEnded: true }));
  expect(screen.queryByText("Working…")).toBeNull();
  expect(screen.queryByTitle("Running")).toBeNull();
});

it("keeps the running cue if an unowned idle arrives before a named Codex prompt", async () => {
  const { emit } = await renderLiveConversation();
  act(() => {
    emit({ type: "turn_status", status: "running", turnId: "B" });
    emit({ type: "turn_status", status: "idle" });
  });
  expect(screen.getByText("Working…")).toBeTruthy();
  act(() => emit({ type: "turn_status", status: "idle", turnId: "B" }));
  expect(screen.queryByText("Working…")).toBeNull();
});

it("retains the newly started turn through an untagged prompt", async () => {
  const { emit } = await renderLiveConversation();
  act(() => {
    emit({ type: "turn_status", status: "running", turnId: "b" });
    emit({ type: "user_message", id: "p", text: "next" });
    emit({ type: "assistant_thinking", id: "thought", text: "working" });
    emit({ type: "turn_status", status: "idle", turnId: "a" });
  });
  expect(screen.getByText("Working…")).toBeTruthy();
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
  const a = {
    id: "first",
    name: "Old Name",
    baseUrl: "https://old.example",
    nodeId: "A",
    hasApiKey: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as EndpointPublicView;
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
  // A status event during refresh preserves newer config from the snapshot while keeping live status.
  const renamedInSnapshot = {
    ...a,
    name: "New Name",
    baseUrl: "https://new.example",
    updatedAt: "2026-01-02T00:00:00Z",
  };
  expect(
    mergeEndpointSnapshot(
      original,
      [{ ...a, latencyMs: 12, status: "connected" }],
      [renamedInSnapshot],
      new Set(),
    ),
  ).toEqual([{ ...renamedInSnapshot, latencyMs: 12, status: "connected" }]);
  // An explicit config edit made locally after request start still beats a stale snapshot.
  const editedLocally = {
    ...a,
    name: "Local Edit",
    updatedAt: "2026-01-03T00:00:00Z",
  };
  expect(
    mergeEndpointSnapshot(original, [editedLocally], [a], new Set()),
  ).toEqual([editedLocally]);
});

it("retains the selected transcript when a bounded refresh omits it and detail lookup fails", async () => {
  const { emit, row, replace } = await renderLiveConversation();
  act(() =>
    emit({ type: "user_message", id: "first", text: "Active transcript" }),
  );
  await screen.findByText("Active transcript");
  vi.spyOn(api, "fetchSessions").mockResolvedValue([]);
  const lookup = vi
    .spyOn(api, "fetchSession")
    .mockRejectedValueOnce(new api.ApiError(503, "Temporarily unavailable"));
  await act(async () => replace("first"));
  expect(lookup).toHaveBeenCalledWith(row.id);
  expect(screen.queryByText("Active transcript")).toBeTruthy();
  lookup.mockRejectedValueOnce(new api.ApiError(404, "Removed"));
  await act(async () => replace("first"));
  expect(screen.queryByText("Active transcript")).toBeNull();
  expect(location.search).not.toContain("session=");
});

it("reveals the opening history and steps together, then streams live messages immediately", async () => {
  const { stream, emit } = await renderLiveConversation({ mode: "replaying" });
  act(() => emit({ type: "user_message", id: "old", text: "Earlier prompt" }));
  act(() =>
    emit({
      type: "tool_call",
      kind: "command",
      name: "Shell",
      callId: "a",
      status: "running",
    }),
  );
  expect(screen.queryByText("Earlier prompt")).toBeNull();
  expect(screen.getByText("Loading transcript...")).toBeTruthy();
  expect(document.querySelector("[data-reading-group]")).toBeNull();
  act(() => emit({ type: "tool_result", callId: "a", output: "ok" }));
  act(() => stream.send("replay_complete", {}));
  expect(screen.getByText("Earlier prompt")).toBeTruthy();
  expect(document.querySelector("[data-reading-group]")).toBeTruthy();
  expect(screen.queryByText("Loading transcript...")).toBeNull();
  act(() => emit({ type: "user_message", id: "new", text: "Live message" }));
  expect(screen.getByText("Live message")).toBeTruthy();
});

it("shows slow history in batches and drops unfinished records on a stream reset", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() => view.emit({ type: "user_message", id: "a", text: "First batch" }));
  expect(screen.queryByText("First batch")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(screen.getByText("First batch")).toBeTruthy();
  act(() =>
    view.emit({ type: "user_message", id: "b", text: "Retired batch" }),
  );
  act(() => view.stream.send("reset", {}));
  act(() => {
    view.currentStream().onopen?.();
    view.currentStream().send("event", {
      type: "user_message",
      id: "c",
      seq: 1,
      text: "Replacement",
      ts: view.row.updatedAt,
    });
    view.currentStream().send("replay_complete", {});
  });
  await act(async () => vi.advanceTimersByTimeAsync(1600));
  expect(screen.queryByText("First batch")).toBeNull();
  expect(screen.queryByText("Retired batch")).toBeNull();
  expect(screen.getByText("Replacement")).toBeTruthy();
});

it("drops tool choices on reset before the first replay marker", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  const call = {
    type: "tool_call",
    kind: "command",
    name: "Shell",
    callId: "a",
    status: "done",
    input: { command: "check" },
  };
  const prompt = { type: "user_message", id: "a", text: "Prompt" };
  const read = () => screen.getByRole("button", { name: "Ran check" });
  act(() => {
    view.emit(prompt);
    view.emit(call);
  });
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  fireEvent.click(read());
  expect(read().getAttribute("aria-expanded")).toBe("true");
  act(() => view.stream.send("reset", {}));
  act(() => {
    const stream = view.currentStream();
    stream.onopen?.();
    stream.send("event", { ...prompt, seq: 1, ts: view.row.updatedAt });
    stream.send("event", { ...call, seq: 2, ts: view.row.updatedAt });
    stream.send("replay_complete", { generation: "new" });
  });
  expect(read().getAttribute("aria-expanded")).toBe("false");
});

it("discards the previous session's opening batch when navigating away", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() =>
    view.emit({ type: "user_message", id: "stale", text: "Stale prompt" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Back to sessions" }));
  expect(view.stream.close).toHaveBeenCalledOnce();
  fireEvent.click(document.querySelector('[data-session-row="codex:one"]')!);
  const reopened = view.currentStream();
  expect(reopened).not.toBe(view.stream);
  expect(reopened.url).toContain("afterSeq=0");
  act(() => {
    reopened.onopen?.();
    view.stream.send("replay_complete", {});
    view.emit({ type: "user_message", id: "fresh", text: "Fresh prompt" });
    reopened.send("replay_complete", {});
  });
  await act(async () => vi.advanceTimersByTimeAsync(1600));
  expect(screen.queryByText("Stale prompt")).toBeNull();
  expect(screen.getByText("Fresh prompt")).toBeTruthy();
});

it("stages resume records until the generation matches and retires reused cursors", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() => {
    view.emit({ type: "user_message", id: "a", text: "First prompt" });
    view.stream.send("replay_complete", {
      generation: "v1",
      outcomePages: true,
    });
  });
  act(() => view.stream.onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  const resumed = view.currentStream();
  expect(resumed.url).toContain("outcomeFrom=1");
  act(() => {
    resumed.onopen?.();
    view.emit({ type: "assistant_text", id: "b", text: "Stale answer" });
  });
  expect(screen.queryByText("Stale answer")).toBeNull();
  act(() => resumed.send("replay_complete", { generation: "v2" }));
  expect(resumed.close).toHaveBeenCalled();
  expect(view.currentStream().url).toContain("afterSeq=0");
  act(() => {
    resumed.send("event", {
      type: "assistant_text",
      seq: 3,
      text: "Stale answer",
    });
    view.currentStream().send("replay_complete", {});
  });
  expect(screen.queryByText("Stale answer")).toBeNull();
});

it("refreshes the window if outcome-aware paging disappears during resume", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() => {
    view.emit({ type: "user_message", id: "a", text: "First prompt" });
    view.stream.send("replay_complete", {
      generation: "v1",
      outcomePages: true,
    });
  });
  act(() => view.stream.onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  const resumed = view.currentStream();
  act(() => {
    resumed.onopen?.();
    resumed.send("replay_complete", { generation: "v1" });
  });
  expect(resumed.close).toHaveBeenCalled();
  expect(view.currentStream().url).toContain("afterSeq=0");
});

it("restarts a partial replay when the first version arrives on resume", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() => view.emit({ type: "user_message", id: "old", text: "Old prompt" }));
  act(() => view.stream.onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  const resumed = view.currentStream();
  expect(resumed.url).toContain("afterSeq=1");
  act(() => {
    resumed.onopen?.();
    view.emit({ type: "assistant_text", id: "b", text: "Replacement answer" });
  });
  // The staged record extends the opening deadline without becoming visible.
  await act(async () => vi.advanceTimersByTimeAsync(14_000));
  expect(resumed.close).not.toHaveBeenCalled();
  expect(screen.queryByText("Replacement answer")).toBeNull();
  act(() => resumed.send("replay_complete", { generation: "new" }));
  expect(resumed.close).toHaveBeenCalled();
  expect(view.currentStream().url).toContain("afterSeq=0");
  act(() => {
    const stream = view.currentStream();
    stream.send("event", {
      type: "user_message",
      id: "new",
      seq: 1,
      text: "New prompt",
      ts: view.row.updatedAt,
    });
    stream.send("replay_complete", { generation: "new" });
  });
  expect(screen.queryByText("Old prompt")).toBeNull();
  expect(screen.getByText("New prompt")).toBeTruthy();
});

it("keeps a partial replay through a disconnect and resumes from its cursor", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() =>
    view.emit({ type: "user_message", id: "a", text: "Before disconnect" }),
  );
  act(() => view.stream.onerror?.());
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  const resumed = view.currentStream();
  expect(resumed.url).toContain("afterSeq=1");
  expect(screen.getByText("Before disconnect")).toBeTruthy();
  act(() => {
    resumed.onopen?.();
    resumed.send("event", {
      type: "user_message",
      id: "a",
      seq: 1,
      text: "Before disconnect",
      ts: view.row.updatedAt,
    });
    view.emit({ type: "user_message", id: "b", text: "After reconnect" });
    resumed.send("replay_complete", {});
  });
  expect(screen.getAllByText("Before disconnect")).toHaveLength(1);
  expect(screen.getByText("After reconnect")).toBeTruthy();
});

it("allows drafting but waits for replay before sending the same text as an old Codex message", async () => {
  const post = vi
    .spyOn(api, "sendSessionMessage")
    .mockImplementation(() => new Promise(() => {}));
  const { stream, emit } = await renderLiveConversation({ mode: "replaying" });
  const input = screen.getByLabelText("Message input");
  act(() =>
    emit({ type: "user_message", id: "earlier", text: "First message" }),
  );
  expect(input).toHaveProperty("disabled", false);
  fireEvent.change(input, { target: { value: "continue" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(post).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Send message" })).toHaveProperty(
    "disabled",
    true,
  );
  act(() => {
    emit({ type: "user_message", id: "older", text: "continue" });
    stream.send("replay_complete", {});
  });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Send message" })).toHaveProperty(
      "disabled",
      false,
    ),
  );
  expect(post).not.toHaveBeenCalled();
  expect(input).toHaveProperty("value", "continue");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(post).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  act(() => emit({ type: "user_message", id: "fresh", text: "continue" }));
  expect(screen.queryByTestId("pending-codex-reply")).toBeNull();
});

it("shows the confirmed rename in the header without waiting for the next idle probe", async () => {
  const { row } = await renderLiveConversation({ mode: "idle" });
  await screen.findByPlaceholderText("Work with Codex");
  vi.spyOn(api, "renameSession").mockResolvedValue({
    ...row,
    title: "Revised title",
  });
  fireEvent.click(screen.getByRole("button", { name: /Rename session/ }));
  fireEvent.change(screen.getByLabelText("Session title"), {
    target: { value: "Revised title" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
  });
  const heading = screen.getByRole("heading", { level: 2 });
  expect(heading.textContent).toBe("Revised title");
  const probe = vi.spyOn(api, "fetchSession").mockResolvedValue(row);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(probe).toHaveBeenCalledOnce();
  expect(heading.textContent).toBe("Revised title");
});

it("opens current files on the conversation owner and keeps the composer and event stream mounted", async () => {
  const { emit, stream, row } = await renderLiveConversation({
    mode: "idle",
    peer: true,
  });
  const input = await screen.findByPlaceholderText("Work with Codex");
  fireEvent.change(input, { target: { value: "keep draft" } });
  const load = vi.spyOn(api, "fetchPreview").mockResolvedValue({
    kind: "markdown",
    path: "C:/project/plan.md",
    content: "# Open plan",
  });
  act(() =>
    emit({
      type: "assistant_text",
      phase: "final",
      id: "answer",
      text: "[Plan](plan.md)",
    }),
  );
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Plan"));
  await screen.findByText("Open plan");
  expect(load).toHaveBeenCalledWith(
    row.id,
    { ownerNodeId: "second", path: "plan.md" },
    expect.any(AbortSignal),
  );
  expect(location.href).not.toContain("plan.md");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByText("Open plan")).toBeNull();
  expect(screen.getByLabelText("Message input")).toBe(input);
  expect(input).toHaveProperty("value", "keep draft");
  expect(stream.close).not.toHaveBeenCalled();
});

it("opens a Codex visualization only on demand and retires it for Raw and close", async () => {
  const { emit, row } = await renderLiveConversation({
    mode: "idle",
    peer: true,
  });
  const path = String.raw`C:\Codex\visualizations\2026\12\23\one\chart_1.html`;
  const marker = `\uE200visualize\uE202${JSON.stringify({ path, title: "Turn flow", mode: "wide" })}\uE201`;
  const content = "<button>Demo</button>";
  const load = vi
    .spyOn(api, "fetchPreview")
    .mockResolvedValue({ kind: "visualization", path, content });
  act(() => {
    emit({ type: "user_message", id: "prompt", text: marker });
    emit({
      type: "assistant_text",
      phase: "final",
      id: "answer",
      text: `Summary\n\n${marker}\n\n~~~\n\n${marker}\n\n~~~`,
    });
  });
  const card = await screen.findByRole("button", {
    name: /Interactive preview Turn flow/,
  });
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(card);
  const frame = await screen.findByTitle("Interactive visualization");
  expect(load).toHaveBeenCalledWith(
    row.id,
    { ownerNodeId: "second", path, kind: "visualization", messageId: "answer" },
    expect.any(AbortSignal),
  );
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("src")).toBe("/podium/visualization");
  expect(frame.hasAttribute("srcdoc")).toBe(false);
  fireEvent.click(screen.getByText("Raw"));
  expect(frame.isConnected).toBe(false);
  expect(
    document.querySelector("[data-preview-body] pre")?.textContent,
  ).toContain(content);
  fireEvent.click(screen.getByText("Preview"));
  expect(screen.getByTitle("Interactive visualization")).not.toBe(frame);
  fireEvent.keyDown(screen.getByLabelText("Back to conversation"), {
    key: "Escape",
  });
  expect(screen.queryByTitle("Interactive visualization")).toBeNull();
  expect(screen.queryByLabelText("Resource preview")).toBeNull();
  expect(load).toHaveBeenCalledOnce();

  load.mockRejectedValueOnce(new api.ApiError(400, "Unknown preview type"));
  fireEvent.click(card);
  await screen.findByText(/Update Agent Maestro on the session computer/);
  expect(screen.queryByText("Review access")).toBeNull();
  fireEvent.click(screen.getByLabelText("Back to conversation"));
  expect(screen.queryByLabelText("Resource preview")).toBeNull();
});

it.each(["<p>Chart</p>", ""])(
  "keeps the visualization readable without running scripts when isolation is unavailable (%s)",
  async (markup) => {
    const { emit } = await renderLiveConversation({ mode: "idle", peer: true });
    const path = "/chart.html";
    const content = markup + "<script>render()</script>";
    vi.spyOn(api, "fetchPreview").mockResolvedValue({
      kind: "visualization",
      path,
      content,
    });
    act(() => {
      emit({
        type: "assistant_text",
        phase: "final",
        id: "answer",
        text: '\uE200visualize\uE202{"path":"/chart.html"}\uE201',
      });
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Interactive preview chart.html/,
      }),
    );
    const frame = (await screen.findByTitle(
      "Interactive visualization",
    )) as HTMLIFrameElement;
    const child = {} as Window;
    vi.spyOn(frame, "contentWindow", "get").mockReturnValue(child);
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: child,
          origin: "null",
          data: "podium-visualization-static",
        }),
      );
    });
    expect(frame.isConnected).toBe(false);
    expect(
      screen.getByText(/could not confirm network isolation/),
    ).toBeTruthy();
    if (markup) {
      const preview = screen.getByTitle("Static HTML preview");
      expect(preview.getAttribute("sandbox")).toBe("");
      expect(preview.getAttribute("srcdoc")).not.toContain("<script>");
      fireEvent.click(screen.getByText("Raw"));
    }
    expect(
      document.querySelector("[data-preview-body] pre")?.textContent,
    ).toContain(content);
  },
);

it.each(["sign-out", "node_mismatch", "auth_error"])(
  "retires an open document immediately on %s",
  async (reason) => {
    let signOut!: { onmessage?: () => void };
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        onmessage?: () => void;
        constructor(name: string) {
          if (name === "podium:sign-out") signOut = this;
        }
        postMessage() {}
        close() {}
      },
    );
    const view = await renderLiveConversation({ mode: "idle", peer: true });
    vi.spyOn(api, "fetchPreview").mockResolvedValue({
      kind: "markdown",
      path: "/repo/doc.md",
      content: "# Open report",
    });
    act(() =>
      view.emit({
        type: "assistant_text",
        phase: "final",
        id: "answer",
        text: "[Plan](doc.md)",
      }),
    );
    fireEvent.click(await screen.findByText("Plan"));
    await screen.findByText("Open report");
    vi.spyOn(api, "fetchAuthStatus").mockImplementation(
      () => new Promise(() => {}),
    );
    act(() => {
      if (reason === "sign-out") signOut.onmessage!();
      else
        view.global.send("endpoint_status", {
          endpointId: view.machine.id,
          status: reason,
          node: { nodeId: view.machine.nodeId },
        });
    });
    expect(screen.queryByLabelText("Resource preview")).toBeNull();
  },
);

it("preserves the preview through a disconnect and waits for the same computer before reading a nested link", async () => {
  const view = await renderLiveConversation({ mode: "idle", peer: true });
  const load = vi
    .spyOn(api, "fetchPreview")
    .mockResolvedValueOnce({
      kind: "markdown",
      path: "/project/doc.md",
      content: "[Next file](more.md)",
    })
    .mockResolvedValue({
      kind: "markdown",
      path: "/project/more.md",
      content: "# Next report",
    });
  act(() =>
    view.emit({
      type: "assistant_text",
      phase: "final",
      id: "answer",
      text: "[Plan](doc.md)",
    }),
  );
  fireEvent.click(await screen.findByText("Plan"));
  const link = await screen.findByText("Next file");
  vi.useFakeTimers();
  act(() => view.global.onerror?.());
  expect(screen.getByText("Next file")).toBe(link);
  expect(screen.getByLabelText("Refresh preview")).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.click(link);
  expect(load).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(2500));
  await act(async () => view.currentGlobal().onopen?.());
  vi.useRealTimers();
  await screen.findByText("Next report");
  expect(load).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenLastCalledWith(
    view.row.id,
    { ownerNodeId: "second", path: "more.md", relativeTo: "/project/doc.md" },
    expect.any(AbortSignal),
  );
  expect(screen.getByLabelText("Back to previous file")).toBeTruthy();
});

it("does not re-render settled Markdown when another session or a new prompt arrives", async () => {
  const { emit, global, row } = await renderLiveConversation({ mode: "idle" });
  await act(async () => {
    emit({ type: "user_message", id: "u1", text: "First message" });
    emit({
      type: "assistant_text",
      id: "a1",
      phase: "final",
      text: "**Old answer**",
    });
  });
  expect(screen.queryByText("Old answer")).toBeTruthy();
  const markdown = vi.mocked(Markdown);
  markdown.mockClear();
  const other = {
    ...row,
    id: "codex:two",
    nativeId: "two",
    title: "Other conversation",
  };
  await act(async () =>
    global.send("session_upsert", {
      type: "session_upsert",
      sessionId: other.id,
      session: other,
    }),
  );
  act(() => emit({ type: "user_message", id: "u2", text: "Next prompt" }));
  expect(markdown).not.toHaveBeenCalled();
  act(() =>
    emit({
      type: "assistant_text",
      id: "a2",
      phase: "final",
      text: "**Fresh answer**",
    }),
  );
  expect(screen.queryByText("Fresh answer")).toBeTruthy();
});

it("alerts only on live requests buffered during peer sync and deduplicates a replay", async () => {
  const alerts = vi.fn();
  let clickNotification: (() => void) | undefined;
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      set onclick(click: () => void) {
        clickNotification = click;
      }
      constructor(title: string) {
        alerts(title);
      }
      close() {}
    },
  );
  localStorage.setItem("podium.browserFallbackNotifications", "1");
  try {
    const { row, global, machine } = await renderLiveConversation({
      peer: true,
    });
    const live = {
      ...row,
      id: "ep:peer1234:codex:other",
      nativeId: "other",
      status: "waiting_question",
      observedRequestId: "q",
    };
    const old = { ...live, id: "ep:peer1234:codex:old", nativeId: "old" };
    const sync = {
      endpointId: machine.id,
      generation: 1,
      sessions: [row, old, live],
      liveRequestKeys: [live.id + ":observed:waiting_question:q"],
    };
    act(() =>
      global.send("endpoint_sessions_sync", {
        ...sync,
        stale: true,
        sessions: [row],
        liveRequestKeys: [],
      }),
    );
    act(() => global.send("endpoint_sessions_sync", sync));
    expect(alerts).toHaveBeenCalledTimes(1);
    act(() => global.send("endpoint_sessions_sync", sync));
    act(() =>
      global.send("session_upsert", {
        type: "session_upsert",
        session: live,
        sessionId: live.id,
      }),
    );
    expect(alerts).toHaveBeenCalledTimes(1);
    const reconnected = {
      ...sync,
      liveRequestKeys: [],
      sessions: [row, old, { ...live, observedRequestId: "opened-offline" }],
    };
    act(() => global.send("endpoint_sessions_sync", reconnected));
    act(() => global.send("endpoint_sessions_sync", reconnected));
    expect(alerts).toHaveBeenCalledTimes(2);
    // The notification predates the prompt it must preserve.
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    fireEvent.change(await screen.findByLabelText("Initial prompt"), {
      target: { value: "a later draft" },
    });
    expect(clickNotification).toBeDefined();
    act(() => clickNotification!());
    expect(location.search).toContain(encodeURIComponent(live.id));
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.getByLabelText("Initial prompt")).toHaveProperty(
      "value",
      "a later draft",
    );
  } finally {
    localStorage.removeItem("podium.browserFallbackNotifications");
  }
});

it("filters subagent/programmatic sessions and debounces waiting_* -> idle in foreground fallback alerts", async () => {
  const alerts = vi.fn();
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string) {
        alerts(title);
      }
      close() {}
    },
  );
  localStorage.setItem("podium.browserFallbackNotifications", "1");
  try {
    const { row, global } = await renderLiveConversation();
    // Subagent and programmatic sessions must never trigger foreground fallback alerts
    const subagent = {
      ...row,
      id: "codex:sub-alert",
      nativeId: "sub-alert",
      lineage: { relation: "subagent" as const, parentSessionId: row.id },
      status: "waiting_approval" as const,
      pendingInteractions: [
        {
          requestId: "sub-req",
          sessionId: "codex:sub-alert",
          ts: "2026-12-12T00:01:00.000Z",
          kind: "command_approval" as const,
          title: "sub",
        },
      ],
    };
    const programmatic = {
      ...row,
      id: "codex:exec-alert",
      nativeId: "exec-alert",
      source: "exec",
      status: "running" as const,
    };
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: subagent.id,
        session: subagent,
      });
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: programmatic.id,
        session: programmatic,
      });
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: programmatic.id,
        session: { ...programmatic, status: "idle" as const },
      });
      global.send("session_removed", {
        type: "session_removed",
        sessionId: programmatic.id,
        reason: "exec failed",
      });
    });
    expect(alerts).not.toHaveBeenCalled();

    // Non-selected interactive session: waiting_approval -> idle triggers debounced turn_complete
    vi.useFakeTimers();
    const other = {
      ...row,
      id: "codex:other-wait",
      nativeId: "other-wait",
      status: "waiting_approval" as const,
      pendingInteractions: [
        {
          requestId: "wait-req",
          sessionId: "codex:other-wait",
          ts: "2026-12-12T00:02:00.000Z",
          kind: "command_approval" as const,
          title: "run",
        },
      ],
    };
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: other.id,
        session: other,
      });
    });
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Approval needed");

    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: other.id,
        session: { ...other, status: "idle" as const, pendingInteractions: [] },
      });
    });
    // Still debouncing at 1500ms
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(alerts).toHaveBeenCalledTimes(1);
    // Fires at 2000ms
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(alerts).toHaveBeenCalledTimes(2);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Reply finished");

    // Error + running -> idle on the same upsert fires ONLY error (no double-buzz)
    const errSession = {
      ...row,
      id: "codex:err-only",
      nativeId: "err-only",
      status: "running" as const,
    };
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: errSession.id,
        session: errSession,
      });
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: errSession.id,
        session: {
          ...errSession,
          status: "idle" as const,
          lastError: "Model error",
        },
      });
    });
    expect(alerts).toHaveBeenCalledTimes(3);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Run error");

    // waiting_question -> idle -> running bounce cancels pending debounce timer
    const bounceSession = {
      ...row,
      id: "codex:wait-bounce",
      nativeId: "wait-bounce",
      status: "waiting_question" as const,
      pendingInteractions: [
        {
          requestId: "q-bounce",
          sessionId: "codex:wait-bounce",
          ts: "2026-12-12T00:03:00.000Z",
          kind: "user_input" as const,
          title: "choose",
        },
      ],
    };
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: bounceSession.id,
        session: bounceSession,
      });
    });
    expect(alerts).toHaveBeenCalledTimes(4);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Input needed");
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: bounceSession.id,
        session: {
          ...bounceSession,
          status: "idle" as const,
          pendingInteractions: [],
        },
      });
      vi.advanceTimersByTime(500);
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: bounceSession.id,
        session: {
          ...bounceSession,
          status: "running" as const,
          pendingInteractions: [],
        },
      });
      vi.advanceTimersByTime(2500);
    });
    expect(alerts).toHaveBeenCalledTimes(4);

    // Parent running -> idle with child-origin approval still pending emits
    // both approval and immediate turn_complete, while clearing child-origin
    // approval on an already-idle parent emits no turn_complete.
    const childApproval = {
      requestId: "child-req-1",
      sessionId: "codex:parent-child",
      ts: "2026-12-12T00:04:00.000Z",
      kind: "command_approval" as const,
      title: "worker cmd",
      origin: { taskId: "sub-1", label: "Worker" },
    };
    const parentRow = {
      ...row,
      id: "codex:parent-child",
      nativeId: "parent-child",
      status: "running" as const,
      pendingInteractions: [childApproval],
    };
    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: parentRow.id,
        session: parentRow,
      });
    });
    expect(alerts).toHaveBeenCalledTimes(5);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Approval needed");

    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: parentRow.id,
        session: { ...parentRow, status: "idle" as const },
      });
    });
    expect(alerts).toHaveBeenCalledTimes(6);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Reply finished");

    act(() => {
      global.send("session_upsert", {
        type: "session_upsert",
        sessionId: parentRow.id,
        session: {
          ...parentRow,
          status: "idle" as const,
          pendingInteractions: [],
        },
      });
      vi.advanceTimersByTime(2500);
    });
    expect(alerts).toHaveBeenCalledTimes(6);
  } finally {
    vi.useRealTimers();
    localStorage.removeItem("podium.browserFallbackNotifications");
  }
});

it("reconciles fallback snapshot cache after SSE reconnect and cancels pending debounce timers on SSE error", async () => {
  const alerts = vi.fn();
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string) {
        alerts(title);
      }
      close() {}
    },
  );
  localStorage.setItem("podium.browserFallbackNotifications", "1");
  try {
    const view = await renderLiveConversation();
    const { row } = view;
    const otherRunning = {
      ...row,
      id: "codex:reconnect-idle",
      nativeId: "reconnect-idle",
      title: "Before reconnect",
      status: "running" as const,
    };
    const otherWaiting = {
      ...row,
      id: "codex:reconnect-wait",
      nativeId: "reconnect-wait",
      status: "waiting_approval" as const,
      pendingInteractions: [
        {
          requestId: "rw-err",
          sessionId: "codex:reconnect-wait",
          ts: "2026-12-12T00:05:00.000Z",
          kind: "command_approval" as const,
          title: "run",
        },
      ],
    };

    vi.useFakeTimers();
    act(() => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: otherRunning.id,
        session: otherRunning,
      });
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: otherWaiting.id,
        session: otherWaiting,
      });
      // Schedule waiting_approval -> idle debounce on otherWaiting
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: otherWaiting.id,
        session: {
          ...otherWaiting,
          status: "idle" as const,
          pendingInteractions: [],
        },
      });
    });
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Approval needed");

    // Prepare a DEFERRED refreshed HTTP snapshot where `otherRunning` already
    // settled to `idle` while disconnected, so we also exercise a live idle
    // metadata upsert arriving BEFORE `fetchSessions()` resolves.
    const refreshedIdle = { ...otherRunning, status: "idle" as const };
    let resolveSessions!: (value: UnifiedSession[]) => void;
    const fetchSessionsSpy = vi.spyOn(api, "fetchSessions").mockImplementation(
      () =>
        new Promise<UnifiedSession[]>((resolve) => {
          resolveSessions = resolve;
        }),
    );

    // SSE disconnects -> pending debounce timer on otherWaiting must be cancelled
    await act(async () => {
      view.currentGlobal().onerror?.();
      await vi.advanceTimersByTimeAsync(2600);
    });
    expect(alerts).toHaveBeenCalledTimes(1);

    // Reconnect opens and starts loadInitialData() (still in flight)
    await act(async () => {
      view.currentGlobal().onopen?.();
    });
    expect(fetchSessionsSpy).toHaveBeenCalled();

    // Live idle metadata upsert arrives BEFORE the reconnect snapshot resolves:
    // must NOT compare against the stale pre-disconnect `running` baseline.
    act(() => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: refreshedIdle.id,
        session: { ...refreshedIdle, title: "Mid-scan rename" },
      });
      vi.advanceTimersByTime(2500);
    });
    expect(alerts).toHaveBeenCalledTimes(1);

    // Resolve the deferred snapshot
    await act(async () => {
      resolveSessions([row, refreshedIdle]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Subsequent metadata-only idle upsert after snapshot still stays silent
    act(() => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: refreshedIdle.id,
        session: { ...refreshedIdle, title: "Updated title" },
      });
      vi.advanceTimersByTime(2500);
    });
    expect(alerts).toHaveBeenCalledTimes(1);

    // Remote peer transient disconnect (`connecting`) cancels pending debounce
    // timers for that peer without firing a stale Reply finished alert.
    const remoteWaiting = {
      ...row,
      id: "ep:peer-1:codex:r-wait",
      nativeId: "r-wait",
      endpointId: "peer-1",
      status: "waiting_approval" as const,
      pendingInteractions: [
        {
          requestId: "r-req-1",
          sessionId: "ep:peer-1:codex:r-wait",
          ts: "2026-12-12T00:06:00.000Z",
          kind: "command_approval" as const,
          title: "remote cmd",
        },
      ],
    };
    act(() => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: remoteWaiting.id,
        session: remoteWaiting,
      });
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: remoteWaiting.id,
        session: {
          ...remoteWaiting,
          status: "idle" as const,
          pendingInteractions: [],
        },
      });
      view.currentGlobal().send("endpoint_status", {
        endpointId: "peer-1",
        status: "connecting",
      });
      vi.advanceTimersByTime(2500);
    });
    expect(alerts).toHaveBeenCalledTimes(2);
    expect(alerts).toHaveBeenLastCalledWith("Remote · Codex · Approval needed");

    // An ordinary same-connection refresh (`fetchSessions`) where a debouncing
    // session remains `idle` must preserve its pending Reply finished alert.
    const localWaitKeep = {
      ...row,
      id: "codex:refresh-keep",
      nativeId: "refresh-keep",
      status: "waiting_approval" as const,
      pendingInteractions: [
        {
          requestId: "rk-1",
          sessionId: "codex:refresh-keep",
          ts: "2026-12-12T00:07:00.000Z",
          kind: "command_approval" as const,
          title: "keep cmd",
        },
      ],
    };
    const localWaitKeepIdle = {
      ...localWaitKeep,
      status: "idle" as const,
      pendingInteractions: [],
    };
    fetchSessionsSpy.mockResolvedValue([row, localWaitKeepIdle]);
    act(() => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: localWaitKeep.id,
        session: localWaitKeep,
      });
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: localWaitKeep.id,
        session: localWaitKeepIdle,
      });
    });
    expect(alerts).toHaveBeenCalledTimes(3);
    // Trigger an ordinary sidebar refresh mid-debounce (at 500ms)
    await act(async () => {
      vi.advanceTimersByTime(500);
      fireEvent.click(screen.getByTitle("Refresh sessions"));
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(alerts).toHaveBeenCalledTimes(4);
    expect(alerts).toHaveBeenLastCalledWith("Codex · Reply finished");

    fetchSessionsSpy.mockRestore();
  } finally {
    vi.useRealTimers();
    localStorage.removeItem("podium.browserFallbackNotifications");
  }
});

it("preserves a managed answer after a 409 and retires the card on confirmed resolution", async () => {
  const { stream, row } = await renderLiveConversation({ managed: true });
  const respond = vi
    .spyOn(api, "respondToInteraction")
    .mockRejectedValueOnce(
      new api.ApiError(
        409,
        "Wait for this request to reconnect before responding.",
      ),
    )
    .mockResolvedValue({ resolved: true });
  act(() =>
    stream.send("interaction_request", {
      requestId: "folder",
      sessionId: row.id,
      ts: row.updatedAt,
      kind: "user_input",
      title: "Destination",
      questions: [
        { id: "q", header: "Folder", question: "Which folder?", options: [] },
      ],
    }),
  );
  const input = await screen.findByLabelText("Which folder?");
  fireEvent.change(input, { target: { value: "docs" } });
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  await screen.findByText(
    "Wait for this request to reconnect before responding.",
  );
  expect(screen.queryByText(/Delivery unconfirmed/)).toBeNull();
  expect(input).toHaveProperty("value", "docs");
  fireEvent.click(screen.getByRole("button", { name: "Submit" }));
  await waitFor(() =>
    expect(screen.queryByLabelText("Which folder?")).toBeNull(),
  );
  expect(respond).toHaveBeenCalledTimes(2);
  expect(respond).toHaveBeenLastCalledWith(row.id, "folder", {
    kind: "user_input",
    answers: { q: ["docs"] },
  });
});

it("keeps a confirmed approval out of the next stream update", async () => {
  const { stream, row } = await renderLiveConversation({ managed: true });
  const respond = vi
    .spyOn(api, "respondToInteraction")
    .mockResolvedValue({ resolved: true });
  const request = {
    sessionId: row.id,
    requestId: "first",
    ts: row.updatedAt,
    kind: "command_approval",
    title: "First check",
    command: "pnpm lint",
    actions: ["accept", "decline"],
  };
  act(() => stream.send("interaction_request", request));
  fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(screen.queryByText("First check")).toBeNull());
  // The next request can arrive before the stream confirms the first decision.
  act(() =>
    stream.send("interaction_request", {
      ...request,
      requestId: "other",
      title: "Other check",
    }),
  );
  expect(screen.getByText("Other check")).toBeTruthy();
  expect(screen.queryByText("First check")).toBeNull();
  expect(respond).toHaveBeenCalledOnce();
});

it("keeps a peer decision receipt until the peer confirms resolution", async () => {
  const { stream, row } = await renderLiveConversation({
    peer: true,
    managed: true,
  });
  const respond = vi
    .spyOn(api, "respondToInteraction")
    .mockResolvedValue({ resolved: false });
  const request = {
    requestId: "review",
    sessionId: row.id,
    ts: row.updatedAt,
    kind: "command_approval",
    title: "Run checks",
    command: "pnpm lint",
    actions: ["accept", "decline"],
  };
  act(() => stream.send("interaction_request", request));
  fireEvent.click(await screen.findByRole("button", { name: "Allow once" }));
  await screen.findByText("Decision sent.");
  expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  expect(respond).toHaveBeenCalledOnce();
  act(() =>
    stream.send("interaction_resolved", {
      sessionId: row.id,
      requestId: request.requestId,
      outcome: "accepted",
    }),
  );
  expect(screen.queryByText("Decision sent.")).toBeNull();
});

it("keeps an observed question actionable through an empty runtime interaction replay", async () => {
  const { row, global, stream, emit } = await renderLiveConversation({
    mode: "replaying",
  });
  const waiting = {
    ...row,
    observedRequestId: "call",
    status: "waiting_question" as const,
  };
  vi.spyOn(api, "fetchSession").mockResolvedValue({
    ...waiting,
    lockState: "busy",
    externalReplyToken: "one-use",
    capabilities: { ...waiting.capabilities, replyToExternalSession: true },
  });
  await act(async () => {
    global.send("session_upsert", {
      type: "session_upsert",
      sessionId: row.id,
      session: waiting,
    });
    emit({
      type: "tool_call",
      callId: "call",
      name: "request_user_input_async",
      kind: "other",
      status: "running",
      input: { questions: [{ title: "Choose?", options: ["Blue", "Green"] }] },
    });
    emit({
      type: "assistant_text",
      phase: "final",
      id: "call",
      text: "Choose?\n- Blue\n- Green",
    });
    stream.send("replay_complete", {});
  });
  expect(
    await screen.findByRole("button", { name: "Queue answer" }),
  ).toHaveProperty("disabled", true);
  expect(screen.getByText("Input needed")).toBeTruthy();
});

it("accepts refreshed managed status after an empty card replay", async () => {
  const { row, stream, replace } = await renderLiveConversation({
    managed: true,
  });
  vi.spyOn(api, "fetchSessions").mockResolvedValue([]);
  let finish!: (row: UnifiedSession) => void;
  vi.spyOn(api, "fetchSession").mockImplementationOnce(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  await act(async () => replace("first"));
  act(() => stream.send("replay_complete", {}));
  await act(async () => finish({ ...row, status: "idle" }));
  expect(screen.getByLabelText("Message input")).toHaveProperty(
    "placeholder",
    "Work with Codex",
  );
});

it("keeps a peer draft when a newer sync contradicts a late 404", async () => {
  const { row, global, replace, machine } = await renderLiveConversation({
    peer: true,
    mode: "idle",
    managed: true,
  });
  const input = screen.getByLabelText("Message input");
  fireEvent.change(input, { target: { value: "keep this" } });
  vi.spyOn(api, "fetchSessions").mockResolvedValue([]);
  let reject!: (error: Error) => void;
  vi.spyOn(api, "fetchSession").mockImplementationOnce(
    () =>
      new Promise((_, r) => {
        reject = r;
      }),
  );
  await act(async () => replace("first"));
  act(() =>
    global.send("endpoint_sessions_sync", {
      endpointId: machine.id,
      generation: 1,
      sessions: [row],
    }),
  );
  await act(async () => reject(new api.ApiError(404, "Stale")));
  expect(screen.queryByDisplayValue("keep this")).toBeTruthy();
});

it("leaves a selected peer on discovering it was disabled while offline", async () => {
  const { machine, replace } = await renderLiveConversation({
    peer: true,
    mode: "idle",
    managed: true,
  });
  machine.enabled = false;
  machine.status = "disabled";
  vi.spyOn(api, "fetchSessions").mockResolvedValue([]);
  await act(async () => replace("first"));
  expect(location.search).not.toContain("session=");
  expect(screen.queryByLabelText("Message input")).toBeNull();
});

it.each([false, true])(
  "shows each failed Codex turn inline and sends the next message through its idle owner (peer: %s)",
  async (peer) => {
    const { row, stream, emit } = await renderLiveConversation({
      mode: "replaying",
      peer,
    });
    const post = vi
      .spyOn(api, "sendSessionMessage")
      .mockResolvedValue({ action: "submitted", receiptId: "receipt" });
    const error = "413 failed to parse request";
    act(() => {
      for (const turnId of ["first", "second"]) {
        emit({ type: "user_message", id: turnId, turnId, text: turnId });
        emit({ type: "turn_status", status: "idle", turnId, error });
      }
      stream.send("replay_complete", {});
    });
    const input = await screen.findByPlaceholderText("Work with Codex");
    expect(screen.getAllByText(error)).toHaveLength(2);
    expect(screen.queryByText(/Codex turn failed/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "try again" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0].slice(0, 4)).toEqual([
      row.id,
      "try again",
      "externalReply",
      "offer",
    ]);
    expect(screen.getAllByText(error)).toHaveLength(2);
  },
);

it("rechecks an unconfirmed Codex idle state without falling back to a managed send", async () => {
  const { row, replace } = await renderLiveConversation({ mode: "idle" });
  await screen.findByPlaceholderText("Work with Codex");
  const send = vi.spyOn(api, "sendSessionMessage");
  const message =
    "Podium couldn't confirm that Codex is idle. Check the original session, then retry.";
  const unavailable: UnifiedSession = {
    ...row,
    lockState: "busy",
    externalReplyBlockedReason: message,
    capabilities: { ...row.capabilities, sendMessage: false },
  };
  const fetch = vi.spyOn(api, "fetchSession").mockResolvedValue(unavailable);
  await act(async () => replace("first"));
  expect(await screen.findByText(message)).toBeTruthy();
  const retry = () => screen.getByRole("button", { name: "Retry" });
  const input = screen.getByLabelText("Message input");
  expect(input).toHaveProperty("disabled", true);
  fetch.mockClear();
  const queued = "Codex has a message in its queue.";
  fetch.mockResolvedValue({
    ...unavailable,
    externalReplyBlockedReason: queued,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await act(async () => {
      fireEvent.click(retry());
    });
    expect(await screen.findByText(queued)).toBeTruthy();
    expect(fetch.mock.calls.at(-1)?.[1]).toBe(true);
    expect(input).toHaveProperty("disabled", true);
  }
  expect(input).toHaveProperty("disabled", true);
  fetch.mockResolvedValue({
    ...row,
    lockState: "busy",
    externalReplyToken: "fresh",
    capabilities: { ...row.capabilities, replyToExternalSession: true },
  });
  await act(async () => {
    fireEvent.click(retry());
  });
  expect(await screen.findByPlaceholderText("Work with Codex")).toBeTruthy();
  expect(screen.queryByText(message)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("can recheck an idle owner without AbortSignal.any or AbortSignal.timeout", async () => {
  await renderLiveConversation({ mode: "idle" });
  await screen.findByPlaceholderText("Work with Codex");
  const check = vi.spyOn(api, "fetchSession");
  vi.stubGlobal("AbortSignal", class {});
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(check).toHaveBeenCalledOnce();
  expect(await screen.findByPlaceholderText("Work with Codex")).toBeTruthy();
});

it("a stalled external Retry times out without losing the draft or sending", async () => {
  const { row, replace } = await renderLiveConversation({ mode: "idle" });
  const input = await screen.findByPlaceholderText("Work with Codex");
  fireEvent.change(input, { target: { value: "keep this" } });
  const send = vi.spyOn(api, "sendSessionMessage");
  const check = vi.spyOn(api, "fetchSession").mockResolvedValue({
    ...row,
    lockState: "busy",
    externalReplyBlockedReason: "Check Codex",
    capabilities: { ...row.capabilities, sendMessage: false },
  });
  await act(async () => replace("first"));
  await screen.findByText("Check Codex");
  vi.useFakeTimers();
  check.mockImplementationOnce(
    (_id, _ext, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new Error("probe timed out")),
        );
      }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  });
  const signal = check.mock.calls.at(-1)?.[2];
  expect(signal?.aborted).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(signal?.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "Retry" })).toHaveProperty(
    "disabled",
    false,
  );
  expect(input).toHaveProperty("value", "keep this");
  expect(send).not.toHaveBeenCalled();
});

it.each([401, 404, 503])(
  "handles an idle probe failure (%i) without dispatching a draft",
  async (status) => {
    const { row } = await renderLiveConversation({ mode: "idle" });
    await screen.findByPlaceholderText("Work with Codex");
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "draft" } });
    const send = vi.spyOn(api, "sendSessionMessage");
    const auth = vi.spyOn(api, "fetchAuthStatus");
    const probe = vi
      .spyOn(api, "fetchSession")
      .mockRejectedValueOnce(new api.ApiError(status, "Failed probe"))
      .mockResolvedValue(row);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(probe).toHaveBeenCalledOnce();
    if (status === 401) expect(auth).toHaveBeenCalledOnce();
    if (status === 404) expect(location.search).not.toContain("session=");
    if (status === 503) {
      expect(input.getAttribute("aria-busy")).not.toBe("true");
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      });
      expect(probe).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toHaveProperty("disabled", false);
      expect(input).toHaveProperty("value", "draft");
    }
    expect(send).not.toHaveBeenCalled();
  },
);

it("retires an accepted preview on reset without dispatching it again", async () => {
  const { stream, emit } = await renderLiveConversation({ mode: "replaying" });
  const post = vi
    .spyOn(api, "sendSessionMessage")
    .mockResolvedValue({ action: "submitted", receiptId: "submitted" });
  act(() => {
    emit({ type: "user_message", id: "earlier", text: "earlier" });
    stream.send("replay_complete", {});
  });
  const input = await screen.findByPlaceholderText("Work with Codex");
  fireEvent.change(input, { target: { value: "after reset" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  act(() => stream.send("reset", {}));
  expect(screen.queryByTestId("pending-codex-reply")).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
});

it("does not retire a discovered draft on a stale offer 404 after a positive peer sync", async () => {
  const { machine, row, global } = await renderLiveConversation({
    peer: true,
    mode: "idle",
  });
  const input = await screen.findByPlaceholderText("Work with Codex");
  fireEvent.change(input, { target: { value: "keep this draft" } });
  let reject!: (err: Error) => void;
  vi.spyOn(api, "fetchSession").mockImplementationOnce(
    () =>
      new Promise((_, r) => {
        reject = r;
      }),
  );
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  act(() =>
    global.send("endpoint_sessions_sync", {
      endpointId: machine.id,
      generation: 1,
      sessions: [row],
    }),
  );
  await act(async () => reject(new api.ApiError(404, "Stale offer")));
  expect(screen.queryByDisplayValue("keep this draft")).toBeTruthy();
});

it("keeps the New Chat destination selectable after its only peer is disabled offline", async () => {
  const { machine, replace } = await renderLiveConversation({
    peer: true,
    mode: "idle",
  });
  const create = vi.spyOn(api, "createSession");
  fireEvent.click(screen.getByText("New chat"));
  const machinePicker = () => screen.getByTestId("new-chat-endpoint-select");
  await act(async () => {
    fireEvent.change(machinePicker(), { target: { value: machine.id } });
  });
  const prompt = screen.getByLabelText("Initial prompt");
  fireEvent.change(prompt, { target: { value: "remote draft" } });
  const start = screen.getByRole("button", { name: "Start new chat" });
  await waitFor(() => expect(start).toHaveProperty("disabled", false));
  machine.enabled = false;
  machine.status = "disabled";
  await act(async () => replace("first"));
  expect(start).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Workspace" })).toHaveProperty(
    "disabled",
    true,
  );
  fireEvent.keyDown(prompt, { key: "Enter" });
  expect(create).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.change(machinePicker(), { target: { value: "local" } });
  });
  expect(prompt).toHaveProperty("value", "remote draft");
  expect(start).toHaveProperty("disabled", false);
});

it.each(["manual", "resume"])(
  "resyncs a stalled running session on %s without replaying messages",
  async (trigger) => {
    const hostPage = vi.fn(() => hostHtml("new"));
    const { row, emit, global, stream, currentGlobal, currentStream } =
      await renderLiveConversation({ hostPage });
    const post = vi.spyOn(api, "sendSessionMessage");
    const stop = vi.spyOn(api, "interruptSessionTurn");
    const idle = {
      ...row,
      status: "idle" as const,
      capabilities: { ...row.capabilities, sendMessage: true },
    };
    vi.spyOn(api, "fetchSessions").mockResolvedValue([idle]);
    vi.spyOn(api, "fetchSession").mockResolvedValue(idle);
    vi.useFakeTimers();
    const refresh = () =>
      screen.queryByRole("button", { name: "Refresh session status" });
    act(() =>
      emit({ type: "assistant_text", id: "a", text: "Last observed reply" }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    act(() => emit({ type: "assistant_text", id: "b", text: "Still working" }));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(refresh()).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(refresh()).toBeTruthy();
    await act(async () => {
      if (trigger === "manual") fireEvent.click(refresh()!);
      else document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(global.close).toHaveBeenCalledOnce();
    expect(stream.close).toHaveBeenCalledOnce();
    expect(currentStream().url).toContain("afterSeq=2");
    hostPage.mockClear();
    await act(async () => {
      currentGlobal().onopen?.();
      currentStream().onopen?.();
      currentStream().send("replay_complete", {});
    });
    expect(hostPage).toHaveBeenCalledOnce();
    expect(screen.getByPlaceholderText("Work with Codex")).toBeTruthy();
    expect(refresh()).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  },
);

it("rescans the list after the replacement global stream opens", async () => {
  const view = await renderLiveConversation();
  const scan = vi.spyOn(api, "fetchSessions").mockResolvedValue([view.row]);
  vi.useFakeTimers();
  act(() => view.emit({ type: "assistant_text", id: "a", text: "working" }));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh session status" }),
    );
  });
  expect(scan).not.toHaveBeenCalled();
  scan.mockResolvedValue([
    view.row,
    {
      ...view.row,
      id: "codex:extra",
      nativeId: "extra",
      title: "Created during reconnect",
    },
  ]);
  await act(async () => view.currentGlobal().onopen?.());
  expect(scan).toHaveBeenCalledOnce();
  expect(screen.getByText("Created during reconnect")).toBeTruthy();
});

it("gives a replacement replay the full startup deadline after clearing a partial cursor", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  act(() =>
    view.emit({
      type: "user_message",
      id: "old",
      text: "History before reset",
    }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(14_900));
  act(() => view.stream.send("reset", {}));
  const replacement = view.currentStream();
  expect(replacement.url).toContain("afterSeq=0");
  await act(async () => vi.advanceTimersByTimeAsync(14_999));
  expect(replacement.close).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(replacement.close).toHaveBeenCalledOnce();
});

it("reconnects a stalled opening once from the last event, then offers a manual retry", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  const post = vi.spyOn(api, "sendSessionMessage");
  const input = screen.getByLabelText("Message input");
  fireEvent.change(input, { target: { value: "draft during replay" } });
  vi.useFakeTimers();
  act(() =>
    view.emit({ type: "assistant_text", id: "a", text: "Earlier reply" }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(14_000));
  act(() =>
    view.emit({ type: "assistant_text", id: "b", text: "More history" }),
  );
  // The second event extends the original deadline before its batch is visible.
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(screen.queryByText(/More history/)).toBeNull();
  expect(view.stream.close).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(13_999));
  expect(screen.getByText(/More history/)).toBeTruthy();
  expect(view.stream.close).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(view.stream.close).toHaveBeenCalledOnce();
  expect(view.global.close).toHaveBeenCalledOnce();
  const second = view.currentStream();
  expect(second.url).toContain("afterSeq=2");
  act(() =>
    view.emit({ type: "turn_status", turnId: "older", status: "running" }),
  );
  expect(screen.queryByTitle("Running")).toBeNull();
  const retry = () =>
    screen.queryByRole("button", { name: "Retry loading session" });
  expect(retry()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(retry()).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(second.close).not.toHaveBeenCalled();
  fireEvent.click(retry()!);
  expect(second.close).toHaveBeenCalledOnce();
  await act(async () => {
    view.currentGlobal().onopen?.();
    view.currentStream().onopen?.();
    view.currentStream().send("replay_complete", {});
  });
  expect(retry()).toBeNull();
  expect(screen.getByLabelText("Message input")).toHaveProperty(
    "value",
    "draft during replay",
  );
  expect(screen.getByText("Earlier reply")).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
});

it("keeps the startup retry limit across a peer drop", async () => {
  const view = await renderLiveConversation({ mode: "replaying", peer: true });
  vi.useFakeTimers();
  act(() => view.emit({ type: "assistant_text", id: "a", text: "History" }));
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  const secondGlobal = view.currentGlobal();
  expect(view.global.close).toHaveBeenCalledOnce();
  act(() =>
    view.currentStream().send("peer_error", {
      code: "stream_dropped",
      message: "Disconnected",
    }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  act(() => view.currentStream().onopen?.());
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(secondGlobal.close).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Retry loading session")).toBeTruthy();
});

it("leaves a terminal peer error for manual retry when returning to an unfinished opening", async () => {
  const view = await renderLiveConversation({ mode: "replaying", peer: true });
  vi.useFakeTimers();
  act(() => view.emit({ type: "assistant_text", id: "a", text: "History" }));
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  const replacement = view.currentGlobal();
  expect(view.global.close).toHaveBeenCalledOnce();
  await act(async () => {
    replacement.onopen?.();
    view.currentStream().onopen?.();
    view.currentStream().send("peer_error", {
      code: "too_many_streams",
      message: "Too many streams",
    });
  });
  await act(async () => vi.advanceTimersByTimeAsync(31_000));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(replacement.close).not.toHaveBeenCalled();
  expect(screen.getByText("Too many streams")).toBeTruthy();
});

it("keeps Back and Retry available for a peer error before the deep link has loaded", async () => {
  const view = await renderLiveConversation({
    peer: true,
    pendingMetadata: true,
    mode: "replaying",
  });
  act(() =>
    view.stream.send("peer_error", {
      code: "too_many_streams",
      message: "Too many streams",
    }),
  );
  expect(screen.getByText("Too many streams")).toBeTruthy();
  expect(screen.getByLabelText("Back to sessions")).toBeTruthy();
  const fetch = vi.spyOn(api, "fetchSession").mockResolvedValue(view.row);
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Retry loading session" }),
    ),
  );
  expect(fetch).toHaveBeenCalled();
  expect(screen.getByLabelText("Message input")).toBeTruthy();
});

it("waits for the foreground to recover a stalled opening and settles on a watch-only session", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("hidden");
  act(() => view.emit({ type: "assistant_text", id: "a", text: "History" }));
  await act(async () => vi.advanceTimersByTimeAsync(31_000));
  expect(view.stream.close).not.toHaveBeenCalled();

  vi.spyOn(api, "fetchSession").mockResolvedValue(view.row);
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(view.stream.close).toHaveBeenCalledOnce();
  const resumed = view.currentStream();
  await act(async () => {
    view.currentGlobal().onopen?.();
    resumed.onopen?.();
    resumed.send("replay_complete", {});
  });
  await act(async () => vi.advanceTimersByTimeAsync(31_000));
  expect(resumed.close).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Retry loading session")).toBeNull();
  expect(screen.getByText("History")).toBeTruthy();
});

it("re-arms the startup timeout when an SSE reset starts a new full replay", async () => {
  const view = await renderLiveConversation();
  vi.useFakeTimers();
  // Quiet live session after initial ready must never trigger startup retry.
  await act(async () => vi.advanceTimersByTimeAsync(31_000));
  expect(view.stream.close).not.toHaveBeenCalled();

  // A reset starts a fresh full replay; if it stalls before replay_complete,
  // startup should retry once and then offer the manual Retry control.
  await act(async () => {
    view.stream.send("reset", {});
  });
  const resetStream = view.currentStream();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(resetStream.close).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(
    screen.getByRole("button", { name: "Retry loading session" }),
  ).toBeTruthy();
});

it("a stalled receipt refresh keeps the pending preview and never repeats the POST", async () => {
  const view = await renderLiveConversation({ mode: "replaying" });
  act(() => view.stream.send("replay_complete", {}));
  const input = await screen.findByPlaceholderText("Work with Codex");
  const post = vi
    .spyOn(api, "sendSessionMessage")
    .mockResolvedValue({ action: "submitted", receiptId: "once" });
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: "one only" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh session status" }),
    );
  });
  await act(async () => {
    view.currentGlobal().onopen?.();
    view.currentStream().onopen?.();
    view.currentStream().send("replay_complete", {});
  });
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  expect(screen.getByLabelText("Message input")).toHaveProperty(
    "disabled",
    true,
  );
  expect(post).toHaveBeenCalledOnce();
});

it("preserves a draft when a stalled idle check is interrupted by a manual refresh", async () => {
  const view = await renderLiveConversation({ mode: "idle" });
  const input = await screen.findByPlaceholderText("Work with Codex");
  fireEvent.change(input, { target: { value: "still here" } });
  const post = vi.spyOn(api, "sendSessionMessage");
  const stall: typeof api.fetchSession = (_id, _external, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Cancelled")));
    });
  const check = vi
    .spyOn(api, "fetchSession")
    .mockImplementationOnce(stall)
    .mockImplementationOnce(stall);
  vi.useFakeTimers();
  // Returning to the tab restarts the probe while the composer keeps waiting.
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
  }
  expect(check.mock.calls[0][2]?.aborted).toBe(true);
  const signal = check.mock.calls[1][2];
  expect(signal?.aborted).toBe(false);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh session status" }),
    );
  });
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    view.currentGlobal().onopen?.();
    view.currentStream().onopen?.();
    view.currentStream().send("replay_complete", {});
  });
  expect(screen.getByPlaceholderText("Work with Codex")).toHaveProperty(
    "value",
    "still here",
  );
  expect(screen.getByRole("button", { name: "Send message" })).toHaveProperty(
    "disabled",
    false,
  );
  fireEvent.click(screen.getByRole("button", { name: "Send message" }), {
    detail: 2,
  });
  expect(post).not.toHaveBeenCalled();
});

it("points New Chat to the session list after a timeout and preserves the exact retry", async () => {
  await renderLiveConversation({ mode: "idle" });
  fireEvent.click(screen.getByText("New chat"));
  const prompt = await screen.findByLabelText("Initial prompt");
  const original = window.fetch;
  const submissions: unknown[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url !== "/api/v1/sessions" || init?.method !== "POST")
      return original(url, init);
    submissions.push(JSON.parse(String(init.body)));
    return new Promise<Response>((_resolve, reject) =>
      init.signal?.addEventListener("abort", () => reject(new Error("abort"))),
    );
  });
  fireEvent.change(prompt, { target: { value: "remember this" } });
  const send = screen.getByRole("button", { name: "Start new chat" });
  await waitFor(() => expect(send).toHaveProperty("disabled", false));
  vi.useFakeTimers();
  for (let i = 1; i <= 2; i++) {
    fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(90_000));
    expect(
      screen.getByText(/check the session list before retrying/i),
    ).toBeTruthy();
    expect(prompt).toHaveProperty("value", "remember this");
    expect(submissions).toHaveLength(i);
    if (i === 1) {
      fireEvent.click(screen.getByRole("button", { name: "Back to sessions" }));
      const trigger = document.querySelector<HTMLElement>(
        "[data-new-chat-trigger]",
      )!;
      expect(trigger.getAttribute("aria-pressed")).toBe("false");
      // A second navigation to the list must leave the retained form alone.
      fireEvent.popState(window);
      fireEvent.click(trigger);
      expect(screen.getByLabelText("Initial prompt")).toBe(prompt);
      expect(prompt).toHaveProperty("value", "remember this");
    }
  }
  expect(submissions[0]).toMatchObject({ clientRequestId: expect.any(String) });
  expect(submissions[1]).toEqual(submissions[0]);
});

it("checks the original external reply after a dropped response and waits for its own Codex echo", async () => {
  const { stream, emit } = await renderLiveConversation({
    mode: "replaying",
    peer: true,
  });
  act(() => stream.send("replay_complete", {}));
  const input = await screen.findByPlaceholderText("Work with Codex");
  const original = window.fetch;
  const sends: Record<string, string>[] = [],
    checks: Record<string, string>[] = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.endsWith("/messages")) {
      sends.push(JSON.parse(String(init?.body)));
      throw new TypeError("lost response");
    }
    if (url.endsWith("/reply-status")) {
      checks.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "queued" });
    }
    return original(url, init);
  });
  fireEvent.change(input, { target: { value: "  continue  " } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("Queued in Codex");
  expect(sends).toHaveLength(1);
  const { clientRequestId } = sends[0];
  expect(clientRequestId).toBeTruthy();
  expect(checks).toEqual([{ clientRequestId, text: "continue" }]);
  expect(input).toHaveProperty("value", "");
  act(() =>
    emit({
      type: "user_message",
      id: "unrelated",
      text: "continue",
      clientId: "other",
    }),
  );
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  act(() =>
    emit({
      type: "user_message",
      id: "echo",
      text: "continue",
      clientId: clientRequestId,
    }),
  );
  expect(screen.queryByTestId("pending-codex-reply")).toBeNull();
  expect(screen.queryByText("Queued in Codex")).toBeNull();
  expect(sends).toHaveLength(1);
});

it("requires review of a draft after a send times out and never resends it automatically", async () => {
  await renderLiveConversation({ mode: "idle", managed: true });
  const input = await screen.findByPlaceholderText("Work with Codex");
  const original = window.fetch;
  let posts = 0;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!url.endsWith("/messages")) return original(url, init);
    posts++;
    return new Promise<Response>((_resolve, reject) =>
      init?.signal?.addEventListener("abort", () =>
        reject(new Error("Timed out")),
      ),
    );
  });
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: "preserve this" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await act(async () => vi.advanceTimersByTimeAsync(35_000));
  expect(
    screen.queryByRole("button", { name: "Refresh session status" }),
  ).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(55_000));
  expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();
  expect(input).toHaveProperty("value", "preserve this");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(posts).toBe(1);
});

it("retains the receipt if a lock recheck finds queued work after a host restart", async () => {
  const { row, global, stream } = await renderLiveConversation({
    mode: "replaying",
  });
  act(() => stream.send("replay_complete", {}));
  const busy = {
    ...row,
    lockState: "busy" as const,
    capabilities: { ...row.capabilities, sendMessage: false },
  };
  act(() =>
    global.send("session_upsert", {
      type: "session_upsert",
      sessionId: row.id,
      session: busy,
    }),
  );
  const input = await screen.findByPlaceholderText("Work with Codex");
  const send = vi
    .spyOn(api, "sendSessionMessage")
    .mockResolvedValue({ action: "submitted", receiptId: "once" });
  const check = vi
    .spyOn(api, "fetchSession")
    .mockResolvedValueOnce(busy)
    .mockResolvedValue({ ...busy, externalReplyBlockedReason: "Queued" });
  fireEvent.change(input, { target: { value: "only once" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  const retry = await screen.findByRole("button", { name: "Retry" });
  await act(async () => {
    fireEvent.click(retry);
  });
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  expect(input).toHaveProperty("disabled", true);
  expect(check.mock.calls.every(([, external]) => external)).toBe(true);
  expect(send).toHaveBeenCalledOnce();
});

it("keeps the pending preview busy on a transient offer error until an explicit lock check is possible", async () => {
  const { row, stream } = await renderLiveConversation({ mode: "replaying" });
  act(() => stream.send("replay_complete", {}));
  const input = await screen.findByPlaceholderText("Work with Codex");
  const send = vi
    .spyOn(api, "sendSessionMessage")
    .mockResolvedValue({ action: "submitted", receiptId: "id" });
  const probe = vi
    .spyOn(api, "fetchSession")
    .mockRejectedValueOnce(new api.ApiError(503, "offline"))
    .mockResolvedValue({ ...row, lockState: "busy" });
  fireEvent.change(input, { target: { value: "only once" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(probe).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Send message", busy: true }),
  ).toBeTruthy();
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(screen.getByRole("button", { name: "Retry" }).title).toMatch(
    /external session has closed/,
  );
  const timeout = new AbortController();
  const deadline = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(timeout.signal);
  probe.mockImplementationOnce(
    (_id, _external, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new Error("Session check timed out")),
        );
      }),
  );
  const retry = screen.getByRole("button", { name: "Retry" });
  fireEvent.click(retry);
  expect(deadline).toHaveBeenCalledWith(30_000);
  expect(retry).toHaveProperty("disabled", true);
  await act(async () => timeout.abort());
  expect(screen.getByRole("button", { name: "Retry" })).toBe(retry);
  expect(retry).toHaveProperty("disabled", false);
  expect(screen.getByTestId("pending-codex-reply")).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
});

it("reuses the original request when a disabled peer returns a late creation result", async () => {
  const { machine, replace, row } = await renderLiveConversation({
    peer: true,
    mode: "idle",
  });
  const created = {
    session: {
      ...row,
      id: "ep:peer1234:codex:late",
      nativeId: "late",
      title: "New conversation",
    },
  };
  let finish!: (value: typeof created) => void;
  const create = vi
    .spyOn(api, "createSession")
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    )
    .mockResolvedValue(created);
  fireEvent.click(screen.getByText("New chat"));
  await act(async () => {
    fireEvent.change(screen.getByTestId("new-chat-endpoint-select"), {
      target: { value: machine.id },
    });
  });
  const prompt = screen.getByLabelText("Initial prompt");
  fireEvent.change(prompt, { target: { value: "once" } });
  const start = screen.getByRole("button", { name: "Start new chat" });
  await waitFor(() => expect(start).toHaveProperty("disabled", false));
  fireEvent.click(start);
  expect(create).toHaveBeenCalledOnce();
  machine.enabled = false;
  machine.status = "disabled";
  await act(async () => replace("first"));
  await act(async () => finish(created));
  expect(location.search).not.toContain("late");
  expect(prompt).toHaveProperty("value", "once");
  machine.enabled = true;
  machine.status = "connected";
  await act(async () => replace("first"));
  await waitFor(() => expect(start).toHaveProperty("disabled", false));
  expect(create).toHaveBeenCalledOnce();
  const notice = screen.queryByText(/check the session list before retrying/i);
  await act(async () => {
    fireEvent.keyDown(prompt, { key: "Enter" });
  });
  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
  expect(notice).toBeTruthy();
});

it.each(["lock", "stream"])(
  "ignores an outdated %s 404 when a newer peer row exists",
  async (kind) => {
    const { machine, global, row, stream, currentStream } =
      await renderLiveConversation({ peer: true, mode: "idle" });
    const input = await screen.findByPlaceholderText("Work with Codex");
    fireEvent.change(input, { target: { value: "keep this draft" } });
    const probe = vi.spyOn(api, "fetchSession");
    if (kind === "lock") {
      probe.mockResolvedValueOnce({ ...row, lockState: "busy" });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    let reject!: (e: Error) => void;
    probe.mockImplementationOnce(
      () =>
        new Promise((_, r) => {
          reject = r;
        }),
    );
    vi.useFakeTimers();
    if (kind === "lock")
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    else act(() => stream.onerror?.());
    act(() =>
      global.send("endpoint_sessions_sync", {
        endpointId: machine.id,
        generation: 2,
        sessions: [row],
      }),
    );
    await act(async () => reject(new api.ApiError(404, "Stale")));
    expect(screen.queryByDisplayValue("keep this draft")).toBeTruthy();
    if (kind === "stream") {
      await act(async () => vi.advanceTimersByTimeAsync(2100));
      expect(currentStream()).not.toBe(stream);
    }
  },
);

it("reloads missing machine data on re-enable without losing the New Chat prompt", async () => {
  const { machine, replace } = await renderLiveConversation({
    peer: true,
    mode: "idle",
  });
  fireEvent.click(screen.getByText("New chat"));
  const selector = await screen.findByTestId("new-chat-endpoint-select");
  const lookup = vi
    .spyOn(api, "fetchPodiumWorkspaces")
    .mockRejectedValueOnce(new Error("offline"));
  await act(async () => {
    fireEvent.change(selector, { target: { value: machine.id } });
  });
  const input = screen.getByLabelText("Initial prompt");
  fireEvent.change(input, { target: { value: "still here" } });
  machine.enabled = false;
  machine.status = "disabled";
  await act(async () => replace("first"));
  machine.enabled = true;
  machine.status = "connected";
  await act(async () => replace("first"));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(input).toHaveProperty("value", "still here");
  expect(screen.getByRole("button", { name: "Start new chat" })).toHaveProperty(
    "disabled",
    false,
  );
});

it("shows the neutral reconnecting notice on peer stream_dropped and probes degraded endpoints on Retry", async () => {
  const view = await renderLiveConversation({
    peer: true,
    mode: "idle",
  });
  const { machine, global, stream } = view;

  // 1. Transient peer stream_dropped while endpoint is healthy -> neutral Reconnecting bar, no Retry button.
  vi.useFakeTimers();
  try {
    act(() =>
      stream.send("peer_error", {
        code: "stream_dropped",
        message: "Peer stream dropped",
      }),
    );
    expect(screen.getByTestId("session-reconnecting-banner").textContent).toBe(
      "Reconnecting…",
    );
    expect(screen.queryByTestId("peer-stream-error-banner")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  } finally {
    vi.useRealTimers();
  }

  // 2. Endpoint becomes Action Required (auth_error) -> offline banner appears; failed Retry shows probe message, successful Retry recovers stream.
  const localNode = {
    nodeId: "first",
    hostname: "local-mac",
    version: "3.0.0",
    platform: "darwin",
    pathSeparator: "/" as const,
    protocolVersion: 1 as const,
    authRequired: true,
  };
  const testEndpointSpy = vi
    .spyOn(api, "testSavedEndpoint")
    .mockResolvedValueOnce({
      ok: false,
      code: "auth_error",
      message: "Admin key rejected by peer",
      latencyMs: 8,
    })
    .mockResolvedValueOnce({
      ok: true,
      node: { ...localNode, nodeId: machine.nodeId, hostname: "remote-mac" },
      latencyMs: 12,
    });
  vi.spyOn(api, "fetchEndpoints")
    .mockResolvedValueOnce({
      local: localNode,
      endpoints: [
        {
          ...machine,
          status: "auth_error",
          lastError: "Admin key rejected by peer",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
      ],
      federationAllowed: true,
    })
    .mockResolvedValueOnce({
      local: localNode,
      endpoints: [
        {
          ...machine,
          status: "connected",
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
      ],
      federationAllowed: true,
    });

  act(() => {
    global.send("endpoint_status", {
      endpointId: machine.id,
      status: "auth_error",
      lastError: "Admin key rejected",
      node: { nodeId: machine.nodeId },
    });
  });

  const retryButton = await screen.findByRole("button", { name: "Retry" });
  await act(async () => {
    fireEvent.click(retryButton);
  });
  expect(testEndpointSpy).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("peer-stream-error-banner").textContent).toContain(
    "Admin key rejected by peer",
  );

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  });
  expect(testEndpointSpy).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("peer-stream-error-banner")).toBeNull();
  act(() => {
    view.currentStream().onopen?.();
  });
  expect(screen.queryByTestId("session-offline-banner")).toBeNull();

  // 3. A stale in-flight Retry rejection must not overwrite a stream that recovered first.
  let resolveStaleProbe!: (
    value: Awaited<ReturnType<typeof api.testSavedEndpoint>>,
  ) => void;
  testEndpointSpy.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveStaleProbe = resolve;
      }),
  );
  act(() => {
    global.send("endpoint_status", {
      endpointId: machine.id,
      status: "auth_error",
      lastError: "Brief auth failure",
      node: { nodeId: machine.nodeId },
    });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  // Endpoint recovers and stream opens BEFORE the earlier Retry probe settles.
  act(() => {
    global.send("endpoint_status", {
      endpointId: machine.id,
      status: "connected",
      node: { nodeId: machine.nodeId },
    });
  });
  act(() => {
    view.currentStream().onopen?.();
  });
  await act(async () => {
    resolveStaleProbe({
      ok: false,
      code: "unreachable",
      message: "Stale probe timeout",
      latencyMs: 50,
    });
  });
  expect(screen.queryByTestId("peer-stream-error-banner")).toBeNull();
});

it("runs Fork and Delete dialogs with default Cancel focus, in-flight Escape protection, error retention, SSE deleted cleanup, and bufferedDeletedIds handling", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    forkable: true,
    deletable: true,
  });

  // 1. Fork dialog: optional title, submitting, uncertain fork Open fork button.
  fireEvent.change(screen.getByLabelText("Message input"), {
    target: { value: "unsent draft text" },
  });
  expect(document.querySelector("[data-reply-draft]")).toBeNull();
  const sidebarRow = document.querySelector(
    `[data-session-row="${view.row.id}"]`,
  );
  expect(sidebarRow?.textContent).not.toContain("Draft");
  fireEvent.click(screen.getByTestId("session-actions-button"));
  const forkMenuItem = await screen.findByRole("menuitem", { name: "Fork" });
  await waitFor(() =>
    expect(forkMenuItem.getAttribute("aria-disabled")).not.toBe("true"),
  );
  fireEvent.click(forkMenuItem);
  const forkTitleInput = (await screen.findByLabelText(
    /New session title/i,
  )) as HTMLInputElement;
  expect(forkTitleInput.placeholder).toContain("Live conversation");
  fireEvent.change(forkTitleInput, { target: { value: "  My branch  " } });

  const forkSpy = vi
    .spyOn(api, "forkSession")
    .mockRejectedValueOnce(
      new api.ApiError(
        503,
        "Fork timed out",
        "runtime_unavailable",
        "codex:uncertain-child",
      ),
    );
  fireEvent.click(screen.getByRole("button", { name: "Fork session" }));
  await waitFor(() => {
    expect(
      screen.getByTestId("open-uncertain-fork-dialog-button"),
    ).toBeTruthy();
  });
  expect(forkSpy).toHaveBeenCalledWith(view.row.id, {
    clientRequestId: expect.any(String),
    title: "My branch",
  });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  // 2. Delete dialog: default focus on Cancel, Codex + unsent draft warnings,
  // Escape blocked while submitting, error kept inside dialog, then success closes dialog
  // and announces "Session deleted".
  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
  expect(document.activeElement).toBe(cancelBtn);
  expect(
    screen.getByText(/unsent reply draft in this tab will also be discarded/i),
  ).toBeTruthy();
  expect(screen.getByText(/spawned subagent threads/i)).toBeTruthy();

  let rejectDelete!: (err: unknown) => void;
  const deleteSpy = vi.spyOn(api, "deleteSession").mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectDelete = reject;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
  const deleteDialog = screen.getByRole("dialog", { name: "Delete session" });
  fireEvent.keyDown(deleteDialog, { key: "Escape" });
  // Still open while submitting.
  expect(screen.getByRole("dialog", { name: "Delete session" })).toBeTruthy();

  await act(async () => {
    rejectDelete(
      new api.ApiError(409, "Open in another Codex terminal", "session_busy"),
    );
  });
  await waitFor(() => {
    expect(
      screen
        .getAllByRole("alert")
        .some((el) =>
          el.textContent?.includes("Open in another Codex terminal"),
        ),
    ).toBe(true);
  });

  // Now succeed -> dialog closes, session removed, live status announces "Session deleted".
  deleteSpy.mockResolvedValueOnce({
    deleted: true,
    sessionId: view.row.id,
  });
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });
  expect(deleteSpy).toHaveBeenLastCalledWith(view.row.id, "first");
  await waitFor(() => {
    expect(
      screen
        .getAllByRole("status")
        .some((el) => el.textContent?.includes("Session deleted")),
    ).toBe(true);
  });
  // Deleted session is cleared from view (no draft leaked back).
  expect(screen.queryByLabelText("Message input")).toBeNull();
});

it("applies endpoint_sessions_sync bufferedDeletedIds before mergeSessionSnapshot and retires Delete dialog on peer identity change", async () => {
  const view = await renderLiveConversation({
    peer: true,
    mode: "idle",
    deletable: true,
  });

  // Open Delete dialog, then peer changes identity (node_mismatch) -> dialog retires cleanly.
  fireEvent.click(screen.getByTestId("session-actions-button"));
  const deleteMenuItem = await screen.findByRole("menuitem", {
    name: "Delete",
  });
  await waitFor(() =>
    expect(deleteMenuItem.getAttribute("aria-disabled")).not.toBe("true"),
  );
  fireEvent.click(deleteMenuItem);
  expect(
    await screen.findByRole("dialog", { name: "Delete session" }),
  ).toBeTruthy();

  await act(async () => {
    view.currentGlobal().send("endpoint_status", {
      endpointId: view.machine.id,
      status: "node_mismatch",
      lastError: "Peer identity changed",
      node: { nodeId: "different-node" },
    });
  });
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });

  // Reconnect peer and send endpoint_sessions_sync carrying bufferedDeletedIds for
  // the currently selected session -> selected session is evicted cleanly.
  await act(async () => {
    view.currentGlobal().send("endpoint_status", {
      endpointId: view.machine.id,
      status: "connected",
      node: { nodeId: view.machine.nodeId },
    });
    view.currentGlobal().send("endpoint_sessions_sync", {
      endpointId: view.machine.id,
      sessions: [],
      bufferedDeletedIds: [view.row.id],
    });
  });
  await waitFor(() => {
    expect(screen.queryByLabelText("Message input")).toBeNull();
  });
});

it("does not misclassify non-delete session_removed while DELETE is in flight, and closes non-submitting Delete/Fork dialogs on cross-tab delete", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    forkable: true,
    deletable: true,
  });

  // 1. Open Delete dialog and start submitting; an ordinary session_removed (without deleted: true)
  // must NOT swallow the HTTP DELETE failure or announce "Session deleted".
  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

  let rejectDelete!: (err: unknown) => void;
  vi.spyOn(api, "deleteSession").mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectDelete = reject;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

  await act(async () => {
    view.currentGlobal().send("session_removed", {
      type: "session_removed",
      sessionId: view.row.id,
      reason: "Turn 1 failed",
    });
  });

  // Delete dialog stays open (submitting) until HTTP settles; no false "Session deleted".
  expect(screen.getByRole("dialog", { name: "Delete session" })).toBeTruthy();
  expect(
    screen
      .queryAllByRole("status")
      .some((el) => el.textContent?.includes("Session deleted")),
  ).toBe(false);

  await act(async () => {
    rejectDelete(
      new api.ApiError(
        504,
        "Delete outcome unknown",
        "endpoint_outcome_unknown",
      ),
    );
  });
  await waitFor(() => {
    expect(
      screen
        .getAllByRole("alert")
        .some((el) => el.textContent?.includes("Delete outcome unknown")),
    ).toBe(true);
  });

  // 2. While Delete dialog is open (not submitting), a cross-tab explicit deleted: true closes it silently.
  await act(async () => {
    view.currentGlobal().send("session_removed", {
      type: "session_removed",
      sessionId: view.row.id,
      deleted: true,
    });
  });
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });
});

it("ignores a delayed DELETE rejection after cross-tab sign-out on the same host", async () => {
  await renderLiveConversation({
    mode: "idle",
    deletable: true,
  });

  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

  let rejectDelete!: (err: unknown) => void;
  vi.spyOn(api, "deleteSession").mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectDelete = reject;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

  // Simulate cross-tab sign-out broadcast, then resolve auth back on the same host.
  const signOutBc = new BroadcastChannel("podium:sign-out");
  await act(async () => {
    signOutBc.postMessage({ type: "sign-out" });
  });
  signOutBc.close();
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });

  await act(async () => {
    rejectDelete(new api.ApiError(500, "Late stale failure", "internal_error"));
  });
  // Stale rejection must NOT reopen the retired Delete dialog.
  expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
});

it("does not trap a submitting Delete dialog across an ordinary SSE reconnect and retires Fork dialog on cross-tab delete", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    forkable: true,
    deletable: true,
  });

  // 1. Start Delete submit, trigger an ordinary SSE error + reconnect, then reject DELETE.
  // Dialog must exit submitting state and surface the error instead of staying trapped.
  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));

  let rejectDelete!: (err: unknown) => void;
  vi.spyOn(api, "deleteSession").mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectDelete = reject;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

  await act(async () => {
    view.currentGlobal().onerror?.();
    view.currentGlobal().onopen?.();
  });

  await act(async () => {
    rejectDelete(
      new api.ApiError(504, "Reconnect test error", "endpoint_outcome_unknown"),
    );
  });
  await waitFor(() => {
    expect(
      screen
        .getAllByRole("alert")
        .some((el) => el.textContent?.includes("Reconnect test error")),
    ).toBe(true);
  });
  expect(
    (screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });

  // 2. Open Fork dialog (non-submitting); cross-tab explicit delete closes it silently.
  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Fork" }));
  expect(screen.getByRole("dialog", { name: "Fork session" })).toBeTruthy();

  await act(async () => {
    view.currentGlobal().send("session_removed", {
      type: "session_removed",
      sessionId: view.row.id,
      deleted: true,
    });
  });
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Fork session" })).toBeNull();
  });
});

it("retires an open remote DeleteSessionDialog when endpoint_status SSE clears hasApiKey", async () => {
  const view = await renderLiveConversation({
    peer: true,
    mode: "idle",
    deletable: true,
  });

  fireEvent.click(screen.getByTestId("session-actions-button"));
  const deleteMenuItem = await screen.findByRole("menuitem", {
    name: "Delete",
  });
  await waitFor(() =>
    expect(deleteMenuItem.getAttribute("aria-disabled")).not.toBe("true"),
  );
  fireEvent.click(deleteMenuItem);
  expect(
    await screen.findByRole("dialog", { name: "Delete session" }),
  ).toBeTruthy();

  await act(async () => {
    view.currentGlobal().send("endpoint_status", {
      endpointId: view.machine.id,
      hasApiKey: false,
      status: "connected",
    });
  });
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });
});

it("restores focus to the actions trigger when cancelling Fork or Delete opened from the desktop popover", async () => {
  await renderLiveConversation({
    mode: "idle",
    forkable: true,
    deletable: true,
  });

  const actionsTrigger = screen.getByTestId("session-actions-button");

  // Fork dialog Cancel restores focus to the header overflow trigger.
  fireEvent.click(actionsTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Fork" }));
  expect(screen.getByRole("dialog", { name: "Fork session" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Fork session" })).toBeNull();
  });
  expect(document.activeElement).toBe(actionsTrigger);

  // Delete dialog Cancel restores focus to the header overflow trigger.
  fireEvent.click(actionsTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect(screen.getByRole("dialog", { name: "Delete session" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });
  expect(document.activeElement).toBe(actionsTrigger);
});

it("merges SSE queue_state snapshots by (generation, revision), ignores stale revisions, accepts new generation, and clears queue on confirmed delete", async () => {
  const view = await renderLiveConversation({
    agentId: "copilot",
    mode: "running",
    managed: true,
    deletable: true,
  });

  // Emit generation "g1" revision 2 via SSE.
  await act(async () => {
    view.currentStream().send("queue_state", {
      sessionId: view.row.id,
      backend: "host",
      generation: "g1",
      revision: 2,
      items: [
        {
          id: "q1",
          text: "Rev 2 item",
          status: "queued",
          createdAt: "2026-12-15T00:00:01Z",
          updatedAt: "2026-12-15T00:00:01Z",
          editable: true,
        },
      ],
      paused: false,
      canResume: false,
      writable: true,
      canEnqueue: true,
    });
  });
  expect(screen.getByText("Rev 2 item")).toBeTruthy();

  // Stale revision 1 in same generation MUST be ignored.
  await act(async () => {
    view.currentStream().send("queue_state", {
      sessionId: view.row.id,
      backend: "host",
      generation: "g1",
      revision: 1,
      items: [
        {
          id: "q0",
          text: "Stale rev 1 item",
          status: "queued",
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          editable: true,
        },
      ],
      paused: false,
      canResume: false,
      writable: true,
      canEnqueue: true,
    });
  });
  expect(screen.getByText("Rev 2 item")).toBeTruthy();
  expect(screen.queryByText("Stale rev 1 item")).toBeNull();

  // New generation "g2" with lower revision 1 MUST be accepted (server restart).
  await act(async () => {
    view.currentStream().send("queue_state", {
      sessionId: view.row.id,
      backend: "host",
      generation: "g2",
      revision: 1,
      items: [
        {
          id: "q2",
          text: "Restarted gen 2 item",
          status: "queued",
          createdAt: "2026-12-15T00:01:00Z",
          updatedAt: "2026-12-15T00:01:00Z",
          editable: true,
        },
      ],
      paused: true,
      pauseReason: "restarted",
      canResume: true,
      writable: true,
      canEnqueue: true,
    });
  });
  expect(screen.getByText("Restarted gen 2 item")).toBeTruthy();

  // Confirmed deletion clears the queue tray cleanly.
  await act(async () => {
    view.currentGlobal().send("session_removed", {
      type: "session_removed",
      sessionId: view.row.id,
      deleted: true,
    });
  });
  await waitFor(() => {
    expect(screen.queryByTestId("session-queue-tray")).toBeNull();
  });
});

it("refreshes session queue snapshot on 409 queue_conflict during normal Send", async () => {
  const fetchQueueSpy = vi.spyOn(api, "fetchSessionQueue");
  const sendSpy = vi.spyOn(api, "sendSessionMessage");
  try {
    const view = await renderLiveConversation({
      agentId: "codex",
      mode: "idle",
      managed: false,
    });
    const coldSnap = {
      sessionId: view.row.id,
      backend: "native" as const,
      generation: "g-codex",
      revision: 5,
      items: [
        {
          id: "cx-cold-1",
          text: "Persisted Codex prompt",
          status: "queued" as const,
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          editable: true,
        },
      ],
      paused: true,
      pauseReason: "native_resumes_on_load" as const,
      canResume: true,
      writable: true,
      canEnqueue: false,
    };
    sendSpy.mockRejectedValueOnce(
      new api.ApiError(409, "Codex has queued messages", "queue_conflict"),
    );
    fetchQueueSpy.mockResolvedValueOnce(coldSnap);

    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Normal send" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(fetchQueueSpy).toHaveBeenCalledWith(view.row.id);
    });
    expect(await screen.findByText("Persisted Codex prompt")).toBeTruthy();
  } finally {
    fetchQueueSpy.mockRestore();
    sendSpy.mockRestore();
  }
});

it("refreshes session queue snapshot when an externally locked Host session unlocks", async () => {
  const fetchQueueSpy = vi.spyOn(api, "fetchSessionQueue");
  try {
    const view = await renderLiveConversation({
      agentId: "copilot",
      mode: "idle",
      managed: false,
    });

    const lockedRow: UnifiedSession = {
      ...view.row,
      lockState: "busy",
      lockReason: "Open in another terminal",
      capabilities: {
        ...view.row.capabilities,
        sendMessage: false,
        queueMessage: false,
      },
    };
    const unlockedRow: UnifiedSession = {
      ...view.row,
      lockState: undefined,
      lockReason: undefined,
      capabilities: {
        ...view.row.capabilities,
        sendMessage: true,
        queueMessage: true,
      },
    };

    const lockedSnap = {
      sessionId: view.row.id,
      backend: "host" as const,
      generation: "g-lock",
      revision: 2,
      items: [
        {
          id: "q-lock-1",
          text: "Paused while busy",
          status: "queued" as const,
          createdAt: "2026-12-15T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          editable: true,
        },
      ],
      paused: true,
      pauseReason: "session_busy" as const,
      lastError: "Open in another terminal",
      canResume: false,
      writable: false,
      canEnqueue: false,
    };
    const unlockedSnap = {
      ...lockedSnap,
      revision: 3,
      canResume: true,
      writable: true,
      canEnqueue: true,
    };

    // First keep the session locked while both `session_upsert` (lock) and
    // `queue_state` arrive; only after unlocking should `fetchSessionQueue`
    // return the writable snapshot.
    fetchQueueSpy.mockResolvedValue(lockedSnap);

    await act(async () => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: view.row.id,
        session: lockedRow,
      });
      view.currentStream().send("queue_state", lockedSnap);
    });

    expect(await screen.findByText("Paused while busy")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    const callsWhileLocked = fetchQueueSpy.mock.calls.length;

    // External client exits -> session unlocks via session_upsert -> App re-fetches queue.
    fetchQueueSpy.mockResolvedValueOnce(unlockedSnap);
    await act(async () => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: view.row.id,
        session: unlockedRow,
      });
    });

    await waitFor(() => {
      expect(fetchQueueSpy.mock.calls.length).toBeGreaterThan(callsWhileLocked);
    });
    expect(
      await screen.findByRole("button", { name: "Continue" }),
    ).toBeTruthy();
  } finally {
    fetchQueueSpy.mockRestore();
  }
});

it("keeps selected remote session open when an action returns 501 endpoint_feature_unsupported", async () => {
  const interruptSpy = vi
    .spyOn(api, "interruptSessionTurn")
    .mockRejectedValueOnce(
      new api.ApiError(
        501,
        'Remote host "Other" (v3.0.0) does not support this feature. Update Agent Maestro on "Other".',
        "endpoint_feature_unsupported",
      ),
    );
  try {
    const view = await renderLiveConversation({
      peer: true,
      mode: "running",
      managed: true,
    });
    await act(async () => {
      view.currentGlobal().send("session_upsert", {
        type: "session_upsert",
        sessionId: view.row.id,
        session: {
          ...view.row,
          capabilities: { ...view.row.capabilities, interruptTurn: true },
        },
      });
    });

    const stopBtn = await screen.findByRole("button", { name: /Stop/i });
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(interruptSpy).toHaveBeenCalledWith(view.row.id);
    });
    // Session must NOT be evicted on 501 endpoint_feature_unsupported.
    expect(screen.getByLabelText("Message input")).toBeTruthy();
  } finally {
    interruptSpy.mockRestore();
  }
});

it("wakes offline endpoints with throttle on visibility return, sidebar refresh, and offline transcript Retry (without calling testSavedEndpoint)", async () => {
  const wakeSpy = vi
    .spyOn(api, "wakeOfflineEndpoints")
    .mockResolvedValue({ wokenIds: ["peer1"] });
  const testSavedSpy = vi.spyOn(api, "testSavedEndpoint");
  const origVisibility = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState",
  );
  try {
    const view = await renderLiveConversation({ peer: true, mode: "idle" });
    // Put peer into unreachable/offline status via global SSE.
    act(() => {
      view.global.send("endpoint_status", {
        endpointId: view.machine.id,
        status: "unreachable",
        lastErrorCode: "tunnel_offline",
        lastError:
          "Machine may be offline or its forwarded port stopped. Will retry automatically; if the URL changed, edit the endpoint.",
        node: { nodeId: view.machine.nodeId },
      });
    });
    expect(wakeSpy).not.toHaveBeenCalled();

    // First visibility return triggers wakeOfflineEndpoints().
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(wakeSpy).toHaveBeenCalledTimes(1));

    // Immediate second visibility return within 5s throttle is suppressed.
    document.dispatchEvent(new Event("visibilitychange"));
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    // Offline transcript Retry calls wakeOfflineEndpoints() ONLY (never testSavedEndpoint),
    // and keeps the calm offline banner instead of an alert error.
    const offlineBanner = await screen.findByTestId("session-offline-banner");
    expect(offlineBanner.textContent).toContain("live messages unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(wakeSpy).toHaveBeenCalledTimes(2));
    expect(testSavedSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("peer-stream-error-banner")).toBeNull();

    // Explicit sidebar Refresh still wakes offline endpoints immediately.
    fireEvent.click(screen.getByRole("button", { name: "Refresh sessions" }));
    await waitFor(() => expect(wakeSpy).toHaveBeenCalledTimes(3));

    // Deferred wake when visibility returns while global SSE is reconnecting:
    // must NOT fire while globalConn !== "connected", and must fire once when global SSE reopens.
    // Re-mark the peer offline after the Refresh mock returned a healthy fixture.
    act(() => {
      view.currentGlobal().send("endpoint_status", {
        endpointId: view.machine.id,
        status: "unreachable",
        lastErrorCode: "tunnel_offline",
        lastError:
          "Machine may be offline or its forwarded port stopped. Will retry automatically; if the URL changed, edit the endpoint.",
        node: { nodeId: view.machine.nodeId },
      });
    });
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(10_000);
      act(() => {
        view.currentGlobal().onerror?.();
      });
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(wakeSpy).toHaveBeenCalledTimes(3);

      // Advance past the 2500ms global EventSource reconnect timer so a fresh stream opens.
      act(() => {
        vi.advanceTimersByTime(2_600);
      });
      act(() => {
        view.currentGlobal().onopen?.();
      });
      expect(wakeSpy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    wakeSpy.mockRestore();
    testSavedSpy.mockRestore();
    if (origVisibility) {
      Object.defineProperty(document, "visibilityState", origVisibility);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
  }
});

it("refreshes DeleteSessionDialog on 409 background_tasks_running and sends confirmBackgroundStop=1 only after warning is shown", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    managed: true,
    deletable: true,
  });

  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect(
    await screen.findByRole("dialog", { name: "Delete session" }),
  ).toBeTruthy();
  expect(screen.queryByTestId("delete-background-work-warning")).toBeNull();

  // First confirm without background warning sends NO confirmBackgroundStop option.
  const deleteSpy = vi
    .spyOn(api, "deleteSession")
    .mockRejectedValueOnce(
      new api.ApiError(
        409,
        "Active background work is running",
        "background_tasks_running",
      ),
    )
    .mockResolvedValueOnce({ deleted: true, sessionId: view.row.id });
  const fetchSessionSpy = vi.spyOn(api, "fetchSession").mockResolvedValueOnce({
    ...view.row,
    activity: {
      backgroundRunning: 1,
      subagentsRunning: 0,
      unknown: 0,
      evidence: "runtime",
    },
  });

  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

  // Dialog refreshes live session state, switches into warning state, and requires a second click.
  await waitFor(() => {
    expect(
      screen.getByTestId("delete-background-work-warning").textContent,
    ).toContain("1 background command");
  });
  expect(fetchSessionSpy).toHaveBeenCalledWith(view.row.id);
  expect(deleteSpy).toHaveBeenCalledTimes(1);
  expect(deleteSpy).toHaveBeenNthCalledWith(1, view.row.id, "first");

  // Second confirmation sends confirmBackgroundStop: true.
  fireEvent.click(
    screen.getByRole("button", { name: "Stop tasks and delete" }),
  );
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });
  expect(deleteSpy).toHaveBeenCalledTimes(2);
  expect(deleteSpy).toHaveBeenNthCalledWith(2, view.row.id, "first", {
    confirmBackgroundStop: true,
  });
});

it("updates an open DeleteSessionDialog live when session_upsert adds active background work", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    managed: true,
    deletable: true,
  });

  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect(
    await screen.findByRole("dialog", { name: "Delete session" }),
  ).toBeTruthy();
  expect(screen.queryByTestId("delete-background-work-warning")).toBeNull();

  await act(async () => {
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        activity: {
          backgroundRunning: 0,
          subagentsRunning: 2,
          unknown: 0,
          evidence: "runtime",
        },
      },
    });
  });

  await waitFor(() => {
    expect(
      screen.getByTestId("delete-background-work-warning").textContent,
    ).toContain("2 subagents");
  });

  const deleteSpy = vi
    .spyOn(api, "deleteSession")
    .mockResolvedValueOnce({ deleted: true, sessionId: view.row.id });
  fireEvent.click(
    screen.getByRole("button", { name: "Stop tasks and delete" }),
  );
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: "Delete session" })).toBeNull();
  });
  expect(deleteSpy).toHaveBeenCalledWith(view.row.id, "first", {
    confirmBackgroundStop: true,
  });
});

it("opens ActivityDrawer from the header chip, enforces mutual exclusivity with ResourcePreview, and enriches DeleteSessionDialog with active task labels", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        media: query,
        matches: query.includes("width >= 80rem"),
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => true,
      }) as unknown as MediaQueryList,
  );

  const view = await renderLiveConversation({
    mode: "idle",
    managed: true,
    deletable: true,
  });

  // Deliver a transcript assistant reply containing a file link + live task_state snapshot.
  await act(async () => {
    view.currentStream().send("event", {
      seq: 20,
      ts: "2026-12-31T10:00:00.000Z",
      type: "assistant_text",
      id: "a-link",
      phase: "final",
      text: "Inspect [README.md](README.md) while dev server runs.",
    });
    view.currentStream().send("task_state", {
      sessionId: view.row.id,
      generation: "gen-1",
      revision: 1,
      counts: {
        backgroundRunning: 1,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      },
      tasks: [
        {
          id: "shell-dev",
          kind: "shell",
          nativeTaskId: "dev",
          label: "pnpm dev --port 5173",
          state: "running",
          stateEvidence: "runtime",
          startedAt: "2026-12-31T10:00:00.000Z",
          capabilities: {
            stop: false,
            readOutput: false,
            openTranscript: false,
          },
        },
      ],
    });
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        activity: {
          backgroundRunning: 1,
          subagentsRunning: 0,
          unknown: 0,
          evidence: "runtime",
        },
      },
    });
  });

  // Open ActivityDrawer from the header chip.
  const chip = await screen.findByTestId("header-activity-chip");
  expect(chip.textContent).toContain("1 active");
  fireEvent.click(chip);
  const drawer = await screen.findByTestId("activity-drawer");
  expect(drawer.textContent).toContain("pnpm dev --port 5173");

  // Opening a ResourcePreview link closes ActivityDrawer (mutually exclusive).
  vi.spyOn(api, "fetchPreview").mockResolvedValueOnce({
    kind: "markdown",
    path: "/workspace/demo/README.md",
    content: "# Demo",
  });
  fireEvent.click(await screen.findByRole("button", { name: "README.md" }));
  await waitFor(() => {
    expect(screen.queryByTestId("activity-drawer")).toBeNull();
    expect(
      screen.getByRole("complementary", { name: "Resource preview" }),
    ).toBeTruthy();
  });

  // Opening ActivityDrawer closes ResourcePreview and does not lose focus back to the preview link.
  fireEvent.click(screen.getByTestId("header-activity-chip"));
  await waitFor(() => {
    expect(screen.getByTestId("activity-drawer")).toBeTruthy();
    expect(
      screen.queryByRole("complementary", { name: "Resource preview" }),
    ).toBeNull();
  });
  expect(document.activeElement).not.toBe(
    screen.getByRole("button", { name: "README.md" }),
  );

  // DeleteSessionDialog displays enriched active task labels from taskSnapshot.
  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  const taskList = await screen.findByTestId("delete-active-task-list");
  expect(taskList.textContent).toContain("pnpm dev --port 5173");
});

it("surfaces the error message when a second 409 background_tasks_running arrives after the warning was already shown, and does not overwrite newer SSE state on refresh", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    managed: true,
    deletable: true,
  });

  // Start with active background work so warning is already rendered on first click.
  await act(async () => {
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        activity: {
          backgroundRunning: 1,
          subagentsRunning: 0,
          unknown: 0,
          evidence: "runtime",
        },
      },
    });
  });

  fireEvent.click(screen.getByTestId("session-actions-button"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  expect(
    await screen.findByTestId("delete-background-work-warning"),
  ).toBeTruthy();

  let resolveFetch!: (s: UnifiedSession) => void;
  const fetchPromise = new Promise<UnifiedSession>((resolve) => {
    resolveFetch = resolve;
  });
  vi.spyOn(api, "fetchSession").mockReturnValueOnce(fetchPromise);
  vi.spyOn(api, "deleteSession").mockRejectedValueOnce(
    new api.ApiError(
      409,
      "Background tasks still stopping; retry shortly",
      "background_tasks_running",
    ),
  );

  fireEvent.click(
    screen.getByRole("button", { name: "Stop tasks and delete" }),
  );

  // Error message must be shown rather than silently cleared.
  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toContain(
      "Background tasks still stopping; retry shortly",
    );
  });

  // A newer SSE session_upsert updates title while the stale fetchSession is in flight.
  await act(async () => {
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        title: "Fresh SSE Title",
        activity: {
          backgroundRunning: 2,
          subagentsRunning: 0,
          unknown: 0,
          evidence: "runtime",
        },
      },
    });
  });

  // Stale fetchSession resolves with an older title — must NOT overwrite sessions list.
  await act(async () => {
    resolveFetch({
      ...view.row,
      title: "Stale HTTP Title",
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      },
    });
    await Promise.resolve();
  });

  expect(screen.queryByText("Stale HTTP Title")).toBeNull();
  expect(screen.getAllByText("Fresh SSE Title").length).toBeGreaterThan(0);
});

it("clears stale downgraded sessionTaskSnapshot on SSE reconnect with afterSeq > 0 when replay_complete arrives without task_state", async () => {
  const view = await renderLiveConversation({
    agentId: "copilot",
    mode: "running",
    managed: true,
  });

  // Stream initial tool call + backgrounded result + live running task_state.
  await act(async () => {
    view.emit({
      type: "user_message",
      id: "u1",
      turnId: "t1",
      text: "Run bg job",
    });
    view.emit({
      type: "tool_call",
      turnId: "t1",
      callId: "call-bg-1",
      name: "bash",
      kind: "command",
      status: "running",
      input: { command: "sleep 60" },
    });
    view.emit({
      type: "tool_result",
      turnId: "t1",
      callId: "call-bg-1",
      output: "Started shell 0",
      backgrounded: true,
      task: { taskId: "shell-0", kind: "shell" },
    });
    view.currentStream().send("task_state", {
      sessionId: view.row.id,
      generation: "g-old",
      revision: 1,
      tasks: [
        {
          id: "shell-0",
          kind: "shell",
          nativeTaskId: "0",
          label: "sleep 60",
          originCallId: "call-bg-1",
          state: "running",
          stateEvidence: "runtime",
          startedAt: "2026-12-15T00:00:00Z",
          capabilities: {
            openTranscript: false,
            readOutput: false,
            stop: false,
          },
        },
      ],
      counts: {
        backgroundRunning: 1,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      },
      truncatedActive: 0,
      truncatedUnknown: 0,
      truncatedFinished: 0,
    } satisfies SessionTaskSnapshot);
  });

  expect(screen.getByText(/Running in background/)).toBeTruthy();

  // Simulate SSE disconnect (downgrades running -> unknown) followed by EventSource
  // reconnect (with afterSeq > 0) after the 2s retry timer where the restarted host
  // has 0 tasks and omits `task_state`.
  vi.useFakeTimers();
  const prevStream = view.currentStream();
  await act(async () => {
    prevStream.onerror?.();
  });
  expect(screen.getByText("No completion recorded")).toBeTruthy();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_100);
  });
  const reconnectedStream = view.currentStream();
  expect(reconnectedStream).not.toBe(prevStream);
  expect(reconnectedStream.url).toContain("afterSeq=3");

  await act(async () => {
    reconnectedStream.onopen?.();
    reconnectedStream.send("replay_complete", {});
  });

  // Snapshot must be cleared so the row reverts from stale downgraded "No completion recorded"
  // back to the clean no-snapshot fallback ("Started in background").
  expect(screen.queryByText("No completion recorded")).toBeNull();
  expect(screen.getByText("Started in background")).toBeTruthy();
});

it("downgradeTaskSnapshotOnDisconnect moves truncatedActive into truncatedUnknown and clears truncatedActive", () => {
  const snap: SessionTaskSnapshot = {
    sessionId: "codex:one",
    generation: "g1",
    revision: 2,
    counts: {
      backgroundRunning: 1,
      subagentsRunning: 2,
      unknown: 1,
      evidence: "runtime",
    },
    truncatedActive: 2,
    truncatedUnknown: 1,
    tasks: [
      {
        id: "shell-1",
        kind: "shell",
        nativeTaskId: "1",
        label: "dev server",
        state: "running",
        stateEvidence: "runtime",
        capabilities: { stop: true, readOutput: false, openTranscript: false },
      },
    ],
  };

  const downgraded = downgradeTaskSnapshotOnDisconnect(snap);
  expect(downgraded).not.toBeNull();
  expect(downgraded!.counts).toEqual({
    backgroundRunning: 0,
    subagentsRunning: 0,
    unknown: 4,
    evidence: "transcript",
  });
  expect(downgraded!.truncatedActive).toBeUndefined();
  expect(downgraded!.truncatedUnknown).toBe(3);
  expect(downgraded!.tasks[0].state).toBe("unknown");
  expect(downgraded!.tasks[0].capabilities.stop).toBe(false);
});

it("clears ActivityDrawer state on cross-tab sign-out so re-authentication does not reopen a stale drawer", async () => {
  let signOut!: { onmessage?: () => void };
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      onmessage?: () => void;
      constructor(name: string) {
        if (name === "podium:sign-out") signOut = this;
      }
      postMessage() {}
      close() {}
    },
  );
  const view = await renderLiveConversation({ mode: "idle", managed: true });
  await act(async () => {
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        activity: {
          backgroundRunning: 1,
          subagentsRunning: 0,
          unknown: 0,
          evidence: "runtime",
        },
      },
    });
  });

  fireEvent.click(await screen.findByTestId("header-activity-chip"));
  expect(await screen.findByTestId("activity-drawer")).toBeTruthy();

  vi.spyOn(api, "fetchAuthStatus").mockResolvedValueOnce({
    authRequired: true,
    adminKeyConfigured: true,
    authenticated: false,
  });
  await act(async () => {
    signOut.onmessage?.();
  });
  const input = await screen.findByLabelText("Admin API Key");
  vi.spyOn(api, "loginWithAdminKey").mockResolvedValue({ authenticated: true });
  fireEvent.change(input, { target: { value: "fixture" } });
  fireEvent.submit(input.closest("form")!);

  await screen.findByLabelText("Message input");
  expect(screen.queryByTestId("activity-drawer")).toBeNull();
});

it("drills into a child subagent transcript with a single active SSE stream, preserves parent draft/unread, supports depth-2 nesting, and clears cleanly when parent is deleted", async () => {
  const view = await renderLiveConversation({ mode: "idle", managed: true });
  const parentStream = view.currentStream();
  expect(parentStream.url).toContain("/api/v1/sessions/codex%3Aone/events");

  // Type an unsent draft in the parent composer to verify it survives child drill-down.
  const composer = await screen.findByLabelText("Message input");
  fireEvent.change(composer, { target: { value: "Keep my parent draft" } });

  // Emit parent transcript turn + subagent spawn tool call + task_state with `openTranscript: true`.
  await act(async () => {
    view.emit({ type: "user_message", id: "u1", text: "Run a subagent" });
    view.emit({
      type: "tool_call",
      id: "tc1",
      callId: "call-spawn-1",
      name: "spawn_agent",
      input: { role: "reviewer", prompt: "Inspect code" },
      task: { taskId: "sub-child-1", kind: "subagent" },
    });
    parentStream.send("task_state", {
      sessionId: view.row.id,
      generation: "g-parent",
      revision: 1,
      counts: {
        backgroundRunning: 0,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      },
      tasks: [
        {
          id: "sub-child-1",
          kind: "subagent",
          nativeTaskId: "child-1",
          label: "Hubble",
          detail: "Inspect code",
          originCallId: "call-spawn-1",
          childSessionId: "codex:child-1",
          state: "running",
          stateEvidence: "runtime",
          capabilities: {
            stop: false,
            readOutput: false,
            openTranscript: true,
          },
        },
      ],
    });
  });

  // Click inline `Open ->` on the Subagent card.
  const openBtn = await screen.findByTestId("subagent-open-transcript");
  fireEvent.click(openBtn);

  // Single active SSE stream: parent stream closes, child task stream opens.
  await waitFor(() => {
    expect(parentStream.close).toHaveBeenCalled();
    expect(view.currentStream().url).toContain(
      "/api/v1/sessions/codex%3Aone/tasks/sub-child-1/events",
    );
  });
  const childStream1 = view.currentStream();
  expect(childStream1.url).not.toContain("includeSubagentInteractions");

  // Read-only footer replaces composer; header shows child breadcrumb.
  expect(await screen.findByTestId("subagent-readonly-footer")).toBeTruthy();
  expect(screen.queryByLabelText("Message input")).toBeNull();

  // Emit child transcript events + nested depth-2 subagent task_state.
  await act(async () => {
    childStream1.onopen?.();
    childStream1.send("event", {
      seq: 1,
      ts: "2026-12-15T00:00:01Z",
      type: "user_message",
      id: "cu1",
      text: "Inspect auth module carefully",
    });
    childStream1.send("event", {
      seq: 2,
      ts: "2026-12-15T00:00:02Z",
      type: "tool_call",
      id: "ctc1",
      callId: "call-nested",
      name: "spawn_agent",
      input: { role: "helper" },
      task: { taskId: "sub-child-2", kind: "subagent" },
    });
    childStream1.send("task_state", {
      sessionId: "codex:child-1",
      generation: "g-child-1",
      revision: 1,
      counts: {
        backgroundRunning: 0,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      },
      tasks: [
        {
          id: "sub-child-2",
          kind: "subagent",
          nativeTaskId: "child-2",
          label: "Kepler",
          originCallId: "call-nested",
          childSessionId: "codex:child-2",
          state: "running",
          stateEvidence: "runtime",
          capabilities: {
            stop: false,
            readOutput: false,
            openTranscript: true,
          },
        },
      ],
    });
    childStream1.send("replay_complete", {});
  });
  expect(await screen.findByText("Inspect auth module carefully")).toBeTruthy();

  // While viewing the child, a parent run completing over global SSE marks the
  // parent unread (`viewedSessionId` is null while childStack is non-empty).
  await act(async () => {
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        status: "running",
        updatedAt: "2026-12-15T00:01:00Z",
      },
    });
    view.currentGlobal().send("session_upsert", {
      type: "session_upsert",
      sessionId: view.row.id,
      session: {
        ...view.row,
        status: "idle",
        updatedAt: "2026-12-15T00:02:00Z",
      },
    });
  });
  expect(screen.getByText("New results")).toBeTruthy();

  // Drill down to depth 2 via nested subagent card.
  const nestedOpenBtn = await screen.findByTestId("subagent-open-transcript");
  fireEvent.click(nestedOpenBtn);
  await waitFor(() => {
    expect(childStream1.close).toHaveBeenCalled();
    expect(view.currentStream().url).toContain(
      "/api/v1/sessions/codex%3Achild-1/tasks/sub-child-2/events",
    );
  });
  const childStream2 = view.currentStream();
  await act(async () => {
    childStream2.onopen?.();
    childStream2.send("event", {
      seq: 1,
      ts: "2026-12-15T00:00:03Z",
      type: "assistant_text",
      id: "c2a1",
      text: "Depth 2 answer",
    });
    childStream2.send("replay_complete", {});
  });
  expect(await screen.findByText("Depth 2 answer")).toBeTruthy();

  // Return to parent: closes depth-2 child stream, reopens parent stream with afterSeq, restores composer draft.
  fireEvent.click(screen.getByTestId("return-to-parent-button"));
  await waitFor(() => {
    expect(childStream2.close).toHaveBeenCalled();
    expect(view.currentStream().url).toContain(
      "/api/v1/sessions/codex%3Aone/events",
    );
    expect(view.currentStream().url).toContain("afterSeq=2");
  });
  const restoredComposer = (await screen.findByLabelText(
    "Message input",
  )) as HTMLTextAreaElement;
  expect(restoredComposer.value).toBe("Keep my parent draft");

  // Re-open child and confirm deleting the parent clears childStack with clear notice.
  const reopenedParentStream = view.currentStream();
  await act(async () => {
    reopenedParentStream.onopen?.();
    reopenedParentStream.send("task_state", {
      sessionId: view.row.id,
      generation: "g-parent",
      revision: 2,
      counts: {
        backgroundRunning: 0,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      },
      tasks: [
        {
          id: "sub-child-1",
          kind: "subagent",
          nativeTaskId: "child-1",
          label: "Hubble",
          detail: "Inspect code",
          originCallId: "call-spawn-1",
          childSessionId: "codex:child-1",
          state: "running",
          stateEvidence: "runtime",
          capabilities: {
            stop: false,
            readOutput: false,
            openTranscript: true,
          },
        },
      ],
    });
    reopenedParentStream.send("replay_complete", {});
  });
  fireEvent.click(await screen.findByTestId("subagent-open-transcript"));
  await waitFor(() =>
    expect(view.currentStream().url).toContain("/tasks/sub-child-1/events"),
  );
  await act(async () => {
    view.currentGlobal().send("session_removed", {
      type: "session_removed",
      sessionId: view.row.id,
      deleted: true,
    });
  });
  expect(
    await screen.findByText("Parent session is no longer available"),
  ).toBeTruthy();
  expect(screen.queryByTestId("subagent-readonly-footer")).toBeNull();
});

it("retires frozen parent running status on child terminal events, avoids false Running on terminal unmatched tool_call, and shows loading when returning to a never-loaded parent opened via Show subagents (P3-13, P3-14)", async () => {
  const view = await renderLiveConversation({
    mode: "idle",
    managed: true,
  });
  const parentB: UnifiedSession = {
    ...view.row,
    id: "codex:parentB",
    nativeId: "parentB",
    title: "Parent B",
    updatedAt: "2026-12-15T00:00:30Z",
  };
  const childOfB: UnifiedSession = {
    ...parentB,
    id: "codex:childB",
    nativeId: "childB",
    title: "Child of B",
    source: "subagent",
    controlMode: "discovered",
    lineage: {
      parentSessionId: parentB.id,
      relation: "subagent",
      taskId: "sub-childB",
      label: "Worker B",
    },
  };

  // Enable Show subagents and open Child of B (Parent B has never had its SSE loaded).
  vi.spyOn(api, "fetchSessions").mockResolvedValue([
    view.row,
    parentB,
    childOfB,
  ]);
  fireEvent.click(screen.getByTestId("toggle-show-subagents"));
  const subRow = await screen.findByText("Worker B");
  fireEvent.click(subRow);

  await waitFor(() =>
    expect(view.currentStream().url).toContain(
      "/api/v1/sessions/codex%3AparentB/tasks/sub-childB/events",
    ),
  );
  const childStream = view.currentStream();
  // Emit a child transcript with an unmatched tool_call on an unknown/terminal task
  // -> must NOT show "Running" badge (P3-13).
  await act(async () => {
    childStream.onopen?.();
    childStream.send("event", {
      seq: 1,
      ts: "2026-12-15T00:00:01Z",
      type: "tool_call",
      id: "tc-orphan",
      callId: "call-orphan",
      name: "Bash",
      input: { command: "echo hi" },
    });
    childStream.send("event", {
      seq: 2,
      ts: "2026-12-15T00:00:02Z",
      type: "assistant_text",
      id: "ca-final",
      phase: "final",
      text: "Completed work.",
    });
    childStream.send("event", {
      seq: 3,
      ts: "2026-12-15T00:00:03Z",
      type: "turn_status",
      status: "idle",
      completion: { outcome: "completed" },
    });
    childStream.send("replay_complete", {});
  });
  expect(await screen.findByText("Completed work.")).toBeTruthy();
  expect(screen.queryByText("Working")).toBeNull();
  expect(screen.queryByText("Working…")).toBeNull();

  // Regression (P3-R2-01): when a settled child is resumed live with a follow-up
  // turn (`user_message` -> `tool_call`, without `turn_status: running`), the
  // child working / live-tool indicator transitions back to running and clears
  // again when the follow-up settles.
  await act(async () => {
    childStream.send("event", {
      seq: 4,
      ts: "2026-12-15T00:00:04Z",
      type: "user_message",
      id: "cu-followup",
      text: "Check the second file too",
    });
    childStream.send("event", {
      seq: 5,
      ts: "2026-12-15T00:00:05Z",
      type: "tool_call",
      id: "tc-followup",
      callId: "call-followup",
      name: "Bash",
      input: { command: "ls" },
    });
  });
  await waitFor(() => {
    expect(screen.getByText(/Working/)).toBeTruthy();
  });
  await act(async () => {
    childStream.send("event", {
      seq: 6,
      ts: "2026-12-15T00:00:06Z",
      type: "tool_result",
      id: "tr-followup",
      callId: "call-followup",
      output: "ok",
    });
    childStream.send("event", {
      seq: 7,
      ts: "2026-12-15T00:00:07Z",
      type: "turn_status",
      status: "idle",
      completion: { outcome: "completed" },
    });
  });
  await waitFor(() => {
    expect(screen.queryByText(/Working/)).toBeNull();
  });

  // Return to Parent B: before Parent B's SSE replays, UI must show loading state
  // (NOT the empty "Waiting for messages" state) (P3-14).
  fireEvent.click(screen.getByTestId("return-to-parent-button"));
  await waitFor(() =>
    expect(view.currentStream().url).toContain(
      "/api/v1/sessions/codex%3AparentB/events",
    ),
  );
  expect(screen.queryByText(/Waiting for messages/i)).toBeNull();
});

it("keeps an Antigravity draft editable and focused across global SSE reconnect and peer status flicker, while dropping it if primary nodeId changes", async () => {
  const view = await renderLiveConversation({
    agentId: "antigravity",
    peer: true,
    mode: "idle",
    managed: true,
  });
  const input = (await screen.findByPlaceholderText(
    "Work with Agy",
  )) as HTMLTextAreaElement;
  input.focus();
  fireEvent.change(input, { target: { value: "typing continuously" } });
  expect(document.activeElement).toBe(input);

  // 1. Peer SSE flicker (`connecting` -> `connected`) must NOT disable input,
  // drop focus, or flash the checking banner, while gating Send until connected.
  act(() => {
    view.currentGlobal().send("endpoint_status", {
      endpointId: view.machine.id,
      status: "connecting",
      node: { nodeId: view.machine.nodeId },
    });
  });
  expect(input.disabled).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(
    (screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(screen.queryByText(/Checking the session before sending/)).toBeNull();
  fireEvent.change(input, {
    target: { value: "typing continuously during peer blip" },
  });
  expect(input.value).toBe("typing continuously during peer blip");

  act(() => {
    view.currentGlobal().send("endpoint_status", {
      endpointId: view.machine.id,
      status: "connected",
      node: { nodeId: view.machine.nodeId },
    });
  });
  expect(input.disabled).toBe(false);
  expect(
    (screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("typing continuously during peer blip");

  // 2. Global SSE drop (`onerror` -> reconnect `onopen`) must also preserve
  // focus, enabled state, and draft text while staying quiet on brief reconnects
  // and re-enabling Send once identity verification completes.
  vi.useFakeTimers();
  try {
    act(() => {
      view.currentGlobal().onerror?.();
    });
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(
      (
        screen.getByRole("button", {
          name: "Send message",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      screen.queryByText(/Checking the session before sending/),
    ).toBeNull();
    fireEvent.change(input, {
      target: { value: "typing continuously during global blip" },
    });
    expect(input.value).toBe("typing continuously during global blip");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
    await act(async () => {
      view.currentGlobal().onopen?.();
    });
  } finally {
    vi.useRealTimers();
  }
  await waitFor(() => {
    expect(
      (
        screen.getByRole("button", {
          name: "Send message",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });
  expect(input.disabled).toBe(false);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("typing continuously during global blip");

  // 3. If the reconnected primary host turns out to have a different nodeId,
  // drafts are dropped (reopening the same session ID yields an empty composer).
  await act(async () => {
    await view.replace("different-primary-node");
  });
  await waitFor(() => {
    expect(screen.queryByLabelText("Message input")).toBeNull();
  });
  const reopenedRow = document.querySelector(
    `[data-session-row="${view.row.id}"]`,
  ) as HTMLElement | null;
  expect(reopenedRow).toBeTruthy();
  fireEvent.click(reopenedRow!);
  const reopenedInput = (await screen.findByLabelText(
    "Message input",
  )) as HTMLTextAreaElement;
  expect(reopenedInput.value).toBe("");
});

it("wires global tunnel_auth_ready SSE into EndpointsModal to auto-continue waiting Test Connection", async () => {
  const testSpy = vi
    .spyOn(api, "testCandidateEndpoint")
    .mockResolvedValueOnce({
      ok: false,
      code: "tunnel_sign_in_required",
      message: "Sign in or allow Dev Tunnels access in VS Code.",
      awaitingSignIn: true,
    })
    .mockResolvedValueOnce({
      ok: true,
      node: {
        nodeId: "remote-node-1",
        hostname: "paired-mac",
        version: "3.3.0",
        platform: "darwin",
        pathSeparator: "/",
        protocolVersion: 1,
        authRequired: true,
      },
      latencyMs: 14,
    });

  const view = await renderLiveConversation();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  );
  fireEvent.click(await screen.findByTestId("open-add-endpoint-button"));
  fireEvent.change(screen.getByLabelText("Endpoint URL"), {
    target: { value: "https://paired-23333.usw2.devtunnels.ms" },
  });
  fireEvent.click(screen.getByTestId("test-endpoint-button"));

  await screen.findByTestId("endpoint-tunnel-auth-waiting");
  expect(testSpy).toHaveBeenCalledTimes(1);

  await act(async () => {
    view.currentGlobal().send("tunnel_auth_ready", { provider: "github" });
  });

  await waitFor(() => {
    expect(testSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("endpoint-test-result").textContent).toMatch(
      /Connected to paired-mac/i,
    );
  });
  expect(screen.queryByTestId("endpoint-tunnel-auth-waiting")).toBeNull();
});

it("waits for primary identity verification before reconnect fallback retry and closes EndpointsModal on primary replacement", async () => {
  const testSpy = vi.spyOn(api, "testCandidateEndpoint").mockResolvedValue({
    ok: false,
    code: "tunnel_sign_in_required",
    message: "Sign in or allow Dev Tunnels access in VS Code.",
    awaitingSignIn: true,
  });

  const view = await renderLiveConversation();
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  );
  fireEvent.click(await screen.findByTestId("open-add-endpoint-button"));
  fireEvent.change(screen.getByLabelText("Endpoint URL"), {
    target: { value: "https://paired-23333.usw2.devtunnels.ms" },
  });
  fireEvent.click(screen.getByTestId("test-endpoint-button"));
  await screen.findByTestId("endpoint-tunnel-auth-waiting");
  expect(testSpy).toHaveBeenCalledTimes(1);

  // Replacement primary reconnect: EndpointsModal closes and no auto-retry is sent to the new primary.
  await act(async () => {
    await view.replace("replacement-primary");
  });
  expect(screen.queryByTestId("endpoints-modal")).toBeNull();
  expect(testSpy).toHaveBeenCalledTimes(1);

  // Reopen on the replacement primary, enter waiting state, and reconnect to the SAME primary:
  // fallback retry fires only after fetchEndpoints confirms the same primary identity.
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Manage remote Agent Maestro endpoints",
    }),
  );
  fireEvent.click(await screen.findByTestId("open-add-endpoint-button"));
  fireEvent.change(screen.getByLabelText("Endpoint URL"), {
    target: { value: "https://paired-23333.usw2.devtunnels.ms" },
  });
  fireEvent.click(screen.getByTestId("test-endpoint-button"));
  await screen.findByTestId("endpoint-tunnel-auth-waiting");
  expect(testSpy).toHaveBeenCalledTimes(2);

  await act(async () => {
    await view.replace("replacement-primary");
  });
  await waitFor(() => {
    expect(testSpy).toHaveBeenCalledTimes(3);
  });

  // Direct `tunnel_auth_ready` SSE arriving while reconnect identity probe (`fetchEndpoints`)
  // is still pending MUST NOT fire against a replacement primary before identity is confirmed.
  const pendingProbes: Array<
    (value: Awaited<ReturnType<typeof api.fetchEndpoints>>) => void
  > = [];
  const endpointsSpy = vi.spyOn(api, "fetchEndpoints").mockImplementation(
    () =>
      new Promise<Awaited<ReturnType<typeof api.fetchEndpoints>>>((resolve) => {
        pendingProbes.push(resolve);
      }),
  );
  vi.useFakeTimers();
  try {
    await act(async () => {
      view.currentGlobal().onerror?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
  } finally {
    vi.useRealTimers();
  }
  await act(async () => {
    view.currentGlobal().onopen?.();
    view.currentGlobal().send("tunnel_auth_ready", { provider: "github" });
  });
  // Still unverified -> must NOT have retried yet.
  expect(pendingProbes.length).toBeGreaterThanOrEqual(1);
  expect(testSpy).toHaveBeenCalledTimes(3);

  // Resolving the identity probe with the SAME primary delivers the queued direct
  // `tunnel_auth_ready` immediately (bypassing the 10s fallback throttle).
  await act(async () => {
    for (const resolve of pendingProbes.splice(0)) {
      resolve({
        local: {
          nodeId: "replacement-primary",
          hostname: "replacement-host",
          version: "3.3.0",
          platform: "linux",
          pathSeparator: "/",
          protocolVersion: 1,
          authRequired: true,
        },
        endpoints: [],
        federationAllowed: true,
      });
    }
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(testSpy).toHaveBeenCalledTimes(4);
  });

  // Next reconnect with a DIFFERENT primary: direct `tunnel_auth_ready` arriving while
  // unverified must NOT fire, and resolving with the new primary closes the modal cleanly.
  vi.useFakeTimers();
  try {
    await act(async () => {
      view.currentGlobal().onerror?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_600);
    });
  } finally {
    vi.useRealTimers();
  }
  await act(async () => {
    view.currentGlobal().onopen?.();
    view.currentGlobal().send("tunnel_auth_ready", { provider: "github" });
  });
  expect(testSpy).toHaveBeenCalledTimes(4);

  await act(async () => {
    for (const resolve of pendingProbes.splice(0)) {
      resolve({
        local: {
          nodeId: "third-primary",
          hostname: "third-host",
          version: "3.3.0",
          platform: "linux",
          pathSeparator: "/",
          protocolVersion: 1,
          authRequired: true,
        },
        endpoints: [],
        federationAllowed: true,
      });
    }
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(screen.queryByTestId("endpoints-modal")).toBeNull();
  });
  expect(testSpy).toHaveBeenCalledTimes(4);
  endpointsSpy.mockRestore();
});
