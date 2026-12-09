import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  CodexAppServerClient,
  type CodexAppServerClientOptions,
  type CodexRpcTransport,
} from "../../agents/drivers/codexAppServerClient";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import {
  AgentControlError,
  type SessionDelta,
  type SessionStreamEvent,
} from "../../agents/types";

interface RpcCallRecord {
  method: string;
  params: unknown;
}

type RpcHandler = (
  method: string,
  params: unknown,
  transport: ScriptedTransport,
) =>
  { result?: unknown; error?: { code: number; message: string } } | undefined;

class ScriptedTransport implements CodexRpcTransport {
  readonly calls: RpcCallRecord[] = [];
  readonly serverResponses: Array<{
    id: string | number;
    result?: unknown;
    error?: { code: number; message: string };
  }> = [];
  closed = false;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly handler: RpcHandler;

  constructor(handler: RpcHandler) {
    this.handler = handler;
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (typeof msg.method === "string") {
      this.calls.push({ method: msg.method, params: msg.params });
      if (msg.id !== undefined) {
        const response =
          msg.method === "initialize"
            ? { result: { userAgent: "codex/0.172.0" } }
            : this.handler(msg.method, msg.params, this);
        if (response) {
          queueMicrotask(() => {
            if (!this.closed) {
              this.lineHandler?.(JSON.stringify({ id: msg.id, ...response }));
            }
          });
        }
      }
      return;
    }

    // Response from client to a server-initiated request.
    if (typeof msg.id === "number" || typeof msg.id === "string") {
      this.serverResponses.push({
        id: msg.id,
        ...(msg.result !== undefined ? { result: msg.result } : {}),
        ...(msg.error !== undefined
          ? { error: msg.error as { code: number; message: string } }
          : {}),
      });
    }
  }

  close(): void {
    this.closed = true;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }

  emitNotification(method: string, params?: unknown): void {
    this.lineHandler?.(JSON.stringify({ method, params }));
  }

  emitServerRequest(
    id: string | number,
    method: string,
    params?: unknown,
  ): void {
    this.lineHandler?.(JSON.stringify({ id, method, params }));
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

async function writeRollout(
  codexHome: string,
  nativeId: string,
  title = "Demo thread",
): Promise<string> {
  const filePath = path.join(
    codexHome,
    "sessions",
    "2026",
    "12",
    "09",
    `rollout-2026-12-09T12-00-00-${nativeId}.jsonl`,
  );
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const records = [
    {
      timestamp: "2026-12-09T12:00:00.000Z",
      type: "session_meta",
      payload: {
        id: nativeId,
        timestamp: "2026-12-09T12:00:00.000Z",
        cwd: "/workspace/demo",
        source: "cli",
      },
    },
    {
      timestamp: "2026-12-09T12:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "UserMessage",
          id: "u1",
          content: [{ type: "text", text: title }],
        },
      },
    },
    {
      timestamp: "2026-12-09T12:00:02.000Z",
      type: "event_msg",
      payload: { type: "task_complete" },
    },
  ];
  await fs.writeFile(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  return filePath;
}

suite("CodexDriver Interactive Control Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-codex-ctrl-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("viewing sessions never spawns app-server; first write uses managed mode with excludeTurns and no policy override", async () => {
    const threadId = "00000000-0000-4000-8000-000000000101";
    await writeRollout(tmpDir, threadId, "Lazy spawn test");

    const spawned: Array<{
      mode: "daemon" | "managed";
      transport: ScriptedTransport;
    }> = [];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts: CodexAppServerClientOptions) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_1" } } };
          }
          return { result: {} };
        });
        spawned.push({ mode: opts.mode, transport });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      const list = await driver.listSessions(20);
      assert.strictEqual(list.length, 1);
      assert.strictEqual(list[0].controlMode, "discovered");
      assert.strictEqual(list[0].capabilities.sendMessage, true);
      await driver.getEvents(threadId, 0);
      assert.strictEqual(
        spawned.length,
        0,
        "read-only viewing must never spawn app-server",
      );

      const res = await driver.sendMessage(threadId, { text: "Continue" });
      assert.deepStrictEqual(res, { action: "started", turnId: "turn_1" });
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].mode, "managed");

      const resumeCall = spawned[0].transport.calls.find(
        (c) => c.method === "thread/resume",
      );
      assert.deepStrictEqual(resumeCall?.params, {
        threadId,
        excludeTurns: true,
      });

      const session = await driver.getSession(threadId);
      assert.strictEqual(session?.controlMode, "managed");
      assert.strictEqual(session?.status, "running");
    } finally {
      driver.dispose();
    }
  });

  test("daemon attached mode is ONLY used when thread is already in thread/loaded/list, and backfills activeTurnId", async () => {
    const loadedId = "00000000-0000-4000-8000-000000000201";
    const unloadedId = "00000000-0000-4000-8000-000000000202";
    await writeRollout(tmpDir, loadedId, "Loaded in daemon");
    await writeRollout(tmpDir, unloadedId, "Idle on disk");

    const spawned: Array<{
      mode: "daemon" | "managed";
      transport: ScriptedTransport;
    }> = [];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => true,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          if (method === "thread/loaded/list") {
            return { result: { data: [loadedId] } };
          }
          if (method === "thread/resume") {
            const p = params as { threadId: string };
            if (p.threadId === loadedId) {
              return { result: { thread: { status: { type: "active" } } } };
            }
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "thread/turns/list") {
            return {
              result: {
                data: [{ id: "turn_in_flight", status: "inProgress" }],
              },
            };
          }
          if (method === "turn/steer") {
            return { result: { turnId: "turn_in_flight" } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_new" } } };
          }
          return { result: {} };
        });
        spawned.push({ mode: opts.mode, transport });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // Loaded thread attaches to daemon, backfills activeTurnId, and steers the running turn.
      const resLoaded = await driver.sendMessage(loadedId, {
        text: "Adjust approach",
      });
      assert.deepStrictEqual(resLoaded, {
        action: "steered",
        turnId: "turn_in_flight",
      });
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].mode, "daemon");
      assert.strictEqual(
        (await driver.getSession(loadedId))?.controlMode,
        "attached",
      );

      // Unloaded thread MUST NOT resume inside the persistent daemon; it spawns managed child.
      const resUnloaded = await driver.sendMessage(unloadedId, {
        text: "Start fresh turn",
      });
      assert.deepStrictEqual(resUnloaded, {
        action: "started",
        turnId: "turn_new",
      });
      assert.strictEqual(spawned.length, 2);
      assert.strictEqual(spawned[1].mode, "managed");
      const daemonResumes = spawned[0].transport.calls.filter(
        (c) => c.method === "thread/resume",
      );
      assert.strictEqual(daemonResumes.length, 1);
      assert.strictEqual(
        (daemonResumes[0].params as { threadId: string }).threadId,
        loadedId,
      );
    } finally {
      driver.dispose();
    }
  });

  test("retries thread/resume without excludeTurns ONLY on -32602, never on active-writer lock", async () => {
    const legacyId = "00000000-0000-4000-8000-000000000301";
    const busyId = "00000000-0000-4000-8000-000000000302";
    await writeRollout(tmpDir, legacyId, "Legacy CLI");
    await writeRollout(tmpDir, busyId, "Busy thread");

    const transports: ScriptedTransport[] = [];
    let busyLocked = true;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          if (method === "thread/resume") {
            const p = params as { threadId: string; excludeTurns?: boolean };
            if (p.threadId === legacyId && p.excludeTurns) {
              return {
                error: {
                  code: -32602,
                  message: "unknown field `excludeTurns`",
                },
              };
            }
            if (p.threadId === busyId && busyLocked) {
              return {
                error: {
                  code: -32600,
                  message: `thread ${busyId} already has an active writer`,
                },
              };
            }
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_ok" } } };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // Case 1: -32602 triggers one retry without excludeTurns.
      const ok = await driver.sendMessage(legacyId, { text: "Hello" });
      assert.strictEqual(ok.action, "started");
      const legacyResumes = transports[0].calls.filter(
        (c) => c.method === "thread/resume",
      );
      assert.strictEqual(legacyResumes.length, 2);
      assert.deepStrictEqual(legacyResumes[0].params, {
        threadId: legacyId,
        excludeTurns: true,
      });
      assert.deepStrictEqual(legacyResumes[1].params, { threadId: legacyId });

      // Case 2: active writer (-32600) must NOT retry, sets lockState=busy, closes managed child.
      const deltas: SessionDelta[] = [];
      driver.startWatching(
        (d) => deltas.push(d),
        () => undefined,
      );

      await assert.rejects(
        driver.sendMessage(busyId, { text: "Try write" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );

      const busyResumes = transports[1].calls.filter(
        (c) => c.method === "thread/resume",
      );
      assert.strictEqual(busyResumes.length, 1);
      assert.strictEqual(transports[1].closed, true);

      const busySession = await driver.getSession(busyId);
      assert.strictEqual(busySession?.lockState, "busy");
      assert.strictEqual(busySession?.capabilities.sendMessage, false);

      // Case 3: Retry after external lock clears succeeds without short-circuiting on lockState.
      busyLocked = false;
      const recovered = await driver.sendMessage(busyId, { text: "Retry now" });
      assert.strictEqual(recovered.action, "started");
      const recoveredSession = await driver.getSession(busyId);
      assert.strictEqual(recoveredSession?.lockState, undefined);
      assert.strictEqual(recoveredSession?.controlMode, "managed");
    } finally {
      driver.dispose();
    }
  });

  test("handles steer fallback, turn/interrupt, approval cards (with cached file paths), user input, unsupported requests, and stopWatching isolation", async () => {
    const threadA = "00000000-0000-4000-8000-000000000401";
    const threadB = "00000000-0000-4000-8000-000000000402";
    await writeRollout(tmpDir, threadA, "Thread A");
    await writeRollout(tmpDir, threadB, "Thread B");

    const transportsByThread: ScriptedTransport[] = [];
    let failSteerOnce = true;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_a1" } } };
          }
          if (method === "turn/steer") {
            if (failSteerOnce) {
              failSteerOnce = false;
              return {
                error: { code: -32600, message: "no active turn to steer" },
              };
            }
            return { result: { turnId: "turn_a1" } };
          }
          if (method === "turn/interrupt") {
            return { result: {} };
          }
          return { result: {} };
        });
        transportsByThread.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    const streamEvents: Array<{ nativeId: string; ev: SessionStreamEvent }> =
      [];
    driver.startWatching(
      () => undefined,
      (nativeId, ev) => streamEvents.push({ nativeId, ev }),
    );

    try {
      await driver.sendMessage(threadA, { text: "First" });
      await driver.sendMessage(threadB, { text: "Second" });
      const transportA = transportsByThread[0];
      const transportB = transportsByThread[1];

      // Auto mode falls back to turn/start if steer reports turn ended.
      const fallbackRes = await driver.sendMessage(threadA, {
        text: "Follow up",
        mode: "auto",
      });
      assert.strictEqual(fallbackRes.action, "started");

      // Cache fileChange paths before fileChange approval request arrives.
      transportA.emitNotification("item/started", {
        threadId: threadA,
        item: {
          type: "fileChange",
          id: "fc_1",
          changes: [{ path: "src/app.ts" }, { path: "src/utils.ts" }],
        },
      });
      transportA.emitServerRequest(7, "item/fileChange/requestApproval", {
        threadId: threadA,
        turnId: "turn_a1",
        itemId: "fc_1",
        reason: "Apply edit",
      });

      // Same rpcId=7 on threadB must produce a distinct requestId.
      transportB.emitServerRequest(7, "item/commandExecution/requestApproval", {
        threadId: threadB,
        turnId: "turn_b1",
        command: "rm -rf /tmp/demo",
        cwd: "/workspace/demo",
        kind: "humanCommand",
      });

      const pendingA = driver.getPendingInteractions(threadA);
      const pendingB = driver.getPendingInteractions(threadB);
      assert.strictEqual(pendingA.length, 1);
      assert.strictEqual(pendingB.length, 1);
      assert.notStrictEqual(pendingA[0].requestId, pendingB[0].requestId);
      assert.strictEqual(pendingA[0].detail, "src/app.ts\nsrc/utils.ts");
      assert.deepStrictEqual(pendingB[0].actions, [
        "accept",
        "decline",
        "cancel",
      ]);

      // Session status projects waiting_approval while interaction is pending.
      assert.strictEqual(
        (await driver.getSession(threadA))?.status,
        "waiting_approval",
      );

      // stopWatching MUST NOT close managed runtimes or drop pending interactions.
      driver.stopWatching();
      assert.strictEqual(transportA.closed, false);
      assert.strictEqual(driver.getPendingInteractions(threadA).length, 1);

      // Re-attach watcher and respond to approval with accept_session -> acceptForSession.
      driver.startWatching(
        () => undefined,
        (nativeId, ev) => streamEvents.push({ nativeId, ev }),
      );
      await driver.respondInteraction(threadA, pendingA[0].requestId, {
        kind: "approval",
        decision: "accept_session",
      });
      assert.strictEqual(driver.getPendingInteractions(threadA).length, 0);
      assert.deepStrictEqual(transportA.serverResponses[0], {
        id: 7,
        result: { decision: "acceptForSession" },
      });

      // User input question request & reply.
      transportA.emitServerRequest(8, "item/tool/requestUserInput", {
        threadId: threadA,
        turnId: "turn_a1",
        questions: [
          {
            id: "q1",
            header: "Database",
            question: "Pick engine",
            options: [{ label: "SQLite" }, { label: "Postgres" }],
          },
        ],
      });
      const userInputPending = driver.getPendingInteractions(threadA);
      assert.strictEqual(userInputPending.length, 1);
      assert.strictEqual(
        (await driver.getSession(threadA))?.status,
        "waiting_question",
      );
      await driver.respondInteraction(threadA, userInputPending[0].requestId, {
        kind: "user_input",
        answers: { q1: ["SQLite"] },
      });
      assert.deepStrictEqual(transportA.serverResponses[1], {
        id: 8,
        result: { answers: { q1: { answers: ["SQLite"] } } },
      });

      // Unsupported server request replies with JSON-RPC -32601 error instead of hanging.
      transportA.emitServerRequest(9, "item/permissions/requestApproval", {
        threadId: threadA,
      });
      assert.strictEqual(transportA.serverResponses[2].id, 9);
      assert.strictEqual(transportA.serverResponses[2].error?.code, -32601);

      // External serverRequest/resolved clears pending interaction on threadB with neutral outcome.
      transportB.emitNotification("serverRequest/resolved", {
        threadId: threadB,
        requestId: 7,
      });
      assert.strictEqual(driver.getPendingInteractions(threadB).length, 0);
      const remoteResolved = streamEvents.find(
        (e) =>
          e.nativeId === threadB &&
          e.ev.kind === "interaction_resolved" &&
          e.ev.resolution.requestId === pendingB[0].requestId,
      );
      assert.ok(
        remoteResolved && remoteResolved.ev.kind === "interaction_resolved",
      );
      assert.strictEqual(
        remoteResolved.ev.resolution.outcome,
        "resolved_elsewhere",
      );

      // Interrupt sends turn/interrupt with active turnId.
      await driver.interruptTurn(threadA);
      const interruptCall = transportA.calls.find(
        (c) => c.method === "turn/interrupt",
      );
      assert.deepStrictEqual(interruptCall?.params, {
        threadId: threadA,
        turnId: "turn_a1",
      });

      // Crash expires any remaining pending interactions and emits interaction_resolved(expired).
      transportA.emitServerRequest(
        10,
        "item/commandExecution/requestApproval",
        {
          threadId: threadA,
          command: "echo hi",
        },
      );
      assert.strictEqual(driver.getPendingInteractions(threadA).length, 1);
      transportA.simulateCrash("SIGKILL");
      assert.strictEqual(driver.getPendingInteractions(threadA).length, 0);
      assert.ok(
        streamEvents.some(
          (e) =>
            e.ev.kind === "interaction_resolved" &&
            e.ev.resolution.outcome === "expired",
        ),
      );
    } finally {
      driver.dispose();
    }
  });

  test("releases managed child process after idle timeout (including systemError) and allows subsequent re-acquire", async () => {
    const threadId = "00000000-0000-4000-8000-000000000501";
    await writeRollout(tmpDir, threadId, "Idle release");

    const transports: ScriptedTransport[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 25,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_idle" } } };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      await driver.sendMessage(threadId, { text: "Quick task" });
      assert.strictEqual(transports.length, 1);
      assert.strictEqual(transports[0].closed, false);

      transports[0].emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_idle" },
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.strictEqual(
        transports[0].closed,
        true,
        "managed child should exit after idle timeout to release writer lock",
      );
      assert.strictEqual(
        (await driver.getSession(threadId))?.controlMode,
        "discovered",
      );

      // Subsequent write spawns a fresh managed child cleanly, and systemError also releases it.
      await driver.sendMessage(threadId, { text: "Second task" });
      assert.strictEqual(transports.length, 2);
      assert.strictEqual(transports[1].closed, false);

      transports[1].emitNotification("thread/status/changed", {
        threadId,
        status: { type: "systemError" },
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.strictEqual(
        transports[1].closed,
        true,
        "managed child should also release after systemError",
      );
    } finally {
      driver.dispose();
    }
  });

  test("deduplicates concurrent sendMessage calls so only one managed app-server spawns", async () => {
    const threadId = "00000000-0000-4000-8000-000000000601";
    await writeRollout(tmpDir, threadId, "Concurrent send");

    let spawnCount = 0;
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        spawnCount++;
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_c1" } } };
          }
          if (method === "turn/steer") {
            return { result: { turnId: "turn_c1" } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      const [first, second] = await Promise.all([
        driver.sendMessage(threadId, { text: "First click" }),
        driver.sendMessage(threadId, { text: "Accidental double click" }),
      ]);
      assert.strictEqual(
        spawnCount,
        1,
        "concurrent sendMessage must share a single in-flight runtime acquisition",
      );
      assert.strictEqual(first.action, "started");
      assert.ok(second.action === "started" || second.action === "steered");
      assert.strictEqual(
        (await driver.getSession(threadId))?.lockState,
        undefined,
      );
    } finally {
      driver.dispose();
    }
  });

  test("interruptTurn attaches on demand to an already-running shared daemon thread", async () => {
    const threadId = "00000000-0000-4000-8000-000000000701";
    await writeRollout(tmpDir, threadId, "Running in TUI daemon");

    let daemonTransport: ScriptedTransport | undefined;
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => true,
      createAppServerClient: (opts) => {
        assert.strictEqual(opts.mode, "daemon");
        daemonTransport = new ScriptedTransport((method) => {
          if (method === "thread/loaded/list") {
            return { result: { data: [threadId] } };
          }
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "active" } } } };
          }
          if (method === "thread/turns/list") {
            return {
              result: {
                data: [{ id: "turn_running_in_tui", status: "inProgress" }],
              },
            };
          }
          if (method === "turn/interrupt") {
            return { result: {} };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({
          ...opts,
          transport: daemonTransport,
        });
      },
    });

    try {
      await driver.interruptTurn(threadId);
      const interruptCall = daemonTransport?.calls.find(
        (c) => c.method === "turn/interrupt",
      );
      assert.deepStrictEqual(interruptCall?.params, {
        threadId,
        turnId: "turn_running_in_tui",
      });
    } finally {
      driver.dispose();
    }
  });

  test("preserves pending interactions across JSONL truncation reset", async () => {
    const threadId = "00000000-0000-4000-8000-000000000801";
    const rolloutPath = await writeRollout(
      tmpDir,
      threadId,
      "Reset resilience",
    );

    let transportRef: ScriptedTransport | undefined;
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        transportRef = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_r1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport: transportRef });
      },
    });

    const streamEvents: SessionStreamEvent[] = [];
    driver.startWatching(
      () => undefined,
      (id, ev) => {
        if (id === threadId) {
          streamEvents.push(ev);
        }
      },
    );

    try {
      await driver.getEvents(threadId, 0);
      await driver.sendMessage(threadId, { text: "Trigger approval" });
      transportRef?.emitServerRequest(
        42,
        "item/commandExecution/requestApproval",
        {
          threadId,
          turnId: "turn_r1",
          command: "ls -la",
        },
      );
      assert.strictEqual(driver.getPendingInteractions(threadId).length, 1);

      // Truncate the rollout file and trigger an active tail poll via item/completed.
      await fs.writeFile(
        rolloutPath,
        `${JSON.stringify({
          timestamp: "2026-12-09T12:00:00.000Z",
          type: "session_meta",
          payload: { id: threadId, cwd: "/workspace/demo", source: "cli" },
        })}\n`,
        "utf8",
      );
      transportRef?.emitNotification("item/completed", {
        threadId,
        turnId: "turn_r1",
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.ok(
        streamEvents.some((e) => e.kind === "reset"),
        "truncation should trigger a JSONL reset event",
      );
      assert.strictEqual(
        driver.getPendingInteractions(threadId).length,
        1,
        "pending interactions must survive JSONL reset",
      );
    } finally {
      driver.dispose();
    }
  });

  test("closes in-flight managed child cleanly when dispose() runs mid-connect", async () => {
    const threadId = "00000000-0000-4000-8000-000000000901";
    await writeRollout(tmpDir, threadId, "Dispose race");

    let transportRef: ScriptedTransport | undefined;
    let releaseResume: (() => void) | undefined;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return undefined;
          }
          return { result: {} };
        });
        const origSend = transport.send.bind(transport);
        transport.send = (line: string) => {
          origSend(line);
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === "thread/resume" && msg.id !== undefined) {
            const rpcId = msg.id;
            releaseResume = () => {
              transport.emitNotification("noop");
              (
                transport as unknown as {
                  lineHandler?: (l: string) => void;
                }
              ).lineHandler?.(
                JSON.stringify({
                  id: rpcId,
                  result: { thread: { status: { type: "idle" } } },
                }),
              );
            };
          }
        };
        transportRef = transport;
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    const sendPromise = driver.sendMessage(threadId, { text: "Hello" });

    // Wait until thread/resume is in-flight, then dispose before it resolves.
    for (let i = 0; i < 20 && !releaseResume; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(releaseResume, "expected thread/resume to be in flight");

    driver.dispose();
    releaseResume();

    await assert.rejects(
      sendPromise,
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "runtime_unavailable",
    );
    assert.strictEqual(
      transportRef?.closed,
      true,
      "in-flight managed child must be closed after dispose()",
    );
  });

  test("respondInteraction handles { kind: 'cancel' } for approval and rejects it with 400 unsupported for user_input", async () => {
    const threadId = "00000000-0000-4000-8000-000000000902";
    await writeRollout(tmpDir, threadId, "Cancel reply semantics");

    let transportRef: ScriptedTransport | undefined;
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        transportRef = new ScriptedTransport((method) => {
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_c1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport: transportRef });
      },
    });

    try {
      await driver.sendMessage(threadId, { text: "Trigger both requests" });
      assert.ok(transportRef);

      transportRef.emitServerRequest(
        51,
        "item/commandExecution/requestApproval",
        { threadId, turnId: "turn_c1", command: "rm -rf build" },
      );
      const approvalPending = driver.getPendingInteractions(threadId)[0];
      assert.ok(approvalPending);

      await driver.respondInteraction(threadId, approvalPending.requestId, {
        kind: "cancel",
      });
      assert.deepStrictEqual(transportRef.serverResponses[0], {
        id: 51,
        result: { decision: "cancel" },
      });

      transportRef.emitServerRequest(52, "item/tool/requestUserInput", {
        threadId,
        turnId: "turn_c1",
        questions: [{ id: "q1", header: "Choice", question: "Pick?" }],
      });
      const questionPending = driver.getPendingInteractions(threadId)[0];
      assert.ok(questionPending);

      await assert.rejects(
        driver.respondInteraction(threadId, questionPending.requestId, {
          kind: "cancel",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
    } finally {
      driver.dispose();
    }
  });
});
