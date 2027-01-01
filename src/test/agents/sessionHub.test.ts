import * as assert from "assert";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import { AgentControlError } from "../../agents/types";
import type {
  AgentId,
  AgentInfo,
  SessionDelta,
  SessionStreamEvent,
  UnifiedEvent,
  UnifiedSession,
} from "../../agents/types";

function createFakeDriver(agentId: AgentId = "codex", nativeId = "s1") {
  let startCount = 0;
  let stopCount = 0;
  const watchedSessions = new Set<string>();
  let onSessionCb: ((delta: SessionDelta) => void) | undefined;
  let onEventCb:
    ((nativeId: string, event: SessionStreamEvent) => void) | undefined;
  let onPendingCb: (() => void) | undefined;

  const session: UnifiedSession = {
    id: `${agentId}:${nativeId}`,
    agentId,
    nativeId,
    title: `Test Session (${agentId})`,
    cwd: "/repo",
    source: "cli",
    controlMode: "discovered",
    status: "idle",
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
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:01:00.000Z",
  };

  const events: UnifiedEvent[] = [
    {
      seq: 1,
      ts: "2026-12-09T00:00:01.000Z",
      type: "user_message",
      id: "u1",
      text: "Hello",
    },
    {
      seq: 2,
      ts: "2026-12-09T00:00:02.000Z",
      type: "assistant_text",
      id: "a1",
      text: "World",
    },
  ];

  const driver: AgentDriver = {
    id: agentId,
    async probe(): Promise<AgentInfo> {
      return {
        id: agentId,
        displayName: agentId,
        installed: true,
        storageReadable: true,
        sessionCount: 1,
        capabilities: session.capabilities,
        warnings: [],
      };
    },
    async listSessions() {
      return [session];
    },
    async getSession(id: string) {
      return id === nativeId ? session : undefined;
    },
    async getEvents(id: string, afterSeq = 0) {
      if (id !== nativeId) {
        return [];
      }
      return events.filter((e) => e.seq > afterSeq);
    },
    setOnPendingInteractionsChanged(cb) {
      onPendingCb = cb;
    },
    watchSession(id: string) {
      watchedSessions.add(id);
    },
    unwatchSession(id: string) {
      watchedSessions.delete(id);
    },
    startWatching(onSession, onEvent) {
      startCount++;
      onSessionCb = onSession;
      onEventCb = onEvent;
    },
    stopWatching() {
      stopCount++;
      onSessionCb = undefined;
      onEventCb = undefined;
    },
  };

  return {
    driver,
    get startCount() {
      return startCount;
    },
    get stopCount() {
      return stopCount;
    },
    watchedSessions,
    emitSession(delta: SessionDelta) {
      onSessionCb?.(delta);
    },
    emitEvent(id: string, ev: SessionStreamEvent) {
      onEventCb?.(id, ev);
    },
    notifyPendingChanged() {
      onPendingCb?.();
    },
  };
}

suite("SessionHub Test Suite", () => {
  test("starts driver watchers lazily on first subscriber and stops after idle grace period", async () => {
    const fake = createFakeDriver();
    const hub = new SessionHub([fake.driver], { idleGraceMs: 40 });

    assert.strictEqual(hub.isWatching, false);
    assert.strictEqual(fake.startCount, 0);

    const deltas: SessionDelta[] = [];
    const unsubGlobal = hub.subscribeGlobal((d) => deltas.push(d));
    assert.strictEqual(hub.isWatching, true);
    assert.strictEqual(fake.startCount, 1);

    const received: SessionStreamEvent[] = [];
    const unsubSession = hub.subscribeSession("codex:s1", (e) =>
      received.push(e),
    );
    assert.ok(unsubSession);
    assert.strictEqual(fake.startCount, 1);
    assert.strictEqual(fake.watchedSessions.has("s1"), true);

    fake.emitSession({
      type: "session_upsert",
      sessionId: "codex:s1",
    });
    fake.emitEvent("s1", {
      kind: "event",
      event: {
        seq: 3,
        ts: "2026-12-09T00:00:03.000Z",
        type: "assistant_text",
        id: "a2",
        text: "More",
      },
    });

    assert.strictEqual(deltas.length, 1);
    assert.strictEqual(received.length, 1);

    unsubSession();
    assert.strictEqual(fake.watchedSessions.has("s1"), false);
    // Global subscriber still active, so watcher remains running.
    assert.strictEqual(fake.stopCount, 0);

    unsubGlobal();
    // Still within grace period.
    assert.strictEqual(hub.isWatching, true);

    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(hub.isWatching, false);
    assert.strictEqual(fake.stopCount, 1);
  });

  test("filters events by afterSeq and returns undefined for unknown sessions", async () => {
    const fake = createFakeDriver();
    const hub = new SessionHub([fake.driver]);

    const all = await hub.getEvents("codex:s1", 0);
    assert.strictEqual(all?.length, 2);

    const tail = await hub.getEvents("codex:s1", 1);
    assert.strictEqual(tail?.length, 1);
    assert.strictEqual(tail?.[0].seq, 2);

    assert.strictEqual(await hub.getEvents("codex:missing", 0), undefined);
    assert.strictEqual(await hub.getEvents("invalid-id", 0), undefined);
    assert.strictEqual(
      hub.subscribeSession("invalid-id", () => {}),
      undefined,
    );
  });

  test("routes copilot and antigravity session IDs and wires generic pending-interaction callbacks", async () => {
    const copilot = createFakeDriver("copilot", "cp-1");
    const agy = createFakeDriver("antigravity", "agy-1");
    const hub = new SessionHub([copilot.driver, agy.driver], {
      idleGraceMs: 25,
    });

    const agents = await hub.probeAgents();
    assert.deepStrictEqual(
      agents.map((a) => a.id),
      ["copilot", "antigravity"],
    );

    const cpSession = await hub.getSession("copilot:cp-1");
    const agySession = await hub.getSession("antigravity:agy-1");
    assert.strictEqual(cpSession?.agentId, "copilot");
    assert.strictEqual(agySession?.agentId, "antigravity");

    const filtered = await hub.listSessions({ agentId: "antigravity" });
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].id, "antigravity:agy-1");

    // Calling notifyPendingChanged should not throw even without active watchers.
    copilot.notifyPendingChanged();
    agy.notifyPendingChanged();
  });
});

suite("Idle external replies", () => {
  const request = (
    externalReplyToken: string,
    clientRequestId = "req-000001",
  ) => ({
    mode: "externalReply" as const,
    text: "follow up",
    externalReplyToken,
    clientRequestId,
  });
  test("keeps the same draft context through token expiry without accepting a stale token", async () => {
    let clock = 1_000,
      state = "writer-A:turn-1",
      sends = 0;
    const { driver } = createFakeDriver();
    driver.externalReplyState = async () => state;
    driver.sendExternalReply = async () => {
      sends++;
      return "received";
    };
    const hub = new SessionHub([driver], { now: () => clock });
    const id = "codex:s1";
    try {
      const original = (await hub.getSessionDetail(id))!;
      assert.match(original.externalReplyContext!, /^[0-9a-f]{64}$/);
      assert.strictEqual(
        (await hub.getSession(id))?.externalReplyContext,
        undefined,
      );
      clock += 121_000;
      const renewed = (await hub.getSessionDetail(id))!;
      assert.notStrictEqual(
        renewed.externalReplyToken,
        original.externalReplyToken,
      );
      assert.strictEqual(
        renewed.externalReplyContext,
        original.externalReplyContext,
      );
      await assert.rejects(
        hub.sendMessage(id, request(original.externalReplyToken!)),
        { code: "session_busy" },
      );
      await assert.rejects(
        hub.sendMessage(id, request(renewed.externalReplyContext!)),
        { code: "session_busy" },
      );
      assert.strictEqual(sends, 0);
      await hub.sendMessage(id, request(renewed.externalReplyToken!));
      assert.strictEqual(sends, 1);
      state = "writer-A:turn-2";
      const next = await hub.getSessionDetail(id);
      assert.ok(next?.externalReplyContext);
      assert.notStrictEqual(
        next.externalReplyContext,
        renewed.externalReplyContext,
      );
      state = "writer-B:turn-2";
      const changed = await hub.getSessionDetail(id);
      assert.ok(changed?.externalReplyContext);
      assert.notStrictEqual(
        changed.externalReplyContext,
        next.externalReplyContext,
      );
    } finally {
      hub.dispose();
    }
  });
  test("one admission for concurrent tabs and idempotent retries, including after the next turn", async () => {
    const { driver } = createFakeDriver();
    let state = "idle-1",
      calls = 0;
    driver.externalReplyState = async () => state;
    driver.sendExternalReply = async (id, expected, text) => {
      assert.equal(id, "s1");
      assert.equal(expected, state);
      assert.equal(text, "follow up");
      calls++;
      return "native";
    };
    const hub = new SessionHub([driver]);
    const id = "codex:s1";
    try {
      const a = await hub.getSessionDetail(id);
      const b = await hub.getSessionDetail(id);
      assert.ok(a?.externalReplyToken);
      assert.equal(a.capabilities.replyToExternalSession, true);
      assert.equal(b?.externalReplyToken, a.externalReplyToken);
      assert.equal((await hub.getSession(id))?.externalReplyToken, undefined);
      const payload = request(a.externalReplyToken);
      const first = hub.sendMessage(id, payload);
      const duplicate = hub.sendMessage(id, payload);
      await assert.rejects(
        hub.sendMessage(id, request(a.externalReplyToken, "req-000002")),
        { code: "session_busy" },
      );
      assert.deepEqual(await first, {
        action: "submitted",
        receiptId: "native",
      });
      assert.deepEqual(await duplicate, await first);
      assert.equal(
        (await hub.getSessionDetail(id))?.externalReplyToken,
        undefined,
      );
      await assert.rejects(
        hub.sendMessage(id, { ...payload, text: "conflict" }),
        { code: "idempotency_conflict" },
      );
      state = "idle-2";
      const next = await hub.getSessionDetail(id);
      assert.ok(next?.externalReplyToken);
      assert.notEqual(next.externalReplyToken, a.externalReplyToken);
      assert.deepEqual(await hub.sendMessage(id, payload), await first);
      assert.equal(calls, 1);
      await assert.rejects(
        hub.sendMessage(id, request(a.externalReplyToken, "req-000003")),
        { code: "session_busy" },
      );
      await hub.sendMessage(id, request(next.externalReplyToken, "req-000003"));
      assert.equal(calls, 2);
    } finally {
      hub.dispose();
    }
  });
  test("retains the submitted context through the hold and releases it when the writer disappears", async () => {
    const { driver } = createFakeDriver();
    let clock = 0;
    const hub = new SessionHub([driver], { now: () => clock });
    driver.externalReplyState = async () => "writer-a";
    driver.sendExternalReply = async () => "receipt";
    try {
      const id = "codex:s1";
      const initial = (await hub.getSessionDetail(id))!;
      await hub.sendMessage(id, request(initial.externalReplyToken!));
      driver.externalReplyState = async () => undefined;
      const held = await hub.getSessionDetail(id);
      assert.strictEqual(
        held?.externalReplyContext,
        initial.externalReplyContext,
      );
      assert.strictEqual(held?.externalReplyToken, undefined);
      clock = 31000;
      driver.externalReplyState = async () => "writer-a";
      assert.strictEqual(
        (await hub.getSessionDetail(id))?.externalReplyContext,
        initial.externalReplyContext,
      );
      driver.externalReplyState = async () => undefined;
      assert.strictEqual(
        (await hub.getSessionDetail(id))?.externalReplyContext,
        undefined,
      );
    } finally {
      hub.dispose();
    }
  });

  test("a detail racing another tab's send keeps the hold marker without a second offer", async () => {
    const { driver } = createFakeDriver();
    const hub = new SessionHub([driver]);
    let release!: (state: string) => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    driver.externalReplyState = async () =>
      new Promise<string>((resolve) => {
        release = resolve;
        start();
      });
    driver.sendExternalReply = async () => "accepted";
    try {
      const id = "codex:s1";
      const pending = hub.getSessionDetail(id);
      await started;
      driver.externalReplyState = async () => "same";
      const first = (await hub.getSessionDetail(id))!;
      await hub.sendMessage(id, request(first.externalReplyToken!));
      release("same");
      const late = await pending;
      assert.strictEqual(
        late?.externalReplyContext,
        first.externalReplyContext,
      );
      assert.strictEqual(late?.externalReplyToken, undefined);
    } finally {
      hub.dispose();
    }
  });

  test("a lost receipt never replays. Expiry requires fresh evidence and invalidates the old token", async () => {
    const { driver } = createFakeDriver();
    let clock = 0,
      calls = 0;
    const id = "codex:s1";
    const hub = new SessionHub([driver], { now: () => clock });
    driver.externalReplyState = async () => "first";
    driver.sendExternalReply = async () => {
      calls++;
      throw new Error("transport closed");
    };
    try {
      const token = (await hub.getSessionDetail(id))!.externalReplyToken!;
      for (let i = 0; i < 2; i++) {
        await assert.rejects(hub.sendMessage(id, request(token)), {
          code: "delivery_unconfirmed",
        });
      }
      assert.equal(calls, 1);
      clock += 31000;
      assert.equal(
        (await hub.getSessionDetail(id))?.externalReplyToken,
        undefined,
      );
      driver.externalReplyState = async () => "new-turn";
      assert.ok((await hub.getSessionDetail(id))?.externalReplyToken);
      clock += 130000;
      driver.externalReplyState = async () => undefined;
      assert.equal(
        (await hub.getSessionDetail(id))?.externalReplyToken,
        undefined,
      );
      await assert.rejects(hub.sendMessage(id, request(token)), {
        code: "session_busy",
      });
      assert.equal(calls, 1);
    } finally {
      hub.dispose();
    }
  });
  test("checks pending and refused attempts without a second dispatch", async () => {
    const { driver } = createFakeDriver();
    const hub = new SessionHub([driver]);
    const id = "codex:s1";
    driver.externalReplyState = async () => "writer";
    let reject!: (e: Error) => void;
    let count = 0;
    driver.sendExternalReply = () => {
      count++;
      return new Promise<string>((_, fail) => {
        reject = fail;
      });
    };
    try {
      const input = request(
        (await hub.getSessionDetail(id))!.externalReplyToken!,
      );
      const first = hub.sendMessage(id, input);
      assert.equal(await hub.getExternalReplyStatus(id, input), "pending");
      reject(new AgentControlError("session_busy", "Busy"));
      await assert.rejects(first, { code: "session_busy" });
      assert.equal(await hub.getExternalReplyStatus(id, input), "rejected");
      assert.equal(count, 1);
    } finally {
      hub.dispose();
    }
  });
  test("capacity pressure cannot reopen a consumed idle turn", async () => {
    const { driver } = createFakeDriver();
    const base = (await driver.getSession("s1"))!;
    driver.getSession = async (nativeId) => ({
      ...base,
      id: "codex:" + nativeId,
      nativeId,
    });
    driver.externalReplyState = async () => "idle";
    driver.sendExternalReply = async () => "receipt";
    let clock = 0;
    const hub = new SessionHub([driver], { now: () => clock });
    try {
      const first = (await hub.getSessionDetail(base.id))!;
      await hub.sendMessage(base.id, request(first.externalReplyToken!));
      clock += 31_000;
      for (let i = 0; i < 512; i++) {
        await hub.getSessionDetail("codex:other-" + i);
      }
      clock += 130_000;
      assert.ok((await hub.getSessionDetail("codex:next"))?.externalReplyToken);
      assert.equal(
        (await hub.getSessionDetail(base.id))?.externalReplyToken,
        undefined,
      );
    } finally {
      hub.dispose();
    }
  });
  test("never offers replies for managed, waiting or running sessions", async () => {
    const { driver } = createFakeDriver();
    const sample = (await driver.getSession("s1"))!;
    driver.externalReplyState = async () => "state";
    driver.sendExternalReply = async () => "receipt";
    const hub = new SessionHub([driver]);
    try {
      for (const status of [
        "running",
        "waiting_approval",
        "waiting_question",
        "error",
        "idle",
      ] as const) {
        driver.getSession = async () => ({
          ...sample,
          status,
          controlMode: status === "idle" ? "managed" : "discovered",
        });
        assert.equal(
          (await hub.getSessionDetail(sample.id))?.externalReplyToken,
          undefined,
        );
      }
    } finally {
      hub.dispose();
    }
  });

  test("deleteSession serializes against concurrent deletes/mutations/external replies, suppresses mid-delete deltas, recovers post-teardown, and emits deleted: true once", async () => {
    const { driver, emitSession } = createFakeDriver("codex", "s1");
    let present = true;
    let getSessionCalls = 0;
    const baseSession = (await driver.getSession("s1"))!;
    baseSession.capabilities.deleteSession = true;

    driver.getSession = async (id: string) => {
      getSessionCalls += 1;
      return id === "s1" && present ? { ...baseSession } : undefined;
    };

    let releaseFirstDelete!: () => void;
    let failFirstDelete!: (err: unknown) => void;
    let deleteStarted!: () => void;
    const waitDeleteStart = () =>
      new Promise<void>((r) => {
        deleteStarted = r;
      });
    let deleteMode: "hold" | "succeed" | "pre_teardown_err" = "hold";

    driver.deleteSession = async (nativeId: string) => {
      assert.strictEqual(nativeId, "s1");
      if (deleteMode === "succeed") {
        present = false;
        return;
      }
      if (deleteMode === "pre_teardown_err") {
        emitSession({
          type: "session_upsert",
          sessionId: "codex:s1",
          session: { ...baseSession, title: "Buffered During Pre-Teardown" },
        });
        throw new AgentControlError("session_busy", "Locked before teardown");
      }
      deleteStarted();
      return new Promise<void>((resolve, reject) => {
        releaseFirstDelete = resolve;
        failFirstDelete = reject;
      });
    };

    const hub = new SessionHub([driver]);
    const deltas: SessionDelta[] = [];
    const unsub = hub.subscribeGlobal((d) => deltas.push(d));
    try {
      // 1. Pre-teardown AgentControlError skips getSession recovery and replays buffered delta.
      deleteMode = "pre_teardown_err";
      const callsBeforePre = getSessionCalls;
      await assert.rejects(() => hub.deleteSession("codex:s1"), {
        code: "session_busy",
      });
      // Only the single preflight subagent-guard lookup ran; no post-error recovery getSession ran.
      assert.strictEqual(getSessionCalls, callsBeforePre + 1);
      assert.strictEqual(deltas.length, 1);
      assert.strictEqual(deltas[0].type, "session_upsert");
      if (deltas[0].type === "session_upsert") {
        assert.strictEqual(
          deltas[0].session?.title,
          "Buffered During Pre-Teardown",
        );
      }
      deltas.length = 0;

      // 2. Concurrent second delete rejects without clearing first guard; post-teardown error runs getSession recovery.
      deleteMode = "hold";
      const started = waitDeleteStart();
      const first = hub.deleteSession("codex:s1");
      await started;

      // Suppress deltas during active delete.
      emitSession({
        type: "session_upsert",
        sessionId: "codex:s1",
        session: { ...baseSession, title: "Should Be Suppressed" },
      });
      assert.strictEqual(deltas.length, 0);

      // Second concurrent delete rejected with 409 session_busy and must NOT clear first guard.
      await assert.rejects(() => hub.deleteSession("codex:s1"), {
        code: "session_busy",
      });
      // Concurrent sendMessage is also rejected while delete is in flight.
      await assert.rejects(() => hub.sendMessage("codex:s1", { text: "hi" }), {
        code: "session_busy",
      });

      // Fail first delete with runtimeReleased: true -> best-effort getSession recovery fires.
      const callsBeforePost = getSessionCalls;
      failFirstDelete(
        new AgentControlError("session_busy", "Post teardown busy", {
          runtimeReleased: true,
        }),
      );
      await assert.rejects(first, { code: "session_busy" });
      assert.ok(getSessionCalls > callsBeforePost);
      assert.strictEqual(deltas.length, 1);
      assert.strictEqual(deltas[0].type, "session_upsert");
      deltas.length = 0;

      // 3. ExternalReply detail sets deleteSession: false.
      driver.externalReplyState = async () => "ext-writer";
      driver.sendExternalReply = async () => "rcpt-1";
      const detail = await hub.getSessionDetail("codex:s1");
      assert.strictEqual(detail?.capabilities.replyToExternalSession, true);
      assert.strictEqual(detail?.capabilities.deleteSession, false);
      driver.externalReplyState = undefined;
      driver.sendExternalReply = undefined;

      // 4. Successful delete emits single session_removed with deleted: true and no reason.
      deleteMode = "succeed";
      await hub.deleteSession("codex:s1");
      assert.strictEqual(deltas.length, 1);
      assert.deepStrictEqual(deltas[0], {
        type: "session_removed",
        sessionId: "codex:s1",
        deleted: true,
      });
      assert.strictEqual("reason" in deltas[0], false);
    } finally {
      unsub();
      hub.dispose();
    }
  });

  test("native queue idempotency caches only item (not full queue snapshot) and proactively evicts entries on TTL", async () => {
    const { driver } = createFakeDriver();
    let enqueueCalls = 0;
    let getQueueCalls = 0;
    let revision = 1;
    const item = {
      id: "cx-1",
      text: "Hello native queue",
      status: "queued" as const,
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T00:00:00.000Z",
      editable: true,
    };
    const makeSnapshot = (rev: number) => ({
      sessionId: "codex:s1",
      backend: "native" as const,
      generation: "gen-1",
      revision: rev,
      items: [item],
      paused: false,
      canResume: true,
      writable: true,
      canEnqueue: true,
    });
    driver.enqueueSessionMessage = async () => {
      enqueueCalls += 1;
      return { item, queue: makeSnapshot(revision) };
    };
    driver.getSessionQueue = async () => {
      getQueueCalls += 1;
      return makeSnapshot(revision);
    };

    const hub = new SessionHub([driver], { createIdempotencyTtlMs: 50 });
    try {
      const first = await hub.enqueueSessionMessage("codex:s1", {
        text: "Hello native queue",
        clientRequestId: "req-native-ttl-1",
      });
      assert.strictEqual(enqueueCalls, 1);
      assert.strictEqual(first.queue.revision, 1);

      // Internal cache entry must retain only `item`, never a full `queue` snapshot.
      const cache = (
        hub as unknown as {
          nativeQueueIdempotency: Map<string, Record<string, unknown>>;
        }
      ).nativeQueueIdempotency;
      assert.strictEqual(cache.size, 1);
      const cachedEntry = cache.get("codex:s1:req-native-ttl-1");
      assert.ok(cachedEntry);
      assert.strictEqual("result" in cachedEntry, false);
      assert.strictEqual("queue" in cachedEntry, false);
      assert.deepStrictEqual(cachedEntry.item, item);

      // Replay within TTL fetches a fresh snapshot via `driver.getSessionQueue`.
      revision = 2;
      const replay = await hub.enqueueSessionMessage("codex:s1", {
        text: "Hello native queue",
        clientRequestId: "req-native-ttl-1",
      });
      assert.strictEqual(enqueueCalls, 1);
      assert.strictEqual(getQueueCalls, 1);
      assert.strictEqual(replay.deduplicated, true);
      assert.deepStrictEqual(replay.item, item);
      assert.strictEqual(replay.queue.revision, 2);

      // Without any further enqueue calls, the TTL timer proactively evicts the entry.
      await new Promise((r) => setTimeout(r, 90));
      assert.strictEqual(
        cache.size,
        0,
        "expired nativeQueueIdempotency entry must be evicted proactively without waiting for another enqueue",
      );
    } finally {
      hub.dispose();
    }
  });

  test("SessionHub waits for in-flight config PATCHes before and after requireSessionDriver for sendMessage, enqueueSessionMessage, and resumeSessionQueue", async () => {
    const { driver } = createFakeDriver();
    const lookupGate: { release?: () => void } = {};
    const releaseLookup = () => {
      const fn = lookupGate.release;
      lookupGate.release = undefined;
      fn?.();
    };
    const configGate: { release?: () => void } = {};
    const releaseConfig = () => {
      const fn = configGate.release;
      configGate.release = undefined;
      fn?.();
    };
    let holdNextLookup = false;
    let holdNextConfig = false;
    let failNextConfig = false;
    const events: string[] = [];

    const origGetSession = driver.getSession.bind(driver);
    driver.getSession = async (nativeId: string) => {
      if (holdNextLookup) {
        holdNextLookup = false;
        await new Promise<void>((resolve) => {
          lookupGate.release = resolve;
        });
      }
      return origGetSession(nativeId);
    };
    driver.updateSessionConfig = async (nativeId, patch) => {
      events.push("config:start");
      if (holdNextConfig) {
        holdNextConfig = false;
        await new Promise<void>((resolve) => {
          configGate.release = resolve;
        });
      }
      if (failNextConfig) {
        failNextConfig = false;
        events.push("config:fail");
        throw new AgentControlError(
          "unsupported",
          "permission downgrade failed",
        );
      }
      events.push("config:done");
      const existing = await origGetSession(nativeId);
      return {
        ...existing!,
        config: { ...existing?.config, ...patch },
      };
    };
    const makeQueueSnapshot = (items: Array<{ id: string; text: string }>) => ({
      sessionId: "codex:s1",
      backend: "native" as const,
      generation: "gen-1",
      revision: 1,
      items: items.map((it) => ({
        ...it,
        status: "queued" as const,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        editable: true,
      })),
      paused: false,
      canResume: true,
      writable: true,
      canEnqueue: true,
    });
    driver.enqueueSessionMessage = async (_nativeId, input) => {
      events.push("enqueue");
      const queue = makeQueueSnapshot([{ id: "q1", text: input.text }]);
      return { item: queue.items[0], queue };
    };
    driver.resumeSessionQueue = async () => {
      events.push("resume");
      return makeQueueSnapshot([]);
    };
    driver.sendMessage = async () => {
      events.push("send");
      return { action: "started" as const };
    };

    const hub = new SessionHub([driver]);
    try {
      // 1. enqueueSessionMessage waits for a PATCH that started during requireSessionDriver
      //    and fails closed if that in-flight PATCH rejects.
      holdNextLookup = true;
      holdNextConfig = true;
      failNextConfig = true;
      const enqueuePromise = hub.enqueueSessionMessage("codex:s1", {
        text: "Queued behind in-flight failing downgrade",
      });
      await new Promise((r) => setTimeout(r, 10));
      const patch1 = hub.updateSessionConfig("codex:s1", {
        permissionMode: "read-only",
      });
      await new Promise((r) => setTimeout(r, 10));
      releaseLookup();
      await new Promise((r) => setTimeout(r, 10));
      releaseConfig();
      await assert.rejects(
        patch1,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      await assert.rejects(
        enqueuePromise,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.deepStrictEqual(events, ["config:start", "config:fail"]);

      // 2. resumeSessionQueue waits for an in-flight PATCH started during lookup
      //    and proceeds only after the PATCH finishes.
      events.length = 0;
      holdNextLookup = true;
      holdNextConfig = true;
      const resumePromise = hub.resumeSessionQueue("codex:s1");
      await new Promise((r) => setTimeout(r, 10));
      const patch2 = hub.updateSessionConfig("codex:s1", {
        permissionMode: "read-only",
      });
      await new Promise((r) => setTimeout(r, 10));
      releaseLookup();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(events, ["config:start"]);
      releaseConfig();
      await Promise.all([patch2, resumePromise]);
      assert.deepStrictEqual(events, ["config:start", "config:done", "resume"]);

      // 3. sendMessage waits for an already in-flight PATCH (pre-lookup barrier)
      //    and succeeds once the PATCH completes.
      events.length = 0;
      holdNextConfig = true;
      const patch3 = hub.updateSessionConfig("codex:s1", { effort: "low" });
      await new Promise((r) => setTimeout(r, 10));
      const sendPromise = hub.sendMessage("codex:s1", {
        text: "Send after in-flight PATCH",
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepStrictEqual(events, ["config:start"]);
      releaseConfig();
      await Promise.all([patch3, sendPromise]);
      assert.deepStrictEqual(events, ["config:start", "config:done", "send"]);
    } finally {
      releaseLookup();
      releaseConfig();
      hub.dispose();
    }
  });
});
