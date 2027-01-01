import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  PendingInteraction,
  SessionTask,
  SessionTaskSnapshot,
  UnifiedSession,
} from "../types";
import {
  ActivityDrawer,
  formatCappedCount,
  summarizeHeaderTasks,
} from "./ActivityDrawer";
import { makeTestSession } from "./testFixtures";

const TS = "2026-12-31T10:00:00.000Z";

function makeTask(overrides: Partial<SessionTask> = {}): SessionTask {
  return {
    id: "shell-1",
    kind: "shell",
    nativeTaskId: "1",
    label: "npm run dev",
    state: "running",
    stateEvidence: "runtime",
    startedAt: TS,
    capabilities: {
      stop: false,
      readOutput: false,
      openTranscript: false,
    },
    ...overrides,
  };
}

function makeSnapshot(
  tasks: SessionTask[],
  overrides: Partial<SessionTaskSnapshot> = {},
): SessionTaskSnapshot {
  let backgroundRunning = 0;
  let subagentsRunning = 0;
  let unknown = 0;
  for (const t of tasks) {
    if (t.state === "running" && t.stateEvidence === "runtime") {
      if (t.kind === "subagent") subagentsRunning += 1;
      else backgroundRunning += 1;
    } else if (t.state === "unknown") {
      unknown += 1;
    }
  }
  return {
    sessionId: "codex:s1",
    generation: "gen-1",
    revision: 1,
    counts: {
      backgroundRunning,
      subagentsRunning,
      unknown,
      evidence:
        backgroundRunning + subagentsRunning > 0 ? "runtime" : "transcript",
    },
    tasks,
    ...overrides,
  };
}

function mockViewportWidth(widthPx: number) {
  const listeners = new Map<string, Set<() => void>>();
  const evalQuery = (query: string): boolean => {
    const lt = query.match(/width\s*<\s*(\d+)rem/);
    if (lt) return widthPx < Number(lt[1]) * 16;
    const gte = query.match(/width\s*>=\s*(\d+)rem/);
    if (gte) return widthPx >= Number(gte[1]) * 16;
    if (query.includes("pointer: coarse")) return widthPx < 768;
    return false;
  };
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    if (!listeners.has(query)) listeners.set(query, new Set());
    return {
      media: query,
      get matches() {
        return evalQuery(query);
      },
      onchange: null,
      addEventListener: (_: string, fn: () => void) => {
        listeners.get(query)!.add(fn);
      },
      removeEventListener: (_: string, fn: () => void) => {
        listeners.get(query)!.delete(fn);
      },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ActivityDrawer & header summary helpers", () => {
  it("summarizes counts from taskSnapshot and falls back to session.activity before task_state arrives", () => {
    const session: UnifiedSession = makeTestSession({
      id: "codex:s1",
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 2,
        unknown: 1,
        evidence: "runtime",
      },
    });
    const childPending: PendingInteraction = {
      requestId: "req-sub-1",
      sessionId: "codex:s1",
      ts: TS,
      kind: "command_approval",
      title: "Run tests",
      actions: ["accept", "decline"],
      origin: { taskId: "sub-1", label: "Hubble" },
    };

    expect(summarizeHeaderTasks(session, null, [childPending])).toEqual({
      activeCount: 3,
      unknownCount: 1,
      finishedCount: 0,
      childPendingCount: 1,
      totalCount: 4,
    });

    const snap = makeSnapshot(
      [
        makeTask({
          id: "shell-1",
          state: "completed",
          stateEvidence: "transcript",
        }),
        makeTask({
          id: "sub-1",
          kind: "subagent",
          state: "unknown",
          stateEvidence: "transcript",
        }),
      ],
      { truncatedFinished: 4 },
    );
    expect(summarizeHeaderTasks(session, snap, [])).toEqual({
      activeCount: 0,
      unknownCount: 1,
      finishedCount: 5,
      childPendingCount: 0,
      totalCount: 6,
    });
    expect(formatCappedCount(9)).toBe("9");
    expect(formatCappedCount(10)).toBe("9+");
  });

  it("renders wide desktop split pane with Needs you, Active & unverified, overflow, count-only fallback, and collapsed Finished", () => {
    mockViewportWidth(1440);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T10:03:00.000Z"));

    const onClose = vi.fn();
    const onJumpToCall = vi.fn();
    const onJumpToInteraction = vi.fn();
    const session = makeTestSession({ id: "codex:s1", title: "Main Session" });
    const snapshot = makeSnapshot(
      [
        makeTask({
          id: "shell-1",
          kind: "shell",
          label: "vite dev",
          detail: "/workspace/app",
          originCallId: "call-1",
          startedAt: "2026-12-31T10:00:00.000Z",
        }),
        makeTask({
          id: "sub-unknown",
          kind: "subagent",
          label: "Explorer",
          state: "unknown",
          stateEvidence: "transcript",
          originCallId: "call-2",
        }),
        makeTask({
          id: "sub-done",
          kind: "subagent",
          label: "Reviewer",
          state: "completed",
          stateEvidence: "transcript",
          durationMs: 42_000,
          exitCode: 0,
          usage: { toolCalls: 4, tokens: 12_500 },
          resultSummary: "All checks passed with zero issues.",
          originCallId: "call-3",
        }),
      ],
      {
        counts: {
          backgroundRunning: 1,
          subagentsRunning: 2,
          unknown: 2,
          evidence: "runtime",
        },
        truncatedActive: 1,
        truncatedUnknown: 1,
        truncatedFinished: 3,
      },
    );
    const pending: PendingInteraction[] = [
      {
        requestId: "req-parent",
        sessionId: "codex:s1",
        ts: TS,
        kind: "command_approval",
        title: "Parent command",
        actions: ["accept", "decline"],
      },
      {
        requestId: "req-child",
        sessionId: "codex:s1",
        ts: TS,
        kind: "command_approval",
        title: "Run rm -rf build",
        actions: ["accept", "decline"],
        origin: { taskId: "sub-1", label: "Hubble" },
      },
    ];

    render(
      <ActivityDrawer
        open
        session={session}
        taskSnapshot={snapshot}
        pendingInteractions={pending}
        loadedToolCallIds={new Set(["call-1", "call-3"])}
        onClose={onClose}
        onJumpToCall={onJumpToCall}
        onJumpToInteraction={onJumpToInteraction}
      />,
    );

    const drawer = screen.getByTestId("activity-drawer");
    expect(drawer.getAttribute("data-surface-mode")).toBe("split");
    expect(drawer.tagName).toBe("ASIDE");

    // Needs you lists ONLY child-origin pending interactions.
    const needsSection = screen.getByTestId("activity-section-needs-you");
    expect(needsSection.textContent).toContain("From subagent Hubble");
    expect(needsSection.textContent).toContain("Run rm -rf build");
    expect(needsSection.textContent).not.toContain("Parent command");
    fireEvent.click(
      within(needsSection).getByRole("button", { name: "Review" }),
    );
    expect(onJumpToInteraction).toHaveBeenCalledWith("req-child");
    // Wide split stays open on Review.
    expect(onClose).not.toHaveBeenCalled();

    // Active & unverified: live duration + honest unknown + count-only fallback + overflow notices.
    const activeSection = screen.getByTestId("activity-section-active");
    expect(activeSection.textContent).toContain("vite dev");
    expect(activeSection.textContent).toContain("Running · 3m");
    expect(activeSection.textContent).toContain("Explorer");
    expect(activeSection.textContent).toContain("No completion recorded");
    expect(
      screen.getByTestId("activity-runtime-count-fallback").textContent,
    ).toContain("1 subagent running");
    expect(
      screen.getByTestId("activity-truncated-active").textContent,
    ).toContain("+1 more active task");
    expect(
      screen.getByTestId("activity-truncated-unknown").textContent,
    ).toContain("+1 more unverified task");

    // Only call-1 is loaded -> Jump to call shown for shell-1, hidden for sub-unknown.
    const shellRow = activeSection.querySelector('[data-task-id="shell-1"]')!;
    fireEvent.click(
      within(shellRow as HTMLElement).getByRole("button", {
        name: "Jump to call",
      }),
    );
    expect(onJumpToCall).toHaveBeenCalledWith("call-1");
    const unknownRow = activeSection.querySelector(
      '[data-task-id="sub-unknown"]',
    )!;
    expect(
      within(unknownRow as HTMLElement).queryByRole("button", {
        name: "Jump to call",
      }),
    ).toBeNull();

    // Elapsed timer updates Running duration.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(activeSection.textContent).toContain("Running · 4m");

    // Finished collapsed by default with total count + overflow hint.
    const finishedSection = screen.getByTestId("activity-section-finished");
    const finishedToggle = within(finishedSection).getByRole("button", {
      name: /Finished · 4/,
    });
    expect(finishedToggle.getAttribute("aria-expanded")).toBe("false");
    expect(finishedToggle.textContent).toContain("+3 older omitted");
    expect(screen.queryByText("Reviewer")).toBeNull();

    // Expand Finished to inspect outcome, usage, summary, and Jump to call.
    fireEvent.click(finishedToggle);
    expect(finishedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(finishedSection.textContent).toContain("Reviewer");
    expect(finishedSection.textContent).toContain("Completed");
    expect(finishedSection.textContent).toContain("exit 0");
    expect(finishedSection.textContent).toContain("42s");
    expect(finishedSection.textContent).toContain("4 tools");
    expect(finishedSection.textContent).toContain("12.5k tokens");
    expect(finishedSection.textContent).toContain("All checks passed");
    fireEvent.click(
      within(finishedSection).getByRole("button", { name: "Jump to call" }),
    );
    expect(onJumpToCall).toHaveBeenCalledWith("call-3");
  });

  it("renders tablet/intermediate overlay drawer with backdrop click, Escape close, and focus restoration", () => {
    mockViewportWidth(1024);
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const { rerender } = render(
      <ActivityDrawer
        open
        session={makeTestSession()}
        taskSnapshot={makeSnapshot([makeTask()])}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        returnFocusTo={trigger}
        onClose={onClose}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
      />,
    );

    const drawer = screen.getByTestId("activity-drawer");
    expect(drawer.getAttribute("data-surface-mode")).toBe("overlay");
    expect(drawer.getAttribute("role")).toBe("dialog");
    expect(drawer.getAttribute("aria-modal")).toBe("true");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByTestId("activity-drawer-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(2);

    rerender(
      <ActivityDrawer
        open={false}
        session={makeTestSession()}
        taskSnapshot={makeSnapshot([makeTask()])}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        returnFocusTo={trigger}
        onClose={onClose}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
      />,
    );
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("renders mobile <dialog> bottom sheet and closes it before navigating on Jump to call / Review", () => {
    mockViewportWidth(390);
    const order: string[] = [];
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const onClose = vi.fn(() => {
      order.push("close");
    });
    const onJumpToCall = vi.fn(() => {
      order.push("jump");
    });

    render(
      <ActivityDrawer
        open
        session={makeTestSession()}
        taskSnapshot={makeSnapshot([
          makeTask({ id: "shell-1", originCallId: "call-mob" }),
        ])}
        pendingInteractions={[]}
        loadedToolCallIds={new Set(["call-mob"])}
        onClose={onClose}
        onJumpToCall={onJumpToCall}
        onJumpToInteraction={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId("activity-drawer") as HTMLDialogElement;
    expect(dialog.getAttribute("data-surface-mode")).toBe("sheet");
    expect(dialog.tagName).toBe("DIALOG");
    const closeSpy = vi.spyOn(dialog, "close").mockImplementation(() => {
      order.push("dialog.close");
      dialog.removeAttribute("open");
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Jump to call" }),
    );
    // Synchronous dialog close + React onClose BEFORE jump fires on rAF.
    expect(order).toEqual(["dialog.close", "close"]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(onJumpToCall).not.toHaveBeenCalled();

    act(() => {
      for (const cb of rafCallbacks) cb(16);
    });
    expect(order).toEqual(["dialog.close", "close", "jump"]);
    expect(onJumpToCall).toHaveBeenCalledWith("call-mob");
  });

  it("renders count-only unverified fallback when unknown > 0 has no listed rows and downgrades stale runtime evidence when offline", () => {
    mockViewportWidth(1440);
    const offlineSession = makeTestSession({
      id: "codex:offline",
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 1,
        unknown: 1,
        evidence: "runtime",
      },
    });

    // Header summary downgrades runtime counts to unknown when runtimeLive is false.
    expect(summarizeHeaderTasks(offlineSession, null, [], false)).toEqual({
      activeCount: 0,
      unknownCount: 3,
      finishedCount: 0,
      childPendingCount: 0,
      totalCount: 3,
    });

    // Without snapshot and runtimeLive=false -> drawer shows amber count-only fallback, NEVER "Confirmed active by runtime".
    const { rerender } = render(
      <ActivityDrawer
        open
        session={offlineSession}
        taskSnapshot={null}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        runtimeLive={false}
        onClose={vi.fn()}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("activity-runtime-count-fallback")).toBeNull();
    const fallback = screen.getByTestId("activity-unknown-count-fallback");
    expect(fallback.textContent).toContain("3 unverified tasks");
    expect(fallback.textContent).toContain(
      "Live status is unavailable until the session reconnects.",
    );
    expect(screen.queryByText(/No background commands/)).toBeNull();

    // Online session with transcript-only unknown activity before task_state arrives -> shows count-only unknown fallback.
    const unknownOnlySession = makeTestSession({
      id: "codex:unk-only",
      activity: {
        backgroundRunning: 0,
        subagentsRunning: 0,
        unknown: 2,
        evidence: "transcript",
      },
    });
    rerender(
      <ActivityDrawer
        open
        session={unknownOnlySession}
        taskSnapshot={null}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        runtimeLive
        onClose={vi.fn()}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
      />,
    );
    const onlineFallback = screen.getByTestId(
      "activity-unknown-count-fallback",
    );
    expect(onlineFallback.textContent).toContain("2 unverified tasks");
    expect(onlineFallback.textContent).toContain("No completion recorded");
  });

  it("omits duration for finished tasks lacking both durationMs and endedAt instead of fabricating live wall-clock elapsed time", () => {
    mockViewportWidth(1440);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T10:15:00.000Z"));

    render(
      <ActivityDrawer
        open
        session={makeTestSession()}
        taskSnapshot={makeSnapshot([
          makeTask({
            id: "shell-done-no-end",
            label: "Finished without endedAt",
            state: "completed",
            stateEvidence: "transcript",
            startedAt: "2026-12-31T10:00:00.000Z",
            endedAt: undefined,
            durationMs: undefined,
          }),
        ])}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        onClose={vi.fn()}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
      />,
    );

    const finishedSection = screen.getByTestId("activity-section-finished");
    fireEvent.click(
      within(finishedSection).getByRole("button", { name: /Finished · 1/ }),
    );
    const row = finishedSection.querySelector(
      '[data-task-id="shell-done-no-end"]',
    )!;
    expect(row.textContent).toContain("Completed");
    expect(row.textContent).not.toContain("15m");
  });

  it("makes #root inert and traps Tab/Shift+Tab in overlay mode, and respects #root.inert on Escape in split mode", () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.appendChild(appRoot);

    try {
      mockViewportWidth(1024);
      const trigger = document.createElement("button");
      appRoot.appendChild(trigger);
      trigger.focus();

      const onCloseOverlay = vi.fn();
      const { unmount } = render(
        <ActivityDrawer
          open
          session={makeTestSession()}
          taskSnapshot={makeSnapshot([
            makeTask({ id: "shell-1", originCallId: "call-1" }),
          ])}
          pendingInteractions={[]}
          loadedToolCallIds={new Set(["call-1"])}
          returnFocusTo={trigger}
          onClose={onCloseOverlay}
          onJumpToCall={vi.fn()}
          onJumpToInteraction={vi.fn()}
        />,
      );

      expect(appRoot.inert).toBe(true);
      const drawer = screen.getByTestId("activity-drawer");
      const closeBtn = within(drawer).getByRole("button", {
        name: "Close activity",
      });
      const jumpBtn = within(drawer).getByRole("button", {
        name: "Jump to call",
      });
      const scrollBody = within(drawer).getByRole("region", {
        name: "Activity list",
      });
      expect(scrollBody.getAttribute("tabindex")).toBe("0");
      expect(document.activeElement).toBe(closeBtn);

      // Reverse Tab from first focusable wraps to last focusable inside drawer.
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(jumpBtn);

      // Forward Tab from last focusable wraps back to first focusable inside drawer.
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(closeBtn);

      unmount();
      expect(appRoot.inert).toBe(false);

      // Actionless overlay list: scrollable body remains keyboard-reachable via Tab/Shift+Tab!
      const { unmount: unmountActionless } = render(
        <ActivityDrawer
          open
          session={makeTestSession()}
          taskSnapshot={makeSnapshot([
            makeTask({ id: "shell-no-action", originCallId: undefined }),
          ])}
          pendingInteractions={[]}
          loadedToolCallIds={new Set()}
          returnFocusTo={trigger}
          onClose={onCloseOverlay}
          onJumpToCall={vi.fn()}
          onJumpToInteraction={vi.fn()}
        />,
      );
      const actionlessDrawer = screen.getByTestId("activity-drawer");
      const actionlessClose = within(actionlessDrawer).getByRole("button", {
        name: "Close activity",
      });
      const actionlessBody = within(actionlessDrawer).getByRole("region", {
        name: "Activity list",
      });
      expect(document.activeElement).toBe(actionlessClose);
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(actionlessBody);
      fireEvent.keyDown(document, { key: "Tab" });
      expect(document.activeElement).toBe(actionlessClose);
      unmountActionless();

      // Split mode: ignores Escape while #root is inert (portal modal open), and restores focus when closing from inside split drawer.
      mockViewportWidth(1440);
      const splitTrigger = document.createElement("button");
      appRoot.appendChild(splitTrigger);
      const onCloseSplit = vi.fn();
      render(
        <ActivityDrawer
          open
          session={makeTestSession()}
          taskSnapshot={makeSnapshot([makeTask()])}
          pendingInteractions={[]}
          loadedToolCallIds={new Set()}
          returnFocusTo={splitTrigger}
          onClose={onCloseSplit}
          onJumpToCall={vi.fn()}
          onJumpToInteraction={vi.fn()}
        />,
      );

      appRoot.inert = true;
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onCloseSplit).not.toHaveBeenCalled();

      // Split mode also ignores Escape while a floating [role="menu"] (e.g.
      // SessionActionMenu) is open so Escape closes only the topmost menu.
      appRoot.inert = false;
      const floatingMenu = document.createElement("div");
      floatingMenu.setAttribute("role", "menu");
      const menuItem = document.createElement("button");
      menuItem.setAttribute("role", "menuitem");
      floatingMenu.appendChild(menuItem);
      document.body.appendChild(floatingMenu);
      menuItem.focus();
      fireEvent.keyDown(menuItem, { key: "Escape" });
      expect(onCloseSplit).not.toHaveBeenCalled();
      floatingMenu.remove();

      const splitClose = screen.getByRole("button", { name: "Close activity" });
      splitClose.focus();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onCloseSplit).toHaveBeenCalledWith(true);
      expect(document.activeElement).toBe(splitTrigger);
    } finally {
      appRoot.remove();
    }
  });

  it("renders Open transcript for openable subagents in Running/Unknown/Finished rows and closes mobile dialog before navigating", () => {
    mockViewportWidth(390);
    const callOrder: string[] = [];
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const onClose = vi.fn(() => callOrder.push("close"));
    const onOpenTaskTranscript = vi.fn(() => callOrder.push("open"));
    const session = makeTestSession({ id: "codex:s1", title: "Parent" });
    const snapshot = makeSnapshot([
      makeTask({
        id: "sub-live",
        kind: "subagent",
        nativeTaskId: "child-live",
        label: "Hubble",
        detail: "Review tests",
        childSessionId: "codex:child-live",
        originCallId: "call-live",
        state: "running",
        stateEvidence: "runtime",
        capabilities: {
          stop: false,
          readOutput: false,
          openTranscript: true,
        },
      }),
      makeTask({
        id: "sub-done",
        kind: "subagent",
        nativeTaskId: "child-done",
        label: "Kepler",
        state: "completed",
        stateEvidence: "transcript",
        capabilities: {
          stop: false,
          readOutput: false,
          openTranscript: true,
        },
      }),
    ]);

    render(
      <ActivityDrawer
        open
        session={session}
        isChildView
        subtitle="Nested child"
        taskSnapshot={{ ...snapshot, sessionId: "codex:child-parent" }}
        pendingInteractions={[]}
        loadedToolCallIds={new Set(["call-live"])}
        onClose={onClose}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
        onOpenTaskTranscript={onOpenTaskTranscript}
      />,
    );

    const drawer = screen.getByTestId("activity-drawer") as HTMLDialogElement;
    expect(drawer.getAttribute("data-surface-mode")).toBe("sheet");
    vi.spyOn(drawer, "close").mockImplementation(() => {
      callOrder.push("dialog.close");
      drawer.removeAttribute("open");
    });
    // Child view snapshot with child's sessionId must still be rendered when `isChildView` is true.
    expect(drawer.textContent).toContain("Nested child");
    expect(drawer.textContent).toContain("Hubble");

    // Expanding Finished reveals Open transcript for completed subagents too.
    fireEvent.click(within(drawer).getByRole("button", { name: /Finished/i }));
    const finishedRow = drawer.querySelector('[data-task-id="sub-done"]')!;
    expect(
      within(finishedRow as HTMLElement).getByTestId(
        "activity-open-transcript",
      ),
    ).toBeTruthy();

    const openButtons = within(drawer).getAllByTestId(
      "activity-open-transcript",
    );
    expect(openButtons).toHaveLength(2);
    fireEvent.click(openButtons[0]);
    expect(callOrder).toEqual(["dialog.close", "close"]);
    expect(onOpenTaskTranscript).not.toHaveBeenCalled();

    act(() => {
      const pending = rafCallbacks.splice(0, rafCallbacks.length);
      for (const cb of pending) cb(16);
    });
    expect(callOrder).toEqual(["dialog.close", "close", "open"]);
    expect(onOpenTaskTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "sub-live",
        label: "Hubble",
        childSessionId: "codex:child-live",
        originCallId: "call-live",
      }),
    );

    // Reopen dialog and open the Finished subagent row.
    drawer.setAttribute("open", "");
    fireEvent.click(
      within(finishedRow as HTMLElement).getByTestId(
        "activity-open-transcript",
      ),
    );
    act(() => {
      const pending = rafCallbacks.splice(0, rafCallbacks.length);
      for (const cb of pending) cb(32);
    });
    expect(onOpenTaskTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "sub-done",
        label: "Kepler",
      }),
    );
  });

  it("does not fall back to parent session.activity counts in child view when child taskSnapshot is null", () => {
    mockViewportWidth(1440);
    const parentWithActivity = makeTestSession({
      id: "codex:parent-1",
      title: "Parent",
      activity: {
        backgroundRunning: 2,
        subagentsRunning: 1,
        unknown: 1,
        evidence: "runtime",
      },
    });
    render(
      <ActivityDrawer
        open
        session={parentWithActivity}
        isChildView
        subtitle="Leaf Subagent"
        taskSnapshot={null}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        onClose={vi.fn()}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
      />,
    );
    const drawer = screen.getByTestId("activity-drawer");
    expect(drawer.textContent).not.toContain("2 background commands running");
    expect(drawer.textContent).not.toContain("1 subagent running");
    expect(screen.queryByTestId("activity-runtime-count-fallback")).toBeNull();
    expect(drawer.textContent).toContain(
      "No background commands or subagents recorded for this session.",
    );
  });

  it("exposes View log, Stop (shell), and Interrupt turn (subagent) with loading & inline conflict error handling", async () => {
    mockViewportWidth(1440);
    const session = makeTestSession({ id: "codex:s1", title: "Dev session" });
    const shellTask = makeTask({
      id: "shell-1",
      kind: "shell",
      label: "vite dev",
      state: "running",
      stateEvidence: "runtime",
      capabilities: { stop: true, readOutput: true, openTranscript: false },
    });
    const subagentTask = makeTask({
      id: "sub-1",
      kind: "subagent",
      label: "Hubble",
      state: "running",
      stateEvidence: "runtime",
      activeChildTurnId: "child-turn-9",
      capabilities: { stop: true, readOutput: false, openTranscript: true },
    });
    const finishedShell = makeTask({
      id: "shell-2",
      kind: "shell",
      label: "pnpm build",
      state: "completed",
      stateEvidence: "runtime",
      capabilities: { stop: false, readOutput: true, openTranscript: false },
    });
    const snapshot = makeSnapshot([shellTask, subagentTask, finishedShell]);

    const onOpenTaskOutput = vi.fn();
    const onStopTask = vi
      .fn()
      .mockRejectedValueOnce(new Error("Task state changed; refresh and retry"))
      .mockResolvedValueOnce(undefined);

    render(
      <ActivityDrawer
        open
        session={session}
        taskSnapshot={snapshot}
        pendingInteractions={[]}
        loadedToolCallIds={new Set()}
        runtimeLive
        onClose={vi.fn()}
        onJumpToCall={vi.fn()}
        onJumpToInteraction={vi.fn()}
        onOpenTaskOutput={onOpenTaskOutput}
        onStopTask={onStopTask}
      />,
    );

    const drawer = screen.getByTestId("activity-drawer");
    const shellRow = drawer.querySelector(
      '[data-task-id="shell-1"]',
    ) as HTMLElement;
    const subRow = drawer.querySelector(
      '[data-task-id="sub-1"]',
    ) as HTMLElement;

    // Running shell shows View log + Stop.
    fireEvent.click(within(shellRow).getByTestId("activity-view-log"));
    expect(onOpenTaskOutput).toHaveBeenCalledWith(shellTask);

    const shellStopBtn = within(shellRow).getByTestId("activity-stop-task");
    expect(shellStopBtn.textContent).toContain("Stop");
    fireEvent.click(shellStopBtn);
    expect(onStopTask).toHaveBeenCalledWith(shellTask, snapshot);
    await vi.waitFor(() => {
      expect(
        within(shellRow).getByTestId("activity-stop-error").textContent,
      ).toContain("Task state changed");
    });

    // Running subagent with activeChildTurnId shows Interrupt turn.
    const subStopBtn = within(subRow).getByTestId("activity-stop-task");
    expect(subStopBtn.textContent).toContain("Interrupt turn");
    fireEvent.click(subStopBtn);
    expect(onStopTask).toHaveBeenCalledWith(subagentTask, snapshot);

    // Finished shell also exposes View log when expanded.
    fireEvent.click(within(drawer).getByRole("button", { name: /Finished/i }));
    const finishedRow = drawer.querySelector(
      '[data-task-id="shell-2"]',
    ) as HTMLElement;
    fireEvent.click(within(finishedRow).getByTestId("activity-view-log"));
    expect(onOpenTaskOutput).toHaveBeenCalledWith(finishedShell);
  });
});
