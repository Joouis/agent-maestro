import * as assert from "node:assert/strict";

import {
  MAX_TASK_DETAIL_LENGTH,
  MAX_TASK_LABEL_LENGTH,
  MAX_TASK_RESULT_SUMMARY_LENGTH,
  MAX_TASK_SNAPSHOT_BYTES,
  PHASE1_TASK_CAPABILITIES,
  buildBoundedSessionTaskSnapshot,
  reboundTaskSnapshotToByteCeiling,
} from "../../agents/backgroundTasks";
import {
  MAX_SESSION_TITLE_LENGTH,
  MAX_TASK_IDENTIFIER_LENGTH,
  deriveForkTitle,
  isConfirmedSubagentSession,
  isPassiveAgentNotice,
  isTurnOpener,
  normalizeSessionTitle,
} from "../../agents/sessionSemantics";
import type {
  PendingInteraction,
  SessionTask,
  SessionTaskSnapshot,
  UnifiedEvent,
  UnifiedSession,
} from "../../agents/types";
import { federateSession } from "../../server/endpoints/endpointManager";
import {
  SessionDeltaSchema,
  SessionQueueSnapshotSchema,
  SessionTaskSchema,
  SessionTaskSnapshotSchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
} from "../../server/schemas/podium";

const TS = "2027-01-02T12:00:00.000Z";

function makeTask(overrides: Partial<SessionTask> = {}): SessionTask {
  return {
    id: "shell-1",
    kind: "shell",
    nativeTaskId: "native-1",
    label: "npm run build",
    state: "running",
    stateEvidence: "runtime",
    startedAt: TS,
    capabilities: { ...PHASE1_TASK_CAPABILITIES },
    ...overrides,
  };
}

function makeFullSession(
  overrides: Partial<UnifiedSession> = {},
): UnifiedSession {
  const interaction: PendingInteraction = {
    requestId: "req-1",
    sessionId: "codex:demo",
    turnId: "turn-1",
    ts: TS,
    kind: "command_approval",
    title: "Run command",
    detail: "Detail text",
    command: "pnpm test",
    cwd: "/workspace/demo",
    reason: "Needs confirmation",
    sessionScopeSummary: "Allow pnpm test",
    sessionScopeRules: ["pnpm test"],
    actions: ["accept", "accept_session", "decline", "cancel"],
    origin: {
      taskId: "sub-child1",
      childSessionId: "codex:child-1",
      label: "Research worker",
    },
  };

  return {
    id: "codex:demo",
    agentId: "codex",
    nativeId: "demo",
    title: "Contract test session",
    cwd: "/workspace/demo",
    source: "cli",
    controlMode: "managed",
    status: "waiting_approval",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      replyToExternalSession: true,
      steerTurn: true,
      queueMessage: true,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: true,
      renameSession: true,
      configureSession: true,
      createSession: true,
      deleteSession: true,
    },
    config: {
      model: "gpt-5",
      effort: "high",
      permissionMode: "default",
    },
    activeTurnId: "turn-1",
    externalReplyContext: "a".repeat(64),
    externalReplyToken: "11111111-1111-4111-8111-111111111111",
    externalReplyBlockedReason: "Recent output",
    externalReplyUpdateAge: "5s",
    lockState: "available",
    lockReason: "Not locked",
    lastError: "Previous error",
    forkedFrom: "codex:parent-0",
    lineage: {
      parentSessionId: "codex:root",
      relation: "subagent",
      taskId: "sub-child1",
      spawnCallId: "call-spawn-1",
      label: "Research worker",
      agentPath: "root/research",
      depth: 2,
    },
    activity: {
      backgroundRunning: 1,
      subagentsRunning: 2,
      unknown: 1,
      evidence: "runtime",
    },
    pendingInteractions: [interaction],
    observedRequestId: "obs-req-1",
    additionalApprovalIds: ["req-2"],
    endpointId: "local",
    endpointName: "Local",
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

suite("Podium Shared Contracts & Semantics", () => {
  test("shared sessionSemantics rules behave consistently for titles, forks, subagents, and turn openers", () => {
    assert.equal(MAX_SESSION_TITLE_LENGTH, 140);
    assert.equal(normalizeSessionTitle("  Hello\n\t world  "), "Hello world");

    assert.equal(
      deriveForkTitle("Original title", "  Custom\t Title  "),
      "Custom Title",
    );
    assert.equal(
      deriveForkTitle("Original title", "   "),
      "Original title (fork)",
    );
    assert.equal(deriveForkTitle("   "), "Untitled session (fork)");
    const longFork = deriveForkTitle("A".repeat(200));
    assert.equal(longFork.length, MAX_SESSION_TITLE_LENGTH);
    assert.equal(longFork.endsWith(" (fork)"), true);
    const longExplicit = deriveForkTitle("Ignored", "B".repeat(200));
    assert.equal(longExplicit.length, MAX_SESSION_TITLE_LENGTH);

    assert.equal(isConfirmedSubagentSession(undefined), false);
    assert.equal(
      isConfirmedSubagentSession({ source: "cli", lineage: undefined }),
      false,
    );
    assert.equal(
      isConfirmedSubagentSession({ source: "subagent", lineage: undefined }),
      true,
    );
    assert.equal(
      isConfirmedSubagentSession({
        source: "cli",
        lineage: { relation: "subagent" },
      }),
      true,
    );

    const userMsg: UnifiedEvent = {
      seq: 1,
      ts: TS,
      type: "user_message",
      id: "u1",
      text: "hi",
    };
    const passiveNotice: UnifiedEvent = {
      seq: 2,
      ts: TS,
      type: "agent_notice",
      id: "n1",
      origin: "background_task",
      text: "finished",
    };
    const openerNotice: UnifiedEvent = {
      seq: 3,
      ts: TS,
      type: "agent_notice",
      id: "n2",
      origin: "subagent",
      text: "woke up",
      opensTurn: true,
    };
    assert.equal(isTurnOpener(userMsg), true);
    assert.equal(isPassiveAgentNotice(userMsg), false);
    assert.equal(isTurnOpener(passiveNotice), false);
    assert.equal(isPassiveAgentNotice(passiveNotice), true);
    assert.equal(isTurnOpener(openerNotice), true);
    assert.equal(isPassiveAgentNotice(openerNotice), false);
  });

  test("SessionTaskSnapshot generator output always round-trips through SessionTaskSnapshotSchema without silent drops (F4)", () => {
    const oversizedId = "id-".padEnd(MAX_TASK_IDENTIFIER_LENGTH + 40, "x");
    const exactLimitId = "k".repeat(MAX_TASK_IDENTIFIER_LENGTH);

    const generated = buildBoundedSessionTaskSnapshot({
      sessionId: "codex:demo",
      generation: "gen-contract-1",
      revision: 4,
      tasks: [
        makeTask({
          id: "sub-oversized-ids",
          kind: "subagent",
          nativeTaskId: oversizedId,
          label: "L".repeat(MAX_TASK_LABEL_LENGTH + 50),
          detail: "D".repeat(MAX_TASK_DETAIL_LENGTH + 50),
          resultSummary: "S".repeat(MAX_TASK_RESULT_SUMMARY_LENGTH + 200),
          originCallId: oversizedId,
          childSessionId: oversizedId,
          activeChildTurnId: oversizedId,
          pendingInteractionIds: ["valid-req-1", oversizedId, "valid-req-1"],
          state: "running",
          stateEvidence: "runtime",
        }),
        makeTask({
          id: "shell-exact-limit",
          kind: "shell",
          nativeTaskId: exactLimitId,
          originCallId: exactLimitId,
          childSessionId: exactLimitId,
          activeChildTurnId: exactLimitId,
          pendingInteractionIds: [exactLimitId],
          state: "running",
          stateEvidence: "runtime",
        }),
        makeTask({
          id: "bad/id:with:colons",
          kind: "timer",
          nativeTaskId: "   ",
          label: "   ",
          durationMs: 1e20,
          exitCode: 1e20,
          usage: { toolCalls: 1e20, tokens: 1e20 },
          state: "running",
          stateEvidence: "transcript",
        }),
      ],
    });

    // F4 invariant: over-limit opaque identifiers are dropped (never silently
    // truncated into wrong IDs), while in-range identifiers survive intact and
    // every generated task passes SessionTaskSchema + SessionTaskSnapshotSchema.
    const parsed = SessionTaskSnapshotSchema.safeParse(generated);
    assert.equal(parsed.success, true);
    if (!parsed.success) {
      return;
    }
    assert.equal(parsed.data.tasks.length, generated.tasks.length);
    assert.deepEqual(parsed.data, generated);

    const oversizedTask = parsed.data.tasks.find(
      (t) => t.id === "sub-oversized-ids",
    );
    assert.ok(oversizedTask);
    assert.equal(oversizedTask.originCallId, undefined);
    assert.equal(oversizedTask.childSessionId, undefined);
    assert.equal(oversizedTask.activeChildTurnId, undefined);
    assert.deepEqual(oversizedTask.pendingInteractionIds, ["valid-req-1"]);

    const exactTask = parsed.data.tasks.find(
      (t) => t.id === "shell-exact-limit",
    );
    assert.ok(exactTask);
    assert.equal(exactTask.originCallId, exactLimitId);
    assert.equal(exactTask.childSessionId, exactLimitId);
    assert.equal(exactTask.activeChildTurnId, exactLimitId);
    assert.deepEqual(exactTask.pendingInteractionIds, [exactLimitId]);

    // Verify unsafe integers are dropped instead of causing Zod safe-int rejection.
    const unsafeIntTask = parsed.data.tasks.find((t) => t.kind === "timer");
    assert.ok(unsafeIntTask);
    assert.equal(unsafeIntTask.durationMs, undefined);
    assert.equal(unsafeIntTask.exitCode, undefined);
    assert.equal(unsafeIntTask.usage, undefined);

    // Verify every individual task satisfies strict SessionTaskSchema too.
    for (const task of generated.tasks) {
      assert.equal(SessionTaskSchema.safeParse(task).success, true);
    }

    // Verify 64 KiB overflow + re-bounding keeps counts unclipped and schema-valid.
    const overflowTasks: SessionTask[] = Array.from({ length: 50 }, (_, i) =>
      makeTask({
        id: `sub-bulk-${String(i).padStart(2, "0")}`,
        kind: "subagent",
        resultSummary: "R".repeat(1_800),
        startedAt: new Date(1_700_000_000_000 + i * 1_000).toISOString(),
      }),
    );
    const bounded = buildBoundedSessionTaskSnapshot({
      sessionId: "codex:demo",
      generation: "gen-overflow",
      revision: 1,
      tasks: overflowTasks,
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(bounded), "utf8") <=
        MAX_TASK_SNAPSHOT_BYTES,
    );
    const rebounded = reboundTaskSnapshotToByteCeiling({
      ...bounded,
      sessionId: "ep:peer1234:codex:demo",
    } as SessionTaskSnapshot);
    const parsedRebounded = SessionTaskSnapshotSchema.safeParse(rebounded);
    assert.equal(parsedRebounded.success, true);
    if (parsedRebounded.success) {
      assert.equal(parsedRebounded.data.counts.subagentsRunning, 50);
      assert.equal(
        parsedRebounded.data.tasks.length +
          (parsedRebounded.data.truncatedActive ?? 0),
        50,
      );
    }
  });

  test("UnifiedSession, SessionDelta, UnifiedEvent, and SessionQueueSnapshot preserve every optional field through Zod parsing", () => {
    const fullSession = makeFullSession();
    const parsedSession = UnifiedSessionSchema.safeParse(fullSession);
    assert.equal(parsedSession.success, true);
    if (parsedSession.success) {
      assert.deepEqual(parsedSession.data, fullSession);
    }

    // Federation normalizer rewrites local identifiers, strips host-local
    // external-reply fields when `allowExternal` is false, and stays schema-valid.
    const federated = federateSession(
      { id: "peer1234", name: "Remote Box" },
      makeFullSession(),
    );
    assert.ok(federated);
    assert.equal(federated.id, "ep:peer1234:codex:demo");
    assert.equal(federated.endpointId, "peer1234");
    assert.equal(federated.endpointName, "Remote Box");
    assert.equal(federated.externalReplyContext, undefined);
    assert.equal(federated.externalReplyToken, undefined);
    assert.equal(federated.externalReplyBlockedReason, undefined);
    assert.equal(federated.externalReplyUpdateAge, undefined);
    assert.equal(federated.lineage?.parentSessionId, "ep:peer1234:codex:root");
    assert.equal(
      federated.pendingInteractions?.[0]?.origin?.childSessionId,
      "ep:peer1234:codex:child-1",
    );
    const parsedFederated = UnifiedSessionSchema.safeParse(federated);
    assert.equal(parsedFederated.success, true);
    if (parsedFederated.success) {
      assert.deepEqual(parsedFederated.data, federated);
    }

    const upsertDelta = {
      type: "session_upsert" as const,
      sessionId: fullSession.id,
      session: fullSession,
      reason: "updated",
    };
    const parsedUpsertDelta = SessionDeltaSchema.safeParse(upsertDelta);
    assert.equal(parsedUpsertDelta.success, true);
    if (parsedUpsertDelta.success) {
      assert.deepEqual(parsedUpsertDelta.data, upsertDelta);
    }

    const removedDelta = {
      type: "session_removed" as const,
      sessionId: fullSession.id,
      reason: "deleted by user",
      deleted: true as const,
    };
    const parsedRemovedDelta = SessionDeltaSchema.safeParse(removedDelta);
    assert.equal(parsedRemovedDelta.success, true);
    if (parsedRemovedDelta.success) {
      assert.deepEqual(parsedRemovedDelta.data, removedDelta);
    }

    const events: UnifiedEvent[] = [
      {
        seq: 1,
        ts: TS,
        turnId: "t1",
        type: "user_message",
        clientId: "client-1",
        id: "u-1",
        text: "Hello",
      },
      {
        seq: 2,
        ts: TS,
        turnId: "t1",
        type: "assistant_thinking",
        id: "th-1",
        text: "Thinking...",
        delta: false,
      },
      {
        seq: 3,
        ts: TS,
        turnId: "t1",
        type: "tool_call",
        callId: "c-1",
        name: "bash",
        kind: "command",
        summary: "Run tests",
        input: { command: "pnpm test" },
        meta: { shell: "zsh" },
        task: {
          taskId: "shell-1",
          kind: "shell",
          openTranscript: true,
          childSessionId: "codex:child-1",
        },
        status: "running",
      },
      {
        seq: 4,
        ts: TS,
        turnId: "t1",
        type: "tool_result",
        callId: "c-1",
        output: "ok",
        backgrounded: true,
        task: {
          taskId: "shell-1",
          kind: "shell",
          openTranscript: false,
        },
        questionAnswers: { q1: "yes" },
        approval: { decision: "accepted", byPolicy: true },
        isError: false,
        exitCode: 0,
      },
      {
        seq: 5,
        ts: TS,
        turnId: "t1",
        type: "assistant_text",
        id: "a-1",
        text: "Done",
        phase: "final",
        delta: false,
      },
      {
        seq: 6,
        ts: TS,
        turnId: "t1",
        type: "turn_status",
        status: "idle",
        sessionEnded: false,
        completion: { outcome: "completed", durationMs: 1200 },
        aborted: false,
        error: "none",
      },
      {
        seq: 7,
        ts: TS,
        turnId: "t2",
        type: "agent_notice",
        id: "n-1",
        origin: "subagent",
        taskId: "sub-child1",
        status: "completed",
        label: "Worker",
        text: "Completed work",
        opensTurn: true,
      },
    ];
    for (const ev of events) {
      const parsed = UnifiedEventSchema.safeParse(ev);
      assert.equal(parsed.success, true, `failed for event type ${ev.type}`);
      if (parsed.success) {
        assert.deepEqual(parsed.data, ev);
      }
    }

    const queue = {
      sessionId: "codex:demo",
      backend: "host" as const,
      generation: "gen-q1",
      revision: 2,
      items: [
        {
          id: "item-1",
          text: "Next message",
          status: "queued" as const,
          createdAt: TS,
          updatedAt: TS,
          deliveryUncertain: true,
          editable: false,
          attachmentSummary: "1 image omitted",
        },
      ],
      paused: true,
      pauseReason: "delivery_uncertain" as const,
      lastError: "Timed out",
      canResume: true,
      writable: true,
      canEnqueue: true,
      error: "None",
    };
    const parsedQueue = SessionQueueSnapshotSchema.safeParse(queue);
    assert.equal(parsedQueue.success, true);
    if (parsedQueue.success) {
      assert.deepEqual(parsedQueue.data, queue);
    }
  });
});
