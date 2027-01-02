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
  ModelPreferences,
  PodiumWorkspacesResponse,
  SessionConfigOptions,
} from "../types";
import {
  NewChatPane,
  type RestoredDraftState,
  resolveSafeDraftPermissionMode,
} from "./NewChatPane";
import {
  makeCapabilities,
  makeReadOnlyCapabilities,
  makeTestAgent,
} from "./testFixtures";

const AGENTS: AgentInfo[] = [
  makeTestAgent({
    id: "codex",
    displayName: "Codex",
    cliAvailable: true,
    sessionCount: 2,
    capabilities: makeCapabilities({ steerTurn: true }),
  }),
  makeTestAgent({
    id: "claude",
    displayName: "Claude Code",
    cliAvailable: false,
    sessionCount: 1,
    capabilities: makeReadOnlyCapabilities(),
    warnings: ["Claude CLI not found on PATH — live watch only"],
  }),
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

type NewChatPaneProps = React.ComponentProps<typeof NewChatPane>;

function newChatPane(overrides: Partial<NewChatPaneProps> = {}) {
  return (
    <NewChatPane
      agents={AGENTS}
      selectedSidebarAgent="all"
      workspaces={WORKSPACES}
      workspacesLoading={false}
      configOptionsByAgent={{ codex: CODEX_OPTIONS }}
      configLoadingAgent={null}
      restoredDraft={null}
      onRequestAgentConfig={vi.fn()}
      onCreateSession={vi.fn(async () => undefined)}
      onBackMobile={vi.fn()}
      onOpenDoctorModal={vi.fn()}
      {...overrides}
    />
  );
}

function renderNewChatPane(overrides: Partial<NewChatPaneProps> = {}) {
  return render(newChatPane(overrides));
}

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
      renderNewChatPane({ onCreateSession });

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

  it("keeps known high-risk modes out of defaults when the catalog omits the flag", () => {
    const options = {
      ...CODEX_OPTIONS,
      permissionModes: CODEX_OPTIONS.permissionModes.map(
        ({ value, label }) => ({ value, label }),
      ),
    };
    expect(resolveSafeDraftPermissionMode("codex", options)).toBe(
      "workspace-write",
    );
  });

  it.each([
    ["codex", "workspace-write", "full-access", "Full Access"],
    ["claude", "default", "bypassPermissions", "Bypass Permissions"],
    ["copilot", "off", "on", "Allow All"],
    ["antigravity", "default", "bypassPermissions", "Bypass Permissions"],
  ] as const)(
    "applies an elevated mode only to the current %s draft",
    async (agentId, safe, elevated, label) => {
      const options = {
        ...CODEX_OPTIONS,
        permissionModes: [
          { value: safe, label: "Safe mode" },
          { value: elevated, label, dangerous: true },
        ],
        current: { permissionMode: elevated },
      };
      const onCreateSession = vi
        .fn()
        .mockRejectedValueOnce(
          new ApiError(409, "Request conflict", "idempotency_conflict"),
        );
      const pane = (restoredDraft: RestoredDraftState | null = null) =>
        newChatPane({
          agents: [{ ...AGENTS[0], id: agentId }],
          selectedSidebarAgent: agentId,
          configOptionsByAgent: { [agentId]: options },
          restoredDraft,
          onCreateSession,
        });
      const { unmount } = render(pane());
      const mode = () =>
        screen.getByRole("button", { name: "Permission mode" });
      expect(mode().textContent).toContain("Safe mode");
      fireEvent.click(mode());
      const option = screen.getByRole("option", { name: new RegExp(label) });
      expect(option.textContent).toContain("High risk");
      fireEvent.click(option);
      expect(mode().textContent).toContain(label);
      expect(mode().className).toContain("amber");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        screen.queryByRole("checkbox", { name: /without approval/i }),
      ).toBeNull();
      const send = screen.getByRole("button", { name: "Start new chat" });
      expect(send).toHaveProperty("disabled", true);
      const input = screen.getByLabelText("Initial prompt");
      fireEvent.change(input, { target: { value: "Test draft" } });
      expect(send).toHaveProperty("disabled", false);
      expect(onCreateSession).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      fireEvent.click(
        await screen.findByRole("button", { name: "Start as new draft" }),
      );
      expect(onCreateSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          agentId,
          config: expect.objectContaining({ permissionMode: elevated }),
        }),
      );
      expect(mode().textContent).toContain("Safe mode");
      unmount();
      const { rerender } = render(pane());
      expect(mode().textContent).toContain("Safe mode");
      rerender(
        pane({
          id: 1,
          agentId,
          cwd: "/work/my-app",
          text: "Recovered draft",
          config: { permissionMode: elevated },
        }),
      );
      expect(screen.getByLabelText("Initial prompt")).toHaveProperty(
        "value",
        "Recovered draft",
      );
      expect(mode().textContent).toContain("Safe mode");
    },
  );

  it("does not transfer a configured draft to another agent when availability refreshes", () => {
    const options = {
      ...CODEX_OPTIONS,
      permissionModes: [
        { value: "default", label: "Default" },
        {
          value: "bypassPermissions",
          label: "Bypass Permissions",
          dangerous: true,
        },
      ],
      current: { permissionMode: "default" },
    };
    const create = vi.fn();
    const pane = (claudeAvailable: boolean) =>
      newChatPane({
        agents: [
          {
            ...AGENTS[0],
            id: "claude",
            capabilities: {
              ...AGENTS[0].capabilities,
              createSession: claudeAvailable,
            },
          },
          { ...AGENTS[0], id: "antigravity" },
        ],
        selectedSidebarAgent: "claude",
        configOptionsByAgent: { claude: options, antigravity: options },
        onCreateSession: create,
      });
    const { rerender } = render(pane(true));
    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Keep this draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Permission mode" }));
    fireEvent.click(screen.getByRole("option", { name: /Bypass Permissions/ }));
    rerender(pane(false));
    expect(
      screen.getByRole("button", { name: "Start new chat" }),
    ).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("radio", { name: "Agy" }));
    expect(
      screen.getByRole("button", { name: "Permission mode" }).textContent,
    ).toContain("Default");
    expect(screen.getByLabelText("Initial prompt")).toHaveProperty(
      "value",
      "Keep this draft",
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps unavailable agents disabled and retries the selected mode with the same request ID", async () => {
    let attempts = 0;
    const seenRequestIds: string[] = [];
    const onCreateSession = vi.fn(async (input: CreateSessionInput) => {
      attempts += 1;
      seenRequestIds.push(input.clientRequestId ?? "");
      if (attempts === 1) {
        throw new Error("Temporary network error");
      }
    });

    renderNewChatPane({ onCreateSession });

    // Claude pill is disabled with warning tooltip.
    const claudeBtn = screen.getByRole("radio", { name: "Claude" });
    expect(claudeBtn).toHaveProperty("disabled", true);
    expect(claudeBtn.getAttribute("title")).toContain("Claude CLI not found");

    // Dangerous catalog default ("full-access") was sanitized to "Workspace Write".
    const permBtn = screen.getByRole("button", { name: "Permission mode" });
    expect(permBtn.textContent).toContain("Workspace Write");

    const box = screen.getByTestId("composer-box");
    const toolbar = screen.getByTestId("draft-config-toolbar");
    expect(box.contains(toolbar)).toBe(true);
    expect(toolbar.parentElement?.lastElementChild).toBe(
      screen.getByLabelText("Start new chat"),
    );
    const promptInput = screen.getByLabelText("Initial prompt");
    fireEvent.change(promptInput, { target: { value: "Implement feature" } });

    fireEvent.click(permBtn);
    const fullAccessOpt = screen.getByRole("option", { name: /Full Access/i });
    fireEvent.click(fullAccessOpt);

    const sendBtn = screen.getByRole("button", { name: "Start new chat" });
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
    expect(
      onCreateSession.mock.calls.map(([input]) => input.config?.permissionMode),
    ).toEqual(["full-access", "full-access"]);
  });

  it("clears incompatible effort when switching to a model with supportedEfforts: []", async () => {
    const onCreateSession = vi.fn(
      async (_input: CreateSessionInput) => undefined,
    );
    renderNewChatPane({ onCreateSession });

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

  it("shows Doctor CTA when zero agents support createSession", () => {
    const onOpenDoctorModal = vi.fn();
    renderNewChatPane({
      agents: [AGENTS[1]],
      configOptionsByAgent: {},
      onOpenDoctorModal,
    });

    const doctorBtn = screen.getByRole("button", {
      name: "Open Doctor",
    });
    fireEvent.click(doctorBtn);
    expect(onOpenDoctorModal).toHaveBeenCalledTimes(1);
  });

  it("keeps Target Machine selector visible and shows remoteAgentsError when remote machine has zero creatable agents", () => {
    const onSelectTargetEndpoint = vi.fn();
    renderNewChatPane({
      agents: [AGENTS[1]],
      endpoints: [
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
      ],
      targetEndpointId: "ep12345678",
      remoteAgentsError: "Remote endpoint is temporarily unreachable",
      onSelectTargetEndpoint,
      configOptionsByAgent: {},
    });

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
    renderNewChatPane({
      workspaces: {
        vscodeWorkspaces: [],
        recentWorkspaces: [],
        homeDir: null,
        allowOutsideWorkspaceAccess: false,
      },
    });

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

    const { rerender } = renderNewChatPane({
      configOptionsByAgent: {},
      configLoadingAgent: "codex",
      onCreateSession,
    });

    const readOnlyCatalog: SessionConfigOptions = {
      ...CODEX_OPTIONS,
      current: {
        model: "gpt-6.2-sol",
        effort: "high",
        permissionMode: "read-only",
      },
    };
    rerender(
      newChatPane({
        configOptionsByAgent: { codex: readOnlyCatalog },
        onCreateSession,
      }),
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

    const { rerender } = renderNewChatPane({
      configOptionsByAgent: {},
      configLoadingAgent: "codex",
      onCreateSession,
    });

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
    rerender(newChatPane({ onCreateSession }));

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

    const { rerender } = renderNewChatPane({ onCreateSession });

    expect(
      screen.getByRole("button", { name: "Permission mode" }).textContent,
    ).toContain("Workspace Write");

    // Simulate expired catalog refresh clearing `options` back to null.
    rerender(
      newChatPane({
        configOptionsByAgent: {},
        configLoadingAgent: "codex",
        onCreateSession,
      }),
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

    renderNewChatPane({ onCreateSession });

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

  it.each(["Model", "Permission mode"])(
    "replaces a rejected choice when the user selects the newly displayed %s",
    async (field) => {
      const create = vi
        .fn()
        .mockRejectedValueOnce(new Error("Model unavailable"));
      const pane = (catalog?: SessionConfigOptions) =>
        newChatPane({
          selectedSidebarAgent: "codex",
          configOptionsByAgent: { codex: catalog },
          configLoadingAgent: catalog ? null : "codex",
          modelPreferences: {
            codex: { model: "unavailable", effort: "high" },
          },
          onCreateSession: create,
        });
      const { rerender } = render(
        pane(field === "Model" ? undefined : CODEX_OPTIONS),
      );
      const send = screen.getByRole("button", { name: "Start new chat" });
      fireEvent.change(screen.getByLabelText("Initial prompt"), {
        target: { value: "Test model" },
      });
      fireEvent.click(send);
      await screen.findByText("Model unavailable");
      rerender(
        pane({
          ...CODEX_OPTIONS,
          current: {
            ...CODEX_OPTIONS.current,
            effort: "low",
            permissionMode: "read-only",
          },
        }),
      );
      expect(
        screen.getByRole("button", { name: "Reasoning effort" }).textContent,
      ).toBe("Low");
      fireEvent.click(screen.getByRole("button", { name: field }));
      fireEvent.click(
        screen.getByRole("option", {
          name: field === "Model" ? /GPT-6.2-Sol/ : /Read-only/,
        }),
      );
      fireEvent.click(send);
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      const [[first], [second]] = create.mock.calls;
      if (field === "Model") expect(first.config.model).toBe("unavailable");
      else expect(first.config.permissionMode).toBe("workspace-write");
      expect(second.config).toMatchObject({
        model: "gpt-6.2-sol",
        effort: "low",
        permissionMode: "read-only",
      });
      expect(second.clientRequestId).not.toBe(first.clientRequestId);
    },
  );

  it("keeps a saved model when effort is chosen before the primary read completes", async () => {
    const create = vi.fn();
    const catalog = {
      ...CODEX_OPTIONS,
      models: [
        ...CODEX_OPTIONS.models,
        { value: "saved", label: "Saved", supportedEfforts: ["low", "high"] },
      ],
    };
    const pane = (modelPreferences: ModelPreferences | null) =>
      newChatPane({
        selectedSidebarAgent: "codex",
        configOptionsByAgent: { codex: catalog },
        modelPreferences,
        onCreateSession: create,
      });
    const { rerender } = render(pane(null));
    const send = screen.getByRole("button", { name: "Start new chat" });
    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "Example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reasoning effort" }));
    fireEvent.click(screen.getByRole("option", { name: "Low" }));
    expect(send).toHaveProperty("disabled", true);
    rerender(pane({ codex: { model: "saved", effort: "high" } }));
    fireEvent.click(send);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0][0].config).toMatchObject({
      model: "saved",
      effort: "low",
    });
  });

  it("reuses the last Agy model and effort across machines even before the catalog arrives", async () => {
    const onCreateSession = vi.fn().mockResolvedValue(undefined);
    const preferences: ModelPreferences = {};
    const catalog: SessionConfigOptions = {
      ...CODEX_OPTIONS,
      models: [
        {
          value: "gemini-4-neon",
          label: "Neon",
          supportedEfforts: ["low", "high"],
        },
        { value: "other", label: "Other", supportedEfforts: [] },
      ],
      current: {},
      permissionModes: [],
    };
    const pane = (options?: SessionConfigOptions, targetEndpointId = "local") =>
      newChatPane({
        agents: [{ ...AGENTS[0], id: "antigravity" }],
        selectedSidebarAgent: "antigravity",
        targetEndpointId,
        endpoints: [
          {
            id: "win98765",
            name: "Windows",
            enabled: true,
            status: "connected",
            baseUrl: "https://win.example",
            hasApiKey: true,
            nodeId: "node-win",
            createdAt: "",
            updatedAt: "",
          },
        ],
        configOptionsByAgent: { antigravity: options },
        configLoadingAgent: options ? null : "antigravity",
        modelPreferences: preferences,
        onChooseModel: (agentId, choice) => {
          preferences[agentId] = choice.model
            ? choice
            : { ...preferences[agentId], ...choice };
        },
        onCreateSession,
      });
    const model = () => screen.getByRole("button", { name: "Model" });
    const effort = () =>
      screen.getByRole("button", { name: "Reasoning effort" });
    const win = render(pane(catalog, "win98765"));
    expect(model().textContent).toBe("Default");
    fireEvent.click(model());
    fireEvent.click(screen.getByRole("option", { name: "Neon" }));
    fireEvent.click(effort());
    fireEvent.click(screen.getByRole("option", { name: "High" }));
    expect(preferences).toEqual({
      antigravity: { model: "gemini-4-neon", effort: "high" },
    });
    win.unmount();

    const local = render(pane());
    fireEvent.change(screen.getByLabelText("Initial prompt"), {
      target: { value: "New prompt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start new chat" }));
    await waitFor(() =>
      expect(onCreateSession).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "antigravity",
          config: { model: "gemini-4-neon", effort: "high" },
        }),
      ),
    );
    local.rerender(pane(catalog));
    expect(model().textContent).toBe("Neon");
    expect(effort().textContent).toBe("High");
    local.rerender(
      pane({
        ...catalog,
        models: [{ ...catalog.models[0], supportedEfforts: [] }],
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Reasoning effort" }),
    ).toBeNull();
    local.rerender(pane({ ...catalog, models: [catalog.models[1]] }));
    expect(model().textContent).toBe("Default");
    local.rerender(
      pane({
        ...catalog,
        models: [{ value: "other", label: "Other" }],
        current: { model: "other" },
      }),
    );
    fireEvent.click(effort());
    fireEvent.click(screen.getByRole("option", { name: "Low" }));
    expect(preferences.antigravity).toEqual({
      model: "gemini-4-neon",
      effort: "low",
    });
    local.unmount();
    render(pane(catalog));
    expect(model().textContent).toBe("Neon");
    expect(effort().textContent).toBe("Low");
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

    const { rerender } = renderNewChatPane({
      endpoints,
      targetEndpointId: "local",
      onSelectTargetEndpoint,
      onRequestAgentConfig,
      onCreateSession,
    });

    const select = screen.getByTestId("new-chat-endpoint-select");
    fireEvent.change(select, { target: { value: "win98765" } });
    expect(onSelectTargetEndpoint).toHaveBeenCalledWith("win98765");

    rerender(
      newChatPane({
        endpoints,
        targetEndpointId: "win98765",
        onSelectTargetEndpoint,
        workspaces: winWorkspaces,
        onRequestAgentConfig,
        onCreateSession,
      }),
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

  it("explains why unavailable agents cannot start new chats, hides hint when all agents are available, and gates Doctor link on installed agents", () => {
    const onOpenDoctorModal = vi.fn();
    const crossOsCopilot = makeTestAgent({
      id: "copilot",
      displayName: "GitHub Copilot",
      installed: true,
      cliAvailable: true,
      storageReadable: true,
      capabilities: makeReadOnlyCapabilities(),
      warnings: [
        "1 Copilot session could not be read. See the Agent Maestro log.",
        "Copilot home is on a cross-OS mount — interactive control disabled (live watch only)",
      ],
    });
    const uninstalledAgy = makeTestAgent({
      id: "antigravity",
      displayName: "Antigravity",
      installed: false,
      cliAvailable: false,
      storageReadable: false,
      storageMissing: true,
      sessionCount: 0,
      capabilities: makeReadOnlyCapabilities(),
      warnings: [],
    });

    // 1. Mixed reasons: Claude (installed watch-only, missing CLI), Copilot (cross-OS mount beats storage warning),
    // Agy (uninstalled, missing CLI), Codex (ready).
    const { rerender } = renderNewChatPane({
      agents: [AGENTS[0], AGENTS[1], crossOsCopilot, uninstalledAgy],
      onOpenDoctorModal,
    });

    const hint = screen.getByTestId("new-chat-unavailable-hint");
    expect(hint.textContent).toContain(
      "Claude, Copilot, Agy unavailable. Why?",
    );
    expect(hint.textContent).toContain(
      "Desktop app alone can't start a chat here",
    );
    expect(hint.textContent).toContain(
      "PATH. Install claude to start new chats",
    );
    expect(hint.textContent).not.toContain("`claude`");
    expect(hint.textContent).toContain("cross-OS mount");
    expect(hint.textContent).toContain("Quit VS Code completely and reopen it");

    // Disabled Copilot pill title must pick the cross-OS reason rather than warnings[0] storage warning.
    const copilotBtn = screen.getByRole("radio", { name: "Copilot" });
    expect(copilotBtn.getAttribute("title")).toContain("cross-OS mount");

    // Disabled Claude pill title must not contain literal backticks.
    const claudeBtn = screen.getByRole("radio", { name: "Claude" });
    expect(claudeBtn.getAttribute("title")).toContain('Install "claude"');
    expect(claudeBtn.getAttribute("title")).not.toContain("`");

    // Agent selector uses "Agent CLI" accessible label so CLI requirement is explicit.
    expect(screen.getByRole("radiogroup", { name: "Agent CLI" })).toBeTruthy();

    // Installed unavailable agent -> Doctor link appears inside hint.
    fireEvent.click(screen.getByRole("button", { name: "Open Doctor" }));
    expect(onOpenDoctorModal).toHaveBeenCalledTimes(1);

    // 2. Only uninstalled / unreported unavailable agents -> Doctor link is hidden (Doctor hides uninstalled agents).
    rerender(
      newChatPane({
        agents: [AGENTS[0], uninstalledAgy],
        onOpenDoctorModal,
      }),
    );
    const uninstalledHint = screen.getByTestId("new-chat-unavailable-hint");
    expect(uninstalledHint.textContent).toContain(
      "Not reported by this machine",
    );
    expect(screen.queryByRole("button", { name: "Open Doctor" })).toBeNull();

    // 3. All four agents eligible -> hint disappears completely.
    const allReady = (
      ["codex", "claude", "copilot", "antigravity"] as const
    ).map((id) =>
      makeTestAgent({
        id,
        cliAvailable: true,
        capabilities: makeCapabilities(),
      }),
    );
    rerender(newChatPane({ agents: allReady, onOpenDoctorModal }));
    expect(screen.queryByTestId("new-chat-unavailable-hint")).toBeNull();
  });
});
