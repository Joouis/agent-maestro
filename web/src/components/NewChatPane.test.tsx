import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api";
import type {
  AgentInfo,
  CreateSessionInput,
  PodiumWorkspacesResponse,
  SessionConfigOptions,
} from "../types";
import { NewChatPane, resolveSafeDraftPermissionMode } from "./NewChatPane";

const AGENTS: AgentInfo[] = [
  {
    id: "codex",
    displayName: "Codex",
    installed: true,
    cliAvailable: true,
    storageReadable: true,
    sessionCount: 2,
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      steerTurn: true,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: false,
      renameSession: true,
      configureSession: true,
      createSession: true,
    },
    warnings: [],
  },
  {
    id: "claude",
    displayName: "Claude Code",
    installed: true,
    cliAvailable: false,
    storageReadable: true,
    sessionCount: 1,
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: false,
      steerTurn: false,
      approveInteraction: false,
      interruptTurn: false,
      forkSession: false,
      renameSession: false,
      configureSession: false,
      createSession: false,
    },
    warnings: ["Claude CLI not found on PATH — live watch only"],
  },
];

const WORKSPACES: PodiumWorkspacesResponse = {
  vscodeWorkspaces: [
    { path: "/work/my-app", name: "my-app", source: "vscode" },
  ],
  recentWorkspaces: [
    { path: "/work/other-app", name: "other-app", source: "recent" },
  ],
  homeDir: null,
  allowOutsideWorkspaceAccess: false,
};

const CODEX_OPTIONS: SessionConfigOptions = {
  models: [
    {
      value: "gpt-6.2-sol",
      label: "GPT-6.2-Sol",
      supportedEfforts: ["low", "high"],
      defaultEffort: "high",
    },
    {
      value: "gpt-no-effort",
      label: "GPT-No-Effort",
      supportedEfforts: [],
    },
  ],
  efforts: [
    { value: "low", label: "Low" },
    { value: "high", label: "High" },
  ],
  permissionModes: [
    { value: "read-only", label: "Read-only" },
    { value: "workspace-write", label: "Workspace Write" },
    { value: "full-access", label: "Full Access", dangerous: true },
  ],
  current: {
    model: "gpt-6.2-sol",
    effort: "high",
    permissionMode: "full-access", // Dangerous catalog default must be sanitized!
  },
  editable: { model: true, effort: true, permissionMode: true },
};

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("NewChatPane", () => {
  it.each([false, true])(
    "sends a multiline prompt with the correct Enter behavior (touch %s)",
    async (touch) => {
      vi.spyOn(window, "matchMedia").mockImplementation(
        (query) =>
          ({
            matches: touch && query === "(pointer: coarse)",
          }) as MediaQueryList,
      );
      const onCreateSession = vi.fn().mockResolvedValue(undefined);
      render(
        <NewChatPane
          agents={AGENTS}
          selectedSidebarAgent="all"
          workspaces={WORKSPACES}
          workspacesLoading={false}
          configOptionsByAgent={{ codex: CODEX_OPTIONS }}
          configLoadingAgent={null}
          restoredDraft={null}
          onRequestAgentConfig={vi.fn()}
          onCreateSession={onCreateSession}
          onBackMobile={vi.fn()}
          onOpenDoctorModal={vi.fn()}
        />,
      );

      const input = screen.getByLabelText("Initial prompt");
      const button = screen.getByRole("button", { name: "Start new chat" });
      fireEvent.change(input, { target: { value: "第一行" } });
      expect(
        fireEvent.keyDown(input, { key: "Enter", isComposing: true }),
      ).toBe(true);
      expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(
        true,
      );
      if (touch) expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
      expect(onCreateSession).not.toHaveBeenCalled();
      const text = "第一行\n第二行";
      fireEvent.change(input, { target: { value: text } });
      if (touch) fireEvent.click(button);
      else expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
      await waitFor(() => expect(button).toHaveProperty("disabled", false));
      expect(onCreateSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text }),
      );
      expect(button.title).toContain(
        touch ? "New line (Enter)" : "(Enter) · New line (Shift+Enter)",
      );
    },
  );

  it("sanitizes dangerous catalog default permission modes to safe default", () => {
    expect(resolveSafeDraftPermissionMode("codex", CODEX_OPTIONS)).toBe(
      "workspace-write",
    );
  });

  it("renders disabled unavailable agents, sanitizes dangerous mode, requires checkbox confirmation when choosing dangerous mode, and submits with stable clientRequestId on retry", async () => {
    let attempts = 0;
    const seenRequestIds: string[] = [];
    const onCreateSession = vi.fn(async (input) => {
      attempts += 1;
      seenRequestIds.push(input.clientRequestId ?? "");
      if (attempts === 1) {
        throw new Error("Temporary network error");
      }
    });

    render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    // Claude pill is disabled with warning tooltip.
    const claudeBtn = screen.getByRole("radio", { name: "Claude" });
    expect(claudeBtn).toHaveProperty("disabled", true);
    expect(claudeBtn.getAttribute("title")).toContain("Claude CLI not found");

    // Dangerous catalog default ("full-access") was sanitized to "Workspace Write".
    const permBtn = screen.getByRole("button", { name: "Permission mode" });
    expect(permBtn.textContent).toContain("Workspace Write");

    // Type initial prompt and switch to Full Access -> Send disabled until confirmation checked.
    const promptInput = screen.getByLabelText("Initial prompt");
    fireEvent.change(promptInput, { target: { value: "Implement feature" } });

    fireEvent.click(permBtn);
    const fullAccessOpt = screen.getByRole("option", { name: /Full Access/i });
    fireEvent.click(fullAccessOpt);

    const sendBtn = screen.getByRole("button", { name: "Start new chat" });
    expect(sendBtn).toHaveProperty("disabled", true);
    fireEvent.keyDown(promptInput, { key: "Enter" });
    expect(onCreateSession).not.toHaveBeenCalled();

    const confirmBox = screen.getByRole("checkbox", {
      name: /I understand this allows actions without approval/i,
    });
    fireEvent.click(confirmBox);
    expect(sendBtn).toHaveProperty("disabled", false);

    // First submit fails -> stays in Draft View, keeps text, and retry reuses SAME clientRequestId.
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(screen.getByText("Temporary network error")).toBeTruthy();
    });

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(2);
    });
    expect(seenRequestIds[0]).toBeTruthy();
    expect(seenRequestIds[1]).toBe(seenRequestIds[0]);
  });

  it("clears incompatible effort when switching to a model with supportedEfforts: []", async () => {
    const onCreateSession = vi.fn(
      async (_input: CreateSessionInput) => undefined,
    );
    render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Reasoning effort" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-No-Effort/i }));

    expect(
      screen.queryByRole("button", { name: "Reasoning effort" }),
    ).toBeNull();

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Hi" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start new chat" }));

    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(1);
    });
    const call = onCreateSession.mock.calls[0]?.[0];
    expect(call?.config?.model).toBe("gpt-no-effort");
    expect(call?.config?.effort).toBeUndefined();
  });

  it("shows Environment Doctor CTA when zero agents support createSession", () => {
    const onOpenDoctorModal = vi.fn();
    render(
      <NewChatPane
        agents={[AGENTS[1]]}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{}}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={vi.fn(async () => undefined)}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={onOpenDoctorModal}
      />,
    );

    const doctorBtn = screen.getByRole("button", {
      name: /Open Environment Doctor/i,
    });
    fireEvent.click(doctorBtn);
    expect(onOpenDoctorModal).toHaveBeenCalledTimes(1);
  });

  it("keeps Target Machine selector visible and shows remoteAgentsError when remote machine has zero creatable agents", () => {
    const onSelectTargetEndpoint = vi.fn();
    render(
      <NewChatPane
        agents={[AGENTS[1]]}
        endpoints={[
          {
            id: "ep12345678",
            name: "Remote Box",
            baseUrl: "https://remote.devtunnels.ms",
            enabled: true,
            hasApiKey: true,
            status: "connected",
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
          },
        ]}
        targetEndpointId="ep12345678"
        remoteAgentsError="Remote endpoint is temporarily unreachable"
        onSelectTargetEndpoint={onSelectTargetEndpoint}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{}}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={vi.fn(async () => undefined)}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    const select = screen.getByTestId(
      "new-chat-endpoint-select",
    ) as HTMLSelectElement;
    expect(select.value).toBe("ep12345678");
    expect(screen.getByTestId("new-chat-remote-error").textContent).toContain(
      "Remote endpoint is temporarily unreachable",
    );
    expect(
      screen.getByText(
        /No agents on this machine are currently available for creating new chats/i,
      ),
    ).toBeTruthy();

    fireEvent.change(select, { target: { value: "local" } });
    expect(onSelectTargetEndpoint).toHaveBeenCalledWith("local");
  });

  it("disables Send and shows guidance on fresh-install restricted state with zero eligible workspaces", () => {
    render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={{
          vscodeWorkspaces: [],
          recentWorkspaces: [],
          homeDir: null,
          allowOutsideWorkspaceAccess: false,
        }}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={vi.fn(async () => undefined)}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    expect(screen.getByText(/allowOutsideWorkspaceAccess/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Cannot send" },
    });
    expect(
      screen.getByRole("button", { name: "Start new chat" }),
    ).toHaveProperty("disabled", true);
  });

  it("honors catalog read-only permission default arriving asynchronously and preserves clientRequestId after 409 until explicitly reset", async () => {
    const seenIds: string[] = [];
    let shouldConflict = true;
    const onCreateSession = vi.fn(async (input: CreateSessionInput) => {
      seenIds.push(input.clientRequestId ?? "");
      if (shouldConflict) {
        throw new ApiError(
          409,
          "Turn 1 may already be running",
          "idempotency_conflict",
        );
      }
    });

    const { rerender } = render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{}}
        configLoadingAgent="codex"
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    const readOnlyCatalog: SessionConfigOptions = {
      ...CODEX_OPTIONS,
      current: {
        model: "gpt-6.2-sol",
        effort: "high",
        permissionMode: "read-only",
      },
    };
    rerender(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: readOnlyCatalog }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Permission mode" }).textContent,
    ).toContain("Read-only");

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Audit code" },
    });
    const sendBtn = screen.getByRole("button", { name: "Start new chat" });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(screen.getByText("Turn 1 may already be running")).toBeTruthy();
    });
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(2);
    });
    expect(seenIds[1]).toBe(seenIds[0]);
    expect(onCreateSession.mock.calls[0]?.[0]?.config?.permissionMode).toBe(
      "read-only",
    );

    shouldConflict = false;
    fireEvent.click(screen.getByRole("button", { name: "Start as new draft" }));
    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(3);
    });
    expect(seenIds[2]).not.toBe(seenIds[0]);
  });

  it("retains the exact original payload and clientRequestId when catalog arrives between a failed cold Send and an untouched retry", async () => {
    const calls: CreateSessionInput[] = [];
    let attempt = 0;
    const onCreateSession = vi.fn(async (input: CreateSessionInput) => {
      attempt += 1;
      calls.push(input);
      if (attempt === 1) {
        throw new Error("Network connection lost");
      }
    });

    const { rerender } = render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{}}
        configLoadingAgent="codex"
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Cold submit" },
    });
    const sendBtn = screen.getByRole("button", { name: "Start new chat" });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(screen.getByText("Network connection lost")).toBeTruthy();
    });
    expect(calls[0]?.config?.permissionMode).toBeUndefined();

    // Catalog arrives while error is shown; untouched retry MUST keep exact payload & key.
    rerender(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(2);
    });
    expect(calls[1]?.clientRequestId).toBe(calls[0]?.clientRequestId);
    expect(calls[1]?.config).toEqual(calls[0]?.config);
  });

  it("clears previously hydrated permissionMode when an expired catalog refreshes to null", async () => {
    const onCreateSession = vi.fn(
      async (_input: CreateSessionInput) => undefined,
    );

    const { rerender } = render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Permission mode" }).textContent,
    ).toContain("Workspace Write");

    // Simulate expired catalog refresh clearing `options` back to null.
    rerender(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{}}
        configLoadingAgent="codex"
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Submit during catalog refresh" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start new chat" }));

    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(1);
    });
    expect(
      onCreateSession.mock.calls[0]?.[0]?.config?.permissionMode,
    ).toBeUndefined();
  });

  it("preserves clientRequestId when reselecting the already-active model, effort, or permission mode", async () => {
    const calls: CreateSessionInput[] = [];
    let attempt = 0;
    const onCreateSession = vi.fn(async (input: CreateSessionInput) => {
      attempt += 1;
      calls.push(input);
      if (attempt === 1) {
        throw new Error("Network connection lost");
      }
    });

    render(
      <NewChatPane
        agents={AGENTS}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={vi.fn()}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Retry after unchanged config click" },
    });
    const sendBtn = screen.getByRole("button", { name: "Start new chat" });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(screen.getByText("Network connection lost")).toBeTruthy();
    });

    // Re-click the already-selected model, effort, and permission mode, and append whitespace only.
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-6\.2-Sol/i }));

    fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
    fireEvent.click(screen.getByRole("option", { name: /High/i }));

    fireEvent.click(screen.getByRole("button", { name: "Permission mode" }));
    fireEvent.click(screen.getByRole("option", { name: /Workspace Write/i }));

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "  Retry after unchanged config click  " },
    });

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(2);
    });
    expect(calls[1]?.clientRequestId).toBe(calls[0]?.clientRequestId);
    expect(calls[1]?.config).toEqual(calls[0]?.config);
  });

  it("isolates Target Machine workspaces, resets cwd on machine switch, and includes endpointId on submit", async () => {
    const onCreateSession = vi.fn().mockResolvedValue(undefined);
    const onSelectTargetEndpoint = vi.fn();
    const onRequestAgentConfig = vi.fn();
    const winWorkspaces = {
      vscodeWorkspaces: [
        {
          path: "C:\\Users\\dev\\win-repo",
          name: "win-repo",
          source: "vscode" as const,
        },
      ],
      recentWorkspaces: [],
      homeDir: "C:\\Users\\dev",
      allowOutsideWorkspaceAccess: false,
    };
    const endpoints = [
      {
        id: "win98765",
        name: "Win Box",
        baseUrl: "https://win.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        createdAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:00.000Z",
      },
    ];

    const { rerender } = render(
      <NewChatPane
        agents={AGENTS}
        endpoints={endpoints}
        targetEndpointId="local"
        onSelectTargetEndpoint={onSelectTargetEndpoint}
        selectedSidebarAgent="all"
        workspaces={WORKSPACES}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={onRequestAgentConfig}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    const select = screen.getByTestId("new-chat-endpoint-select");
    fireEvent.change(select, { target: { value: "win98765" } });
    expect(onSelectTargetEndpoint).toHaveBeenCalledWith("win98765");

    rerender(
      <NewChatPane
        agents={AGENTS}
        endpoints={endpoints}
        targetEndpointId="win98765"
        onSelectTargetEndpoint={onSelectTargetEndpoint}
        selectedSidebarAgent="all"
        workspaces={winWorkspaces}
        workspacesLoading={false}
        configOptionsByAgent={{ codex: CODEX_OPTIONS }}
        configLoadingAgent={null}
        restoredDraft={null}
        onRequestAgentConfig={onRequestAgentConfig}
        onCreateSession={onCreateSession}
        onBackMobile={vi.fn()}
        onOpenDoctorModal={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onRequestAgentConfig).toHaveBeenCalledWith("codex", "win98765");
    });

    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Run on Windows remote" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start new chat" }));

    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(1);
    });
    expect(onCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        endpointId: "win98765",
        cwd: "C:\\Users\\dev\\win-repo",
        text: "Run on Windows remote",
      }),
    );
  });
});
