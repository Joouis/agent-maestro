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
});
