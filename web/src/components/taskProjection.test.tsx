import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  downgradeTaskSnapshotOnDisconnect,
  mergeSessionTaskSnapshot,
} from "../App";
import type { SessionTask, SessionTaskSnapshot, UnifiedEvent } from "../types";
import { TranscriptBlockView, buildTranscriptBlocks } from "./TranscriptItem";
import { TranscriptPane } from "./TranscriptPane";
import { promptIndex } from "./promptIndex";
import { ReplyDrafts } from "./replyDrafts";
import { buildTaskLookup } from "./taskLookup";
import { makeTestSession } from "./testFixtures";
import { collectChanges } from "./turnChanges";
import { activityGroups, indexTurns } from "./turnPresentation";
import {
  __getElapsedTickerSubscriberCountForTests,
  formatCompactTokenCount,
  formatElapsedDuration,
  useElapsedNow,
} from "./useElapsedTicker";

const originalVisibilityDesc = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState",
);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalVisibilityDesc) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDesc);
  } else {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
});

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
      if (t.kind === "subagent") {
        subagentsRunning += 1;
      } else {
        backgroundRunning += 1;
      }
    } else if (t.state === "unknown") {
      unknown += 1;
    }
  }
  return {
    sessionId: "claude:demo",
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

describe("Phase 1 task projection & inline presentation", () => {
  it("coalesces SessionTaskSnapshot by (generation, revision) and downgrades running tasks on disconnect", () => {
    const rev1 = makeSnapshot([
      makeTask({
        id: "shell-live",
        state: "running",
        stateEvidence: "runtime",
        capabilities: { stop: true, readOutput: false, openTranscript: false },
      }),
      makeTask({
        id: "sub-done",
        kind: "subagent",
        state: "completed",
        stateEvidence: "transcript",
      }),
    ]);
    const rev2 = makeSnapshot(
      [
        makeTask({
          id: "shell-live",
          state: "running",
          stateEvidence: "runtime",
          label: "npm run dev -- --host",
        }),
      ],
      { revision: 2 },
    );
    const staleRev1 = makeSnapshot([], { revision: 1 });
    const newGen = makeSnapshot([], { generation: "gen-2", revision: 1 });

    expect(mergeSessionTaskSnapshot(null, rev1)).toBe(rev1);
    expect(mergeSessionTaskSnapshot(rev1, rev2)).toBe(rev2);
    expect(mergeSessionTaskSnapshot(rev2, staleRev1)).toBe(rev2);
    expect(mergeSessionTaskSnapshot(rev2, newGen)).toBe(newGen);

    const downgraded = downgradeTaskSnapshotOnDisconnect(rev1);
    expect(downgraded).not.toBeNull();
    expect(downgraded?.counts).toEqual({
      backgroundRunning: 0,
      subagentsRunning: 0,
      unknown: 1,
      evidence: "transcript",
    });
    const downgradedShell = downgraded?.tasks.find(
      (t) => t.id === "shell-live",
    );
    expect(downgradedShell?.state).toBe("unknown");
    expect(downgradedShell?.stateEvidence).toBe("inferred");
    expect(downgradedShell?.capabilities.stop).toBe(false);
    // Already completed task stays completed.
    expect(downgraded?.tasks.find((t) => t.id === "sub-done")?.state).toBe(
      "completed",
    );
  });

  it("runs one shared 15s elapsed ticker that pauses when hidden and tears down at 0 subscribers", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T10:00:00.000Z"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });

    const seenA: number[] = [];
    const seenB: number[] = [];
    function TickerConsumer({
      enabled,
      sink,
    }: {
      enabled: boolean;
      sink: number[];
    }) {
      const now = useElapsedNow(enabled);
      sink.push(now);
      return <span data-testid="now">{now}</span>;
    }

    const { rerender, unmount } = render(
      <>
        <TickerConsumer enabled sink={seenA} />
        <TickerConsumer enabled sink={seenB} />
      </>,
    );
    expect(__getElapsedTickerSubscriberCountForTests()).toBe(2);

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(seenA.at(-1)).toBe(Date.parse("2026-12-31T10:00:15.000Z"));
    expect(seenB.at(-1)).toBe(Date.parse("2026-12-31T10:00:15.000Z"));

    // Hide document -> timer pauses.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(60_000);
    });
    expect(seenA.at(-1)).toBe(Date.parse("2026-12-31T10:00:15.000Z"));

    // Return to visible -> immediate refresh.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(seenA.at(-1)).toBe(Date.parse("2026-12-31T10:01:15.000Z"));

    // Disable both consumers -> subscriber count drops to 0.
    rerender(
      <>
        <TickerConsumer enabled={false} sink={seenA} />
        <TickerConsumer enabled={false} sink={seenB} />
      </>,
    );
    expect(__getElapsedTickerSubscriberCountForTests()).toBe(0);
    unmount();

    expect(formatElapsedDuration(12_000, { live: true })).toBe("<1m");
    expect(formatElapsedDuration(135_000, { live: true })).toBe("2m");
    expect(formatElapsedDuration(3_900_000, { live: true })).toBe("1h 5m");
    expect(formatElapsedDuration(12_000)).toBe("12s");
    expect(formatElapsedDuration(135_000)).toBe("2m 15s");
    expect(formatCompactTokenCount(950)).toBe("950");
    expect(formatCompactTokenCount(9_257)).toBe("9.3k");
    expect(formatCompactTokenCount(1_460_000)).toBe("1.5M");
    expect(formatCompactTokenCount(12_500_000)).toBe("13M");
  });

  it("keeps unresolved background shell exposed until terminal in taskSnapshot, then allows folding", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Run dev server",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-shell",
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
        callId: "c-shell",
        output: "Running in background",
        backgrounded: true,
        task: { taskId: "shell-b1", kind: "shell" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Started dev server.",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 1200 },
      },
      // Passive notice after completed turn leaves fold/changes/prompts intact.
      {
        seq: 6,
        ts: TS,
        type: "agent_notice",
        id: "n-done",
        origin: "background_task",
        taskId: "b1",
        status: "completed",
        text: "npm run dev exited with code 0",
      },
    ];

    const runningSnap = makeSnapshot([
      makeTask({
        id: "shell-b1",
        nativeTaskId: "b1",
        originCallId: "c-shell",
        state: "running",
        stateEvidence: "runtime",
      }),
    ]);
    const runningIndex = indexTurns(events, "claude", false, [], {
      taskSnapshot: runningSnap,
    });
    expect(runningIndex.exposed.has(2)).toBe(true);

    const unknownSnap = makeSnapshot([
      makeTask({
        id: "shell-b1",
        nativeTaskId: "b1",
        originCallId: "c-shell",
        state: "unknown",
        stateEvidence: "transcript",
      }),
    ]);
    const unknownIndex = indexTurns(events, "claude", false, [], {
      taskSnapshot: unknownSnap,
    });
    expect(unknownIndex.exposed.has(2)).toBe(true);

    const completedSnap = makeSnapshot([
      makeTask({
        id: "shell-b1",
        nativeTaskId: "b1",
        originCallId: "c-shell",
        state: "completed",
        stateEvidence: "transcript",
        exitCode: 0,
        durationMs: 12_000,
      }),
    ]);
    const completedIndex = indexTurns(events, "claude", false, [], {
      taskSnapshot: completedSnap,
    });
    expect(completedIndex.exposed.has(2)).toBe(false);
    expect(completedIndex.turns[0].completion?.outcome).toBe("completed");
    expect(promptIndex(events).map((p) => p.id)).toEqual(["u1"]);
    const blocks = buildTranscriptBlocks(
      events,
      false,
      "claude",
      [],
      completedIndex,
    );
    expect(activityGroups(blocks, completedIndex).size).toBe(1);
    expect(
      collectChanges(events, blocks, true, new Map(), completedIndex).size,
    ).toBe(0);
  });

  it("evolves background shell rows in place across running, unknown, completed, failed, and stopped states", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-bg",
        name: "Bash",
        kind: "command",
        status: "running",
        input: { command: "pnpm dev" },
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-bg",
        output: "started",
        backgrounded: true,
        task: { taskId: "shell-b9", kind: "shell" },
      },
    ];
    const [workBlock] = buildTranscriptBlocks(events, false, "claude");
    const nowMs = Date.parse("2026-12-31T10:02:15.000Z");

    const { rerender } = render(
      <TranscriptBlockView
        block={workBlock}
        taskLookup={buildTaskLookup(
          makeSnapshot([
            makeTask({
              id: "shell-b9",
              originCallId: "c-bg",
              state: "running",
              stateEvidence: "runtime",
              startedAt: TS,
            }),
          ]),
        )}
        elapsedNowMs={nowMs}
      />,
    );
    expect(screen.getByText("Running in background · 2m")).toBeTruthy();

    rerender(
      <TranscriptBlockView
        block={workBlock}
        taskLookup={buildTaskLookup(
          makeSnapshot([
            makeTask({
              id: "shell-b9",
              originCallId: "c-bg",
              state: "unknown",
              stateEvidence: "transcript",
            }),
          ]),
        )}
        elapsedNowMs={nowMs}
      />,
    );
    expect(screen.getByText("No completion recorded")).toBeTruthy();

    rerender(
      <TranscriptBlockView
        block={workBlock}
        taskLookup={buildTaskLookup(
          makeSnapshot([
            makeTask({
              id: "shell-b9",
              originCallId: "c-bg",
              state: "completed",
              stateEvidence: "transcript",
              exitCode: 0,
              durationMs: 12_000,
            }),
          ]),
        )}
        elapsedNowMs={nowMs}
      />,
    );
    expect(
      screen.getByText("Finished in background · exit 0 · 12s"),
    ).toBeTruthy();

    rerender(
      <TranscriptBlockView
        block={workBlock}
        taskLookup={buildTaskLookup(
          makeSnapshot([
            makeTask({
              id: "shell-b9",
              originCallId: "c-bg",
              state: "failed",
              stateEvidence: "transcript",
              exitCode: 1,
            }),
          ]),
        )}
        elapsedNowMs={nowMs}
      />,
    );
    expect(screen.getByText("Failed in background · exit 1")).toBeTruthy();

    rerender(
      <TranscriptBlockView
        block={workBlock}
        taskLookup={buildTaskLookup(
          makeSnapshot([
            makeTask({
              id: "shell-b9",
              originCallId: "c-bg",
              state: "cancelled",
              stateEvidence: "runtime",
            }),
          ]),
        )}
        elapsedNowMs={nowMs}
      />,
    );
    expect(screen.getByText("Stopped in background")).toBeTruthy();
  });

  it("renders Subagent cards with stats, snippet, collapsible result summary, raw details, and no Open button in Phase 1", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sub",
        name: "collaboration.spawn_agent",
        kind: "subagent",
        status: "running",
        input: {
          name: "Hubble",
          message: "Inspect the authentication middleware",
        },
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sub",
        output: "spawned",
        task: {
          taskId: "sub-hubble",
          kind: "subagent",
          childSessionId: "codex:child-1",
        },
      },
    ];
    const [workBlock] = buildTranscriptBlocks(events, false, "codex");
    const taskLookup = buildTaskLookup(
      makeSnapshot([
        makeTask({
          id: "sub-hubble",
          kind: "subagent",
          nativeTaskId: "child-1",
          originCallId: "c-sub",
          label: "Hubble",
          detail: "gpt-6.1-sol · /root/auth",
          state: "completed",
          stateEvidence: "transcript",
          durationMs: 4_000,
          usage: { toolCalls: 3, tokens: 9_257 },
          resultSummary: "All **auth checks** passed.",
        }),
      ]),
    );

    render(<TranscriptBlockView block={workBlock} taskLookup={taskLookup} />);

    const card = screen.getByTestId("subagent-step-card");
    expect(within(card).getByText("Hubble")).toBeTruthy();
    expect(
      within(card).getByText("Inspect the authentication middleware"),
    ).toBeTruthy();
    expect(within(card).getByTestId("subagent-live-snippet").textContent).toBe(
      "gpt-6.1-sol · /root/auth",
    );
    expect(within(card).getByText("3 tools · 9.3k tokens")).toBeTruthy();
    expect(within(card).getByTestId("subagent-status-badge").textContent).toBe(
      "Completed · 4s",
    );
    // No drill-down Open button in Phase 1.
    expect(within(card).queryByRole("button", { name: /Open/ })).toBeNull();

    // Collapsible Markdown result summary.
    const resultBtn = within(card).getByRole("button", { name: "Show result" });
    expect(resultBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(resultBtn);
    expect(
      within(card).getByTestId("subagent-result-summary").textContent,
    ).toContain("All auth checks passed.");

    // Raw Details toggle remains accessible.
    fireEvent.click(within(card).getByRole("button", { name: "Details" }));
    expect(within(card).getByText("spawned")).toBeTruthy();
  });

  it("groups parallel subagents into a collapsible summary row and renders accurate companion tool verbs", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sub-1",
        name: "Agent",
        kind: "subagent",
        status: "running",
        input: { description: "Explore API routes" },
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sub-1",
        output: "ok",
        task: { taskId: "sub-1", kind: "subagent" },
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sub-2",
        name: "Agent",
        kind: "subagent",
        status: "running",
        input: { description: "Check web components" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sub-2",
        output: "ok",
        task: { taskId: "sub-2", kind: "subagent" },
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-wait",
        name: "collaboration.wait_agent",
        kind: "other",
        status: "running",
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-wait",
        output: "done",
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-read",
        name: "TaskOutput",
        kind: "other",
        status: "running",
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-read",
        output: "logs",
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-stop",
        name: "stop_bash",
        kind: "other",
        status: "running",
      },
      {
        seq: 10,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-stop",
        output: "stopped",
      },
      {
        seq: 11,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sched",
        name: "schedule",
        kind: "other",
        status: "running",
      },
      {
        seq: 12,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sched",
        output: "scheduled",
      },
      {
        seq: 13,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-check",
        name: "TaskUpdate",
        kind: "other",
        status: "running",
      },
      {
        seq: 14,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-check",
        output: "updated",
      },
    ];
    const blocks = buildTranscriptBlocks(events, false, "claude");
    const taskLookup = buildTaskLookup(
      makeSnapshot([
        makeTask({
          id: "sub-1",
          kind: "subagent",
          originCallId: "c-sub-1",
          label: "API Explorer",
          state: "running",
          stateEvidence: "runtime",
        }),
        makeTask({
          id: "sub-2",
          kind: "subagent",
          originCallId: "c-sub-2",
          label: "UI Auditor",
          state: "completed",
          stateEvidence: "transcript",
        }),
      ]),
    );

    render(
      <>
        {blocks.map((block) => (
          <TranscriptBlockView
            key={block.kind === "work_log" ? block.key : block.seq}
            block={block}
            taskLookup={taskLookup}
          />
        ))}
      </>,
    );

    // Parallel subagents collapse into a single summary row with live/finished breakdown.
    const groupBtn = screen.getByRole("button", {
      name: /2 subagents · 1 running/,
    });
    expect(groupBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(groupBtn);
    expect(screen.getAllByTestId("subagent-step-card")).toHaveLength(2);
    expect(screen.getByText("API Explorer")).toBeTruthy();
    expect(screen.getByText("UI Auditor")).toBeTruthy();

    // Companion management tools render accurate verbs instead of generic "Delegated".
    expect(screen.getByText("Waited for agents")).toBeTruthy();
    expect(screen.getByText("Read output")).toBeTruthy();
    expect(screen.getByText("Stopped task")).toBeTruthy();
    expect(screen.getByText("Scheduled reminder")).toBeTruthy();
    expect(screen.getByText("Updated checklist")).toBeTruthy();
  });

  it("renders Jump to call on agent_notice for both canonical and native task IDs and reveals folded launching calls in TranscriptPane", async () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Run background job",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "toolu_bash_1",
        name: "Bash",
        kind: "command",
        status: "running",
        input: { command: "pnpm test" },
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "toolu_bash_1",
        output: "backgrounded",
        backgrounded: true,
        task: { taskId: "shell-b5ijwduy9", kind: "shell" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Started tests in background.",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 900 },
      },
      // Claude-style native taskId (`b5ijwduy9`) resolves via `byNativeId`.
      {
        seq: 6,
        ts: TS,
        type: "agent_notice",
        id: "n-native",
        origin: "background_task",
        taskId: "b5ijwduy9",
        status: "completed",
        text: "pnpm test completed (exit 0)",
      },
    ];

    const completedSnapshot = makeSnapshot([
      makeTask({
        id: "shell-b5ijwduy9",
        nativeTaskId: "b5ijwduy9",
        originCallId: "toolu_bash_1",
        label: "pnpm test",
        state: "completed",
        stateEvidence: "transcript",
        exitCode: 0,
        durationMs: 4_500,
      }),
    ]);

    const readingPositions = new Map();
    const session = makeTestSession({
      id: "claude:demo",
      agentId: "claude",
    });

    const { container } = render(
      <TranscriptPane
        session={session}
        events={events}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        resolvedTheme="light"
        pendingInteractions={[]}
        readingPositions={readingPositions}
        taskSnapshot={completedSnapshot}
        replyDrafts={new ReplyDrafts()}
        onSendMessage={vi.fn(async () => undefined)}
        onInterruptTurn={vi.fn(async () => undefined)}
        onRespondInteraction={vi.fn(async () => undefined)}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn(async () => session)}
        onToggleAwayMode={vi.fn(async () => undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // The completed background call was folded into turn activity; Jump to call reveals, focuses & anchors it.
    const jumpBtn = screen.getByRole("button", { name: "Jump to call" });
    fireEvent.click(jumpBtn);

    expect(
      screen.getByText("Finished in background · exit 0 · 4s"),
    ).toBeTruthy();
    await waitFor(() => {
      const targetStep = container.querySelector(
        '[data-reading-step="tool:toolu_bash_1"]',
      );
      expect(targetStep).toBeTruthy();
      expect(document.activeElement?.closest("[data-reading-step]")).toBe(
        targetStep,
      );
      expect(readingPositions.get("claude:demo")?.key).toBe(
        "tool:toolu_bash_1",
      );
    });
  });

  it("exposes unresolved non-Claude subagents and Antigravity timers after parent turn completes", () => {
    const codexSubEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Delegate",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-spawn",
        name: "collaboration.spawn_agent",
        kind: "subagent",
        status: "running",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-spawn",
        output: "spawned",
        // Codex spawn results do NOT set `backgrounded: true`.
        task: {
          taskId: "sub-child1",
          kind: "subagent",
          childSessionId: "codex:child1",
        },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Spawned.",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 500 },
      },
    ];
    const codexRunningIdx = indexTurns(codexSubEvents, "codex", false, [], {
      taskSnapshot: makeSnapshot([
        makeTask({
          id: "sub-child1",
          kind: "subagent",
          originCallId: "c-spawn",
          state: "running",
          stateEvidence: "runtime",
        }),
      ]),
    });
    expect(codexRunningIdx.exposed.has(2)).toBe(true);

    const agyTimerEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Remind",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sched",
        name: "schedule",
        kind: "other",
        status: "running",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sched",
        output: "Scheduled",
        // Agy DONE generic explicitly sets `backgrounded: false`.
        backgrounded: false,
        task: { taskId: "timer-step-2", kind: "timer" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        text: "Scheduled.",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 300 },
      },
    ];
    const agyTimerIdx = indexTurns(agyTimerEvents, "antigravity", false, [], {
      taskSnapshot: makeSnapshot([
        makeTask({
          id: "timer-step-2",
          kind: "timer",
          originCallId: "c-sched",
          state: "unknown",
          stateEvidence: "transcript",
        }),
      ]),
    });
    expect(agyTimerIdx.exposed.has(2)).toBe(true);
  });

  it("shows unverified fallback for missing-snapshot async subagents, isolates superseded relaunched call cards, deduplicates companion labels, and formats unknown timers", () => {
    const events: UnifiedEvent[] = [
      // Two async subagents with NO matching snapshot entries -> must show "No completion recorded" & "2 unverified".
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-missing-1",
        name: "Agent",
        kind: "subagent",
        status: "running",
        input: { description: "Missing one" },
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-missing-1",
        output: "async",
        backgrounded: true,
        task: { taskId: "sub-trimmed-1", kind: "subagent" },
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-missing-2",
        name: "Agent",
        kind: "subagent",
        status: "running",
        input: { description: "Missing two" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-missing-2",
        output: "async",
        task: { taskId: "sub-trimmed-2", kind: "subagent" },
      },
      // Companion tool with redundant verb prefix in summary -> deduplicated cleanly.
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-dup",
        name: "schedule",
        kind: "other",
        status: "running",
        summary: "Scheduled reminder: Ping build",
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-dup",
        output: "ok",
        task: { taskId: "timer-step-6", kind: "timer" },
      },
      // Relaunched subagent: old call `c-old` and new call `c-new` share `sub-shared`, snapshot points originCallId to `c-new`.
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-old",
        name: "task",
        kind: "subagent",
        status: "running",
        input: { description: "Old pass" },
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-old",
        output: "done",
        task: { taskId: "sub-shared", kind: "subagent" },
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-new",
        name: "task",
        kind: "subagent",
        status: "running",
        input: { description: "New pass" },
      },
      {
        seq: 10,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-new",
        output: "started",
        task: { taskId: "sub-shared", kind: "subagent" },
      },
    ];
    const snap = makeSnapshot([
      makeTask({
        id: "timer-step-6",
        kind: "timer",
        originCallId: "c-dup",
        label: "Ping build",
        state: "unknown",
        stateEvidence: "transcript",
      }),
      makeTask({
        id: "sub-shared",
        kind: "subagent",
        originCallId: "c-new",
        label: "Worker",
        state: "running",
        stateEvidence: "runtime",
      }),
    ]);
    const blocks = buildTranscriptBlocks(
      events,
      false,
      "copilot",
      [],
      indexTurns(events, "copilot", false, [], { taskSnapshot: snap }),
    );
    const taskLookup = buildTaskLookup(snap);
    render(
      <>
        {blocks.map((block) => (
          <TranscriptBlockView
            key={block.kind === "work_log" ? block.key : block.seq}
            block={block}
            taskLookup={taskLookup}
            elapsedNowMs={Date.parse(TS) + 30_000}
          />
        ))}
      </>,
    );

    // First group has 2 missing-snapshot async subagents -> unverified summary + unverified badges.
    const missingGroup = screen.getByRole("button", {
      name: /2 subagents · 2 unverified/,
    });
    fireEvent.click(missingGroup);
    const badges = screen.getAllByTestId("subagent-status-badge");
    expect(badges[0].textContent).toBe("No completion recorded");
    expect(badges[1].textContent).toBe("No completion recorded");

    // Unknown timer preserves "Scheduled reminder" verb alongside unverified status without duplicating.
    expect(
      screen.getByText("Scheduled reminder · No completion recorded"),
    ).toBeTruthy();

    // Relaunched pair: c-old is superseded (neutral "Earlier run" badge, NOT counted as unverified),
    // while c-new shows Running!
    const relaunchedGroup = screen.getByRole("button", {
      name: /2 subagents · 1 running$/,
    });
    fireEvent.click(relaunchedGroup);
    const allBadges = screen.getAllByTestId("subagent-status-badge");
    expect(
      allBadges.filter((b) => b.textContent === "Running · <1m"),
    ).toHaveLength(1);
    expect(
      allBadges.filter((b) => b.textContent === "Earlier run"),
    ).toHaveLength(1);
    expect(
      allBadges.filter((b) => b.textContent === "No completion recorded"),
    ).toHaveLength(2);
  });

  it("Jump to call expands collapsed parallel subagent groups, hides button for unloaded calls, and preserves Show result & focus across first-sibling completion even with preceding ordinary work", async () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Inspect and run two agents",
      },
      // Preceding ordinary tool call in the same turn — completing the FIRST sibling (Alpha) must NOT merge
      // into this ordinary work_log or change the parallel subagent group's work_log React key!
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call_read_1",
        name: "Read",
        kind: "file_read",
        status: "running",
        input: { file_path: "src/index.ts" },
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call_read_1",
        output: "export {}",
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call_sub_a",
        name: "Agent",
        kind: "subagent",
        status: "running",
        input: { description: "Alpha" },
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call_sub_a",
        output: "ok",
        backgrounded: true,
        task: { taskId: "sub-a", kind: "subagent" },
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call_sub_b",
        name: "Agent",
        kind: "subagent",
        status: "running",
        input: { description: "Beta" },
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call_sub_b",
        output: "ok",
        backgrounded: true,
        task: { taskId: "sub-b", kind: "subagent" },
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Both launched.",
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 500 },
      },
      {
        seq: 10,
        ts: TS,
        type: "agent_notice",
        id: "n-sub-b",
        origin: "subagent",
        taskId: "sub-b",
        status: "completed",
        text: "Beta done",
      },
      {
        seq: 11,
        ts: TS,
        type: "agent_notice",
        id: "n-unloaded",
        origin: "background_task",
        taskId: "shell-unloaded",
        status: "completed",
        text: "Old job done",
      },
    ];

    const bothRunningSnap = makeSnapshot([
      makeTask({
        id: "sub-a",
        kind: "subagent",
        originCallId: "call_sub_a",
        label: "Alpha",
        state: "running",
        stateEvidence: "runtime",
      }),
      makeTask({
        id: "sub-b",
        kind: "subagent",
        originCallId: "call_sub_b",
        label: "Beta",
        state: "running",
        stateEvidence: "runtime",
        resultSummary: "Partial beta output",
      }),
      makeTask({
        id: "shell-unloaded",
        kind: "shell",
        originCallId: "call_not_in_window",
        label: "Old job",
        state: "completed",
        stateEvidence: "transcript",
      }),
    ]);

    // First sibling (`sub-a`) finishes while focused sibling (`sub-b`) is still running.
    const firstFinishedSnap = makeSnapshot(
      [
        makeTask({
          id: "sub-a",
          kind: "subagent",
          originCallId: "call_sub_a",
          label: "Alpha",
          state: "completed",
          stateEvidence: "transcript",
        }),
        makeTask({
          id: "sub-b",
          kind: "subagent",
          originCallId: "call_sub_b",
          label: "Beta",
          state: "running",
          stateEvidence: "runtime",
          resultSummary: "Updated beta output",
        }),
        makeTask({
          id: "shell-unloaded",
          kind: "shell",
          originCallId: "call_not_in_window",
          label: "Old job",
          state: "completed",
          stateEvidence: "transcript",
        }),
      ],
      { revision: 2 },
    );

    const secondFinishedSnap = makeSnapshot(
      [
        makeTask({
          id: "sub-a",
          kind: "subagent",
          originCallId: "call_sub_a",
          label: "Alpha",
          state: "completed",
          stateEvidence: "transcript",
        }),
        makeTask({
          id: "sub-b",
          kind: "subagent",
          originCallId: "call_sub_b",
          label: "Beta",
          state: "completed",
          stateEvidence: "transcript",
          resultSummary: "Final beta output",
        }),
        makeTask({
          id: "shell-unloaded",
          kind: "shell",
          originCallId: "call_not_in_window",
          label: "Old job",
          state: "completed",
          stateEvidence: "transcript",
        }),
      ],
      { revision: 3 },
    );

    const session = makeTestSession({
      id: "claude:jump-group",
      agentId: "claude",
    });
    const commonProps = {
      session,
      events,
      loading: false,
      connectionState: "connected" as const,
      globalConnectionState: "connected" as const,
      podiumSettings: null,
      resolvedTheme: "light" as const,
      pendingInteractions: [],
      replyDrafts: new ReplyDrafts(),
      onSendMessage: vi.fn(async () => undefined),
      onInterruptTurn: vi.fn(async () => undefined),
      onRespondInteraction: vi.fn(async () => undefined),
      onBackMobile: vi.fn(),
      onRefreshSession: vi.fn(async () => session),
      onToggleAwayMode: vi.fn(async () => undefined),
      onOpenRemoteApprovalModal: vi.fn(),
    };

    const { container, rerender } = render(
      <TranscriptPane {...commonProps} taskSnapshot={bothRunningSnap} />,
    );

    // Only the notice whose call is in the loaded window gets "Jump to call".
    const jumpBtns = screen.getAllByTestId("agent-notice-jump-to-call");
    expect(jumpBtns).toHaveLength(1);

    // Clicking "Jump to call" expands the collapsed parallel subagent group and focuses Beta's card.
    fireEvent.click(jumpBtns[0]);
    await waitFor(() => {
      const target = container.querySelector(
        '[data-reading-step="tool:call_sub_b"]',
      );
      expect(target).toBeTruthy();
      expect(document.activeElement?.closest("[data-reading-step]")).toBe(
        target,
      );
    });

    // Open "Show result" on Beta, then transition FIRST sibling (Alpha) to completed while Beta stays running.
    // The parallel group must NOT merge with preceding Read or remount Beta!
    const showBtn = within(
      container.querySelector(
        '[data-reading-step="tool:call_sub_b"]',
      ) as HTMLElement,
    ).getByRole("button", { name: "Show result" });
    fireEvent.click(showBtn);
    expect(screen.getByTestId("subagent-result-summary").textContent).toContain(
      "Partial beta output",
    );

    rerender(
      <TranscriptPane {...commonProps} taskSnapshot={firstFinishedSnap} />,
    );
    expect(screen.getAllByTestId("subagent-group-toggle")).toHaveLength(1);
    expect(screen.getByTestId("subagent-result-summary").textContent).toContain(
      "Updated beta output",
    );
    expect(
      document.activeElement?.closest('[data-reading-step="tool:call_sub_b"]'),
    ).toBeTruthy();

    rerender(
      <TranscriptPane {...commonProps} taskSnapshot={secondFinishedSnap} />,
    );

    // Group remains single (1 toggle), Show result remains open with updated text, and focus stayed on the card button!
    expect(screen.getAllByTestId("subagent-group-toggle")).toHaveLength(1);
    expect(screen.getByTestId("subagent-result-summary").textContent).toContain(
      "Final beta output",
    );
    expect(
      document.activeElement?.closest('[data-reading-step="tool:call_sub_b"]'),
    ).toBeTruthy();
  });

  it("resolves reused-ID agent_notice Jump to call by preceding transcript sequence, suppresses forward jumps, keeps truncated task refs exposed, folds superseded launches, and hides raw JSON on companion tools", async () => {
    // 1. Companion tools with empty `{}` or object input render clean verbs with no raw JSON or tool name.
    const companionEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-list",
        name: "collaboration.list_agents",
        kind: "other",
        status: "running",
        input: {},
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-list",
        output: "[]",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-wait",
        name: "collaboration.wait_agent",
        kind: "other",
        status: "running",
        input: { timeout_ms: 10000 },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-wait",
        output: "ok",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-no-input",
        name: "list_agents",
        kind: "other",
        status: "running",
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-no-input",
        output: "[]",
      },
    ];
    const [companionBlock] = buildTranscriptBlocks(
      companionEvents,
      false,
      "codex",
    );
    const { unmount: unmountCompanion } = render(
      <TranscriptBlockView block={companionBlock} />,
    );
    expect(screen.getAllByText("Checked agents")).toHaveLength(2);
    expect(screen.getByText("Waited for agents")).toBeTruthy();
    expect(screen.queryByText(/\{\}/)).toBeNull();
    expect(screen.queryByText(/timeout_ms/)).toBeNull();
    expect(screen.queryByText(/list_agents/)).toBeNull();
    unmountCompanion();

    // 2. Truncated unresolved task refs (Codex subagent absent from snapshot) stay exposed,
    //    completed Codex CommandExecution shells evicted from the 20-item finished snapshot cap
    //    still fold cleanly, and superseded background shells fold with neutral "Ran in background".
    const truncatedEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Truncated & superseded",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-codex-trunc",
        name: "collaboration.spawn_agent",
        kind: "subagent",
        status: "running",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-codex-trunc",
        output: "spawned",
        task: { taskId: "sub-trimmed", kind: "subagent" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sh-old",
        name: "bash",
        kind: "command",
        status: "running",
        input: { command: "echo run1" },
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sh-old",
        output: "shell 0",
        backgrounded: true,
        task: { taskId: "shell-0", kind: "shell" },
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-sh-new",
        name: "bash",
        kind: "command",
        status: "running",
        input: { command: "sleep 60" },
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-sh-new",
        output: "shell 0",
        backgrounded: true,
        task: { taskId: "shell-0", kind: "shell" },
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-codex-done-shell",
        name: "shell",
        kind: "command",
        status: "done",
        input: { command: "pnpm test" },
        task: { taskId: "shell-evicted-99", kind: "shell" },
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-codex-done-shell",
        output: "ok",
        exitCode: 0,
        isError: false,
        task: { taskId: "shell-evicted-99", kind: "shell" },
      },
      {
        seq: 10,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Done.",
      },
      {
        seq: 11,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 300 },
      },
    ];
    const reusedSnap = makeSnapshot([
      makeTask({
        id: "shell-0",
        nativeTaskId: "0",
        kind: "shell",
        originCallId: "c-sh-new",
        label: "sleep 60",
        state: "running",
        stateEvidence: "runtime",
      }),
    ]);
    const truncIdx = indexTurns(truncatedEvents, "codex", false, [], {
      taskSnapshot: reusedSnap,
    });
    expect(truncIdx.exposed.has(2)).toBe(true); // missing-snapshot subagent task ref stays exposed
    expect(truncIdx.exposed.has(4)).toBe(false); // superseded shell-0 folds cleanly
    expect(truncIdx.exposed.has(6)).toBe(true); // active shell-0 stays exposed
    expect(truncIdx.exposed.has(8)).toBe(false); // finished Codex shell evicted from snapshot still folds cleanly

    // 2b. Mixed Antigravity parallel batch (ordinary command + invoke_subagent in one batch)
    //     keeps both calls and unpaired batch results in a single work_log AND never renders a
    //     misleading "1 tool call · 2 results" disclosure!
    const mixedAgyBatch: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        type: "tool_call",
        callId: "agy-step-10-0",
        name: "run_command",
        kind: "command",
        status: "running",
        input: { CommandLine: "pwd" },
      },
      {
        seq: 2,
        ts: TS,
        type: "tool_call",
        callId: "agy-step-10-1",
        name: "invoke_subagent",
        kind: "subagent",
        status: "running",
        input: { Role: "Helper" },
      },
      {
        seq: 3,
        ts: TS,
        type: "tool_result",
        callId: "agy-batch-10-result-0",
        output: "/ws",
        backgrounded: false,
      },
      {
        seq: 4,
        ts: TS,
        type: "tool_result",
        callId: "agy-batch-10-result-1",
        output: "done",
        backgrounded: false,
      },
    ];
    const mixedAgyBlocks = buildTranscriptBlocks(
      mixedAgyBatch,
      false,
      "antigravity",
    );
    expect(mixedAgyBlocks).toHaveLength(1);
    expect(mixedAgyBlocks[0].kind).toBe("work_log");
    const { unmount: unmountMixedAgy } = render(
      <TranscriptBlockView block={mixedAgyBlocks[0]} />,
    );
    expect(screen.queryByText(/1 tool call · 2 results/)).toBeNull();
    expect(screen.getByText("Helper")).toBeTruthy();
    unmountMixedAgy();

    const truncBlocks = buildTranscriptBlocks(
      truncatedEvents,
      false,
      "codex",
      [],
      truncIdx,
    );
    const { unmount: unmountTrunc } = render(
      <>
        {truncBlocks.map((block) => (
          <TranscriptBlockView
            key={block.kind === "work_log" ? block.key : block.seq}
            block={block}
            taskLookup={buildTaskLookup(reusedSnap)}
          />
        ))}
      </>,
    );
    expect(screen.getByText("Ran in background")).toBeTruthy();
    unmountTrunc();

    // 3. Reused Copilot `shell-0`: notice #1 jumps to launch #1 (`call-sh-1`), notice #2 jumps to launch #2 (`call-sh-2`),
    //    and an earlier notice whose only loaded launch appears AFTER it hides "Jump to call".
    const reusedNoticeEvents: UnifiedEvent[] = [
      // Notice for `shell-9` appears BEFORE the only loaded launch of `shell-9` -> must NOT jump forward!
      {
        seq: 1,
        ts: TS,
        type: "agent_notice",
        id: "n-pre-9",
        origin: "background_task",
        taskId: "shell-9",
        status: "completed",
        text: "Earlier shell 9 done",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Run twice",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call-sh-1",
        name: "bash",
        kind: "command",
        status: "running",
        input: { command: "echo run1" },
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call-sh-1",
        output: "ok",
        backgrounded: true,
        task: { taskId: "shell-0", kind: "shell" },
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        text: "First launched.",
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 200 },
      },
      {
        seq: 7,
        ts: TS,
        type: "agent_notice",
        id: "n-sh-1",
        origin: "background_task",
        taskId: "shell-0",
        status: "completed",
        text: "Run 1 done",
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t2",
        type: "user_message",
        id: "u2",
        text: "Run again",
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t2",
        type: "tool_call",
        callId: "call-sh-2",
        name: "bash",
        kind: "command",
        status: "running",
        input: { command: "echo run2" },
      },
      {
        seq: 10,
        ts: TS,
        turnId: "t2",
        type: "tool_result",
        callId: "call-sh-2",
        output: "ok",
        backgrounded: true,
        task: { taskId: "shell-0", kind: "shell" },
      },
      {
        seq: 11,
        ts: TS,
        turnId: "t2",
        type: "tool_call",
        callId: "call-sh-9-late",
        name: "bash",
        kind: "command",
        status: "running",
        input: { command: "echo late9" },
      },
      {
        seq: 12,
        ts: TS,
        turnId: "t2",
        type: "tool_result",
        callId: "call-sh-9-late",
        output: "ok",
        backgrounded: true,
        task: { taskId: "shell-9", kind: "shell" },
      },
      {
        seq: 13,
        ts: TS,
        turnId: "t2",
        type: "assistant_text",
        id: "a2",
        text: "Second launched.",
      },
      {
        seq: 14,
        ts: TS,
        turnId: "t2",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 200 },
      },
      {
        seq: 15,
        ts: TS,
        type: "agent_notice",
        id: "n-sh-2",
        origin: "background_task",
        taskId: "shell-0",
        status: "completed",
        text: "Run 2 done",
      },
    ];
    const reusedNoticeSnap = makeSnapshot([
      makeTask({
        id: "shell-0",
        nativeTaskId: "0",
        kind: "shell",
        originCallId: "call-sh-2",
        label: "echo run2",
        state: "completed",
        stateEvidence: "transcript",
      }),
      makeTask({
        id: "shell-9",
        nativeTaskId: "9",
        kind: "shell",
        originCallId: "call-sh-9-late",
        label: "echo late9",
        state: "completed",
        stateEvidence: "transcript",
      }),
    ]);
    const session = makeTestSession({
      id: "copilot:reuse",
      agentId: "copilot",
    });
    const { container } = render(
      <TranscriptPane
        session={session}
        events={reusedNoticeEvents}
        loading={false}
        connectionState="connected"
        globalConnectionState="connected"
        podiumSettings={null}
        resolvedTheme="light"
        pendingInteractions={[]}
        taskSnapshot={reusedNoticeSnap}
        replyDrafts={new ReplyDrafts()}
        onSendMessage={vi.fn(async () => undefined)}
        onInterruptTurn={vi.fn(async () => undefined)}
        onRespondInteraction={vi.fn(async () => undefined)}
        onBackMobile={vi.fn()}
        onRefreshSession={vi.fn(async () => session)}
        onToggleAwayMode={vi.fn(async () => undefined)}
        onOpenRemoteApprovalModal={vi.fn()}
      />,
    );

    // n-pre-9 has no preceding launch -> only 2 Jump to call buttons (n-sh-1 and n-sh-2).
    const jumpBtns = screen.getAllByTestId("agent-notice-jump-to-call");
    expect(jumpBtns).toHaveLength(2);

    // Clicking first notice jumps to call-sh-1 (NOT call-sh-2!).
    fireEvent.click(jumpBtns[0]);
    await waitFor(() => {
      const target1 = container.querySelector(
        '[data-reading-step="tool:call-sh-1"]',
      );
      expect(target1).toBeTruthy();
      expect(document.activeElement?.closest("[data-reading-step]")).toBe(
        target1,
      );
    });

    // Clicking second notice jumps to call-sh-2.
    fireEvent.click(jumpBtns[1]);
    await waitFor(() => {
      const target2 = container.querySelector(
        '[data-reading-step="tool:call-sh-2"]',
      );
      expect(target2).toBeTruthy();
      expect(document.activeElement?.closest("[data-reading-step]")).toBe(
        target2,
      );
    });
  });

  it("keeps failed background shells outside collapsed tool groups in both standard and Antigravity batch paths", () => {
    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Run commands",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call-ok-1",
        name: "Bash",
        kind: "command",
        summary: "echo ok",
        status: "running",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call-ok-1",
        output: "ok",
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call-bg-fail",
        name: "Bash",
        kind: "command",
        summary: "false",
        status: "running",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call-bg-fail",
        output: "Started in background",
        backgrounded: true,
        task: { taskId: "shell-fail-1", kind: "shell" },
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "call-ok-2",
        name: "Bash",
        kind: "command",
        summary: "echo ok2",
        status: "running",
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "call-ok-2",
        output: "ok2",
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Done.",
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 500 },
      },
    ];
    const snap = makeSnapshot([
      makeTask({
        id: "shell-fail-1",
        kind: "shell",
        originCallId: "call-bg-fail",
        label: "false",
        state: "failed",
        stateEvidence: "transcript",
        exitCode: 2,
      }),
    ]);
    const blocks = buildTranscriptBlocks(
      events,
      false,
      "claude",
      [],
      indexTurns(events, "claude", false, [], { taskSnapshot: snap }),
    );
    const taskLookup = buildTaskLookup(snap);
    const { container } = render(
      <>
        {blocks.map((block) => (
          <TranscriptBlockView
            key={block.kind === "work_log" ? block.key : block.seq}
            block={block}
            taskLookup={taskLookup}
          />
        ))}
      </>,
    );
    // The failed background shell must NOT be hidden inside a collapsed "Ran 3 commands" tool group!
    expect(
      screen.queryByRole("button", { name: /Ran 3 commands/i }),
    ).toBeNull();
    expect(
      container.querySelector('[data-reading-step="tool:call-bg-fail"]'),
    ).toBeTruthy();
    expect(screen.getByText(/Failed in background · exit 2/)).toBeTruthy();

    // Also verify the Antigravity parallel batch path (`agy-step-*`) excludes failed background shells!
    const agyEvents: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        id: "u1",
        text: "Run parallel commands",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "agy-step-10-0",
        name: "run_command",
        kind: "command",
        summary: "echo a",
        status: "running",
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "agy-step-10-1",
        name: "run_command",
        kind: "command",
        summary: "bg fail",
        status: "running",
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "agy-step-10-2",
        name: "run_command",
        kind: "command",
        summary: "echo c",
        status: "running",
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "agy-step-10-0",
        output: "a",
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "agy-step-10-1",
        output: "Running in background",
        backgrounded: true,
        task: { taskId: "shell-task-11", kind: "shell" },
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "agy-step-10-2",
        output: "c",
      },
      {
        seq: 8,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a1",
        phase: "final",
        text: "Done.",
      },
      {
        seq: 9,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        completion: { outcome: "completed", durationMs: 500 },
      },
    ];
    const agySnap = makeSnapshot([
      makeTask({
        id: "shell-task-11",
        kind: "shell",
        originCallId: "agy-step-10-1",
        label: "bg fail",
        state: "failed",
        stateEvidence: "transcript",
        exitCode: 7,
      }),
    ]);
    const agyBlocks = buildTranscriptBlocks(
      agyEvents,
      false,
      "antigravity",
      [],
      indexTurns(agyEvents, "antigravity", false, [], {
        taskSnapshot: agySnap,
      }),
    );
    const agyLookup = buildTaskLookup(agySnap);
    const agyRender = render(
      <>
        {agyBlocks.map((block) => (
          <TranscriptBlockView
            key={block.kind === "work_log" ? block.key : block.seq}
            block={block}
            taskLookup={agyLookup}
          />
        ))}
      </>,
    );
    expect(
      agyRender.queryByRole("button", { name: /Ran 3 commands/i }),
    ).toBeNull();
    expect(agyRender.getByText(/Failed in background · exit 7/)).toBeTruthy();
  });
});
