import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../api";
import type {
  SessionConfigOptions,
  UnifiedEvent,
  UnifiedSession,
} from "../types";
import { TranscriptPane } from "./TranscriptPane";

const originalVisibilityStateDesc = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState",
);

function restoreVisibilityState() {
  if (originalVisibilityStateDesc) {
    Object.defineProperty(
      document,
      "visibilityState",
      originalVisibilityStateDesc,
    );
  } else {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  restoreVisibilityState();
});

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id: "codex:s1",
    agentId: "codex",
    nativeId: "s1",
    title: "Midnight Rollover Test",
    cwd: "/workspace/demo",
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
    createdAt: "2026-12-10T23:55:00.000Z",
    updatedAt: "2026-12-10T23:55:00.000Z",
    ...overrides,
  };
}

function renderPane(
  events: UnifiedEvent[],
  options: {
    session?: UnifiedSession;
    configOptions?: SessionConfigOptions | null;
    onRenameSession?: (
      sessionId: string,
      title: string,
    ) => Promise<UnifiedSession>;
  } = {},
) {
  const session = options.session ?? makeSession();
  return render(
    <TranscriptPane
      session={session}
      configOptions={options.configOptions}
      events={events}
      pendingInteractions={[]}
      loading={false}
      connectionState="connected"
      globalConnectionState="connected"
      podiumSettings={null}
      onBackMobile={vi.fn()}
      onRenameSession={options.onRenameSession}
      onRefreshSession={vi.fn()}
      onSendMessage={vi.fn()}
      onInterruptTurn={vi.fn()}
      onRespondInteraction={vi.fn()}
      onToggleAwayMode={vi.fn()}
      onOpenRemoteApprovalModal={vi.fn()}
    />,
  );
}

describe("TranscriptPane", () => {
  it("rolls over today's HH:mm divider to MM/dd/yy HH:mm across local midnight", () => {
    vi.useFakeTimers();
    const initialNow = new Date(2026, 11, 10, 23, 59, 55);
    vi.setSystemTime(initialNow);

    const msgTs = new Date(2026, 11, 10, 23, 50, 0).toISOString();
    renderPane([
      {
        seq: 1,
        ts: msgTs,
        type: "user_message",
        id: "u1",
        text: "Almost midnight",
      },
    ]);

    // Before midnight: centered divider is HH:mm, hover timestamp is MM/dd/yy HH:mm.
    expect(screen.getByText("23:50")).toBeTruthy();
    expect(screen.getAllByText("12/10/26 23:50")).toHaveLength(1);

    // Advance past local 00:00:01 (6s + 1s buffer).
    act(() => {
      vi.advanceTimersByTime(7000);
    });

    // After midnight: centered divider rolled over to MM/dd/yy HH:mm.
    expect(screen.queryByText("23:50")).toBeNull();
    expect(screen.getAllByText("12/10/26 23:50")).toHaveLength(2);
  });

  it("ignores hidden visibilitychange and refreshes today's divider when returning visible on the next day", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 10, 23, 50, 0));

    const msgTs = new Date(2026, 11, 10, 23, 45, 0).toISOString();
    renderPane([
      {
        seq: 1,
        ts: msgTs,
        type: "user_message",
        id: "u1",
        text: "Before sleep",
      },
    ]);

    expect(screen.getByText("23:45")).toBeTruthy();

    // Advance clock to next morning, but fire visibilitychange while hidden -> must not refresh yet.
    vi.setSystemTime(new Date(2026, 11, 11, 8, 0, 0));
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByText("23:45")).toBeTruthy();

    // Tab becomes visible -> immediately refreshes today's divider.
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(screen.queryByText("23:45")).toBeNull();
    expect(screen.getAllByText("12/10/26 23:45")).toHaveLength(2);
  });

  it("recomputes cached transcript blocks when the local timezone changes on visibility return", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 11, 10, 0, 0));

    let fakeTz = "UTC";
    const realDateTimeFormat = Intl.DateTimeFormat;
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
    ) {
      const fmt = new realDateTimeFormat(...args);
      const origResolved = fmt.resolvedOptions.bind(fmt);
      fmt.resolvedOptions = () => ({
        ...origResolved(),
        timeZone: fakeTz,
      });
      return fmt;
    } as unknown as typeof Intl.DateTimeFormat);

    // Two same-day messages within 20 minutes: initially only u1 has a divider.
    const t1 = new Date(2026, 11, 11, 9, 50, 0).toISOString();
    const t2 = new Date(2026, 11, 11, 10, 10, 0).toISOString();
    const events: UnifiedEvent[] = [
      { seq: 1, ts: t1, type: "user_message", id: "u1", text: "Msg 1" },
      { seq: 2, ts: t2, type: "user_message", id: "u2", text: "Msg 2" },
    ];

    const { container } = renderPane(events);
    // 2 hover <time> elements + 1 centered divider <time> = 3
    expect(container.querySelectorAll("time")).toHaveLength(3);

    // Simulate OS timezone shift so t2 now lands on a different local calendar day,
    // without changing the `events` array reference.
    fakeTz = "Pacific/Kiritimati";
    const origGetDate = Date.prototype.getDate;
    const t2Ms = Date.parse(t2);
    vi.spyOn(Date.prototype, "getDate").mockImplementation(function (
      this: Date,
    ) {
      const d = origGetDate.call(this);
      return this.getTime() === t2Ms ? d + 1 : d;
    });

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // Memoized `blocks` must have recomputed so u2 now gets a day-crossing divider (total 4 <time>).
    expect(container.querySelectorAll("time")).toHaveLength(4);
  });

  it("gates header rename button on capabilities.renameSession, submits new title, and exits edit mode on session switch", async () => {
    const nonRenamable = makeSession({
      id: "antigravity:a1",
      agentId: "antigravity",
      title: "Antigravity Chat",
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
    const renamable = makeSession({
      id: "claude:c1",
      agentId: "claude",
      title: "Claude Chat",
    });

    const onRenameSession = vi
      .fn()
      .mockResolvedValue({ ...renamable, title: "Renamed Claude Chat" });

    const { rerender } = renderPane([], {
      session: nonRenamable,
      onRenameSession,
    });
    expect(
      screen.queryByRole("button", { name: /rename session/i }),
    ).toBeNull();

    rerender(
      <TranscriptPane
        session={renamable}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRenameSession={onRenameSession}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /rename session/i }));
    const input = screen.getByLabelText("Session title") as HTMLInputElement;
    expect(input.value).toBe("Claude Chat");

    // Switching sessions exits edit mode cleanly.
    rerender(
      <TranscriptPane
        session={makeSession({ id: "codex:c2", title: "Other Session" })}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRenameSession={onRenameSession}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText("Session title")).toBeNull();

    // Edit and submit on the new session.
    fireEvent.click(screen.getByRole("button", { name: /rename session/i }));
    fireEvent.change(screen.getByLabelText("Session title"), {
      target: { value: "  Renamed Claude Chat  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save title" }));

    await waitFor(() => {
      expect(onRenameSession).toHaveBeenCalledWith(
        "codex:c2",
        "Renamed Claude Chat",
      );
      expect(screen.queryByLabelText("Session title")).toBeNull();
    });
  });

  it("does not duplicate model and effort in the header (rendered only in bottom composer toolbar)", () => {
    renderPane([], {
      session: makeSession({
        config: {
          model: "gpt-6.2-astra",
          effort: "xhigh",
          permissionMode: "workspace-write",
        },
      }),
      configOptions: {
        models: [{ value: "gpt-6.2-astra", label: "GPT-6.2 Astra" }],
        efforts: [{ value: "xhigh", label: "XHigh" }],
        permissionModes: [],
        editable: { model: true, effort: true, permissionMode: false },
      },
    });

    expect(screen.queryByTestId("header-config-summary")).toBeNull();
    expect(screen.getByTestId("session-config-toolbar").textContent).toContain(
      "GPT-6.2 Astra",
    );
    expect(screen.getByTestId("session-config-toolbar").textContent).toContain(
      "XHigh",
    );
  });

  it("keeps optimistic user bubble through turn_status: running, clears only on user_message, and shows session.lastError with Restore to draft", () => {
    const onRestore = vi.fn();
    const { rerender } = render(
      <TranscriptPane
        session={makeSession({ status: "running" })}
        events={[
          {
            seq: 1,
            ts: "2026-12-11T00:00:01.000Z",
            type: "turn_status",
            status: "running",
          },
        ]}
        optimisticUserText="My initial prompt"
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onRestoreOptimisticToDraft={onRestore}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // Still visible after turn_status: running!
    expect(screen.getByTestId("optimistic-user-bubble").textContent).toBe(
      "My initial prompt",
    );

    // Clears once persisted user_message arrives.
    rerender(
      <TranscriptPane
        session={makeSession({ status: "running" })}
        events={[
          {
            seq: 1,
            ts: "2026-12-11T00:00:01.000Z",
            type: "turn_status",
            status: "running",
          },
          {
            seq: 2,
            ts: "2026-12-11T00:00:02.000Z",
            type: "user_message",
            id: "u1",
            text: "My initial prompt",
          },
        ]}
        optimisticUserText="My initial prompt"
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onRestoreOptimisticToDraft={onRestore}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("optimistic-user-bubble")).toBeNull();

    // Renders session.lastError banner with Restore to draft action on terminal error.
    rerender(
      <TranscriptPane
        session={makeSession({
          status: "error",
          lastError: "Model authentication failed",
        })}
        events={[]}
        optimisticUserText="My initial prompt"
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onRestoreOptimisticToDraft={onRestore}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("optimistic-user-bubble")).toBeNull();
    expect(
      screen.getByTestId("session-last-error-banner").textContent,
    ).toContain("Model authentication failed");
    fireEvent.click(screen.getByRole("button", { name: /Restore to draft/i }));
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it("renders header Fork button when capabilities.forkSession is true, shows Antigravity forkedFrom empty banner, and displays inline error on rejection", async () => {
    const onFork = vi
      .fn()
      .mockRejectedValueOnce(new Error("Workspace not trusted"))
      .mockResolvedValueOnce(undefined);

    const { rerender } = render(
      <TranscriptPane
        session={makeSession({
          id: "antigravity:fork-1",
          agentId: "antigravity",
          nativeId: "fork-1",
          forkedFrom: "antigravity:src-1",
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: true,
            renameSession: false,
            configureSession: true,
            createSession: true,
          },
        })}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onForkSession={onFork}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const forkBtn = screen.getByTestId("fork-session-button");
    expect(forkBtn).toBeTruthy();
    expect(forkBtn.getAttribute("aria-label")).toBe("Fork session");
    // Button must NOT sit inside a `hidden sm:flex` container (must stay visible on mobile).
    expect(forkBtn.closest(".hidden")).toBeNull();

    // Pre-first-turn forked empty state banner
    expect(screen.getByTestId("forked-empty-banner").textContent).toContain(
      "prior context is preserved in memory",
    );

    // Clicking Fork when rejected displays inline error banner
    fireEvent.click(forkBtn);
    await waitFor(() => {
      expect(screen.getByTestId("fork-error-banner").textContent).toContain(
        "Workspace not trusted",
      );
    });
    expect(onFork).toHaveBeenCalledWith("antigravity:fork-1", undefined);

    // Disabled when capabilities.forkSession is false
    rerender(
      <TranscriptPane
        session={makeSession({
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
        })}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onForkSession={onFork}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("fork-session-button")).toBeNull();
  });

  it("scopes Fork errors to the active session epoch and offers Open fork action when ApiError carries a sessionId", async () => {
    let rejectPending!: (err: unknown) => void;
    const onFork = vi.fn(
      () =>
        new Promise<void>((_res, rej) => {
          rejectPending = rej;
        }),
    );
    const onSelect = vi.fn();

    const makeForkable = (id: string) =>
      makeSession({
        id,
        nativeId: id,
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: true,
          steerTurn: false,
          approveInteraction: true,
          interruptTurn: true,
          forkSession: true,
          renameSession: false,
          configureSession: true,
          createSession: true,
        },
      });

    const { rerender } = render(
      <TranscriptPane
        session={makeForkable("codex:sess-A")}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onForkSession={onFork}
        onSelectSession={onSelect}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // Click Fork on session A, then switch to session B before rejection arrives.
    fireEvent.click(screen.getByTestId("fork-session-button"));
    rerender(
      <TranscriptPane
        session={makeForkable("codex:sess-B")}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onForkSession={onFork}
        onSelectSession={onSelect}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    rejectPending(new Error("Stale error from session A"));
    await Promise.resolve();
    expect(screen.queryByTestId("fork-error-banner")).toBeNull();

    // Now fail on session B with ApiError carrying an uncertain child sessionId.
    onFork.mockRejectedValueOnce(
      new ApiError(
        503,
        "Fork did not settle cleanly",
        "runtime_unavailable",
        "codex:child-99",
      ),
    );
    fireEvent.click(screen.getByTestId("fork-session-button"));
    await waitFor(() => {
      expect(screen.getByTestId("open-uncertain-fork-button")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("open-uncertain-fork-button"));
    expect(onSelect).toHaveBeenCalledWith("codex:child-99");
  });

  it("disables Fork triggers globally via forkDisabled without showing a spinner on an unrelated session", () => {
    render(
      <TranscriptPane
        session={makeSession({
          id: "codex:sess-other",
          lockState: "busy",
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
            createSession: true,
          },
        })}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        forking={false}
        forkDisabled={true}
        onBackMobile={vi.fn()}
        onForkSession={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    expect(
      (screen.getByTestId("fork-session-button") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByTestId("busy-fork-button")).toBeNull();
  });

  it("carries the current Composer draft into onForkSession when clicking the header Fork button", async () => {
    const onFork = vi.fn().mockResolvedValue(undefined);

    render(
      <TranscriptPane
        session={makeSession({
          id: "codex:draft-fork",
          lockState: "available",
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: true,
            renameSession: false,
            configureSession: true,
            createSession: true,
          },
        })}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onForkSession={onFork}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const textarea = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Carry this draft" } });
    fireEvent.click(screen.getByTestId("fork-session-button"));

    await waitFor(() => {
      expect(onFork).toHaveBeenCalledWith(
        "codex:draft-fork",
        "Carry this draft",
      );
    });
  });

  it("preserves an inherited initialComposerDraft across session switch and reports live edits via onComposerDraftChange", async () => {
    const onFork1 = vi.fn().mockResolvedValue(undefined);
    const onDraftChange = vi.fn();

    const makeForkable = (id: string) =>
      makeSession({
        id,
        lockState: "available",
        capabilities: {
          discoverSessions: true,
          liveTail: true,
          sendMessage: true,
          steerTurn: false,
          approveInteraction: true,
          interruptTurn: true,
          forkSession: true,
          renameSession: false,
          configureSession: true,
          createSession: true,
        },
      });

    const baseProps = {
      events: [],
      pendingInteractions: [],
      loading: false,
      connectionState: "connected" as const,
      globalConnectionState: "connected" as const,
      podiumSettings: null,
      onBackMobile: vi.fn(),
      onForkSession: onFork1,
      onComposerDraftChange: onDraftChange,
      onRefreshSession: vi.fn(),
      onSendMessage: vi.fn(),
      onInterruptTurn: vi.fn(),
      onRespondInteraction: vi.fn(),
      onToggleAwayMode: vi.fn(),
      onOpenRemoteApprovalModal: vi.fn(),
    };

    const { rerender } = render(
      <TranscriptPane {...baseProps} session={makeForkable("codex:s1")} />,
    );

    const textarea1 = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea1, { target: { value: "Initial draft" } });
    fireEvent.click(screen.getByTestId("fork-session-button"));
    await waitFor(() => {
      expect(onFork1).toHaveBeenCalledWith("codex:s1", "Initial draft");
    });
    // Edits made while fork is in flight continue streaming to parent via onComposerDraftChange.
    fireEvent.change(textarea1, {
      target: { value: "Initial draft + in-flight edit" },
    });
    expect(onDraftChange).toHaveBeenLastCalledWith(
      "codex:s1",
      "Initial draft + in-flight edit",
    );

    // Switch to the forked session carrying the draft into initialComposerDraft,
    // then immediately click Fork again WITHOUT typing in the textarea.
    const onFork2 = vi.fn().mockResolvedValue(undefined);
    rerender(
      <TranscriptPane
        {...baseProps}
        session={makeForkable("codex:s2")}
        initialComposerDraft="Initial draft + in-flight edit"
        onInitialComposerDraftConsumed={vi.fn()}
        onForkSession={onFork2}
      />,
    );

    const textarea2 = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea2.value).toBe("Initial draft + in-flight edit");

    fireEvent.click(screen.getByTestId("fork-session-button"));
    await waitFor(() => {
      expect(onFork2).toHaveBeenCalledWith(
        "codex:s2",
        "Initial draft + in-flight edit",
      );
    });
  });

  it("clips approval card dock horizontally and wraps long titles/commands without page overflow", () => {
    const longCmd =
      "python3 -c 'print(\"x\" * 500)' && curl https://example.com/" +
      "very-long-unbroken-segment-".repeat(12);
    const { container } = render(
      <TranscriptPane
        session={makeSession()}
        events={[]}
        loading={false}
        pendingInteractions={[
          {
            requestId: "req-overflow-1",
            sessionId: "codex:s1",
            ts: "2026-12-14T16:49:00.000Z",
            kind: "command_approval",
            title: `Approve run_command: ${"longtoken".repeat(20)}`,
            command: longCmd,
            detail: JSON.stringify({ arg: "y".repeat(400) }),
            cwd: "/home/john/very/long/workspace/path",
            actions: ["accept", "decline", "cancel"],
          },
        ]}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn().mockResolvedValue(makeSession())}
        onSendMessage={vi.fn().mockResolvedValue(undefined)}
        onInterruptTurn={vi.fn().mockResolvedValue(undefined)}
        onRespondInteraction={vi.fn().mockResolvedValue(undefined)}
        onToggleAwayMode={vi.fn().mockResolvedValue(undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const region = container.querySelector('[role="region"]');
    expect(region).toBeTruthy();
    expect(region?.className).toContain("overflow-hidden");
    expect(region?.className).toContain("max-w-full");

    const dockScroll = region?.parentElement?.parentElement;
    expect(dockScroll?.className).toContain("overflow-x-hidden");
    expect(dockScroll?.className).toContain("overflow-y-auto");

    const preBlocks = Array.from(region?.querySelectorAll("pre") ?? []);
    expect(preBlocks.length).toBe(2);
    for (const pre of preBlocks) {
      expect(pre.className).toContain("max-w-full");
      expect(pre.className).toContain("overflow-auto");
    }
  });
});
