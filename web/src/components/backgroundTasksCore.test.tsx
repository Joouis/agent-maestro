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
  UnifiedEvent,
  UnifiedSession,
} from "../types";
import { InteractionTray } from "./InteractionTray";
import { DeleteSessionDialog } from "./SessionActionMenu";
import { buildTranscriptBlocks } from "./TranscriptItem";
import { TranscriptPane } from "./TranscriptPane";
import { promptIndex } from "./promptIndex";
import { ReplyDrafts } from "./replyDrafts";
import { applyProgress, observeResults, waiting } from "./sessionViews";
import {
  makeCapabilities,
  makeTestSession,
  mockViewportMedia,
} from "./testFixtures";
import { collectChanges } from "./turnChanges";
import { activityGroups, indexTurns } from "./turnPresentation";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TS = "2026-12-31T10:00:00.000Z";

function makeChildApproval(
  overrides: Partial<PendingInteraction> = {},
): PendingInteraction {
  return {
    requestId: "child-req-1",
    sessionId: "codex:parent-1",
    ts: TS,
    kind: "command_approval",
    title: "Run subagent command",
    command: "pytest -q",
    actions: ["accept", "decline", "cancel"],
    origin: {
      taskId: "sub-1",
      childSessionId: "codex:child-1",
      label: "Hubble",
    },
    ...overrides,
  };
}

describe("Phase 0b shared UI contracts", () => {
  it("keeps passive agent_notice turn-neutral and opens autonomous turns without polluting promptIndex", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Start server",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-bg",
        name: "Bash",
        kind: "command",
        status: "running",
        input: { command: "npm run dev" },
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-bg",
        output: "started",
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Server started in background.",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 2500 },
      },
      // Passive notice arrives after completion: must NOT disturb turn 1 completion/folding.
      {
        seq: 6,
        ts: TS,
        type: "agent_notice",
        id: "n-passive",
        origin: "background_task",
        taskId: "shell-1",
        status: "completed",
        text: "Server exited 0",
      },
      // Autonomous wake-up opens a separate turn that edits a file and folds independently.
      {
        seq: 7,
        ts: TS,
        turnId: "t-auto",
        type: "agent_notice",
        id: "n-auto",
        origin: "background_task",
        taskId: "shell-2",
        status: "completed",
        label: "Background test run",
        text: "Test suite finished",
        opensTurn: true,
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t-auto",
        type: "tool_call",
        callId: "c-edit",
        name: "Edit",
        kind: "file_edit",
        status: "running",
        input: {
          file_path: "src/app.ts",
          old_string: "a",
          new_string: "b",
        },
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t-auto",
        type: "tool_result",
        callId: "c-edit",
        output: "ok",
      },
      {
        seq: 10,
        ts: TS,
        turnId: "t-auto",
        type: "assistant_text",
        id: "a2",
        phase: "final",
        text: "Fixed the failing test.",
      },
      {
        seq: 11,
        ts: TS,
        turnId: "t-auto",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 1200 },
      },
    ];

    // promptIndex stays strictly human-prompt only.
    const prompts = promptIndex(events);
    expect(prompts.map((p) => p.id)).toEqual(["u1"]);

    // TurnPresentation keeps turn 1 completed despite passive notice, and opens turn 2 on n-auto.
    const childApproval = makeChildApproval();
    const index = indexTurns(events, "claude", false, [childApproval]);
    expect(index.turns).toHaveLength(2);
    expect(index.turns[0].opener.id).toBe("u1");
    expect(index.turns[0].completion?.outcome).toBe("completed");
    expect(index.turns[0].lastWork).toBe(4);
    expect(index.turns[0].waiting).toBeFalsy();
    expect(index.turns[1].opener.id).toBe("n-auto");
    expect(index.turns[1].completion?.outcome).toBe("completed");
    expect(index.turns[1].waiting).toBeFalsy();

    const blocks = buildTranscriptBlocks(
      events,
      false,
      "claude",
      [childApproval],
      index,
    );
    const groups = [...activityGroups(blocks, index).values()];
    expect(groups.map((g) => g.turn.opener.id)).toEqual(["u1", "n-auto"]);

    // Autonomous turn still produces its own Files changed footer keyed by turn.key.
    const footers = [
      ...collectChanges(events, blocks, true, new Map(), index).values(),
    ];
    expect(footers).toHaveLength(1);
    expect(footers[0].opener).toEqual({ id: "n-auto", seq: 7 });
    expect([...footers[0].files.keys()]).toEqual(["src/app.ts"]);
  });

  it("preserves chronological tool order around a mid-turn passive notice and keeps data-turn-continues intact", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Build and test",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c1",
        name: "Bash",
        kind: "command",
        status: "running",
        input: { command: "pnpm build" },
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c1",
        output: "built",
      },
      // Passive notice arrives between two tool calls in the same turn.
      {
        seq: 4,
        ts: TS,
        type: "agent_notice",
        id: "n-mid",
        origin: "background_task",
        taskId: "shell-bg",
        status: "completed",
        text: "Watcher exited 0",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c2",
        name: "Bash",
        kind: "command",
        status: "running",
        input: { command: "pnpm test" },
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c2",
        output: "passed",
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "All green.",
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 3000 },
      },
    ];

    const blocks = buildTranscriptBlocks(events, false, "claude");
    // Chronological order: user_message, work_log(c1), agent_notice(n-mid), work_log(c2), assistant_final
    expect(blocks.map((b) => b.kind)).toEqual([
      "user_message",
      "work_log",
      "agent_notice",
      "work_log",
      "assistant_final",
    ]);
    if (blocks[1].kind === "work_log" && blocks[3].kind === "work_log") {
      expect(blocks[1].steps.map((s) => s.seq)).toEqual([2]);
      expect(blocks[3].steps.map((s) => s.seq)).toEqual([5]);
    }

    // When folded, the activity header still marks data-turn-continues because
    // the passive mid-turn notice is skipped before the trailing assistant_final.
    const session = makeTestSession({
      id: "claude:mid-notice",
      agentId: "claude",
      status: "idle",
    });
    render(
      <TranscriptPane
        ownerReady
        deliveryReady
        replayComplete
        session={session}
        events={events}
        pendingInteractions={[]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn().mockResolvedValue(undefined)}
        onInterruptTurn={vi.fn().mockResolvedValue(undefined)}
        onRespondInteraction={vi.fn().mockResolvedValue(undefined)}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );
    const activityToggle = document.querySelector<HTMLButtonElement>(
      '[data-reading-key="activity:u1"]',
    );
    expect(activityToggle).toBeTruthy();
    expect(activityToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(activityToggle?.hasAttribute("data-turn-continues")).toBe(true);
  });

  it("keeps Antigravity ask_question interactive and preserves its draft across a trailing passive agent_notice", async () => {
    const drafts = new ReplyDrafts();
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    const session = makeTestSession({
      id: "antigravity:q1",
      agentId: "antigravity",
      controlMode: "managed",
      status: "idle",
    });
    const baseEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Set up deployment",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "ask-1",
        name: "ask_question",
        kind: "other",
        status: "running",
        input: {
          questions: [
            {
              question: "Which regions?",
              options: ["us-east-1", "eu-west-1"],
              is_multi_select: true,
            },
          ],
        },
      },
    ];
    const passiveTail: UnifiedEvent = {
      seq: 3,
      ts: TS,
      type: "agent_notice",
      id: "n-passive-tail",
      origin: "background_task",
      taskId: "task-1",
      status: "completed",
      text: "Background preflight finished",
    };

    const props = {
      ownerReady: true,
      deliveryReady: true,
      replayComplete: true,
      replyDrafts: drafts,
      session,
      pendingInteractions: [] as PendingInteraction[],
      loading: false,
      connectionState: "connected" as const,
      globalConnectionState: "connected" as const,
      podiumSettings: null,
      onBackMobile: vi.fn(),
      onRefreshSession: vi.fn(),
      onSendMessage,
      onInterruptTurn: vi.fn().mockResolvedValue(undefined),
      onRespondInteraction: vi.fn().mockResolvedValue(undefined),
      onToggleAwayMode: vi.fn(),
      onOpenRemoteApprovalModal: vi.fn(),
    };

    const { rerender } = render(
      <TranscriptPane {...props} events={baseEvents} />,
    );
    const regionOption = screen.getByRole("button", { name: /us-east-1/i });
    fireEvent.click(regionOption);
    expect(regionOption.getAttribute("aria-pressed")).toBe("true");

    // Trailing passive notice arrives: prompt stays interactive AND selected draft is not pruned.
    rerender(
      <TranscriptPane {...props} events={[...baseEvents, passiveTail]} />,
    );
    const optionAfterNotice = screen.getByRole("button", {
      name: /us-east-1/i,
    });
    expect(optionAfterNotice.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(onSendMessage).toHaveBeenCalledOnce();
    expect(onSendMessage.mock.calls[0][0]).toContain("us-east-1");
  });

  it("includes child-origin requests in waiting() while ignoring them in observeResults and applyProgress", () => {
    const childReq = makeChildApproval();
    const idleWithChild = makeTestSession({
      id: "codex:parent-1",
      status: "idle",
      pendingInteractions: [childReq],
    });
    expect(waiting(idleWithChild)).toBe(true);

    const observed = observeResults(
      { active: new Set(), unread: new Set() },
      [idleWithChild],
      null,
    );
    expect(observed.active.has("codex:parent-1")).toBe(false);
    expect(observed.unread.has("codex:parent-1")).toBe(false);

    // Resolving a foreground approval while a child approval remains transitions waiting_approval -> running.
    const waitingParent = makeTestSession({
      id: "codex:parent-1",
      status: "waiting_approval",
      pendingInteractions: [
        { ...childReq, requestId: "fg-1", origin: undefined },
        childReq,
      ],
    });
    const progressed = applyProgress(waitingParent, {
      pendingInteractions: [childReq],
    });
    expect(progressed.status).toBe("running");
  });

  it("renders From subagent label and bypasses hasComposerStop suppression only for child-origin cards", () => {
    const fgApproval = makeChildApproval({
      requestId: "fg-1",
      origin: undefined,
    });
    const childApproval = makeChildApproval({ requestId: "child-1" });
    const childQuestion: PendingInteraction = {
      requestId: "child-q-1",
      sessionId: "codex:parent-1",
      ts: TS,
      kind: "user_input",
      title: "Question",
      actions: ["cancel"],
      origin: { taskId: "sub-2", label: "Explorer" },
      questions: [
        {
          id: "q1",
          header: "Scope",
          question: "Check tests too?",
          options: [{ id: "yes", label: "Yes" }],
        },
      ],
    };
    const childQuestionNoCancel: PendingInteraction = {
      ...childQuestion,
      requestId: "child-q-2",
      actions: undefined,
    };

    const { rerender } = render(
      <InteractionTray
        hasComposerStop
        interactions={[fgApproval]}
        onRespond={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByTestId("interaction-origin-label")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop turn" })).toBeNull();

    rerender(
      <InteractionTray
        hasComposerStop
        interactions={[childApproval]}
        onRespond={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByTestId("interaction-origin-label").textContent).toBe(
      "From subagent Hubble",
    );
    expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();

    rerender(
      <InteractionTray
        hasComposerStop
        interactions={[childQuestion]}
        onRespond={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByTestId("interaction-origin-label").textContent).toBe(
      "From subagent Explorer",
    );
    expect(screen.getByRole("button", { name: "Stop turn" })).toBeTruthy();

    // Cancel remains strictly conditional on interaction.actions?.includes("cancel").
    rerender(
      <InteractionTray
        hasComposerStop
        interactions={[childQuestionNoCancel]}
        onRespond={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByRole("button", { name: "Stop turn" })).toBeNull();
  });

  it("keeps narrow-layout parent composer and working indicator unblocked alongside a child-origin approval", () => {
    mockViewportMedia("(width < 64rem)", true);
    const childApproval = makeChildApproval();
    const session: UnifiedSession = makeTestSession({
      id: "codex:parent-1",
      agentId: "codex",
      controlMode: "managed",
      status: "running",
      activeTurnId: "turn-parent",
      pendingInteractions: [childApproval],
    });
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "turn-parent",
        type: "user_message",
        id: "u1",
        text: "Investigate in parallel",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "turn-parent",
        type: "assistant_text",
        id: "a1",
        phase: "commentary",
        text: "Delegated to Hubble.",
      },
    ];

    render(
      <TranscriptPane
        ownerReady
        deliveryReady
        replayComplete
        session={session}
        events={events}
        pendingInteractions={[childApproval]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn().mockResolvedValue(undefined)}
        onInterruptTurn={vi.fn().mockResolvedValue(undefined)}
        onRespondInteraction={vi.fn().mockResolvedValue(undefined)}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // Child card renders in InteractionTray with origin label.
    expect(screen.getByTestId("interaction-origin-label").textContent).toBe(
      "From subagent Hubble",
    );
    // Narrow-layout parent composer stays intact (compactRequest is false for child-only).
    expect(screen.getByLabelText("Message input")).toBeTruthy();
    // Parent foreground working indicator remains active.
    expect(document.querySelector("[data-working-row]")).toBeTruthy();
  });

  it.each([
    ["wide", false],
    ["narrow", true],
  ] as const)(
    "keeps Codex request_user_input_async answerable alongside a child-origin approval (%s viewport)",
    async (_label, isNarrow) => {
      mockViewportMedia("(width < 64rem)", isNarrow);
      const childApproval = makeChildApproval();
      const onSendMessage = vi.fn().mockResolvedValue(undefined);
      const session: UnifiedSession = makeTestSession({
        id: "codex:parent-async",
        agentId: "codex",
        controlMode: "managed",
        status: "waiting_question",
        activeTurnId: "t1",
        observedRequestId: "async-q-1",
        capabilities: makeCapabilities({ steerTurn: true }),
        pendingInteractions: [childApproval],
      });
      const events: UnifiedEvent[] = [
        {
          seq: 1,
          ts: TS,
          turnId: "t1",
          type: "user_message",
          id: "u1",
          text: "Plan migration",
        },
        {
          seq: 2,
          ts: TS,
          turnId: "t1",
          type: "tool_call",
          callId: "async-q-1",
          name: "request_user_input_async",
          kind: "other",
          status: "running",
          input: {
            questions: [
              {
                title: "Pick deployment target",
                options: ["Staging", "Production"],
              },
            ],
          },
        },
        {
          seq: 3,
          ts: TS,
          turnId: "t1",
          type: "assistant_text",
          id: "async-q-1",
          phase: "final",
          text: "Pick deployment target\n- Staging\n- Production",
        },
      ];

      render(
        <TranscriptPane
          ownerReady
          deliveryReady
          replayComplete
          session={session}
          events={events}
          pendingInteractions={[childApproval]}
          loading={false}
          connectionState="connected"
          globalConnectionState="connected"
          podiumSettings={null}
          onBackMobile={vi.fn()}
          onRefreshSession={vi.fn()}
          onSendMessage={onSendMessage}
          onInterruptTurn={vi.fn().mockResolvedValue(undefined)}
          onRespondInteraction={vi.fn().mockResolvedValue(undefined)}
          onToggleAwayMode={vi.fn()}
          onOpenRemoteApprovalModal={vi.fn()}
        />,
      );

      // Child approval card is rendered AND foreground async question remains interactive.
      expect(screen.getByTestId("interaction-origin-label").textContent).toBe(
        "From subagent Hubble",
      );
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /^Staging$/ }));
      });
      expect(onSendMessage).toHaveBeenCalledOnce();
      expect(onSendMessage.mock.calls[0][0]).toContain("Staging");
    },
  );

  it("keeps idle parent composer without Stop button when only a child-origin approval is pending", () => {
    const childApproval = makeChildApproval();
    const session: UnifiedSession = makeTestSession({
      id: "codex:parent-1",
      agentId: "codex",
      controlMode: "managed",
      status: "idle",
      pendingInteractions: [childApproval],
    });

    render(
      <TranscriptPane
        ownerReady
        deliveryReady
        replayComplete
        session={session}
        events={[
          { seq: 1, ts: TS, type: "user_message", id: "u1", text: "Hi" },
          { seq: 2, ts: TS, type: "assistant_text", id: "a1", text: "Done" },
        ]}
        pendingInteractions={[childApproval]}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn()}
        onSendMessage={vi.fn().mockResolvedValue(undefined)}
        onInterruptTurn={vi.fn().mockResolvedValue(undefined)}
        onRespondInteraction={vi.fn().mockResolvedValue(undefined)}
        onToggleAwayMode={vi.fn()}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    const composerBox = screen.getByTestId("composer-box");
    expect(
      within(composerBox).queryByRole("button", { name: /Stop/i }),
    ).toBeNull();
    // Child card still offers its own cancel ("Stop turn") button.
    const cardRegion = screen.getByRole("region", {
      name: "Run subagent command",
    });
    expect(
      within(cardRegion).getByRole("button", { name: "Stop turn" }),
    ).toBeTruthy();
  });

  it("renders DeleteSessionDialog background-work caution and Stop tasks and delete CTA when warning is visible", () => {
    const onConfirm = vi.fn();
    const session = makeTestSession({
      id: "claude:bg-1",
      agentId: "claude",
      activity: {
        backgroundRunning: 2,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      },
    });

    render(
      <DeleteSessionDialog
        session={session}
        ownerName="Local"
        hasUnsentDraft={false}
        backgroundWarningVisible
        submitting={false}
        error={null}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Delete session" });
    const warning = within(dialog).getByTestId(
      "delete-background-work-warning",
    );
    expect(warning.textContent).toContain(
      "2 background commands and 1 subagent",
    );
    expect(warning.textContent).toContain("Detached grandchild processes");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Stop tasks and delete" }),
    );
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("remounts the DeleteSessionDialog confirm button and returns keyboard focus to Cancel when background warning appears live", () => {
    const session = makeTestSession({
      id: "claude:bg-focus",
      agentId: "claude",
      activity: {
        backgroundRunning: 1,
        subagentsRunning: 0,
        unknown: 0,
        evidence: "runtime",
      },
    });
    const baseProps = {
      session,
      ownerName: "Local",
      hasUnsentDraft: false,
      submitting: false,
      error: null,
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    };

    const { rerender } = render(
      <DeleteSessionDialog {...baseProps} backgroundWarningVisible={false} />,
    );
    const initialConfirm = screen.getByRole("button", {
      name: "Delete permanently",
    });
    initialConfirm.focus();
    expect(document.activeElement).toBe(initialConfirm);

    rerender(
      <DeleteSessionDialog {...baseProps} backgroundWarningVisible={true} />,
    );
    const upgradedConfirm = screen.getByRole("button", {
      name: "Stop tasks and delete",
    });
    // Button remounted under a distinct key so an in-flight click cannot carry over.
    expect(upgradedConfirm).not.toBe(initialConfirm);
    // Focus safely landed on Cancel rather than falling out to document.body.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );

    // Focusing "Stop tasks and delete" and then having the last background task
    // finish (true -> false) also remounts the button and restores focus to Cancel.
    upgradedConfirm.focus();
    expect(document.activeElement).toBe(upgradedConfirm);
    rerender(
      <DeleteSessionDialog {...baseProps} backgroundWarningVisible={false} />,
    );
    const downgradedConfirm = screen.getByRole("button", {
      name: "Delete permanently",
    });
    expect(downgradedConfirm).not.toBe(upgradedConfirm);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Cancel" }),
    );
  });
});
