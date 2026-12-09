import * as assert from "assert";

import type { AgentDriver } from "../../agents/driver";
import { SessionHub } from "../../agents/sessionHub";
import type {
  AgentInfo,
  SessionDelta,
  SessionStreamEvent,
  UnifiedEvent,
  UnifiedSession,
} from "../../agents/types";

function createFakeDriver() {
  let startCount = 0;
  let stopCount = 0;
  const watchedSessions = new Set<string>();
  let onSessionCb: ((delta: SessionDelta) => void) | undefined;
  let onEventCb:
    ((nativeId: string, event: SessionStreamEvent) => void) | undefined;

  const session: UnifiedSession = {
    id: "codex:s1",
    agentId: "codex",
    nativeId: "s1",
    title: "Test Session",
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
    id: "codex",
    async probe(): Promise<AgentInfo> {
      return {
        id: "codex",
        displayName: "Codex",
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
    async getSession(nativeId: string) {
      return nativeId === "s1" ? session : undefined;
    },
    async getEvents(nativeId: string, afterSeq = 0) {
      if (nativeId !== "s1") {
        return [];
      }
      return events.filter((e) => e.seq > afterSeq);
    },
    watchSession(nativeId: string) {
      watchedSessions.add(nativeId);
    },
    unwatchSession(nativeId: string) {
      watchedSessions.delete(nativeId);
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
    emitEvent(nativeId: string, ev: SessionStreamEvent) {
      onEventCb?.(nativeId, ev);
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
});
