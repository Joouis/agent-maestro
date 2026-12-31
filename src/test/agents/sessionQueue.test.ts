import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  SessionQueueManager,
  type SessionQueueManagerDeps,
} from "../../agents/sessionQueue";
import {
  AgentControlError,
  type PendingInteraction,
  type SendMessageInput,
  type SendMessageResult,
  type SessionQueueSnapshot,
  type UnifiedSession,
} from "../../agents/types";
import {
  type PersistedQueueOwner,
  PodiumQueueStore,
  QueueStoreError,
} from "../../server/utils/podiumQueueStore";

function makeSession(
  id = "claude:s1",
  overrides: Partial<UnifiedSession> = {},
): UnifiedSession {
  const [agentId, nativeId] = id.split(":") as [
    UnifiedSession["agentId"],
    string,
  ];
  return {
    id,
    agentId,
    nativeId,
    title: "Queue test session",
    cwd: "/workspace/demo",
    source: "cli",
    controlMode: "managed",
    status: "running",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      queueMessage: true,
      steerTurn: false,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: false,
      renameSession: true,
      configureSession: true,
      createSession: true,
    },
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    ...overrides,
  };
}

interface Harness {
  store: PodiumQueueStore;
  manager: SessionQueueManager;
  sessions: Map<string, UnifiedSession>;
  pendingInteractions: Map<string, PendingInteraction[]>;
  activeTurns: Set<string>;
  pendingQuestions: Set<string>;
  sent: Array<{ sessionId: string; input: SendMessageInput }>;
  interrupted: string[];
  emitted: Array<{ sessionId: string; snapshot: SessionQueueSnapshot }>;
  setSendHandler: (
    fn: (
      sessionId: string,
      input: SendMessageInput,
    ) => Promise<SendMessageResult>,
  ) => void;
}

function createHarness(
  tmpHome: string,
  options: {
    instanceId?: string;
    pid?: number;
    isOwnerAlive?: (owner: PersistedQueueOwner) => Promise<boolean>;
    now?: () => number;
    orphanExpiryMs?: number;
    shutdownWaitMs?: number;
  } = {},
): Harness {
  const store = new PodiumQueueStore(tmpHome);
  const sessions = new Map<string, UnifiedSession>();
  const pendingInteractions = new Map<string, PendingInteraction[]>();
  const activeTurns = new Set<string>();
  const pendingQuestions = new Set<string>();
  const sent: Array<{ sessionId: string; input: SendMessageInput }> = [];
  const interrupted: string[] = [];
  const emitted: Array<{ sessionId: string; snapshot: SessionQueueSnapshot }> =
    [];

  let sendHandler: (
    sessionId: string,
    input: SendMessageInput,
  ) => Promise<SendMessageResult> = async (sessionId, input) => {
    sent.push({ sessionId, input });
    activeTurns.add(sessionId);
    const s = sessions.get(sessionId);
    if (s) {
      s.status = "running";
    }
    return { action: "started", turnId: `turn_${sent.length}` };
  };

  const deps: SessionQueueManagerDeps = {
    async getSession(id) {
      const s = sessions.get(id);
      return s ? { ...s } : undefined;
    },
    getPendingInteractions(id) {
      return [...(pendingInteractions.get(id) ?? [])];
    },
    hasActiveManagedTurn(id) {
      return activeTurns.has(id);
    },
    hasPendingQuestion(id) {
      return pendingQuestions.has(id);
    },
    async sendMessage(id, input) {
      return sendHandler(id, input);
    },
    async interruptTurnDriver(id) {
      interrupted.push(id);
    },
    emitQueueState(sessionId, snapshot) {
      emitted.push({ sessionId, snapshot });
    },
  };

  const manager = new SessionQueueManager({
    store,
    deps,
    instanceId: options.instanceId,
    pid: options.pid,
    isOwnerAlive: options.isOwnerAlive ?? (async () => false),
    now: options.now,
    orphanExpiryMs: options.orphanExpiryMs,
    shutdownWaitMs: options.shutdownWaitMs,
  });

  return {
    store,
    manager,
    sessions,
    pendingInteractions,
    activeTurns,
    pendingQuestions,
    sent,
    interrupted,
    emitted,
    setSendHandler(fn) {
      sendHandler = fn;
    },
  };
}

suite("SessionQueueManager Test Suite", () => {
  let tmpHome: string;

  setup(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "am-session-queue-"));
  });

  teardown(async () => {
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  test("queues FIFO, edits, reorders, drains on completed turn, and pauses on failure", async () => {
    const h = createHarness(tmpHome, { instanceId: "inst-a" });
    const sid = "claude:s1";
    h.sessions.set(sid, makeSession(sid, { status: "running" }));
    h.activeTurns.add(sid);
    await h.manager.arm(23333);

    const r1 = await h.manager.enqueueMessage(sid, {
      text: "first",
      clientRequestId: "req-11111111",
    });
    const r2 = await h.manager.enqueueMessage(sid, {
      text: "second",
      clientRequestId: "req-22222222",
    });
    assert.strictEqual(r2.queue.items.length, 2);

    // Idempotent retry deduplicates; conflicting payload rejects.
    const dup = await h.manager.enqueueMessage(sid, {
      text: "first",
      clientRequestId: "req-11111111",
    });
    assert.strictEqual(dup.deduplicated, true);
    assert.strictEqual(dup.item.id, r1.item.id);
    await assert.rejects(
      () =>
        h.manager.enqueueMessage(sid, {
          text: "different",
          clientRequestId: "req-11111111",
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "idempotency_conflict",
    );

    // Edit & reorder while queued.
    const edited = await h.manager.updateQueueItem(
      sid,
      r2.item.id,
      "second-edited",
    );
    assert.strictEqual(edited.item.text, "second-edited");
    const reordered = await h.manager.reorderQueue(sid, [
      r2.item.id,
      r1.item.id,
    ]);
    assert.deepStrictEqual(
      reordered.items.map((i) => i.text),
      ["second-edited", "first"],
    );

    // Completing turn drains head (`second-edited`).
    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "idle";
    h.manager.handleTurnFinished(sid, {
      nativeId: "s1",
      outcome: "completed",
    });
    await h.manager.waitForIdle();
    assert.strictEqual(h.sent.length, 1);
    assert.strictEqual(h.sent[0].input.text, "second-edited");
    assert.strictEqual(h.sent[0].input.mode, "start");

    // Failed turn pauses remaining item (`first`).
    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "error";
    h.manager.handleTurnFinished(sid, {
      nativeId: "s1",
      outcome: "failed",
      reason: "Tool crashed",
    });
    await h.manager.waitForIdle();
    const pausedSnap = await h.manager.getSessionQueue(sid);
    assert.strictEqual(pausedSnap.paused, true);
    assert.strictEqual(pausedSnap.pauseReason, "turn_failed");
    assert.strictEqual(pausedSnap.lastError, "Tool crashed");
    assert.strictEqual(pausedSnap.items.length, 1);
    assert.strictEqual(pausedSnap.canResume, true);

    // Recovery manual turn completing while paused must keep queue paused.
    h.manager.handleTurnFinished(sid, {
      nativeId: "s1",
      outcome: "completed",
    });
    await h.manager.waitForIdle();
    assert.strictEqual(h.sent.length, 1);
    assert.strictEqual((await h.manager.getSessionQueue(sid)).paused, true);

    // Explicit Continue drains `first`.
    h.sessions.get(sid)!.status = "idle";
    const resumed = await h.manager.resumeQueue(sid);
    assert.strictEqual(resumed.paused, false);
    assert.strictEqual(h.sent.length, 2);
    assert.strictEqual(h.sent[1].input.text, "first");
    assert.strictEqual((await h.manager.getSessionQueue(sid)).items.length, 0);
    await h.manager.waitForIdle();
  });

  test("Scenario 1: same-process restart & port takeover while old PID is alive, plus live multi-port read-only protection", async () => {
    const sid = "claude:restart-1";
    const h1 = createHarness(tmpHome, {
      instanceId: "inst-1",
      pid: 4242,
      isOwnerAlive: async () => false,
    });
    h1.sessions.set(sid, makeSession(sid, { status: "running" }));
    h1.activeTurns.add(sid);
    await h1.manager.arm(23333);
    await h1.manager.enqueueMessage(sid, { text: "queued before restart" });

    // Clean shutdown releases owner while keeping queued items.
    h1.manager.disarm();
    await h1.manager.waitForIdleAndRelease();
    const diskAfterStop = await h1.store.readAll();
    assert.strictEqual(diskAfterStop.sessions[sid]?.owner, undefined);
    assert.strictEqual(diskAfterStop.sessions[sid]?.items.length, 1);

    // Same-process restart on same port takes over cleanly and restores paused.
    const h2 = createHarness(tmpHome, {
      instanceId: "inst-2",
      pid: 4242,
      isOwnerAlive: async () => true,
    });
    h2.sessions.set(sid, makeSession(sid, { status: "idle" }));
    await h2.manager.arm(23333);
    const snap2 = await h2.manager.getSessionQueue(sid);
    assert.strictEqual(snap2.writable, true);
    assert.strictEqual(snap2.paused, true);
    assert.strictEqual(snap2.pauseReason, "restarted");

    // Different process taking over the SAME port (e.g. old window crashed or exited port)
    // takes ownership even if isOwnerAlive would say true for PID (same port rule!).
    const hSamePort = createHarness(tmpHome, {
      instanceId: "inst-3",
      pid: 9999,
      isOwnerAlive: async () => true,
    });
    hSamePort.sessions.set(sid, makeSession(sid, { status: "idle" }));
    await hSamePort.manager.arm(23333);
    const snapSamePort = await hSamePort.manager.getSessionQueue(sid);
    assert.strictEqual(snapSamePort.writable, true);
    assert.strictEqual(snapSamePort.paused, true);

    // Different live process on a DIFFERENT port treats the entry as read-only!
    const hOtherPort = createHarness(tmpHome, {
      instanceId: "inst-4",
      pid: 8888,
      isOwnerAlive: async (owner) => owner.instanceId === "inst-3",
    });
    hOtherPort.sessions.set(sid, makeSession(sid, { status: "idle" }));
    await hOtherPort.manager.arm(24444);
    const snapReadOnly = await hOtherPort.manager.getSessionQueue(sid);
    assert.strictEqual(snapReadOnly.writable, false);
    assert.strictEqual(snapReadOnly.canEnqueue, false);
    assert.strictEqual(snapReadOnly.canResume, false);
    assert.strictEqual(snapReadOnly.pauseReason, "read_only_owner");
    await assert.rejects(
      () => hOtherPort.manager.enqueueMessage(sid, { text: "blocked" }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "session_busy",
    );
  });

  test("Scenario 7: ultra-short turn finishing during Step B/C replays deferredFinish and drains next item", async () => {
    const h = createHarness(tmpHome, { instanceId: "inst-fast" });
    const sid = "copilot:fast";
    h.sessions.set(sid, makeSession(sid, { status: "running" }));
    h.activeTurns.add(sid);
    await h.manager.arm(23333);

    await h.manager.enqueueMessage(sid, { text: "fast-1" });
    await h.manager.enqueueMessage(sid, { text: "fast-2" });

    let callNum = 0;
    h.setSendHandler(async (id, input) => {
      callNum++;
      h.sent.push({ sessionId: id, input });
      if (callNum === 1) {
        // Ultra-short turn emits `onTurnFinished("completed")` BEFORE sendMessage even resolves!
        h.activeTurns.delete(id);
        h.sessions.get(id)!.status = "idle";
        void h.manager.handleTurnFinished(id, {
          nativeId: "fast",
          outcome: "completed",
        });
      }
      return { action: "started", turnId: `t_${callNum}` };
    });

    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "idle";
    h.manager.handleTurnFinished(sid, {
      nativeId: "fast",
      outcome: "completed",
    });

    // Wait for initial + deferred drain chain to finish.
    await h.manager.waitForIdle();

    assert.deepStrictEqual(
      h.sent.map((s) => s.input.text),
      ["fast-1", "fast-2"],
    );
    assert.strictEqual((await h.manager.getSessionQueue(sid)).items.length, 0);
  });

  test("Scenario 8: shutdown during active dispatch preserves dispatching status and next startup marks deliveryUncertain even without owner", async () => {
    const h1 = createHarness(tmpHome, {
      instanceId: "inst-shut",
      shutdownWaitMs: 25,
    });
    const sid = "antigravity:shut-1";
    h1.sessions.set(sid, makeSession(sid, { status: "running" }));
    h1.activeTurns.add(sid);
    await h1.manager.arm(23333);

    const added = await h1.manager.enqueueMessage(sid, {
      text: "in-flight msg",
    });

    let releaseSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      h1.setSendHandler(async (id, input) => {
        h1.sent.push({ sessionId: id, input });
        resolve();
        await new Promise<void>((r) => {
          releaseSend = r;
        });
        throw new AgentControlError("runtime_unavailable", "Process closed", {
          uncertainDispatch: true,
        });
      });
    });

    h1.activeTurns.delete(sid);
    h1.sessions.get(sid)!.status = "idle";
    h1.manager.handleTurnFinished(sid, {
      nativeId: "shut-1",
      outcome: "completed",
    });
    await sendStarted;

    // Keep `sendHandler` genuinely blocked across `waitForIdleAndRelease()` so
    // shutdown timeout expires and releases ownership while preserving `status: "dispatching"`.
    h1.manager.disarm();
    await h1.manager.waitForIdleAndRelease();

    const diskAfterShutdown = await h1.store.readAll();
    assert.strictEqual(diskAfterShutdown.sessions[sid]?.owner, undefined);
    assert.strictEqual(
      diskAfterShutdown.sessions[sid]?.items[0]?.status,
      "dispatching",
    );

    // Restarted instance must mark the unowned `dispatching` item as `deliveryUncertain`
    // and emit a `queue_state` event for recovered sessions.
    const h2 = createHarness(tmpHome, { instanceId: "inst-next" });
    h2.sessions.set(sid, makeSession(sid, { status: "idle" }));
    await h2.manager.arm(23333);
    assert.ok(
      h2.emitted.some(
        (e) =>
          e.sessionId === sid &&
          e.snapshot.pauseReason === "delivery_uncertain" &&
          e.snapshot.items[0]?.deliveryUncertain === true,
      ),
      "startup recovery must emit queue_state for recovered sessions",
    );

    // Release h1's blocked promise now that h2 owns the entry on disk; h1's late
    // Step C failure check must NOT overwrite h2's entry!
    releaseSend();
    await new Promise((r) => setTimeout(r, 20));

    const snap = await h2.manager.getSessionQueue(sid);
    assert.strictEqual(snap.paused, true);
    assert.strictEqual(snap.pauseReason, "delivery_uncertain");
    assert.strictEqual(snap.items[0].status, "queued");
    assert.strictEqual(snap.items[0].deliveryUncertain, true);

    // Resuming without explicit confirmation or with wrong item ID must fail with 409 queue_conflict.
    await assert.rejects(
      () => h2.manager.resumeQueue(sid),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "queue_conflict",
    );
    await assert.rejects(
      () =>
        h2.manager.resumeQueue(sid, {
          confirmUncertainHead: true,
          expectedUncertainItemId: "q_wrong",
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "queue_conflict",
    );

    // Confirming with exact item ID clears uncertainty and dispatches.
    const resumed = await h2.manager.resumeQueue(sid, {
      confirmUncertainHead: true,
      expectedUncertainItemId: added.item.id,
    });
    assert.strictEqual(resumed.paused, false);
    assert.strictEqual(h2.sent.length, 1);
    assert.strictEqual(h2.sent[0].input.text, "in-flight msg");
  });

  test("Stop on empty queue is a no-op; Stop mid-dispatch pauses and interrupts newly started turn; turn_in_progress reverts without pausing", async () => {
    const h = createHarness(tmpHome, { instanceId: "inst-stop" });
    const sid = "claude:stop-1";
    h.sessions.set(sid, makeSession(sid, { status: "running" }));
    h.activeTurns.add(sid);
    await h.manager.arm(23333);

    // Stopping when queue is empty must NOT save a paused empty entry.
    assert.strictEqual(h.manager.requestInterrupt(sid), false);
    const first = await h.manager.enqueueMessage(sid, {
      text: "after empty stop",
    });
    assert.strictEqual(first.queue.paused, false);

    // `turn_in_progress` during drain reverts item to queued WITHOUT pausing.
    h.setSendHandler(async () => {
      throw new AgentControlError("turn_in_progress", "Still busy");
    });
    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "idle";
    h.manager.handleTurnFinished(sid, {
      nativeId: "stop-1",
      outcome: "completed",
    });
    await h.manager.waitForIdle();
    const afterBusy = await h.manager.getSessionQueue(sid);
    assert.strictEqual(afterBusy.paused, false);
    assert.strictEqual(afterBusy.items[0].status, "queued");

    // Pending interaction delays drain until settled.
    h.pendingInteractions.set(sid, [
      {
        requestId: "req-1",
        sessionId: sid,
        ts: "2026-12-29T00:00:00.000Z",
        kind: "command_approval",
        title: "Approve?",
      },
    ]);
    let sentCount = 0;
    h.setSendHandler(async (id, input) => {
      sentCount++;
      h.sent.push({ sessionId: id, input });
      return { action: "started", turnId: `t_${sentCount}` };
    });
    h.manager.handleTurnFinished(sid, {
      nativeId: "stop-1",
      outcome: "completed",
    });
    await h.manager.waitForIdle();
    assert.strictEqual(sentCount, 0);

    // Clearing pending interaction triggers deferred drain.
    h.pendingInteractions.delete(sid);
    h.manager.onPendingInteractionsSettled();
    await h.manager.waitForIdle();
    assert.strictEqual(sentCount, 1);

    // Stop during in-flight dispatch pauses remaining items and cancels started turn.
    h.activeTurns.add(sid);
    h.sessions.get(sid)!.status = "running";
    await h.manager.enqueueMessage(sid, { text: "mid-1" });
    await h.manager.enqueueMessage(sid, { text: "mid-2" });
    let resolveMid!: () => void;
    const midStarted = new Promise<void>((resolve) => {
      h.setSendHandler(async (id, input) => {
        h.sent.push({ sessionId: id, input });
        resolve();
        await new Promise<void>((r) => {
          resolveMid = r;
        });
        return { action: "started", turnId: "t_mid" };
      });
    });
    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "idle";
    h.manager.handleTurnFinished(sid, {
      nativeId: "stop-1",
      outcome: "completed",
    });
    await midStarted;
    assert.strictEqual(h.manager.requestInterrupt(sid), true);
    resolveMid();
    await h.manager.waitForIdle();

    assert.deepStrictEqual(h.interrupted, [sid]);
    const postStopSnap = await h.manager.getSessionQueue(sid);
    assert.strictEqual(postStopSnap.paused, true);
    assert.strictEqual(postStopSnap.pauseReason, "interrupted");
    assert.deepStrictEqual(
      postStopSnap.items.map((i) => i.text),
      ["mid-2"],
    );
  });

  test("clearSessionOnDelete removes stored queue and orphan expiry prunes 14-day dead entries on arm", async () => {
    const nowMs = Date.parse("2026-12-29T00:00:00.000Z");
    const store = new PodiumQueueStore(tmpHome);
    await store.update((state) => {
      state.sessions["claude:orphan-old"] = {
        paused: true,
        pauseReason: "restarted",
        updatedAt: "2026-12-01T00:00:00.000Z",
        items: [
          {
            id: "q_old",
            text: "stale",
            status: "queued",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        ],
      };
      state.sessions["claude:live"] = {
        paused: false,
        updatedAt: "2026-12-28T00:00:00.000Z",
        items: [
          {
            id: "q_live",
            text: "keep",
            status: "queued",
            createdAt: "2026-12-28T00:00:00.000Z",
            updatedAt: "2026-12-28T00:00:00.000Z",
          },
        ],
      };
      return { changed: true, result: undefined };
    });

    const h = createHarness(tmpHome, {
      instanceId: "inst-prune",
      now: () => nowMs,
    });
    h.sessions.set(
      "claude:live",
      makeSession("claude:live", { status: "idle" }),
    );
    await h.manager.arm(23333);

    const afterArm = await store.readAll();
    assert.strictEqual(afterArm.sessions["claude:orphan-old"], undefined);
    assert.ok(afterArm.sessions["claude:live"]);

    await h.manager.clearSessionOnDelete("claude:live");
    const afterDelete = await store.readAll();
    assert.strictEqual(afterDelete.sessions["claude:live"], undefined);
  });

  test("Round 1 fixes: TOCTOU owner guard across mutators & startup, overlapping tryDrain slot reservation, failed-dispatch canResume SSE, stale uncertain confirmation 409, and corrupt-store recovery", async () => {
    const sid = "claude:r1-guards";

    // 1. Overlapping tryDrain reserves inFlightDispatches synchronously (only 1 send!)
    //    and final SSE snapshot on failed dispatch has canResume: true!
    const h = createHarness(tmpHome, { instanceId: "inst-drain" });
    h.sessions.set(sid, makeSession(sid, { status: "running" }));
    h.activeTurns.add(sid);
    await h.manager.arm(23333);

    const q1 = await h.manager.enqueueMessage(sid, { text: "single dispatch" });
    const q2 = await h.manager.enqueueMessage(sid, { text: "second item" });

    let sendCalls = 0;
    h.setSendHandler(async () => {
      sendCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      throw new AgentControlError(
        "runtime_unavailable",
        "CLI temporarily unavailable",
      );
    });

    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "idle";
    const d1 = h.manager.tryDrain(sid);
    const d2 = h.manager.tryDrain(sid);
    await Promise.all([d1, d2]);
    assert.strictEqual(
      sendCalls,
      1,
      "overlapping tryDrain must only dispatch once",
    );

    const finalEmit = h.emitted.filter((e) => e.sessionId === sid).at(-1);
    assert.ok(finalEmit);
    assert.strictEqual(finalEmit.snapshot.paused, true);
    assert.strictEqual(finalEmit.snapshot.pauseReason, "dispatch_failed");
    assert.strictEqual(
      finalEmit.snapshot.canResume,
      true,
      "final SSE snapshot after failed dispatch must expose canResume: true",
    );

    // 2. Stale confirmUncertainHead / expectedUncertainItemId against a non-uncertain head rejects with 409 queue_conflict.
    await assert.rejects(
      () =>
        h.manager.resumeQueue(sid, {
          confirmUncertainHead: true,
          expectedUncertainItemId: q1.item.id,
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "queue_conflict",
    );
    await assert.rejects(
      () =>
        h.manager.resumeQueue(sid, {
          expectedUncertainItemId: q1.item.id,
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "queue_conflict",
    );

    // 3. TOCTOU owner guard: another live host (port 25555) claims ownership between pre-read and store.update.
    //    All mutators must re-probe and reject with 409 session_busy instead of stealing the entry.
    const livePeerOwner: PersistedQueueOwner = {
      instanceId: "inst-live-peer",
      pid: 77777,
      port: 25555,
    };
    const hThief = createHarness(tmpHome, {
      instanceId: "inst-thief",
      pid: 66666,
      isOwnerAlive: async (owner) =>
        owner.instanceId === livePeerOwner.instanceId,
    });
    hThief.sessions.set(sid, makeSession(sid, { status: "idle" }));
    await hThief.manager.arm(24444);

    // Seed entry owned by live peer on disk.
    await hThief.store.update((state) => {
      state.sessions[sid] = {
        owner: livePeerOwner,
        paused: true,
        pauseReason: "restarted",
        updatedAt: "2026-12-29T00:00:00.000Z",
        items: [
          {
            id: q1.item.id,
            text: "peer item 1",
            status: "queued",
            createdAt: "2026-12-29T00:00:00.000Z",
            updatedAt: "2026-12-29T00:00:00.000Z",
          },
          {
            id: q2.item.id,
            text: "peer item 2",
            status: "queued",
            createdAt: "2026-12-29T00:00:01.000Z",
            updatedAt: "2026-12-29T00:00:01.000Z",
          },
        ],
      };
      return { changed: true, result: undefined };
    });

    for (const op of [
      () => hThief.manager.enqueueMessage(sid, { text: "steal" }),
      () => hThief.manager.updateQueueItem(sid, q1.item.id, "steal"),
      () => hThief.manager.deleteQueueItem(sid, q1.item.id),
      () => hThief.manager.reorderQueue(sid, [q2.item.id, q1.item.id]),
      () => hThief.manager.resumeQueue(sid),
      () => hThief.manager.clearQueue(sid),
    ]) {
      await assert.rejects(
        op,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
    }

    // Startup recovery must NEVER steal an unprobed owner that appeared after pre-read.
    const newlyAppearedOwner: PersistedQueueOwner = {
      instanceId: "inst-brand-new",
      pid: 88888,
      port: 26666,
    };
    const hStarter = createHarness(tmpHome, {
      instanceId: "inst-starter",
      pid: 55555,
      isOwnerAlive: async () => {
        // Inject a brand-new owner into disk WHILE startup pre-read is probing!
        await hThief.store.update((state) => {
          state.sessions["claude:unprobed"] = {
            owner: newlyAppearedOwner,
            paused: false,
            updatedAt: "2026-12-29T00:00:00.000Z",
            items: [
              {
                id: "q_unprobed",
                text: "belongs to new host",
                status: "queued",
                createdAt: "2026-12-29T00:00:00.000Z",
                updatedAt: "2026-12-29T00:00:00.000Z",
              },
            ],
          };
          return { changed: true, result: undefined };
        });
        return true;
      },
    });
    hStarter.sessions.set(sid, makeSession(sid, { status: "idle" }));
    hStarter.sessions.set(
      "claude:unprobed",
      makeSession("claude:unprobed", { status: "idle" }),
    );
    await hStarter.manager.arm(27777);
    const afterStartDisk = await hThief.store.readAll();
    assert.strictEqual(
      afterStartDisk.sessions["claude:unprobed"]?.owner?.instanceId,
      newlyAppearedOwner.instanceId,
      "startup recovery must not steal unprobed owners appearing after pre-read",
    );

    // 4. Corrupt store recovers cleanly on mutator once disk file is repaired.
    const corruptHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-queue-corrupt-"),
    );
    try {
      const storePath = path.join(
        corruptHome,
        ".agent-maestro",
        "podium-queues.json",
      );
      await fs.mkdir(path.dirname(storePath), { recursive: true });
      await fs.writeFile(storePath, "{broken-json", "utf8");

      const hRec = createHarness(corruptHome, { instanceId: "inst-rec" });
      hRec.sessions.set(sid, makeSession(sid, { status: "running" }));
      hRec.activeTurns.add(sid);
      await hRec.manager.arm(28888);

      const errSnap = hRec.manager.getCachedSnapshot(
        sid,
        hRec.sessions.get(sid),
      );
      assert.ok(errSnap.error, "corrupt startup file must surface storeError");

      // Repair file on disk -> next mutator succeeds and clears storeError!
      await fs.writeFile(
        storePath,
        JSON.stringify({ version: 1, sessions: {} }),
        "utf8",
      );
      const recoveredEnq = await hRec.manager.enqueueMessage(sid, {
        text: "Recovered enqueue",
      });
      assert.strictEqual(recoveredEnq.queue.error, undefined);
      assert.strictEqual(recoveredEnq.queue.items.length, 1);
    } finally {
      await fs.rm(corruptHome, { recursive: true, force: true });
    }
  });

  test("Round 2 fixes: orphan cleanup TOCTOU guard, tryDrain Step-A failure & pre-send Stop SSE publication, and getSessionQueue multi-host revision bump", async () => {
    const nowMs = Date.parse("2026-12-29T12:00:00.000Z");

    // 1. Startup orphan cleanup must NOT delete an expired entry if a peer host
    //    claims/refreshes it between the pre-read and the store.update lock!
    const orphanHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-queue-r2-orphan-"),
    );
    try {
      const store = new PodiumQueueStore(orphanHome);
      await store.update((state) => {
        state.sessions["claude:raced-orphan"] = {
          paused: true,
          pauseReason: "restarted",
          updatedAt: "2026-12-01T00:00:00.000Z",
          items: [
            {
              id: "q_old",
              text: "stale",
              status: "queued",
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        };
        return { changed: true, result: undefined };
      });

      const peerOwner: PersistedQueueOwner = {
        instanceId: "inst-peer-refreshed",
        pid: 44444,
        port: 29999,
      };
      let injected = false;
      const hOrphan = createHarness(orphanHome, {
        instanceId: "inst-cleaner",
        now: () => nowMs,
        isOwnerAlive: async () => true,
      });
      // Inject peer takeover right when startup probes getSession("claude:raced-orphan").
      const origGetSession = (
        hOrphan.manager as unknown as {
          deps: {
            getSession: (id: string) => Promise<UnifiedSession | undefined>;
          };
        }
      ).deps.getSession;
      (
        hOrphan.manager as unknown as {
          deps: {
            getSession: (id: string) => Promise<UnifiedSession | undefined>;
          };
        }
      ).deps.getSession = async (id: string) => {
        if (id === "claude:raced-orphan" && !injected) {
          injected = true;
          await store.update((state) => {
            state.sessions["claude:raced-orphan"] = {
              owner: peerOwner,
              paused: false,
              updatedAt: "2026-12-29T11:59:59.000Z",
              items: [
                {
                  id: "q_fresh",
                  text: "peer refreshed item",
                  status: "queued",
                  createdAt: "2026-12-29T11:59:59.000Z",
                  updatedAt: "2026-12-29T11:59:59.000Z",
                },
              ],
            };
            return { changed: true, result: undefined };
          });
          return undefined;
        }
        return origGetSession(id);
      };

      await hOrphan.manager.arm(23333);
      const afterDisk = await store.readAll();
      assert.strictEqual(
        afterDisk.sessions["claude:raced-orphan"]?.owner?.instanceId,
        peerOwner.instanceId,
        "startup orphan cleanup must not delete an entry refreshed by a peer before the lock",
      );
      assert.deepStrictEqual(
        afterDisk.sessions["claude:raced-orphan"]?.items.map((i) => i.id),
        ["q_fresh"],
      );

      // 2. getSessionQueue bumps revision when disk state changed vs in-memory cache!
      hOrphan.sessions.set(
        "claude:raced-orphan",
        makeSession("claude:raced-orphan", { status: "idle" }),
      );
      const snap1 = await hOrphan.manager.getSessionQueue(
        "claude:raced-orphan",
      );
      await store.update((state) => {
        state.sessions["claude:raced-orphan"]!.items.push({
          id: "q_fresh_2",
          text: "peer added second item",
          status: "queued",
          createdAt: "2026-12-29T12:00:00.000Z",
          updatedAt: "2026-12-29T12:00:00.000Z",
        });
        state.sessions["claude:raced-orphan"]!.updatedAt =
          "2026-12-29T12:00:00.000Z";
        return { changed: true, result: undefined };
      });
      const snap2 = await hOrphan.manager.getSessionQueue(
        "claude:raced-orphan",
      );
      assert.ok(
        snap2.revision > snap1.revision,
        `expected revision to increase after disk change (${snap1.revision} -> ${snap2.revision})`,
      );
      assert.strictEqual(snap2.items.length, 2);
    } finally {
      await fs.rm(orphanHome, { recursive: true, force: true });
    }

    // 3. tryDrain publishes settled SSE snapshot AFTER releasing inFlightDispatches
    //    on BOTH Step-A storage failure AND pre-send Stop abort!
    const drainHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-queue-r2-drain-"),
    );
    try {
      const sid = "claude:r2-drain";
      const h = createHarness(drainHome, { instanceId: "inst-r2-drain" });
      h.sessions.set(sid, makeSession(sid, { status: "running" }));
      h.activeTurns.add(sid);
      await h.manager.arm(23333);
      await h.manager.enqueueMessage(sid, { text: "Stop before send" });

      // (a) Pre-send Stop during Step A -> reverts head, releases slot, AND emits paused/canResume:true!
      const origUpdate = h.store.update.bind(h.store);
      let stopInjected = false;
      h.store.update = (async (mutator) => {
        const res = await origUpdate(mutator);
        if (!stopInjected) {
          stopInjected = true;
          h.manager.requestInterrupt(sid);
        }
        return res;
      }) as typeof h.store.update;

      h.activeTurns.delete(sid);
      h.sessions.get(sid)!.status = "idle";
      h.emitted.length = 0;
      await h.manager.tryDrain(sid);
      assert.strictEqual(
        h.sent.length,
        0,
        "pre-send Stop must not call sendMessage",
      );
      const stopEmit = h.emitted.filter((e) => e.sessionId === sid).at(-1);
      assert.ok(stopEmit, "pre-send Stop must emit settled queue_state");
      assert.strictEqual(stopEmit.snapshot.paused, true);
      assert.strictEqual(stopEmit.snapshot.pauseReason, "interrupted");
      assert.strictEqual(
        stopEmit.snapshot.canResume,
        true,
        "pre-send Stop settled snapshot must have canResume: true after releasing dispatch slot",
      );

      // (b) Step A storage write failure -> releases slot AND emits paused/dispatch_failed snapshot!
      h.store.update = origUpdate;
      await h.manager.resumeQueue(sid);
      await h.manager.waitForIdle();
      // Enqueue a fresh item while running, then force Step A store.update to throw.
      h.sessions.get(sid)!.status = "running";
      h.activeTurns.add(sid);
      await h.manager.enqueueMessage(sid, { text: "Step A fails" });
      h.store.update = (async () => {
        throw new QueueStoreError("simulated disk EIO");
      }) as typeof h.store.update;

      h.activeTurns.delete(sid);
      h.sessions.get(sid)!.status = "idle";
      h.emitted.length = 0;
      await h.manager.tryDrain(sid);
      const failEmit = h.emitted.filter((e) => e.sessionId === sid).at(-1);
      assert.ok(failEmit, "Step-A failure must emit settled queue_state");
      assert.strictEqual(failEmit.snapshot.paused, true);
      assert.strictEqual(failEmit.snapshot.pauseReason, "dispatch_failed");
      assert.ok(failEmit.snapshot.error?.includes("simulated disk EIO"));
    } finally {
      await fs.rm(drainHome, { recursive: true, force: true });
    }

    // 4. Pre-send Stop rollback write failure surfaces `storeError` and avoids
    //    publishing a stuck `dispatching` banner, while ownership loss skips stale emit.
    const revertHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-queue-r3-revert-"),
    );
    try {
      const sid = "claude:r3-revert";
      const h = createHarness(revertHome, { instanceId: "inst-r3-revert" });
      h.sessions.set(sid, makeSession(sid, { status: "running" }));
      h.activeTurns.add(sid);
      await h.manager.arm(23333);
      await h.manager.enqueueMessage(sid, { text: "Unsent head" });

      const origUpdate = h.store.update.bind(h.store);
      let updateCalls = 0;
      h.store.update = (async (mutator) => {
        updateCalls += 1;
        if (updateCalls === 1) {
          // Step A succeeds -> inject Stop before send!
          const res = await origUpdate(mutator);
          h.manager.requestInterrupt(sid);
          return res;
        }
        // Rollback write fails transiently!
        throw new QueueStoreError("transient EIO during pre-send rollback");
      }) as typeof h.store.update;

      h.activeTurns.delete(sid);
      h.sessions.get(sid)!.status = "idle";
      h.emitted.length = 0;
      await h.manager.tryDrain(sid);
      assert.strictEqual(h.sent.length, 0);
      const errEmit = h.emitted.filter((e) => e.sessionId === sid).at(-1);
      assert.ok(errEmit);
      assert.strictEqual(errEmit.snapshot.items[0]?.status, "queued");
      assert.strictEqual(errEmit.snapshot.paused, true);
      assert.strictEqual(errEmit.snapshot.pauseReason, "interrupted");
      assert.ok(errEmit.snapshot.error?.includes("transient EIO"));
    } finally {
      await fs.rm(revertHome, { recursive: true, force: true });
    }
  });

  test("Post-R3 race fix: turn finishing mid-enqueue or mid-resume replays cleanly without getting stuck", async () => {
    const raceHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-queue-turn-finish-race-"),
    );
    try {
      // 1. Enqueue while running, and the turn COMPLETES while store.update is awaiting disk ->
      //    buffered finish replays and drains the newly queued message automatically.
      {
        const sid = "claude:race-enq-completed";
        const h = createHarness(raceHome, { instanceId: "inst-race-1" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23333);

        const origReadAll = h.store.readAll.bind(h.store);
        let injected = false;
        h.store.readAll = (async () => {
          const doc = await origReadAll();
          if (!injected) {
            injected = true;
            h.activeTurns.delete(sid);
            h.sessions.get(sid)!.status = "idle";
            h.manager.handleTurnFinished(sid, {
              nativeId: sid.slice("claude:".length),
              outcome: "completed",
            });
          }
          return doc;
        }) as typeof h.store.readAll;

        const enq = await h.manager.enqueueMessage(sid, {
          text: "Queued right as turn ended",
        });
        assert.strictEqual(
          enq.queue.canResume,
          true,
          "emitted enqueue snapshot must use fresh idle session",
        );
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          ["Queued right as turn ended"],
          "buffered completed finish must drain the newly queued message",
        );
      }

      // 2. Enqueue while running, and the turn FAILS mid-enqueue ->
      //    must NOT drain; buffered failed finish pauses the queue with turn_failed!
      {
        const sid = "claude:race-enq-failed";
        const h = createHarness(raceHome, { instanceId: "inst-race-2" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23334);

        const origReadAll = h.store.readAll.bind(h.store);
        let injected = false;
        h.store.readAll = (async () => {
          const doc = await origReadAll();
          if (!injected) {
            injected = true;
            h.activeTurns.delete(sid);
            h.sessions.get(sid)!.status = "idle";
            h.manager.handleTurnFinished(sid, {
              nativeId: sid.slice("claude:".length),
              outcome: "failed",
              reason: "upstream 500 error",
            });
          }
          return doc;
        }) as typeof h.store.readAll;

        await h.manager.enqueueMessage(sid, {
          text: "Must pause after failed turn",
        });
        await h.manager.waitForIdle();
        assert.strictEqual(
          h.sent.length,
          0,
          "must NOT send queued item after a failed turn ended mid-enqueue",
        );
        const snap = await h.manager.getSessionQueue(sid);
        assert.strictEqual(snap.paused, true);
        assert.strictEqual(snap.pauseReason, "turn_failed");
        assert.ok(snap.lastError?.includes("upstream 500 error"));
        assert.strictEqual(snap.canResume, true);
      }

      // 3. Enqueue while running, and the turn is INTERRUPTED (Stop) mid-enqueue ->
      //    must NOT drain; buffered interrupted finish pauses the queue!
      {
        const sid = "claude:race-enq-interrupted";
        const h = createHarness(raceHome, { instanceId: "inst-race-3" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23335);

        const origReadAll = h.store.readAll.bind(h.store);
        let injected = false;
        h.store.readAll = (async () => {
          const doc = await origReadAll();
          if (!injected) {
            injected = true;
            h.activeTurns.delete(sid);
            h.sessions.get(sid)!.status = "idle";
            h.manager.handleTurnFinished(sid, {
              nativeId: sid.slice("claude:".length),
              outcome: "interrupted",
            });
          }
          return doc;
        }) as typeof h.store.readAll;

        await h.manager.enqueueMessage(sid, {
          text: "Must pause after interrupted turn",
        });
        await h.manager.waitForIdle();
        assert.strictEqual(
          h.sent.length,
          0,
          "must NOT send queued item after an interrupted turn ended mid-enqueue",
        );
        const snap = await h.manager.getSessionQueue(sid);
        assert.strictEqual(snap.paused, true);
        assert.strictEqual(snap.pauseReason, "interrupted");
        assert.strictEqual(snap.canResume, true);
      }

      // 4. Resume (Continue) while a recovery turn is running, and that turn COMPLETES
      //    while resumeQueue is awaiting disk/lock -> buffered finish drains immediately!
      {
        const sid = "claude:race-resume-completed";
        const h = createHarness(raceHome, { instanceId: "inst-race-4" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23336);
        await h.manager.enqueueMessage(sid, { text: "Waiting behind paused" });
        // Pause the queue via a failed turn, then start a manual recovery turn.
        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        h.manager.handleTurnFinished(sid, {
          nativeId: sid.slice("claude:".length),
          outcome: "failed",
          reason: "initial failure",
        });
        await h.manager.waitForIdle();
        assert.strictEqual((await h.manager.getSessionQueue(sid)).paused, true);

        h.sessions.get(sid)!.status = "running";
        h.activeTurns.add(sid);

        const origReadAll = h.store.readAll.bind(h.store);
        let injected = false;
        h.store.readAll = (async () => {
          const doc = await origReadAll();
          if (!injected) {
            injected = true;
            h.activeTurns.delete(sid);
            h.sessions.get(sid)!.status = "idle";
            h.manager.handleTurnFinished(sid, {
              nativeId: sid.slice("claude:".length),
              outcome: "completed",
            });
          }
          return doc;
        }) as typeof h.store.readAll;

        const resumedSnap = await h.manager.resumeQueue(sid);
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          ["Waiting behind paused"],
          "buffered completed finish during resumeQueue must drain the queue",
        );
        assert.strictEqual(resumedSnap.items.length, 0);
      }

      // 5. tryDrain early exit replays any deferredFinish received while awaiting getSession,
      //    AND a transient storeError from Step C does not stall subsequent drains once disk recovers.
      {
        const sid = "claude:race-early-exit-and-store-error";
        const h = createHarness(raceHome, { instanceId: "inst-race-5" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23337);
        await h.manager.enqueueMessage(sid, { text: "Drain after early exit" });

        // Force first tryDrain to see `running` at getSession, while a finish event arrives mid-await.
        const deps = (
          h.manager as unknown as {
            deps: {
              getSession: (id: string) => Promise<UnifiedSession | undefined>;
            };
          }
        ).deps;
        const origGetSession = deps.getSession;
        let injected = false;
        deps.getSession = async (id: string) => {
          const s = await origGetSession(id);
          if (id === sid && !injected) {
            injected = true;
            // Return stale running snapshot while the real turn completes right now!
            const staleRunning = { ...s!, status: "running" as const };
            h.activeTurns.delete(sid);
            h.sessions.get(sid)!.status = "idle";
            h.manager.handleTurnFinished(sid, {
              nativeId: sid.slice("claude:".length),
              outcome: "completed",
            });
            return staleRunning;
          }
          return s;
        };

        await h.manager.tryDrain(sid);
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          ["Drain after early exit"],
          "deferredFinish captured during tryDrain early exit must replay and drain",
        );

        // Next: enqueue two items, fail Step C removal on item 1 (setting storeError),
        // then recover disk -> next completed turn drains item 2 cleanly without stalling!
        h.sessions.get(sid)!.status = "running";
        h.activeTurns.add(sid);
        await h.manager.enqueueMessage(sid, { text: "Item A (Step C fails)" });
        await h.manager.enqueueMessage(sid, {
          text: "Item B (drains after recovery)",
        });

        const origUpdate = h.store.update.bind(h.store);
        let stepCount = 0;
        h.store.update = (async (mutator) => {
          stepCount += 1;
          if (stepCount === 2) {
            // Fail Step C removal write for Item A -> sets storeError!
            throw new QueueStoreError("transient Step C EIO");
          }
          return origUpdate(mutator);
        }) as typeof h.store.update;

        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        h.manager.handleTurnFinished(sid, {
          nativeId: sid.slice("claude:".length),
          outcome: "completed",
        });
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          ["Drain after early exit", "Item A (Step C fails)"],
        );

        // Disk is healthy again (stepCount >= 3) -> Item A's turn completes,
        // next completed turn drains Item B and clears storeError!
        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        h.manager.handleTurnFinished(sid, {
          nativeId: sid.slice("claude:".length),
          outcome: "completed",
        });
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          [
            "Drain after early exit",
            "Item A (Step C fails)",
            "Item B (drains after recovery)",
          ],
          "transient Step C storeError must not stall subsequent drains once disk recovers",
        );
        const finalSnap = await h.manager.getSessionQueue(sid);
        assert.strictEqual(finalSnap.error, undefined);
        assert.strictEqual(finalSnap.items.length, 0);
      }
    } finally {
      await fs.rm(raceHome, { recursive: true, force: true });
    }
  });

  test("Copilot PR review fixes: settled emit serialization, unowned & compound-failure dispatching recovery, and busy-lock pause", async () => {
    const fixHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-queue-copilot-fixes-"),
    );
    try {
      // 1. tryDrain settled snapshot does not overwrite a newer concurrent enqueue
      //    with a stale Step-C snapshot at a higher revision.
      {
        const sid = "claude:fix-settled-race";
        const h = createHarness(fixHome, { instanceId: "inst-fix-1" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23333);
        await h.manager.enqueueMessage(sid, { text: "Head item" });

        // Intercept getSession inside the settled emit window to enqueue a new
        // item concurrently right after `releaseDispatchSlot()`.
        const deps = (
          h.manager as unknown as {
            deps: {
              getSession: (id: string) => Promise<UnifiedSession | undefined>;
            };
          }
        ).deps;
        const origGetSession = deps.getSession;
        let getSessionCalls = 0;
        let concurrentEnqueue: Promise<unknown> | undefined;
        deps.getSession = async (id: string) => {
          getSessionCalls += 1;
          const s = await origGetSession(id);
          // Call 1 = tryDrain initial check; call 2 = settled emit getSession.
          if (id === sid && getSessionCalls === 2) {
            concurrentEnqueue = h.manager.enqueueMessage(sid, {
              text: "Newly enqueued item",
            });
            await new Promise((r) => setTimeout(r, 15));
          }
          return s;
        };

        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        h.emitted.length = 0;
        await h.manager.tryDrain(sid);
        await concurrentEnqueue;
        await h.manager.waitForIdle();

        const lastEmit = h.emitted.filter((e) => e.sessionId === sid).at(-1);
        assert.ok(lastEmit, "expected queue_state emissions");
        assert.deepStrictEqual(
          lastEmit.snapshot.items.map((i) => i.text),
          ["Newly enqueued item"],
          "final emitted snapshot must include the newly enqueued item rather than a stale empty Step C capture",
        );
      }

      // 2. Compound failure: Step B throws uncertainDispatch AND failure persistence
      //    fails, leaving `status: "dispatching"` without `deliveryUncertain` on disk.
      //    After disk recovers, plain resumeQueue MUST fail closed with 409, persist
      //    & emit `deliveryUncertain: true`, and only resend on explicit confirmation.
      {
        const sid = "claude:fix-compound-uncertain";
        const h = createHarness(fixHome, { instanceId: "inst-fix-2" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23334);
        const added = await h.manager.enqueueMessage(sid, {
          text: "Maybe accepted prompt",
        });

        h.setSendHandler(async () => {
          throw new AgentControlError(
            "runtime_unavailable",
            "Transport dropped after write",
            { uncertainDispatch: true },
          );
        });

        const origUpdate = h.store.update.bind(h.store);
        let updateCount = 0;
        h.store.update = (async (mutator) => {
          updateCount += 1;
          if (updateCount === 2) {
            // Fail handleStepBFailure's disk write after Step A succeeded!
            throw new QueueStoreError("disk full during failure write");
          }
          return origUpdate(mutator);
        }) as typeof h.store.update;

        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        await h.manager.tryDrain(sid);

        // Verify disk still has raw `dispatching` without `deliveryUncertain`.
        const rawDisk = await h.store.readAll();
        assert.strictEqual(
          rawDisk.sessions[sid]?.items[0]?.status,
          "dispatching",
        );
        assert.strictEqual(
          rawDisk.sessions[sid]?.items[0]?.deliveryUncertain,
          undefined,
        );

        // Storage recovers -> plain resumeQueue MUST reject with 409 and persist uncertain state!
        h.store.update = origUpdate;
        h.emitted.length = 0;
        let sendCallsAfterRecovery = 0;
        h.setSendHandler(async (id, input) => {
          sendCallsAfterRecovery += 1;
          h.sent.push({ sessionId: id, input });
          h.activeTurns.add(id);
          h.sessions.get(id)!.status = "running";
          return { action: "started", turnId: "t_confirmed" };
        });

        await assert.rejects(
          () => h.manager.resumeQueue(sid),
          (err: unknown) =>
            err instanceof AgentControlError && err.code === "queue_conflict",
        );
        assert.strictEqual(
          sendCallsAfterRecovery,
          0,
          "plain resumeQueue must NOT resend an unconfirmed stale dispatching head",
        );
        const persistedUncertain = (await h.store.readAll()).sessions[sid];
        assert.strictEqual(persistedUncertain?.items[0]?.status, "queued");
        assert.strictEqual(
          persistedUncertain?.items[0]?.deliveryUncertain,
          true,
        );
        assert.strictEqual(persistedUncertain?.paused, true);
        assert.strictEqual(
          persistedUncertain?.pauseReason,
          "delivery_uncertain",
        );
        const emittedUncertain = h.emitted
          .filter((e) => e.sessionId === sid)
          .at(-1);
        assert.strictEqual(
          emittedUncertain?.snapshot.items[0]?.deliveryUncertain,
          true,
        );

        // Explicit confirmation with matching itemId resends cleanly.
        const confirmed = await h.manager.resumeQueue(sid, {
          confirmUncertainHead: true,
          expectedUncertainItemId: added.item.id,
        });
        assert.strictEqual(confirmed.items.length, 0);
        assert.strictEqual(sendCallsAfterRecovery, 1);
      }

      // 3. Already-running peer lazily reads or mutates an unowned entry left behind
      //    when another instance shut down with a timed-out dispatch: must recover
      //    `dispatching` -> `deliveryUncertain: true` and claim ownership.
      {
        const sid = "claude:fix-unowned-lazy";
        const peerHome = await fs.mkdtemp(
          path.join(os.tmpdir(), "am-queue-unowned-peer-"),
        );
        try {
          const hA = createHarness(peerHome, {
            instanceId: "inst-owner-a",
            shutdownWaitMs: 20,
          });
          const hB = createHarness(peerHome, { instanceId: "inst-peer-b" });
          hA.sessions.set(sid, makeSession(sid, { status: "running" }));
          hA.activeTurns.add(sid);
          hB.sessions.set(sid, makeSession(sid, { status: "idle" }));
          await hA.manager.arm(23335);
          // Peer B is ALREADY armed before A shuts down!
          await hB.manager.arm(23336);

          const item = await hA.manager.enqueueMessage(sid, {
            text: "Timed-out dispatch item",
          });
          let releaseHungSend!: () => void;
          const sendStarted = new Promise<void>((resolve) => {
            hA.setSendHandler(async () => {
              resolve();
              await new Promise<void>((r) => {
                releaseHungSend = r;
              });
              return { action: "started", turnId: "t_late" };
            });
          });
          hA.activeTurns.delete(sid);
          hA.sessions.get(sid)!.status = "idle";
          const drainP = hA.manager.tryDrain(sid);
          await sendStarted;

          // Instance A shuts down after timeout -> leaves unowned `dispatching` head on disk.
          await hA.manager.waitForIdleAndRelease();
          const diskAfterA = await hA.store.readAll();
          assert.strictEqual(diskAfterA.sessions[sid]?.owner, undefined);
          assert.strictEqual(
            diskAfterA.sessions[sid]?.items[0]?.status,
            "dispatching",
          );

          // Already-running Instance B lazily calls getSessionQueue -> recovers uncertain & claims owner!
          const snapB = await hB.manager.getSessionQueue(sid);
          assert.strictEqual(snapB.items[0]?.status, "queued");
          assert.strictEqual(snapB.items[0]?.deliveryUncertain, true);
          assert.strictEqual(snapB.paused, true);
          assert.strictEqual(snapB.pauseReason, "delivery_uncertain");
          const diskAfterB = await hB.store.readAll();
          assert.strictEqual(
            diskAfterB.sessions[sid]?.owner?.instanceId,
            "inst-peer-b",
          );

          // Plain resumeQueue on B fails closed; editing or dismissing works now that it's recovered.
          await assert.rejects(
            () => hB.manager.resumeQueue(sid),
            (err: unknown) =>
              err instanceof AgentControlError && err.code === "queue_conflict",
          );
          const dismissed = await hB.manager.deleteQueueItem(sid, item.item.id);
          assert.strictEqual(dismissed.items.length, 0);

          releaseHungSend();
          await drainP;
        } finally {
          await fs.rm(peerHome, { recursive: true, force: true });
        }
      }

      // 4. tryDrain hitting an externally locked session (`lockState === "busy"`)
      //    with realistic read-only capabilities (`queueMessage: false`,
      //    `sendMessage: false`, matching Claude/Copilot/Agy drivers) still
      //    persists and publishes a `session_busy` pause, and unlocking pushes a
      //    fresh writable `queue_state` via `notifySessionStateChanged`.
      {
        const sid = "claude:fix-busy-lock-pause";
        const h = createHarness(fixHome, { instanceId: "inst-fix-4" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23338);
        await h.manager.enqueueMessage(sid, { text: "Wait for unlock" });

        // Turn completes, but session is now locked in another window with
        // read-only capabilities as emitted by real Host drivers!
        h.activeTurns.delete(sid);
        const lockedSession = makeSession(sid, {
          status: "idle",
          lockState: "busy",
          lockReason: "Open in another VS Code window",
          capabilities: {
            ...makeSession(sid).capabilities,
            queueMessage: false,
            sendMessage: false,
          },
        });
        h.sessions.set(sid, lockedSession);
        h.emitted.length = 0;
        h.manager.handleTurnFinished(sid, {
          nativeId: "fix-busy-lock-pause",
          outcome: "completed",
        });
        await h.manager.waitForIdle();

        assert.strictEqual(h.sent.length, 0);
        const busyEmit = h.emitted.filter((e) => e.sessionId === sid).at(-1);
        assert.ok(busyEmit, "must emit settled session_busy pause snapshot");
        assert.strictEqual(busyEmit.snapshot.paused, true);
        assert.strictEqual(busyEmit.snapshot.pauseReason, "session_busy");
        assert.strictEqual(busyEmit.snapshot.writable, false);
        assert.strictEqual(busyEmit.snapshot.canEnqueue, false);
        assert.strictEqual(busyEmit.snapshot.canResume, false);
        assert.strictEqual(
          busyEmit.snapshot.lastError,
          "Open in another VS Code window",
        );

        // Unlocking pushes a live refreshed `queue_state` with bumped revision
        // and writable flags restored; repeated calls with unchanged state are no-ops.
        const unlockedSession = makeSession(sid, { status: "idle" });
        h.sessions.set(sid, unlockedSession);
        h.emitted.length = 0;
        h.manager.notifySessionStateChanged(unlockedSession);
        assert.strictEqual(h.emitted.length, 1);
        const unlockEmit = h.emitted[0]!;
        assert.ok(unlockEmit.snapshot.revision > busyEmit.snapshot.revision);
        assert.strictEqual(unlockEmit.snapshot.paused, true);
        assert.strictEqual(unlockEmit.snapshot.pauseReason, "session_busy");
        assert.strictEqual(unlockEmit.snapshot.writable, true);
        assert.strictEqual(unlockEmit.snapshot.canEnqueue, true);
        assert.strictEqual(unlockEmit.snapshot.canResume, true);
        h.manager.notifySessionStateChanged(unlockedSession);
        assert.strictEqual(
          h.emitted.length,
          1,
          "unchanged session eligibility must not emit duplicate queue_state",
        );

        // Even after unlock + another manual turn completing, queue MUST stay
        // paused until user explicitly clicks Continue!
        h.manager.handleTurnFinished(sid, {
          nativeId: "fix-busy-lock-pause",
          outcome: "completed",
        });
        await h.manager.waitForIdle();
        assert.strictEqual(h.sent.length, 0);
        const afterUnlockSnap = await h.manager.getSessionQueue(sid);
        assert.strictEqual(afterUnlockSnap.paused, true);
        assert.strictEqual(afterUnlockSnap.pauseReason, "session_busy");
        assert.strictEqual(afterUnlockSnap.canResume, true);

        // Verify `getSessionQueue` also bumps revision on lock/capability transition
        // when polled directly (e.g. manual Refresh / Retry).
        h.sessions.set(sid, lockedSession);
        const lockedRead = await h.manager.getSessionQueue(sid);
        assert.ok(lockedRead.revision > afterUnlockSnap.revision);
        assert.strictEqual(lockedRead.writable, false);
        assert.strictEqual(lockedRead.canResume, false);
        h.sessions.set(sid, unlockedSession);
        const unlockedRead = await h.manager.getSessionQueue(sid);
        assert.ok(unlockedRead.revision > lockedRead.revision);
        assert.strictEqual(unlockedRead.writable, true);
        assert.strictEqual(unlockedRead.canResume, true);
      }

      // 5. Failed automatic pause persistence MUST retain and publish a
      //    fail-closed pause intent across disk refreshes and clean recovery
      //    turns until persisted or explicitly resumed via Continue.
      {
        const sid = "claude:fix-failed-auto-pause";
        const h = createHarness(fixHome, { instanceId: "inst-fix-5" });
        h.sessions.set(sid, makeSession(sid, { status: "running" }));
        h.activeTurns.add(sid);
        await h.manager.arm(23339);
        await h.manager.enqueueMessage(sid, { text: "Do not auto-send" });

        // Simulate a transient lock/store write failure during automatic pause.
        const origUpdate = h.store.update.bind(h.store);
        let failPauseWrite = true;
        h.store.update = async <T>(
          mutator: Parameters<PodiumQueueStore["update"]>[0],
        ): Promise<T> => {
          if (failPauseWrite) {
            failPauseWrite = false;
            throw new QueueStoreError("Simulated transient lock timeout");
          }
          return origUpdate(mutator) as Promise<T>;
        };

        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        h.emitted.length = 0;
        h.manager.handleTurnFinished(sid, {
          nativeId: "fix-failed-auto-pause",
          outcome: "failed",
          reason: "Upstream 500",
        });
        await h.manager.waitForIdle();

        // Pause snapshot must still be published even though disk write failed.
        const failedPauseEmit = h.emitted
          .filter((e) => e.sessionId === sid)
          .at(-1);
        assert.ok(
          failedPauseEmit,
          "must publish fail-closed pause snapshot when store write fails",
        );
        assert.strictEqual(failedPauseEmit.snapshot.paused, true);
        assert.strictEqual(failedPauseEmit.snapshot.pauseReason, "turn_failed");
        assert.strictEqual(failedPauseEmit.snapshot.lastError, "Upstream 500");

        // Verify disk still had unpaused entry before refresh, then refresh via
        // `getSessionQueue` -> must retain paused state AND flush it to disk!
        const diskBeforeRefresh = await h.store.readAll();
        assert.strictEqual(diskBeforeRefresh.sessions[sid]?.paused, false);

        const refreshed = await h.manager.getSessionQueue(sid);
        assert.strictEqual(refreshed.paused, true);
        assert.strictEqual(refreshed.pauseReason, "turn_failed");
        assert.strictEqual(refreshed.canResume, true);
        const diskAfterRefresh = await h.store.readAll();
        assert.strictEqual(diskAfterRefresh.sessions[sid]?.paused, true);
        assert.strictEqual(
          diskAfterRefresh.sessions[sid]?.pauseReason,
          "turn_failed",
        );

        // Also verify a direct clean recovery turn completing BEFORE any
        // `getSessionQueue` refresh (while disk is still unpaused) cannot drain:
        // start a second failed pause on a second item after resuming first.
        await h.manager.resumeQueue(sid);
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          ["Do not auto-send"],
        );

        // Now test: fail pause write, skip getSessionQueue, directly fire a
        // clean turn completion AND tryDrain -> must NOT auto-send!
        h.sent.length = 0;
        h.sessions.get(sid)!.status = "running";
        h.activeTurns.add(sid);
        await h.manager.enqueueMessage(sid, { text: "Still must stay paused" });

        failPauseWrite = true;
        h.activeTurns.delete(sid);
        h.sessions.get(sid)!.status = "idle";
        h.manager.handleTurnFinished(sid, {
          nativeId: "fix-failed-auto-pause",
          outcome: "interrupted",
        });
        await h.manager.waitForIdle();
        assert.strictEqual(
          (await h.store.readAll()).sessions[sid]?.paused,
          false,
          "disk should still be unpaused after simulated write failure",
        );

        // Clean recovery turn completes -> must NOT auto-drain!
        h.manager.handleTurnFinished(sid, {
          nativeId: "fix-failed-auto-pause",
          outcome: "completed",
        });
        await h.manager.waitForIdle();
        assert.strictEqual(
          h.sent.length,
          0,
          "clean turn completion after failed auto-pause must not auto-send",
        );

        // Even an explicit `tryDrain` (e.g. from another trigger) must flush the
        // pending pause intent to disk and refuse to dispatch.
        await h.manager.tryDrain(sid);
        assert.strictEqual(h.sent.length, 0);
        const persistedAfterDrain = await h.store.readAll();
        assert.strictEqual(persistedAfterDrain.sessions[sid]?.paused, true);
        assert.strictEqual(
          persistedAfterDrain.sessions[sid]?.pauseReason,
          "interrupted",
        );

        // Explicit Continue now clears the pause and drains cleanly.
        await h.manager.resumeQueue(sid);
        await h.manager.waitForIdle();
        assert.deepStrictEqual(
          h.sent.map((s) => s.input.text),
          ["Still must stay paused"],
        );
        h.store.update = origUpdate;
      }
    } finally {
      await fs.rm(fixHome, { recursive: true, force: true });
    }
  });

  test("defers Host queue auto-drain while an Agy session has a pending question", async () => {
    const h = createHarness(tmpHome, { instanceId: "inst-agy-q" });
    const sid = "antigravity:agy-q1";
    h.sessions.set(sid, makeSession(sid, { status: "running" }));
    h.activeTurns.add(sid);
    await h.manager.arm(23333);

    await h.manager.enqueueMessage(sid, { text: "Queued follow-up" });

    // Agy ends its turn with ask_question (idle, no pendingInteractions, but hasPendingQuestion = true).
    h.activeTurns.delete(sid);
    h.sessions.get(sid)!.status = "idle";
    h.pendingQuestions.add(sid);

    h.manager.handleTurnFinished(sid, {
      nativeId: "agy-q1",
      outcome: "completed",
    });
    await h.manager.waitForIdle();
    assert.strictEqual(
      h.sent.length,
      0,
      "queued message must not auto-send into a pending Agy question",
    );

    const duringQuestion = await h.manager.getSessionQueue(sid);
    assert.strictEqual(duringQuestion.items.length, 1);
    assert.strictEqual(duringQuestion.canResume, false);

    // Even direct tryDrain refuses to dispatch while the question is pending.
    await h.manager.tryDrain(sid);
    assert.strictEqual(h.sent.length, 0);

    // Enqueueing into an empty queue while a question is pending also stays queued without auto-draining.
    const sid2 = "antigravity:agy-q2";
    h.sessions.set(sid2, makeSession(sid2, { status: "idle" }));
    h.pendingQuestions.add(sid2);
    const enqDuringQ = await h.manager.enqueueMessage(sid2, {
      text: "Wait until answered",
    });
    await h.manager.waitForIdle();
    assert.strictEqual(h.sent.length, 0);
    assert.strictEqual(enqDuringQ.queue.canResume, false);

    // Clearing the pending question (e.g. idle runtime exit) refreshes canResume on notifySessionStateChanged.
    h.pendingQuestions.delete(sid2);
    const emittedBefore = h.emitted.length;
    h.manager.notifySessionStateChanged(h.sessions.get(sid2)!);
    assert.strictEqual(h.emitted.length, emittedBefore + 1);
    assert.strictEqual(h.emitted.at(-1)?.snapshot.canResume, true);

    // Once the user answers the question and that turn completes, the queue drains automatically.
    h.pendingQuestions.delete(sid);
    h.manager.handleTurnFinished(sid, {
      nativeId: "agy-q1",
      outcome: "completed",
    });
    await h.manager.waitForIdle();
    assert.deepStrictEqual(
      h.sent.map((s) => s.input.text),
      ["Queued follow-up"],
    );
  });
});
