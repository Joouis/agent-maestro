import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api";
import type { PodiumSettings, UnifiedSession } from "../types";
import { Composer } from "./Composer";

afterEach(() => {
  cleanup();
});

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id: "claude:sess-1",
    agentId: "claude",
    nativeId: "sess-1",
    title: "Test Session",
    cwd: "/workspace/repo",
    source: "cli",
    controlMode: "managed",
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
  hookState: PodiumSettings["claudeHook"]["state"] = "not_installed",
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
      settingsPath: "/home/user/.claude/settings.json",
      expectedUrl: "http://127.0.0.1:23333/api/v1/hooks/claude/permission",
    },
  };
}

type ComposerProps = Parameters<typeof Composer>[0];

function buildComposerProps(
  session: UnifiedSession,
  overrides: Partial<ComposerProps> = {},
): ComposerProps {
  return {
    session,
    hasPendingInteractions: false,
    podiumSettings: makeSettings(),
    globalConnectionState: "connected",
    onRefreshSession: vi.fn().mockResolvedValue(session),
    onSendMessage: vi.fn().mockResolvedValue(undefined),
    onInterruptTurn: vi.fn().mockResolvedValue(undefined),
    onToggleAwayMode: vi.fn().mockResolvedValue(undefined),
    onOpenRemoteApprovalModal: vi.fn(),
    ...overrides,
  };
}

function renderComposer(
  session: UnifiedSession,
  overrides: Partial<ComposerProps> = {},
) {
  const props = buildComposerProps(session, overrides);
  const result = render(<Composer {...props} />);
  return {
    ...result,
    props,
    rerenderWith(
      nextSession: UnifiedSession,
      nextOverrides: Partial<ComposerProps> = {},
    ) {
      result.rerender(
        <Composer
          {...buildComposerProps(nextSession, {
            ...props,
            ...nextOverrides,
            session: nextSession,
          })}
        />,
      );
    },
  };
}

describe("Composer", () => {
  it.each(["claude", "copilot", "antigravity"] as const)(
    "keeps %s input locked with fresh lockReason on Retry, then unlocks and clears notice once external lock releases",
    async (agentId) => {
      const busySession = makeSession({
        id: `${agentId}:s1`,
        agentId,
        lockState: "busy",
        lockReason: `Initial ${agentId} lock`,
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: false,
          steerTurn: false,
          approveInteraction: false,
          interruptTurn: false,
          forkSession: false,
          renameSession: true,
          configureSession: false,
          createSession: false,
        },
      });
      const freshStillBusy = makeSession({
        ...busySession,
        lockReason: `Still held by external ${agentId} terminal`,
      });
      const unlockedSession = makeSession({
        ...busySession,
        lockState: "available",
        lockReason: undefined,
        capabilities: {
          ...busySession.capabilities,
          sendMessage: true,
        },
      });

      const onRefreshSession = vi.fn().mockResolvedValue(freshStillBusy);
      const { rerenderWith } = renderComposer(busySession, {
        onRefreshSession,
      });
      const textarea = screen.getByLabelText(
        "Message input",
      ) as HTMLTextAreaElement;
      expect(textarea.disabled).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));

      await waitFor(() => {
        expect(onRefreshSession).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("status").textContent).toContain(
          `Still held by external ${agentId} terminal`,
        );
      });
      expect(textarea.disabled).toBe(true);

      // External client exits and session updates via SSE -> stale lock notice clears and input unlocks
      // without needing another Retry click.
      rerenderWith(unlockedSession);

      await waitFor(() => {
        expect(screen.queryByRole("status")).toBeNull();
        expect(textarea.disabled).toBe(false);
      });
    },
  );

  it("optimistically unlocks Codex after refresh reports still busy, and re-locks preserving draft on 409 conflict", async () => {
    const busyCodex = makeSession({
      id: "codex:s1",
      agentId: "codex",
      lockState: "busy",
      lockReason: "Open in another Codex window",
      capabilities: {
        discoverSessions: true,
        liveTail: true,
        sendMessage: false,
        steerTurn: false,
        approveInteraction: false,
        interruptTurn: false,
        forkSession: false,
        renameSession: true,
        configureSession: false,
        createSession: false,
      },
    });

    const onRefreshSession = vi.fn().mockResolvedValue(busyCodex);
    const onSendMessage = vi
      .fn()
      .mockRejectedValue(new ApiError(409, "Session is still busy"));

    renderComposer(busyCodex, { onRefreshSession, onSendMessage });
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(onRefreshSession).toHaveBeenCalledTimes(1);
      expect(textarea.disabled).toBe(false);
    });

    fireEvent.change(textarea, { target: { value: "Continue working" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Session is still busy",
      );
    });
    expect(textarea.value).toBe("Continue working");
    expect(textarea.disabled).toBe(true);
  });

  it("shows Running... placeholder and Stop button (without Send) when non-steerable session is running", () => {
    const runningSession = makeSession({
      agentId: "antigravity",
      status: "running",
      capabilities: {
        discoverSessions: true,
        liveTail: true,
        sendMessage: true,
        steerTurn: false,
        approveInteraction: true,
        interruptTurn: true,
        forkSession: false,
        renameSession: true,
        configureSession: false,
        createSession: false,
      },
    });

    renderComposer(runningSession);
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("Running...");
    expect(textarea.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  });

  it("shows both Stop and Steer buttons when steerable Codex session is running", () => {
    const runningCodex = makeSession({
      id: "codex:run",
      agentId: "codex",
      status: "running",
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

    renderComposer(runningCodex);
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Steer turn" })).toBeTruthy();
  });

  it("sends trimmed text on Ctrl+Enter and clears the draft", async () => {
    const session = makeSession();
    const { props } = renderComposer(session);

    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "  Run tests  " } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(props.onSendMessage).toHaveBeenCalledWith("Run tests", "auto");
      expect(textarea.value).toBe("");
    });
  });

  it("gates Claude remote approval hint banner on agentId, busy lockState, pendingInteractions, and hook state", () => {
    const busyClaude = makeSession({
      agentId: "claude",
      lockState: "busy",
    });
    const { props, rerenderWith } = renderComposer(busyClaude, {
      podiumSettings: makeSettings("not_installed"),
    });

    // Busy Claude + not_installed -> shows Enable remote approvals trigger.
    const enableBtn = screen.getByRole("button", {
      name: "Enable remote approvals",
    });
    fireEvent.click(enableBtn);
    expect(props.onOpenRemoteApprovalModal).toHaveBeenCalledTimes(1);

    // Busy Claude + installed (Away Off) -> shows Turn on Away Mode, hides Enable button.
    rerenderWith(busyClaude, {
      podiumSettings: makeSettings("installed", false),
    });
    expect(
      screen.queryByRole("button", { name: "Enable remote approvals" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Turn on Away Mode" }),
    ).toBeTruthy();

    // Busy Claude + pending interaction -> hides both banner and Retry button.
    rerenderWith(busyClaude, {
      hasPendingInteractions: true,
      podiumSettings: makeSettings("not_installed"),
    });
    expect(
      screen.queryByRole("button", { name: "Enable remote approvals" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    // Unlocked Claude -> hides banner.
    rerenderWith(makeSession({ agentId: "claude", lockState: "available" }), {
      hasPendingInteractions: false,
      podiumSettings: makeSettings("not_installed"),
    });
    expect(
      screen.queryByRole("button", { name: "Enable remote approvals" }),
    ).toBeNull();

    // Busy Copilot -> hides banner.
    rerenderWith(makeSession({ agentId: "copilot", lockState: "busy" }), {
      hasPendingInteractions: false,
      podiumSettings: makeSettings("not_installed"),
    });
    expect(
      screen.queryByRole("button", { name: "Enable remote approvals" }),
    ).toBeNull();
  });

  it("does not schedule a focus timer when an in-flight Retry resolves after unmount", async () => {
    vi.useFakeTimers();
    try {
      const busySession = makeSession({
        id: "claude:unmount",
        agentId: "claude",
        lockState: "busy",
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: false,
          steerTurn: false,
          approveInteraction: false,
          interruptTurn: false,
          forkSession: false,
          renameSession: true,
          configureSession: false,
          createSession: false,
        },
      });
      const unlockedSession = makeSession({
        ...busySession,
        lockState: "available",
        capabilities: {
          ...busySession.capabilities,
          sendMessage: true,
        },
      });

      let resolveRefresh!: (value: UnifiedSession | undefined) => void;
      const onRefreshSession = vi.fn(
        () =>
          new Promise<UnifiedSession | undefined>((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      const setTimeoutSpy = vi.spyOn(window, "setTimeout");

      const { unmount } = renderComposer(busySession, { onRefreshSession });
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(onRefreshSession).toHaveBeenCalledTimes(1);

      setTimeoutSpy.mockClear();
      unmount();

      resolveRefresh(unlockedSession);
      await vi.advanceTimersByTimeAsync(0);

      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("renders SessionConfigToolbar below the input box and disables switching while busy", () => {
    const busySession = makeSession({
      lockState: "busy",
      config: {
        model: "claude-opus-5-5",
        effort: "high",
        permissionMode: "default",
      },
    });

    renderComposer(busySession, {
      configOptions: {
        models: [{ value: "claude-opus-5-5", label: "Opus 5.5" }],
        efforts: [{ value: "high", label: "High" }],
        permissionModes: [{ value: "default", label: "Default" }],
        editable: { model: true, effort: true, permissionMode: true },
      },
      onUpdateSessionConfig: vi.fn().mockResolvedValue(busySession),
    });

    const toolbar = screen.getByTestId("session-config-toolbar");
    expect(toolbar).toBeTruthy();
    // Because the session is busy, selectors degrade to read-only pills.
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(toolbar.textContent).toContain("Opus 5.5");
  });

  it("disables SessionConfigToolbar while a turn is running and passes explicit sessionId when idle", async () => {
    const idleSession = makeSession({
      id: "codex:run-guard",
      agentId: "codex",
      status: "running",
      config: {
        model: "gpt-6.2-astra",
        effort: "high",
        permissionMode: "workspace-write",
      },
    });
    const options = {
      models: [
        { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
        { value: "gpt-6-mini", label: "GPT-6 Mini" },
      ],
      efforts: [{ value: "high", label: "High" }],
      permissionModes: [{ value: "workspace-write", label: "Workspace Write" }],
      editable: { model: true, effort: true, permissionMode: true },
    };
    const onUpdateSessionConfig = vi.fn().mockResolvedValue(idleSession);

    const { rerenderWith } = renderComposer(idleSession, {
      configOptions: options,
      onUpdateSessionConfig,
    });
    // Running session must disable triggers even if capabilities.configureSession is still true.
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();

    // Idle session enables trigger and forwards `(session.id, patch)`.
    rerenderWith({ ...idleSession, status: "idle" });
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-6 Mini/i }));
    await waitFor(() => {
      expect(onUpdateSessionConfig).toHaveBeenCalledWith("codex:run-guard", {
        model: "gpt-6-mini",
      });
    });

    // While a config update is in flight, both Send button and Ctrl+Enter are gated.
    let resolveConfig!: (value: UnifiedSession) => void;
    const pendingConfigUpdate = vi.fn(
      () =>
        new Promise<UnifiedSession>((resolve) => {
          resolveConfig = resolve;
        }),
    );
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    rerenderWith(
      { ...idleSession, status: "idle" },
      {
        onUpdateSessionConfig: pendingConfigUpdate,
        onSendMessage,
      },
    );
    const textarea = screen.getByLabelText("Message input");
    fireEvent.change(textarea, { target: { value: "Wait for mode switch" } });
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-6 Mini/i }));

    const sendBtn = screen.getByRole("button", {
      name: "Send message",
    }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSendMessage).not.toHaveBeenCalled();

    resolveConfig({ ...idleSession, status: "idle" });
    await waitFor(() => {
      expect(sendBtn.disabled).toBe(false);
    });
  });

  it("hydrates initialDraft, reports draft changes, and omits duplicate Fork button when busy", () => {
    const busySession = makeSession({
      id: "codex:busy-1",
      agentId: "codex",
      lockState: "busy",
      lockReason: "Open in another Codex window — live watch only",
      capabilities: {
        discoverSessions: true,
        liveTail: true,
        sendMessage: false,
        steerTurn: false,
        approveInteraction: false,
        interruptTurn: false,
        forkSession: true,
        renameSession: false,
        configureSession: false,
        createSession: false,
      },
    });

    const onDraftChange = vi.fn();
    const onConsumed = vi.fn();

    renderComposer(busySession, {
      initialDraft: "Carry this draft",
      onInitialDraftConsumed: onConsumed,
      onDraftChange,
    });

    expect(onConsumed).toHaveBeenCalledTimes(1);
    expect(onDraftChange).toHaveBeenCalledWith("Carry this draft");
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("Carry this draft");

    expect(screen.queryByTestId("busy-fork-button")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("renders a single-line compact read-only bar without an inert Send button when locked with no draft", () => {
    const busyAgy = makeSession({
      id: "antigravity:busy-1",
      agentId: "antigravity",
      lockState: "busy",
      lockReason: "Open in another Antigravity window — live watch only",
      capabilities: {
        discoverSessions: true,
        liveTail: true,
        sendMessage: false,
        steerTurn: false,
        approveInteraction: false,
        interruptTurn: false,
        forkSession: true,
        renameSession: false,
        configureSession: false,
        createSession: false,
      },
    });

    renderComposer(busyAgy);
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).toBe(
      "Open in another Antigravity window — live watch only",
    );
    expect(textarea.title).toBe(
      "Open in another Antigravity window — live watch only",
    );
    expect(textarea.className).toContain("whitespace-nowrap");
    expect(textarea.className).toContain("h-8");
    expect(textarea.style.height).toBe("");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();

    // Even when a locked session preserves a non-empty draft (e.g. after 409 conflict),
    // the inert Send button stays hidden while submission is unavailable.
    cleanup();
    renderComposer(busyAgy, { initialDraft: "Preserved draft" });
    expect(
      (screen.getByLabelText("Message input") as HTMLTextAreaElement).value,
    ).toBe("Preserved draft");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  });
});
describe("External client idle replies", () => {
  const session = makeSession({
    agentId: "copilot",
    controlMode: "discovered",
    lockState: "busy",
    externalReplyToken: "idle-token",
    capabilities: {
      ...makeSession().capabilities,
      replyToExternalSession: true,
      sendMessage: false,
    },
  });
  it("uses the explicit transport under a writer lock and never reuses an accepted offer", async () => {
    const { props } = renderComposer(session);
    const text = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: "run checks" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(props.onSendMessage).toHaveBeenCalledWith(
        "run checks",
        "externalReply",
        "idle-token",
      ),
    );
    await waitFor(() => expect(text.value).toBe(""));
    expect(text.disabled).toBe(true);
    expect(screen.getByText(/Submitted to the original/)).toBeTruthy();
  });
  it("never silently converts an external draft into ordinary Send on disconnect", async () => {
    const { props, rerenderWith } = renderComposer(session);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "not a managed send" } });
    rerenderWith(
      makeSession({ agentId: "copilot", controlMode: "discovered" }),
      { globalConnectionState: "reconnecting" },
    );
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(props.onSendMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("not a managed send");
    expect(screen.getByText(/Session changed/)).toBeTruthy();
    rerenderWith({ ...session, externalReplyToken: "next-token" });
    fireEvent.click(screen.getByText("Use current session"));
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(props.onSendMessage).toHaveBeenCalledWith(
        "not a managed send",
        "externalReply",
        "next-token",
      ),
    );
  });
  it("keeps a draft typed before the probe bound to the attempted external reply", async () => {
    const ordinary = makeSession({
      agentId: "copilot",
      controlMode: "discovered",
    });
    const send = vi.fn().mockRejectedValue(new Error("Rejected"));
    const { rerenderWith } = renderComposer(ordinary, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "started early" } });
    rerenderWith(session);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await screen.findByText("Rejected");
    expect(send).toHaveBeenCalledWith(
      "started early",
      "externalReply",
      "idle-token",
    );
    rerenderWith(ordinary);
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(screen.getByText(/Session changed/)).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("retains uncertain text without replay and blocks while approval is pending", async () => {
    const send = vi.fn().mockRejectedValue(new Error("Delivery unconfirmed"));
    const { rerenderWith } = renderComposer(session, { onSendMessage: send });
    const text = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: "keep this draft" } });
    fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });
    await screen.findByText("Delivery unconfirmed");
    rerenderWith(session, { hasPendingInteractions: true });
    expect(text.disabled).toBe(true);
    expect(text.value).toBe("keep this draft");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
