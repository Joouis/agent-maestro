import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentInfo, PodiumSettings, UnifiedSession } from "../types";
import { SessionSidebar } from "./SessionSidebar";

afterEach(() => {
  cleanup();
});

function makeAgent(overrides: Partial<AgentInfo>): AgentInfo {
  return {
    id: "codex",
    displayName: "Codex",
    installed: true,
    storageReadable: true,
    sessionCount: 1,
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
    ...overrides,
  };
}

function makeSession(overrides: Partial<UnifiedSession>): UnifiedSession {
  return {
    id: "codex:1",
    agentId: "codex",
    nativeId: "1",
    title: "Refactor proxy",
    cwd: "/home/dev/agent-maestro",
    source: "cli",
    controlMode: "discovered",
    status: "idle",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      steerTurn: false,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: false,
      renameSession: true,
      configureSession: true,
      createSession: true,
    },
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

function makeSettings(
  hookState: PodiumSettings["claudeHook"]["state"],
  awayMode = false,
): PodiumSettings {
  return {
    serverInstanceId: "srv-1",
    version: 1,
    awayMode,
    awayModeEffective: awayMode,
    activeClients: 1,
    claudeHook: {
      installed: hookState === "installed",
      state: hookState,
      settingsPath: "/home/dev/.claude/settings.json",
      expectedUrl: "http://127.0.0.1:23333/api/v1/hooks/claude/permission",
      warning: hookState === "port_mismatch" ? "Hook port mismatch" : undefined,
    },
  };
}

type SidebarProps = Parameters<typeof SessionSidebar>[0];

function buildSidebarProps(
  overrides: Partial<SidebarProps> = {},
): SidebarProps {
  return {
    sessions: [],
    agents: [],
    selectedSessionId: null,
    connectionState: "connected",
    loading: false,
    canLogout: false,
    podiumSettings: makeSettings("not_installed"),
    awayToggling: false,
    theme: "system",
    onSelectSession: vi.fn(),
    onRenameSession: vi
      .fn()
      .mockImplementation(async (sessionId: string, title: string) =>
        makeSession({ id: sessionId, title }),
      ),
    onRefresh: vi.fn(),
    onLogout: vi.fn(),
    onToggleAwayMode: vi.fn().mockResolvedValue(undefined),
    onOpenRemoteApprovalModal: vi.fn(),
    onOpenDoctorModal: vi.fn(),
    onCycleTheme: vi.fn(),
    ...overrides,
  };
}

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  const props = buildSidebarProps(overrides);
  const result = render(<SessionSidebar {...props} />);
  return {
    ...result,
    props,
    rerenderWith(nextOverrides: Partial<SidebarProps>) {
      result.rerender(
        <SessionSidebar
          {...buildSidebarProps({ ...props, ...nextOverrides })}
        />,
      );
    },
  };
}

describe("SessionSidebar", () => {
  it("does not accumulate duplicate rows when switching machines", () => {
    const local = makeSession({});
    const peer = makeSession({
      id: "ep:ep123456:codex:1",
      endpointId: "ep123456",
      endpointName: "Laptop",
    });
    const { container } = renderSidebar({
      sessions: [local, local, local, peer, peer],
      selectedSessionId: local.id,
      endpoints: [
        {
          id: "ep123456",
          name: "Laptop",
          baseUrl: "https://laptop.devtunnels.ms",
          enabled: true,
          hasApiKey: true,
          status: "connected",
          createdAt: peer.createdAt,
          updatedAt: peer.updatedAt,
        },
      ],
    });
    const strip = screen.getByTestId("endpoint-filter-strip");
    const switchTo = (machine: string) => {
      fireEvent.click(within(strip).getByRole("button", { name: machine }));
      return Array.from(
        container.querySelectorAll("[data-session-row]"),
        (el) => el.getAttribute("data-session-row"),
      );
    };
    for (let i = 0; i < 3; i++) {
      expect(switchTo("Laptop")).toEqual([peer.id]);
      expect(switchTo("Local")).toEqual([local.id]);
      expect(switchTo("All")).toEqual([local.id, peer.id]);
      expect(
        container.querySelectorAll('[data-session-row][aria-current="true"]'),
      ).toHaveLength(1);
    }
  });

  it("keeps a deep-linked Codex subagent out of the list without hiding a same-title fork", () => {
    const parent = makeSession({});
    const child = makeSession({
      id: "codex:child",
      nativeId: "child",
      source: "subagent",
    });
    const fork = makeSession({
      id: "codex:fork",
      nativeId: "fork",
      forkedFrom: parent.id,
    });
    const { container } = renderSidebar({
      sessions: [child, parent, fork],
      selectedSessionId: child.id,
    });
    expect(
      Array.from(container.querySelectorAll("[data-session-row]"), (el) =>
        el.getAttribute("data-session-row"),
      ),
    ).toEqual([parent.id, fork.id]);
  });

  it("hides agent filter strip for 1 agent, filters by pill and alias for 2+, and resets stale agent filter when sessions disappear", () => {
    const codexSession = makeSession({
      id: "codex:1",
      agentId: "codex",
      title: "Fix server route",
    });
    const agySession = makeSession({
      id: "antigravity:2",
      agentId: "antigravity",
      title: "Migrate router",
    });

    const { rerenderWith } = renderSidebar({ sessions: [codexSession] });
    expect(screen.queryByRole("group", { name: "Filter by agent" })).toBeNull();

    rerenderWith({
      sessions: [codexSession, agySession],
      podiumSettings: null,
    });

    expect(screen.getByRole("group", { name: "Filter by agent" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Agy" }));
    expect(screen.getByText("Migrate router")).toBeTruthy();
    expect(screen.queryByText("Fix server route")).toBeNull();

    // If Antigravity sessions disappear while filtered to "antigravity",
    // selection must reset to "all" so Codex remains visible.
    rerenderWith({ sessions: [codexSession], podiumSettings: null });
    expect(screen.getByText("Fix server route")).toBeTruthy();

    // Restore both sessions and verify alias-only search ("openai" -> codex,
    // not present in title/cwd/source/agentId/label).
    rerenderWith({
      sessions: [codexSession, agySession],
      podiumSettings: null,
    });
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "openai" },
    });
    expect(screen.getByText("Fix server route")).toBeTruthy();
    expect(screen.queryByText("Migrate router")).toBeNull();
  });

  it("gates Claude remote/hook controls by installation, storage/session fallback, and hook state", () => {
    const claudeInstalledOnly = makeAgent({
      id: "claude",
      installed: true,
      storageReadable: false,
      sessionCount: 0,
    });
    const claudeNotInstalled = makeAgent({
      id: "claude",
      installed: false,
      storageReadable: false,
      sessionCount: 0,
    });
    const claudeReadableStorageOnly = makeAgent({
      id: "claude",
      installed: false,
      storageReadable: true,
      sessionCount: 0,
    });
    const existingClaudeSession = makeSession({
      id: "claude:1",
      agentId: "claude",
      title: "Existing Claude session",
    });

    // Not installed and no storage/sessions -> no Away/Hook controls even if hook state is degraded.
    const { rerenderWith } = renderSidebar({
      agents: [claudeNotInstalled],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hook" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remote approval hook settings" }),
    ).toBeNull();

    // Installed (with storageReadable: false) + hook not_installed -> intentionally omitted from header.
    rerenderWith({
      agents: [claudeInstalledOnly],
      podiumSettings: makeSettings("not_installed"),
    });
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: "Hook" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remote approval hook settings" }),
    ).toBeNull();

    // Installed (with storageReadable: false) + hook installed -> shows Away toggle & settings gear.
    rerenderWith({
      agents: [claudeInstalledOnly],
      podiumSettings: makeSettings("installed", true),
    });
    const awaySwitch = screen.getByRole("switch");
    expect(awaySwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByRole("button", { name: "Remote approval hook settings" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hook" })).toBeNull();

    // Installed (with storageReadable: false) + degraded hook -> shows exact "Hook" warning pill.
    rerenderWith({
      agents: [claudeInstalledOnly],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.getByRole("button", { name: "Hook" })).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Remote approval hook settings" }),
    ).toBeNull();

    // Storage-readable fallback (CLI absent, no sessions) still surfaces degraded Hook pill.
    rerenderWith({
      sessions: [],
      agents: [claudeReadableStorageOnly],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.getByRole("button", { name: "Hook" })).toBeTruthy();

    // Existing Claude session fallback (installed: false, storageReadable: false) still surfaces Hook pill.
    rerenderWith({
      sessions: [existingClaudeSession],
      agents: [claudeNotInstalled],
      podiumSettings: makeSettings("port_mismatch"),
    });
    expect(screen.getByRole("button", { name: "Hook" })).toBeTruthy();
  });

  it("shows Doctor trigger button with warning indicator only for installed agents and calls onOpenDoctorModal", () => {
    const installedWithWarn = makeAgent({
      id: "copilot",
      installed: true,
      warnings: ["Copilot CLI not found on PATH"],
    });
    const uninstalledWithWarn = makeAgent({
      id: "claude",
      installed: false,
      warnings: ["Stale warning on uninstalled agent"],
    });

    const { props, rerenderWith } = renderSidebar({
      agents: [uninstalledWithWarn],
      podiumSettings: makeSettings("not_installed"),
    });

    // Uninstalled agent warnings must NOT trigger the Doctor warning indicator.
    const cleanBtn = screen.getByRole("button", { name: "Environment Doctor" });
    fireEvent.click(cleanBtn);
    expect(props.onOpenDoctorModal).toHaveBeenCalledTimes(1);

    // Installed agent with warning switches accessible label & title to warnings detected.
    rerenderWith({
      agents: [uninstalledWithWarn, installedWithWarn],
      podiumSettings: makeSettings("not_installed"),
    });
    expect(
      screen.getByRole("button", {
        name: "Environment Doctor (warnings detected)",
      }),
    ).toBeTruthy();
  });

  it("gates inline rename controls by capabilities.renameSession, submits trimmed title, cancels on Escape, and surfaces errors", async () => {
    const codexSession = makeSession({
      id: "codex:1",
      agentId: "codex",
      title: "Original Codex Title",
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
    });
    const agySession = makeSession({
      id: "antigravity:2",
      agentId: "antigravity",
      title: "Antigravity Session",
      capabilities: {
        discoverSessions: true,
        liveTail: true,
        sendMessage: true,
        steerTurn: false,
        approveInteraction: true,
        interruptTurn: true,
        forkSession: false,
        renameSession: false,
        configureSession: true,
        createSession: true,
      },
    });

    const onRenameSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("Session is busy"))
      .mockResolvedValueOnce({ ...codexSession, title: "Updated Codex Title" });

    const { container } = renderSidebar({
      sessions: [codexSession, agySession],
      onRenameSession,
    });

    // Only Codex exposes rename button; Antigravity does not.
    const renameBtn = screen.getByRole("button", {
      name: "Rename Original Codex Title",
    });
    expect(
      screen.queryByRole("button", { name: "Rename Antigravity Session" }),
    ).toBeNull();
    // Ensure rename button is NOT nested inside another <button>.
    expect(renameBtn.parentElement?.closest("button")).toBeNull();
    expect(container.querySelector("button button")).toBeNull();

    // Open inline edit -> Escape cancels without submitting.
    fireEvent.click(renameBtn);
    const input = screen.getByLabelText("Session title") as HTMLInputElement;
    expect(input.value).toBe("Original Codex Title");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Session title")).toBeNull();

    // Re-open -> blank title shows inline validation error without API call.
    fireEvent.click(
      screen.getByRole("button", { name: "Rename Original Codex Title" }),
    );
    const editInput = screen.getByLabelText("Session title");
    fireEvent.change(editInput, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    expect(screen.getByRole("alert").textContent).toContain(
      "Title cannot be empty",
    );
    expect(onRenameSession).not.toHaveBeenCalled();

    // First API attempt rejects -> error displayed and editor stays open.
    fireEvent.change(editInput, { target: { value: "Updated Codex Title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Session is busy",
      );
    });
    expect(screen.getByLabelText("Session title")).toBeTruthy();

    // Second attempt succeeds -> editor closes and focus restores to rename button.
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));
    await waitFor(() => {
      expect(screen.queryByLabelText("Session title")).toBeNull();
    });
    expect(onRenameSession).toHaveBeenLastCalledWith(
      "codex:1",
      "Updated Codex Title",
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Rename Original Codex Title" }),
    );

    // Filtering out an edited session exits edit mode cleanly so clearing the filter does not reopen it.
    fireEvent.click(
      screen.getByRole("button", { name: "Rename Original Codex Title" }),
    );
    expect(screen.getByLabelText("Session title")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "Antigravity" },
    });
    expect(screen.queryByLabelText("Session title")).toBeNull();
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "" },
    });
    expect(screen.queryByLabelText("Session title")).toBeNull();
  });

  it("keeps inline rename error visible when a 409 refresh flips capabilities.renameSession to false", async () => {
    const codexSession = makeSession({
      id: "codex:busy-race",
      agentId: "codex",
      title: "Race Session",
    });
    const onRenameSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("Open in another Codex window"));

    const { rerenderWith } = renderSidebar({
      sessions: [codexSession],
      onRenameSession,
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Rename Race Session" }),
    );
    fireEvent.change(screen.getByLabelText("Session title"), {
      target: { value: "New Name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Open in another Codex window",
      );
    });

    // Background 409 refresh marks the session busy (`renameSession: false`):
    // error alert must remain visible until the user dismisses it.
    rerenderWith({
      sessions: [
        {
          ...codexSession,
          lockState: "busy",
          capabilities: {
            ...codexSession.capabilities,
            renameSession: false,
          },
        },
      ],
      onRenameSession,
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Open in another Codex window",
    );
    expect(
      (screen.getByLabelText("Session title") as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save title" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel rename" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps editor mounted and shows 409 error when SSE flips renameSession false before PATCH rejects", async () => {
    const codexSession = makeSession({
      id: "codex:sse-first",
      agentId: "codex",
      title: "SSE First Session",
    });
    let rejectPatch!: (err: Error) => void;
    const onRenameSession = vi.fn(
      () =>
        new Promise<UnifiedSession>((_, reject) => {
          rejectPatch = reject;
        }),
    );

    const { rerenderWith } = renderSidebar({
      sessions: [codexSession],
      onRenameSession,
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Rename SSE First Session" }),
    );
    fireEvent.change(screen.getByLabelText("Session title"), {
      target: { value: "Concurrent Rename" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));

    // SSE marks session busy BEFORE PATCH settles.
    rerenderWith({
      sessions: [
        {
          ...codexSession,
          lockState: "busy",
          capabilities: {
            ...codexSession.capabilities,
            renameSession: false,
          },
        },
      ],
      onRenameSession,
    });

    // Editor must still be mounted while saving.
    expect(screen.getByLabelText("Session title")).toBeTruthy();

    // Now PATCH rejects with 409; alert must appear and stay visible with input disabled.
    rejectPatch(new Error("Session is busy"));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Session is busy",
      );
    });
    expect(
      (screen.getByLabelText("Session title") as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Save title" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Cancel rename" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("hides machine filter strip and badges when no remote endpoints exist, and renders them cleanly when endpoints exist", () => {
    const localSession = makeSession({
      id: "codex:local-1",
      title: "Local Task",
    });
    const remoteClaude = makeSession({
      id: "ep:ep123456:claude:remote-1",
      agentId: "claude",
      nativeId: "remote-1",
      title: "Remote Claude Task",
      endpointId: "ep123456",
      endpointName: "MacBook Pro",
    });

    const { rerender } = renderSidebar({
      sessions: [localSession],
      agents: [makeAgent({ id: "codex" })],
      endpoints: [],
      onOpenEndpointsModal: vi.fn(),
    });
    expect(screen.queryByTestId("endpoint-filter-strip")).toBeNull();
    expect(screen.queryByTestId("session-endpoint-badge")).toBeNull();

    rerender(
      <SessionSidebar
        {...buildSidebarProps({
          sessions: [localSession, remoteClaude],
          agents: [makeAgent({ id: "codex" })],
          podiumSettings: makeSettings("installed", false),
          endpoints: [
            {
              id: "ep123456",
              name: "MacBook Pro",
              baseUrl: "https://mac.devtunnels.ms",
              enabled: true,
              hasApiKey: true,
              status: "unreachable",
              lastError: "Connection timed out",
              createdAt: "2026-12-11T00:00:00.000Z",
              updatedAt: "2026-12-11T00:00:00.000Z",
            },
          ],
          onOpenEndpointsModal: vi.fn(),
        })}
      />,
    );

    expect(screen.getByTestId("endpoint-filter-strip")).toBeTruthy();
    expect(screen.getByTestId("endpoint-degraded-banner")).toBeTruthy();
    expect(screen.getByTestId("session-endpoint-badge").textContent).toBe(
      "MacBook Pro",
    );
    // Remote-only Claude session must NOT enable local Away Mode header toggle.
    expect(screen.queryByRole("switch")).toBeNull();

    // Filtering by endpoint name in search matches remote sessions.
    fireEvent.change(screen.getByLabelText("Filter sessions"), {
      target: { value: "macbook" },
    });
    expect(screen.queryByText("Local Task")).toBeNull();
    expect(screen.getByText("Remote Claude Task")).toBeTruthy();
  });

  it("renders footer Notifications bell button with status dot and opens modal on click", () => {
    const onOpenNotificationsModal = vi.fn();
    renderSidebar({
      notificationBellStatus: "active",
      onOpenNotificationsModal,
    });

    const bellBtn = document.querySelector<HTMLButtonElement>(
      "[data-notifications-trigger]",
    );
    expect(bellBtn).toBeTruthy();
    fireEvent.click(bellBtn!);
    expect(onOpenNotificationsModal).toHaveBeenCalledTimes(1);
  });
});
