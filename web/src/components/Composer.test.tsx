import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as api from "../api";
import { ApiError } from "../api";
import type { PodiumSettings, UnifiedSession } from "../types";
import { Composer } from "./Composer";
import { ReplyDrafts } from "./replyDrafts";
import {
  makeCapabilities,
  makePodiumSettings,
  makeReadOnlyCapabilities,
  makeTestSession,
} from "./testFixtures";

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return makeTestSession({
    id: "claude:sess-1",
    agentId: "claude",
    nativeId: "sess-1",
    title: "Test Session",
    cwd: "/workspace/repo",
    controlMode: "managed",
    ...overrides,
  });
}

function makeSettings(
  hookState: PodiumSettings["claudeHook"]["state"] = "not_installed",
  awayMode = false,
): PodiumSettings {
  return makePodiumSettings(hookState, awayMode);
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
  it.each([
    ["codex", "Codex"],
    ["claude", "Claude"],
    ["copilot", "Copilot"],
    ["antigravity", "Agy"],
  ] as const)("names %s when ready for a reply", (agentId, label) => {
    renderComposer(makeSession({ agentId }));
    expect(screen.getByRole("textbox")).toHaveProperty(
      "placeholder",
      `Work with ${label}`,
    );
  });

  it("keeps owner checks inside an empty input, keeps an existing draft editable, and reveals the banner after 4s or on Enter", () => {
    vi.useFakeTimers();
    try {
      const idle = makeSession();
      const { props, rerenderWith } = renderComposer(idle, {
        ownerReady: false,
      });
      const input = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(input.disabled).toBe(false);
      expect(input.placeholder).toBe("Checking the session…");
      expect(
        screen
          .getByText(/Checking the session before sending/)
          .classList.contains("sr-only"),
      ).toBe(true);
      rerenderWith(idle, { ownerReady: true });
      expect(input.placeholder).toBe("Work with Claude");
      input.focus();
      fireEvent.change(input, { target: { value: "keep my draft" } });
      rerenderWith(idle, { ownerReady: false });
      expect(input.value).toBe("keep my draft");
      expect(input.disabled).toBe(false);
      expect(document.activeElement).toBe(input);
      // Transient reconnects stay quiet until the 4s delay elapses, and the
      // disabled Send button still explains why dispatch is paused.
      const sendBtn = screen.getByRole("button", {
        name: "Send message",
      }) as HTMLButtonElement;
      expect(sendBtn.disabled).toBe(true);
      expect(sendBtn.title).toBe("Checking the session before sending…");
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      act(() => {
        vi.advanceTimersByTime(3_999);
      });
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(
        screen
          .getByText(/Checking the session before sending/)
          .classList.contains("sr-only"),
      ).toBe(false);

      // Recovery resets the delayed banner; pressing Enter during a new check
      // reveals it immediately without dispatching.
      rerenderWith(idle, { ownerReady: true });
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      rerenderWith(idle, { ownerReady: false });
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(props.onSendMessage).not.toHaveBeenCalled();
      expect(
        screen
          .getByText(/Checking the session before sending/)
          .classList.contains("sr-only"),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the placeholder blank until the session can accept a reply", () => {
    const idle = makeSession();
    const { rerenderWith } = renderComposer(idle);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    for (const status of [
      "waiting_approval",
      "waiting_question",
      "error",
    ] as const) {
      rerenderWith({ ...idle, status });
      expect(input.placeholder).toBe("");
    }
    rerenderWith(idle, { hasPendingInteractions: true });
    expect(input.placeholder).toBe("");
    rerenderWith(idle, { globalConnectionState: "offline" });
    expect(input.placeholder).toBe("");
    rerenderWith(idle);
    expect(input.placeholder).toBe("Work with Claude");
  });

  it.each(["claude", "copilot", "antigravity"] as const)(
    "keeps %s input locked with fresh lockReason on Retry, then unlocks and clears notice once external lock releases",
    async (agentId) => {
      const busySession = makeSession({
        id: `${agentId}:s1`,
        agentId,
        lockState: "busy",
        lockReason: `Initial ${agentId} lock`,
        capabilities: makeReadOnlyCapabilities({ renameSession: true }),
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
      capabilities: makeReadOnlyCapabilities({ renameSession: true }),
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

  it("keeps an Agy draft ready when Podium releases its idle process", async () => {
    const session = makeSession({
      id: "antigravity:idle",
      agentId: "antigravity",
      lockState: "available",
    });
    const { props, rerenderWith } = renderComposer(session);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "确认" } });
    rerenderWith({ ...session, controlMode: "discovered" });

    expect(input).toHaveProperty("value", "确认");
    expect(screen.queryByText(/Session changed/)).toBeNull();
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(props.onSendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
      "确认",
      "start",
    );
  });

  it("keeps a restored Agy draft blocked during reconnect and an external lock", () => {
    const session = makeSession({
      id: "antigravity:reconnect",
      agentId: "antigravity",
    });
    const replyDrafts = new ReplyDrafts();
    const first = renderComposer(session, { replyDrafts });
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "keep this" },
    });
    first.unmount();
    const released = { ...session, controlMode: "discovered" as const };
    const { props, rerenderWith } = renderComposer(released, {
      replyDrafts,
      streamConnected: false,
    });
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter" });
    rerenderWith(
      {
        ...released,
        lockState: "busy",
        capabilities: { ...session.capabilities, sendMessage: false },
      },
      { streamConnected: true },
    );
    expect(input).toHaveProperty("disabled", true);
    expect(props.onSendMessage).not.toHaveBeenCalled();
    rerenderWith(
      { ...released, lockState: "available" },
      { streamConnected: true },
    );
    expect(input).toHaveProperty("value", "keep this");
    expect(screen.getByRole("button", { name: "Send message" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(props.onSendMessage).not.toHaveBeenCalled();
  });

  it("keeps the duplicate warning for an uncertain Agy send after idle release", async () => {
    const session = makeSession({
      id: "antigravity:uncertain",
      agentId: "antigravity",
    });
    const send = vi.fn().mockRejectedValue(new TypeError("Connection lost"));
    const { rerenderWith } = renderComposer(session, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "continue" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText(/Delivery uncertain/);
    rerenderWith({ ...session, controlMode: "discovered" });
    expect(screen.getByRole("alert").textContent).toMatch(/may duplicate/);
    expect(screen.getByRole("button", { name: "Send again" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(screen.queryByText("Use current session")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledOnce();
  });

  it("leaves the placeholder blank and shows only Stop during a non-steerable turn", () => {
    const runningSession = makeSession({
      agentId: "antigravity",
      status: "running",
      capabilities: makeCapabilities({
        configureSession: false,
        createSession: false,
      }),
    });

    renderComposer(runningSession);
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe("");
    expect(textarea.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  });

  it("keeps the stalled timer across stream reconnects without conversation progress", async () => {
    vi.useFakeTimers();
    try {
      const session = makeSession({
        status: "running",
        capabilities: {
          ...makeSession().capabilities,
          interruptTurn: false,
          steerTurn: false,
        },
      });
      const { rerenderWith } = renderComposer(session, {
        onRefreshLiveSession: vi.fn(),
        lastEventSeq: 1,
      });
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      rerenderWith(session, {
        streamConnected: false,
        globalConnectionState: "reconnecting",
      });
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      rerenderWith(session);
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(
        screen.getByRole("button", { name: "Refresh session status" }),
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches one running Codex button between Stop and Steer as the draft changes", async () => {
    const { props } = renderComposer(
      makeSession({
        id: "codex:run",
        agentId: "codex",
        status: "running",
        activeTurnId: "a",
        capabilities: { ...makeSession().capabilities, steerTurn: true },
      }),
    );
    const input = screen.getByLabelText("Message input");
    const button = screen.getByRole("button", { name: "Stop turn" });
    const checkAction = (name: string) => {
      expect(
        screen.getAllByRole("button", {
          name: /^(Stop turn|Steer turn|Send message)$/,
        }),
      ).toHaveLength(1);
      expect(screen.getByRole("button", { name })).toBe(button);
    };
    const type = (value: string) =>
      fireEvent.change(input, { target: { value } });
    expect(input).toHaveProperty("disabled", false);
    expect(input).toHaveProperty("placeholder", "");
    checkAction("Stop turn");
    type("  \n ");
    checkAction("Stop turn");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onInterruptTurn).not.toHaveBeenCalled();
    type("adjust");
    checkAction("Steer turn");
    expect(button.title).toContain("(Enter) · New line (Shift+Enter)");
    type("");
    checkAction("Stop turn");
    type("adjust");
    fireEvent.click(button, { detail: 1 });
    expect(button).toHaveProperty("disabled", true);
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    checkAction("Stop turn");
    expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
      "adjust",
      "steer",
      undefined,
      "a",
    );
    fireEvent.click(button, { detail: 2 });
    expect(props.onInterruptTurn).not.toHaveBeenCalled();
    fireEvent.click(button, { detail: 1 });
    await waitFor(() => expect(props.onInterruptTurn).toHaveBeenCalledOnce());
  });

  it("binds to the first identified turn but waits for an explicit steer", async () => {
    const { props, rerenderWith } = renderComposer(
      makeSession({
        agentId: "codex",
        status: "running",
        capabilities: { ...makeSession().capabilities, steerTurn: true },
      }),
    );
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "adjust" } });
    expect(screen.queryByRole("button", { name: "Stop turn" })).toBeNull();
    expect(screen.getByRole("button", { name: "Steer turn" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(/Waiting for the active turn ID/)).toBeTruthy();
    expect(props.onSendMessage).not.toHaveBeenCalled();
    rerenderWith({ ...props.session, activeTurnId: "a" });
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(props.onSendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
        "adjust",
        "steer",
        undefined,
        "a",
      ),
    );
  });

  it("requires review when a saved steer now targets a different running turn", async () => {
    const session = makeSession({
      id: "codex:s1",
      agentId: "codex",
      status: "running",
      activeTurnId: "a",
      capabilities: { ...makeSession().capabilities, steerTurn: true },
    });
    const replyDrafts = new ReplyDrafts();
    const first = renderComposer(session, { replyDrafts });
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "adjust" },
    });
    first.unmount();
    const { props } = renderComposer(
      { ...session, activeTurnId: "b" },
      { replyDrafts },
    );
    const button = screen.getByRole("button", { name: "Steer turn" });
    fireEvent.click(button);
    expect(props.onSendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Use current session"));
    expect(props.onSendMessage).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() =>
      expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
        "adjust",
        "steer",
        undefined,
        "b",
      ),
    );
  });

  it("leaves Shift+Enter and input method confirmation to the editor", () => {
    const { props } = renderComposer(makeSession());
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "草稿" } });
    for (const options of [
      { shiftKey: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      expect(fireEvent.keyDown(input, { key: "Enter", ...options })).toBe(true);
    }
    expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(props.onSendMessage).not.toHaveBeenCalled();
    expect(input).toHaveProperty("value", "草稿");
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    "keeps plain Enter for touch newlines and submits with %j",
    async (modifiers) => {
      vi.spyOn(window, "matchMedia").mockImplementation(
        (query) =>
          ({ matches: query === "(pointer: coarse)" }) as MediaQueryList,
      );
      const { props } = renderComposer(makeSession());
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "first" } });
      for (const options of [
        {},
        { shiftKey: true },
        { repeat: true },
        { ...modifiers, isComposing: true },
      ]) {
        expect(fireEvent.keyDown(input, { key: "Enter", ...options })).toBe(
          true,
        );
      }
      expect(props.onSendMessage).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "Send message" }).title,
      ).toContain("New line (Enter)");
      fireEvent.change(input, { target: { value: "first\nsecond" } });
      expect(fireEvent.keyDown(input, { key: "Enter", ...modifiers })).toBe(
        false,
      );
      await waitFor(() =>
        expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
          "first\nsecond",
          "start",
        ),
      );
    },
  );

  it.each([{}, { ctrlKey: true }, { metaKey: true }])(
    "sends once on Enter with %j and clears the draft",
    async (modifiers) => {
      const session = makeSession();
      const { props } = renderComposer(session);

      const textarea = screen.getByLabelText(
        "Message input",
      ) as HTMLTextAreaElement;
      expect(textarea.placeholder).toBe("Work with Claude");
      expect(
        screen.getByRole("button", { name: "Send message" }).title,
      ).toContain("(Enter) · New line (Shift+Enter)");
      fireEvent.change(textarea, {
        target: { value: "  Run tests\nReport results  " },
      });
      expect(fireEvent.keyDown(textarea, { key: "Enter", ...modifiers })).toBe(
        false,
      );

      await waitFor(() => {
        expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
          "Run tests\nReport results",
          "start",
        );
        expect(textarea.value).toBe("");
      });
    },
  );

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
        capabilities: makeReadOnlyCapabilities({ renameSession: true }),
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
    const box = screen.getByTestId("composer-box");
    expect(box.contains(toolbar)).toBe(true);
    expect(box.contains(screen.getByLabelText("Message input"))).toBe(true);
    expect(toolbar.parentElement?.lastElementChild?.tagName).toBe("BUTTON");
    // Because the session is busy, selectors degrade to read-only pills.
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(toolbar.textContent).toContain("Opus 5.5");
  });

  it("keeps SessionConfigToolbar enabled while a configurable turn is running, disables when non-configurable or awaiting interaction, and gates Send/Queue while updating", async () => {
    const runningSession = makeSession({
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
    const onUpdateSessionConfig = vi.fn().mockResolvedValue(runningSession);

    const { rerenderWith } = renderComposer(runningSession, {
      configOptions: options,
      onUpdateSessionConfig,
    });
    // Running configurable session allows switching model/effort/mode for queued/next turns.
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-6 Mini/i }));
    await waitFor(() => {
      expect(onUpdateSessionConfig).toHaveBeenCalledWith("codex:run-guard", {
        model: "gpt-6-mini",
      });
    });

    // Running session with configureSession: false (e.g. external observed session) stays read-only.
    rerenderWith({
      ...runningSession,
      capabilities: {
        ...runningSession.capabilities,
        configureSession: false,
      },
    });
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();

    // Waiting approval/question disables triggers even if capabilities.configureSession were true
    // (including steerable Codex sessions with status === "waiting_question").
    rerenderWith({
      ...runningSession,
      status: "waiting_approval",
    });
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();

    rerenderWith({
      ...runningSession,
      status: "waiting_question",
      capabilities: {
        ...runningSession.capabilities,
        steerTurn: true,
        configureSession: true,
      },
    });
    expect(screen.queryByRole("button", { name: "Model" })).toBeNull();

    // Idle session enables trigger and forwards `(session.id, patch)`.
    onUpdateSessionConfig.mockClear();
    rerenderWith({ ...runningSession, status: "idle" });
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-6 Mini/i }));
    await waitFor(() => {
      expect(onUpdateSessionConfig).toHaveBeenCalledWith("codex:run-guard", {
        model: "gpt-6-mini",
      });
    });

    // While a config update is in flight, both Send button and Enter are gated.
    let resolveConfig!: (value: UnifiedSession) => void;
    const pendingConfigUpdate = vi.fn(
      () =>
        new Promise<UnifiedSession>((resolve) => {
          resolveConfig = resolve;
        }),
    );
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    rerenderWith(
      { ...runningSession, status: "idle" },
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
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSendMessage).not.toHaveBeenCalled();

    resolveConfig({ ...runningSession, status: "idle" });
    await waitFor(() => {
      expect(sendBtn.disabled).toBe(false);
    });

    // While a mid-turn config update is in flight on a running queue-capable session,
    // both Steer/Queue buttons and Enter are gated until the update finishes.
    let resolveRunningConfig!: (value: UnifiedSession) => void;
    const pendingRunningConfigUpdate = vi.fn(
      () =>
        new Promise<UnifiedSession>((resolve) => {
          resolveRunningConfig = resolve;
        }),
    );
    const onEnqueueMessage = vi.fn().mockResolvedValue(undefined);
    const claudeRunning = makeSession({
      id: "claude:run-queue-guard",
      agentId: "claude",
      status: "running",
      capabilities: makeCapabilities({
        queueMessage: true,
        renameSession: false,
      }),
      config: {
        model: "gpt-6.2-astra",
        effort: "high",
        permissionMode: "workspace-write",
      },
    });
    rerenderWith(claudeRunning, {
      onUpdateSessionConfig: pendingRunningConfigUpdate,
      onEnqueueMessage,
    });
    const queueTextarea = screen.getByLabelText("Message input");
    fireEvent.change(queueTextarea, { target: { value: "Queued after edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /GPT-6 Mini/i }));

    const queueBtn = screen.getByRole("button", {
      name: "Queue message",
    }) as HTMLButtonElement;
    expect(queueBtn.disabled).toBe(true);
    fireEvent.keyDown(queueTextarea, { key: "Enter" });
    expect(onEnqueueMessage).not.toHaveBeenCalled();

    resolveRunningConfig({
      ...claudeRunning,
      config: { ...claudeRunning.config, model: "gpt-6-mini" },
    });
    await waitFor(() => {
      expect(queueBtn.disabled).toBe(false);
    });
  });

  it("shows the lock once, moving it to the input after the draft is discarded", () => {
    const busySession = makeSession({
      id: "codex:busy-1",
      agentId: "codex",
      lockState: "busy",
      lockReason: "Open in another Codex window — live watch only",
      capabilities: makeReadOnlyCapabilities({ forkSession: true }),
    });

    const replyDrafts = new ReplyDrafts();
    replyDrafts.edit(busySession.id, "Carry this draft");
    const { container, props } = renderComposer(busySession, { replyDrafts });
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("Carry this draft");

    expect(screen.queryByTestId("busy-fork-button")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(container.querySelectorAll(".lucide-lock")).toHaveLength(1);
    expect(
      screen.getByRole("status").querySelector(".lucide-lock"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    expect(textarea.value).toBe("");
    expect(screen.queryByRole("status")).toBeNull();
    expect(
      screen.getByTestId("composer-box").querySelectorAll(".lucide-lock"),
    ).toHaveLength(1);
    expect(props.onSendMessage).not.toHaveBeenCalled();
  });

  it("keeps transcript age updates outside the live lock announcement", () => {
    const session = makeSession({
      id: "codex:quiet",
      agentId: "codex",
      controlMode: "discovered",
      lockState: "busy",
      externalReplyBlockedReason: "Codex may still be working.",
      externalReplyUpdateAge: "4m ago",
    });
    const { rerenderWith } = renderComposer(session);
    const status = screen.getByRole("status");
    const input = screen.getByLabelText("Message input");
    const notice = document.getElementById(
      input.getAttribute("aria-describedby")!,
    )!;
    expect(notice.textContent).toBe(
      "Codex may still be working (last update 4m ago).",
    );
    expect(status.textContent).toBe("Codex may still be working");
    expect(notice.closest('[role="status"]')).toBeNull();
    rerenderWith({ ...session, externalReplyUpdateAge: "5m ago" });
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Codex may still be working");
    expect(notice.textContent).toBe(
      "Codex may still be working (last update 5m ago).",
    );
    expect(input).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    rerenderWith({
      ...session,
      externalReplyUpdateAge: undefined,
      externalReplyBlockedReason: "Message queued.",
    });
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Message queued.");
    expect(notice.textContent).toBe("Message queued.");
    rerenderWith(session);
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Codex may still be working");
  });

  it("renders a single-line compact read-only bar without an inert Send button when locked with no draft", () => {
    const busyAgy = makeSession({
      id: "antigravity:busy-1",
      agentId: "antigravity",
      lockState: "busy",
      lockReason: "Open in another Antigravity window — live watch only",
      capabilities: makeReadOnlyCapabilities({ forkSession: true }),
    });

    renderComposer(busyAgy);
    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).toBe("");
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
    const replyDrafts = new ReplyDrafts();
    replyDrafts.edit(busyAgy.id, "Preserved draft");
    renderComposer(busyAgy, { replyDrafts });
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
  it.each([
    ["codex", "Work with Codex"],
    ["copilot", "Work with Copilot"],
  ] as const)(
    "names the open %s client only after a successful reply check",
    (agentId, label) => {
      const row = makeSession({
        agentId,
        controlMode: "discovered",
        capabilities: {
          ...session.capabilities,
          replyToExternalSession: false,
        },
      });
      const { rerenderWith } = renderComposer(row, {
        deliveryReady: false,
        ownerReady: false,
      });
      const input = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(input.disabled).toBe(true);
      expect(input.placeholder).toBe("");
      expect(input.getAttribute("aria-busy")).toBe("true");
      const ready = { deliveryReady: true, ownerReady: true };
      rerenderWith({ ...session, agentId }, ready);
      expect(input.placeholder).toBe(label);
      expect(input.disabled).toBe(false);
      rerenderWith(
        { ...row, lockState: "busy" },
        { deliveryReady: false, ownerReady: true },
      );
      expect(input.placeholder).toBe("");
      expect(input.getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      rerenderWith(
        { ...row, lockState: "busy", lockReason: "Client still busy" },
        ready,
      );
      expect(input.placeholder).toBe("");
      expect(input.title).toBe("Client still busy");
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      rerenderWith(row, ready);
      expect(input.placeholder).toBe("");
    },
  );

  it("keeps the same disabled spinner through a non-interruptible turn and the next reply check", () => {
    const row = makeSession({
      agentId: "codex",
      controlMode: "discovered",
      capabilities: {
        ...session.capabilities,
        replyToExternalSession: false,
        interruptTurn: false,
      },
    });
    const open = { ...session, agentId: "codex" as const };
    const { rerenderWith, props } = renderComposer(open);
    const action = screen.getByRole("button", { name: "Send message" });
    const expectLoading = () => {
      expect(screen.getByRole("button", { busy: true })).toBe(action);
      expect(action).toHaveProperty("disabled", true);
      expect(action.querySelector(".animate-spin")).toBeTruthy();
      fireEvent.click(action);
    };
    rerenderWith({ ...row, status: "running" });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(input.placeholder).toBe("");
    expectLoading();
    rerenderWith(row, { deliveryReady: false });
    expect(input.placeholder).toBe("");
    expectLoading();
    rerenderWith(open);
    expect(screen.getByRole("button", { name: "Send message" })).toBe(action);
    expect(action.querySelector(".animate-spin")).toBeNull();
    expect(props.onSendMessage).not.toHaveBeenCalled();
    expect(props.onInterruptTurn).not.toHaveBeenCalled();
    expect(input.placeholder).toBe("Work with Codex");
    expect(input.disabled).toBe(false);
  });

  it("switches the main button to Stop and back without remounting", async () => {
    const idle = makeSession();
    const { rerenderWith, props } = renderComposer(idle);
    const action = screen.getByRole("button", { name: "Send message" });
    rerenderWith({ ...idle, status: "running" });
    expect(screen.getByRole("button", { name: "Stop turn" })).toBe(action);
    fireEvent.click(action);
    await waitFor(() => expect(props.onInterruptTurn).toHaveBeenCalledTimes(1));
    rerenderWith(idle);
    expect(screen.getByRole("button", { name: "Send message" })).toBe(action);
    expect(props.onSendMessage).not.toHaveBeenCalled();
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
        undefined,
        expect.any(String),
      ),
    );
    await waitFor(() => expect(text.value).toBe(""));
    expect(text.disabled).toBe(true);
    expect(text.placeholder).toBe("");
    expect(
      screen
        .getByText(/Submitted to the original client/)
        .classList.contains("sr-only"),
    ).toBe(true);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
  it("retains a receipt across navigation until the owning client updates", async () => {
    const replyDrafts = new ReplyDrafts();
    let accept!: () => void;
    const request = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const first = renderComposer(session, {
      replyDrafts,
      onSendMessage: () => request,
    });
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "send" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    first.unmount();
    accept();
    await waitFor(() =>
      expect(replyDrafts.read(session.id).pending).toBeFalsy(),
    );
    const { rerenderWith } = renderComposer(
      { ...session, externalReplyToken: undefined },
      { replyDrafts },
    );
    expect(screen.getByText(/Submitted to/)).toBeTruthy();
    expect(replyDrafts.markers().has(session.id)).toBe(false);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    rerenderWith({ ...session, status: "running" });
    expect(screen.queryByText(/Submitted to/)).toBeNull();
  });

  it("allows explicit Codex Retry when a receipt outlives the client and its hold", async () => {
    const codex = {
      ...session,
      agentId: "codex" as const,
      externalReplyContext: "writer",
    };
    const locked = {
      ...codex,
      externalReplyToken: undefined,
      externalReplyContext: undefined,
    };
    const refresh = vi
      .fn()
      .mockResolvedValueOnce({ ...locked, externalReplyContext: "writer" })
      .mockResolvedValue(locked);
    const { props, rerenderWith } = renderComposer(codex, {
      onRefreshSession: refresh,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "one message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText(/Submitted to the original client/);
    rerenderWith({ ...locked, externalReplyContext: "writer" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    rerenderWith(locked);
    expect(input.placeholder).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(refresh).toHaveBeenCalledWith(true);
    expect(input.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(input.disabled).toBe(false));
    expect(input.value).toBe("");
    expect(props.onSendMessage).toHaveBeenCalledTimes(1);
  });

  it("uses the renewed offer for the same observed turn and waits for explicit Send", async () => {
    const active = { ...session, externalReplyContext: "same-observation" };
    const { props, rerenderWith } = renderComposer(active);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "follow up" } });
    rerenderWith(
      makeSession({ agentId: "copilot", controlMode: "discovered" }),
      { deliveryReady: false },
    );
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    rerenderWith({ ...active, externalReplyToken: "renewed" });
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(props.onSendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input.value).toBe(""));
    expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
      "follow up",
      "externalReply",
      "renewed",
      undefined,
      expect.any(String),
    );
    expect(input.placeholder).toBe("");
    rerenderWith({
      ...active,
      externalReplyToken: "next",
      externalReplyContext: "next-turn",
    });
    expect(input.placeholder).toBe("Work with Copilot");
  });
  it("does not treat the initial idle probe as changing an existing route", async () => {
    const base = makeSession({ agentId: "copilot", controlMode: "discovered" });
    const { props, rerenderWith } = renderComposer(base, {
      deliveryReady: false,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "before lookup" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSendMessage).not.toHaveBeenCalled();
    rerenderWith(session, { deliveryReady: true });
    expect(screen.queryByText("Use current session")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(input.value).toBe(""));
    expect(props.onSendMessage).toHaveBeenCalledExactlyOnceWith(
      "before lookup",
      "externalReply",
      "idle-token",
      undefined,
      expect.any(String),
    );
  });
  it("waits for a usable Codex reply path if the initial check only reports a lock", () => {
    const base = makeSession({ agentId: "codex", controlMode: "discovered" });
    const { props, rerenderWith } = renderComposer(base, {
      deliveryReady: false,
    });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "first reply" } });
    rerenderWith({ ...base, lockState: "busy" }, { deliveryReady: true });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSendMessage).not.toHaveBeenCalled();
    rerenderWith({ ...session, agentId: "codex" }, { deliveryReady: true });
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(
      (
        screen.getByRole("button", {
          name: "Send message",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(props.onSendMessage).not.toHaveBeenCalled();
  });
  it("recovers a rejected start on the first verified external reply and waits for Send", async () => {
    const ordinary = makeSession({
      id: "codex:recover",
      agentId: "codex",
      source: "desktop",
      controlMode: "discovered",
    });
    const lockReason = "Open in another Codex window — live watch only";
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, lockReason, "session_busy"))
      .mockResolvedValue(undefined);
    const { rerenderWith } = renderComposer(ordinary, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "  keep my draft  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText(/Session busy/);
    const locked = {
      ...ordinary,
      lockState: "busy" as const,
      lockReason,
      capabilities: { ...ordinary.capabilities, sendMessage: false },
    };
    rerenderWith(locked);
    const notice = screen.getByText(lockReason);
    expect(input.getAttribute("aria-describedby")).toBe(notice.id);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    const available = {
      ...locked,
      externalReplyContext: "writer:turn",
      externalReplyToken: "new",
      capabilities: { ...locked.capabilities, replyToExternalSession: true },
    };
    rerenderWith(available, { replayComplete: false });
    expect(screen.getByRole("button", { name: "Send message" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.keyDown(input, { key: "Enter" });
    rerenderWith({ ...available, externalReplyToken: "renewed" });
    expect(input).toHaveProperty("value", "  keep my draft  ");
    expect(input.hasAttribute("aria-describedby")).toBe(false);
    expect(screen.queryByText(lockReason)).toBeNull();
    expect(screen.queryByText(/Session changed/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    const button = screen.getByRole("button", { name: "Send message" });
    expect(button).toHaveProperty("disabled", false);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenLastCalledWith(
      "keep my draft",
      "externalReply",
      "renewed",
      undefined,
      expect.any(String),
    );
  });

  it("keeps a rejected start eligible for its first verified reply after an edit", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, "Busy", "session_busy"))
      .mockResolvedValue(undefined);
    const ordinary = makeSession({
      agentId: "copilot",
      controlMode: "discovered",
    });
    const { rerenderWith } = renderComposer(ordinary, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText(/Session busy/);
    fireEvent.change(input, { target: { value: "edited draft" } });
    rerenderWith({ ...session, externalReplyContext: "first" });
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    expect(send.mock.calls[1].slice(0, 3)).toEqual([
      "edited draft",
      "externalReply",
      "idle-token",
    ]);
  });

  it("keeps review when a rejected external reply gets a different turn", async () => {
    const active = { ...session, externalReplyContext: "first" };
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, "Old lock", "session_busy"));
    const { rerenderWith } = renderComposer(active, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "do it" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText(/Session busy/);
    rerenderWith({
      ...active,
      externalReplyContext: "new",
      externalReplyToken: "new-token",
    });
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.queryByText(/Session busy/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByText("Use current session"));
    expect(document.activeElement).toBe(input);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still asks when the external owner or idle turn changed", () => {
    const first = { ...session, externalReplyContext: "first" };
    const { props, rerenderWith } = renderComposer(first);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "keep" } });
    rerenderWith({
      ...first,
      externalReplyContext: "different",
      externalReplyToken: "different-token",
    });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Use current session"));
    expect(props.onSendMessage).not.toHaveBeenCalled();
    expect(screen.queryByText("Use current session")).toBeNull();
  });
  it("focuses the message input when pressing '/' outside editable fields", () => {
    renderComposer(makeSession());
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(document.activeElement).not.toBe(input);
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(input);
  });

  it("disables send silently without a spinner when only the session stream is reconnecting", () => {
    const externalSession = makeSession({
      agentId: "codex",
      controlMode: "discovered",
      externalReplyToken: "tok",
      externalReplyContext: "ctx",
      capabilities: {
        ...makeSession().capabilities,
        sendMessage: false,
        replyToExternalSession: true,
      },
    });
    const { rerenderWith } = renderComposer(externalSession);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "keep editing" } });
    rerenderWith(externalSession, { streamConnected: false });
    expect(input.disabled).toBe(false);
    expect(input.value).toBe("keep editing");
    const sendButton = screen.getByRole("button", { name: "Send message" });
    expect(sendButton).toHaveProperty("disabled", true);
    expect(sendButton.getAttribute("aria-busy")).toBeNull();
    expect(screen.queryByText(/Checking the session/)).toBeNull();
  });

  it("never silently converts an external draft into ordinary Send on disconnect", async () => {
    const { props, rerenderWith } = renderComposer(session);
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "not a managed send" } });
    rerenderWith(
      makeSession({ agentId: "copilot", controlMode: "discovered" }),
      { globalConnectionState: "reconnecting" },
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onSendMessage).not.toHaveBeenCalled();
    expect(input.value).toBe("not a managed send");
    expect(screen.getByText(/Checking the session/)).toBeTruthy();
    expect(screen.queryByText("Use current session")).toBeNull();
    rerenderWith({ ...session, externalReplyToken: "next-token" });
    fireEvent.click(screen.getByText("Use current session"));
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(props.onSendMessage).toHaveBeenCalledWith(
        "not a managed send",
        "externalReply",
        "next-token",
        undefined,
        expect.any(String),
      ),
    );
  });
  it("keeps a draft typed before the probe bound to the attempted external reply", async () => {
    const ordinary = makeSession({
      agentId: "copilot",
      controlMode: "discovered",
    });
    vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
    const send = vi.fn().mockRejectedValue(new Error("Rejected"));
    const { rerenderWith } = renderComposer(ordinary, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "started early" } });
    rerenderWith(session);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Use current session"));
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText(/Delivery uncertain/);
    expect(screen.queryByText("Rejected")).toBeNull();
    expect(send).toHaveBeenCalledWith(
      "started early",
      "externalReply",
      "idle-token",
      undefined,
      expect.any(String),
    );
    rerenderWith(ordinary);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(/Sending again may duplicate/)).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("waits for identity verification and keeps the original external path during reconnect", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { rerenderWith } = renderComposer(session, {
      deliveryReady: false,
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    rerenderWith(makeSession({ controlMode: "managed" }), {
      deliveryReady: true,
    });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByText(/Session changed/)).toBeTruthy();
  });
  it("allows drafting a deep link before the primary is verified while gating dispatch", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const { rerenderWith } = renderComposer(session, {
      ownerReady: false,
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    fireEvent.change(input, { target: { value: "draft before verify" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Checking the session before sending/),
    ).toBeTruthy();
    rerenderWith(session, { ownerReady: true, onSendMessage: send });
    expect(input.disabled).toBe(false);
    expect(
      screen.queryByText(/Checking the session before sending/),
    ).toBeNull();
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "draft before verify",
        "externalReply",
        "idle-token",
        undefined,
        expect.any(String),
      ),
    );
  });
  it("waits for a verified owner and checks again without resending, then accepts the host receipt", async () => {
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("unknown")
      .mockResolvedValue("submitted");
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    const { rerenderWith } = renderComposer(session, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "try this" } });
    fireEvent.keyDown(input, { key: "Enter" });
    rerenderWith(session, { ownerReady: false });
    await screen.findByText(/Delivery uncertain/);
    expect(check).not.toHaveBeenCalled();
    expect(screen.queryByText("Send again")).toBeNull();
    rerenderWith(session);
    fireEvent.click(await screen.findByText("Check again"));
    await screen.findByText(/Submitted to the original client/);
    expect(input).toHaveProperty("value", "");
    expect(check).toHaveBeenCalledTimes(2);
    expect(
      check.mock.calls.every(
        ([id, key]) => id === session.id && key === send.mock.calls[0][4],
      ),
    ).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });
  it("ignores late delivery evidence after an edit and requires explicit retry with a new request ID", async () => {
    let finish!: (result: "delivered") => void;
    vi.spyOn(api, "checkReplyStatus").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    renderComposer(session, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "old" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("Checking delivery…");
    expect(screen.queryByText("Send again")).toBeNull();
    fireEvent.change(input, { target: { value: "edited" } });
    await act(async () => finish("delivered"));
    expect(input).toHaveProperty("value", "edited");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("Send again"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][0]).toBe("edited");
    expect(send.mock.calls[1][4]).not.toBe(send.mock.calls[0][4]);
  });
  it("explains an edited reply on a new turn and hides resend while rechecking the owner", async () => {
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("edited")
      .mockImplementation(() => new Promise(() => {}));
    const codex = {
      ...session,
      agentId: "codex" as const,
      externalReplyContext: "one",
    };
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    const { rerenderWith } = renderComposer(codex, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "original" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText(/Edited in Codex/);
    rerenderWith({
      ...codex,
      lockState: "busy",
      externalReplyToken: undefined,
      externalReplyBlockedReason: "Codex may still be working.",
      externalReplyUpdateAge: "4m ago",
    });
    const notice = document.getElementById(
      input.getAttribute("aria-describedby")!,
    )!;
    expect(notice.textContent).toContain("Edited in Codex");
    expect(notice.textContent).not.toContain("last update");
    rerenderWith({
      ...codex,
      externalReplyContext: "two",
      externalReplyToken: "two",
    });
    expect(screen.getByRole("alert").textContent).toMatch(
      /Session changed.*edit/i,
    );
    expect(screen.getByText("Use current session")).toBeTruthy();
    rerenderWith(codex, { ownerReady: false });
    rerenderWith(codex);
    expect(check).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Checking delivery…")).toBeTruthy();
    expect(screen.queryByText("Send again")).toBeNull();
    expect(input).toHaveProperty("value", "original");
    expect(send).toHaveBeenCalledOnce();
  });
  it("requires review when an unknown delivery is followed by a different turn", async () => {
    vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
    const send = vi.fn().mockRejectedValue(new Error("lost response"));
    const { rerenderWith } = renderComposer(session, { onSendMessage: send });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "keep" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("Send again");
    rerenderWith({
      ...session,
      externalReplyContext: "other",
      externalReplyToken: "other",
    });
    expect(screen.queryByText("Send again")).toBeNull();
    fireEvent.click(screen.getByText("Use current session"));
    expect(input).toHaveProperty("value", "keep");
    expect(send).toHaveBeenCalledOnce();
  });
  it("shows a recovered queue status after a transcript reset without restoring the old preview", async () => {
    const replyDrafts = new ReplyDrafts();
    const send = vi.fn().mockRejectedValue(new Error("lost response"));
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("unknown")
      .mockResolvedValue("queued");
    const codex = {
      ...session,
      agentId: "codex" as const,
      externalReplyContext: "same",
    };
    const { rerenderWith } = renderComposer(codex, {
      replyDrafts,
      lastEventSeq: 10,
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "continue" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("Check again");
    act(() => replyDrafts.resetPreview(codex.id));
    await screen.findByText("Queued in Codex");
    expect(replyDrafts.read(codex.id).preview).toBeUndefined();
    let finish!: (result: "queued") => void;
    check.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.click(screen.getByText("Check again"));
    await screen.findByText("Checking delivery…");
    const active = makeSession({
      agentId: "codex",
      status: "running",
      activeTurnId: "unrelated",
    });
    rerenderWith({
      ...active,
      capabilities: { ...active.capabilities, steerTurn: true },
    });
    expect(input).toHaveProperty("disabled", true);
    rerenderWith({ ...active, status: "idle", activeTurnId: undefined });
    await act(async () => finish("queued"));
    expect(screen.getByText("Queued in Codex")).toBeTruthy();
    expect(screen.getByText("Check again")).toBeTruthy();
    expect(input).toHaveProperty("disabled", true);
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps a verified queue visible when the writer closes and rechecks without sending", async () => {
    const send = vi.fn().mockRejectedValue(new Error("lost response"));
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("queued")
      .mockResolvedValueOnce("submitted")
      .mockResolvedValueOnce("unknown")
      .mockRejectedValueOnce(new Error("lookup offline"))
      .mockResolvedValue("delivered");
    const codex = {
      ...session,
      agentId: "codex" as const,
      externalReplyContext: "same",
    };
    const { rerenderWith } = renderComposer(codex, {
      lastEventSeq: 10,
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "continue" } });
    fireEvent.keyDown(input, { key: "Enter" });
    rerenderWith(codex, { ownerReady: false });
    await screen.findByText(/Delivery uncertain/);
    rerenderWith(makeSession({ agentId: "codex", controlMode: "discovered" }), {
      awaitingEcho: true,
    });
    await screen.findByText("Queued in Codex");
    expect(input).toHaveProperty("disabled", true);
    for (const count of [2, 3, 4]) {
      await act(async () => {
        fireEvent.click(screen.getByText("Check again"));
      });
      expect(check).toHaveBeenCalledTimes(count);
      expect(screen.getByText("Queued in Codex")).toBeTruthy();
      expect(input).toHaveProperty("value", "");
      expect(input).toHaveProperty("disabled", true);
      expect(screen.queryByText("Send again")).toBeNull();
    }
    fireEvent.click(screen.getByText("Check again"));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(5));
    expect(screen.queryByText("Queued in Codex")).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });
  it("can check a locked queue without putting the text back until a native edit is confirmed", async () => {
    let finish!: (v: "edited") => void;
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("queued")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const send = vi.fn().mockRejectedValue(new Error("lost response"));
    const codex = {
      ...session,
      agentId: "codex" as const,
      externalReplyContext: "same",
    };
    const { rerenderWith } = renderComposer(codex, {
      lastEventSeq: 5,
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "  keep  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    rerenderWith(
      { ...codex, externalReplyToken: undefined },
      { awaitingEcho: true },
    );
    await screen.findByText("Queued in Codex");
    fireEvent.click(screen.getByText("Check again"));
    await screen.findByText("Checking delivery…");
    expect(screen.queryByText("Check again")).toBeNull();
    expect(input).toHaveProperty("value", "");
    expect(check.mock.calls[1].slice(0, 3)).toEqual(
      check.mock.calls[0].slice(0, 3),
    );
    await act(async () => finish("edited"));
    expect(screen.getByText(/Edited in Codex/)).toBeTruthy();
    expect(input).toHaveProperty("value", "  keep  ");
    check.mockResolvedValueOnce("delivered");
    fireEvent.click(screen.getByText("Check again"));
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    expect(check.mock.calls[2].slice(0, 3)).toEqual(
      check.mock.calls[0].slice(0, 3),
    );
    expect(screen.queryByText(/Edited in Codex/)).toBeNull();
    expect(send).toHaveBeenCalledOnce();
  });
  it("rechecks an in-flight reply once and restores a refused draft for manual Send", async () => {
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("pending")
      .mockResolvedValue("rejected");
    const send = vi.fn().mockRejectedValue(new Error("response lost"));
    vi.useFakeTimers();
    try {
      renderComposer(session, { onSendMessage: send });
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: "  try  " } });
      await act(async () => {
        fireEvent.keyDown(input, { key: "Enter" });
      });
      expect(screen.getByText("Checking delivery…")).toBeTruthy();
      expect(screen.queryByText("Send again")).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(screen.getByText("Message wasn’t sent.")).toBeTruthy();
      expect(input).toHaveProperty("value", "  try  ");
      expect(check).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it("retains uncertain text without replay and blocks while approval is pending", async () => {
    vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
    const send = vi.fn().mockRejectedValue(new Error("Delivery unconfirmed"));
    const { rerenderWith } = renderComposer(session, { onSendMessage: send });
    const text = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: "keep this draft" } });
    fireEvent.keyDown(text, { key: "Enter" });
    await screen.findByText(/Delivery uncertain/);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText("Delivery unconfirmed")).toBeNull();
    rerenderWith(session, { hasPendingInteractions: true });
    expect(text.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(text.value).toBe("keep this draft");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("focuses the composer on '/' unless a modal, listbox, editable control, or disabled composer blocks it", () => {
    const { rerenderWith } = renderComposer(makeSession());
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    input.blur();

    // Normal keypress focuses composer.
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(input);
    input.blur();

    // Open modal dialog blocks '/'.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      fireEvent.keyDown(window, { key: "/" });
      expect(document.activeElement).not.toBe(input);
    } finally {
      modal.remove();
    }

    // Open listbox popover blocks '/'.
    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    document.body.appendChild(listbox);
    try {
      fireEvent.keyDown(window, { key: "/" });
      expect(document.activeElement).not.toBe(input);
    } finally {
      listbox.remove();
    }

    // Disabled composer (e.g. externally locked read-only session) does not steal focus.
    rerenderWith(
      makeSession({
        lockState: "busy",
        capabilities: makeReadOnlyCapabilities(),
      }),
    );
    expect(input.disabled).toBe(true);
    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).not.toBe(input);
  });

  it.each(["codex", "claude", "copilot", "antigravity"] as const)(
    "preserves focus and uninterrupted typing across transient ownerReady drops for %s while gating Enter",
    async (agentId) => {
      const send = vi.fn().mockResolvedValue(undefined);
      const liveSession = makeSession({
        id: `${agentId}:owner-drop`,
        agentId,
        controlMode: "managed",
      });
      const { rerenderWith } = renderComposer(liveSession, {
        onSendMessage: send,
      });
      const input = screen.getByRole("textbox") as HTMLTextAreaElement;
      input.focus();
      fireEvent.change(input, { target: { value: "part one" } });
      expect(document.activeElement).toBe(input);

      rerenderWith(liveSession, { ownerReady: false, onSendMessage: send });
      expect(input.disabled).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();

      // User keeps typing during the owner check.
      fireEvent.change(input, { target: { value: "part one and two" } });
      expect(input.value).toBe("part one and two");

      // Pressing Enter while unverified blocks dispatch and reveals the banner.
      fireEvent.keyDown(input, { key: "Enter" });
      expect(send).not.toHaveBeenCalled();
      expect(
        screen.getByText(/Checking the session before sending/),
      ).toBeTruthy();

      // Once verified again, Enter dispatches cleanly once without review prompt.
      rerenderWith(liveSession, { ownerReady: true, onSendMessage: send });
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      expect(screen.queryByText(/Session changed/)).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send).toHaveBeenCalledWith("part one and two", "start");
    },
  );

  it("keeps an externally open Copilot draft editable and focused when ownerReady drops and the reply token falls back to the busy list row", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const offeredCopilot = makeSession({
      id: "copilot:ext-busy",
      agentId: "copilot",
      controlMode: "discovered",
      status: "idle",
      lockState: "busy",
      lockReason: "Open in another Copilot window — live watch only",
      externalReplyToken: "tok-1",
      externalReplyContext: "ctx-1",
      capabilities: makeReadOnlyCapabilities({
        replyToExternalSession: true,
        forkSession: true,
      }),
    });
    const busyListRow = makeSession({
      ...offeredCopilot,
      externalReplyToken: undefined,
      externalReplyContext: undefined,
      capabilities: makeReadOnlyCapabilities({ forkSession: true }),
    });
    const { rerenderWith } = renderComposer(offeredCopilot, {
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    input.focus();
    fireEvent.change(input, { target: { value: "keep typing copilot" } });
    expect(document.activeElement).toBe(input);

    // Simulate useExternalReply falling back to the busy list row while reconnecting.
    rerenderWith(busyListRow, {
      ownerReady: false,
      deliveryReady: false,
      onSendMessage: send,
    });
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(
      screen.queryByText(/Checking the session before sending/),
    ).toBeNull();
    fireEvent.change(input, {
      target: { value: "keep typing copilot during probe" },
    });
    expect(input.value).toBe("keep typing copilot during probe");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Checking the session before sending/),
    ).toBeTruthy();

    // Confirmed external lock once the probe finishes still disables the input.
    rerenderWith(busyListRow, {
      ownerReady: true,
      deliveryReady: true,
      onSendMessage: send,
    });
    expect(input.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Discard draft" })).toBeTruthy();

    // Recovering the external offer re-enables editing and dispatches cleanly.
    rerenderWith(
      { ...offeredCopilot, externalReplyToken: "tok-2" },
      { ownerReady: true, deliveryReady: true, onSendMessage: send },
    );
    expect(input.disabled).toBe(false);
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "keep typing copilot during probe",
        "externalReply",
        "tok-2",
        undefined,
        expect.any(String),
      ),
    );
  });

  it("does not flash a non-neutral error notice during the 4s checking delay", async () => {
    const idle = makeSession();
    const replyDrafts = new ReplyDrafts();
    replyDrafts.edit(idle.id, "retry me");
    const { rerenderWith } = renderComposer(idle, {
      replyDrafts,
      onSendMessage: vi
        .fn()
        .mockRejectedValue(new ApiError(400, "Temporary error")),
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    // Trigger a non-neutral send error on the draft (ApiError 400 is definite, not uncertain).
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByText("Temporary error")).toBeTruthy();
    });

    vi.useFakeTimers();
    try {
      rerenderWith(idle, { ownerReady: false });
      expect(screen.queryByText("Temporary error")).toBeNull();
      expect(
        screen.queryByText(/Checking the session before sending/),
      ).toBeNull();
      act(() => {
        vi.advanceTimersByTime(4_000);
      });
      expect(screen.queryByText("Temporary error")).toBeNull();
      expect(
        screen.getByText(/Checking the session before sending/),
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds a new discovered Codex draft started while ownerReady=false cleanly when verified state arrives running (no spurious review)", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const codexDiscoveredIdle = makeSession({
      id: "codex:disc-rebind",
      agentId: "codex",
      controlMode: "discovered",
      status: "idle",
      capabilities: {
        ...makeSession().capabilities,
        sendMessage: true,
        queueMessage: true,
      },
    });
    const codexRunning = makeSession({
      ...codexDiscoveredIdle,
      controlMode: "managed",
      status: "running",
      capabilities: {
        ...makeSession().capabilities,
        sendMessage: true,
        queueMessage: true,
        interruptTurn: true,
      },
    });
    const { rerenderWith } = renderComposer(codexDiscoveredIdle, {
      ownerReady: false,
      deliveryReady: false,
      onEnqueueMessage: enqueue,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "fresh codex draft" } });

    rerenderWith(codexRunning, {
      ownerReady: true,
      deliveryReady: true,
      onEnqueueMessage: enqueue,
    });
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue).toHaveBeenCalledWith(
      "fresh codex draft",
      expect.any(String),
    );
  });

  it("reveals the checking banner on Enter for a running queue session while ownerReady=false and keeps secondary Queue gated on steerable Codex", () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const agyRunning = makeSession({
      id: "antigravity:queue-check",
      agentId: "antigravity",
      controlMode: "managed",
      status: "running",
      capabilities: {
        ...makeSession().capabilities,
        queueMessage: true,
        interruptTurn: true,
      },
    });
    const { rerenderWith } = renderComposer(agyRunning, {
      ownerReady: true,
      onEnqueueMessage: enqueue,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "queued while checking" } });
    rerenderWith(agyRunning, { ownerReady: false, onEnqueueMessage: enqueue });
    expect(
      screen.queryByText(/Checking the session before sending/),
    ).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Checking the session before sending/),
    ).toBeTruthy();

    const codexSteerable = makeSession({
      id: "codex:sec-queue-gate",
      agentId: "codex",
      controlMode: "managed",
      status: "running",
      activeTurnId: "turn-1",
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: true,
        queueMessage: true,
      },
    });
    const secondary = renderComposer(codexSteerable, {
      ownerReady: false,
      onEnqueueMessage: enqueue,
    });
    const secInput = secondary.container.querySelector(
      "textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(secInput, { target: { value: "wait for owner" } });
    const secQueueBtn = secondary.container.querySelector(
      'button[aria-label="Queue message"]',
    ) as HTMLButtonElement;
    expect(secQueueBtn.disabled).toBe(true);
  });

  it("binds a new Agy draft started while ownerReady=false to queue when verification returns running (no spurious review)", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const agyIdle = makeSession({
      id: "antigravity:s-rebind",
      agentId: "antigravity",
      controlMode: "managed",
      status: "idle",
      capabilities: {
        ...makeSession().capabilities,
        queueMessage: true,
        interruptTurn: true,
      },
    });
    const agyRunning = { ...agyIdle, status: "running" as const };
    const { rerenderWith } = renderComposer(agyIdle, {
      ownerReady: false,
      onEnqueueMessage: enqueue,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "typed while reconnecting" } });

    rerenderWith(agyRunning, { ownerReady: true, onEnqueueMessage: enqueue });
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1));
    expect(enqueue).toHaveBeenCalledWith(
      "typed while reconnecting",
      expect.any(String),
    );
  });

  it("binds a new running Codex draft started while ownerReady=false to the verified active turn without spurious review, while still flagging real route changes on already-bound drafts", async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const codexTurn1 = makeSession({
      id: "codex:s-rebind-turn",
      agentId: "codex",
      controlMode: "managed",
      status: "running",
      activeTurnId: "turn-1",
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: true,
      },
    });
    const codexTurn2 = { ...codexTurn1, activeTurnId: "turn-2" };

    // 1. Draft started while unverified binds to turn-2 once ownerReady returns.
    const { rerenderWith } = renderComposer(codexTurn1, {
      ownerReady: false,
      onSendMessage: send,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "steer newest turn" } });
    rerenderWith(codexTurn2, { ownerReady: true, onSendMessage: send });
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "steer newest turn",
        "steer",
        undefined,
        "turn-2",
      ),
    );

    // 2. Draft already bound while verified STILL requires review if turn changes across a drop.
    fireEvent.change(input, { target: { value: "bound to turn 2" } });
    rerenderWith(codexTurn2, { ownerReady: false, onSendMessage: send });
    rerenderWith(
      { ...codexTurn2, activeTurnId: "turn-3" },
      { ownerReady: true, onSendMessage: send },
    );
    expect(
      screen.getByText(/Session changed\. Review your draft\./),
    ).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not spin the send button while a Codex external session is reconnecting with incomplete replay", () => {
    const externalCodex = makeSession({
      id: "codex:ext-reconn",
      agentId: "codex",
      controlMode: "discovered",
      externalReplyToken: "tok-1",
      externalReplyContext: "ctx-1",
      capabilities: {
        ...makeSession().capabilities,
        sendMessage: false,
        replyToExternalSession: true,
      },
    });
    renderComposer(externalCodex, {
      streamConnected: false,
      replayComplete: false,
    });
    const sendButton = screen.getByRole("button", { name: "Send message" });
    expect((sendButton as HTMLButtonElement).disabled).toBe(true);
    expect(sendButton.querySelector(".animate-spin")).toBeNull();
  });

  it("Scenario 6: running Codex secondary Queue button rebinds steer draft, retries uncertain queue with same clientRequestId, and never auto-converts uncertain queue draft to start", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    let rejectFirst!: (err: unknown) => void;
    const onEnqueueMessage = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const codexRunningNoTurnId = makeSession({
      id: "codex:s-run",
      agentId: "codex",
      nativeId: "s-run",
      status: "running",
      controlMode: "managed",
      activeTurnId: undefined,
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: true,
        queueMessage: true,
        interruptTurn: true,
      },
    });
    const codexRunningWithTurn = {
      ...codexRunningNoTurnId,
      activeTurnId: "turn-42",
    };
    const codexIdle = {
      ...codexRunningNoTurnId,
      status: "idle" as const,
      activeTurnId: undefined,
    };

    const { rerenderWith } = renderComposer(codexRunningWithTurn, {
      onSendMessage,
      onEnqueueMessage,
    });

    // Type text while Codex is running -> binds draft to `steer`, shows primary Steer + secondary Queue message.
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Queue this instead" } });
    expect(screen.getByRole("button", { name: "Steer turn" })).toBeTruthy();

    // Even if activeTurnId disappears temporarily, secondary Queue message button stays enabled.
    rerenderWith(codexRunningNoTurnId, { onSendMessage, onEnqueueMessage });
    const queueBtn = screen.getByRole("button", {
      name: "Queue message",
    }) as HTMLButtonElement;
    expect(queueBtn.disabled).toBe(false);

    // Click secondary Queue message -> calls onEnqueueMessage (NOT onSendMessage) with a clientRequestId.
    fireEvent.click(queueBtn);
    await waitFor(() => expect(onEnqueueMessage).toHaveBeenCalledTimes(1));
    expect(onSendMessage).not.toHaveBeenCalled();
    const [firstText, firstClientReqId] = onEnqueueMessage.mock.calls[0] as [
      string,
      string,
    ];
    expect(firstText).toBe("Queue this instead");
    expect(firstClientReqId).toBeTruthy();

    // Simulate lost network response -> draft becomes uncertain with queue attempt preserved.
    await act(async () => {
      rejectFirst(new TypeError("Failed to fetch"));
    });
    await screen.findByText(/Queue request outcome was uncertain/);

    // Turn finishes while draft is uncertain -> MUST NOT auto-convert uncertain queue draft into `start`!
    // When queue becomes non-enqueueable (e.g. cold Codex queue with canEnqueue: false), must expose "Discard draft" so user is never trapped.
    rerenderWith(codexIdle, {
      onSendMessage,
      onEnqueueMessage,
      queue: {
        sessionId: codexIdle.id,
        backend: "native",
        generation: "g-codex",
        revision: 1,
        items: [],
        paused: false,
        canResume: false,
        writable: true,
        canEnqueue: false,
      },
    });
    expect(
      screen.getByText(/Queue request outcome was uncertain/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Discard draft" })).toBeTruthy();
    expect(onSendMessage).not.toHaveBeenCalled();

    // Clicking "Send again" while back in running state retries via onEnqueueMessage with the EXACT same clientRequestId.
    rerenderWith(codexRunningWithTurn, {
      onSendMessage,
      onEnqueueMessage,
      queue: null,
    });
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(onEnqueueMessage).toHaveBeenCalledTimes(2));
    expect(onEnqueueMessage.mock.calls[1]).toEqual([
      "Queue this instead",
      firstClientReqId,
    ]);
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("running non-steerable agent shows Queue primary + working Stop secondary, transitions clean queue draft to start on idle, and blocks normal Send on cold Codex queue", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const onEnqueueMessage = vi.fn().mockResolvedValue(undefined);
    const onInterruptTurn = vi.fn().mockResolvedValue(undefined);

    const claudeRunning = makeSession({
      id: "claude:q-ui",
      agentId: "claude",
      status: "running",
      controlMode: "managed",
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: false,
        queueMessage: true,
        interruptTurn: true,
      },
    });
    const claudeIdle = {
      ...claudeRunning,
      status: "idle" as const,
    };

    const { rerenderWith } = renderComposer(claudeRunning, {
      onSendMessage,
      onEnqueueMessage,
      onInterruptTurn,
    });

    // Empty draft while running shows Stop turn only.
    expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();

    // Typing switches primary to Queue message and keeps Stop turn as secondary button.
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Follow-up task" } });
    expect(screen.getByRole("button", { name: "Queue message" })).toBeTruthy();
    const stopBtn = screen.getByRole("button", { name: "Stop turn" });
    fireEvent.click(stopBtn);
    await waitFor(() => expect(onInterruptTurn).toHaveBeenCalledOnce());

    // Turn finishes cleanly before user submits -> non-uncertain queue draft transitions cleanly to normal Send (no stale review banner).
    rerenderWith(claudeIdle, {
      onSendMessage,
      onEnqueueMessage,
      onInterruptTurn,
    });
    expect(screen.queryByText(/Session changed/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(onSendMessage).toHaveBeenCalledWith("Follow-up task", "start"),
    );

    // Cold Codex queue notice blocks normal Send.
    const codexCold = makeSession({
      id: "codex:cold-q",
      agentId: "codex",
      status: "idle",
      controlMode: "discovered",
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: true,
        queueMessage: true,
      },
    });
    rerenderWith(codexCold, {
      queue: {
        sessionId: "codex:cold-q",
        backend: "native",
        generation: "g1",
        revision: 1,
        items: [
          {
            id: "cx1",
            text: "Persisted queued item",
            status: "queued",
            createdAt: "2026-12-11T10:00:00.000Z",
            updatedAt: "2026-12-11T10:00:00.000Z",
            editable: true,
          },
        ],
        paused: true,
        pauseReason: "native_resumes_on_load",
        canResume: true,
        writable: true,
        canEnqueue: false,
      },
    });
    expect(
      screen.getByText(
        /Codex has queued messages that start when this session resumes/,
      ),
    ).toBeTruthy();
    const coldInput = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(coldInput.disabled).toBe(true);
    const blockedSend = screen.getByRole("button", {
      name: "Reply unavailable",
    }) as HTMLButtonElement;
    expect(blockedSend.disabled).toBe(true);
  });

  it("allows retrying an edited uncertain queue draft via Send again with a fresh clientRequestId", async () => {
    let rejectFirst!: (err: unknown) => void;
    const onEnqueueMessage = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const claudeRunning = makeSession({
      id: "claude:q-uncertain-edit",
      agentId: "claude",
      status: "running",
      controlMode: "managed",
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: false,
        queueMessage: true,
        interruptTurn: true,
      },
    });

    renderComposer(claudeRunning, { onEnqueueMessage });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Original follow-up" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue message" }));
    await waitFor(() => expect(onEnqueueMessage).toHaveBeenCalledTimes(1));
    const firstClientReqId = onEnqueueMessage.mock.calls[0][1] as string;

    await act(async () => {
      rejectFirst(new TypeError("Failed to fetch"));
    });
    await screen.findByText(
      /Delivery uncertain|Queue request outcome was uncertain/,
    );

    // Edit the uncertain draft -> clears `revision.attempt` while keeping `revision.uncertain`.
    fireEvent.change(input, { target: { value: "Edited follow-up" } });
    const sendAgainBtn = screen.getByRole("button", { name: "Send again" });
    fireEvent.click(sendAgainBtn);

    await waitFor(() => expect(onEnqueueMessage).toHaveBeenCalledTimes(2));
    const [secondText, secondClientReqId] = onEnqueueMessage.mock.calls[1] as [
      string,
      string,
    ];
    expect(secondText).toBe("Edited follow-up");
    expect(secondClientReqId).toBeTruthy();
    expect(secondClientReqId).not.toBe(firstClientReqId);
  });

  it("keeps edited uncertain queue drafts on queue retry for steerable Codex sessions (running and after turn finishes)", async () => {
    let rejectFirst!: (err: unknown) => void;
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const onEnqueueMessage = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const codexRunning = makeSession({
      id: "codex:q-uncertain-steer",
      agentId: "codex",
      status: "running",
      controlMode: "managed",
      activeTurnId: "turn-1",
      capabilities: {
        ...makeSession().capabilities,
        steerTurn: true,
        queueMessage: true,
        interruptTurn: true,
      },
    });
    const codexIdle = {
      ...codexRunning,
      status: "idle" as const,
      activeTurnId: undefined,
    };

    const { rerenderWith } = renderComposer(codexRunning, {
      onSendMessage,
      onEnqueueMessage,
    });
    const input = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Queued via Codex" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue message" }));
    await waitFor(() => expect(onEnqueueMessage).toHaveBeenCalledTimes(1));
    const firstClientReqId = onEnqueueMessage.mock.calls[0][1] as string;

    await act(async () => {
      rejectFirst(new TypeError("Failed to fetch"));
    });
    await screen.findByText(/Queue request outcome was uncertain/);

    // Editing the uncertain queue draft clears `revision.attempt` while retaining
    // `revision.route === queueRoute`; Codex must stay on queue retry (Send again)
    // and MUST NOT rebind to Steer or offer "Use current session".
    fireEvent.change(input, { target: { value: "Edited Codex queue item" } });
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(screen.queryByRole("button", { name: "Queue message" })).toBeNull();
    const sendAgainBtn = screen.getByRole("button", {
      name: "Send again",
    }) as HTMLButtonElement;
    expect(sendAgainBtn.disabled).toBe(false);

    // If the turn finishes while the edited uncertain queue draft is pending,
    // it must still stay on queue retry rather than rebinding to `start`.
    rerenderWith(codexIdle, {
      onSendMessage,
      onEnqueueMessage,
      queue: {
        sessionId: codexIdle.id,
        backend: "native",
        generation: "g-cx",
        revision: 1,
        items: [],
        paused: false,
        canResume: false,
        writable: true,
        canEnqueue: false,
      },
    });
    expect(screen.queryByText("Use current session")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Discard draft" })).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Send message",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Returning to a queue-capable running state allows retrying via `onEnqueueMessage`
    // with a fresh `clientRequestId` (never `onSendMessage`).
    rerenderWith(codexRunning, {
      onSendMessage,
      onEnqueueMessage,
    });
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    await waitFor(() => expect(onEnqueueMessage).toHaveBeenCalledTimes(2));
    const [secondText, secondClientReqId] = onEnqueueMessage.mock.calls[1] as [
      string,
      string,
    ];
    expect(secondText).toBe("Edited Codex queue item");
    expect(secondClientReqId).toBeTruthy();
    expect(secondClientReqId).not.toBe(firstClientReqId);
    expect(onSendMessage).not.toHaveBeenCalled();
  });
});
