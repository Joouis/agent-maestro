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
});
