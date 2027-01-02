import { describe, expect, it } from "vitest";

import {
  MAX_SESSION_TITLE_LENGTH,
  type SessionTask,
  type SessionTaskSnapshot,
  deriveForkTitle,
  isConfirmedSubagentSession,
  isPassiveAgentNotice,
  isTurnOpener,
  normalizeSessionTitle,
} from "../types";
import {
  buildTaskLookup,
  isCompletedInlineShellCall,
  resolveTaskForCall,
} from "./taskLookup";

const TS = "2027-01-02T12:00:00.000Z";

function makeTask(overrides: Partial<SessionTask> = {}): SessionTask {
  return {
    id: "shell-1",
    kind: "shell",
    nativeTaskId: "native-1",
    label: "Run build",
    state: "running",
    stateEvidence: "runtime",
    startedAt: TS,
    capabilities: { stop: true, readOutput: true, openTranscript: false },
    ...overrides,
  };
}

function makeSnapshot(tasks: SessionTask[]): SessionTaskSnapshot {
  return {
    sessionId: "codex:demo",
    generation: "gen-1",
    revision: 1,
    counts: {
      backgroundRunning: tasks.filter(
        (t) => t.kind !== "subagent" && t.state === "running",
      ).length,
      subagentsRunning: tasks.filter(
        (t) => t.kind === "subagent" && t.state === "running",
      ).length,
      unknown: tasks.filter((t) => t.state === "unknown").length,
      evidence: "runtime",
    },
    tasks,
  };
}

describe("taskLookup", () => {
  it("returns undefined for empty or nullish snapshots", () => {
    expect(buildTaskLookup(undefined)).toBeUndefined();
    expect(buildTaskLookup(null)).toBeUndefined();
    expect(buildTaskLookup(makeSnapshot([]))).toBeUndefined();
    expect(resolveTaskForCall("c1", "shell-1", undefined)).toEqual({
      superseded: false,
    });
  });

  it("matches by originCallId first, falls back to byId, and flags reused taskIds as superseded", () => {
    const taskWithOrigin = makeTask({
      id: "sub-shared",
      kind: "subagent",
      nativeTaskId: "native-shared",
      originCallId: "call-new",
    });
    const taskWithoutOrigin = makeTask({
      id: "shell-legacy",
      kind: "shell",
      nativeTaskId: "native-legacy",
    });
    const lookup = buildTaskLookup(
      makeSnapshot([taskWithOrigin, taskWithoutOrigin]),
    );
    expect(lookup).toBeDefined();

    // Direct match on originCallId works even when taskId is omitted.
    expect(resolveTaskForCall("call-new", undefined, lookup)).toEqual({
      task: taskWithOrigin,
      superseded: false,
    });
    // Fallback by taskId works when snapshot task has no originCallId.
    expect(resolveTaskForCall("call-legacy", "shell-legacy", lookup)).toEqual({
      task: taskWithoutOrigin,
      superseded: false,
    });
    // Reused taskId with a different originCallId marks the earlier call superseded.
    expect(resolveTaskForCall("call-old", "sub-shared", lookup)).toEqual({
      superseded: true,
    });
    // Unknown taskId stays non-superseded with no task.
    expect(resolveTaskForCall("call-missing", "sub-evicted", lookup)).toEqual({
      superseded: false,
    });
    // Native ID lookup stays indexed for notice/card navigation.
    expect(lookup?.byNativeId.get("native-shared")).toBe(taskWithOrigin);
  });

  it("identifies completed inline shells without flagging backgrounded or running shells", () => {
    expect(
      isCompletedInlineShellCall({
        task: { kind: "shell" },
        status: "done",
      }),
    ).toBe(true);
    expect(
      isCompletedInlineShellCall({
        task: { kind: "shell" },
        exitCode: 0,
      }),
    ).toBe(true);
    expect(
      isCompletedInlineShellCall({
        task: { kind: "shell" },
        isError: true,
      }),
    ).toBe(true);
    expect(
      isCompletedInlineShellCall({
        backgrounded: true,
        task: { kind: "shell" },
        status: "done",
      }),
    ).toBe(false);
    expect(
      isCompletedInlineShellCall({
        task: { kind: "subagent" },
        status: "done",
      }),
    ).toBe(false);
    expect(
      isCompletedInlineShellCall({
        task: { kind: "shell" },
        status: "running",
      }),
    ).toBe(false);
  });
});

describe("shared sessionSemantics re-exports in web/src/types", () => {
  it("normalizes titles, derives fork titles, and classifies subagents & turn openers", () => {
    expect(MAX_SESSION_TITLE_LENGTH).toBe(140);
    expect(normalizeSessionTitle("  foo \n bar ")).toBe("foo bar");
    expect(deriveForkTitle("Demo")).toBe("Demo (fork)");
    expect(deriveForkTitle("Demo", "  Custom  ")).toBe("Custom");
    expect(
      isConfirmedSubagentSession({
        source: "cli",
        lineage: { relation: "subagent" },
      }),
    ).toBe(true);
    expect(
      isTurnOpener({
        seq: 1,
        ts: TS,
        type: "agent_notice",
        id: "n1",
        origin: "subagent",
        text: "done",
        opensTurn: true,
      }),
    ).toBe(true);
    expect(
      isPassiveAgentNotice({
        seq: 2,
        ts: TS,
        type: "agent_notice",
        id: "n2",
        origin: "background_task",
        text: "done",
      }),
    ).toBe(true);
  });
});
