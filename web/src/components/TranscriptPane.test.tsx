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
import type {
  ConnectionState,
  PendingInteraction,
  SessionConfigOptions,
  UnifiedEvent,
  UnifiedSession,
} from "../types";
import { TranscriptPane } from "./TranscriptPane";
import { ReplyDrafts } from "./replyDrafts";
import type { EarlierTurns } from "./useEarlierTurns";
import type { ReadingPosition } from "./useTranscriptScroll";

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

function pane(
  events: UnifiedEvent[],
  options: {
    readingPositions?: Map<string, ReadingPosition>;
    previewCovering?: boolean;
    earlierTurns?: EarlierTurns;
    replayComplete?: boolean;
    history?: React.ComponentProps<typeof TranscriptPane>["history"];
    deliveryReady?: boolean;
    ownerReady?: boolean;
    connectionState?: ConnectionState;
    streamError?: { code: string; message: string };
    onRetryStream?: () => void;
    loading?: boolean;
    session?: UnifiedSession;
    replyDrafts?: ReplyDrafts;
    onSendMessage?: (text: string) => Promise<void>;
    onRespondInteraction?: React.ComponentProps<
      typeof TranscriptPane
    >["onRespondInteraction"];
    configOptions?: SessionConfigOptions | null;
    onRenameSession?: (
      sessionId: string,
      title: string,
    ) => Promise<UnifiedSession>;
  } = {},
) {
  const session = options.session ?? makeSession();
  return (
    <TranscriptPane
      readingPositions={options.readingPositions}
      previewCovering={options.previewCovering}
      earlierTurns={options.earlierTurns}
      replayComplete={options.replayComplete}
      history={options.history}
      deliveryReady={options.deliveryReady}
      ownerReady={options.ownerReady ?? true}
      session={session}
      replyDrafts={options.replyDrafts}
      configOptions={options.configOptions}
      events={events}
      pendingInteractions={session.pendingInteractions ?? []}
      loading={options.loading ?? false}
      connectionState={options.connectionState ?? "connected"}
      streamError={options.streamError}
      onRetryStream={options.onRetryStream}
      globalConnectionState="connected"
      podiumSettings={null}
      onBackMobile={vi.fn()}
      onRenameSession={options.onRenameSession}
      onRefreshSession={vi.fn()}
      onSendMessage={options.onSendMessage ?? vi.fn()}
      onInterruptTurn={vi.fn()}
      onRespondInteraction={options.onRespondInteraction ?? vi.fn()}
      onToggleAwayMode={vi.fn()}
      onOpenRemoteApprovalModal={vi.fn()}
    />
  );
}

function renderPane(...args: Parameters<typeof pane>) {
  return render(pane(...args));
}

it("shows a Codex error once outside the collapsed work log and keeps it after recovery", () => {
  const ts = "2026-12-15T12:00:00Z";
  const error = "413 failed to parse request";
  const events: UnifiedEvent[] = [
    {
      type: "user_message",
      seq: 1,
      ts,
      id: "first",
      turnId: "one",
      text: "First prompt",
    },
    {
      type: "tool_call",
      seq: 2,
      ts,
      callId: "c",
      name: "Shell",
      kind: "command",
      status: "done",
    },
    {
      type: "turn_status",
      seq: 3,
      ts,
      turnId: "one",
      status: "idle",
      error,
      completion: { outcome: "failed" },
    },
  ];
  const { rerender } = renderPane(events, {
    session: makeSession({
      status: "error",
      controlMode: "managed",
      lastError: "Codex turn failed",
    }),
  });
  const errorText = screen.getByText(error);
  const errorBlock = errorText.closest("[data-reading-key='error:one']")!;
  expect(errorText.closest("details")).toBeNull();
  expect(errorText.closest("[role='status']")).toBeNull();
  expect(errorBlock.textContent).toContain("Error:");
  expect(errorBlock.querySelector("time")?.getAttribute("datetime")).toBe(ts);
  expect(
    errorBlock.querySelector("button[aria-label='Copy message']"),
  ).toBeTruthy();
  expect(screen.queryByTestId("session-last-error-banner")).toBeNull();
  // A different session.lastError (e.g. process crash) is not masked by an earlier turn_error.
  rerender(
    pane(events, {
      session: makeSession({
        status: "error",
        controlMode: "managed",
        lastError: "Codex app-server exited unexpectedly",
      }),
    }),
  );
  expect(screen.getByTestId("session-last-error-banner").textContent).toContain(
    "Codex app-server exited unexpectedly",
  );
  // A generic "Codex turn failed" on a newer turn with no visible blocks is not masked by turn one's error
  // (including when the prior inline error had no turnId).
  rerender(
    pane(
      [
        {
          type: "user_message",
          seq: 1,
          ts,
          id: "first",
          turnId: "one",
          text: "First prompt",
        },
        { type: "turn_status", seq: 3, ts, status: "idle", error },
        { type: "turn_status", seq: 4, ts, turnId: "two", status: "running" },
      ],
      {
        session: makeSession({
          status: "error",
          controlMode: "managed",
          lastError: "Codex turn failed",
        }),
      },
    ),
  );
  expect(screen.getByTestId("session-last-error-banner").textContent).toContain(
    "Codex turn failed",
  );
  rerender(
    pane([
      ...events,
      { type: "user_message", seq: 4, ts, id: "second", text: "Next prompt" },
      { type: "turn_status", seq: 5, ts, turnId: "two", status: "idle" },
    ]),
  );
  expect(
    screen
      .getByText(error)
      .compareDocumentPosition(screen.getByText("Next prompt")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it("announces only newly arriving Codex turn_error blocks after replay completes", () => {
  const ts = "2026-12-15T12:00:00Z";
  const initialEvents: UnifiedEvent[] = [
    { type: "user_message", seq: 1, ts, id: "u1", text: "Old prompt" },
    {
      type: "turn_status",
      seq: 2,
      ts,
      turnId: "t1",
      status: "idle",
      error: "413 old failure",
    },
  ];
  const { rerender } = renderPane(initialEvents, { replayComplete: false });
  const announcer = screen.getByTestId("live-turn-error-announcer");
  expect(announcer.textContent).toBe("");

  // Completing replay with historical error stays silent.
  rerender(pane(initialEvents, { replayComplete: true }));
  expect(announcer.textContent).toBe("");

  // A new live error arriving after replay completes is announced.
  const firstLive = [
    ...initialEvents,
    {
      type: "user_message" as const,
      seq: 3,
      ts,
      id: "u2",
      text: "Live prompt",
    },
    {
      type: "turn_status" as const,
      seq: 4,
      ts,
      turnId: "t2",
      status: "idle" as const,
      error: "429 rate limited",
    },
  ];
  rerender(pane(firstLive, { replayComplete: true }));
  expect(announcer.textContent).toBe("Error: 429 rate limited");
  const firstSpan = announcer.querySelector("span");

  // A second live failure with identical text remounts the span so screen readers re-announce it,
  // and a delayed earlier-turn error inserted before a newer prompt is also announced.
  rerender(
    pane(
      [
        ...firstLive,
        { type: "turn_status", seq: 5, ts, turnId: "t3", status: "running" },
        { type: "user_message", seq: 6, ts, id: "u3", text: "Third prompt" },
        {
          type: "turn_status",
          seq: 7,
          ts,
          turnId: "t2",
          status: "idle",
          error: "429 rate limited",
        },
      ],
      { replayComplete: true },
    ),
  );
  expect(announcer.textContent).toBe("Error: 429 rate limited");
  expect(announcer.querySelector("span")).not.toBe(firstSpan);
});

it("does not announce historical errors loaded via earlier turns after an error-free opening window", () => {
  const ts = "2026-12-15T12:00:00Z";
  const openingEvents: UnifiedEvent[] = [
    { type: "user_message", seq: 20, ts, id: "u2", text: "Recent prompt" },
    { type: "assistant_text", seq: 21, ts, id: "a2", text: "Recent reply" },
  ];
  const { rerender } = renderPane(openingEvents, { replayComplete: false });
  const announcer = screen.getByTestId("live-turn-error-announcer");
  rerender(pane(openingEvents, { replayComplete: true }));
  expect(announcer.textContent).toBe("");

  // Prepending an older page containing a historical turn_error (seq < 21) stays quiet.
  const withEarlierHistory: UnifiedEvent[] = [
    { type: "user_message", seq: 1, ts, id: "u1", text: "Old prompt" },
    {
      type: "turn_status",
      seq: 2,
      ts,
      turnId: "t1",
      status: "idle",
      error: "413 old historical error",
    },
    ...openingEvents,
  ];
  rerender(pane(withEarlierHistory, { replayComplete: true }));
  expect(announcer.textContent).toBe("");

  // Appending a genuinely new live error (seq > 21) is announced.
  rerender(
    pane(
      [
        ...withEarlierHistory,
        { type: "user_message", seq: 22, ts, id: "u3", text: "New prompt" },
        {
          type: "turn_status",
          seq: 23,
          ts,
          turnId: "t3",
          status: "idle",
          error: "503 live error",
        },
      ],
      { replayComplete: true },
    ),
  );
  expect(announcer.textContent).toBe("Error: 503 live error");
});

it("keeps the active turn work log intact when a delayed earlier Codex turn fails", () => {
  const ts = "2026-12-15T12:00:00Z";
  const events: UnifiedEvent[] = [
    { type: "turn_status", seq: 1, ts, turnId: "turn-a", status: "running" },
    {
      type: "user_message",
      seq: 2,
      ts,
      id: "u1",
      text: "First prompt",
    },
    { type: "turn_status", seq: 3, ts, turnId: "turn-b", status: "running" },
    {
      type: "user_message",
      seq: 4,
      ts,
      id: "u2",
      text: "Second prompt",
    },
    {
      type: "tool_call",
      seq: 5,
      ts,
      turnId: "turn-b",
      callId: "c1",
      name: "Shell",
      kind: "command",
      status: "running",
    },
    {
      type: "turn_status",
      seq: 6,
      ts,
      turnId: "turn-a",
      status: "idle",
      error: "413 Turn A failed",
    },
    {
      type: "tool_call",
      seq: 7,
      ts,
      turnId: "turn-b",
      callId: "c2",
      name: "Shell",
      kind: "command",
      status: "running",
    },
  ];
  const { container } = renderPane(events, {
    session: makeSession({ status: "running", activeTurnId: "turn-b" }),
  });
  expect(screen.getByText("413 Turn A failed")).toBeTruthy();
  // Both tool calls from turn-b remain grouped in a single active work log.
  expect(container.querySelectorAll("[data-reading-group]")).toHaveLength(1);
});

it("keeps recorded errors visible across drivers", () => {
  const ts = "2026-12-15T12:00:00Z";
  const events: UnifiedEvent[] = [
    { type: "user_message", seq: 1, ts, id: "u1", text: "Hello" },
    {
      type: "turn_status",
      seq: 2,
      ts,
      turnId: "t1",
      status: "idle",
      error: "Claude error text",
    },
  ];
  renderPane(events, {
    session: makeSession({ id: "claude:1", agentId: "claude" }),
  });
  expect(screen.getByText("Claude error text")).toBeTruthy();
});

it("keeps healthy session headers focused on the agent and folder", () => {
  const { container, rerender } = renderPane([]);
  const header = container.querySelector("header")!;
  expect(header.textContent).toContain("workspace/demo");
  expect(header.textContent).toContain("Codex CLI");
  expect(header.textContent).not.toMatch(/Live watch|interactive|Connected/i);
  expect(header.textContent?.trim()).not.toMatch(/·$/);
  rerender(pane([], { session: makeSession({ controlMode: "managed" }) }));
  expect(header.textContent).not.toContain("Managed");
  expect(screen.getByTitle("Managed by Podium")).toBeTruthy();
});

it("shows a single interruption notice and clears it on recovery", () => {
  const onRetryStream = vi.fn();
  const { rerender } = renderPane([], {
    connectionState: "reconnecting",
    loading: true,
    onRetryStream,
  });
  expect(screen.queryByText(/Reconnecting/)).toBeNull();
  rerender(pane([], { connectionState: "reconnecting", onRetryStream }));
  const reconnecting = screen.getByTestId("session-reconnecting-banner");
  expect(reconnecting.textContent).toBe("Reconnecting…");
  expect(reconnecting.className).toContain("bg-slate-100");
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  rerender(pane([], { connectionState: "offline", onRetryStream }));
  const offline = screen.getByTestId("session-offline-banner");
  expect(offline.textContent).toContain("Session offline");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(onRetryStream).toHaveBeenCalledTimes(1);
  rerender(
    pane([], {
      connectionState: "offline",
      onRetryStream,
      streamError: {
        code: "endpoint_unreachable",
        message: "The remote host is unavailable.",
      },
    }),
  );
  expect(screen.queryByText("Session offline")).toBeNull();
  expect(screen.getByText("The remote host is unavailable.")).toBeTruthy();
  rerender(pane([], { onRetryStream }));
  expect(
    screen.queryByText(
      /Session offline|Reconnecting|remote host is unavailable/,
    ),
  ).toBeNull();
});

it("keeps a question through reconnect but retires its answers when the question changes", () => {
  const drafts = new ReplyDrafts();
  const session = makeSession({
    status: "waiting_question",
    controlMode: "managed",
  });
  const show = (title: string, replayComplete = true, ownerReady = true) =>
    pane([], {
      session: {
        ...session,
        pendingInteractions: [
          {
            sessionId: session.id,
            requestId: "stable",
            ts: session.updatedAt,
            kind: "user_input",
            title: "Question",
            questions: [
              {
                id: "constructor",
                header: "Folder",
                question: title,
                options: [],
              },
            ],
          },
        ],
      },
      replayComplete,
      ownerReady,
      replyDrafts: drafts,
    });
  const view = render(show("Which folder?"));
  fireEvent.change(screen.getByLabelText("Which folder?"), {
    target: { value: "docs" },
  });
  view.rerender(show("Which folder?", false));
  expect(screen.queryByLabelText("Which folder?")).toBeNull();
  view.rerender(show("Which folder?", true, false));
  expect(screen.queryByLabelText("Which folder?")).toBeNull();
  view.rerender(show("Which folder?"));
  expect(screen.getByLabelText("Which folder?")).toHaveProperty(
    "value",
    "docs",
  );
  view.rerender(show("Which file?"));
  expect(drafts.hasUnsavedWork()).toBe(false);
  view.rerender(show("Which folder?"));
  expect(screen.getByLabelText("Which folder?")).toHaveProperty("value", "");
});

describe("Recorded Codex questions", () => {
  const ts = "2026-12-15T16:30:00Z";
  const call: UnifiedEvent = {
    type: "tool_call",
    callId: "call_1",
    name: "request_user_input_async",
    seq: 1,
    ts,
    status: "running",
    kind: "other",
    input: {
      questions: [
        { title: "Update `settings.json`?", options: ["Yes", "No"] },
        { title: "Which folder?" },
      ],
    },
  };
  const text = "Update `settings.json`?\n- Yes\n- No\n\nWhich folder?";
  const message: UnifiedEvent = {
    type: "assistant_text",
    id: "call_1",
    phase: "final",
    seq: 2,
    ts,
    text,
  };
  const accepted: UnifiedEvent = {
    type: "tool_result",
    callId: "call_1",
    seq: 3,
    ts,
    output: '{"accepted":true}',
  };

  it("restores the same live Codex question after remount and drops answers after submission", async () => {
    const session = makeSession({
      source: "desktop",
      status: "waiting_question",
      observedRequestId: "call_1",
      lockState: "busy",
      externalReplyToken: "one-use",
      capabilities: {
        ...makeSession().capabilities,
        replyToExternalSession: true,
        sendMessage: false,
      },
    });
    const replyDrafts = new ReplyDrafts();
    const options = {
      session,
      replyDrafts,
      ownerReady: true,
      deliveryReady: true,
      onSendMessage: vi.fn().mockResolvedValue(undefined),
    };
    const view = renderPane([call, message, accepted], options);
    expect(screen.getByText("Question 1 of 2")).toBeTruthy();
    const custom1 = screen.getByLabelText("Custom answer 1");
    fireEvent.change(custom1, { target: { value: "Temporary" } });
    fireEvent.change(custom1, { target: { value: "" } });
    expect(replyDrafts.hasUnsavedWork()).toBe(false);
    // Picking an option on Q1 automatically advances to Q2.
    fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
    expect(screen.getByText("Question 2 of 2")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Custom answer 2"), {
      target: { value: "Keep this" },
    });
    view.unmount();
    const resumed = renderPane([call, message, accepted], {
      ...options,
      deliveryReady: false,
      session: { ...session, status: "idle", externalReplyToken: undefined },
    });
    expect(replyDrafts.hasUnsavedWork()).toBe(true);
    resumed.rerender(pane([call, message, accepted], options));
    expect(screen.getByText("Question 2 of 2")).toBeTruthy();
    expect(screen.getByLabelText("Custom answer 2")).toHaveProperty(
      "value",
      "Keep this",
    );
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(
      screen
        .getByRole("button", { name: /^Yes$/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    // Keyboard focus alone keeps the preset selection; clicking "Other answer…" clears it immediately.
    const otherInput = screen.getByLabelText("Custom answer 1");
    fireEvent.focus(otherInput);
    expect(
      screen
        .getByRole("button", { name: /^Yes$/ })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.pointerDown(otherInput);
    expect(
      screen
        .getByRole("button", { name: /^Yes$/ })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.queryByRole("button", { name: "Queue answer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
    expect(screen.getByText("Question 2 of 2")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Queue answer" }));
    });
    expect(replyDrafts.hasUnsavedWork()).toBe(false);
  });

  it.each([false, true])(
    "keeps a pending answer and its outcome across a detour (uncertain %s)",
    async (uncertain) => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const send = vi.fn(async () => {
        await pending;
        if (uncertain) throw new Error("lost connection");
      });
      const session = makeSession({
        source: "desktop",
        status: "waiting_question",
        observedRequestId: "call_1",
        externalReplyToken: "one-use",
        capabilities: {
          ...makeSession().capabilities,
          replyToExternalSession: true,
          sendMessage: false,
        },
      });
      const options = {
        session,
        replyDrafts: new ReplyDrafts(),
        ownerReady: true,
        deliveryReady: true,
        onSendMessage: send,
      };
      const open = () => renderPane([call, message, accepted], options);
      const view = open();
      fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
      fireEvent.change(screen.getByLabelText("Custom answer 2"), {
        target: { value: "keep" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Queue answer" }));
      view.unmount();
      const restored = open();
      const retry = screen.queryByRole("button", { name: "Queue answer" });
      if (retry) fireEvent.click(retry);
      await act(async () => finish());
      expect(send).toHaveBeenCalledOnce();
      restored.unmount();
      const locked = renderPane([call, message, accepted], {
        ...options,
        session: {
          ...session,
          status: "idle",
          lockState: "busy",
          externalReplyToken: undefined,
          externalReplyContext: "consumed",
        },
      });
      expect(screen.queryByRole("button", { name: "Queue answer" })).toBeNull();
      expect(screen.queryByLabelText("Custom answer 2")).toBeNull();
      expect(
        screen.getByText(
          uncertain ? /Delivery unconfirmed/ : /Answer queued in Codex Desktop/,
        ),
      ).toBeTruthy();
      locked.unmount();
      const refreshed = open();
      expect(options.replyDrafts.hasUnsavedWork()).toBe(uncertain);
      if (uncertain) {
        expect(screen.getByText(/Delivery unconfirmed/)).toBeTruthy();
        expect(screen.getByLabelText("Custom answer 2")).toHaveProperty(
          "value",
          "keep",
        );
        fireEvent.change(screen.getByLabelText("Custom answer 2"), {
          target: { value: "edited" },
        });
        expect(
          screen.getByRole("button", { name: "Queue answer" }),
        ).toHaveProperty("disabled", true);
        fireEvent.click(screen.getByText("Enable retry"));
        expect(
          screen.getByRole("button", { name: "Queue answer" }),
        ).toHaveProperty("disabled", false);
        expect(send).toHaveBeenCalledOnce();
      } else {
        expect(
          screen.getByText("Answer queued in Codex Desktop."),
        ).toBeTruthy();
        expect(
          screen.queryByRole("button", { name: "Queue answer" }),
        ).toBeNull();
      }
      refreshed.rerender(
        pane([call, message, accepted], {
          ...options,
          session: { ...session, status: "idle", observedRequestId: undefined },
        }),
      );
      expect(options.replyDrafts.hasUnsavedWork()).toBe(false);
      expect(screen.queryByText(/Answer queued in Codex Desktop/)).toBeNull();
    },
  );

  it("keeps a rejected Desktop answer visible without re-enabling a consumed offer", async () => {
    const session = makeSession({
      source: "desktop",
      status: "waiting_question",
      observedRequestId: "call_1",
      externalReplyToken: "one-use",
      capabilities: {
        ...makeSession().capabilities,
        replyToExternalSession: true,
      },
    });
    const opts = {
      session,
      deliveryReady: true,
      replyDrafts: new ReplyDrafts(),
      onSendMessage: vi
        .fn()
        .mockRejectedValue(
          new ApiError(409, "Refresh this session before sending again"),
        ),
    };
    const view = renderPane([call, message, accepted], opts);
    fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
    fireEvent.change(screen.getByLabelText("Custom answer 2"), {
      target: { value: "docs" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Queue answer" }));
    await screen.findByText("Refresh this session before sending again");
    view.rerender(
      pane([call, message, accepted], {
        ...opts,
        session: {
          ...session,
          externalReplyToken: undefined,
          lockState: "busy",
        },
      }),
    );
    expect(
      screen.getByText("Refresh this session before sending again"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Queue answer" })).toBeNull();
    expect(opts.onSendMessage).toHaveBeenCalledOnce();
  });

  it("queues just the latest observed question with stable answer IDs and never changes the composer draft", async () => {
    const session = makeSession({
      source: "desktop",
      status: "waiting_question",
      observedRequestId: "call_1",
      lockState: "busy",
      externalReplyToken: "one-use",
      capabilities: {
        ...makeSession().capabilities,
        replyToExternalSession: true,
        sendMessage: false,
      },
    });
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const replyDrafts = new ReplyDrafts();
    replyDrafts.edit(session.id, "Separate draft");
    const options = {
      session,
      onSendMessage,
      replyDrafts,
      ownerReady: true,
      deliveryReady: true,
    };
    const { rerender } = renderPane([call, message, accepted], options);
    expect(screen.getByText("Question 1 of 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty(
      "disabled",
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(screen.getByText("Question 2 of 2")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Queue answer" });
    expect(submit).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Custom answer 2"), {
      target: { value: "Sample <one>" },
    });
    await act(async () => {
      fireEvent.click(submit);
      fireEvent.click(submit);
    });
    expect(onSendMessage).toHaveBeenCalledTimes(1);
    const [text, mode, token] = onSendMessage.mock.calls[0];
    expect(mode).toBe("externalReply");
    expect(token).toBe("one-use");
    const answers = JSON.parse(text.split("\n")[1]);
    expect(answers.map((r: { answer: string }) => r.answer)).toEqual([
      "Yes",
      "Sample <one>",
    ]);
    expect(JSON.parse(answers[1].questionItemId)).toEqual([
      "request_user_input_async",
      "call_1",
      1,
    ]);
    expect(screen.getByText("Answer queued in Codex Desktop.")).toBeTruthy();
    expect(screen.getByLabelText("Message input")).toHaveProperty(
      "value",
      "Separate draft",
    );
    rerender(
      pane(
        [
          call,
          message,
          accepted,
          { type: "user_message", id: "later", text, ts, seq: 4 },
        ],
        options,
      ),
    );
    expect(screen.queryByRole("button", { name: "Queue answer" })).toBeNull();
  });

  it.each(["discovered", "managed"] as const)(
    "keeps an idle %s session question read-only without a completed turn signal, and submits via start once the turn completes",
    async (controlMode) => {
      const onSendMessage = vi.fn().mockResolvedValue(undefined);
      const session = makeSession({
        controlMode,
        status: "idle",
        externalReplyToken: controlMode === "discovered" ? "idle" : undefined,
        capabilities: {
          ...makeSession().capabilities,
          replyToExternalSession: controlMode === "discovered",
        },
      });
      const { rerender } = renderPane([call, message], {
        session,
        onSendMessage,
        ownerReady: true,
        deliveryReady: true,
      });
      expect(
        screen.queryByRole("button", { name: /^(Submit|Queue answer|Next)$/ }),
      ).toBeNull();
      expect(screen.queryByLabelText("Custom answer 1")).toBeNull();
      // An aborted trailing turn must also remain read-only.
      rerender(
        pane(
          [
            call,
            message,
            accepted,
            { type: "turn_status", status: "idle", aborted: true, seq: 4, ts },
          ],
          {
            session,
            onSendMessage,
            ownerReady: true,
            deliveryReady: true,
          },
        ),
      );
      expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
      expect(screen.queryByLabelText("Custom answer 1")).toBeNull();
      // Once the turn finishes idle with no user reply, the card becomes interactive.
      const completed: UnifiedEvent[] = [
        call,
        message,
        accepted,
        { type: "turn_status", status: "idle", seq: 4, ts },
      ];
      rerender(
        pane(completed, {
          session,
          onSendMessage,
          ownerReady: true,
          deliveryReady: true,
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
      fireEvent.change(screen.getByLabelText("Custom answer 2"), {
        target: { value: "src" },
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: controlMode === "discovered" ? "Queue answer" : "Submit",
          }),
        );
      });
      expect(onSendMessage).toHaveBeenCalledWith(
        expect.stringContaining("call_1"),
        controlMode === "discovered" ? "externalReply" : "start",
        ...(controlMode === "discovered" ? ["idle"] : []),
      );
    },
  );

  it("submits a single-question async Codex prompt immediately on option click", async () => {
    const singleCall: UnifiedEvent = {
      type: "tool_call",
      callId: "call_single",
      name: "request_user_input_async",
      seq: 1,
      ts,
      status: "running",
      kind: "other",
      input: {
        questions: [{ title: "Continue?", options: ["Yes", "No"] }],
      },
    };
    const singleMessage: UnifiedEvent = {
      type: "assistant_text",
      id: "call_single",
      phase: "final",
      seq: 2,
      ts,
      text: "Continue?\n- Yes\n- No",
    };
    const singleAccepted: UnifiedEvent = {
      type: "tool_result",
      callId: "call_single",
      seq: 3,
      ts,
      output: '{"accepted":true}',
    };
    const idle: UnifiedEvent = {
      type: "turn_status",
      status: "idle",
      seq: 4,
      ts,
    };
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    renderPane([singleCall, singleMessage, singleAccepted, idle], {
      session: makeSession({ controlMode: "discovered", status: "idle" }),
      onSendMessage,
      ownerReady: true,
      deliveryReady: true,
    });
    expect(screen.queryByText(/Question 1 of/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Yes$/ }));
    });
    expect(onSendMessage).toHaveBeenCalledOnce();
    const [replyText, mode] = onSendMessage.mock.calls[0];
    expect(mode).toBe("start");
    expect(JSON.parse(replyText.split("\n")[1])).toEqual([
      {
        questionItemId: JSON.stringify([
          "request_user_input_async",
          "call_single",
          0,
        ]),
        question: "Continue?",
        answer: "Yes",
      },
    ]);
  });

  it("merges multiple request_user_input_async calls in one turn into a stepped prompt and serializes each callId", async () => {
    const opener: UnifiedEvent = {
      type: "user_message",
      id: "u1",
      seq: 1,
      ts,
      turnId: "t1",
      text: "Prepare release",
    };
    const editCall: UnifiedEvent = {
      type: "tool_call",
      callId: "edit_1",
      name: "apply_patch",
      seq: 2,
      ts,
      turnId: "t1",
      status: "running",
      kind: "file_edit",
      input: {
        patch:
          "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch",
      },
    };
    const editResult: UnifiedEvent = {
      type: "tool_result",
      callId: "edit_1",
      seq: 3,
      ts,
      turnId: "t1",
      output: "Success. Updated the following files:\nM src/app.ts",
    };
    const call1: UnifiedEvent = {
      type: "tool_call",
      callId: "call_a",
      name: "request_user_input_async",
      seq: 4,
      ts,
      turnId: "t1",
      status: "running",
      kind: "other",
      input: { questions: [{ title: "Target?", options: ["Local", "CI"] }] },
    };
    const msg1: UnifiedEvent = {
      type: "assistant_text",
      id: "call_a",
      phase: "final",
      seq: 5,
      ts,
      turnId: "t1",
      text: "Target?\n- Local\n- CI",
    };
    const res1: UnifiedEvent = {
      type: "tool_result",
      callId: "call_a",
      seq: 6,
      ts,
      turnId: "t1",
      output: '{"accepted":true}',
    };
    const call2: UnifiedEvent = {
      type: "tool_call",
      callId: "call_b",
      name: "request_user_input_async",
      seq: 7,
      ts,
      turnId: "t1",
      status: "running",
      kind: "other",
      input: { questions: [{ title: "Format?", options: ["JSON", "Text"] }] },
    };
    const msg2: UnifiedEvent = {
      type: "assistant_text",
      id: "call_b",
      phase: "final",
      seq: 8,
      ts,
      turnId: "t1",
      text: "Format?\n- JSON\n- Text",
    };
    const res2: UnifiedEvent = {
      type: "tool_result",
      callId: "call_b",
      seq: 9,
      ts,
      turnId: "t1",
      output: '{"accepted":true}',
    };
    const done: UnifiedEvent = {
      type: "turn_status",
      status: "idle",
      seq: 10,
      ts,
      turnId: "t1",
      completion: { outcome: "completed", durationMs: 2000 },
    };
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    renderPane(
      [
        opener,
        editCall,
        editResult,
        call1,
        msg1,
        res1,
        call2,
        msg2,
        res2,
        done,
      ],
      {
        session: makeSession({ controlMode: "discovered", status: "idle" }),
        onSendMessage,
        ownerReady: true,
        deliveryReady: true,
      },
    );
    expect(screen.getByText(/Files changed · 1/)).toBeTruthy();
    expect(
      screen.getAllByRole("group", { name: "Codex questions" }),
    ).toHaveLength(1);
    const clipboard = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    const copyButtons = screen.getAllByRole("button", { name: "Copy message" });
    await act(async () => {
      fireEvent.click(copyButtons[copyButtons.length - 1]);
    });
    expect(clipboard).toHaveBeenCalledWith(`${msg1.text}\n\n${msg2.text}`);
    clipboard.mockRestore();
    expect(screen.getByText("Question 1 of 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(screen.getByText("Question 2 of 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^JSON$/ }));
    expect(onSendMessage).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(onSendMessage).toHaveBeenCalledOnce();
    const [replyText, mode] = onSendMessage.mock.calls[0];
    expect(mode).toBe("start");
    expect(JSON.parse(replyText.split("\n")[1])).toEqual([
      {
        questionItemId: JSON.stringify([
          "request_user_input_async",
          "call_a",
          0,
        ]),
        question: "Target?",
        answer: "CI",
      },
      {
        questionItemId: JSON.stringify([
          "request_user_input_async",
          "call_b",
          0,
        ]),
        question: "Format?",
        answer: "JSON",
      },
    ]);
  });

  it("keeps idle Codex async questions read-only when completion outcome is failed or interrupted", () => {
    const events: UnifiedEvent[] = [
      {
        type: "tool_call",
        callId: "call_failed",
        name: "request_user_input_async",
        seq: 1,
        ts,
        turnId: "t_fail",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Deploy?", options: ["Yes", "No"] }] },
      },
      {
        type: "assistant_text",
        id: "call_failed",
        phase: "final",
        seq: 2,
        ts,
        turnId: "t_fail",
        text: "Deploy?\n- Yes\n- No",
      },
      {
        type: "tool_result",
        callId: "call_failed",
        seq: 3,
        ts,
        turnId: "t_fail",
        output: '{"accepted":true}',
      },
      {
        type: "turn_status",
        status: "idle",
        seq: 4,
        ts,
        turnId: "t_fail",
        completion: { outcome: "failed" },
      },
    ];
    renderPane(events, {
      session: makeSession({ controlMode: "discovered", status: "idle" }),
      onSendMessage: vi.fn(),
      ownerReady: true,
      deliveryReady: true,
    });
    expect(screen.queryByRole("button", { name: /^Yes$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();
  });

  it("preserves an in-flight joined Codex draft when a session update announces the next call before its transcript arrives", async () => {
    const replyDrafts = new ReplyDrafts();
    const events: UnifiedEvent[] = [
      {
        type: "tool_call",
        callId: "call_a",
        name: "request_user_input_async",
        seq: 1,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Target?", options: ["Local", "CI"] }] },
      },
      {
        type: "assistant_text",
        id: "call_a",
        phase: "final",
        seq: 2,
        ts,
        turnId: "t1",
        text: "Target?\n- Local\n- CI",
      },
      {
        type: "tool_result",
        callId: "call_a",
        seq: 3,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
      {
        type: "tool_call",
        callId: "call_b",
        name: "request_user_input_async",
        seq: 4,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Format?", options: ["JSON", "Text"] }] },
      },
      {
        type: "assistant_text",
        id: "call_b",
        phase: "final",
        seq: 5,
        ts,
        turnId: "t1",
        text: "Format?\n- JSON\n- Text",
      },
      {
        type: "tool_result",
        callId: "call_b",
        seq: 6,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    let resolveSend!: () => void;
    const onSendMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const managedSession = (observedRequestId: string) =>
      makeSession({
        controlMode: "managed",
        status: "waiting_question",
        observedRequestId,
        activeTurnId: "t1",
        capabilities: {
          ...makeSession().capabilities,
          steerTurn: true,
        },
      });
    const { rerender } = renderPane(events, {
      replyDrafts,
      session: managedSession("call_b"),
      onSendMessage,
      ownerReady: true,
      deliveryReady: true,
    });
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^JSON$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onSendMessage).toHaveBeenCalledOnce();
    const joinedSignature = JSON.stringify([
      {
        title: "Target?",
        options: ["Local", "CI"],
      },
      {
        title: "Format?",
        options: ["JSON", "Text"],
      },
    ]);
    // Session update announces call_c before call_c's transcript block arrives.
    rerender(
      pane(events, {
        replyDrafts,
        session: managedSession("call_c"),
        onSendMessage,
        ownerReady: true,
        deliveryReady: true,
      }),
    );
    expect(
      replyDrafts.readRequest("codex:s1", "call_a+call_b", joinedSignature)
        ?.phase,
    ).toBe("sending");
    await act(async () => {
      resolveSend();
    });
    expect(
      replyDrafts.readRequest("codex:s1", "call_a+call_b", joinedSignature)
        ?.phase,
    ).toBe("sent");
  });

  it("keeps delivery-unconfirmed warning visible and blocks resubmission when call_c arrives after an uncertain call_a+call_b reply", async () => {
    const replyDrafts = new ReplyDrafts();
    const eventsAB: UnifiedEvent[] = [
      {
        type: "tool_call",
        callId: "call_a",
        name: "request_user_input_async",
        seq: 1,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Target?", options: ["Local", "CI"] }] },
      },
      {
        type: "assistant_text",
        id: "call_a",
        phase: "final",
        seq: 2,
        ts,
        turnId: "t1",
        text: "Target?\n- Local\n- CI",
      },
      {
        type: "tool_result",
        callId: "call_a",
        seq: 3,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
      {
        type: "tool_call",
        callId: "call_b",
        name: "request_user_input_async",
        seq: 4,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Format?", options: ["JSON", "Text"] }] },
      },
      {
        type: "assistant_text",
        id: "call_b",
        phase: "final",
        seq: 5,
        ts,
        turnId: "t1",
        text: "Format?\n- JSON\n- Text",
      },
      {
        type: "tool_result",
        callId: "call_b",
        seq: 6,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    const eventsABC: UnifiedEvent[] = [
      ...eventsAB,
      {
        type: "tool_call",
        callId: "call_c",
        name: "request_user_input_async",
        seq: 7,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Color?", options: ["Blue", "Green"] }] },
      },
      {
        type: "assistant_text",
        id: "call_c",
        phase: "final",
        seq: 8,
        ts,
        turnId: "t1",
        text: "Color?\n- Blue\n- Green",
      },
      {
        type: "tool_result",
        callId: "call_c",
        seq: 9,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    let rejectSend!: (err: Error) => void;
    const onSendMessage = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectSend = reject;
        }),
    );
    const managedSession = (observedRequestId: string) =>
      makeSession({
        controlMode: "managed",
        status: "waiting_question",
        observedRequestId,
        activeTurnId: "t1",
        capabilities: {
          ...makeSession().capabilities,
          steerTurn: true,
        },
      });
    const { rerender } = renderPane(eventsAB, {
      replyDrafts,
      session: managedSession("call_b"),
      onSendMessage,
      ownerReady: true,
      deliveryReady: true,
    });
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^JSON$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(onSendMessage).toHaveBeenCalledOnce();

    // call_c arrives while call_a+call_b is still in flight — form must show
    // Sending answer… and must not render a fresh enabled form.
    rerender(
      pane(eventsABC, {
        replyDrafts,
        session: managedSession("call_c"),
        onSendMessage,
        ownerReady: true,
        deliveryReady: true,
      }),
    );
    expect(screen.getByText(/Sending answer/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Submit" })).toBeNull();

    // Submission fails with an uncertain transport error.
    await act(async () => {
      rejectSend(new TypeError("Failed to fetch"));
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Delivery unconfirmed",
    );
    // Walk through the merged 3-question form — Submit must stay disabled until
    // the user explicitly clicks "Enable retry".
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^JSON$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Blue$/ }));
    const submitBtn = screen.getByRole("button", {
      name: "Submit",
    }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Explicit review clears the overlap uncertainty and unlocks Submit.
    fireEvent.click(screen.getByRole("button", { name: "Enable retry" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Submit" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  it("does not apply a settled sent receipt from call_a+call_b to newly arrived call_c", async () => {
    const replyDrafts = new ReplyDrafts();
    const eventsAB: UnifiedEvent[] = [
      {
        type: "tool_call",
        callId: "call_a",
        name: "request_user_input_async",
        seq: 1,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Target?", options: ["Local", "CI"] }] },
      },
      {
        type: "assistant_text",
        id: "call_a",
        phase: "final",
        seq: 2,
        ts,
        turnId: "t1",
        text: "Target?\n- Local\n- CI",
      },
      {
        type: "tool_result",
        callId: "call_a",
        seq: 3,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
      {
        type: "tool_call",
        callId: "call_b",
        name: "request_user_input_async",
        seq: 4,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Format?", options: ["JSON", "Text"] }] },
      },
      {
        type: "assistant_text",
        id: "call_b",
        phase: "final",
        seq: 5,
        ts,
        turnId: "t1",
        text: "Format?\n- JSON\n- Text",
      },
      {
        type: "tool_result",
        callId: "call_b",
        seq: 6,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    const eventsABC: UnifiedEvent[] = [
      ...eventsAB,
      {
        type: "tool_call",
        callId: "call_c",
        name: "request_user_input_async",
        seq: 7,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Color?", options: ["Blue", "Green"] }] },
      },
      {
        type: "assistant_text",
        id: "call_c",
        phase: "final",
        seq: 8,
        ts,
        turnId: "t1",
        text: "Color?\n- Blue\n- Green",
      },
      {
        type: "tool_result",
        callId: "call_c",
        seq: 9,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const managedSession = (observedRequestId: string) =>
      makeSession({
        controlMode: "managed",
        status: "waiting_question",
        observedRequestId,
        activeTurnId: "t1",
        capabilities: {
          ...makeSession().capabilities,
          steerTurn: true,
        },
      });
    const { rerender } = renderPane(eventsAB, {
      replyDrafts,
      session: managedSession("call_b"),
      onSendMessage,
      ownerReady: true,
      deliveryReady: true,
    });
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^JSON$/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(screen.getByText("Answer sent.")).toBeTruthy();

    // call_c arrives before the user-message echo: the expanded card must stay
    // interactive instead of inheriting call_a+call_b's settled "sent" receipt.
    rerender(
      pane(eventsABC, {
        replyDrafts,
        session: managedSession("call_c"),
        onSendMessage,
        ownerReady: true,
        deliveryReady: true,
      }),
    );
    expect(screen.queryByText("Answer sent.")).toBeNull();
    expect(screen.getByRole("button", { name: /^Local$/ })).toBeTruthy();
  });

  it("migrates unsent prefix answers when another async call arrives mid-edit", () => {
    const replyDrafts = new ReplyDrafts();
    const eventsA: UnifiedEvent[] = [
      {
        type: "tool_call",
        callId: "call_a",
        name: "request_user_input_async",
        seq: 1,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: {
          questions: [
            { title: "Target?", options: ["Local", "CI"] },
            { title: "Note?" },
          ],
        },
      },
      {
        type: "assistant_text",
        id: "call_a",
        phase: "final",
        seq: 2,
        ts,
        turnId: "t1",
        text: "Target?\n- Local\n- CI\n\nNote?",
      },
      {
        type: "tool_result",
        callId: "call_a",
        seq: 3,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    const eventsAB: UnifiedEvent[] = [
      ...eventsA,
      {
        type: "tool_call",
        callId: "call_b",
        name: "request_user_input_async",
        seq: 4,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Format?", options: ["JSON", "Text"] }] },
      },
      {
        type: "assistant_text",
        id: "call_b",
        phase: "final",
        seq: 5,
        ts,
        turnId: "t1",
        text: "Format?\n- JSON\n- Text",
      },
      {
        type: "tool_result",
        callId: "call_b",
        seq: 6,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
    ];
    const managedSession = (observedRequestId: string) =>
      makeSession({
        controlMode: "managed",
        status: "waiting_question",
        observedRequestId,
        activeTurnId: "t1",
        capabilities: {
          ...makeSession().capabilities,
          steerTurn: true,
        },
      });
    const { rerender } = renderPane(eventsA, {
      replyDrafts,
      session: managedSession("call_a"),
      onSendMessage: vi.fn().mockResolvedValue(undefined),
      ownerReady: true,
      deliveryReady: true,
    });
    // Select Q1 ("CI") and type Q2 ("keep me") without submitting yet.
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    fireEvent.change(screen.getByLabelText("Custom answer 2"), {
      target: { value: "keep me" },
    });

    // call_b arrives in the same turn; Q1 and Q2 answers must survive migration
    // and the merged card should resume on the first unanswered question (Q3).
    rerender(
      pane(eventsAB, {
        replyDrafts,
        session: managedSession("call_b"),
        onSendMessage: vi.fn().mockResolvedValue(undefined),
        ownerReady: true,
        deliveryReady: true,
      }),
    );
    expect(screen.getByText("Question 3 of 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(
      (screen.getByLabelText("Custom answer 2") as HTMLInputElement).value,
    ).toBe("keep me");
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(
      screen.getByRole("button", { name: /^CI$/ }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("keeps delivery-unconfirmed warning visible when an idle async answer switches the session to running before settling", async () => {
    const replyDrafts = new ReplyDrafts();
    const events: UnifiedEvent[] = [
      {
        type: "tool_call",
        callId: "call_idle",
        name: "request_user_input_async",
        seq: 1,
        ts,
        turnId: "t1",
        status: "running",
        kind: "other",
        input: { questions: [{ title: "Target?", options: ["Local", "CI"] }] },
      },
      {
        type: "assistant_text",
        id: "call_idle",
        phase: "final",
        seq: 2,
        ts,
        turnId: "t1",
        text: "Target?\n- Local\n- CI",
      },
      {
        type: "tool_result",
        callId: "call_idle",
        seq: 3,
        ts,
        turnId: "t1",
        output: '{"accepted":true}',
      },
      {
        type: "turn_status",
        seq: 4,
        ts,
        turnId: "t1",
        status: "idle",
      },
    ];
    let rejectSend!: (err: Error) => void;
    const onSendMessage = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectSend = reject;
        }),
    );
    const idleSession = makeSession({
      controlMode: "managed",
      status: "idle",
      observedRequestId: undefined,
      capabilities: {
        ...makeSession().capabilities,
        sendMessage: true,
      },
    });
    const { rerender } = renderPane(events, {
      replyDrafts,
      session: idleSession,
      onSendMessage,
      ownerReady: true,
      deliveryReady: true,
    });
    fireEvent.click(screen.getByRole("button", { name: /^CI$/ }));
    expect(onSendMessage).toHaveBeenCalledOnce();

    // Session transitions to running before HTTP response or user_message echo arrives.
    rerender(
      pane(events, {
        replyDrafts,
        session: makeSession({
          controlMode: "managed",
          status: "running",
          observedRequestId: undefined,
          activeTurnId: "t2",
          capabilities: {
            ...makeSession().capabilities,
            sendMessage: true,
          },
        }),
        onSendMessage,
        ownerReady: true,
        deliveryReady: true,
      }),
    );
    expect(screen.getByText(/Sending answer/i)).toBeTruthy();

    await act(async () => {
      rejectSend(new TypeError("Failed to fetch"));
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Delivery unconfirmed",
    );
  });

  it("renders recorded blocking Codex request_user_input prompts and answers", () => {
    const blockingCall: UnifiedEvent = {
      seq: 2,
      ts,
      type: "tool_call",
      callId: "blocking_1",
      name: "request_user_input",
      kind: "other",
      status: "running",
      input: {
        questions: [
          {
            id: "env",
            header: "Env",
            question: "Which env?",
            options: [
              { label: "Staging", description: "Pre-prod" },
              { label: "Prod", description: "Live" },
            ],
          },
          {
            id: "mode",
            header: "Mode",
            question: "Dry run?",
            options: [{ label: "Yes" }, { label: "No" }],
          },
        ],
      },
    };
    const blockingResult: UnifiedEvent = {
      seq: 3,
      ts,
      type: "tool_result",
      callId: "blocking_1",
      output: JSON.stringify({
        answers: {
          env: { answers: ["Staging"] },
          mode: { answers: ["Yes"] },
        },
      }),
    };
    const { container } = renderPane(
      [
        { seq: 1, type: "user_message", ts, id: "u1", text: "Deploy" },
        blockingCall,
        blockingResult,
        { seq: 4, type: "turn_status", status: "idle", ts },
      ],
      { session: makeSession() },
    );
    const card = screen.getByRole("group", { name: "Codex questions" });
    expect(card.textContent).toContain("Which env?");
    expect(card.textContent).toContain("Pre-prod");
    expect(card.textContent).toContain("Dry run?");
    expect(
      Array.from(container.querySelectorAll("dl dd"), (el) => el.textContent),
    ).toEqual(["Staging", "Yes"]);
    expect(screen.queryByText(/Worked/)).toBeNull();
  });

  it("requires the verified current turn and a completed replay to steer an answer", async () => {
    const session = makeSession({
      controlMode: "managed",
      status: "waiting_question",
      observedRequestId: "call_1",
      activeTurnId: "new",
      capabilities: { ...makeSession().capabilities, steerTurn: true },
    });
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const opts = {
      session,
      onSendMessage,
      ownerReady: true,
      deliveryReady: true,
    };
    const { rerender } = renderPane(
      [call, { ...message, turnId: "old" }],
      opts,
    );
    const action = () => screen.queryByRole("button", { name: "Submit" });
    const interactive = () => screen.queryByLabelText("Custom answer 1");
    expect(interactive()).toBeNull();
    expect(action()).toBeNull();
    const events = [call, { ...message, turnId: "new" }];
    rerender(
      pane(events, {
        ...opts,
        session: { ...session, observedRequestId: "newer" },
      }),
    );
    expect(interactive()).toBeNull();
    rerender(pane(events, { ...opts, replayComplete: false }));
    expect(interactive()).toBeNull();
    rerender(pane(events, { ...opts, ownerReady: false }));
    expect(interactive()).toBeNull();
    rerender(pane(events, opts));
    expect(interactive()).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^No$/ }));
    fireEvent.change(screen.getByLabelText("Custom answer 2"), {
      target: { value: "demo" },
    });
    await act(async () => {
      fireEvent.click(action()!);
    });
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.stringContaining("call_1"),
      "steer",
      undefined,
      "new",
    );
  });

  it("groups matched questions as a read-only card and keeps the original message for copy", async () => {
    const clipboard = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    const { container, rerender } = renderPane([call, message]);
    const card = screen.getByRole("group", { name: "Codex questions" });
    expect(card.querySelector("code")?.textContent).toBe("settings.json");
    expect(card.textContent).toContain("Which folder?");
    expect(
      Array.from(
        card.querySelectorAll("li .podium-markdown"),
        (el) => el.textContent,
      ),
    ).toEqual(["Yes", "No"]);
    expect(card.querySelector("button, input, textarea")).toBeNull();
    rerender(pane([call, message, accepted]));
    expect(container.textContent).not.toContain("request_user_input_async");
    expect(screen.queryByText(/Worked/)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    });
    expect(clipboard).toHaveBeenCalledWith(text);
  });

  it("preserves ordinary lists, mismatched or malformed calls and other agents", () => {
    const { container, rerender } = renderPane([message]);
    const plain = () => {
      expect(
        screen.queryByRole("group", { name: "Codex questions" }),
      ).toBeNull();
      expect(container.querySelector(".podium-markdown ul")).toBeTruthy();
    };
    plain();
    for (const bad of [
      { callId: "call_other" },
      { name: "other" },
      { input: { questions: [{ title: "question", options: [1] }] } },
    ]) {
      rerender(pane([{ ...call, ...bad }, message]));
      plain();
    }
    rerender(pane([call, { ...message, text: text + "\n\nMore text" }]));
    plain();
    expect(screen.getByText("More text")).toBeTruthy();
    rerender(pane([call, message, { ...accepted, isError: true }]));
    plain();
    rerender(pane([call, message, { ...call, seq: 3, status: "error" }]));
    plain();
    rerender(pane([call, { ...message, text: "    " + text }]));
    expect(screen.queryByRole("group", { name: "Codex questions" })).toBeNull();
    rerender(
      pane([call, message], {
        session: makeSession({ agentId: "claude", id: "claude:test" }),
      }),
    );
    plain();
  });
});

describe("Recorded native interactions", () => {
  const ts = "2026-12-17T01:12:00Z";
  const agy = makeSession({
    agentId: "antigravity",
    id: "antigravity:ask",
    controlMode: "managed",
  });
  const choices = [
    "Allow changing model, effort & permission mid-turn",
    "Allow mid-turn changes for model & effort only",
    "Keep by design (do not change)",
  ];
  const ask: UnifiedEvent = {
    seq: 2,
    ts,
    type: "tool_call",
    callId: "agy-step-1-0",
    name: "ask_question",
    kind: "other",
    status: "running",
    input: {
      questions: [{ question: "How should we proceed?", options: choices }],
    },
  };

  it("sends an idle Agy choice once as a normal message and preserves the composer draft", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const replyDrafts = new ReplyDrafts();
    replyDrafts.edit(agy.id, "Separate draft");
    renderPane([ask], {
      session: agy,
      deliveryReady: true,
      onSendMessage,
      replyDrafts,
    });
    const option = screen.getByRole("button", { name: choices[1] });
    await act(async () => {
      fireEvent.click(option);
      fireEvent.click(option);
    });
    expect(onSendMessage).toHaveBeenCalledExactlyOnceWith(choices[1], "start");
    expect(replyDrafts.read(agy.id).text).toBe("Separate draft");
    expect(screen.getByText("Answer sent.")).toBeTruthy();
  });

  it("keeps an Agy question read-only on discovered/busy/replaying sessions and after a typed reply", () => {
    const managedReady = {
      session: agy,
      deliveryReady: true,
    };
    const { rerender } = renderPane([ask], {
      ...managedReady,
      session: {
        ...agy,
        controlMode: "discovered",
      },
    });
    const choice = () => screen.queryByRole("button", { name: choices[0] });
    // Discovered (non-managed) sessions must stay read-only so stale cards cannot start a new turn.
    expect(choice()).toBeNull();
    rerender(
      pane([ask], {
        ...managedReady,
        session: {
          ...agy,
          status: "waiting_question",
          observedRequestId: ask.callId,
          lockState: "busy",
        },
      }),
    );
    expect(choice()).toBeNull();
    rerender(pane([ask], { ...managedReady, replayComplete: false }));
    expect(choice()).toBeNull();
    rerender(pane([ask], managedReady));
    expect(choice()).toBeTruthy();
    rerender(
      pane(
        [ask, { seq: 3, ts, type: "user_message", id: "u", text: "Keep it" }],
        managedReady,
      ),
    );
    expect(choice()).toBeNull();
  });

  it("keeps Agy in-flight status, errors, and uncertain-delivery warnings visible when session state changes", async () => {
    let rejectSend!: (err: Error) => void;
    const onSendMessage = vi.fn().mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const replyDrafts = new ReplyDrafts();
    const { rerender } = renderPane([ask], {
      session: agy,
      deliveryReady: true,
      onSendMessage,
      replyDrafts,
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: choices[0] }));
    });
    // Transition session to running while send is still in flight: status stays visible.
    rerender(
      pane([ask], {
        session: { ...agy, status: "running" },
        deliveryReady: true,
        onSendMessage,
        replyDrafts,
      }),
    );
    expect(screen.getByText("Sending answer…")).toBeTruthy();
    // Definite API rejection while session is busy: error alert remains visible instead of vanishing.
    await act(async () => {
      rejectSend(new ApiError(409, "Session is busy", "session_busy"));
    });
    rerender(
      pane([ask], {
        session: { ...agy, status: "idle", lockState: "busy" },
        deliveryReady: true,
        onSendMessage,
        replyDrafts,
      }),
    );
    expect(screen.getByText("Session is busy")).toBeTruthy();

    // Return to idle & managed, submit again, and reject with an uncertain network error while running.
    rerender(
      pane([ask], {
        session: agy,
        deliveryReady: true,
        onSendMessage,
        replyDrafts,
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: choices[1] }));
    });
    await act(async () => {
      rejectSend(new Error("Connection reset"));
    });
    rerender(
      pane([ask], {
        session: { ...agy, status: "running" },
        deliveryReady: true,
        onSendMessage,
        replyDrafts,
      }),
    );
    expect(screen.getByText(/Delivery unconfirmed/)).toBeTruthy();
  });

  it("sends multiple Agy selections on one line and never repeats a reply across questions", async () => {
    const question = {
      question: "Which checks?",
      options: ["Lint", "Test"],
      is_multi_select: true,
    };
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const options = { session: agy, deliveryReady: true, onSendMessage };
    const { rerender } = renderPane(
      [{ ...ask, input: { questions: [question, { question: "Where?" }] } }],
      options,
    );
    expect(screen.queryByRole("button", { name: "Lint" })).toBeNull();
    rerender(pane([{ ...ask, input: { questions: [question] } }], options));
    for (const name of question.options)
      fireEvent.click(screen.getByRole("button", { name }));
    expect(onSendMessage).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(onSendMessage).toHaveBeenCalledExactlyOnceWith(
      "Lint, Test",
      "start",
    );
  });

  const cases = [
    [
      "claude",
      "Claude",
      "AskUserQuestion",
      {
        questions: [
          {
            question: "Pick?",
            multiSelect: true,
            options: [
              { label: "Blue", description: "Sky" },
              { label: "Orange" },
            ],
          },
        ],
      },
      "The user answered",
      { "Pick?": "Blue" },
    ],
    [
      "copilot",
      "Copilot",
      "ask_user",
      { question: "Pick?", choices: ["Blue", "Orange"] },
      "User selected: Blue",
      undefined,
    ],
    [
      "copilot",
      "Copilot",
      "ask_user",
      {
        message: "Choose a color",
        requestedSchema: {
          type: "object",
          properties: {
            color: {
              type: "string",
              title: "Pick?",
              enum: ["Blue", "Orange"],
            },
          },
        },
      },
      "User responded: Blue",
      { color: "Blue" },
    ],
    [
      "copilot",
      "Copilot",
      "ask_user",
      { question: "Pick?" },
      "User responded: Blue",
      undefined,
    ],
    [
      "antigravity",
      "Agy",
      "ask_question",
      {
        questions: [
          {
            question: "Pick?",
            options: ["Blue", "Orange"],
            is_multi_select: false,
          },
        ],
      },
      "Duration: 19s\nA1: Blue",
      undefined,
    ],
  ] as const;
  it.each(cases)(
    "shows the %s question and linked answer without creating a new turn",
    (agentId, label, name, input, output, questionAnswers) => {
      const session = makeSession({ agentId, id: agentId + ":ask" });
      const call: UnifiedEvent = {
        seq: 2,
        ts,
        type: "tool_call",
        callId: "q",
        name,
        kind: "other",
        status: "running",
        input,
      };
      const result: UnifiedEvent = {
        seq: 3,
        ts,
        type: "tool_result",
        callId: "q",
        output,
        questionAnswers,
      };
      const events: UnifiedEvent[] = [
        {
          seq: 1,
          type: "user_message",
          ts,
          id: "prompt",
          text: "Choose a color",
        },
        call,
        result,
        { seq: 4, type: "turn_status", status: "idle", ts },
      ];
      const { container, rerender } = renderPane(events, {
        session,
        deliveryReady: true,
      });
      expect(
        container.querySelector('[data-reading-key="tool:q"]'),
      ).toBeTruthy();
      expect(
        container.querySelector('[data-reading-key="result:q"]'),
      ).toBeTruthy();
      const card = screen.getByRole("group", { name: label + " questions" });
      expect(card.textContent).toContain("Pick?");
      if (agentId === "copilot" && "requestedSchema" in input) {
        expect(card.textContent).toContain("Choose a color");
      }
      expect(card.querySelector("button,input")).toBeNull();
      expect(container.querySelector("dl dd")?.textContent).toBe("Blue");
      expect(screen.queryByText(/Worked/)).toBeNull();
      if (agentId === "claude") expect(card.textContent).toContain("Sky");
      rerender(pane([call, { ...result, isError: true }], { session }));
      expect(
        screen.queryByRole("group", { name: label + " questions" }),
      ).toBeNull();
      expect(container.querySelector("dl dd")).toBeNull();
    },
  );
  it("keeps ambiguous results and unrelated tools in the work log", () => {
    const session = makeSession({ agentId: "copilot", id: "copilot:q" });
    const call: UnifiedEvent = {
      seq: 1,
      ts,
      type: "tool_call",
      callId: "q",
      name: "ask_user",
      kind: "other",
      status: "running",
      input: { question: "Choose?", choices: ["Green"] },
    };
    const result: UnifiedEvent = {
      seq: 2,
      ts,
      type: "tool_result",
      callId: "q",
      output: "User selected: Yellow",
    };
    const { rerender } = renderPane([call, result], { session });
    const absent = () =>
      expect(
        screen.queryByRole("group", { name: "Copilot questions" }),
      ).toBeNull();
    absent();
    rerender(
      pane([{ ...call, meta: { mcpServerName: "custom" } }], { session }),
    );
    absent();
    rerender(
      pane([call, { ...result, output: "Unknown format" }], { session }),
    );
    absent();
    rerender(
      pane([call], {
        session: {
          ...session,
          status: "waiting_question",
          observedRequestId: "q",
        },
      }),
    );
    expect(screen.getByText("Answer in the original client.")).toBeTruthy();
    expect(
      screen.getByRole("group", { name: "Copilot questions" }),
    ).toBeTruthy();
  });
  it("renders Copilot form message header and preserves partial answers with or without explicit required", () => {
    const session = makeSession({ agentId: "copilot", id: "copilot:opt" });
    const baseSchema = {
      type: "object",
      properties: {
        color: { type: "string", title: "Color", enum: ["Blue", "Green"] },
        note: { type: "string", title: "Notes" },
      },
    };
    const result: UnifiedEvent = {
      seq: 2,
      ts,
      type: "tool_result",
      callId: "q-opt",
      output: "User responded: color=Blue",
      questionAnswers: { color: "Blue" },
    };
    const withRequired: UnifiedEvent = {
      seq: 1,
      ts,
      type: "tool_call",
      callId: "q-opt",
      name: "ask_user",
      kind: "other",
      status: "running",
      input: {
        message: "Release confirmation",
        requestedSchema: { ...baseSchema, required: ["color"] },
      },
    };
    const { container, rerender } = renderPane([withRequired, result], {
      session,
    });
    const card = screen.getByRole("group", { name: "Copilot questions" });
    expect(card.textContent).toContain("Release confirmation");
    expect(card.textContent).toContain("Color");
    expect(card.textContent).toContain("Optional");
    expect(container.querySelector("dl dt")?.textContent).toBe("Color");
    expect(container.querySelector("dl dd")?.textContent).toBe("Blue");

    // Partial answer is rejected when an explicitly required field is missing.
    rerender(
      pane(
        [
          {
            ...withRequired,
            input: {
              message: "Release confirmation",
              requestedSchema: { ...baseSchema, required: ["color", "note"] },
            },
          },
          result,
        ],
        { session },
      ),
    );
    expect(
      screen.queryByRole("group", { name: "Copilot questions" }),
    ).toBeNull();

    // Partial answer is preserved when the recorded schema omitted `required` altogether,
    // and multi-field forms keep the shared header even if field 0 title matches `message`.
    rerender(
      pane(
        [
          {
            ...withRequired,
            input: {
              message: "Color",
              requestedSchema: baseSchema,
            },
          },
          result,
        ],
        { session },
      ),
    );
    const noReqCard = screen.getByRole("group", { name: "Copilot questions" });
    expect(noReqCard.querySelectorAll(".podium-question-markdown").length).toBe(
      3,
    );
    expect(container.querySelector("dl dt")?.textContent).toBe("Color");
    expect(container.querySelector("dl dd")?.textContent).toBe("Blue");
  });
  it("hides only the recorded copy of the question that the tray can answer", () => {
    const session = makeSession({
      agentId: "claude",
      id: "claude:q",
      status: "waiting_question",
      pendingInteractions: [
        {
          requestId: "active",
          sessionId: "claude:q",
          ts,
          kind: "user_input",
          title: "Decision",
          questions: [
            {
              id: "0",
              header: "Decision",
              question: "Current?",
              options: [{ id: "Yes", label: "Yes" }],
            },
          ],
        },
      ],
    });
    const call = (seq: number, title: string): UnifiedEvent => ({
      type: "tool_call",
      ts,
      seq,
      callId: "q" + seq,
      name: "AskUserQuestion",
      kind: "other",
      status: "running",
      input: { questions: [{ question: title, options: [{ label: "Yes" }] }] },
    });
    const { container } = renderPane([call(1, "Older?"), call(2, "Current?")], {
      session,
    });
    expect(
      screen.getByRole("group", { name: "Claude questions" }).textContent,
    ).toContain("Older?");
    expect(screen.getAllByText("Current?")).toHaveLength(1);
    expect(
      container.querySelector('[data-pending-request="active"]'),
    ).toBeTruthy();
  });

  it("hides the recorded Copilot form while the live ACP elicitation card is active and submits a choice once", async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined);
    const formInput = {
      message: "Which color?",
      requestedSchema: {
        type: "object",
        properties: {
          color: {
            type: "string",
            title: "Color",
            enum: ["Blue", "Green"],
          },
        },
      },
    };
    const pending: PendingInteraction = {
      requestId: "sess:acp:1:0",
      sessionId: "copilot:form",
      ts,
      kind: "user_input",
      title: "Which color?",
      actions: ["cancel"],
      questions: [
        {
          id: "color",
          header: "Which color?",
          question: "Color",
          options: [
            { id: "Blue", label: "Blue" },
            { id: "Green", label: "Green" },
          ],
          allowCustomAnswer: true,
        },
      ],
    };
    const session = makeSession({
      agentId: "copilot",
      id: "copilot:form",
      controlMode: "managed",
      status: "waiting_question",
      pendingInteractions: [pending],
    });
    const call: UnifiedEvent = {
      seq: 2,
      ts,
      type: "tool_call",
      callId: "call_form",
      name: "ask_user",
      kind: "other",
      status: "running",
      input: formInput,
    };
    const { rerender } = renderPane([call], {
      session,
      deliveryReady: true,
      onRespondInteraction: onRespond,
    });
    expect(
      screen.queryByRole("group", { name: "Copilot questions" }),
    ).toBeNull();
    const blue = screen.getByRole("button", { name: "Blue" });
    await act(async () => {
      fireEvent.click(blue);
      fireEvent.click(blue);
    });
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("sess:acp:1:0", {
      kind: "user_input",
      answers: { color: ["Blue"] },
    });
    expect(screen.getByText("Answer sent.")).toBeTruthy();
    rerender(
      pane(
        [
          call,
          {
            seq: 3,
            ts,
            type: "tool_result",
            callId: "call_form",
            output: "User responded: Blue",
            questionAnswers: { color: "Blue" },
          },
        ],
        {
          session: {
            ...session,
            status: "idle",
            pendingInteractions: undefined,
          },
          deliveryReady: true,
          onRespondInteraction: onRespond,
        },
      ),
    );
    const card = screen.getByRole("group", { name: "Copilot questions" });
    expect(card.querySelector("button,input")).toBeNull();
  });

  it("shows only explicit permission outcomes and retains the original tool step", () => {
    const call: UnifiedEvent = {
      seq: 1,
      ts,
      type: "tool_call",
      name: "Edit",
      callId: "t",
      status: "running",
      kind: "file_edit",
    };
    const result: UnifiedEvent = {
      seq: 2,
      ts,
      type: "tool_result",
      callId: "t",
      output: "Done",
    };
    const session = makeSession({ agentId: "claude", id: "claude:p" });
    const { rerender } = renderPane([call, result], { session });
    expect(screen.queryByText(/Approved/)).toBeNull();
    rerender(
      pane([call, { ...result, approval: { decision: "accepted" } }], {
        session,
      }),
    );
    expect(screen.getByText("Approved · Edit")).toBeTruthy();
    const permission: UnifiedEvent = {
      ...call,
      name: "permission.requested",
      kind: "other",
      summary: "shell",
      meta: { permission: true },
    };
    rerender(
      pane(
        [
          permission,
          { ...result, approval: { decision: "accepted", byPolicy: true } },
        ],
        { session: makeSession({ id: "copilot:p", agentId: "copilot" }) },
      ),
    );
    expect(screen.getByText("Approved by policy · shell")).toBeTruthy();
    expect(screen.queryByText(/Permission requested/)).toBeNull();
  });
});

describe("Recorded Codex question replies", () => {
  const pair = {
    questionItemId: JSON.stringify([
      "request_user_input_async",
      "call_test",
      0,
    ]),
    question: "可以用哪个端口？",
    answer: "请用 Insiders\n换个端口。",
  };
  const envelope = (items: unknown[]) =>
    `<send_user_message_question_reply>\n${JSON.stringify(items)}\n</send_user_message_question_reply>`;
  const event = (text: string): UnifiedEvent => ({
    type: "user_message",
    id: "reply",
    seq: 1,
    ts: makeSession().createdAt,
    text,
  });

  it("keeps a multi-question reply in one bubble and one readable turn", async () => {
    const second = {
      questionItemId: JSON.stringify([
        "request_user_input_async",
        "call_test",
        1,
      ]),
      question: "输出格式？",
      answer: "<strong>纯文本</strong>",
    };
    const text = envelope([pair, second]);
    const clipboard = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    const { container } = renderPane([event(text)]);
    expect(container.textContent).not.toContain("questionItemId");
    expect(
      Array.from(
        container.querySelectorAll("dl dt, dl dd"),
        (el) => el.textContent,
      ),
    ).toEqual([pair.question, pair.answer, second.question, second.answer]);
    const plain = `${pair.question}\n${pair.answer}\n\n${second.question}\n${second.answer}`;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    });
    expect(clipboard).toHaveBeenCalledWith(plain);
    fireEvent.click(screen.getByRole("button", { name: "Turns" }));
    expect(screen.getByText(plain.replace(/\s+/g, " "))).toBeTruthy();
  });

  it("keeps quoted examples, invalid or partial data and other agents verbatim", () => {
    const valid = envelope([pair]);
    const { container, rerender } = renderPane([]);
    for (const text of [
      "Example\n" + valid,
      valid + "\nExplain this",
      valid.slice(0, -1),
      envelope([]),
      envelope([pair, { ...pair, answer: " " }]),
      envelope([{ ...pair, questionItemId: "not JSON" }]),
      valid.replace("request_user_input_async", "another_tool"),
      valid.replace("[", "{"),
    ]) {
      rerender(pane([event(text)]));
      expect(container.textContent).toContain(text);
    }
    const sameEvents = [event(valid)];
    rerender(pane(sameEvents));
    expect(screen.getByText(pair.question)).toBeTruthy();
    rerender(
      pane(sameEvents, {
        session: makeSession({ agentId: "claude", id: "claude:s1" }),
      }),
    );
    expect(container.textContent).toContain(valid);
  });
});

describe("Codex external reply preview", () => {
  const session = makeSession({
    lockState: "busy",
    externalReplyToken: "offer",
    externalReplyContext: "client-turn",
    capabilities: {
      ...makeSession().capabilities,
      sendMessage: false,
      interruptTurn: false,
      replyToExternalSession: true,
    },
  });
  const user = (
    seq: number,
    text: string,
  ): Extract<UnifiedEvent, { type: "user_message" }> => ({
    type: "user_message",
    seq,
    text,
    id: "user-" + seq,
    ts: session.createdAt,
  });
  const preview = () => screen.queryByTestId("pending-codex-reply");
  const expectBusySend = () => {
    const button = screen.getByRole("button", { name: "Send message" });
    expect(button).toHaveProperty("disabled", true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".animate-spin")).toBeTruthy();
  };
  const busySend = () =>
    screen.queryByRole("button", { name: "Send message", busy: true });
  const expectSilentInput = () => {
    const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("");
  };
  const send = (text: string) => {
    fireEvent.change(screen.getByLabelText("Message input"), {
      target: { value: text },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  };

  it("shows the submitted text through pickup and replaces it only with a new matching message", async () => {
    const replyDrafts = new ReplyDrafts();
    let accept!: () => void;
    const post = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    const options = { session, replyDrafts, onSendMessage: post };
    const history = [user(6, "again")];
    const { rerender } = renderPane(history, options);
    send("  again  ");
    expectSilentInput();
    expectBusySend();
    expect(preview()?.textContent).toBe("again");
    expect(preview()?.classList.contains("border-dashed")).toBe(true);
    expect(
      preview()?.classList.contains("motion-safe:animate-podium-reply"),
    ).toBe(false);
    expect(screen.getAllByText("again")).toHaveLength(2);
    expect(screen.queryByDisplayValue("  again  ")).toBeNull();
    expect(replyDrafts.markers().has(session.id)).toBe(false);
    rerender(
      pane([], { session: makeSession({ id: "codex:other" }), replyDrafts }),
    );
    expect(preview()).toBeNull();
    await act(async () => accept());
    rerender(pane(history, options));
    expectSilentInput();
    expectBusySend();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(
      screen
        .getByText(/Submitted to the original client/)
        .classList.contains("sr-only"),
    ).toBe(true);
    expect(
      preview()?.classList.contains("motion-safe:animate-podium-reply"),
    ).toBe(true);
    const running = {
      ...options,
      session: { ...session, status: "running" as const },
    };
    const updated = [user(1, "ago"), ...history, user(7, "different")];
    rerender(pane(updated, running));
    expect(preview()).toBeTruthy();
    expectSilentInput();
    expectBusySend();
    rerender(pane([...updated, user(8, "again")], running));
    expect(preview()).toBeNull();
    expectBusySend();
    expect(screen.getAllByText("again")).toHaveLength(2);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["reconnecting", true],
    ["reconnecting", false],
    ["connected", true],
  ] as const)(
    "binds the first verified delivery route during replay while %s (external %s)",
    (connectionState, externalFirst) => {
      const replyDrafts = new ReplyDrafts();
      const ordinary = makeSession();
      const { rerender } = renderPane([], {
        session: ordinary,
        replyDrafts,
        deliveryReady: false,
        replayComplete: false,
        connectionState: "reconnecting",
      });
      fireEvent.change(screen.getByLabelText("Message input"), {
        target: { value: "private draft" },
      });
      rerender(
        pane([], {
          session: externalFirst ? session : ordinary,
          replyDrafts,
          deliveryReady: true,
          replayComplete: false,
          connectionState,
        }),
      );
      rerender(
        pane([], { session: makeSession({ id: "codex:other" }), replyDrafts }),
      );
      const send = vi.fn();
      rerender(
        pane([], {
          session: externalFirst ? ordinary : session,
          replyDrafts,
          onSendMessage: send,
        }),
      );
      fireEvent.keyDown(screen.getByLabelText("Message input"), {
        key: "Enter",
      });
      expect(send).not.toHaveBeenCalled();
      expect(screen.getByText("Use current session")).toBeTruthy();
    },
  );

  it("preserves a submitted preview when approval precedes its echo", async () => {
    const { rerender } = renderPane([], { session });
    send("pending approval");
    await screen.findByText(/Submitted to the original client/);
    const waiting = { ...session, status: "waiting_approval" as const };
    rerender(pane([], { session: waiting }));
    expect(preview()).toBeTruthy();
    rerender(pane([user(1, "pending approval")], { session: waiting }));
    expect(preview()).toBeNull();
  });

  it("keeps the same action button when the echo precedes the receipt", async () => {
    let accept!: () => void;
    const options = {
      session,
      onSendMessage: () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    };
    const { rerender } = renderPane([], options);
    const action = screen.getByRole("button", { name: "Send message" });
    send("early");
    expect(preview()).toBeTruthy();
    expect(screen.queryByText(/Waiting for messages/)).toBeNull();
    rerender(pane([user(1, "early")], options));
    expect(preview()).toBeNull();
    expect(busySend()).toBe(action);
    await act(async () => accept());
    expect(screen.getAllByText("early")).toHaveLength(1);
    expect(preview()).toBeNull();
    expect(busySend()).toBe(action);
    rerender(
      pane([user(1, "early")], {
        ...options,
        session: {
          ...session,
          externalReplyToken: "next",
          externalReplyContext: "next-turn",
        },
      }),
    );
    expect(busySend()).toBeNull();
    expect(screen.getByRole("button", { name: "Send message" })).toBe(action);
    expect(action.querySelector(".animate-spin")).toBeNull();
  });

  it("replaces the spinner with Retry when the original client goes away", async () => {
    const { rerender } = renderPane([], { session });
    send("check");
    await screen.findByText(/Submitted to the original client/);
    expectBusySend();
    rerender(
      pane([], {
        session: {
          ...session,
          externalReplyToken: undefined,
          externalReplyContext: undefined,
        },
      }),
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(busySend()).toBeNull();
  });

  it("leaves ordinary Codex sends and open Copilot replies unchanged", async () => {
    const ordinary = makeSession();
    const copilot = {
      ...session,
      id: "copilot:s1",
      agentId: "copilot" as const,
    };
    const { rerender } = renderPane([], { session: ordinary });
    send("ordinary");
    expect(preview()).toBeNull();
    await waitFor(() =>
      expect(screen.queryByDisplayValue("ordinary")).toBeNull(),
    );
    rerender(pane([], { session: copilot }));
    send("copilot");
    expect(preview()).toBeNull();
    await screen.findByText(/Submitted to the original client/);
    expect(screen.getByLabelText("Message input")).toHaveProperty(
      "placeholder",
      "",
    );
    expect(preview()).toBeNull();
  });

  it("still recognizes the original echo after a definite rejection of Send again", async () => {
    vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
    const post = vi
      .fn()
      .mockRejectedValueOnce(new Error("lost response"))
      .mockRejectedValueOnce(new ApiError(409, "Busy", "session_busy"));
    const options = { session, onSendMessage: post };
    const { rerender } = renderPane([], options);
    send("continue");
    fireEvent.click(await screen.findByText("Send again"));
    await screen.findByText("Check again");
    expect(screen.getByText(/Sending again may duplicate/)).toBeTruthy();
    const echo = { ...user(1, "continue"), clientId: post.mock.calls[0][4] };
    rerender(pane([echo], options));
    expect(screen.queryByDisplayValue("continue")).toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("recognizes the original echo after a queue edit is reversed in Codex", async () => {
    const check = vi
      .spyOn(api, "checkReplyStatus")
      .mockResolvedValueOnce("queued")
      .mockResolvedValueOnce("edited");
    const post = vi.fn().mockRejectedValue(new Error("lost response"));
    const options = { session, onSendMessage: post };
    const { rerender } = renderPane([], options);
    send("first text");
    await screen.findByText("Queued in Codex");
    fireEvent.click(screen.getByText("Check again"));
    await screen.findByText(/Edited in Codex/);
    const clientId = post.mock.calls[0][4];
    rerender(pane([{ ...user(1, "different"), clientId }], options));
    expect(screen.getByDisplayValue("first text")).toBeTruthy();
    rerender(pane([{ ...user(2, "first text"), clientId }], options));
    expect(screen.queryByDisplayValue("first text")).toBeNull();
    expect(screen.queryByText(/Edited in Codex/)).toBeNull();
    expect(check).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledOnce();
  });

  it("retires an uncertain reply only on a matching late client ID and text", async () => {
    vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
    const post = vi.fn().mockRejectedValue(new Error("lost response"));
    const options = { session, onSendMessage: post };
    const { rerender } = renderPane([], options);
    send("continue");
    await screen.findByText("Check again");
    const clientId = post.mock.calls[0][4];
    const other = { ...user(1, "continue"), clientId: "other" };
    const edited = { ...user(2, "edited"), clientId };
    rerender(pane([other, edited], options));
    expect(screen.getByDisplayValue("continue")).toBeTruthy();
    const echo = { ...user(3, "continue"), clientId };
    rerender(pane([other, echo], options));
    expect(screen.queryByDisplayValue("continue")).toBeNull();
    expect(screen.queryByText("Check again")).toBeNull();
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([new ApiError(409, "busy"), new Error("unconfirmed")])(
    "restores the exact draft on %s without replay",
    async (error) => {
      vi.spyOn(api, "checkReplyStatus").mockResolvedValue("unknown");
      const post = vi.fn().mockRejectedValue(error);
      renderPane([], { session, onSendMessage: post });
      const text = "  check this  ";
      send(text);
      expect(preview()).toBeTruthy();
      await screen.findByRole("alert");
      expect(preview()).toBeNull();
      expect(busySend()).toBeNull();
      expect(
        (screen.getByLabelText("Message input") as HTMLTextAreaElement).value,
      ).toBe(text);
      expect(post).toHaveBeenCalledTimes(1);
    },
  );
});

it.each(["command_approval", "user_input"] as const)(
  "keeps one Stop turn for %s with and without a composer stop button",
  async (kind) => {
    const session = makeSession({
      id: "claude:s1",
      agentId: "claude",
      controlMode: "managed",
      status: kind === "user_input" ? "waiting_question" : "waiting_approval",
      pendingInteractions: [
        {
          requestId: "ask",
          sessionId: "claude:s1",
          ts: "2026-12-15T12:00:00Z",
          kind,
          title: "Review request",
          actions:
            kind === "user_input"
              ? ["cancel"]
              : ["accept", "decline", "cancel"],
          questions:
            kind === "user_input"
              ? [
                  {
                    id: "q",
                    header: "Folder",
                    question: "Which folder?",
                    options: [],
                  },
                ]
              : undefined,
        },
      ],
    });
    const onRespondInteraction = vi.fn().mockResolvedValue(undefined);
    const { rerender } = renderPane([], { session, onRespondInteraction });
    const stop = () => screen.getByRole("button", { name: "Stop turn" });
    expect(stop().closest("[data-pending-request]")).toBeNull();

    const attached = {
      ...session,
      controlMode: "attached" as const,
      capabilities: { ...session.capabilities, interruptTurn: false },
    };
    rerender(pane([], { session: attached, onRespondInteraction }));
    expect(stop().closest("[data-pending-request]")).toBeTruthy();
    fireEvent.click(stop());
    expect(onRespondInteraction).toHaveBeenCalledExactlyOnceWith(
      "ask",
      kind === "user_input"
        ? { kind: "cancel" }
        : { kind: "approval", decision: "cancel" },
    );
    expect(await screen.findByText("Cancellation sent.")).toBeTruthy();
  },
);

it("keeps mobile approval details in the conversation, and actions and stop in the dock", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.classList.contains("bottom-0"))
        return new DOMRect(0, 610, 390, 190);
      if (this.classList.contains("empty:hidden"))
        return new DOMRect(0, 360, 390, 240);
      return new DOMRect(0, 0, 390, 800);
    },
  );
  const media = window.matchMedia("(width < 64rem)");
  let narrow = true;
  vi.spyOn(media, "matches", "get").mockImplementation(() => narrow);
  vi.spyOn(window, "matchMedia").mockReturnValue(media);
  const session = makeSession({
    status: "waiting_approval",
    pendingInteractions: [
      {
        requestId: "ask",
        sessionId: "codex:s1",
        ts: "2026-12-15T12:00:00Z",
        kind: "command_approval",
        title: "Run format check",
        command: "pnpm lint",
        actions: ["accept", "decline", "cancel"],
      },
    ],
  });
  const { container, rerender } = render(
    pane([], { onRenameSession: vi.fn() }),
  );
  fireEvent.change(screen.getByLabelText("Message input"), {
    target: { value: "keep this" },
  });
  rerender(pane([], { session, onRenameSession: vi.fn() }));
  const transcript = container.querySelector(".podium-transcript")!;
  expect(transcript.contains(screen.getByText("pnpm lint"))).toBe(true);
  const allow = screen.getByRole("button", { name: "Allow once" });
  expect(transcript.contains(allow)).toBe(false);
  expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();
  expect(screen.queryByLabelText("Message input")).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "Session actions" })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  narrow = false;
  act(() => {
    media.dispatchEvent(new Event("change"));
  });
  expect(transcript.contains(screen.getByText("pnpm lint"))).toBe(false);
  expect(screen.getByRole("button", { name: "Allow once" })).toBe(allow);
  rerender(pane([]));
  expect(screen.getByLabelText("Message input")).toHaveProperty(
    "value",
    "keep this",
  );
});

it.each(["command", "detail"] as const)(
  "reveals the hidden approval %s before deciding even when the card title is visible",
  (field) => {
    const media = window.matchMedia("(width < 64rem)");
    vi.spyOn(media, "matches", "get").mockReturnValue(true);
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    let top = 300;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.classList.contains("bottom-0"))
          return new DOMRect(0, 400, 390, 100);
        if (this.tagName === "PRE" && this.textContent === "docs/example.md")
          return new DOMRect(0, top, 350, 50);
        return new DOMRect(0, 0, 390, 500);
      },
    );
    const respond = vi.fn().mockResolvedValue(undefined);
    const session = makeSession({
      status: "waiting_approval",
      pendingInteractions: [
        {
          sessionId: "codex:s1",
          requestId: "review",
          ts: "2026-12-15T12:00:00Z",
          kind:
            field === "command" ? "command_approval" : "file_change_approval",
          title: "Review formatting",
          detail: "Additional arguments",
          [field]: "docs/example.md",
          actions: ["accept", "decline"],
        },
      ],
    });
    renderPane([], { session, onRespondInteraction: respond });
    const content = screen.getByText("docs/example.md");
    const reveal = vi.spyOn(content, "scrollIntoView");
    const allow = screen.getByRole("button", { name: "Allow once" });
    // The scroll event can precede the observer callback.
    top = 430;
    fireEvent.click(allow);
    expect(respond).not.toHaveBeenCalled();
    expect(reveal).toHaveBeenCalledOnce();
    const review = screen.getByRole("button", { name: "Review request" });
    review.focus();
    top = 300;
    fireEvent.click(review, { detail: 0 });
    expect(document.activeElement).toBe(content);
    expect(respond).not.toHaveBeenCalled();
  },
);

it("keeps the answer in place when a phone user expands session actions", () => {
  const media = window.matchMedia("(width < 64rem)");
  vi.spyOn(media, "matches", "get").mockReturnValue(true);
  vi.spyOn(window, "matchMedia").mockReturnValue(media);
  const session = makeSession({
    status: "waiting_question",
    pendingInteractions: [
      {
        requestId: "ask",
        sessionId: "codex:s1",
        ts: "2026-12-15T12:00:00Z",
        kind: "user_input",
        title: "Activity",
        questions: [
          {
            id: "view",
            header: "Activity",
            question: "Which view?",
            options: [],
          },
        ],
      },
    ],
  });
  renderPane([], { session, onRenameSession: vi.fn() });
  const actions = screen.getByRole("button", { name: "Session actions" });
  expect(actions.getAttribute("aria-expanded")).toBe("false");
  fireEvent.change(screen.getByLabelText("Which view?"), {
    target: { value: "Projects" },
  });
  fireEvent.click(actions);
  expect(actions.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByLabelText("Which view?")).toHaveProperty(
    "value",
    "Projects",
  );
  expect(screen.getByRole("button", { name: "Submit" })).toHaveProperty(
    "disabled",
    false,
  );
});

it("removes resolved requests without disturbing a draft or a later request", () => {
  const show = (id?: string) =>
    pane([], {
      session: makeSession({
        pendingInteractions: id
          ? [
              {
                sessionId: "codex:s1",
                requestId: id,
                kind: "command_approval",
                title: id,
                actions: ["accept", "decline"],
                ts: "2026-12-15T12:00:00Z",
              },
            ]
          : [],
      }),
    });
  const { rerender } = render(show());
  fireEvent.change(screen.getByLabelText("Message input"), {
    target: { value: "unfinished" },
  });
  rerender(show("First request"));
  expect(screen.getByText("First request")).toBeTruthy();
  rerender(show());
  expect(screen.queryByText("First request")).toBeNull();
  rerender(show("Next request"));
  expect(screen.queryByText("First request")).toBeNull();
  expect(screen.getByText("Next request")).toBeTruthy();
  expect(screen.getByDisplayValue("unfinished")).toBeTruthy();
});

it("shows progress in the conversation and reserves title badges for requests", () => {
  const events: UnifiedEvent[] = [
    {
      type: "assistant_text",
      phase: "commentary",
      seq: 1,
      ts: "2026-12-15T16:30:00Z",
      id: "t1",
      text: "Checking the changes",
    },
  ];
  const show = (status: UnifiedSession["status"]) =>
    pane(events, { session: makeSession({ status }) });
  const { container, rerender } = render(show("running"));
  const header = container.querySelector("header")!;
  expect(header.textContent).not.toContain("Running");
  expect(header.querySelector(".animate-spin")).toBeNull();
  const activity = screen.getByText("Working…");
  expect(activity.closest('[role="status"]')).toBeTruthy();
  expect(activity.classList.contains("podium-sweep")).toBe(true);
  expect(activity.closest("button")).toBeNull();
  expect(screen.getByText("Checking the changes")).toBeTruthy();
  expect(container.querySelector("[data-work-steps]")).toBeNull();
  rerender(show("waiting_approval"));
  expect(header.textContent).toContain("Approval needed");
  expect(screen.queryByText("Working…")).toBeNull();
  rerender(show("waiting_question"));
  expect(header.textContent).toContain("Input needed");
  rerender(show("idle"));
  expect(screen.getByText("Checking the changes")).toBeTruthy();
  expect(screen.queryByText("Working…")).toBeNull();
});

describe("Transcript reading position", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // happy-dom has no layout. Give each message a 100px row in a 200px viewport.
  function fixture(earlierTurns?: EarlierTurns) {
    const positions = new Map<string, ReadingPosition>();
    const local = makeSession();
    const peer = makeSession({
      id: "ep:other123:codex:s1",
      endpointId: "other123",
    });
    let resize = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: () => void) {}
        observe(el: Element) {
          if (el.parentElement?.classList.contains("overflow-y-auto"))
            resize = this.callback;
        }
        disconnect() {}
      },
    );
    const messages = Array.from({ length: 16 }, (_, i): UnifiedEvent => ({
      type: "user_message",
      id: "m" + i,
      text: "question " + i,
      seq: i + 1,
      ts: local.createdAt,
    }));
    const element = (
      session: UnifiedSession,
      events: UnifiedEvent[],
      replayComplete: boolean,
      previewCovering = false,
    ) =>
      pane(events, {
        session,
        previewCovering,
        readingPositions: positions,
        replayComplete,
        earlierTurns,
      });
    const { rerender, container } = render(element(local, [], false));
    const open = (session = local) => {
      rerender(element(session, [], false));
      const view = container.querySelector<HTMLElement>(
        "main .overflow-y-auto",
      )!;
      const rows = view.lastElementChild!.children;
      let top = 0,
        extra = 0,
        growingRow = 0;
      Object.defineProperties(view, {
        clientHeight: { value: 200 },
        scrollHeight: { get: () => rows.length * 100 + extra },
        scrollTop: {
          get: () => {
            // Shrinking the document clamps the browser's actual offset.
            top = Math.min(top, Math.max(0, view.scrollHeight - 200));
            return top;
          },
          set: (y: number) => {
            top = Math.max(0, Math.min(y, view.scrollHeight - 200));
          },
        },
      });
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        if (this === view) return new DOMRect(0, 0, 300, view.clientHeight);
        if (this.hasAttribute("data-reading-step")) {
          const parent = this.closest("[data-reading-key]")!;
          return new DOMRect(
            0,
            parent.getBoundingClientRect().top + 70,
            300,
            100,
          );
        }
        const index = Array.prototype.indexOf.call(rows, this);
        return index < 0
          ? new DOMRect()
          : new DOMRect(
              0,
              index * 100 + (index > growingRow ? extra : 0) - view.scrollTop,
              300,
              index === growingRow ? 100 + extra : 100,
            );
      });
      return {
        view,
        show: (events: UnifiedEvent[]) =>
          rerender(element(session, events, true)),
        load: (count: number, complete = false, skip = 0) =>
          rerender(
            element(session, messages.slice(skip, skip + count), complete),
          ),
        cover: (count: number, complete = true) =>
          rerender(element(session, messages.slice(0, count), complete, true)),
        scroll: (y: number) => {
          view.scrollTop = y;
          fireEvent.scroll(view);
        },
        grow: (px: number, row = 0) => {
          extra = px;
          growingRow = row;
          // Deliver the preceding scroll after layout changed, before the resize callback.
          fireEvent.scroll(view);
          act(() => resize());
        },
      };
    };
    return { open, peer, positions };
  }

  it.each([true, false])(
    "restores a renumbered prompt only if previously unique (%s repeated)",
    (repeated) => {
      const { open, positions } = fixture();
      const page = open();
      const row = (seq: number, id: string): UnifiedEvent => ({
        type: "user_message",
        id,
        seq,
        ts: "2026-12-15T00:00:00Z",
        text: id,
      });
      const tail = [row(7, "tail"), row(8, "end"), row(9, "last")];
      page.show([row(1, repeated ? "same" : "first"), row(2, "same"), ...tail]);
      page.scroll(100);
      expect([...positions.values()][0].seq).toBe(2);
      page.load(0, false);
      page.show([row(1, "same"), ...tail]);
      expect(page.view.scrollTop).toBe(repeated ? 200 : 0);
    },
  );
  it("keeps the covered message through a stream reset and replay", () => {
    const page = fixture().open();
    page.load(6, true);
    page.cover(6);
    page.cover(0, false);
    page.cover(10);
    page.load(10, true);
    expect(page.view.scrollTop).toBe(400);
  });

  it("holds the covered message if a diagram above it grows, then resumes live following at the end", () => {
    const page = fixture().open();
    page.load(6, true);
    page.cover(6);
    page.grow(300);
    page.load(6, true);
    expect(page.view.scrollTop).toBe(700);
    page.load(7, true);
    expect(page.view.scrollTop).toBe(800);
  });

  it("keeps the originating message when replies arrive behind a mobile preview", () => {
    const page = fixture().open();
    page.load(5, true);
    page.cover(5);
    page.load(5, true);
    page.load(6, true);
    expect(page.view.scrollTop).toBe(400);
    page.cover(6);
    page.cover(10);
    page.load(10, true);
    expect(page.view.scrollTop).toBe(400);
    fireEvent.click(screen.getByRole("button", { name: "Scroll to latest" }));
    expect(page.view.scrollTop).toBe(800);
  });

  it("follows new batches, ignores delayed scroll events and follows late content resizing", () => {
    const { open } = fixture();
    const a = open();
    a.load(5);
    expect(a.view.scrollTop).toBe(300);
    a.load(10);
    fireEvent.scroll(a.view);
    a.load(16, true);
    expect(a.view.scrollTop).toBe(1400);
    a.grow(320);
    expect(a.view.scrollTop).toBe(1720);
    expect(
      screen.queryByRole("button", { name: "Scroll to latest" }),
    ).toBeNull();
  });

  it("shows the scrollbar during manual movement and hides it after the last scroll", () => {
    vi.useFakeTimers();
    const page = fixture().open();
    page.load(10, true);
    expect(page.view.classList.contains("scrollbar-auto-hide")).toBe(true);
    fireEvent.scroll(page.view);
    expect(page.view.hasAttribute("data-scrolling")).toBe(false);

    page.scroll(480);
    expect(page.view.hasAttribute("data-scrolling")).toBe(true);
    vi.advanceTimersByTime(400);
    page.scroll(570);
    vi.advanceTimersByTime(400);
    expect(page.view.hasAttribute("data-scrolling")).toBe(true);
    vi.advanceTimersByTime(250);
    expect(page.view.hasAttribute("data-scrolling")).toBe(false);
    expect(page.view.scrollTop).toBe(570);
  });

  it("requests an older page only on upward movement near the top and anchors the prepend", () => {
    const load = vi.fn(async () => {});
    const { open, positions } = fixture({ state: "ready", load });
    const a = open();
    a.load(7, true, 9);
    expect(a.view.scrollTop).toBe(500);
    a.scroll(301);
    expect(load).not.toHaveBeenCalled();
    a.scroll(275);
    expect(load).toHaveBeenCalledTimes(1);
    expect(positions.get("codex:s1")?.seq).toBe(12);
    a.load(16, true);
    expect(a.view.scrollTop).toBe(1175);
    fireEvent.scroll(a.view);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("provides an explicit earlier-page action even when the latest messages fit", () => {
    const load = vi.fn(async () => {});
    const { open } = fixture({ state: "ready", load });
    const a = open();
    a.load(2, true, 14);
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Load earlier messages" }),
    );
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("respects a reader during replay and continues following after jumping or scrolling back", () => {
    const { open } = fixture();
    const a = open();
    a.load(8);
    a.scroll(235);
    a.load(12, true);
    expect(a.view.scrollTop).toBe(235);
    a.grow(87);
    expect(a.view.scrollTop).toBe(322);
    fireEvent.click(screen.getByRole("button", { name: "Scroll to latest" }));
    expect(a.view.scrollTop).toBe(1087);
    a.scroll(450);
    a.scroll(1087);
    a.load(16, true);
    expect(a.view.scrollTop).toBe(1487);
  });

  it("keeps local and peer anchors separate and waits through partial history and reset", () => {
    const { open, peer } = fixture();
    let a = open();
    a.load(12, true);
    a.scroll(642);
    const b = open(peer);
    b.load(10, true);
    expect(b.view.scrollTop).toBe(800);
    b.scroll(159);
    a = open();
    a.load(4);
    a.load(7);
    fireEvent.scroll(a.view);
    a.load(14, true);
    expect(a.view.scrollTop).toBe(642);
    a.load(0);
    fireEvent.scroll(a.view);
    a.load(12, true, 2);
    expect(a.view.scrollTop).toBe(442);
    const back = open(peer);
    back.load(12, true);
    expect(back.view.scrollTop).toBe(159);
  });

  it("keeps the reader on a reply when a later tool event folds it into a work log", () => {
    const { open, positions } = fixture();
    const a = open();
    const ts = new Date().toISOString();
    const prompt = (seq: number): UnifiedEvent => ({
      type: "user_message",
      seq,
      ts,
      id: "u" + seq,
      text: "request",
    });
    const tool = (seq: number): UnifiedEvent => ({
      type: "tool_call",
      seq,
      ts,
      kind: "file_read",
      status: "done",
      callId: "read" + seq,
      name: "Read",
    });
    const start: UnifiedEvent[] = [
      prompt(1),
      tool(2),
      { type: "assistant_text", seq: 3, ts, id: "intro", text: "starting" },
    ];
    const rest = [prompt(5), prompt(6), prompt(7), prompt(8)];
    a.show([...start, ...rest]);
    // A manual disclosure precedes the work for the bounded first request.
    a.scroll(322);
    expect(positions.get("codex:s1")?.key).toBe("assistant:intro");
    a.show([...start, tool(4), ...rest]);
    expect(positions.get("codex:s1")?.key).toBe("assistant:intro");
    expect(a.view.scrollTop).toBe(192);
    a.show([
      prompt(1),
      { ...tool(2), seq: 7 },
      ...rest.map((event) => ({ ...event, seq: event.seq + 5 })),
    ]);
    expect(positions.get("codex:s1")?.seq).toBe(7);
    expect(a.view.scrollTop).toBe(100);
  });

  it("aligns the visible commentary inside an expanded group with an earlier step", () => {
    const { open, positions } = fixture();
    const a = open();
    const ts = new Date().toISOString();
    const tool = (seq: number): UnifiedEvent => ({
      type: "tool_call",
      seq,
      ts,
      kind: "file_read",
      status: "done",
      callId: "t" + seq,
      name: "Read",
    });
    const start: UnifiedEvent[] = [
      tool(1),
      {
        type: "assistant_text",
        seq: 2,
        ts,
        id: "fragment",
        text: "partial reply",
      },
    ];
    const rest = Array.from({ length: 5 }, (_, i): UnifiedEvent => ({
      type: "user_message",
      id: "after" + i,
      seq: 4 + i,
      text: "question",
      ts,
    }));
    a.show([...start, ...rest]);
    expect(screen.queryByRole("button", { name: /Worked/ })).toBeNull();
    a.scroll(123);
    a.show([...start, tool(3), ...rest]);
    expect(
      screen
        .getByText("partial reply")
        .closest("[data-reading-step]")!
        .getBoundingClientRect().top,
    ).toBe(-23);
    expect(positions.get("codex:s1")?.key).toBe("assistant:fragment");
    // The first tool still occupies the same row after a rewrite removes the trailing tool.
    a.show([...start, ...rest]);
    expect(a.view.scrollTop).toBe(123);
    expect(positions.get("codex:s1")?.key).toBe("assistant:fragment");
    a.show([start[1], ...rest]);
    expect(positions.get("codex:s1")?.key).toBe("assistant:fragment");
    expect(a.view.scrollTop).toBe(23);
  });

  it("keeps leading activity without a loaded opener visible and anchored", () => {
    const { open, positions } = fixture();
    const a = open();
    const ts = new Date().toISOString();
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts,
        type: "assistant_text",
        phase: "commentary",
        text: "Note",
        id: "short",
      },
      {
        seq: 2,
        ts,
        type: "tool_call",
        callId: "tools",
        name: "Read",
        status: "running",
        kind: "file_read",
      },
      ...Array.from({ length: 4 }, (_, i): UnifiedEvent => ({
        seq: 3 + i,
        ts,
        type: "user_message",
        id: "u" + i,
        text: "request",
      })),
    ];
    a.show(events);
    expect(screen.queryByRole("button", { name: /Worked/ })).toBeNull();
    a.grow(400);
    a.scroll(90);
    expect(positions.get("codex:s1")?.key).toBe("assistant:short");
    a.grow(520);
    expect(a.view.scrollTop).toBe(90);

    // Outside the short comment, the offset belongs to the whole group.
    a.scroll(280);
    expect(positions.get("codex:s1")?.key).toBe("assistant:short");
    a.show([
      ...events,
      { seq: 7, ts, type: "user_message", id: "more", text: "more" },
    ]);
    expect(a.view.scrollTop).toBe(280);
  });

  it("pins a single tool when opening long details while following the end", () => {
    const { open, positions } = fixture();
    const session = makeSession({ status: "running" });
    const page = open(session);
    const ts = session.createdAt;
    page.show([
      { type: "user_message", id: "prompt", seq: 1, ts, text: "Check" },
      {
        type: "tool_call",
        name: "shell",
        kind: "command",
        seq: 2,
        ts,
        callId: "a",
        input: { command: "pnpm test" },
        status: "done",
      },
      {
        type: "tool_result",
        seq: 3,
        ts,
        callId: "a",
        output: "long output".repeat(500),
      },
    ]);
    const button = screen.getByRole("button", { name: "Working… 1 command" });
    fireEvent.click(screen.getByText("Working…"));
    expect(positions.get(session.id)?.key).toBe("tool:a");
    const row = button.closest("[data-reading-step]")!;
    const top = row.getBoundingClientRect().top;
    page.grow(500, 1);
    expect(row.getBoundingClientRect().top).toBe(top);
    const pinned = positions.get(session.id);
    fireEvent.click(screen.getByText("long output".repeat(500)));
    expect(positions.get(session.id)).toBe(pinned);
  });

  it("keeps a tool summary anchored across a history prepend", () => {
    const { open, positions } = fixture();
    const t = makeSession({ status: "running" });
    const page = open(t);
    const ts = t.createdAt;
    const events: UnifiedEvent[] = [
      { type: "user_message", ts, id: "u", seq: 1, text: "check" },
      ...["a", "b"].map((callId, i): UnifiedEvent => ({
        type: "tool_call",
        kind: "command",
        name: "shell",
        seq: i + 2,
        callId,
        status: "done",
        ts,
        input: callId,
      })),
    ];
    page.show(events);
    page.grow(600);
    const group = page.view.querySelector<HTMLElement>(
      '[data-reading-step="tools:a"]',
    )!;
    fireEvent.click(group);
    expect(positions.get(t.id)?.key).toBe("tools:a");
    const y = group.getBoundingClientRect().top;
    page.show([
      { type: "user_message", ts, id: "older", seq: 0, text: "older" },
      ...events,
    ]);
    expect(group.getBoundingClientRect().top).toBe(y);
    expect(positions.get(t.id)?.key).toBe("tools:a");
  });

  it("anchors a long inline range in the transcript", () => {
    const { open, positions } = fixture();
    const page = open();
    const steps = Array.from({ length: 12 }, (_, seq): UnifiedEvent => ({
      seq: seq + 1,
      ts: "2026-12-15T00:00:00Z",
      type: "tool_call",
      callId: "read" + seq,
      name: "Read",
      kind: "file_read",
      status: "running",
    }));
    page.show(steps);
    expect(page.view.querySelectorAll("[data-reading-step]")).toHaveLength(12);
    expect(page.view.querySelector("[data-work-steps]")).toBeNull();
    page.grow(400);
    page.scroll(85);
    expect(positions.get("codex:s1")?.key).toBe("tool:read0");

    page.show([...steps]);
    expect(page.view.scrollTop).toBe(85);
  });

  it("anchors a later tool when output grows above it in the same log", () => {
    const { open, positions } = fixture();
    const a = open();
    const ts = new Date().toISOString();
    const tools = [1, 2].map((seq): UnifiedEvent => ({
      seq,
      ts,
      type: "tool_call",
      callId: "t" + seq,
      name: "Read",
      status: "running",
      kind: "file_read",
    }));
    a.show(tools);
    a.grow(500);
    const second = a.view.querySelector('[data-reading-step="tool:t2"]')!;
    let y = 200;
    Object.defineProperty(second, "getBoundingClientRect", {
      value: () => new DOMRect(0, y - a.view.scrollTop, 300, 80),
    });
    a.scroll(225);
    expect(positions.get("codex:s1")?.key).toBe("tool:t2");
    y += 130;
    a.grow(630);
    expect(second.getBoundingClientRect().top).toBe(-25);
  });

  it("keeps a shortened anchor visible and does not mistake a layout clamp for scrolling to latest", () => {
    const a = fixture().open();
    a.load(10, true);
    a.grow(600);
    a.scroll(490);
    a.grow(0);
    expect(a.view.scrollTop).toBe(0);
    a.scroll(690);
    a.load(5);
    fireEvent.scroll(a.view);
    a.load(12, true);
    expect(a.view.scrollTop).toBe(690);
  });

  it("respects a pending upward scroll before the next batch commits", () => {
    const a = fixture().open();
    a.load(8);
    a.view.scrollTop = 363;
    a.load(14, true);
    fireEvent.scroll(a.view);
    expect(a.view.scrollTop).toBe(363);
  });

  it("follows the latest after a complete replacement loses the anchor", () => {
    const { open, positions } = fixture();
    const a = open();
    a.load(10, true);
    a.scroll(140);
    a.load(0);
    a.load(7, true, 5);
    expect(a.view.scrollTop).toBe(500);
    expect(positions.size).toBe(0);
  });
});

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

  it("exposes Fork inside the header Session actions menu when capabilities.forkSession is true, shows Antigravity forkedFrom empty banner, and displays controlled fallback forkError", () => {
    const onFork = vi.fn();
    const onDismissForkError = vi.fn();
    const forkSession = makeSession({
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
    });

    const { rerender } = render(
      <TranscriptPane
        session={forkSession}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onForkSession={onFork}
        forkError={{ message: "Workspace not trusted" }}
        onDismissForkError={onDismissForkError}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // Fork is no longer a standalone header button; it lives inside Session actions.
    expect(screen.queryByTestId("fork-session-button")).toBeNull();
    const actionsBtn = screen.getByTestId("session-actions-button");
    expect(actionsBtn.closest(".hidden")).toBeNull();

    // Pre-first-turn forked empty state banner
    expect(screen.getByTestId("forked-empty-banner").textContent).toContain(
      "prior context is preserved in memory",
    );

    // Fallback fork error banner renders when supplied by App.
    expect(screen.getByTestId("fork-error-banner").textContent).toContain(
      "Workspace not trusted",
    );

    // Opening Session actions menu exposes Fork and invokes onForkSession(session).
    fireEvent.click(actionsBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork" }));
    expect(onFork).toHaveBeenCalledWith(forkSession);

    // Hidden when no menu actions remain (capabilities.forkSession is false, no rename/pin/delete).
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
    expect(screen.queryByTestId("session-actions-button")).toBeNull();
  });

  it("renders Open fork action when forkError carries an uncertain sessionId", () => {
    const onSelect = vi.fn();
    render(
      <TranscriptPane
        session={makeSession({
          id: "codex:sess-B",
          nativeId: "sess-B",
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
        forkError={{
          message: "Fork did not settle cleanly",
          sessionId: "codex:child-99",
        }}
        onDismissForkError={vi.fn()}
        onBackMobile={vi.fn()}
        onForkSession={vi.fn()}
        onSelectSession={onSelect}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("open-uncertain-fork-button"));
    expect(onSelect).toHaveBeenCalledWith("codex:child-99");
  });

  it("disables Fork inside Session actions via forkDisabled without showing a busy header button", () => {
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

    fireEvent.click(screen.getByTestId("session-actions-button"));
    expect(
      screen
        .getByRole("menuitem", { name: /Fork/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(screen.queryByTestId("busy-fork-button")).toBeNull();
  });

  it("retains the latest edit when copying an unsent draft to a fork", () => {
    const replyDrafts = new ReplyDrafts();
    const onFork1 = vi.fn();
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

    const s1 = makeForkable("codex:s1");
    const s2 = makeForkable("codex:s2");
    const baseProps = {
      events: [],
      pendingInteractions: [],
      loading: false,
      connectionState: "connected" as const,
      globalConnectionState: "connected" as const,
      podiumSettings: null,
      onBackMobile: vi.fn(),
      onForkSession: onFork1,
      replyDrafts,
      onRefreshSession: vi.fn(),
      onSendMessage: vi.fn(),
      onInterruptTurn: vi.fn(),
      onRespondInteraction: vi.fn(),
      onToggleAwayMode: vi.fn(),
      onOpenRemoteApprovalModal: vi.fn(),
    };

    const { rerender } = render(<TranscriptPane {...baseProps} session={s1} />);

    const textarea1 = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea1, { target: { value: "Initial draft" } });
    fireEvent.click(screen.getByTestId("session-actions-button"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork" }));
    expect(onFork1).toHaveBeenCalledWith(s1);
    // The fork receives the most recent unsent text at completion.
    fireEvent.change(textarea1, {
      target: { value: "Initial draft + in-flight edit" },
    });
    replyDrafts.copy("codex:s1", "codex:s2");
    const onFork2 = vi.fn();
    rerender(
      <TranscriptPane {...baseProps} session={s2} onForkSession={onFork2} />,
    );

    const textarea2 = screen.getByLabelText(
      "Message input",
    ) as HTMLTextAreaElement;
    expect(textarea2.value).toBe("Initial draft + in-flight edit");

    fireEvent.click(screen.getByTestId("session-actions-button"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork" }));
    expect(onFork2).toHaveBeenCalledWith(s2);
    expect(replyDrafts.read("codex:s1").text).toEqual(
      "Initial draft + in-flight edit",
    );
  });

  it("enforces three-state Delete precedence and launches TurnNavigator from compact mobile sheet", () => {
    // 1. deleteSession: undefined -> omitted from menu.
    const onDelete = vi.fn();
    const { rerender } = render(
      <TranscriptPane
        session={makeSession({
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: true,
            renameSession: false,
            deleteSession: undefined,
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
        onForkSession={vi.fn()}
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("session-actions-button"));
    expect(screen.queryByRole("menuitem", { name: /Delete/ })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // 1b. Clicking Pin in the popover restores focus to the trigger button.
    const onTogglePinReady = vi.fn();
    rerender(
      <TranscriptPane
        session={makeSession({
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: false,
            renameSession: false,
            deleteSession: false,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "local",
          isRemote: false,
          ownerNodeId: "node-1",
          ownerName: "Local",
          ready: true,
          primaryReady: true,
          hasApiKey: true,
        }}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onTogglePin={onTogglePinReady}
        canPin
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    const triggerBtn = screen.getByTestId("session-actions-button");
    fireEvent.click(triggerBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Pin$/ }));
    expect(onTogglePinReady).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(triggerBtn);

    // 2. deleteSession: false + attached + running -> attached reason wins over running.
    rerender(
      <TranscriptPane
        session={makeSession({
          controlMode: "attached",
          status: "running",
          lockReason: "Open in another Codex terminal",
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: false,
            steerTurn: false,
            approveInteraction: false,
            interruptTurn: false,
            forkSession: false,
            renameSession: false,
            deleteSession: false,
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
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("session-actions-button"));
    const busyDelete = screen.getByRole("menuitem", {
      name: /Delete/,
    }) as HTMLButtonElement;
    expect(busyDelete.getAttribute("aria-disabled")).toBe("true");
    expect(busyDelete.textContent).toContain("Open in another Codex terminal");
    fireEvent.click(busyDelete);
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });

    // 3. Host offline -> single unified status strip, all session actions disabled without repeated subtext.
    const onRenameOffline = vi.fn();
    const onTogglePinOffline = vi.fn();
    rerender(
      <TranscriptPane
        session={makeSession({
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: true,
            renameSession: true,
            deleteSession: true,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "local",
          isRemote: false,
          ownerNodeId: undefined,
          ownerName: "Local",
          ready: false,
          primaryReady: false,
          hasApiKey: true,
        }}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="offline"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRenameSession={onRenameOffline}
        onTogglePin={onTogglePinOffline}
        canPin
        onForkSession={vi.fn()}
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    // Title-click rename is disabled while host is offline.
    expect(screen.queryByRole("button", { name: /Rename session/ })).toBeNull();
    fireEvent.click(screen.getByTestId("session-actions-button"));
    const offlineStrip = screen.getByTestId("session-actions-host-status");
    expect(offlineStrip.textContent).toContain("Host offline");
    for (const pattern of [/^Rename$/, /^Pin$/, /^Fork$/, /^Delete$/]) {
      const item = screen.getByRole("menuitem", { name: pattern });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(item.textContent).not.toContain("Host offline");
    }
    fireEvent.click(screen.getByRole("menuitem", { name: /^Rename$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Pin$/ }));
    expect(onRenameOffline).not.toHaveBeenCalled();
    expect(onTogglePinOffline).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });

    // 3b. Reconnecting -> single "Reconnecting…" strip, no duplicate per-row subtext.
    rerender(
      <TranscriptPane
        session={makeSession({
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: true,
            renameSession: true,
            deleteSession: true,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "local",
          isRemote: false,
          ownerNodeId: undefined,
          ownerName: "Local",
          ready: false,
          primaryReady: false,
          hasApiKey: true,
        }}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="reconnecting"
        globalConnectionState="reconnecting"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRenameSession={onRenameOffline}
        onTogglePin={onTogglePinOffline}
        canPin
        onForkSession={vi.fn()}
        forkDisabled
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("session-actions-button"));
    const reconnectingStrip = screen.getByTestId("session-actions-host-status");
    expect(reconnectingStrip.textContent).toContain("Reconnecting…");
    expect(
      screen.getByRole("menuitem", { name: /^Fork$/ }).textContent,
    ).not.toContain("Reconnecting…");
    expect(
      screen.getByRole("menuitem", { name: /^Delete$/ }).textContent,
    ).not.toContain("Reconnecting…");
    // Keyboard arrow navigation still traverses aria-disabled items.
    const menuEl = screen.getByRole("menu", { name: "Session actions" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: /^Rename$/ }),
    );
    fireEvent.keyDown(menuEl, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: /^Pin$/ }),
    );
    fireEvent.keyDown(window, { key: "Escape" });

    // 3c. Remote machine offline -> single strip names the remote machine, all actions disabled.
    rerender(
      <TranscriptPane
        session={makeSession({
          id: "ep:peer1:codex:s1",
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: true,
            renameSession: true,
            deleteSession: true,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "peer1",
          isRemote: true,
          ownerNodeId: "node-peer-1",
          ownerName: "Mac Studio",
          ready: false,
          primaryReady: true,
          peerStatus: "unreachable",
          hasApiKey: true,
        }}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRenameSession={onRenameOffline}
        onTogglePin={onTogglePinOffline}
        canPin={false}
        onForkSession={vi.fn()}
        forkDisabled
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("session-actions-button"));
    expect(
      screen.getByTestId("session-actions-host-status").textContent,
    ).toContain("Mac Studio offline");
    expect(
      screen
        .getByRole("menuitem", { name: /^Delete$/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitem", { name: /^Fork$/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitem", { name: /^Pin$/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    fireEvent.keyDown(window, { key: "Escape" });

    // 3d. Connected while primary identity verification is still pending -> "Checking connection…".
    rerender(
      <TranscriptPane
        session={makeSession({
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: false,
            renameSession: false,
            deleteSession: true,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "local",
          isRemote: false,
          ownerNodeId: "node-1",
          ownerName: "Local",
          ready: false,
          primaryReady: false,
          hasApiKey: true,
        }}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("session-actions-button"));
    expect(
      screen.getByTestId("session-actions-host-status").textContent,
    ).toContain("Checking connection…");
    fireEvent.keyDown(window, { key: "Escape" });

    // 4. Compact mobile sheet exposes Turns above the divider and opens TurnNavigator.
    const media = window.matchMedia("(width < 64rem)");
    vi.spyOn(media, "matches", "get").mockReturnValue(true);
    vi.spyOn(window, "matchMedia").mockReturnValue(media);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const pendingSession = makeSession({
      status: "waiting_approval",
      pendingInteractions: [
        {
          requestId: "req-1",
          sessionId: "codex:s1",
          ts: "2026-12-15T12:00:00Z",
          kind: "command_approval",
          title: "Run tests",
          actions: ["accept", "decline"],
        },
      ],
      capabilities: {
        discoverSessions: true,
        liveTail: true,
        sendMessage: false,
        steerTurn: false,
        approveInteraction: true,
        interruptTurn: true,
        forkSession: false,
        renameSession: false,
        deleteSession: false,
        configureSession: false,
        createSession: false,
      },
    });
    cleanup();
    render(
      <TranscriptPane
        session={pendingSession}
        events={[
          {
            seq: 1,
            ts: "2026-12-15T12:00:00Z",
            id: "u1",
            type: "user_message",
            text: "First prompt",
          },
        ]}
        pendingInteractions={pendingSession.pendingInteractions!}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onDeleteSession={onDelete}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("session-actions-button"));
    const sheetDialog = screen.getByRole("dialog", { name: "Session actions" });
    expect(sheetDialog.textContent).toContain(pendingSession.title);
    const turnsBtn = screen.getByRole("button", { name: "Turns" });
    fireEvent.click(turnsBtn);
    expect(
      screen.getByRole("dialog", { name: "Turn navigation" }),
    ).toBeTruthy();

    // 5. Coarse-pointer / narrow header disables direct title-tap rename (menu Rename remains available).
    cleanup();
    render(
      <TranscriptPane
        session={makeSession({
          title: "Touch Session",
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: false,
            renameSession: true,
            deleteSession: false,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "local",
          isRemote: false,
          ownerNodeId: "node-1",
          ownerName: "Local",
          ready: true,
          primaryReady: true,
          hasApiKey: true,
        }}
        events={[]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRenameSession={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Rename session/ })).toBeNull();
    expect(
      screen.getByRole("heading", { level: 2, name: "Touch Session" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByTestId("session-actions-button"));
    const renameBtn = screen.getByRole("button", { name: "Rename" });
    expect(renameBtn).toBeTruthy();

    // Choosing Rename from the menu on a narrow/coarse header and cancelling
    // must restore focus to the overflow actions trigger instead of document.body.
    fireEvent.click(renameBtn);
    const renameInput = screen.getByLabelText("Session title");
    expect(document.activeElement).toBe(renameInput);
    fireEvent.keyDown(renameInput, { key: "Escape" });
    expect(document.activeElement).toBe(
      screen.getByTestId("session-actions-button"),
    );
  });

  it("uses compact spacing for right-side header actions and inline rename controls", () => {
    const { container } = render(
      <TranscriptPane
        session={makeSession({
          capabilities: {
            discoverSessions: true,
            liveTail: true,
            sendMessage: true,
            steerTurn: false,
            approveInteraction: true,
            interruptTurn: true,
            forkSession: false,
            renameSession: true,
            deleteSession: true,
            configureSession: false,
            createSession: false,
          },
        })}
        sessionOwner={{
          endpointId: "local",
          isRemote: false,
          ownerNodeId: "node-1",
          ownerName: "Local",
          ready: true,
          primaryReady: true,
          hasApiKey: true,
        }}
        events={[
          {
            seq: 1,
            ts: "2026-12-10T23:55:00.000Z",
            type: "user_message",
            id: "u1",
            text: "Hello",
          },
        ]}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onNextPending={vi.fn()}
        onRenameSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn()}
        onInterruptTurn={vi.fn()}
        onRespondInteraction={vi.fn()}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const actions = container.querySelector("#session-actions");
    expect(actions?.classList.contains("gap-0")).toBe(true);
    expect(actions?.classList.contains("md:gap-0.5")).toBe(true);

    const turnsBtn = screen.getByRole("button", { name: "Turns" });
    const nextPendingBtn = screen.getByRole("button", {
      name: "Next pending request",
    });
    const actionsBtn = screen.getByTestId("session-actions-button");
    expect(turnsBtn.classList.contains("podium-session-icon-action")).toBe(
      true,
    );
    expect(turnsBtn.textContent).toBe("");
    expect(turnsBtn.getAttribute("title")).toBe("Turns");
    expect(
      nextPendingBtn.classList.contains("podium-session-icon-action"),
    ).toBe(true);
    expect(actionsBtn.classList.contains("podium-session-icon-action")).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("button", { name: /Rename session/ }));
    const saveBtn = screen.getByRole("button", { name: "Save title" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel rename" });
    expect(saveBtn.classList.contains("size-9")).toBe(true);
    expect(saveBtn.classList.contains("md:pointer-fine:size-8")).toBe(true);
    expect(cancelBtn.classList.contains("size-9")).toBe(true);
    expect(cancelBtn.classList.contains("md:pointer-fine:size-8")).toBe(true);
  });

  it("clips approval card dock horizontally and wraps long titles/commands without page overflow", () => {
    const longCmd =
      "python3 -c 'print(\"x\" * 500)' && curl https://example.com/" +
      "very-long-unbroken-segment-".repeat(12);
    const { container } = render(
      <TranscriptPane
        ownerReady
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

    const body = region?.querySelector("[data-approval-body]");
    const actions = region?.querySelector("[data-approval-actions]");
    expect(body?.textContent).toContain("/home/john/very/long/workspace/path");
    expect(body?.contains(actions!)).toBe(false);
    expect(
      Array.from(
        actions!.querySelectorAll("button"),
        (button) => button.getAttribute("aria-label") ?? button.textContent,
      ),
    ).toEqual(["Allow once", "Decline"]);
    expect(
      actions?.contains(screen.getByRole("button", { name: "Stop turn" })),
    ).toBe(false);
    expect(body?.textContent).toContain(longCmd);

    const preBlocks = Array.from(region?.querySelectorAll("pre") ?? []);
    expect(preBlocks.length).toBe(2);
    for (const pre of preBlocks) {
      expect(pre.className).toContain("max-w-full");
      expect(pre.className).toContain("whitespace-pre-wrap");
      expect(pre.className).toContain("overflow-y-auto");
      expect(pre.className).toContain("max-h-[8lh]");
    }
  });
});

describe("inline turn disclosure", () => {
  const ts = "2026-12-23T00:00:00Z";
  const start: UnifiedEvent[] = [
    {
      seq: 1,
      ts,
      type: "user_message",
      id: "u",
      text: "Check files",
      turnId: "a",
    },
    {
      seq: 2,
      ts,
      type: "assistant_text",
      phase: "commentary",
      id: "t",
      text: "Looking at files",
      turnId: "a",
    },
    {
      seq: 3,
      ts,
      type: "tool_call",
      kind: "command",
      name: "Shell",
      input: { command: "pnpm test" },
      callId: "c",
      status: "running",
      turnId: "a",
    },
    {
      seq: 4,
      ts,
      type: "tool_result",
      callId: "c",
      output: "42 passing",
      turnId: "a",
    },
    {
      seq: 5,
      ts,
      type: "assistant_text",
      phase: "final",
      id: "a",
      text: "First finding",
      turnId: "a",
    },
  ];
  const end = (
    outcome: "completed" | "failed" | "interrupted",
  ): UnifiedEvent => ({
    seq: 9,
    ts,
    type: "turn_status",
    status: "idle",
    turnId: "a",
    completion: { outcome, durationMs: 154000 },
  });
  const command = (
    seq: number,
    status: "running" | "done" = "done",
  ): UnifiedEvent => ({
    type: "tool_call",
    seq,
    ts,
    turnId: "a",
    callId: "cmd-" + seq,
    kind: "command",
    name: "shell",
    status,
    input: { command: "check " + seq },
  });
  const result = (
    seq: number,
    call: number,
    isError = false,
  ): Extract<UnifiedEvent, { type: "tool_result" }> => ({
    type: "tool_result",
    seq,
    ts,
    turnId: "a",
    callId: "cmd-" + call,
    output: "result " + call,
    isError,
  });
  const running = {
    session: makeSession({ status: "running", activeTurnId: "a" }),
  };

  it("shows tool input and output scrollbars independently of each other and the transcript", () => {
    vi.useFakeTimers();
    const { container } = renderPane(start, running);
    fireEvent.click(screen.getByRole("button", { name: "Ran pnpm test" }));
    const input = screen
      .getByRole("group", { name: "Input" })
      .querySelector("pre")!;
    const output = screen
      .getByRole("group", { name: "Output" })
      .querySelector("pre")!;
    expect(input.classList.contains("scrollbar-auto-hide")).toBe(true);
    expect(output.classList.contains("scrollbar-auto-hide")).toBe(true);
    const scrolling = () =>
      Array.from(container.querySelectorAll("[data-scrolling]"));
    expect(scrolling()).toEqual([]);
    fireEvent.scroll(input);
    expect(scrolling()).toEqual([input]);
    vi.advanceTimersByTime(300);
    fireEvent.scroll(output);
    expect(scrolling()).toEqual([input, output]);
    vi.advanceTimersByTime(300);
    expect(scrolling()).toEqual([output]);
    vi.advanceTimersByTime(300);
    expect(scrolling()).toEqual([]);
  });

  it.each(["failed", "interrupted"] as const)(
    "preserves the focused tool when Claude promotes a partial reply on %s",
    (outcome) => {
      const session = makeSession({
        id: "claude:s1",
        agentId: "claude",
        status: "running",
      });
      const events: UnifiedEvent[] = [start[0]];
      if (outcome === "failed") events.push(command(2));
      events.push({ ...start[1], seq: 3 }, command(4, "running"), result(5, 4));
      const { rerender } = renderPane(events, {
        session,
        history: { generation: "g" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: /Working.*1 command/ }),
      );
      const copy = screen.getByRole("button", { name: "Copy output" });
      const output = screen.getByText("result 4");
      copy.focus();
      rerender(
        pane(events, {
          session: { ...session, status: "idle" },
          history: {
            generation: "g",
            outcomes: [
              {
                generation: "g",
                opener: { id: "u", seq: 1 },
                content: { id: "t", seq: 3 },
                phase: "confirmed",
                completion: { outcome },
              },
            ],
          },
        }),
      );
      expect(
        screen.getByText("Looking at files").closest("[data-reading-step]"),
      ).toBeNull();
      expect(screen.getByText("result 4") === output).toBe(true);
      expect(document.activeElement === copy).toBe(true);
    },
  );

  it("jumps to the delayed Codex prompt when a disclosure shares its sequence", () => {
    const positions = new Map<string, ReadingPosition>();
    const { container } = renderPane(
      [
        { type: "turn_status", seq: 1, ts, turnId: "a", status: "running" },
        command(2, "running"),
        { ...start[0], seq: 3 },
        result(4, 2),
        start[4],
        end("completed"),
      ],
      { readingPositions: positions },
    );
    expect(
      container
        .querySelector('[data-reading-seq="3"]')
        ?.getAttribute("data-reading-key"),
    ).toBe("activity:u");
    fireEvent.click(screen.getByRole("button", { name: "Turns" }));
    fireEvent.click(screen.getByRole("button", { name: /Check files/ }));
    expect(positions.get("codex:s1")).toMatchObject({ key: "user:u", seq: 3 });
  });

  it("keeps one live label across parallel calls, partial completion and a result-only gap", () => {
    const events = [
      start[0],
      command(2),
      command(3, "running"),
      command(4, "running"),
    ];
    const { container, rerender } = renderPane(events, running);
    function cue(label: string) {
      const live = container.querySelectorAll(".podium-sweep");
      expect(live).toHaveLength(1);
      expect(live[0].textContent).toBe(label);
    }
    const group = screen.getByRole("button", { name: "Running 2 tools" });
    cue("Running 2 tools");
    expect(screen.queryByText("Working…")).toBeNull();
    expect(screen.queryByText("check 2")).toBeNull();
    fireEvent.click(group);
    cue("Runningcheck 4");
    expect(group.textContent).toBe("3 tool calls");
    fireEvent.click(group);
    events.push(result(5, 4));
    rerender(pane(events.slice(), running));
    cue("Runningcheck 3");
    expect(
      screen.getByRole("button", { name: "Running check 3 3 calls" }),
    ).toBe(group);
    events.push(result(6, 3));
    rerender(pane(events.slice(), running));
    cue("Working…");
    expect(screen.getByRole("button", { name: "Working… 3 calls" })).toBe(
      group,
    );
    events.push({ ...start[1], seq: 7 });
    rerender(pane(events.slice(), running));
    expect(group.textContent).toBe("Ran 3 commands");
    expect(screen.getByText("Looking at files")).toBeTruthy();
    cue("Working…");
    expect(screen.getByText("Working…").closest("button")).toBeNull();
  });

  it("keeps a focused single tool in place when a group forms or splits on a late failure", () => {
    const events = [start[0], command(2, "running")];
    const { rerender, container } = renderPane(events, running);
    const first = screen.getByRole("button", { name: "Running check 2" });
    fireEvent.click(first);
    first.focus();
    events.push(
      command(3, "running"),
      command(4, "running"),
      command(5, "running"),
    );
    rerender(pane(events.slice(), running));
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute("aria-expanded")).toBe("true");
    const inspected = screen.getByRole("button", { name: "Running check 4" });
    fireEvent.click(inspected);
    inspected.focus();
    events.push(result(6, 3, true));
    rerender(pane(events.slice(), running));
    expect(screen.getByRole("button", { name: "Failed check 3" })).toBeTruthy();
    expect(document.activeElement).toBe(inspected);
    expect(inspected.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".podium-sweep")).toHaveLength(1);
  });

  it("does not infer active work from thinking, completed commands or background results", () => {
    const events: UnifiedEvent[] = [
      start[0],
      {
        seq: 2,
        ts,
        type: "assistant_thinking",
        id: "hidden",
        text: "private",
        turnId: "a",
      },
    ];
    const { container, rerender } = renderPane(events, running);
    expect(screen.queryByText(/Thinking|private/)).toBeNull();
    expect(screen.getByText("Working…").closest("button")).toBeNull();
    expect(container.querySelector("[data-working-row]")).toBeTruthy();
    events.push(command(3), result(4, 3));
    rerender(pane(events.slice(), running));
    expect(container.querySelector("[data-working-row]")).toBeNull();
    const single = screen.getByRole("button", { name: "Working… 1 command" });
    fireEvent.click(single);
    expect(screen.getByText("result 3")).toBeTruthy();
    events.push(command(5, "running"), {
      type: "tool_result",
      seq: 6,
      turnId: "a",
      ts,
      callId: "cmd-5",
      output: "queued",
      backgrounded: true,
    });
    rerender(pane(events.slice(), running));
    expect(screen.getByText("Started in background")).toBeTruthy();
    expect(screen.getByText("Working…").closest("button")).toBeNull();
    expect(screen.queryByText("Running")).toBeNull();
  });

  it("pauses live cues for replay, requests, disconnection and confirmed outcomes", () => {
    const events = [start[0], command(2, "running")];
    const { container, rerender } = renderPane(events, running);
    expect(container.querySelector(".podium-sweep")).toBeTruthy();
    const stopped = () => {
      expect(container.querySelector(".podium-sweep")).toBeNull();
      expect(screen.queryByText("Working…")).toBeNull();
    };
    rerender(pane(events, { ...running, replayComplete: false }));
    stopped();
    rerender(pane(events, { ...running, connectionState: "reconnecting" }));
    stopped();
    expect(screen.getByText("Status unknown")).toBeTruthy();
    rerender(
      pane(events, { session: makeSession({ status: "waiting_question" }) }),
    );
    stopped();
    rerender(
      pane(events, { session: makeSession({ status: "waiting_approval" }) }),
    );
    stopped();
    rerender(
      pane([...events, result(3, 2), start[4], end("completed")], running),
    );
    stopped();
    rerender(pane([...events, result(3, 2), start[4], end("completed")]));
    stopped();
    expect(
      screen
        .getByRole("button", { name: /Worked for/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });
  it.each(["codex", "claude", "copilot", "antigravity"] as const)(
    "folds %s calls without introductory prose while running and keeps an inspected group open",
    (agentId) => {
      const turnId = agentId === "copilot" ? "copilot-interaction:a" : "a";
      const session = makeSession({ id: agentId + ":s1", agentId });
      const events: UnifiedEvent[] = [
        { ...start[0], turnId },
        { ...command(2), turnId },
        {
          type: "assistant_thinking",
          turnId,
          ts,
          id: "hidden",
          seq: 3,
          text: "Internal note",
        },
        { ...start[2], turnId, seq: 4 },
        {
          type: "tool_result",
          turnId,
          ts,
          callId: "c",
          seq: 5,
          output: "42 passing",
          backgrounded: false,
        },
        { ...start[4], turnId, seq: 6 },
      ];
      const { rerender } = renderPane(events, {
        session: { ...session, status: "running" },
        history: { generation: "g" },
      });
      const findCommand = () =>
        screen.getByRole("button", { name: "Ran pnpm test" });
      const findGroup = () =>
        screen.getByRole("button", { name: "Ran 2 commands" });
      expect(findGroup().getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByText("pnpm test")).toBeNull();
      fireEvent.click(findGroup());
      const inspected = findCommand();
      fireEvent.click(inspected);
      rerender(
        pane([...events, { ...end("completed"), turnId }], {
          session,
          history: { generation: "g" },
        }),
      );
      expect(findCommand()).toBe(inspected);
      const turn = screen.getByRole("button", { name: /Worked for/ });
      fireEvent.click(turn);
      fireEvent.click(turn);
      expect(findGroup().getAttribute("aria-expanded")).toBe("true");
      expect(screen.queryByText("Internal note")).toBeNull();
      expect(screen.getByText("42 passing")).toBeTruthy();
      fireEvent.click(findGroup());
      expect(screen.queryByText("42 passing")).toBeNull();
      fireEvent.click(findGroup());
      expect(screen.getByText("42 passing")).toBeTruthy();
      fireEvent.click(findCommand());
      expect(screen.queryByText("42 passing")).toBeNull();
      fireEvent.click(turn);
      fireEvent.click(turn);
      expect(findGroup().getAttribute("aria-expanded")).toBe("true");
      expect(findCommand().getAttribute("aria-expanded")).toBe("false");
    },
  );

  it("keeps Copilot tools live across a queued prompt and follows the latest pending call", () => {
    const a = "copilot-interaction:a";
    const b = "copilot-interaction:b";
    const session = makeSession({
      id: "copilot:queue",
      agentId: "copilot",
      status: "running",
    });
    const events: UnifiedEvent[] = [
      { ...start[0], turnId: a },
      { type: "turn_status", seq: 2, ts, status: "running", turnId: a },
      { ...command(3, "running"), turnId: a },
      { type: "user_message", id: "b", text: "Queued", seq: 4, ts, turnId: b },
      { ...command(5, "running"), turnId: a },
    ];
    const { rerender, container } = renderPane(events, { session });
    function cue(n: number) {
      expect(screen.queryByText("No result recorded")).toBeNull();
      const active = container.querySelectorAll(".podium-sweep");
      expect(active).toHaveLength(1);
      expect(active[0].textContent).toBe("Runningcheck " + n);
    }
    cue(5);
    events.push(
      { type: "turn_status", seq: 6, ts, status: "idle", turnId: a },
      { type: "turn_status", seq: 7, ts, status: "running", turnId: b },
      { ...command(8, "running"), turnId: b },
    );
    rerender(pane(events.slice(), { session }));
    cue(8);
    events.push({ ...result(9, 8), turnId: b });
    rerender(pane(events.slice(), { session }));
    cue(5);
    events.push({ ...result(10, 5), turnId: a });
    rerender(pane(events.slice(), { session }));
    cue(3);
  });

  it("keeps adjacent Copilot tools together across model steps and pins the toggle", () => {
    const turnId = "copilot-interaction:a";
    const readingPositions = new Map<string, ReadingPosition>();
    renderPane(
      [
        { ...start[0], turnId },
        { ...command(2), turnId },
        { type: "turn_status", ts, seq: 3, status: "idle", turnId },
        { type: "turn_status", ts, seq: 4, status: "running", turnId },
        { ...command(5, "running"), turnId },
      ],
      {
        readingPositions,
        session: makeSession({
          id: "copilot:live",
          agentId: "copilot",
          status: "running",
        }),
      },
    );
    const group = screen.getByRole("button", {
      name: "Running check 5 2 calls",
    });
    fireEvent.click(group);
    expect(readingPositions.get("copilot:live")?.key).toBe("tools:cmd-2");
    expect(screen.getByRole("button", { name: "Ran check 2" })).toBeTruthy();
    expect(screen.queryByText("Working…")).toBeNull();
  });

  it("preserves keyboard focus when another call is appended", () => {
    const events = [start[0], command(2, "running")];
    const { rerender } = renderPane(events, running);
    const focus = screen.getByRole("button", { name: "Running check 2" });
    focus.focus();
    expect(document.activeElement === focus).toBe(true);
    rerender(pane([...events, command(3, "running")], running));
    expect(document.activeElement === focus).toBe(true);
  });
  it("defers the first automatic group fold until replay completes", () => {
    const events = [start[0], command(2, "running"), command(3, "running")];
    const { container, rerender } = renderPane(events, {
      ...running,
      replayComplete: false,
    });
    expect(
      container.querySelectorAll('[data-reading-step^="tool:"]').length,
    ).toBe(2);
    rerender(pane(events, running));
    expect(
      container.querySelectorAll('[data-reading-step^="tool:"]').length,
    ).toBe(0);
  });
  it("returns the working indicator when a new turn starts before its prompt", () => {
    const events = [...start, end("completed")];
    const { container, rerender } = renderPane(events);
    rerender(
      pane(
        [
          ...events,
          { type: "turn_status", turnId: "b", seq: 10, ts, status: "running" },
        ],
        { session: makeSession({ status: "running", activeTurnId: "b" }) },
      ),
    );
    expect(container.querySelectorAll(".podium-sweep").length).toBe(1);
    expect(screen.queryByText(/Worked for/)).toBeTruthy();
  });
  it("clears reused tool state on generation replacement", () => {
    const events = [start[0], command(2, "running")];
    const { rerender } = renderPane(events, {
      ...running,
      history: { generation: "before" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Running check 2" }));
    rerender(pane(events, { ...running, history: { generation: "after" } }));
    expect(
      screen
        .getByRole("button", { name: "Running check 2" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });
  it("keeps an opened tool when its group splits then grows", () => {
    const events = [start[0], command(2, "running"), command(3, "running")];
    const { rerender } = renderPane(events, running);
    const group = screen.getByRole("button", { name: "Running 2 tools" });
    fireEvent.click(group);
    fireEvent.click(group);
    events.push(result(4, 2, true));
    rerender(pane(events.slice(), running));
    const last = screen.getByRole("button", { name: "Running check 3" });
    fireEvent.click(last);
    expect(last.getAttribute("aria-expanded")).toBe("true");
    rerender(pane([...events, command(5, "running")], running));
    expect(last.isConnected).toBe(true);
  });
  it("restores a fourth-file jump and expanded lines after the tools are hidden", async () => {
    const patch = [
      "*** Begin Patch",
      ...["a", "b", "c", "d"].map(
        (name, i) =>
          "*** Add File: " +
          name +
          ".ts\n" +
          Array(i === 3 ? 140 : 1)
            .fill("+const x = 1;")
            .join("\n"),
      ),
      "*** End Patch",
    ].join("\n");
    const events: UnifiedEvent[] = [
      start[0],
      {
        seq: 2,
        ts,
        turnId: "a",
        type: "tool_call",
        name: "apply_patch",
        kind: "file_edit",
        status: "done",
        callId: "cmd-2",
        input: patch,
      },
      { ...result(3, 2), exitCode: 0 },
      command(4),
      start[4],
      end("completed"),
    ];
    const { container } = renderPane(events);
    fireEvent.click(container.querySelector("[data-turn-files] summary")!);
    fireEvent.click(screen.getByRole("button", { name: "Diff for d.ts" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-diff-index")).toBe("3"),
    );
    fireEvent.click(screen.getByTestId("diff-expand-all"));
    const group = screen.getByRole("button", { name: "1 edit, 1 command" });
    fireEvent.click(group);
    fireEvent.click(group);
    expect(
      container
        .querySelector('[data-diff-index="3"]')
        ?.getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.getByTestId("diff-expand-all").textContent).toBe(
      "Collapse diff",
    );
  });

  it("retains a focused group header at completion", () => {
    const events = [start[0], command(2, "running"), command(3, "running")];
    const { rerender } = renderPane(events, running);
    const toggle = screen.getByRole("button", { name: "Running 2 tools" });
    toggle.focus();
    rerender(
      pane([
        ...events,
        result(4, 2),
        result(5, 3),
        { ...start[4], seq: 6 },
        end("completed"),
      ]),
    );
    expect(document.activeElement === toggle).toBe(true);
  });
  it("keeps open details from the partial replay as its generation is confirmed", () => {
    const events = [start[0], command(2, "running"), command(3, "running")];
    const { rerender } = renderPane(events, {
      ...running,
      replayComplete: false,
    });
    const f = screen.getByRole("button", { name: "Running check 3" });
    fireEvent.click(f);
    f.focus();
    rerender(
      pane(events, {
        ...running,
        history: { generation: "g" },
        replayComplete: true,
      }),
    );
    expect(f.isConnected).toBe(true);
    expect(f.getAttribute("aria-expanded")).toBe("true");
  });
  it("keeps Files changed anchored to the opener when stopped work is folded", () => {
    const events: UnifiedEvent[] = [
      start[0],
      {
        type: "tool_call",
        turnId: "a",
        ts,
        seq: 2,
        kind: "file_edit",
        name: "Edit",
        status: "done",
        input: { file_path: "login.ts" },
        callId: "cmd-2",
      },
      result(3, 2),
      end("interrupted"),
    ];
    const { container } = renderPane(events);
    const header = screen.getByRole("button", { name: /Stopped/ });
    const files = container.querySelector("[data-turn-files]")!;
    expect(header.getAttribute("aria-expanded")).toBe("false");
    for (const open of [false, true]) {
      if (open) fireEvent.click(header);
      const anchor = files.closest("[data-reading-key]");
      expect(anchor?.getAttribute("data-reading-key")).toBe("files:u");
      expect(anchor?.getAttribute("data-reading-seq")).toBe("1");
      expect(anchor?.parentElement === header.parentElement).toBe(true);
    }
  });

  it("anchors supplemental failures to the recorded prompt across renumbering", () => {
    const show = (seq: number) =>
      pane([{ type: "user_message", seq, id: "stable", ts, text: "request" }], {
        history: {
          generation: "g",
          outcomes: [
            {
              generation: "g",
              opener: { seq, id: "stable" },
              phase: "confirmed",
              completion: { outcome: "failed" },
              reason: "Recorded failure",
            },
          ],
        },
      });
    const { rerender } = render(show(1));
    for (const seq of [1, 23]) {
      rerender(show(seq));
      const row = screen
        .getByText("Recorded failure")
        .closest("[data-reading-key]");
      expect(row?.getAttribute("data-reading-key")).toBe("outcome:stable");
      expect(row?.getAttribute("data-reading-seq")).toBe(String(seq));
    }
  });

  it("keeps a pinned group focused as disconnect exposes its tools", () => {
    const events = [start[0], command(2, "running"), command(3, "running")];
    const { rerender } = renderPane(events, running);
    const toggle = screen.getByRole("button", { name: "Running 2 tools" });
    fireEvent.click(toggle);
    rerender(pane(events, { ...running, connectionState: "reconnecting" }));
    expect(!!document.activeElement?.closest("[data-reading-step]")).toBe(true);
  });
  it("avoids a stale active label on an inactive turn missing a result", () => {
    const events = [start[0], command(2, "running")];
    const { rerender } = renderPane(events, running);
    rerender(
      pane(
        [
          ...events,
          {
            type: "turn_status",
            turnId: "a",
            status: "error",
            error: "lost connection",
            seq: 4,
            ts,
          },
        ],
        { session: makeSession({ status: "error" }) },
      ),
    );
    expect(screen.queryByText("Running") === null).toBe(true);
  });
  it("selects live tools in a new owner following an older late result", () => {
    const records: UnifiedEvent[] = [
      start[0],
      command(2, "running"),
      {
        type: "user_message",
        text: "Second request",
        ts,
        turnId: "b",
        id: "b",
        seq: 3,
      },
      { ...command(4, "running"), turnId: "b" },
      result(5, 2),
    ];
    const { container } = renderPane(records, {
      session: makeSession({ status: "running", activeTurnId: "b" }),
    });
    expect(container.querySelector(".podium-sweep")?.textContent).toBe(
      "Runningcheck 4",
    );
  });
  const agyLive = {
    session: makeSession({
      agentId: "antigravity",
      id: "antigravity:s1",
      status: "running",
    }),
    history: { generation: "g" },
  };
  const agyCall = (
    seq: number,
    batch: number,
    idx: number,
  ): Extract<UnifiedEvent, { type: "tool_call" }> => ({
    type: "tool_call",
    seq,
    ts,
    name: "run_command",
    kind: "command",
    status: "running",
    input: { command: "check " + seq },
    callId: "agy-step-" + batch + "-" + idx,
  });
  const agyOutput = (
    seq: number,
    callId: string,
  ): Extract<UnifiedEvent, { type: "tool_result" }> => ({
    type: "tool_result",
    seq,
    ts,
    callId,
    output: "output " + seq,
    backgrounded: false,
  });
  for (const index of [0, 1, 2]) {
    it.each([
      [{ isError: true }, "Failed"],
      [{ backgrounded: true }, "Started in background"],
      [{ backgrounded: undefined }, "Status unknown"],
    ] as const)(
      `keeps the inspected Agy result grouped when call ${index} receives %j`,
      (flags, label) => {
        const events = [
          start[0],
          agyCall(2, 12, 0),
          agyCall(3, 12, 1),
          agyCall(4, 12, 2),
          agyOutput(5, "agy-batch-12-result-13"),
        ];
        const { rerender } = renderPane(events, agyLive);
        fireEvent.click(
          screen.getByRole("button", { name: "3 tool calls · 1 result" }),
        );
        const row = screen.getByRole("button", { name: "Unpaired result 13" });
        fireEvent.click(row);
        row.focus();
        rerender(
          pane(
            [...events, { ...agyOutput(6, "agy-step-12-" + index), ...flags }],
            agyLive,
          ),
        );
        expect(
          screen.getByRole("button", { name: label + " check " + (index + 2) }),
        ).toBeTruthy();
        const toggle = screen.getByRole("button", {
          name: "2 tool calls · 1 result",
        });
        expect(document.activeElement).toBe(row);
        expect(screen.getByText("output 5")).toBeTruthy();
        fireEvent.click(toggle);
        expect(screen.queryByText("Unpaired result")).toBeNull();
      },
    );
  }
  it("preserves normal grouping for consecutive single Agy calls with exact results", () => {
    renderPane(
      [
        start[0],
        agyCall(2, 9, 0),
        agyOutput(3, "agy-step-9-0"),
        agyCall(4, 12, 0),
        agyOutput(5, "agy-step-12-0"),
      ],
      agyLive,
    );
    const group = screen.getByRole("button", { name: /2 (calls|tools)/ });
    fireEvent.click(group);
    expect(screen.queryByText(/Unpaired result/)).toBeNull();
    expect(screen.getByRole("button", { name: "Ran check 2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ran check 4" })).toBeTruthy();
  });
  it.each(["complete", "reopen", "unconfirmed replay"])(
    "folds matched Agy calls around a background handoff on %s",
    (mode) => {
      const calls = Array.from({ length: 5 }, (_, i) => agyCall(i + 2, 12, i));
      const events = [
        start[0],
        ...calls,
        ...calls.map((c, i) => ({
          ...agyOutput(i + 7, c.callId),
          backgrounded: i === 2,
        })),
      ];
      const done = [
        ...events,
        { ...start[4], seq: 12 },
        {
          ...end("completed"),
          seq: 13,
          ...(mode === "unconfirmed replay" ? { completion: undefined } : {}),
        },
      ];
      const idle = {
        ...agyLive,
        session: { ...agyLive.session, status: "idle" as const },
      };
      const { container, rerender } =
        mode === "complete"
          ? renderPane(events, agyLive)
          : renderPane(done, idle);
      if (mode === "complete") rerender(pane(done, idle));
      const handoff = screen.getByRole("button", {
        name: "Started in background check 4",
      });
      if (mode === "unconfirmed replay") {
        expect(
          screen.getAllByRole("button", { name: "Ran 2 commands" }),
        ).toHaveLength(2);
        fireEvent.click(screen.getByRole("button", { name: "Hide activity" }));
      }
      expect(
        container.querySelectorAll('[data-reading-step^="tool:"]'),
      ).toHaveLength(1);
      const turn = screen.getByRole("button", {
        name: /Worked for|View activity/,
      });
      expect(turn.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(handoff);
      fireEvent.click(turn);
      expect(screen.getByText("output 9")).toBeTruthy();
      expect(
        screen.getAllByRole("button", { name: "Ran 2 commands" }),
      ).toHaveLength(2);
      fireEvent.click(turn);
      expect(handoff.isConnected).toBe(true);
      expect(screen.getByText("output 9")).toBeTruthy();
    },
  );
  it("keeps the unknown status of a trailing Agy result alongside the live cue", () => {
    renderPane(
      [
        start[0],
        agyCall(2, 12, 0),
        agyCall(3, 12, 1),
        agyOutput(4, "agy-step-12-0"),
        { ...agyOutput(5, "agy-step-12-1"), backgrounded: undefined },
      ],
      agyLive,
    );
    expect(
      screen.getByRole("button", { name: "Status unknown check 3" }),
    ).toBeTruthy();
    expect(screen.getByText("Working…")).toBeTruthy();
  });
  it.each([1, 2])(
    "keeps a focused Agy input when an adjacent step gets its first unpaired result (call count %i)",
    (count) => {
      const events = [
        start[0],
        agyCall(2, 9, 0),
        agyCall(3, 12, 0),
        ...(count === 2 ? [agyCall(4, 12, 1)] : []),
      ];
      const { rerender } = renderPane(events, agyLive);
      if (count === 2)
        fireEvent.click(
          screen.getByRole("button", { name: "Running 2 tools" }),
        );
      const input = screen.getByRole("button", { name: "Running check 3" });
      fireEvent.click(input);
      input.focus();
      rerender(
        pane([...events, agyOutput(5, "agy-batch-12-result-13")], agyLive),
      );
      expect(screen.getByText(/"command": "check 3"/)).toBeTruthy();
      expect(document.activeElement === input).toBe(true);
    },
  );
  it("keeps the reading position at the second Agy handoff when the turn folds", () => {
    const calls = [agyCall(2, 12, 0), agyCall(3, 12, 1), agyCall(4, 12, 2)];
    const events = [
      start[0],
      ...calls,
      ...calls.map((c, i) => ({
        ...agyOutput(i + 5, c.callId),
        backgrounded: i > 0,
      })),
    ];
    const readingPositions = new Map<string, ReadingPosition>();
    const options = { ...agyLive, readingPositions };
    const { container, rerender } = renderPane(events, options);
    const view = container.querySelector("main .overflow-y-auto")!;
    Object.defineProperty(view, "clientHeight", { value: 200 });
    const handoff = screen.getByRole("button", {
      name: "Started in background check 4",
    });
    fireEvent.click(handoff);
    expect(readingPositions.get(agyLive.session.id)?.seq).toBe(4);
    const done = [
      ...events,
      { ...start[4], seq: 8 },
      { ...end("completed"), seq: 9 },
    ];
    const idle = {
      ...options,
      session: { ...agyLive.session, status: "idle" as const },
    };
    rerender(pane(done, idle));
    const turn = screen.getByRole("button", { name: /Worked for/ });
    expect(turn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("output 7")).toBeTruthy();
    const position = readingPositions.get(agyLive.session.id)!;
    expect(position.seq).toBe(4);

    // The viewport edge is in the gap above the first visible handoff.
    const log = handoff.closest<HTMLElement>("[data-reading-group]")!;
    readingPositions.set(agyLive.session.id, {
      ...position,
      key: log.dataset.readingKey!,
      seq: Number(log.dataset.readingSeq),
      groupHeader: true,
    });
    rerender(pane([...done], idle));
    expect(turn.getAttribute("aria-expanded")).toBe("false");
  });
  it("groups all Agy steps consistently on the first unconfirmed replay with a handoff", () => {
    const calls = Array.from({ length: 4 }, (_, i) => agyCall(i + 2, 9, i));
    const events = [
      start[0],
      ...calls,
      ...calls.map((c, i) => agyOutput(i + 6, c.callId)),
      agyCall(10, 15, 0),
      agyCall(11, 15, 1),
      agyOutput(12, "agy-step-15-0"),
      { ...agyOutput(13, "agy-step-15-1"), backgrounded: true },
      { ...start[4], seq: 14 },
      { ...end("completed"), seq: 15, completion: undefined },
    ];
    const options = {
      ...agyLive,
      session: { ...agyLive.session, status: "idle" as const },
    };
    const { rerender } = renderPane(events, options);
    const group = screen.queryByRole("button", { name: "Ran 4 commands" });
    rerender(pane([...events], options));
    expect(
      screen.getByRole("button", { name: "Ran 4 commands" }) === group,
    ).toBe(true);
  });
  it("keeps a focused Agy input when only the preceding call has an exact match", () => {
    const events = [
      start[0],
      agyCall(2, 9, 0),
      agyOutput(3, "agy-step-9-0"),
      agyCall(4, 12, 0),
    ];
    const { rerender } = renderPane(events, agyLive);
    fireEvent.click(screen.getByRole("button", { name: /2 calls/ }));
    const input = screen.getByRole("button", { name: "Running check 4" });
    fireEvent.click(input);
    input.focus();
    rerender(
      pane([...events, agyOutput(5, "agy-batch-12-result-13")], agyLive),
    );
    expect(document.activeElement === input).toBe(true);
    expect(screen.getByText(/"command": "check 4"/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "1 tool call · 1 result" }),
    );
    expect(screen.queryByText("Unpaired result")).toBeNull();
    expect(screen.getByRole("button", { name: "Ran check 2" })).toBeTruthy();
  });
  it.each(["streaming", "partial replay"])(
    "keeps the first Agy input focused as its planner step becomes parallel during %s",
    (mode) => {
      const events = [
        start[0],
        agyCall(2, 9, 0),
        agyOutput(3, "agy-step-9-0"),
        agyCall(4, 12, 0),
      ];
      const options = { ...agyLive, replayComplete: mode === "streaming" };
      const { rerender } = renderPane(events, options);
      if (options.replayComplete)
        fireEvent.click(screen.getByRole("button", { name: /2 calls/ }));
      const input = screen.getByRole("button", { name: "Running check 4" });
      fireEvent.click(input);
      input.focus();

      const parallel = [...events, agyCall(5, 12, 1)];
      rerender(pane(parallel, options));
      if (!options.replayComplete) {
        expect(document.activeElement === input).toBe(true);
        rerender(pane(parallel, agyLive));
      }
      expect(document.activeElement === input).toBe(true);
      expect(screen.getByText(/"command": "check 4"/)).toBeTruthy();
      const summary = screen.getByRole("button", { name: "2 tool calls" });
      expect(summary.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(summary);
      expect(screen.getByRole("button", { name: "Ran check 2" })).toBeTruthy();
      expect(input.isConnected).toBe(false);
    },
  );
  it("keeps the Agy input mounted when a native handoff arrives before the unpaired result", () => {
    const events = [
      start[0],
      agyCall(2, 12, 0),
      agyCall(3, 12, 1),
      { ...agyOutput(4, "agy-step-12-0"), backgrounded: true },
    ];
    const { rerender } = renderPane(events, agyLive);
    const input = screen.getByRole("button", { name: "Running check 3" });
    fireEvent.click(input);
    input.focus();
    rerender(
      pane([...events, agyOutput(5, "agy-batch-12-result-13")], agyLive),
    );
    expect(
      screen
        .getByRole("button", { name: "1 tool call · 1 result" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(document.activeElement === input).toBe(true);
    expect(screen.getByText(/"command": "check 3"/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Started in background check 2" }),
    ).toBeTruthy();
  });
  it("keeps an Agy batch folded while a managed stop is reconciling", () => {
    const events = [
      start[0],
      agyCall(2, 12, 0),
      agyCall(3, 12, 1),
      agyOutput(4, "agy-batch-12-result-13"),
    ];
    const { rerender } = renderPane(events, agyLive);
    const group = screen.getByRole("button", {
      name: "2 tool calls · 1 result",
    });
    rerender(
      pane(events, {
        session: { ...agyLive.session, status: "idle", controlMode: "managed" },
        history: {
          generation: "g",
          outcomes: [
            {
              generation: "g",
              opener: { seq: 1, id: "u" },
              phase: "reconciling",
              completion: { outcome: "interrupted" },
              reason: "Stopped by user",
            },
          ],
        },
      }),
    );
    expect(group.isConnected).toBe(true);
    expect(screen.queryByText("Unpaired result")).toBeNull();
    expect(screen.getByText("Stopped by user")).toBeTruthy();
    fireEvent.click(group);
    expect(
      screen.getByRole("button", { name: "Unpaired result 13" }),
    ).toBeTruthy();
  });
  it("keeps new unpaired output in an existing Agy disclosure during partial replay", () => {
    const events = [start[0], agyCall(2, 12, 0), agyCall(3, 12, 1)];
    const { rerender } = renderPane(events, agyLive);
    const group = screen.getByRole("button", { name: "Running 2 tools" });
    rerender(
      pane([...events, agyOutput(4, "agy-batch-12-result-13")], {
        ...agyLive,
        replayComplete: false,
      }),
    );
    expect(group.textContent).toContain("2 tool calls · 1 result");
    expect(screen.queryByText("Unpaired result")).toBeNull();
    fireEvent.click(group);
    expect(
      screen.getByRole("button", { name: "Unpaired result 13" }),
    ).toBeTruthy();
  });
  it("keeps a scroll-only Agy result anchor in the second batch as replay completes", () => {
    const events = [
      start[0],
      agyCall(2, 9, 0),
      agyOutput(3, "agy-batch-9-result-10"),
      agyCall(4, 12, 0),
      agyCall(5, 12, 1),
      agyOutput(6, "agy-batch-12-result-13"),
    ];
    const readingPositions = new Map<string, ReadingPosition>();
    const options = { ...agyLive, readingPositions };
    const { rerender, container } = renderPane(events, {
      ...options,
      replayComplete: false,
    });
    const view = container.querySelector("main .overflow-y-auto")!;
    Object.defineProperty(view, "clientHeight", { value: 200 });
    const row = screen
      .getByRole("button", { name: "Unpaired result 13" })
      .closest("[data-reading-group]")!;
    readingPositions.set(agyLive.session.id, {
      key: "result:agy-batch-12-result-13",
      seq: 6,
      offset: 0,
      groupHeader: false,
      row: {
        key: row.getAttribute("data-reading-key")!,
        index: Array.from(row.parentElement!.children).indexOf(row),
      },
    });
    rerender(pane(events, options));
    const summary = screen.getByRole("button", {
      name: "2 tool calls · 1 result",
    });
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(readingPositions.get(agyLive.session.id)?.seq).toBe(4);
  });
  it("keeps an interrupted Agy batch and its handoff visible outside finished activity", () => {
    const events = [
      start[0],
      start[1],
      agyCall(3, 12, 0),
      agyCall(4, 12, 1),
      agyOutput(5, "agy-batch-12-result-13"),
      { ...agyOutput(6, "agy-step-12-1"), backgrounded: true },
    ];
    const options = {
      ...agyLive,
      session: { ...agyLive.session, status: "idle" as const },
    };
    const { rerender } = renderPane([...events, end("interrupted")], options);
    expect(
      screen.getByRole("button", { name: "1 tool call · 1 result" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Started in background check 4" }),
    ).toBeTruthy();
    rerender(
      pane(
        [
          ...events,
          { ...agyOutput(7, "agy-step-12-0"), isError: true },
          end("interrupted"),
        ],
        options,
      ),
    );
    expect(
      screen.getByRole("button", { name: "Unpaired result 13" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Failed check 3" })).toBeTruthy();
    expect(screen.queryByText(/tool calls? ·/)).toBeNull();
  });
  it("keeps focus on a partially replayed Agy result and leaves older unresolved tools inactive", () => {
    const events = [
      start[0],
      agyCall(2, 9, 0),
      agyCall(3, 12, 0),
      agyCall(4, 12, 1),
      agyOutput(5, "agy-batch-12-result-13"),
    ];
    const { rerender, container } = renderPane(events, {
      ...agyLive,
      replayComplete: false,
    });
    const row = screen.getByRole("button", { name: "Unpaired result 13" });
    row.focus();
    rerender(pane(events, agyLive));
    expect(document.activeElement).toBe(row);
    expect(container.querySelector(".podium-sweep")?.textContent).toBe(
      "Working…",
    );
  });
  it("keeps unpaired Agy results inside their own tool batch during live updates and replay", () => {
    const session = makeSession({
      id: "antigravity:s1",
      agentId: "antigravity",
    });
    const events: UnifiedEvent[] = [start[0]];
    function batch(step: number, count: number) {
      for (let i = 0; i < count; i++)
        events.push(agyCall(events.length + 1, step, i));
      return Array.from({ length: count }, (_, i) => ({
        ...agyOutput(
          events.length + 1 + i,
          "agy-batch-" + step + "-result-" + (step + 1 + i),
        ),
        output: "output " + (step + 1 + i),
      }));
    }
    const outputs = batch(4269, 10);
    const { rerender, container } = renderPane(events.slice(), agyLive);
    const toggle = screen.getByRole("button", { name: "Running 10 tools" });
    events.push(outputs[0]);
    rerender(pane(events.slice(), agyLive));
    expect(screen.queryByText(/agy-batch-/)).toBeNull();
    expect(toggle.textContent).toContain("10 tool calls");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /Input check 2$/ }));
    expect(screen.getByText(/"command": "check 2"/)).toBeTruthy();
    expect(screen.queryByText("output 4270")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Unpaired result 4270" }),
    );
    events.push(...outputs.slice(1));
    const next = batch(4280, 6);
    events.push(...next);
    rerender(pane(events.slice(), agyLive));
    expect(screen.getByText("output 4270")).toBeTruthy();
    expect(
      container.querySelectorAll('[data-reading-step^="result:"]'),
    ).toHaveLength(10);
    fireEvent.click(toggle);
    rerender(pane(events.slice(), { session, history: agyLive.history }));
    expect(
      container.querySelectorAll('[data-reading-step^="result:"]'),
    ).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: "10 tool calls · 10 results" }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "6 tool calls · 6 results" }),
    );
    expect(
      container.querySelectorAll('[data-reading-step^="result:"]'),
    ).toHaveLength(6);
    fireEvent.click(
      screen.getByRole("button", { name: "Unpaired result 4286" }),
    );
    expect(screen.getByText("output 4286")).toBeTruthy();
    expect(screen.queryByText(/agy-batch-/)).toBeNull();
  });
  it("never labels Agy output as successful if the handoff flag is missing", () => {
    const records: UnifiedEvent[] = [
      start[0],
      command(2, "running"),
      result(3, 2),
    ];
    renderPane(records, {
      session: makeSession({ agentId: "antigravity", status: "running" }),
    });
    expect(screen.getByText("Status unknown")).toBeTruthy();
    expect(screen.queryByText("Ran")).toBeNull();
  });
  it("does not use an old choice while a replacement generation replays", () => {
    const events = [start[0], command(2, "running")];
    const { rerender } = renderPane(events, {
      ...running,
      history: { generation: "old" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Running check 2" }));
    for (const replayComplete of [false, true]) {
      rerender(
        pane(events, {
          ...running,
          history: { generation: "new" },
          replayComplete,
        }),
      );
      expect(
        screen
          .getByRole("button", { name: "Running check 2" })
          .getAttribute("aria-expanded"),
      ).toBe("false");
    }
  });
  it("does not fold a new group when reconnect adds another call until replay completes", () => {
    const events = [start[0], command(2, "running")];
    const { rerender, container } = renderPane(events, running);
    events.push(command(3, "running"));
    rerender(pane(events.slice(), { ...running, replayComplete: false }));
    expect(
      container.querySelectorAll('[data-reading-step^="tool:"]'),
    ).toHaveLength(2);
    rerender(pane(events.slice(), running));
    expect(
      screen
        .getByRole("button", { name: "Running 2 tools" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    rerender(pane(events.slice(), { ...running, replayComplete: false }));
    expect(
      container.querySelectorAll('[data-reading-step^="tool:"]'),
    ).toHaveLength(0);
  });
  it("keeps a pending new start across a named late terminal from a previous turn", () => {
    const events: UnifiedEvent[] = [
      ...start,
      { type: "turn_status", ts, turnId: "b", seq: 8, status: "running" },
      end("completed"),
    ];
    const session = makeSession({ status: "running" });
    const { rerender, container } = renderPane(events, { session });
    expect(screen.getByText("Working…")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Worked for/ })).toBeTruthy();
    rerender(
      pane(
        [
          ...events,
          { type: "user_message", seq: 10, ts, text: "next", id: "b" },
          { ...command(11, "running"), turnId: "b" },
        ],
        { session },
      ),
    );
    expect(container.querySelector(".podium-sweep")?.textContent).toBe(
      "Runningcheck 11",
    );
  });

  it("keeps the reader on a tool reopened during a slow revisit to a known session", () => {
    const events = [start[0], command(2, "running"), command(3, "running")];
    const confirmed = { ...running, history: { generation: "g" } };
    const { rerender } = renderPane(events, confirmed);
    rerender(pane([], { session: makeSession({ id: "codex:other" }) }));
    rerender(pane(events, { ...running, replayComplete: false }));
    const inspected = screen.getByRole("button", { name: "Running check 3" });
    fireEvent.click(inspected);
    inspected.focus();
    rerender(pane(events, confirmed));
    expect(inspected.isConnected).toBe(true);
    expect(inspected.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement === inspected).toBe(true);
  });

  it("restores a saved open detail after confirming a previously visited session", () => {
    const events = [start[0], command(2, "running")];
    const confirmed = { ...running, history: { generation: "g" } };
    const { rerender } = renderPane(events, {
      ...running,
      replayComplete: false,
    });
    rerender(pane(events, confirmed));
    const read = () => screen.getByRole("button", { name: "Running check 2" });
    fireEvent.click(read());
    expect(read().getAttribute("aria-expanded")).toBe("true");
    rerender(pane([], { session: makeSession({ id: "codex:other" }) }));
    rerender(pane(events, { ...running, replayComplete: false }));
    expect(read().getAttribute("aria-expanded")).toBe("false");
    rerender(pane(events, confirmed));
    expect(read().getAttribute("aria-expanded")).toBe("true");
  });

  it.each(["reopen", "select Diff", "toggle file", "new generation"])(
    "restores only untouched patch choices during slow replay (%s)",
    (action) => {
      const patch = [
        "*** Begin Patch",
        "*** Add File: file.ts",
        ...Array(140).fill("+let x = 1;"),
        "*** End Patch",
      ].join("\n");
      const events: UnifiedEvent[] = [
        start[0],
        {
          seq: 2,
          ts,
          turnId: "a",
          type: "tool_call",
          name: "apply_patch",
          kind: "file_edit",
          status: "done",
          callId: "cmd-2",
          input: patch,
        },
        result(3, 2),
        start[4],
        end("completed"),
      ];
      const { rerender, container } = renderPane(events, {
        history: { generation: "g" },
      });
      const edit = () => screen.getByRole("button", { name: "Edited file.ts" });
      const file = () =>
        container.querySelector<HTMLElement>('[data-diff-index="0"]')!;
      const diff = () => screen.getByRole("button", { name: "Diff" });
      fireEvent.click(screen.getByRole("button", { name: /Worked for/ }));
      fireEvent.click(edit());
      fireEvent.click(screen.getByTestId("diff-expand-all"));
      fireEvent.click(screen.getByRole("button", { name: "Raw" }));

      rerender(pane([], { session: makeSession({ id: "codex:other" }) }));
      rerender(pane(events.slice(0, 3), { replayComplete: false }));
      fireEvent.click(edit());
      if (action === "select Diff") fireEvent.click(diff());
      if (action === "toggle file") fireEvent.click(file());
      const generation = action === "new generation" ? "new" : "g";
      rerender(pane(events, { history: { generation } }));

      expect(diff().getAttribute("aria-pressed")).toBe(
        String(action !== "reopen"),
      );
      if (action === "reopen") fireEvent.click(diff());
      if (action === "toggle file") {
        expect(file().getAttribute("aria-expanded")).toBe("false");
        fireEvent.click(file());
      }
      expect(screen.getByTestId("diff-expand-all").textContent).toBe(
        action === "new generation"
          ? "Show all 140 lines (60 hidden)"
          : "Collapse diff",
      );
    },
  );

  it("moves group focus to the first available detail after a split", () => {
    const first = { ...command(2, "running"), input: undefined };
    const events = [start[0], first, command(3, "running")];
    const { rerender } = renderPane(events, running);
    const toggle = screen.getByRole("button", { name: "Running 2 tools" });
    toggle.focus();
    rerender(pane([...events, result(4, 3, true)], running));
    expect(
      document.activeElement ===
        screen.getByRole("button", { name: "Failed check 3" }),
    ).toBe(true);
  });

  it("binds pending choices to the first known generation", () => {
    const events = [start[0], command(2, "running")];
    const partial = { ...running, replayComplete: false };
    const { rerender } = renderPane(events, partial);
    const read = () => screen.getByRole("button", { name: "Running check 2" });
    fireEvent.click(read());
    rerender(pane(events, { ...partial, history: { generation: "g" } }));
    expect(read().getAttribute("aria-expanded")).toBe("true");
    rerender(pane(events, { ...partial, history: { generation: "next" } }));
    expect(read().getAttribute("aria-expanded")).toBe("false");
  });

  it("respects details closed during replay while restoring untouched choices", () => {
    const events = [
      start[0],
      command(2, "running"),
      { ...start[1], seq: 3 },
      command(4, "running"),
    ];
    const confirmed = { ...running, history: { generation: "g" } };
    const { rerender } = renderPane(events, confirmed);
    const read = (n: number) =>
      screen.getByRole("button", { name: "Running check " + n });
    fireEvent.click(read(2));
    fireEvent.click(read(4));
    rerender(pane([], { session: makeSession({ id: "codex:other" }) }));
    rerender(pane(events, { ...running, replayComplete: false }));
    fireEvent.click(read(2));
    fireEvent.click(read(2));
    rerender(pane(events, confirmed));
    expect(read(2).getAttribute("aria-expanded")).toBe("false");
    expect(read(4).getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps a detail clicked during replay open even if the turn was previously closed", () => {
    const events = [...start, end("completed")];
    const confirmed = { history: { generation: "g" } };
    const { rerender } = renderPane(events, confirmed);
    const outer = () => screen.getByRole("button", { name: /Worked for/ });
    fireEvent.click(outer());
    fireEvent.click(outer());
    rerender(pane([], { session: makeSession({ id: "codex:other" }) }));
    rerender(pane(start, { replayComplete: false }));
    const inspected = screen.getByRole("button", { name: "Ran pnpm test" });
    fireEvent.click(inspected);
    rerender(pane(events, confirmed));
    expect(outer().getAttribute("aria-expanded")).toBe("true");
    expect(inspected.isConnected).toBe(true);
  });

  it("waits for the replay marker before restoring choices from a legacy peer", () => {
    const events = [start[0], command(2, "running")];
    const { rerender } = renderPane(events, running);
    const read = () => screen.getByRole("button", { name: "Running check 2" });
    fireEvent.click(read());
    rerender(pane([], { session: makeSession({ id: "codex:other" }) }));
    rerender(pane(events, { ...running, replayComplete: false }));
    expect(read().getAttribute("aria-expanded")).toBe("false");
    rerender(pane(events, { ...running, history: { generation: "g" } }));
    expect(read().getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps commentary, single calls and errors outside neighboring groups", () => {
    renderPane([
      start[0],
      command(2),
      { ...start[1], seq: 3 },
      command(4),
      command(5),
      {
        type: "tool_result",
        ts,
        seq: 6,
        turnId: "a",
        callId: "cmd-5",
        output: "oops",
        exitCode: 1,
      },
      command(7),
      command(8),
      { ...start[4], seq: 9 },
      { ...end("completed"), seq: 10 },
    ]);
    fireEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    expect(screen.getByText("Looking at files")).toBeTruthy();
    for (const name of [
      "Ran check 2",
      "Ran check 4",
      "Failed check 5",
      "Ran 2 commands",
    ])
      expect(screen.getByRole("button", { name })).toBeTruthy();
    expect(screen.queryByText("check 7")).toBeNull();
  });

  it("keeps raw details open after jumping to an edit without a diff", async () => {
    const { container } = renderPane([
      start[0],
      {
        seq: 2,
        ts,
        turnId: "a",
        type: "tool_call",
        name: "Edit",
        kind: "file_edit",
        status: "done",
        callId: "cmd-2",
        input: { file_path: "login.ts" },
      },
      result(3, 2),
      start[4],
      end("completed"),
    ]);
    fireEvent.click(container.querySelector("[data-turn-files] summary")!);
    fireEvent.click(screen.getByRole("button", { name: "Raw for login.ts" }));
    const edit = screen.getByRole("button", { name: "Edited login.ts" });
    await waitFor(() => expect(document.activeElement === edit).toBe(true));
    expect(edit.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("result 2")).toBeTruthy();
    expect(screen.queryByTestId("tool-diff-toggle")).toBeNull();
  });

  it("reveals the first edit in a collapsed group and focuses the actual diff", async () => {
    const { container } = renderPane([
      start[0],
      {
        type: "tool_call",
        seq: 2,
        ts,
        turnId: "a",
        callId: "edit",
        name: "apply_patch",
        kind: "file_edit",
        status: "done",
        input:
          "*** Begin Patch\n*** Update File: login.ts\n@@\n-old\n+new\n*** End Patch",
      },
      {
        type: "tool_result",
        seq: 3,
        ts,
        turnId: "a",
        callId: "edit",
        output: "ok",
        exitCode: 0,
      },
      command(4),
      start[4],
      end("completed"),
    ]);
    fireEvent.click(container.querySelector("[data-turn-files] summary")!);
    fireEvent.click(screen.getByRole("button", { name: "Diff for login.ts" }));
    expect(
      screen
        .getByRole("button", { name: "1 edit, 1 command" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Ran check 4" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-diff-index")).toBe("0"),
    );
  });

  it("omits thinking between visible progress and a tool, even on expansion", () => {
    const records: UnifiedEvent[] = [
      ...start.slice(0, 2),
      {
        type: "assistant_thinking",
        seq: 3,
        ts,
        id: "hidden",
        text: "Internal note",
        turnId: "a",
      },
      ...start.slice(2).map((event) => ({ ...event, seq: event.seq + 1 })),
    ];
    const { container, rerender } = renderPane(records, {
      session: makeSession({ status: "running" }),
    });
    const expectProgressAndTool = () => {
      expect(screen.queryByText("Reasoning")).toBeNull();
      expect(screen.queryByText("Internal note")).toBeNull();
      expect(
        Array.from(container.querySelectorAll("[data-reading-step]"), (row) =>
          row.getAttribute("data-reading-step"),
        ),
      ).toEqual(["assistant:t", "tool:c"]);
      expect(screen.getByText("Looking at files")).toBeTruthy();
      expect(screen.getByText("First finding")).toBeTruthy();
    };
    expectProgressAndTool();
    rerender(pane([...records, end("completed")]));
    fireEvent.click(screen.getByRole("button", { name: "Worked for 2m 34s" }));
    expectProgressAndTool();
  });
  it.each([
    ["completed", "Worked for"],
    ["failed", "Failed after"],
    ["interrupted", "Stopped after"],
  ] as const)(
    "folds %s once and keeps both replies on opposite sides of a steer",
    (outcome, verb) => {
      const { rerender } = renderPane(start, {
        session: makeSession({ status: "running" }),
      });
      expect(screen.getByText("Looking at files")).toBeTruthy();
      const before = screen.getByText("First finding");
      const records: UnifiedEvent[] = [
        ...start,
        {
          type: "user_message",
          ts,
          seq: 6,
          id: "s",
          turnId: "a",
          text: "And tests",
        },
        {
          type: "assistant_text",
          phase: "commentary",
          seq: 7,
          ts,
          turnId: "a",
          id: "more",
          text: "More work",
        },
        {
          type: "assistant_text",
          seq: 8,
          ts,
          turnId: "a",
          id: "next",
          text: "Second finding",
        },
        end(outcome),
      ];
      rerender(pane(records));
      const button = screen.getByRole("button", { name: verb + " 2m 34s" });
      expect(button.firstChild?.textContent).toBe(verb + " 2m 34s");
      expect(button.lastChild).toBe(
        button.querySelector('svg[aria-hidden="true"]'),
      );
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(
        button
          .getAttribute("aria-controls")
          ?.split(" ")
          .map((id) => document.getElementById(id)?.hidden),
      ).toEqual([true, true]);
      expect(screen.queryByText("Looking at files")).toBeNull();
      expect(screen.getByText("First finding")).toBe(before);
      expect(screen.getByText("Second finding")).toBeTruthy();
      fireEvent.click(button);
      const steer = screen.getByText("And tests");
      expect(
        steer.compareDocumentPosition(screen.getByText("More work")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Ran pnpm test/ }));
      expect(screen.getByText("42 passing")).toBeTruthy();
      fireEvent.click(button);
      expect(screen.queryByText("42 passing")).toBeNull();
      fireEvent.click(button);
      expect(screen.getByText("42 passing")).toBeTruthy();
    },
  );
  it("protects inspection and defers the fold through replay and outstanding requests", () => {
    const done = [...start, end("completed")];
    const { rerender } = renderPane(done, { replayComplete: false });
    expect(screen.queryByText(/Worked/)).toBeNull();
    rerender(
      pane(done, {
        session: makeSession({
          pendingInteractions: [
            {
              ts,
              title: "Allow",
              requestId: "q",
              kind: "command_approval",
              sessionId: "codex:s1",
              turnId: "a",
            },
          ],
        }),
      }),
    );
    expect(screen.queryByText(/Worked/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Ran pnpm test/ }));
    rerender(pane(done));
    expect(screen.getByText("42 passing")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: /Worked/ })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  });
  it("leaves cold history open and scopes a manual choice to the transcript generation", () => {
    const records: UnifiedEvent[] = [
      ...start,
      { ts, seq: 6, type: "turn_status", turnId: "a", status: "idle" },
    ];
    const show = (generation: string) =>
      pane(records, { history: { generation } });
    const { rerender } = render(show("one"));
    fireEvent.click(screen.getByRole("button", { name: "Hide activity" }));
    rerender(show("one"));
    expect(screen.queryByText("Looking at files")).toBeNull();
    rerender(show("two"));
    expect(screen.getByText("Looking at files")).toBeTruthy();
  });
  it.each([true, false])(
    "keeps a runtime-only disclosure through a provisional correction, opened %s",
    (opened) => {
      const session = makeSession({ agentId: "claude", id: "claude:managed" });
      const record = {
        generation: "g",
        opener: { seq: 1, id: "u" },
        content: { seq: 5, id: "a" },
        phase: "confirmed" as const,
        completion: { outcome: "completed" as const },
      };
      const { rerender } = renderPane(start, {
        session,
        history: { generation: "g", outcomes: [record] },
      });
      if (opened)
        fireEvent.click(screen.getByRole("button", { name: "View activity" }));
      rerender(
        pane(start, {
          session,
          history: {
            generation: "g",
            outcomes: [
              {
                ...record,
                phase: "reconciling",
                completion: { outcome: "failed" },
                reason: "Process exited",
              },
            ],
          },
        }),
      );
      expect(
        screen
          .getByRole("button", { name: "Failed" })
          .getAttribute("aria-expanded"),
      ).toBe(String(opened));
      expect(screen.getByText("First finding")).toBeTruthy();
      expect(screen.getByText("Process exited")).toBeTruthy();
    },
  );
  it.each([true, false])(
    "keeps a manual disclosure through a provisional failure, opened %s",
    (opened) => {
      const session = makeSession({ agentId: "claude", id: "claude:cold" });
      const events: UnifiedEvent[] = [
        ...start,
        {
          type: "user_message",
          id: "b",
          text: "Next request",
          ts,
          seq: 6,
          turnId: "b",
        },
      ];
      const { rerender } = renderPane(events, {
        session,
        history: { generation: "g" },
      });
      if (!opened)
        fireEvent.click(screen.getByRole("button", { name: "Hide activity" }));
      rerender(
        pane(events, {
          session,
          history: {
            generation: "g",
            outcomes: [
              {
                generation: "g",
                opener: { seq: 1, id: "u" },
                content: { seq: 5, id: "a" },
                phase: "reconciling",
                completion: { outcome: "failed" },
                reason: "Process exited",
              },
            ],
          },
        }),
      );
      expect(
        screen
          .getByRole("button", { name: "Failed" })
          .getAttribute("aria-expanded"),
      ).toBe(String(opened));
      expect(!!screen.queryByText("Looking at files")).toBe(opened);
      expect(screen.getByText("Process exited")).toBeTruthy();
    },
  );
  it("announces all failures delivered in the same render", () => {
    const { rerender } = renderPane(start);
    rerender(
      pane([
        ...start,
        {
          type: "turn_status",
          seq: 6,
          ts,
          status: "error",
          error: "First issue",
        },
        {
          type: "turn_status",
          seq: 7,
          ts,
          status: "error",
          error: "Second issue",
        },
      ]),
    );
    expect(screen.getByTestId("live-turn-error-announcer").textContent).toBe(
      "Error: First issue\nError: Second issue",
    );
  });
  it("keeps existing folds across reconnect and relabels a corrected result without announcing twice", () => {
    const events = [...start, end("completed")];
    const { rerender } = renderPane(events, { history: { generation: "g" } });
    rerender(
      pane(events, { history: { generation: "g" }, replayComplete: false }),
    );
    expect(screen.queryByText("Looking at files")).toBeNull();
    rerender(pane(events, { history: { generation: "g" } }));
    const fact = {
      generation: "g",
      opener: { seq: 1, id: "u" },
      content: { seq: 5, id: "a" },
      phase: "reconciling" as const,
      completion: { outcome: "failed" as const },
      reason: "Worker exited",
    };
    rerender(pane(events, { history: { generation: "g", outcomes: [fact] } }));
    expect(
      screen
        .getByRole("button", { name: "Failed" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    const alert = screen.getByTestId("live-turn-error-announcer");
    expect(alert.textContent).toContain("Worker exited");
    const announced = alert.querySelector("span");
    rerender(
      pane(events, {
        history: {
          generation: "g",
          outcomes: [{ ...fact, phase: "confirmed" }],
        },
      }),
    );
    expect(alert.querySelector("span")).toBe(announced);
    rerender(
      pane(
        [
          ...start,
          {
            seq: 10,
            ts,
            type: "turn_status",
            turnId: "a",
            status: "error",
            completion: { outcome: "failed" },
            error: "Worker exited",
          },
        ],
        {
          history: {
            generation: "g",
            outcomes: [{ ...fact, phase: "confirmed" }],
          },
        },
      ),
    );
    expect(screen.getAllByText("Worker exited")).toHaveLength(1);
    expect(alert.querySelector("span")).toBe(announced);
  });
  it("renders an exceptional reason immediately and waits for the referenced reply", () => {
    const history = {
      generation: "g",
      outcomes: [
        {
          generation: "g",
          opener: { seq: 1, id: "u" },
          content: { seq: 5, id: "a" },
          phase: "confirmed" as const,
          completion: { outcome: "failed" as const },
          reason: "Network failed",
        },
      ],
    };
    const { rerender } = renderPane(start.slice(0, 4), { history });
    expect(screen.getByText("Network failed")).toBeTruthy();
    expect(screen.getByText("Looking at files")).toBeTruthy();
    rerender(pane(start, { history }));
    expect(screen.getByRole("button", { name: "Failed" })).toBeTruthy();
    expect(screen.getAllByText("Network failed")).toHaveLength(1);
    expect(screen.queryByText("Looking at files")).toBeNull();
  });

  it("marks data-turn-continues only when a folded turn has trailing same-turn content", () => {
    const { rerender } = renderPane([
      ...start.slice(0, 4),
      end("interrupted"),
      {
        seq: 10,
        ts,
        type: "user_message",
        id: "u2",
        turnId: "b",
        text: "Next question",
      },
    ]);
    const stopped = screen.getByRole("button", { name: /Stopped/ });
    expect(stopped.hasAttribute("data-turn-continues")).toBe(false);

    rerender(
      pane([
        ...start,
        end("completed"),
        {
          seq: 10,
          ts,
          type: "user_message",
          id: "u2",
          turnId: "b",
          text: "Next question",
        },
      ]),
    );
    const worked = screen.getByRole("button", { name: /Worked for/ });
    expect(worked.hasAttribute("data-turn-continues")).toBe(true);
  });
});
