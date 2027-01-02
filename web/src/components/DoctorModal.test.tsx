import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { version as packageVersion } from "../../../package.json";
import type { AgentInfo, PodiumSettings } from "../types";
import { DoctorModal, hasDoctorWarnings } from "./DoctorModal";
import { RemoteApprovalModal } from "./RemoteApprovalModal";

afterEach(() => {
  cleanup();
  document.head.querySelector('meta[name="podium-build"]')?.remove();
});

function makeAgent(overrides: Partial<AgentInfo>): AgentInfo {
  return {
    id: "codex",
    displayName: "Codex",
    installed: true,
    cliAvailable: true,
    cliVersion: "0.175.0",
    storagePath: "/home/dev/.codex/sessions",
    storageReadable: true,
    sessionCount: 4,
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

function makeSettings(
  hookState: PodiumSettings["claudeHook"]["state"] = "not_installed",
  warning?: string,
): PodiumSettings {
  return {
    serverInstanceId: "srv-1",
    version: 1,
    awayMode: false,
    awayModeEffective: false,
    activeClients: 1,
    claudeHook: {
      installed: hookState === "installed",
      state: hookState,
      settingsPath: "/home/dev/.claude/settings.json",
      expectedUrl: "http://127.0.0.1:23333/api/v1/hooks/claude/permission",
      ...(warning ? { warning } : {}),
    },
  };
}

describe("DoctorModal", () => {
  it("shows the loaded build and only offers Update for a different build", () => {
    const build = document.createElement("meta");
    build.name = "podium-build";
    build.content = "50c1f6ab";
    document.head.append(build);
    const refresh = vi.fn();
    const reload = vi
      .spyOn(window.location, "reload")
      .mockImplementation(() => {});
    const props = {
      open: true,
      agents: [makeAgent({})],
      podiumSettings: null,
      onClose: vi.fn(),
      onRefresh: refresh,
      onOpenRemoteApprovalModal: vi.fn(),
    };
    const { rerender } = render(<DoctorModal {...props} />);
    expect(screen.getByText(`v${packageVersion}`)).toBeTruthy();
    expect(screen.getByText("Build 50c1f6ab")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /^(Reload Podium|Update|Done)$/ }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Re-run environment checks" })
        .textContent,
    ).toBe("");
    rerender(<DoctorModal {...props} updateAvailable />);
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(reload).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("renders only locally installed agents in canonical order with version, capped session counts, storage readability, and warnings", () => {
    const agyInstalled = makeAgent({
      id: "antigravity",
      displayName: "Antigravity",
      cliAvailable: true,
      cliVersion: undefined, // CLI available, version unknown -> neither v... nor CLI not on PATH
      storagePath: "/home/dev/.gemini/antigravity-cli/brain",
      storageReadable: false,
      sessionCount: 0,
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
    const codexInstalled = makeAgent({
      id: "codex",
      displayName: "Codex",
      cliVersion: "0.175.0",
      storagePath: "/home/dev/.codex/sessions",
      sessionCount: 50,
      sessionCountCapped: true,
    });
    const copilotUninstalled = makeAgent({
      id: "copilot",
      displayName: "GitHub Copilot",
      installed: false,
      cliAvailable: false,
      cliVersion: undefined,
      storagePath: "/home/dev/.copilot/session-state",
      storageReadable: false,
      sessionCount: 0,
      warnings: ["Should not appear when uninstalled"],
    });
    const claudeWatchOnly = makeAgent({
      id: "claude",
      displayName: "Claude Code",
      installed: true,
      cliAvailable: false,
      cliVersion: undefined,
      storagePath: "/home/dev/.claude/projects",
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
    });

    render(
      <DoctorModal
        open={true}
        agents={[
          agyInstalled,
          copilotUninstalled,
          claudeWatchOnly,
          codexInstalled,
        ]}
        podiumSettings={makeSettings(
          "port_mismatch",
          "Claude hook points to port 23334",
        )}
        onClose={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // Only the 3 installed agents render, in canonical order (Codex -> Claude Code -> Antigravity).
    const sections = screen.getAllByRole("region");
    expect(sections.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Codex",
      "Claude Code",
      "Antigravity",
    ]);
    expect(screen.queryByText("GitHub Copilot")).toBeNull();
    expect(screen.queryByText("Should not appear when uninstalled")).toBeNull();

    const [codex, claude, agy] = sections.map((region) =>
      region.querySelector("details")!,
    );
    expect(codex.open).toBe(false);
    expect(codex.querySelector("summary")?.textContent).toContain(
      "50+ sessions",
    );
    expect(claude.querySelector("summary")?.textContent).toContain("1 session");
    expect(agy.querySelector("summary")?.textContent).toContain(
      "Storage unreadable",
    );
    expect(screen.getByText("v0.175.0")).toBeTruthy();
    expect(screen.getAllByText("CLI not on PATH")).toHaveLength(1);
    expect(screen.getByText("Interactive · steer")).toBeTruthy();
    expect(screen.getByText("Watch only")).toBeTruthy();
    expect(screen.getByText("Interactive")).toBeTruthy();
    fireEvent.click(screen.getByText("Codex"));
    expect(codex.open).toBe(true);
    expect(claude.open).toBe(false);
    expect(screen.getByText(codexInstalled.storagePath!)).toBeTruthy();
    expect(screen.getAllByText("Rename")).toHaveLength(1);
    expect(screen.getAllByText("Model / Mode")).toHaveLength(2);
    expect(
      screen.getByText("Claude CLI not found on PATH — live watch only"),
    ).toBeTruthy();
    expect(screen.getByText("Claude hook points to port 23334")).toBeTruthy();
  });

  it("shows empty state when no local agents are installed and returns null when closed", () => {
    const uninstalled = makeAgent({
      id: "codex",
      installed: false,
      cliAvailable: false,
      storageReadable: false,
      sessionCount: 0,
    });

    const { rerender } = render(
      <DoctorModal
        open={false}
        agents={[uninstalled]}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(
      <DoctorModal
        open={true}
        agents={[uninstalled]}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.getByText("No local agents detected")).toBeTruthy();
  });

  it("displays 'No sessions yet' with a healthy green dot when storageMissing is true", () => {
    const freshCodex = makeAgent({
      id: "codex",
      displayName: "Codex",
      installed: true,
      cliAvailable: true,
      cliVersion: "0.175.0",
      storageReadable: false,
      storageMissing: true,
      sessionCount: 0,
      warnings: [],
    });

    render(
      <DoctorModal
        open={true}
        agents={[freshCodex]}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const summary = screen
      .getByRole("region", { name: "Codex" })
      .querySelector("summary")!;
    expect(summary.textContent).toContain("No sessions yet");
    expect(summary.textContent).not.toContain("Storage unreadable");
    expect(summary.innerHTML).toContain("bg-emerald-500");
    expect(summary.innerHTML).not.toContain("bg-amber-500");
  });

  it("opens directly on initialEndpointId when launched from a remote New Chat target", () => {
    const remoteEp = {
      id: "ep-win",
      name: "Win Box",
      baseUrl: "https://win.devtunnels.ms",
      enabled: true,
      hasApiKey: true,
      status: "connected" as const,
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    };
    render(
      <DoctorModal
        open={true}
        initialEndpointId="ep-win"
        agents={[]}
        endpoints={[remoteEp]}
        agentsByEndpoint={{
          "ep-win": [
            makeAgent({
              id: "copilot",
              displayName: "GitHub Copilot",
              installed: true,
              cliAvailable: true,
              storageReadable: true,
              sessionCount: 3,
              warnings: [],
            }),
          ],
        }}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const winTab = screen.getByRole("tab", { name: /Win Box/i });
    expect(winTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("region", { name: "GitHub Copilot" })).toBeTruthy();
  });

  it("handles Re-check loading, deduplicates clicks while in flight, recovers on success, and ignores stale rejection after close", async () => {
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    const onRefresh = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSecond = reject;
          }),
      );

    const { rerender } = render(
      <DoctorModal
        open={true}
        agents={[makeAgent({ id: "codex" })]}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={onRefresh}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const recheckBtn = screen.getByRole("button", {
      name: "Re-run environment checks",
    }) as HTMLButtonElement;
    expect(recheckBtn.disabled).toBe(false);

    // First click starts loading and blocks duplicate clicks.
    fireEvent.click(recheckBtn);
    expect(recheckBtn.disabled).toBe(true);
    fireEvent.click(recheckBtn);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    resolveFirst();
    await waitFor(() => {
      expect(recheckBtn.disabled).toBe(false);
    });
    expect(screen.queryByRole("alert")).toBeNull();

    // Second click in flight, then modal closes before rejection settles -> reopening must not show stale error.
    fireEvent.click(recheckBtn);
    expect(onRefresh).toHaveBeenCalledTimes(2);

    rerender(
      <DoctorModal
        open={false}
        agents={[makeAgent({ id: "codex" })]}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={onRefresh}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    rejectSecond(new Error("Stale probe failure"));
    await Promise.resolve();

    rerender(
      <DoctorModal
        open={true}
        agents={[makeAgent({ id: "codex" })]}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={onRefresh}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("surfaces Re-check errors while open, traps Tab focus, closes on backdrop click and Escape", async () => {
    const onClose = vi.fn();
    const onRefresh = vi.fn().mockRejectedValueOnce(new Error("Probe failed"));

    render(
      <DoctorModal
        open={true}
        agents={[makeAgent({ id: "codex" })]}
        podiumSettings={null}
        onClose={onClose}
        onRefresh={onRefresh}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const recheckBtn = screen.getByRole("button", {
      name: "Re-run environment checks",
    });
    const guideLink = screen.getByRole("link", { name: "User guide" });
    guideLink.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(recheckBtn);

    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(guideLink);

    fireEvent.click(recheckBtn);
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Probe failed");
    });

    // Clicking backdrop closes modal (portal renders directly into document.body).
    const backdrop = screen.getByRole("dialog").parentElement as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("hands keyboard focus cleanly from DoctorModal Configure to RemoteApprovalModal and back to Doctor trigger even when earlier sidebar triggers exist", () => {
    function Harness() {
      const [doctorOpen, setDoctorOpen] = useState(false);
      const [remoteOpen, setRemoteOpen] = useState(false);
      const [returnSelector, setReturnSelector] = useState<string | undefined>(
        undefined,
      );
      return (
        <>
          {/* Simulate earlier sidebar header buttons that precede Doctor in DOM order */}
          <button type="button" data-remote-approval-trigger="">
            Hook Settings
          </button>
          <button type="button" data-modal-focus-fallback="">
            Theme
          </button>
          <button
            type="button"
            data-doctor-trigger=""
            onClick={() => setDoctorOpen(true)}
          >
            Open Doctor
          </button>
          <DoctorModal
            open={doctorOpen}
            agents={[
              makeAgent({
                id: "claude",
                displayName: "Claude Code",
                cliVersion: "2.1.333",
              }),
            ]}
            podiumSettings={makeSettings("not_installed")}
            onClose={() => setDoctorOpen(false)}
            onRefresh={vi.fn().mockResolvedValue(undefined)}
            onOpenRemoteApprovalModal={() => {
              setReturnSelector("[data-doctor-trigger]");
              setRemoteOpen(true);
            }}
          />
          <RemoteApprovalModal
            open={remoteOpen}
            settings={makeSettings("not_installed")}
            returnFocusSelector={returnSelector}
            onClose={() => {
              setRemoteOpen(false);
              setReturnSelector(undefined);
            }}
            onInstallHook={vi.fn().mockResolvedValue(undefined)}
            onUninstallHook={vi.fn().mockResolvedValue(undefined)}
            onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
          />
        </>
      );
    }

    render(<Harness />);
    const hookBtn = screen.getByRole("button", { name: "Hook Settings" });
    const themeBtn = screen.getByRole("button", { name: "Theme" });
    const trigger = screen.getByRole("button", { name: "Open Doctor" });
    // Stub visibility rects on ALL sidebar buttons so DOM order would fail if preference wasn't enforced.
    for (const el of [hookBtn, themeBtn, trigger]) {
      vi.spyOn(el, "getClientRects").mockReturnValue([
        { width: 20, height: 20 } as DOMRect,
      ] as unknown as DOMRectList);
    }

    trigger.focus();
    fireEvent.click(trigger);

    const configureBtn = screen.getByRole("button", { name: "Configure" });
    fireEvent.click(configureBtn);

    // RemoteApprovalModal is open and holds focus (DoctorModal closed without stealing focus).
    const closeRemoteBtn = screen.getByRole("button", {
      name: "Close remote approvals settings",
    });
    expect(document.activeElement).toBe(closeRemoteBtn);

    // Closing RemoteApprovalModal restores focus specifically to the Doctor trigger, not Hook Settings or Theme.
    fireEvent.click(closeRemoteBtn);
    expect(document.activeElement).toBe(trigger);
  });

  it("computes hasDoctorWarnings strictly matching the installed agents displayed in the modal", () => {
    const uninstalledWarn = makeAgent({
      id: "claude",
      installed: false,
      storageReadable: false,
      warnings: ["ignored"],
    });
    const healthyCodex = makeAgent({ id: "codex", installed: true });
    const installedClaude = makeAgent({ id: "claude", installed: true });

    expect(
      hasDoctorWarnings(
        [uninstalledWarn, healthyCodex],
        makeSettings("port_mismatch"),
      ),
    ).toBe(false);

    expect(
      hasDoctorWarnings(
        [installedClaude, healthyCodex],
        makeSettings("port_mismatch"),
      ),
    ).toBe(true);

    expect(
      hasDoctorWarnings(
        [installedClaude, healthyCodex],
        makeSettings("installed"),
      ),
    ).toBe(false);
  });

  it("renders machine tabs for enabled remote endpoints and hides local Claude Hook section on remote tabs", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const localClaude = makeAgent({
      id: "claude",
      displayName: "Claude Code",
      installed: true,
    });
    const remoteClaude = makeAgent({
      id: "claude",
      displayName: "Claude Code",
      installed: true,
      storagePath: "C:\\Users\\dev\\.claude\\projects",
    });

    render(
      <DoctorModal
        open={true}
        agents={[localClaude]}
        endpoints={[
          {
            id: "win12345",
            name: "Win Desktop",
            baseUrl: "https://win.devtunnels.ms",
            enabled: true,
            hasApiKey: true,
            status: "connected",
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
          },
        ]}
        agentsByEndpoint={{ win12345: [remoteClaude] }}
        podiumSettings={makeSettings("installed")}
        onClose={vi.fn()}
        onRefresh={onRefresh}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    expect(screen.getByTestId("doctor-machine-tabs")).toBeTruthy();
    expect(screen.getByText("Remote approvals")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Configure" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Win Desktop" }));
    expect(screen.queryByText("Remote approvals")).toBeNull();
    expect(screen.queryByRole("button", { name: "Configure" })).toBeNull();
    expect(screen.getByText("C:\\Users\\dev\\.claude\\projects")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /Re-run environment checks/i }),
    );
    await waitFor(() => {
      expect(onRefresh).toHaveBeenCalledWith("win12345");
    });
  });

  it("ignores stale remote tab refresh rejections after switching back to Local", async () => {
    let rejectRemote!: (err: Error) => void;
    const onRefresh = vi.fn().mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRemote = reject;
        }),
    );

    render(
      <DoctorModal
        open={true}
        agents={[makeAgent({ id: "codex" })]}
        endpoints={[
          {
            id: "slow1234",
            name: "Slow Box",
            baseUrl: "https://slow.devtunnels.ms",
            enabled: true,
            hasApiKey: true,
            status: "connected",
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
          },
        ]}
        agentsByEndpoint={{}}
        podiumSettings={null}
        onClose={vi.fn()}
        onRefresh={onRefresh}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Slow Box" }));
    expect(onRefresh).toHaveBeenCalledWith("slow1234");

    // Switch back to Local before Slow Box's probe rejects
    fireEvent.click(screen.getByRole("tab", { name: "Local" }));
    rejectRemote(new Error("Slow Box timed out"));
    await Promise.resolve();

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps #root inert across Doctor -> RemoteApprovalModal handoff and clears it on final close", async () => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    try {
      const { RemoteApprovalModal } = await import("./RemoteApprovalModal");
      const settings = makeSettings("not_installed");
      const { rerender } = render(
        <>
          <DoctorModal
            open={true}
            agents={[makeAgent({ id: "claude", displayName: "Claude Code" })]}
            podiumSettings={settings}
            onClose={vi.fn()}
            onRefresh={vi.fn().mockResolvedValue(undefined)}
            onOpenRemoteApprovalModal={vi.fn()}
          />
          <RemoteApprovalModal
            open={false}
            settings={settings}
            onClose={vi.fn()}
            onInstallHook={vi.fn().mockResolvedValue(undefined)}
            onUninstallHook={vi.fn().mockResolvedValue(undefined)}
            onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
          />
        </>,
      );
      expect((root as HTMLElement & { inert?: boolean }).inert).toBe(true);

      // Overlap both modals open during handoff, then close Doctor first.
      rerender(
        <>
          <DoctorModal
            open={true}
            agents={[makeAgent({ id: "claude", displayName: "Claude Code" })]}
            podiumSettings={settings}
            onClose={vi.fn()}
            onRefresh={vi.fn().mockResolvedValue(undefined)}
            onOpenRemoteApprovalModal={vi.fn()}
          />
          <RemoteApprovalModal
            open={true}
            settings={settings}
            onClose={vi.fn()}
            onInstallHook={vi.fn().mockResolvedValue(undefined)}
            onUninstallHook={vi.fn().mockResolvedValue(undefined)}
            onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
          />
        </>,
      );
      expect((root as HTMLElement & { inert?: boolean }).inert).toBe(true);

      rerender(
        <>
          <DoctorModal
            open={false}
            agents={[makeAgent({ id: "claude", displayName: "Claude Code" })]}
            podiumSettings={settings}
            onClose={vi.fn()}
            onRefresh={vi.fn().mockResolvedValue(undefined)}
            onOpenRemoteApprovalModal={vi.fn()}
          />
          <RemoteApprovalModal
            open={true}
            settings={settings}
            onClose={vi.fn()}
            onInstallHook={vi.fn().mockResolvedValue(undefined)}
            onUninstallHook={vi.fn().mockResolvedValue(undefined)}
            onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
          />
        </>,
      );
      expect((root as HTMLElement & { inert?: boolean }).inert).toBe(true);

      // Closing the second modal must restore #root.inert to false.
      rerender(
        <>
          <DoctorModal
            open={false}
            agents={[makeAgent({ id: "claude", displayName: "Claude Code" })]}
            podiumSettings={settings}
            onClose={vi.fn()}
            onRefresh={vi.fn().mockResolvedValue(undefined)}
            onOpenRemoteApprovalModal={vi.fn()}
          />
          <RemoteApprovalModal
            open={false}
            settings={settings}
            onClose={vi.fn()}
            onInstallHook={vi.fn().mockResolvedValue(undefined)}
            onUninstallHook={vi.fn().mockResolvedValue(undefined)}
            onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
          />
        </>,
      );
      expect((root as HTMLElement & { inert?: boolean }).inert).toBe(false);
    } finally {
      root.remove();
    }
  });

  it("supports remote Copilot connector actions and upgrade notice on remote tabs, plus Fleet Away Mode hook confirmation in RemoteApprovalModal", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (
          url.includes("/api/v1/podium/settings?endpointId=peer1") ||
          url.includes("/api/v1/podium/settings?endpointId=peer2")
        ) {
          return new Response(JSON.stringify(makeSettings("not_installed")), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/api/v1/podium/copilot-extension/install")) {
          return new Response(
            JSON.stringify({ status: "installed", connected: 1 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/api/v1/podium/fleet/away-mode")) {
          return new Response(
            JSON.stringify({
              awayMode: true,
              results: [
                {
                  endpointId: "local",
                  name: "Primary",
                  ok: true,
                  settings: {
                    ...makeSettings("installed"),
                    awayMode: true,
                    awayModeEffective: true,
                  },
                },
                {
                  endpointId: "peer1",
                  name: "Peer One",
                  ok: true,
                  hookInstalled: true,
                  settings: {
                    ...makeSettings("installed"),
                    awayMode: true,
                    awayModeEffective: true,
                    peerResponderActive: true,
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ message: "Not found" }), {
          status: 404,
        });
      });
    const origConfirm = window.confirm;
    window.confirm = vi.fn().mockReturnValue(true);

    try {
      const localNode = {
        nodeId: "local-node-1",
        hostname: "primary-box",
        version: "3.3.0",
        platform: "linux",
        pathSeparator: "/" as const,
        protocolVersion: 1,
        authRequired: true,
        features: ["peer_responder", "remote_copilot_connector"],
      };
      const modernPeer = {
        id: "peer1",
        name: "Peer One",
        baseUrl: "https://peer1.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-1",
        features: ["peer_responder", "remote_copilot_connector"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };
      const legacyPeer = {
        id: "peer2",
        name: "Legacy Peer",
        baseUrl: "https://peer2.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-2",
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };
      const copilotAbsent = makeAgent({
        id: "copilot",
        displayName: "GitHub Copilot",
        connector: { status: "absent", connected: 0 },
      });
      const onRefresh = vi.fn().mockResolvedValue(undefined);
      const { unmount } = render(
        <DoctorModal
          open
          agents={[copilotAbsent]}
          localNode={localNode}
          endpoints={[modernPeer, legacyPeer]}
          agentsByEndpoint={{
            peer1: [copilotAbsent],
            peer2: [copilotAbsent],
          }}
          podiumSettings={makeSettings("installed")}
          onClose={vi.fn()}
          onRefresh={onRefresh}
          onOpenRemoteApprovalModal={vi.fn()}
        />,
      );

      // Modern peer tab allows remote Install of Copilot connector with ownerNodeId.
      fireEvent.click(screen.getByRole("tab", { name: "Peer One" }));
      const installBtn = await screen.findByRole("button", { name: "Install" });
      fireEvent.click(installBtn);
      await waitFor(() => {
        expect(onRefresh).toHaveBeenCalledWith("peer1");
      });
      const connectorCall = fetchSpy.mock.calls.find(([u]) =>
        String(u).includes("/api/v1/podium/copilot-extension/install"),
      );
      expect(connectorCall).toBeTruthy();
      expect(JSON.parse(String(connectorCall?.[1]?.body))).toEqual({
        endpointId: "peer1",
        ownerNodeId: "peer-node-1",
      });

      // Legacy peer without `remote_copilot_connector` feature shows upgrade hint instead of Install.
      fireEvent.click(screen.getByRole("tab", { name: "Legacy Peer" }));
      expect(
        screen.getByText(
          /Update Agent Maestro on Legacy Peer to manage Copilot connector remotely/i,
        ),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
      unmount();

      // RemoteApprovalModal Fleet Away Mode shows target-pinned hook install confirmation,
      // separates Local-only switch from Fleet Away Mode, and styles hookNeedsInstall as amber warning.
      const onLocalToggle = vi.fn().mockResolvedValue(undefined);
      const { unmount: unmountModal } = render(
        <RemoteApprovalModal
          open
          settings={makeSettings("installed")}
          localNode={localNode}
          endpoints={[modernPeer, legacyPeer]}
          onClose={vi.fn()}
          onInstallHook={vi.fn().mockResolvedValue(undefined)}
          onUninstallHook={vi.fn().mockResolvedValue(undefined)}
          onToggleAwayMode={onLocalToggle}
          onLocalSettingsUpdated={vi.fn()}
        />,
      );
      await waitFor(() => {
        expect(
          fetchSpy.mock.calls.some(([u]) =>
            String(u).includes("/api/v1/podium/settings?endpointId=peer1"),
          ),
        ).toBe(true);
      });

      // Local tab switch calls only the single-host callback, NOT fleet/away-mode.
      const fleetCallsBeforeLocal = fetchSpy.mock.calls.filter(([u]) =>
        String(u).includes("/api/v1/podium/fleet/away-mode"),
      ).length;
      fireEvent.click(screen.getByRole("switch"));
      await waitFor(() => {
        expect(onLocalToggle).toHaveBeenCalledWith(true);
      });
      expect(
        fetchSpy.mock.calls.filter(([u]) =>
          String(u).includes("/api/v1/podium/fleet/away-mode"),
        ).length,
      ).toBe(fleetCallsBeforeLocal);

      // Legacy peer tab hides remote hook install button even when its settings loaded as not_installed.
      await waitFor(() => {
        expect(
          fetchSpy.mock.calls.some(([u]) =>
            String(u).includes("/api/v1/podium/settings?endpointId=peer2"),
          ),
        ).toBe(true);
      });
      fireEvent.click(screen.getByRole("tab", { name: "Legacy Peer" }));
      expect(screen.getByText("Not configured")).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: /Enable Remote Approvals/i }),
      ).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: "Local" }));

      fireEvent.click(screen.getByTestId("fleet-away-on-button"));
      await screen.findByTestId("fleet-hook-confirm-panel");
      fireEvent.click(screen.getByTestId("fleet-confirm-hook-install-button"));
      await screen.findByTestId("fleet-away-results");
      const fleetCall = fetchSpy.mock.calls.find(([u]) =>
        String(u).includes("/api/v1/podium/fleet/away-mode"),
      );
      expect(JSON.parse(String(fleetCall?.[1]?.body))).toEqual({
        awayMode: true,
        hookInstallTargets: [
          { endpointId: "peer1", ownerNodeId: "peer-node-1" },
        ],
      });

      // Remove Hooks (All Online) requires explicit confirmation showing pinned targets before firing.
      fireEvent.click(screen.getByTestId("fleet-remove-hooks-button"));
      await screen.findByTestId("fleet-remove-confirm-panel");
      unmountModal();

      // initialFleetResults with hookNeedsInstall renders warning tone, not green success.
      render(
        <RemoteApprovalModal
          open
          settings={makeSettings("installed")}
          localNode={localNode}
          endpoints={[modernPeer]}
          initialFleetResults={[
            {
              endpointId: "peer1",
              name: "Peer One",
              ok: true,
              hookNeedsInstall: true,
              message:
                'Away Mode is ON on "Peer One", but its Claude hook still needs installation.',
            },
          ]}
          onClose={vi.fn()}
          onInstallHook={vi.fn().mockResolvedValue(undefined)}
          onUninstallHook={vi.fn().mockResolvedValue(undefined)}
          onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      const resultRow = screen
        .getByTestId("fleet-away-results")
        .querySelector("li");
      expect(resultRow?.getAttribute("data-fleet-result-tone")).toBe("warning");
      expect(resultRow?.textContent).toMatch(
        /Claude hook still needs installation/i,
      );
    } finally {
      window.confirm = origConfirm;
      fetchSpy.mockRestore();
    }
  });

  it("clears loadingPeers when Turn Away OFF invalidates an in-flight peer settings GET", async () => {
    let resolveDeferredGet: ((res: Response) => void) | undefined;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input) => {
        const url = String(input);
        if (url.includes("/api/v1/podium/settings?endpointId=peer1")) {
          return new Promise<Response>((resolve) => {
            resolveDeferredGet = resolve;
          });
        }
        if (url.includes("/api/v1/podium/fleet/away-mode")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                awayMode: false,
                results: [
                  {
                    endpointId: "local",
                    name: "Primary",
                    ok: true,
                    settings: makeSettings("installed"),
                  },
                  {
                    endpointId: "peer1",
                    name: "Peer One",
                    ok: true,
                    settings: makeSettings("installed"),
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Not found" }), {
            status: 404,
          }),
        );
      });

    try {
      const localNode = {
        nodeId: "local-node-1",
        hostname: "primary-box",
        version: "3.3.0",
        platform: "linux",
        pathSeparator: "/" as const,
        protocolVersion: 1,
        authRequired: true,
        features: ["peer_responder", "remote_copilot_connector"],
      };
      const modernPeer = {
        id: "peer1",
        name: "Peer One",
        baseUrl: "https://peer1.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-1",
        features: ["peer_responder", "remote_copilot_connector"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };

      render(
        <RemoteApprovalModal
          open
          settings={makeSettings("installed")}
          localNode={localNode}
          endpoints={[modernPeer]}
          onClose={vi.fn()}
          onInstallHook={vi.fn().mockResolvedValue(undefined)}
          onUninstallHook={vi.fn().mockResolvedValue(undefined)}
          onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
          onLocalSettingsUpdated={vi.fn()}
        />,
      );

      // While peer GET is still pending, ON/Refresh/Remove are disabled, OFF is clickable.
      await waitFor(() => {
        expect(resolveDeferredGet).toBeTruthy();
      });
      expect(
        (screen.getByTestId("fleet-away-on-button") as HTMLButtonElement)
          .disabled,
      ).toBe(true);

      fireEvent.click(screen.getByTestId("fleet-away-off-button"));
      await screen.findByTestId("fleet-away-results");

      // Resolve the superseded GET afterwards; controls must remain enabled.
      resolveDeferredGet?.(
        new Response(JSON.stringify(makeSettings("not_installed")), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await waitFor(() => {
        expect(
          (screen.getByTestId("fleet-away-on-button") as HTMLButtonElement)
            .disabled,
        ).toBe(false);
        expect(
          (
            screen.getByRole("button", {
              name: "Refresh fleet status",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
        expect(
          (screen.getByTestId("fleet-remove-hooks-button") as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("turns Away Mode OFF on hosts without hooks and reports skipped keyless peers during Remove Hooks (All Online)", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes("/api/v1/podium/settings?endpointId=peer1")) {
          return new Response(
            JSON.stringify({
              ...makeSettings("not_installed"),
              awayMode: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/api/v1/podium/settings?endpointId=peerKeyless")) {
          return new Response(
            JSON.stringify({ ...makeSettings("installed"), awayMode: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/api/v1/podium/settings") && init?.method === "PUT") {
          return new Response(
            JSON.stringify({
              ...makeSettings("not_installed"),
              awayMode: false,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ message: "Not found" }), {
          status: 404,
        });
      });

    try {
      const localNode = {
        nodeId: "local-node-1",
        hostname: "primary-box",
        version: "3.3.0",
        platform: "linux",
        pathSeparator: "/" as const,
        protocolVersion: 1,
        authRequired: true,
        features: ["peer_responder", "remote_copilot_connector"],
      };
      const peerNoHook = {
        id: "peer1",
        name: "Peer NoHook",
        baseUrl: "https://peer1.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-1",
        features: ["peer_responder"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };
      const peerKeyless = {
        id: "peerKeyless",
        name: "Keyless Peer",
        baseUrl: "http://192.168.1.20:23333",
        enabled: true,
        hasApiKey: false,
        status: "connected" as const,
        nodeId: "peer-node-keyless",
        features: ["peer_responder"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };
      const onToggleAwayMode = vi.fn().mockResolvedValue(undefined);
      render(
        <RemoteApprovalModal
          open
          settings={{ ...makeSettings("not_installed"), awayMode: true }}
          localNode={localNode}
          endpoints={[peerNoHook, peerKeyless]}
          onClose={vi.fn()}
          onInstallHook={vi.fn().mockResolvedValue(undefined)}
          onUninstallHook={vi.fn().mockResolvedValue(undefined)}
          onToggleAwayMode={onToggleAwayMode}
        />,
      );

      await waitFor(() => {
        expect(
          (screen.getByTestId("fleet-remove-hooks-button") as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });

      fireEvent.click(screen.getByTestId("fleet-remove-hooks-button"));
      await screen.findByTestId("fleet-remove-confirm-panel");
      fireEvent.click(screen.getByTestId("fleet-confirm-remove-hooks-button"));
      const resultsEl = await screen.findByTestId("fleet-away-results");

      expect(onToggleAwayMode).toHaveBeenCalledWith(false);
      const peerPut = fetchSpy.mock.calls.find(
        ([u, init]) =>
          String(u).includes("/api/v1/podium/settings") &&
          init?.method === "PUT",
      );
      expect(peerPut).toBeTruthy();
      expect(JSON.parse(String(peerPut?.[1]?.body))).toEqual({
        awayMode: false,
        endpointId: "peer1",
        ownerNodeId: "peer-node-1",
      });
      expect(resultsEl.textContent).toMatch(
        /primary-box.*Away Mode turned OFF/i,
      );
      expect(resultsEl.textContent).toMatch(
        /Peer NoHook.*Away Mode turned OFF/i,
      );
      expect(resultsEl.textContent).toMatch(
        /Keyless Peer.*no Admin API Key is saved/i,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("reloads peer settings when a sole peer disconnects and reconnects, including across an in-flight mutation", async () => {
    let settingsGetCount = 0;
    let resolveFleetOff: ((res: Response) => void) | undefined;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input) => {
        const url = String(input);
        if (url.includes("/api/v1/podium/settings?endpointId=peer1")) {
          settingsGetCount += 1;
          return Promise.resolve(
            new Response(JSON.stringify(makeSettings("installed")), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        if (url.includes("/api/v1/podium/fleet/away-mode")) {
          return new Promise<Response>((resolve) => {
            resolveFleetOff = resolve;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Not found" }), {
            status: 404,
          }),
        );
      });

    try {
      const localNode = {
        nodeId: "local-node-1",
        hostname: "primary-box",
        version: "3.3.0",
        platform: "linux",
        pathSeparator: "/" as const,
        protocolVersion: 1,
        authRequired: true,
        features: ["peer_responder", "remote_copilot_connector"],
      };
      const connectedPeer = {
        id: "peer1",
        name: "Peer One",
        baseUrl: "https://peer1.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-1",
        features: ["peer_responder"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };
      const offlinePeer = { ...connectedPeer, status: "unreachable" as const };

      const baseProps = {
        open: true,
        settings: makeSettings("installed"),
        localNode,
        onClose: vi.fn(),
        onInstallHook: vi.fn().mockResolvedValue(undefined),
        onUninstallHook: vi.fn().mockResolvedValue(undefined),
        onToggleAwayMode: vi.fn().mockResolvedValue(undefined),
        onLocalSettingsUpdated: vi.fn(),
      };

      const { rerender } = render(
        <RemoteApprovalModal {...baseProps} endpoints={[connectedPeer]} />,
      );
      await waitFor(() => {
        expect(settingsGetCount).toBe(1);
      });

      // 1) Idle disconnect -> reconnect must trigger a fresh settings GET.
      rerender(
        <RemoteApprovalModal {...baseProps} endpoints={[offlinePeer]} />,
      );
      rerender(
        <RemoteApprovalModal {...baseProps} endpoints={[connectedPeer]} />,
      );
      await waitFor(() => {
        expect(settingsGetCount).toBe(2);
      });

      // 2) Disconnect -> reconnect while a fleet mutation is in flight must defer
      //    the GET until the mutation finishes, then reload cleanly.
      fireEvent.click(screen.getByTestId("fleet-away-off-button"));
      await waitFor(() => {
        expect(resolveFleetOff).toBeTruthy();
      });
      rerender(
        <RemoteApprovalModal {...baseProps} endpoints={[offlinePeer]} />,
      );
      rerender(
        <RemoteApprovalModal {...baseProps} endpoints={[connectedPeer]} />,
      );
      expect(settingsGetCount).toBe(2);

      resolveFleetOff?.(
        new Response(
          JSON.stringify({
            awayMode: false,
            results: [
              {
                endpointId: "local",
                name: "Primary",
                ok: true,
                settings: makeSettings("installed"),
              },
              {
                endpointId: "peer1",
                name: "Peer One",
                ok: true,
                settings: makeSettings("installed"),
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await waitFor(() => {
        expect(settingsGetCount).toBe(3);
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("pins Remove Hooks targets at confirmation open, skips peers whose identity changes, renders Away switch when Away Mode is ON without a hook, and does not restart Doctor remote agent scan when settings complete first", async () => {
    let resolveAgents: (() => void) | undefined;
    const onRefresh = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAgents = resolve;
        }),
    );
    const uninstallCalls: Array<Record<string, unknown>> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes("/api/v1/podium/settings?endpointId=peer1")) {
          return new Response(
            JSON.stringify({ ...makeSettings("installed"), awayMode: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes("/api/v1/podium/settings?endpointId=peer2")) {
          return new Response(
            JSON.stringify({
              ...makeSettings("not_installed"),
              awayMode: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (
          url.includes("/api/v1/podium/hooks/claude") &&
          init?.method === "DELETE"
        ) {
          uninstallCalls.push({ url });
          return new Response(JSON.stringify(makeSettings("not_installed")), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ message: "Not found" }), {
          status: 404,
        });
      });

    try {
      const localNode = {
        nodeId: "local-node-1",
        hostname: "primary-box",
        version: "3.3.0",
        platform: "linux",
        pathSeparator: "/" as const,
        protocolVersion: 1,
        authRequired: true,
        features: ["peer_responder", "remote_copilot_connector"],
      };
      const peer1 = {
        id: "peer1",
        name: "Peer One",
        baseUrl: "https://peer1.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-1",
        features: ["peer_responder"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };
      const peer2 = {
        id: "peer2",
        name: "Peer Two",
        baseUrl: "https://peer2.devtunnels.ms",
        enabled: true,
        hasApiKey: true,
        status: "connected" as const,
        nodeId: "peer-node-2",
        features: ["peer_responder"],
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      };

      // 1) DoctorModal: fast settings GET completing before slow remote agents scan
      //    must NOT re-invoke onRefresh("peer1").
      const { unmount: unmountDoctor } = render(
        <DoctorModal
          open
          agents={[]}
          localNode={localNode}
          endpoints={[peer1]}
          agentsByEndpoint={{}}
          podiumSettings={makeSettings("installed")}
          onClose={vi.fn()}
          onRefresh={onRefresh}
          onOpenRemoteApprovalModal={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByRole("tab", { name: "Peer One" }));
      await waitFor(() => {
        expect(
          fetchSpy.mock.calls.some(([u]) =>
            String(u).includes("/api/v1/podium/settings?endpointId=peer1"),
          ),
        ).toBe(true);
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(onRefresh).toHaveBeenCalledTimes(1);
      resolveAgents?.();
      unmountDoctor();

      // 2) RemoteApprovalModal:
      //    a) Peer Two has not_installed + awayMode: true -> Away switch is visible to turn OFF!
      //    b) Remove Hooks pins snapshot at confirmation open; if peer1 changes identity and
      //       peer2 comes online AFTER confirmation opened, peer1 is skipped (identity changed)
      //       and peer2 is NOT touched without confirmation.
      const baseProps = {
        open: true,
        settings: { ...makeSettings("not_installed"), awayMode: false },
        localNode,
        onClose: vi.fn(),
        onInstallHook: vi.fn().mockResolvedValue(undefined),
        onUninstallHook: vi.fn().mockResolvedValue(undefined),
        onToggleAwayMode: vi.fn().mockResolvedValue(undefined),
        onLocalSettingsUpdated: vi.fn(),
      };
      const { rerender } = render(
        <RemoteApprovalModal
          {...baseProps}
          endpoints={[peer1, { ...peer2, status: "unreachable" as const }]}
        />,
      );
      await waitFor(() => {
        expect(
          (screen.getByTestId("fleet-remove-hooks-button") as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });
      fireEvent.click(screen.getByTestId("fleet-remove-hooks-button"));
      const confirmPanel = await screen.findByTestId(
        "fleet-remove-confirm-panel",
      );
      expect(confirmPanel.textContent).toMatch(/Peer One/);
      expect(confirmPanel.textContent).not.toMatch(/Peer Two/);

      // While confirmation panel is open: peer1 changes identity AND peer2 reconnects!
      rerender(
        <RemoteApprovalModal
          {...baseProps}
          endpoints={[{ ...peer1, nodeId: "peer-node-1-replaced" }, peer2]}
        />,
      );
      fireEvent.click(screen.getByTestId("fleet-confirm-remove-hooks-button"));
      const resultsEl = await screen.findByTestId("fleet-away-results");
      expect(uninstallCalls).toHaveLength(0);
      expect(resultsEl.textContent).toMatch(
        /Peer One.*identity changed after confirmation/i,
      );

      // Select Peer Two (not_installed + awayMode: true): Away switch MUST be rendered.
      await waitFor(() => {
        expect(
          fetchSpy.mock.calls.some(([u]) =>
            String(u).includes("/api/v1/podium/settings?endpointId=peer2"),
          ),
        ).toBe(true);
      });
      fireEvent.click(screen.getByRole("tab", { name: "Peer Two" }));
      const peer2Switch = await screen.findByRole("switch");
      expect(peer2Switch.getAttribute("aria-checked")).toBe("true");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
