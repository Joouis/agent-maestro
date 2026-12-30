import * as assert from "assert";
import * as fsSync from "fs";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  codexQuestionReplies,
  codexQuestionReply,
} from "../../agents/codexQuestionReply";
import {
  CodexAppServerClient,
  type CodexAppServerClientOptions,
  type CodexRpcTransport,
} from "../../agents/drivers/codexAppServerClient";
import {
  CodexDriver,
  normalizeCodexPermissionMode,
  parseCodexSessionIndex,
} from "../../agents/drivers/codexDriver";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { serializeCwdIdentity } from "../../agents/drivers/pathSafety";
import {
  AgentControlError,
  type SessionDelta,
  type SessionQueueSnapshot,
  type SessionStreamEvent,
} from "../../agents/types";

interface RpcCallRecord {
  method: string;
  params: unknown;
}

type RpcResponse =
  { result?: unknown; error?: { code: number; message: string } } | undefined;

type RpcHandler = (
  method: string,
  params: unknown,
  transport: ScriptedTransport,
) => RpcResponse | Promise<RpcResponse>;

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
        const emit = (resolved: RpcResponse) => {
          if (resolved && !this.closed) {
            this.lineHandler?.(JSON.stringify({ id: msg.id, ...resolved }));
          }
        };
        if (response instanceof Promise) {
          void response.then(emit);
        } else if (response) {
          queueMicrotask(() => emit(response));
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

  test("managed async answers bind to the latest question, turn and original titles", async () => {
    const id = "00000000-0000-4000-8000-000000000112";
    const file = await writeRollout(tmpDir, id);
    const record = (payload: object) =>
      fs.appendFile(
        file,
        JSON.stringify({ type: "event_msg", payload }) + "\n",
      );
    const ask = (call: string) =>
      record({
        type: "item_completed",
        turn_id: "turn",
        item: {
          id: call,
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Choose?" }],
          content: [{ text: "Choose?" }],
        },
      });
    let steers = 0;
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) =>
        new CodexAppServerClient({
          ...opts,
          transport: new ScriptedTransport((method) => {
            if (method === "thread/resume") {
              return { result: { thread: { status: { type: "idle" } } } };
            }
            if (method === "turn/start") {
              return { result: { turn: { id: "turn" } } };
            }
            if (method === "turn/steer") {
              steers++;
            }
            return { result: {} };
          }),
        }),
    });
    try {
      await driver.listSessions();
      await driver.sendMessage(id, { text: "Continue" });
      await record({ type: "task_started", turn_id: "turn" });
      await ask("q1");
      await driver.getEvents(id, 0);
      const row = await driver.getSession(id);
      assert.strictEqual(row?.observedRequestId, "q1");
      assert.strictEqual(row?.activeTurnId, "turn");
      assert.strictEqual(row?.status, "waiting_question");
      const answer = (call: string, title = "Choose?") =>
        driver.sendMessage(id, {
          text: codexQuestionReply(call, [{ title }], ["Yes"]),
          mode: "steer",
          expectedTurnId: "turn",
        });
      await ask("q2");
      await assert.rejects(answer("q1"), /question/);
      await assert.rejects(answer("q2", "Changed?"), /question/);
      await record({ type: "task_complete", turn_id: "earlier" });
      await answer("q2");
      // Answering both unanswered async calls from the same turn together also succeeds.
      await driver.sendMessage(id, {
        text: codexQuestionReplies([
          { callId: "q1", index: 0, question: "Choose?", answer: "Yes" },
          { callId: "q2", index: 0, question: "Choose?", answer: "No" },
        ]),
        mode: "steer",
        expectedTurnId: "turn",
      });
      await record({ type: "task_complete", turn_id: "turn" });
      await assert.rejects(answer("q2"), /question/);
      assert.strictEqual(steers, 2);
    } finally {
      driver.dispose();
    }
  });

  test("answers an unanswered async question after its turn finishes idle via turn/start without resuming stale questions", async () => {
    const id = "00000000-0000-4000-8000-000000000113";
    const file = await writeRollout(tmpDir, id);
    const record = (payload: object) =>
      fs.appendFile(
        file,
        JSON.stringify({ type: "event_msg", payload }) + "\n",
      );
    await record({ type: "task_started", turn_id: "t1" });
    await record({
      type: "item_completed",
      turn_id: "t1",
      item: {
        id: "q_a",
        type: "AgentMessage",
        delivery: "async",
        questions: [{ title: "Target?", options: ["Local", "CI"] }],
        content: [{ text: "Target?\n- Local\n- CI" }],
      },
    });
    await record({
      type: "item_completed",
      turn_id: "t1",
      item: {
        id: "q_b",
        type: "AgentMessage",
        delivery: "async",
        questions: [{ title: "Format?", options: ["JSON", "Text"] }],
        content: [{ text: "Format?\n- JSON\n- Text" }],
      },
    });
    await record({ type: "task_complete", turn_id: "t1" });

    let spawns = 0;
    const startedTexts: string[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        spawns++;
        return new CodexAppServerClient({
          ...opts,
          transport: new ScriptedTransport((method, params) => {
            if (method === "thread/resume") {
              return { result: { thread: { status: { type: "idle" } } } };
            }
            if (method === "turn/start") {
              const rec = params as { input?: { text?: string }[] };
              startedTexts.push(rec?.input?.[0]?.text ?? "");
              return { result: { turn: { id: "t2" } } };
            }
            return { result: {} };
          }),
        });
      },
    });

    try {
      await driver.listSessions();
      // Malformed / incomplete question envelopes must be rejected rather than sent as ordinary text.
      await assert.rejects(
        driver.sendMessage(id, {
          text: '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"q_a\\",0]","question":"Target?","answer":""}]\n</send_user_message_question_reply>',
          mode: "start",
        }),
        /question/,
      );
      await assert.rejects(
        driver.sendMessage(id, {
          text: "<send_user_message_question_reply>\nnot json\n</send_user_message_question_reply>",
          mode: "start",
        }),
        /question/,
      );
      assert.strictEqual(spawns, 0);

      // Stale / mismatched question reply must fail before spawning app-server.
      await assert.rejects(
        driver.sendMessage(id, {
          text: codexQuestionReply("q_stale", [{ title: "Old?" }], ["No"]),
          mode: "start",
        }),
        /question/,
      );
      assert.strictEqual(spawns, 0);

      // Post-completion non-metadata response_item makes the turn ineligible until a clean completion.
      await fs.appendFile(
        file,
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "unrelated_tool",
            output: [{ type: "input_text", text: "ok" }],
          },
        }) + "\n",
      );
      await assert.rejects(
        driver.sendMessage(id, {
          text: codexQuestionReplies([
            { callId: "q_a", index: 0, question: "Target?", answer: "CI" },
            { callId: "q_b", index: 0, question: "Format?", answer: "JSON" },
          ]),
          mode: "start",
        }),
        /question/,
      );
      assert.strictEqual(spawns, 0);

      // Clean turn with mixed non-string function_call_output BEFORE task_complete succeeds,
      // and concurrent second submission is rejected before dispatching a duplicate turn/start.
      const cleanId = "00000000-0000-4000-8000-000000000114";
      const cleanFile = await writeRollout(tmpDir, cleanId);
      const recordClean = (payload: object, type = "event_msg") =>
        fs.appendFile(cleanFile, JSON.stringify({ type, payload }) + "\n");
      await recordClean({ type: "task_started", turn_id: "t1" });
      await recordClean(
        {
          type: "function_call_output",
          call_id: "unrelated_tool",
          output: [{ type: "input_text", text: "ok" }],
        },
        "response_item",
      );
      await recordClean({
        type: "item_completed",
        turn_id: "t1",
        item: {
          id: "q_a",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Target?", options: ["Local", "CI"] }],
          content: [{ text: "Target?\n- Local\n- CI" }],
        },
      });
      await recordClean({
        type: "item_completed",
        turn_id: "t1",
        item: {
          id: "q_b",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Format?", options: ["JSON", "Text"] }],
          content: [{ text: "Format?\n- JSON\n- Text" }],
        },
      });
      await recordClean({ type: "task_complete", turn_id: "t1" });
      await driver.listSessions();

      // Valid combined reply for the finished turn's unanswered questions starts the next turn.
      const combined = codexQuestionReplies([
        { callId: "q_a", index: 0, question: "Target?", answer: "CI" },
        { callId: "q_b", index: 0, question: "Format?", answer: "JSON" },
      ]);
      const outcomes = await Promise.allSettled([
        driver.sendMessage(cleanId, { text: combined, mode: "start" }),
        driver.sendMessage(cleanId, { text: combined, mode: "start" }),
      ]);
      const fulfilled = outcomes.filter((r) => r.status === "fulfilled");
      const rejected = outcomes.filter((r) => r.status === "rejected");
      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      assert.deepStrictEqual(fulfilled[0].value, {
        action: "started",
        turnId: "t2",
      });
      assert.ok(
        rejected[0].reason instanceof AgentControlError &&
          rejected[0].reason.code === "session_busy",
      );
      assert.strictEqual(spawns, 1);
      assert.deepStrictEqual(startedTexts, [combined]);

      // Aborted trailing turn with async question must be rejected without spawning app-server.
      const abortedId = "00000000-0000-4000-8000-000000000115";
      const abortedFile = await writeRollout(tmpDir, abortedId);
      const recordAborted = (payload: object) =>
        fs.appendFile(
          abortedFile,
          JSON.stringify({ type: "event_msg", payload }) + "\n",
        );
      await recordAborted({ type: "task_started", turn_id: "t_abort" });
      await recordAborted({
        type: "item_completed",
        turn_id: "t_abort",
        item: {
          id: "q_aborted",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Abort?", options: ["Yes", "No"] }],
          content: [{ text: "Abort?\n- Yes\n- No" }],
        },
      });
      await recordAborted({ type: "turn_aborted", turn_id: "t_abort" });
      await driver.listSessions();
      await assert.rejects(
        driver.sendMessage(abortedId, {
          text: codexQuestionReply("q_aborted", [{ title: "Abort?" }], ["Yes"]),
          mode: "start",
        }),
        /question/,
      );
      assert.strictEqual(spawns, 1);

      // Failed trailing task_complete (even with non-message payload.error) must be rejected.
      const failedId = "00000000-0000-4000-8000-000000000116";
      const failedFile = await writeRollout(tmpDir, failedId);
      const recordFailed = (payload: object) =>
        fs.appendFile(
          failedFile,
          JSON.stringify({ type: "event_msg", payload }) + "\n",
        );
      await recordFailed({ type: "task_started", turn_id: "t_fail" });
      await recordFailed({
        type: "item_completed",
        turn_id: "t_fail",
        item: {
          id: "q_failed",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Retry?", options: ["Yes", "No"] }],
          content: [{ text: "Retry?\n- Yes\n- No" }],
        },
      });
      await recordFailed({
        type: "task_complete",
        turn_id: "t_fail",
        error: { code: 500 },
      });
      await driver.listSessions();
      await assert.rejects(
        driver.sendMessage(failedId, {
          text: codexQuestionReply("q_failed", [{ title: "Retry?" }], ["Yes"]),
          mode: "start",
        }),
        /question/,
      );
      assert.strictEqual(spawns, 1);

      // An ordinary send already in flight blocks a competing question reply.
      const raceId = "00000000-0000-4000-8000-000000000117";
      const raceFile = await writeRollout(tmpDir, raceId);
      const recordRace = (payload: object) =>
        fs.appendFile(
          raceFile,
          JSON.stringify({ type: "event_msg", payload }) + "\n",
        );
      await recordRace({ type: "task_started", turn_id: "t_race" });
      await recordRace({
        type: "item_completed",
        turn_id: "t_race",
        item: {
          id: "q_race",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Proceed?", options: ["Yes", "No"] }],
          content: [{ text: "Proceed?\n- Yes\n- No" }],
        },
      });
      await recordRace({ type: "task_complete", turn_id: "t_race" });
      await driver.listSessions();
      const [ordinaryOutcome, questionOutcome] = await Promise.allSettled([
        driver.sendMessage(raceId, { text: "Ordinary follow-up" }),
        driver.sendMessage(raceId, {
          text: codexQuestionReply("q_race", [{ title: "Proceed?" }], ["Yes"]),
          mode: "start",
        }),
      ]);
      assert.strictEqual(ordinaryOutcome.status, "fulfilled");
      assert.strictEqual(questionOutcome.status, "rejected");
      assert.ok(
        questionOutcome.reason instanceof AgentControlError &&
          questionOutcome.reason.code === "session_busy",
      );

      // A large (>512 KiB) tool output between two async question calls in the
      // same turn must not drop the earlier question from disk verification.
      const largeId = "00000000-0000-4000-8000-000000000118";
      const largeFile = await writeRollout(tmpDir, largeId);
      const recordLarge = (type: string, payload: object) =>
        fs.appendFile(largeFile, JSON.stringify({ type, payload }) + "\n");
      await recordLarge("event_msg", {
        type: "task_started",
        turn_id: "t_large",
      });
      await recordLarge("event_msg", {
        type: "item_completed",
        turn_id: "t_large",
        item: {
          id: "q_large_a",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Target?", options: ["Local", "CI"] }],
          content: [{ text: "Target?\n- Local\n- CI" }],
        },
      });
      await recordLarge("response_item", {
        type: "function_call_output",
        call_id: "tool_big",
        output: "x".repeat(600 * 1024),
      });
      await recordLarge("event_msg", {
        type: "item_completed",
        turn_id: "t_large",
        item: {
          id: "q_large_b",
          type: "AgentMessage",
          delivery: "async",
          questions: [{ title: "Format?", options: ["JSON", "Text"] }],
          content: [{ text: "Format?\n- JSON\n- Text" }],
        },
      });
      await recordLarge("event_msg", {
        type: "task_complete",
        turn_id: "t_large",
      });
      await driver.listSessions();
      const largeCombined = codexQuestionReplies([
        {
          callId: "q_large_a",
          index: 0,
          question: "Target?",
          answer: "CI",
        },
        {
          callId: "q_large_b",
          index: 0,
          question: "Format?",
          answer: "JSON",
        },
      ]);
      const largeResult = await driver.sendMessage(largeId, {
        text: largeCombined,
        mode: "start",
      });
      assert.deepStrictEqual(largeResult, {
        action: "started",
        turnId: "t2",
      });
    } finally {
      driver.dispose();
    }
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

      await assert.rejects(
        driver.sendMessage(threadId, {
          text: codexQuestionReply("expired", [{ title: "Q" }], ["A"]),
          mode: "steer",
          expectedTurnId: "expired",
        }),
        /question/,
      );
      assert.strictEqual(
        spawned.length,
        0,
        "a stale answer must not resume the session",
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

      assert.strictEqual(
        (await driver.getSession(threadA))?.activeTurnId,
        "turn_a1",
      );
      await assert.rejects(
        driver.sendMessage(threadA, {
          mode: "steer",
          text: "Drafted in a previous turn",
          expectedTurnId: "turn_a0",
        }),
        { code: "turn_not_running" },
      );
      assert.strictEqual(failSteerOnce, true);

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

  test("reads custom titles from session_index.jsonl, renames via thread/name/set (ephemeral and reused), and handles thread/name/updated", async () => {
    const threadId = "00000000-0000-4000-8000-000000000950";
    await writeRollout(tmpDir, threadId, "Original first prompt");

    // Pre-existing session_index.jsonl with multiple entries: latest wins.
    const indexPath = path.join(tmpDir, "session_index.jsonl");
    await fs.writeFile(
      indexPath,
      [
        JSON.stringify({
          id: threadId,
          thread_name: "First Custom Name",
          updated_at: "2026-12-09T10:00:00Z",
        }),
        JSON.stringify({
          id: threadId,
          thread_name: "Latest Custom Name",
          updated_at: "2026-12-09T10:05:00Z",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const spawnedTransports: ScriptedTransport[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          if (method === "thread/name/set") {
            const name = (params as { name?: string })?.name ?? "";
            fsSync.appendFileSync(
              indexPath,
              `${JSON.stringify({
                id: threadId,
                thread_name: name,
                updated_at: "2026-12-09T10:10:00Z",
              })}\n`,
              "utf8",
            );
            return { result: {} };
          }
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_ren_1" } } };
          }
          return { result: {} };
        });
        spawnedTransports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    const upserts: Array<{ id: string; title: string }> = [];
    driver.startWatching(
      (delta) => {
        if (delta.type === "session_upsert" && delta.session) {
          upserts.push({ id: delta.session.id, title: delta.session.title });
        }
      },
      () => undefined,
    );

    try {
      const listed = await driver.listSessions();
      assert.strictEqual(listed[0]?.title, "Latest Custom Name");
      assert.strictEqual(listed[0]?.capabilities.renameSession, true);

      // 1. Cold rename spawns a short-lived app-server client, calls thread/name/set, and closes it.
      const renamed = await driver.renameSession(
        threadId,
        "  Renamed via\nPodium  ",
      );
      assert.strictEqual(renamed.title, "Renamed via Podium");
      assert.strictEqual(spawnedTransports.length, 1);
      assert.strictEqual(
        spawnedTransports[0].closed,
        true,
        "ephemeral rename client must be closed after thread/name/set",
      );
      assert.ok(
        spawnedTransports[0].calls.some(
          (c) =>
            c.method === "thread/name/set" &&
            (c.params as { threadId?: string; name?: string })?.threadId ===
              threadId &&
            (c.params as { name?: string })?.name === "Renamed via Podium",
        ),
      );
      assert.ok(upserts.some((u) => u.title === "Renamed via Podium"));

      // 2. When a managed runtime is already open, rename reuses it without spawning another client.
      await driver.sendMessage(threadId, { text: "Open runtime" });
      assert.strictEqual(spawnedTransports.length, 2);
      const activeTransport = spawnedTransports[1];

      const renamedAgain = await driver.renameSession(
        threadId,
        "Reused Runtime Title",
      );
      assert.strictEqual(renamedAgain.title, "Reused Runtime Title");
      assert.strictEqual(spawnedTransports.length, 2);
      assert.strictEqual(activeTransport.closed, false);

      // 3. Live `thread/name/updated` notification updates cached title and emits session_upsert.
      activeTransport.emitNotification("thread/name/updated", {
        threadId,
        threadName: "Renamed Externally",
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(
        (await driver.getSession(threadId))?.title,
        "Renamed Externally",
      );
    } finally {
      driver.dispose();
    }
  });

  test("rejects Codex renameSession when CLI is unavailable, maps active-writer error to 409 session_busy and recovers on retry, reuses daemon client, and parses session_index edge cases", async () => {
    const threadId = "00000000-0000-4000-8000-000000000951";
    await writeRollout(tmpDir, threadId, "No CLI test");

    // Unit-check parseCodexSessionIndex (malformed lines, CRLF, latest wins, empty clears).
    const parsed = parseCodexSessionIndex(
      [
        "not json",
        JSON.stringify({ id: "t1", thread_name: "Initial" }),
        JSON.stringify({ id: "t1", thread_name: "Updated" }),
        JSON.stringify({ id: "t2", thread_name: "Temporary" }),
        JSON.stringify({ id: "t2", thread_name: "   " }),
      ].join("\r\n"),
    );
    assert.strictEqual(parsed.get("t1"), "Updated");
    assert.strictEqual(parsed.has("t2"), false);

    // 1. CLI unavailable -> renameSession capability false and throws runtime_unavailable.
    const noCliDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => false,
    });
    try {
      const sess = await noCliDriver.getSession(threadId);
      assert.strictEqual(sess?.capabilities.renameSession, false);
      await assert.rejects(
        noCliDriver.renameSession(threadId, "Blocked"),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
    } finally {
      noCliDriver.dispose();
    }

    // 2. Active writer RPC error marks session busy (409), and retrying after release succeeds & clears busy lock.
    let rejectAsBusy = true;
    const daemonModes: string[] = [];
    const daemonDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => true,
      createAppServerClient: (opts) => {
        daemonModes.push(opts.mode);
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/name/set") {
            if (rejectAsBusy) {
              return {
                error: {
                  code: -32600,
                  message: "Thread already has an active writer",
                },
              };
            }
            return { result: {} };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      await assert.rejects(
        daemonDriver.renameSession(threadId, "While Busy"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      const busySnap = await daemonDriver.getSession(threadId);
      assert.strictEqual(busySnap?.lockState, "busy");
      assert.strictEqual(busySnap?.capabilities.renameSession, false);

      // Once external writer exits, retrying clears the cached busy lock.
      rejectAsBusy = false;
      const recovered = await daemonDriver.renameSession(
        threadId,
        "Recovered Via Daemon",
      );
      assert.strictEqual(recovered.title, "Recovered Via Daemon");
      assert.strictEqual(recovered.lockState, undefined);
      assert.strictEqual(recovered.capabilities.renameSession, true);
      assert.deepStrictEqual(daemonModes, ["daemon"]);
    } finally {
      daemonDriver.dispose();
    }
  });

  test("broadcasts external session_index.jsonl renames even if listSessions ran before watcher fired", async () => {
    const threadId = "00000000-0000-4000-8000-000000000952";
    await writeRollout(tmpDir, threadId, "Initial prompt");
    const indexPath = path.join(tmpDir, "session_index.jsonl");

    const upserts: Array<{ id: string; title: string }> = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      watchDebounceMs: 25,
      fallbackPollMs: 40,
    });
    driver.startWatching(
      (delta) => {
        if (delta.type === "session_upsert" && delta.session) {
          upserts.push({ id: delta.session.id, title: delta.session.title });
        }
      },
      () => undefined,
    );

    try {
      await driver.listSessions();
      await fs.writeFile(
        indexPath,
        `${JSON.stringify({
          id: threadId,
          thread_name: "External CLI Rename",
          updated_at: "2026-12-10T10:00:00Z",
        })}\n`,
        "utf8",
      );
      // Even if listSessions() reads the updated index immediately before the
      // debounced watcher/fallback poll fires, the pending broadcast must still fire.
      const listed = await driver.listSessions();
      assert.strictEqual(listed[0]?.title, "External CLI Rename");

      const deadline = Date.now() + 1500;
      while (
        !upserts.some((u) => u.title === "External CLI Rename") &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        upserts.some((u) => u.title === "External CLI Rename"),
        "expected session_upsert for external session_index.jsonl rename",
      );
    } finally {
      driver.dispose();
    }
  });

  test("preserves live transcript events on mid-turn rename, isolates per-thread overrides, suppresses initial index baseline replay, and blocks ephemeral spawn after dispose", async () => {
    const threadA = "00000000-0000-4000-8000-000000000961";
    const threadB = "00000000-0000-4000-8000-000000000962";
    const rolloutA = await writeRollout(tmpDir, threadA, "Thread A prompt");
    await writeRollout(tmpDir, threadB, "Thread B prompt");
    const indexPath = path.join(tmpDir, "session_index.jsonl");
    await fs.writeFile(
      indexPath,
      [
        JSON.stringify({
          id: threadA,
          thread_name: "Historical A",
          updated_at: "2026-12-09T10:00:00Z",
        }),
        JSON.stringify({
          id: "00000000-0000-4000-8000-000000000999",
          thread_name: "Archived Missing Thread",
          updated_at: "2026-12-09T10:00:00Z",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const upserts: Array<{ id: string; title: string }> = [];
    const liveEvents: Array<{ nativeId: string; type: string; text?: string }> =
      [];

    // Mock RPC succeeds WITHOUT immediately writing session_index.jsonl (simulates async flush).
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      watchDebounceMs: 20,
      fallbackPollMs: 40,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/name/set") {
            return { result: {} };
          }
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_mid_1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    driver.startWatching(
      (delta) => {
        if (delta.type === "session_upsert" && delta.session) {
          upserts.push({ id: delta.session.id, title: delta.session.title });
        }
      },
      (nativeId, event) => {
        if (event.kind === "event" && event.event.type === "assistant_text") {
          liveEvents.push({
            nativeId,
            type: event.event.type,
            text: event.event.text,
          });
        }
      },
    );

    try {
      // Wait past one fallback poll cycle: initial historical entries in session_index.jsonl
      // must NOT be replayed as session_upsert broadcasts.
      await new Promise((r) => setTimeout(r, 90));
      assert.strictEqual(
        upserts.filter((u) => u.title === "Historical A").length,
        0,
        "initial session_index.jsonl baseline should not broadcast historical titles",
      );

      // Start tailing threadA and start a live turn.
      driver.watchSession(threadA);
      await driver.getEvents(threadA);
      await driver.sendMessage(threadA, { text: "Mid-turn work" });

      // Append a new rollout assistant message BEFORE calling renameSession; rename must NOT
      // silently consume it with emitEvents=false.
      await fs.appendFile(
        rolloutA,
        `${JSON.stringify({
          timestamp: "2026-12-10T10:15:00.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "AgentMessage",
              id: "msg_mid_turn_1",
              content: [
                {
                  type: "Text",
                  text: "Mid-turn assistant output must reach SSE",
                },
              ],
            },
          },
        })}\n`,
        "utf8",
      );

      const renamedA = await driver.renameSession(threadA, "Live Pending A");
      assert.strictEqual(renamedA.title, "Live Pending A");

      // Wait for watcher/fallback poll to tail the newly appended rollout line and emit it live.
      const eventDeadline = Date.now() + 1500;
      while (
        !liveEvents.some(
          (e) => e.text === "Mid-turn assistant output must reach SSE",
        ) &&
        Date.now() < eventDeadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        liveEvents.some(
          (e) => e.text === "Mid-turn assistant output must reach SSE",
        ),
        "mid-turn rename must not swallow live rollout events",
      );

      // An unrelated disk update to threadB must NOT wipe threadA's pending runtime override.
      await fs.appendFile(
        indexPath,
        `${JSON.stringify({
          id: threadB,
          thread_name: "External Thread B",
          updated_at: "2026-12-10T10:16:00Z",
        })}\n`,
        "utf8",
      );
      const listed = await driver.listSessions();
      assert.strictEqual(
        listed.find((s) => s.nativeId === threadB)?.title,
        "External Thread B",
      );
      assert.strictEqual(
        listed.find((s) => s.nativeId === threadA)?.title,
        "Live Pending A",
      );

      // Renaming threadA back to its existing disk title ("Historical A") while
      // disk writes are delayed must clear the stale override ("Live Pending A").
      const revertedA = await driver.renameSession(threadA, "Historical A");
      assert.strictEqual(revertedA.title, "Historical A");
      assert.strictEqual(
        (await driver.getSession(threadA))?.title,
        "Historical A",
      );
    } finally {
      driver.dispose();
    }

    // Disposing while checkDaemonSocket is pending must prevent spawning an ephemeral app-server.
    let spawnCount = 0;
    let enteredDaemonCheck!: () => void;
    const daemonCheckEntered = new Promise<void>((resolve) => {
      enteredDaemonCheck = resolve;
    });
    let releaseDaemonCheck!: () => void;
    const daemonCheckGate = new Promise<boolean>((resolve) => {
      releaseDaemonCheck = () => resolve(false);
    });
    const disposeDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: () => {
        enteredDaemonCheck();
        return daemonCheckGate;
      },
      createAppServerClient: (opts) => {
        spawnCount += 1;
        return new CodexAppServerClient({
          ...opts,
          transport: new ScriptedTransport(() => ({ result: {} })),
        });
      },
    });
    const pendingRename = disposeDriver.renameSession(threadB, "After Dispose");
    await daemonCheckEntered;
    disposeDriver.dispose();
    releaseDaemonCheck();
    await assert.rejects(
      pendingRename,
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "runtime_unavailable",
    );
    assert.strictEqual(spawnCount, 0);
  });

  test("extracts rollout turn_context config, discovers model/list + config/read catalog, and queues updateSessionConfig overrides onto turn/start", async () => {
    const threadId = "00000000-0000-4000-8000-000000000970";
    const rolloutPath = path.join(
      tmpDir,
      "sessions",
      "2026",
      "12",
      "11",
      `rollout-2026-12-11T10-00-00-${threadId}.jsonl`,
    );
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
    await fs.writeFile(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: "2026-12-11T10:00:00.000Z",
          type: "session_meta",
          payload: {
            id: threadId,
            timestamp: "2026-12-11T10:00:00.000Z",
            cwd: "/workspace/demo",
            source: "cli",
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-11T10:00:01.000Z",
          type: "turn_context",
          payload: {
            model: "gpt-6.2-astra",
            effort: "medium",
            approval_policy: "on-request",
            sandbox_policy: { type: "workspace-write" },
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-11T10:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              content: [{ type: "text", text: "Config test" }],
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-12-11T10:00:03.000Z",
          type: "event_msg",
          payload: { type: "task_complete" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    assert.strictEqual(
      normalizeCodexPermissionMode("on-request", { type: "readOnly" }),
      "read-only",
    );
    assert.strictEqual(
      normalizeCodexPermissionMode("never", { type: "dangerFullAccess" }),
      "full-access",
    );

    const transports: ScriptedTransport[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "model/list") {
            return {
              result: {
                data: [
                  {
                    id: "gpt-6.2-astra",
                    model: "gpt-6.2-astra",
                    displayName: "GPT-6.2 Astra",
                    defaultReasoningEffort: "high",
                    supportedReasoningEfforts: [
                      { reasoningEffort: "low" },
                      { reasoningEffort: "medium" },
                      { reasoningEffort: "high" },
                      { reasoningEffort: "xhigh" },
                    ],
                  },
                  {
                    id: "hidden-model",
                    model: "hidden-model",
                    hidden: true,
                  },
                ],
              },
            };
          }
          if (method === "config/read") {
            return {
              result: {
                config: {
                  model: "gpt-6.2-astra",
                  model_reasoning_effort: "high",
                  approval_policy: "on-request",
                  sandbox_mode: "workspace-write",
                },
              },
            };
          }
          if (method === "thread/resume") {
            return {
              result: {
                model: "gpt-6.2-astra",
                reasoningEffort: "medium",
                approvalPolicy: "on-request",
                sandbox: { type: "workspaceWrite" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_cfg_1" } } };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      const snap = await driver.getSession(threadId);
      assert.deepStrictEqual(snap?.config, {
        model: "gpt-6.2-astra",
        effort: "medium",
        permissionMode: "workspace-write",
      });
      assert.strictEqual(snap?.capabilities.configureSession, true);

      const opts = await driver.getConfigOptions(threadId);
      assert.strictEqual(opts.models.length, 1);
      assert.strictEqual(opts.models[0].value, "gpt-6.2-astra");
      assert.deepStrictEqual(opts.models[0].supportedEfforts, [
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      assert.strictEqual(
        opts.permissionModes.find((m) => m.value === "full-access")?.dangerous,
        true,
      );
      assert.deepStrictEqual(opts.current, {
        model: "gpt-6.2-astra",
        effort: "medium",
        permissionMode: "workspace-write",
      });
      assert.strictEqual(
        transports[0].closed,
        true,
        "ephemeral config probe client must close cleanly",
      );

      // Invalid permission mode rejects with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(threadId, { permissionMode: "bogus" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Valid update updates snapshot immediately and forwards overrides on next turn/start.
      const updated = await driver.updateSessionConfig(threadId, {
        model: "gpt-6.2-astra",
        effort: "xhigh",
        permissionMode: "full-access",
      });
      assert.deepStrictEqual(updated.config, {
        model: "gpt-6.2-astra",
        effort: "xhigh",
        permissionMode: "full-access",
      });

      await driver.sendMessage(threadId, { text: "Run with new config" });
      const activeTransport = transports[transports.length - 1];
      const turnStart = activeTransport.calls.find(
        (c) => c.method === "turn/start",
      );
      assert.deepStrictEqual(turnStart?.params, {
        threadId,
        input: [{ type: "text", text: "Run with new config" }],
        model: "gpt-6.2-astra",
        effort: "xhigh",
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
      });

      // Mid-turn updateSessionConfig on an open managed runtime is allowed and
      // applies via `thread/settings/update` for subsequent/queued turns.
      const runningSnap = await driver.getSession(threadId);
      assert.strictEqual(runningSnap?.capabilities.configureSession, true);
      const midTurnUpdated = await driver.updateSessionConfig(threadId, {
        effort: "low",
      });
      assert.strictEqual(midTurnUpdated.config?.effort, "low");
      const settingsCall = activeTransport.calls.find(
        (c) => c.method === "thread/settings/update",
      );
      assert.deepStrictEqual(settingsCall?.params, {
        threadId,
        effort: "low",
      });
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver paginates model/list via nextCursor, preserves empty supportedEfforts, validates effort, and clears runtime snapshot on release", async () => {
    const threadId = "00000000-0000-4000-8000-000000000971";
    await writeRollout(tmpDir, threadId, "Pagination and lifecycle");

    assert.strictEqual(
      normalizeCodexPermissionMode("never", undefined),
      undefined,
      "approval=never without sandboxPolicy must not infer full-access",
    );

    const modelListCursors: Array<string | undefined> = [];
    const transports: ScriptedTransport[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 25,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          if (method === "model/list") {
            const p = params as { cursor?: string } | undefined;
            modelListCursors.push(p?.cursor);
            if (!p?.cursor) {
              return {
                result: {
                  data: [
                    {
                      id: "gpt-no-effort",
                      model: "gpt-no-effort",
                      displayName: "GPT No Effort",
                      supportedReasoningEfforts: [],
                    },
                  ],
                  nextCursor: "page-2",
                },
              };
            }
            return {
              result: {
                data: [
                  {
                    id: "gpt-page-2",
                    model: "gpt-page-2",
                    displayName: "GPT Page 2",
                    supportedReasoningEfforts: [{ reasoningEffort: "high" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "config/read") {
            return { result: { config: { model: "gpt-no-effort" } } };
          }
          if (method === "thread/resume") {
            return {
              result: {
                model: "gpt-page-2",
                reasoningEffort: "high",
                approvalPolicy: "never",
                sandbox: { type: "dangerFullAccess" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_pg_1" } } };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      const opts = await driver.getConfigOptions(threadId);
      assert.deepStrictEqual(modelListCursors, [undefined, "page-2"]);
      assert.deepStrictEqual(
        opts.models.map((m) => m.value),
        ["gpt-no-effort", "gpt-page-2"],
      );
      assert.deepStrictEqual(opts.models[0].supportedEfforts, []);
      assert.strictEqual(
        opts.editable.effort,
        false,
        "empty supportedEfforts must disable effort editing",
      );

      // Invalid effort value rejected with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "bogus-tier" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Runtime snapshot surfaces during managed session and is NOT overwritten by initial historical tail read.
      await driver.sendMessage(threadId, { text: "Check runtime snapshot" });
      await driver.getEvents(threadId, 0);
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.permissionMode,
        "full-access",
      );
      const activeTransport = transports[transports.length - 1];
      activeTransport.emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_pg_1" },
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.permissionMode,
        undefined,
        "runtime snapshot must clear after idle release",
      );

      // Discovered running rollout (no runtime attached yet) exposes configureSession: false and rejects PATCH with 409.
      const runningThreadId = "00000000-0000-4000-8000-000000000972";
      const runningPath = path.join(
        tmpDir,
        "sessions",
        "2026",
        "12",
        "11",
        `rollout-2026-12-11T11-00-00-${runningThreadId}.jsonl`,
      );
      await fs.mkdir(path.dirname(runningPath), { recursive: true });
      await fs.writeFile(
        runningPath,
        [
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: "session_meta",
            payload: {
              id: runningThreadId,
              timestamp: new Date().toISOString(),
              cwd: "/workspace/demo",
              source: "cli",
            },
          }),
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: "event_msg",
            payload: { type: "task_started" },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const discoveredRunning = await driver.getSession(runningThreadId);
      assert.strictEqual(discoveredRunning?.status, "running");
      assert.strictEqual(
        discoveredRunning?.capabilities.configureSession,
        false,
      );
      await assert.rejects(
        driver.updateSessionConfig(runningThreadId, { effort: "low" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver native queue CRUD, reorder, pagination, 900 KiB display truncation, non-text editability, debounced thread/queue/changed, and cold-send guard", async () => {
    const threadId = "00000000-0000-4000-8000-000000000981";
    await writeRollout(tmpDir, threadId, "Codex native queue thread");

    let queueItems: Array<{
      id: string;
      input: Array<Record<string, unknown>>;
      createdAt: string;
      updatedAt: string;
    }> = [
      {
        id: "q1",
        input: [{ type: "text", text: "First persisted item" }],
        createdAt: "2026-12-11T10:00:00.000Z",
        updatedAt: "2026-12-11T10:00:00.000Z",
      },
      {
        id: "q2",
        input: [
          {
            type: "text",
            text: "Mention @file",
            text_elements: [{ placeholder: "@file" }],
          },
        ],
        createdAt: "2026-12-11T10:00:01.000Z",
        updatedAt: "2026-12-11T10:00:01.000Z",
      },
      {
        id: "q3",
        input: [
          { type: "text", text: "With attachment" },
          { type: "image", url: "file:///tmp/a.png" },
        ],
        createdAt: "2026-12-11T10:00:02.000Z",
        updatedAt: "2026-12-11T10:00:02.000Z",
      },
    ];

    const transports: ScriptedTransport[] = [];
    const queueSnapshots: Array<
      import("../../agents/types").SessionQueueSnapshot
    > = [];
    const listCalls: Array<{ cursor?: string; limit?: number }> = [];
    let forceLargePage = false;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params ?? {}) as Record<string, unknown>;
          if (method === "thread/queue/list") {
            const cursor = p.cursor as string | undefined;
            const limit = p.limit as number | undefined;
            listCalls.push({ cursor, limit });
            if (forceLargePage) {
              const huge = "x".repeat(520 * 1024);
              return {
                result: {
                  data: [
                    {
                      id: "big-1",
                      input: [{ type: "text", text: huge }],
                      createdAt: "2026-12-11T10:00:00.000Z",
                      updatedAt: "2026-12-11T10:00:00.000Z",
                    },
                    {
                      id: "big-2",
                      input: [{ type: "text", text: huge }],
                      createdAt: "2026-12-11T10:00:01.000Z",
                      updatedAt: "2026-12-11T10:00:01.000Z",
                    },
                  ],
                  nextCursor: null,
                },
              };
            }
            if (limit === 1) {
              return {
                result: {
                  data: queueItems.slice(0, 1),
                  nextCursor: queueItems.length > 1 ? "p2" : null,
                },
              };
            }
            if (!cursor && queueItems.length > 2) {
              return {
                result: {
                  data: queueItems.slice(0, 2),
                  nextCursor: "page-2",
                },
              };
            }
            if (cursor === "page-2") {
              return {
                result: {
                  data: queueItems.slice(2),
                  nextCursor: null,
                },
              };
            }
            return { result: { data: queueItems, nextCursor: null } };
          }
          if (method === "thread/queue/update") {
            assert.strictEqual(
              typeof p.queuedSubmissionId,
              "string",
              "thread/queue/update must send queuedSubmissionId",
            );
            assert.strictEqual(p.id, undefined);
            const id = String(p.queuedSubmissionId);
            const input = p.input as Array<Record<string, unknown>>;
            assert.ok(
              Array.isArray(input) &&
                input[0]?.type === "text" &&
                Array.isArray(input[0]?.text_elements),
              "thread/queue/update input must include text_elements array",
            );
            const idx = queueItems.findIndex((item) => item.id === id);
            if (idx < 0) {
              return {
                error: { code: -32602, message: "queued message not found" },
              };
            }
            queueItems[idx] = {
              ...queueItems[idx],
              input,
              updatedAt: "2026-12-11T10:01:00.000Z",
            };
            return { result: { queuedSubmission: queueItems[idx] } };
          }
          if (method === "thread/queue/reorder") {
            assert.ok(
              Array.isArray(p.queuedSubmissionIds),
              "thread/queue/reorder must send queuedSubmissionIds",
            );
            assert.strictEqual(p.ids, undefined);
            const ids = p.queuedSubmissionIds as string[];
            const byId = new Map(queueItems.map((i) => [i.id, i]));
            queueItems = ids
              .map((id) => byId.get(id))
              .filter((v): v is (typeof queueItems)[number] => Boolean(v));
            return { result: {} };
          }
          if (method === "thread/queue/delete") {
            assert.strictEqual(
              typeof p.queuedSubmissionId,
              "string",
              "thread/queue/delete must send queuedSubmissionId",
            );
            assert.strictEqual(p.id, undefined);
            const id = String(p.queuedSubmissionId);
            const existed = queueItems.some((item) => item.id === id);
            queueItems = queueItems.filter((item) => item.id !== id);
            return { result: { deleted: existed } };
          }
          if (method === "thread/queue/add") {
            assert.strictEqual(
              typeof p.clientUserMessageId,
              "string",
              "thread/queue/add must send clientUserMessageId",
            );
            const input = p.input as Array<Record<string, unknown>>;
            assert.ok(
              Array.isArray(input) &&
                input[0]?.type === "text" &&
                Array.isArray(input[0]?.text_elements),
              "thread/queue/add input must include text_elements array",
            );
            const added = {
              id: `q-added-${queueItems.length + 1}`,
              clientUserMessageId: String(p.clientUserMessageId),
              input,
              createdAt: "2026-12-11T10:02:00.000Z",
              updatedAt: "2026-12-11T10:02:00.000Z",
            };
            queueItems.push(added);
            return { result: { queuedSubmission: added } };
          }
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "thread/queue/start") {
            // Simulate cold-load race where `thread/resume` already started the head item.
            return {
              error: {
                code: -32000,
                message: "thread already has an active or pending turn",
              },
            };
          }
          if (method === "thread/turns/list") {
            return {
              result: {
                data: [{ id: "turn_auto_1", status: "inProgress" }],
              },
            };
          }
          if (method === "thread/read") {
            return {
              result: {
                thread: {
                  turns: [{ id: "turn_auto_1", status: "inProgress" }],
                },
              },
            };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_normal_1" } } };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    driver.setOnQueueStateChanged((_nativeId, snap) => {
      queueSnapshots.push(snap);
    });

    try {
      // 1. Cold inspection uses `queueQueryClient` (paginates without `thread/resume`).
      const coldSnap = await driver.getSessionQueue(threadId);
      assert.strictEqual(coldSnap.backend, "native");
      assert.strictEqual(coldSnap.paused, true);
      assert.strictEqual(coldSnap.pauseReason, "native_resumes_on_load");
      assert.strictEqual(coldSnap.canResume, true);
      assert.strictEqual(coldSnap.canEnqueue, false);
      assert.strictEqual(coldSnap.items.length, 3);
      assert.strictEqual(coldSnap.items[0].editable, true);
      assert.strictEqual(coldSnap.items[1].editable, false);
      assert.strictEqual(coldSnap.items[2].editable, false);
      assert.ok(coldSnap.items[2].attachmentSummary);
      assert.strictEqual(
        transports.every(
          (t) => !t.calls.some((c) => c.method === "thread/resume"),
        ),
        true,
        "cold queue inspection must never call thread/resume",
      );

      // 2. Cold sendMessage fails closed with queue_conflict while persisted queue is non-empty,
      //    and emits a refreshed queue_state snapshot so tabs show Start next / Clear.
      const snapsBeforeColdConflict = queueSnapshots.length;
      await assert.rejects(
        driver.sendMessage(threadId, { text: "Sneak past queue" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );
      assert.ok(
        queueSnapshots.length > snapsBeforeColdConflict &&
          queueSnapshots.at(-1)?.pauseReason === "native_resumes_on_load",
        "cold sendMessage queue_conflict must emit queue_state snapshot",
      );
      // Enqueue while cold also rejects with queue_conflict.
      await assert.rejects(
        driver.enqueueSessionMessage(threadId, { text: "Cold enqueue" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );

      // 3. Edit plain text succeeds; edit non-editable item rejects with queue_conflict.
      const edited = await driver.updateSessionQueueItem(
        threadId,
        "q1",
        "Edited first",
      );
      assert.strictEqual(edited.item.text, "Edited first");
      await assert.rejects(
        driver.updateSessionQueueItem(threadId, "q2", "Overwrite mention"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );

      // 4. Reorder and delete work on cold queue.
      const reordered = await driver.reorderSessionQueue(threadId, [
        "q3",
        "q1",
        "q2",
      ]);
      assert.deepStrictEqual(
        reordered.items.map((i) => i.id),
        ["q3", "q1", "q2"],
      );
      const afterDelete = await driver.deleteSessionQueueItem(threadId, "q2");
      assert.deepStrictEqual(
        afterDelete.items.map((i) => i.id),
        ["q3", "q1"],
      );

      // Deleting an already-gone item (`{ deleted: false }`) must return 404 queue_item_not_found.
      await assert.rejects(
        driver.deleteSessionQueueItem(threadId, "q2"),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "queue_item_not_found",
      );

      // 5. Per-item 65,536-char cap AND 900 KiB display budget truncate oversized items and mark them editable: false.
      forceLargePage = true;
      const hugeSnap = await driver.getSessionQueue(threadId);
      const hugeBytes = Buffer.byteLength(
        JSON.stringify(hugeSnap.items),
        "utf8",
      );
      assert.ok(
        hugeBytes <= 900 * 1024 + 4096,
        `expected truncated items near 900 KiB budget, got ${hugeBytes}`,
      );
      assert.strictEqual(
        hugeSnap.items.every(
          (item) => item.text.length <= 65_536 && item.editable === false,
        ),
        true,
      );
      forceLargePage = false;

      // 6. resumeSessionQueue on cold thread tolerates `already has an active or pending turn` race.
      const resumed = await driver.resumeSessionQueue(threadId);
      assert.strictEqual(resumed.paused, false);
      assert.strictEqual(resumed.canEnqueue, true);
      assert.strictEqual(driver.hasActiveManagedTurn(threadId), true);

      // 7. While runtime is active, enqueueSessionMessage calls `thread/queue/add`,
      //    and `thread/queue/changed` notification triggers debounced snapshot refresh.
      const enqueued = await driver.enqueueSessionMessage(threadId, {
        text: "Queued mid-turn",
      });
      assert.strictEqual(enqueued.item.text, "Queued mid-turn");
      const snapCountBeforeNotif = queueSnapshots.length;
      const activeTransport = transports[transports.length - 1];
      activeTransport.emitNotification("thread/queue/changed", { threadId });
      activeTransport.emitNotification("thread/queue/changed", { threadId });
      const notifDeadline = Date.now() + 1_000;
      while (
        queueSnapshots.length < snapCountBeforeNotif + 1 &&
        Date.now() < notifDeadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // Give one extra debounce window to confirm burst did not fire twice.
      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(
        queueSnapshots.length,
        snapCountBeforeNotif + 1,
        "burst thread/queue/changed notifications should debounce into one refresh",
      );

      // 8. Interrupting the turn marks queue as paused/interrupted when items remain,
      //    and clearSessionQueue deletes remaining items.
      await driver.interruptTurn(threadId);
      activeTransport.emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_auto_1", status: "interrupted" },
      });
      const pausedAfterStop = await driver.getSessionQueue(threadId);
      assert.strictEqual(pausedAfterStop.paused, true);
      assert.strictEqual(pausedAfterStop.pauseReason, "interrupted");

      const cleared = await driver.clearSessionQueue(threadId);
      assert.strictEqual(cleared.items.length, 0);
      assert.strictEqual(cleared.paused, false);
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver emits refreshed queue_state (canEnqueue: true) when a viewed cold thread starts a managed turn", async () => {
    const threadId = "00000000-0000-4000-8000-000000000989";
    await writeRollout(
      tmpDir,
      threadId,
      "Codex viewed cold-to-running queue refresh",
    );

    const queueSnapshots: SessionQueueSnapshot[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/queue/list") {
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/resume") {
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_live_1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    driver.setOnQueueStateChanged((_nativeId, snapshot) => {
      queueSnapshots.push(snapshot);
    });

    try {
      driver.watchSession(threadId);
      const coldSnap = await driver.getSessionQueue(threadId);
      assert.strictEqual(coldSnap.canEnqueue, false);

      await driver.sendMessage(threadId, { text: "Start turn on cold thread" });

      const deadline = Date.now() + 1_000;
      while (
        !queueSnapshots.some((snap) => snap.canEnqueue === true) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const latest = queueSnapshots.at(-1);
      assert.ok(
        latest &&
          latest.canEnqueue === true &&
          latest.revision > coldSnap.revision,
        `expected viewed thread to emit refreshed queue_state with canEnqueue=true, got ${JSON.stringify(latest)}`,
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver scenarios 2, 3, 4 & older CLI: thread/settings/update strict enforcement before queue/start & queue/add, failed upgrade rollback, and -32601 unsupported latch", async () => {
    const threadId = "00000000-0000-4000-8000-000000000982";
    await writeRollout(tmpDir, threadId, "Codex permission queue scenarios");

    let settingsUpdateMode: "ok" | "fail-error" | "unsupported" = "ok";
    let queueRpcUnsupported = false;
    const daemonLoaded = true;
    const calls: RpcCallRecord[] = [];
    const transports: ScriptedTransport[] = [];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => daemonLoaded,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          calls.push({ method, params });
          if (method === "thread/loaded/list") {
            return { result: { data: [threadId] } };
          }
          if (method === "thread/read") {
            return {
              result: {
                thread: {
                  id: threadId,
                  status: { type: "idle" },
                  turns: [],
                },
              },
            };
          }
          if (method === "thread/resume") {
            return {
              result: {
                model: "gpt-6.2-astra",
                reasoningEffort: "medium",
                approvalPolicy: "never",
                sandbox: { type: "dangerFullAccess" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "thread/settings/update") {
            if (settingsUpdateMode === "fail-error") {
              return { error: { code: -32000, message: "policy rejected" } };
            }
            if (settingsUpdateMode === "unsupported") {
              return { error: { code: -32601, message: "Method not found" } };
            }
            return { result: {} };
          }
          if (method.startsWith("thread/queue/")) {
            if (queueRpcUnsupported) {
              return { error: { code: -32601, message: "Method not found" } };
            }
            if (method === "thread/queue/list") {
              return {
                result: {
                  data: [
                    {
                      id: "dq1",
                      input: [{ type: "text", text: "Queued daemon task" }],
                      createdAt: "2026-12-11T10:00:00.000Z",
                      updatedAt: "2026-12-11T10:00:00.000Z",
                    },
                  ],
                  nextCursor: null,
                },
              };
            }
            if (method === "thread/queue/add") {
              return {
                result: {
                  queuedSubmission: {
                    id: "dq2",
                    clientUserMessageId: (
                      params as { clientUserMessageId?: string }
                    ).clientUserMessageId,
                    input: (params as { input: unknown[] }).input,
                    createdAt: "2026-12-11T10:00:01.000Z",
                    updatedAt: "2026-12-11T10:00:01.000Z",
                  },
                },
              };
            }
            if (method === "thread/queue/start") {
              return { result: { turn: { id: "turn_started_from_queue" } } };
            }
            return { result: {} };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_after_rollback" } } };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // Scenario 2: Permission downgrade while cold (deferred), then resumeSessionQueue
      // attaches to daemon-loaded thread and MUST call `thread/settings/update`
      // strictly BEFORE `thread/queue/start` (failing closed when settings update errors).
      await driver.updateSessionConfig(threadId, {
        permissionMode: "read-only",
      });
      settingsUpdateMode = "fail-error";
      await assert.rejects(
        driver.resumeSessionQueue(threadId),
        (err: unknown) => err instanceof AgentControlError,
      );
      assert.strictEqual(
        calls.some((c) => c.method === "thread/queue/start"),
        false,
        "thread/queue/start must NOT run when thread/settings/update fails",
      );

      // Scenario 3: Adding to an idle loaded Codex thread with pending permission
      // downgrade enforces strict `thread/settings/update` BEFORE `thread/queue/add`.
      await assert.rejects(
        driver.enqueueSessionMessage(threadId, {
          text: "Would wake idle thread",
        }),
        (err: unknown) => err instanceof AgentControlError,
      );
      assert.strictEqual(
        calls.some((c) => c.method === "thread/queue/add"),
        false,
        "thread/queue/add must NOT run when pending permission downgrade fails",
      );

      // Once `thread/settings/update` succeeds, `thread/queue/add` runs right after it.
      settingsUpdateMode = "ok";
      const addIdxBefore = calls.length;
      await driver.enqueueSessionMessage(threadId, { text: "Safe queued msg" });
      const addedCalls = calls.slice(addIdxBefore).map((c) => c.method);
      assert.ok(
        addedCalls.indexOf("thread/settings/update") >= 0 &&
          addedCalls.indexOf("thread/settings/update") <
            addedCalls.indexOf("thread/queue/add"),
        `expected thread/settings/update before thread/queue/add, got ${addedCalls.join(", ")}`,
      );

      // Scenario 4: Failed permission upgrade on live idle runtime rolls back
      // `pendingConfigOverrides` so a subsequent turn does NOT apply the failed upgrade.
      settingsUpdateMode = "fail-error";
      await assert.rejects(
        driver.updateSessionConfig(threadId, {
          permissionMode: "full-access",
        }),
        (err: unknown) => err instanceof AgentControlError,
      );
      settingsUpdateMode = "ok";
      const callsBeforeResume = calls.length;
      await driver.resumeSessionQueue(threadId);
      const settingsAfterRollback = calls
        .slice(callsBeforeResume)
        .filter((c) => c.method === "thread/settings/update");
      assert.strictEqual(
        settingsAfterRollback.length,
        0,
        "rolled-back permission upgrade must not linger or apply on later resume",
      );

      const activeTransport = transports[transports.length - 1];
      activeTransport.emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_started_from_queue", status: "completed" },
      });

      // Older CLI: `thread/settings/update` returning -32601 in eager `updateSessionConfig`
      // does not throw (defers cleanly), while `thread/queue/*` returning -32601 latches
      // `capabilities.queueMessage = false`.
      settingsUpdateMode = "unsupported";
      const deferredSnap = await driver.updateSessionConfig(threadId, {
        effort: "high",
      });
      assert.strictEqual(deferredSnap.config?.effort, "high");

      queueRpcUnsupported = true;
      const unsupportedSnap = await driver.getSessionQueue(threadId);
      assert.strictEqual(unsupportedSnap.writable, false);
      assert.strictEqual(unsupportedSnap.items.length, 0);
      const sessionAfterLatch = await driver.getSession(threadId);
      assert.strictEqual(sessionAfterLatch?.capabilities.queueMessage, false);
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver Round 1 fixes: enqueue idempotency reconciliation, post-add list fallback, idle loaded non-interrupted pause state, concurrent config race, ensureThreadRuntime isolation, and rejected pre-turn fork sidecar rollback", async () => {
    const threadId = "00000000-0000-4000-8000-000000000983";
    await writeRollout(tmpDir, threadId, "Codex R1 regression thread");

    // 1. Reconcile duplicate clientRequestId against queue/list & turns/list,
    //    reject mismatched text with idempotency_conflict, and tolerate post-add list failure.
    const queueList: Array<Record<string, unknown>> = [];
    let recentTurns: Array<Record<string, unknown>> = [];
    let failNextListAfterAdd = false;
    let armFailAfterAdd = false;
    let addCalls = 0;
    let releaseSlowConfig!: () => void;
    let slowConfigActive = false;
    const callOrder: string[] = [];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => true,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params ?? {}) as Record<string, unknown>;
          callOrder.push(method);
          if (method === "thread/loaded/list") {
            return { result: { data: [threadId] } };
          }
          if (method === "thread/read") {
            return {
              result: {
                thread: {
                  id: threadId,
                  status: { type: "idle" },
                  turns: [],
                },
              },
            };
          }
          if (method === "thread/resume") {
            return {
              result: {
                model: "gpt-6.2-astra",
                reasoningEffort: "medium",
                approvalPolicy: "never",
                sandbox: { type: "dangerFullAccess" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "thread/settings/update") {
            if (slowConfigActive) {
              slowConfigActive = false;
              return new Promise((resolve) => {
                releaseSlowConfig = () => resolve({ result: {} });
              });
            }
            return { result: {} };
          }
          if (method === "thread/queue/list") {
            if (failNextListAfterAdd) {
              failNextListAfterAdd = false;
              return {
                error: { code: -32000, message: "transient list failure" },
              };
            }
            return { result: { data: queueList, nextCursor: null } };
          }
          if (method === "thread/queue/add") {
            addCalls += 1;
            if (armFailAfterAdd) {
              armFailAfterAdd = false;
              failNextListAfterAdd = true;
            }
            const added = {
              id: `sub-${addCalls}`,
              clientUserMessageId: String(p.clientUserMessageId),
              input: p.input,
            };
            queueList.push(added);
            return { result: { queuedSubmission: added } };
          }
          if (method === "thread/turns/list") {
            return { result: { data: recentTurns } };
          }
          if (method === "thread/queue/start") {
            return { result: { turn: { id: "turn_started_1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // First enqueue succeeds even if post-add `thread/queue/list` transiently fails.
      // Arm failure only when `thread/queue/add` executes (so pre-add reconciliation
      // `thread/queue/list` succeeds and the post-add `thread/queue/list` is the one that fails).
      armFailAfterAdd = true;
      const first = await driver.enqueueSessionMessage(threadId, {
        text: "Idempotent prompt",
        clientRequestId: "cid-11111111",
      });
      assert.strictEqual(addCalls, 1);
      assert.strictEqual(first.item.id, "sub-1");

      // Idle loaded non-interrupted thread with queued items reports paused: false (never native_resumes_on_load).
      const loadedIdleSnap = await driver.getSessionQueue(threadId);
      assert.strictEqual(loadedIdleSnap.paused, false);
      assert.strictEqual(loadedIdleSnap.pauseReason, undefined);
      assert.strictEqual(loadedIdleSnap.canResume, true);

      // Retry with same clientRequestId reconciles against `thread/queue/list` without second add.
      const dedupedInQueue = await driver.enqueueSessionMessage(threadId, {
        text: "Idempotent prompt",
        clientRequestId: "cid-11111111",
      });
      assert.strictEqual(addCalls, 1);
      assert.strictEqual(dedupedInQueue.deduplicated, true);
      assert.strictEqual(dedupedInQueue.item.id, "sub-1");

      // Retry with same clientRequestId + different text rejects with idempotency_conflict.
      await assert.rejects(
        driver.enqueueSessionMessage(threadId, {
          text: "Different text",
          clientRequestId: "cid-11111111",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "idempotency_conflict",
      );

      // If Codex already drained the queued item into a turn, retry reconciles via `thread/turns/list`.
      queueList.length = 0;
      recentTurns = [
        {
          id: "turn_drained",
          status: "completed",
          items: [
            {
              type: "userMessage",
              id: "um-1",
              clientId: "cid-11111111",
              content: [
                { type: "text", text: "Idempotent prompt", text_elements: [] },
              ],
            },
          ],
        },
      ];
      const dedupedInTurn = await driver.enqueueSessionMessage(threadId, {
        text: "Idempotent prompt",
        clientRequestId: "cid-11111111",
      });
      assert.strictEqual(addCalls, 1);
      assert.strictEqual(dedupedInTurn.deduplicated, true);
      assert.strictEqual(dedupedInTurn.item.id, "um-1");

      // Concurrent permission downgrade in `updateSessionConfig` blocks `enqueueSessionMessage` until settled.
      slowConfigActive = true;
      const cfgPromise = driver.updateSessionConfig(threadId, {
        permissionMode: "read-only",
      });
      // Let config reach `thread/settings/update`.
      await new Promise((r) => setTimeout(r, 15));
      let enqueueResolved = false;
      const enqPromise = driver
        .enqueueSessionMessage(threadId, { text: "Wait for downgrade" })
        .then((res) => {
          enqueueResolved = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(
        enqueueResolved,
        false,
        "enqueueSessionMessage must wait for concurrent updateSessionConfig",
      );
      releaseSlowConfig();
      await Promise.all([cfgPromise, enqPromise]);
      assert.strictEqual(enqueueResolved, true);
    } finally {
      driver.dispose();
    }

    // 2. Rejected pre-turn fork permission upgrade must restore the disk sidecar (verified by fresh driver).
    const forkId = "00000000-0000-4000-8000-000000000984";
    const forkWorkspace = path.join(tmpDir, "fork-workspace");
    await fs.mkdir(forkWorkspace, { recursive: true });
    const forkWorkspaceReal = await fs.realpath(forkWorkspace);
    const forkWorkspaceStat = await fs.lstat(forkWorkspaceReal, {
      bigint: true,
    });
    const sessionsDayDir = path.join(tmpDir, "sessions", "2026", "12", "11");
    await fs.mkdir(sessionsDayDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionsDayDir, `rollout-2026-12-11T10-00-00-${forkId}.jsonl`),
      JSON.stringify({
        timestamp: "2026-12-11T10:00:00.000Z",
        type: "session_meta",
        payload: {
          id: forkId,
          timestamp: "2026-12-11T10:00:00.000Z",
          cwd: forkWorkspaceReal,
          source: "cli",
          forked_from_id: threadId,
        },
      }) + "\n",
      "utf8",
    );
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const sidecarPath = path.join(sidecarDir, `${forkId}.json`);
    await fs.writeFile(
      sidecarPath,
      JSON.stringify({
        safePermissionMode: "read-only",
        explicitPermissionMode: "read-only",
        baseSize: 0,
        forkedFrom: `codex:${threadId}`,
        canonicalCwd: forkWorkspaceReal,
        cwdIdentity: {
          canonicalPath: forkWorkspaceReal,
          dev: forkWorkspaceStat.dev.toString(),
          ino: forkWorkspaceStat.ino.toString(),
        },
        createdAt: "2026-12-11T10:00:00.000Z",
      }),
      "utf8",
    );

    const forkTransports: ScriptedTransport[] = [];
    const forkDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/queue/list") {
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/resume") {
            return {
              result: {
                approvalPolicy: "on-request",
                sandbox: { type: "readOnly" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "thread/settings/update") {
            return { error: { code: -32000, message: "upgrade rejected" } };
          }
          if (method === "thread/queue/start") {
            return { result: {} };
          }
          return { result: {} };
        });
        forkTransports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      // Load the fork runtime via resumeSessionQueue (empty queue -> idle loaded runtime).
      await forkDriver.resumeSessionQueue(forkId);
      assert.ok(forkTransports.length >= 1);
      await assert.rejects(
        forkDriver.updateSessionConfig(forkId, {
          permissionMode: "full-access",
        }),
        (err: unknown) => err instanceof AgentControlError,
      );
      // Disk sidecar must still contain "read-only", NOT the rejected "full-access"!
      const diskSidecar = JSON.parse(
        await fs.readFile(sidecarPath, "utf8"),
      ) as {
        safePermissionMode?: string;
        explicitPermissionMode?: string;
      };
      assert.strictEqual(diskSidecar.safePermissionMode, "read-only");
      assert.strictEqual(diskSidecar.explicitPermissionMode, "read-only");
    } finally {
      forkDriver.dispose();
    }

    // 3. Guarded cold sendMessage (skipColdQueueCheck: false) must NOT coalesce onto
    //    an unguarded resumeSessionQueue (skipColdQueueCheck: true) runtime acquisition.
    const isoId = "00000000-0000-4000-8000-000000000985";
    await writeRollout(tmpDir, isoId, "Coalesce isolation thread");
    let releaseResume!: () => void;
    let resumeStartedResolve!: () => void;
    const resumeStarted = new Promise<void>((r) => {
      resumeStartedResolve = r;
    });
    const isoDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/queue/list") {
            return {
              result: {
                data: [
                  {
                    id: "iso-q1",
                    input: [{ type: "text", text: "Persisted queued item" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "thread/resume") {
            resumeStartedResolve();
            return new Promise((resolve) => {
              releaseResume = () =>
                resolve({
                  result: { thread: { status: { type: "idle" } } },
                });
            });
          }
          if (method === "thread/queue/start") {
            return { result: { turn: { id: "turn_iso_1" } } };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_iso_send" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      const resumeP = isoDriver.resumeSessionQueue(isoId);
      await resumeStarted;
      // Concurrent sendMessage with mode="start" must NOT race ahead of
      // `resumeSessionQueue`'s `thread/queue/start` — it must fail closed with
      // `409 queue_conflict` while the queue start is in flight!
      const sendP = isoDriver.sendMessage(isoId, {
        text: "Concurrent cold send",
        mode: "start",
      });
      await assert.rejects(
        sendP,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );
      releaseResume();
      await resumeP;
    } finally {
      isoDriver.dispose();
    }
  });

  test("Round 2 fixes: sync updateSessionConfig registration, pre-turn fork write-after-RPC + eviction on disk failure, Codex v0.180.0 error mappings, cold queue-empty reconciliation, and fail-closed turns/list reconciliation", async () => {
    // 1. `updateSessionConfig` registers into `activeConfigUpdates` synchronously BEFORE
    //    `checkCliAvailable()` resolves, so an immediately started `enqueueSessionMessage`
    //    (whose own CLI check resolves immediately) still waits for the permission downgrade!
    const syncId = "00000000-0000-4000-8000-000000000986";
    await writeRollout(tmpDir, syncId, "Sync config registration thread");
    let holdNextCliCheck = false;
    let releaseCliCheck: (() => void) | undefined;
    const rpcOrder: string[] = [];
    const syncDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => {
        if (holdNextCliCheck) {
          holdNextCliCheck = false;
          await new Promise<void>((resolve) => {
            releaseCliCheck = resolve;
          });
        }
        return true;
      },
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          rpcOrder.push(method);
          if (method === "thread/queue/list") {
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/resume") {
            return {
              result: {
                approvalPolicy: "never",
                sandbox: { type: "dangerFullAccess" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "thread/settings/update") {
            return { result: {} };
          }
          if (method === "thread/queue/add") {
            const p = params as {
              input?: Array<{ text?: string }>;
              clientUserMessageId?: string;
            };
            return {
              result: {
                queuedSubmission: {
                  id: "sub-sync-1",
                  clientUserMessageId: p.clientUserMessageId,
                  input: p.input ?? [],
                },
              },
            };
          }
          if (method === "thread/queue/start") {
            return { result: {} };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      // Load runtime once while CLI check is fast.
      await syncDriver.resumeSessionQueue(syncId);
      // Force CLI probe re-check on the next config update and hold ONLY its probe,
      // while enqueueSessionMessage's own CLI probe resolves immediately.
      (syncDriver as unknown as { cliAvailable?: boolean }).cliAvailable =
        undefined;
      holdNextCliCheck = true;
      rpcOrder.length = 0;

      const cfgP = syncDriver.updateSessionConfig(syncId, {
        permissionMode: "read-only",
      });
      // Immediately enqueue without yielding — must STILL wait for cfgP!
      let enqDone = false;
      const enqP = syncDriver
        .enqueueSessionMessage(syncId, { text: "Must wait for sync cfg" })
        .then((res) => {
          enqDone = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(
        enqDone,
        false,
        "enqueueSessionMessage must wait even while updateSessionConfig is awaiting checkCliAvailable",
      );
      releaseCliCheck?.();
      await Promise.all([cfgP, enqP]);
      const settingsIdx = rpcOrder.indexOf("thread/settings/update");
      const addIdx = rpcOrder.indexOf("thread/queue/add");
      assert.ok(
        settingsIdx >= 0 && addIdx > settingsIdx,
        `expected thread/settings/update before thread/queue/add, got: ${rpcOrder.join(", ")}`,
      );
    } finally {
      syncDriver.dispose();
    }

    // 2. Pre-turn fork on idle loaded runtime:
    //    (a) Rejected `thread/settings/update` NEVER writes `"full-access"` to the sidecar file
    //        even DURING the RPC (no speculative disk write before acceptance).
    //    (b) If `persistForkSidecar` fails after `thread/settings/update` succeeds, the diverged
    //        idle runtime is closed/evicted so subsequent turns reload strictly from disk.
    const forkId = "00000000-0000-4000-8000-000000000987";
    const forkWorkspace = path.join(tmpDir, "fork-r2-ws");
    await fs.mkdir(forkWorkspace, { recursive: true });
    const forkWsReal = await fs.realpath(forkWorkspace);
    const forkWsStat = await fs.lstat(forkWsReal, { bigint: true });
    const sessionsDayDir = path.join(tmpDir, "sessions", "2026", "12", "11");
    await fs.mkdir(sessionsDayDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionsDayDir, `rollout-2026-12-11T10-05-00-${forkId}.jsonl`),
      JSON.stringify({
        timestamp: "2026-12-11T10:05:00.000Z",
        type: "session_meta",
        payload: {
          id: forkId,
          timestamp: "2026-12-11T10:05:00.000Z",
          cwd: forkWsReal,
          source: "cli",
          forked_from_id: syncId,
        },
      }) + "\n",
      "utf8",
    );
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const sidecarPath = path.join(sidecarDir, `${forkId}.json`);
    await fs.writeFile(
      sidecarPath,
      JSON.stringify({
        safePermissionMode: "read-only",
        explicitPermissionMode: "read-only",
        baseSize: 0,
        forkedFrom: `codex:${syncId}`,
        canonicalCwd: forkWsReal,
        cwdIdentity: {
          canonicalPath: forkWsReal,
          dev: forkWsStat.dev.toString(),
          ino: forkWsStat.ino.toString(),
        },
        createdAt: "2026-12-11T10:05:00.000Z",
      }),
      "utf8",
    );

    let settingsReject = true;
    let sidecarModeDuringRpc: string | undefined;
    const forkTransports: ScriptedTransport[] = [];
    const forkDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport(async (method) => {
          if (method === "thread/queue/list") {
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/resume") {
            return {
              result: {
                approvalPolicy: "on-request",
                sandbox: { type: "readOnly" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "thread/settings/update") {
            const onDisk = JSON.parse(
              await fs.readFile(sidecarPath, "utf8"),
            ) as { explicitPermissionMode?: string };
            sidecarModeDuringRpc = onDisk.explicitPermissionMode;
            if (settingsReject) {
              return { error: { code: -32000, message: "denied" } };
            }
            return { result: {} };
          }
          if (method === "thread/queue/start") {
            return { result: {} };
          }
          return { result: {} };
        });
        forkTransports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      await forkDriver.resumeSessionQueue(forkId);
      // (a) During RPC, disk sidecar must STILL be "read-only" (never speculatively written).
      await assert.rejects(
        forkDriver.updateSessionConfig(forkId, {
          permissionMode: "full-access",
        }),
        (err: unknown) => err instanceof AgentControlError,
      );
      assert.strictEqual(sidecarModeDuringRpc, "read-only");

      // (b) When `thread/settings/update` succeeds but `persistForkSidecar` fails,
      //     the diverged idle runtime must be closed/evicted!
      settingsReject = false;
      (
        forkDriver as unknown as {
          persistForkSidecar: () => Promise<void>;
        }
      ).persistForkSidecar = async () => {
        throw new Error("ENOSPC disk full");
      };
      await assert.rejects(
        forkDriver.updateSessionConfig(forkId, {
          permissionMode: "full-access",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      assert.strictEqual(
        (
          forkDriver as unknown as { runtimes: Map<string, unknown> }
        ).runtimes.has(forkId),
        false,
        "diverged idle runtime must be evicted when sidecar persistence fails",
      );
    } finally {
      forkDriver.dispose();
    }

    // 3. Exact Codex v0.180.0 error-string mappings + cold queue-empty reconciliation
    //    (both head-consumed -> success AND head-deleted -> 409 queue_conflict) +
    //    fail-closed `reconcileCodexEnqueueClientRequestId` on `thread/turns/list` timeout.
    const errId = "00000000-0000-4000-8000-000000000988";
    await writeRollout(tmpDir, errId, "Codex v0.180.0 error mapping thread");
    let preListItems: Array<Record<string, unknown>> = [
      {
        id: "head-1",
        clientUserMessageId: "cid-head-1",
        input: [
          { type: "text", text: "Sole queued prompt", text_elements: [] },
        ],
      },
    ];
    let turnsListBehavior: "consumed" | "empty" | "timeout" = "consumed";
    let addCallCount = 0;

    const errDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/queue/list") {
            return { result: { data: preListItems, nextCursor: null } };
          }
          if (method === "thread/resume") {
            // Simulate cold `thread/resume` consuming the sole queued item before `thread/queue/start`.
            preListItems = [];
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "thread/queue/start") {
            return {
              error: { code: -32000, message: "queue is empty" },
            };
          }
          if (method === "thread/turns/list") {
            if (turnsListBehavior === "timeout") {
              return {
                error: { code: -32001, message: "request timed out" },
              };
            }
            if (turnsListBehavior === "empty") {
              return { result: { data: [] } };
            }
            return {
              result: {
                data: [
                  {
                    id: "turn_head_ran",
                    status: "completed",
                    items: [
                      {
                        type: "userMessage",
                        id: "um-head-1",
                        clientId: "cid-head-1",
                        content: [{ type: "text", text: "Sole queued prompt" }],
                      },
                    ],
                  },
                ],
              },
            };
          }
          if (method === "thread/queue/update") {
            return {
              error: {
                code: -32000,
                message: "queued submission not found: q-missing",
              },
            };
          }
          if (method === "thread/queue/reorder") {
            return {
              error: {
                code: -32000,
                message:
                  "queue reorder must include every queued submission exactly once",
              },
            };
          }
          if (method === "thread/queue/add") {
            addCallCount += 1;
            return {
              result: {
                queuedSubmission: {
                  id: `sub-${addCallCount}`,
                  input: [{ type: "text", text: "Should not run" }],
                },
              },
            };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      // (a) Cold resume where sole head item already ran -> reconciles cleanly as success!
      const resumed = await errDriver.resumeSessionQueue(errId);
      assert.strictEqual(resumed.items.length, 0);

      // (b) Exact v0.180.0 `thread/queue/update` missing-item error -> 404 queue_item_not_found.
      await assert.rejects(
        errDriver.updateSessionQueueItem(errId, "q-missing", "edited"),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "queue_item_not_found",
      );

      // (c) Exact v0.180.0 `thread/queue/reorder` mismatch error -> 409 queue_conflict.
      await assert.rejects(
        errDriver.reorderSessionQueue(errId, ["stale-id"]),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );

      // (d) Transient `thread/turns/list` timeout during retry reconciliation ->
      //     fails closed with `uncertainDispatch: true` and MUST NOT issue `thread/queue/add`!
      turnsListBehavior = "timeout";
      await assert.rejects(
        errDriver.enqueueSessionMessage(errId, {
          text: "Uncertain retry",
          clientRequestId: "cid-retry-timeout",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable" &&
          err.uncertainDispatch === true,
      );
      assert.strictEqual(
        addCallCount,
        0,
        "thread/queue/add must NOT be called when turns/list reconciliation fails transiently",
      );
    } finally {
      errDriver.dispose();
    }

    // (e) Cold resume where head was concurrently DELETED (not in recent turns) ->
    //     must NOT claim success; must throw 409 queue_conflict!
    const clearedId = "00000000-0000-4000-8000-000000000989";
    await writeRollout(tmpDir, clearedId, "Codex concurrently cleared thread");
    let clearedList: Array<Record<string, unknown>> = [
      {
        id: "del-head-1",
        clientUserMessageId: "cid-del-head-1",
        input: [{ type: "text", text: "Deleted elsewhere" }],
      },
    ];
    const clearedDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/queue/list") {
            return { result: { data: clearedList, nextCursor: null } };
          }
          if (method === "thread/resume") {
            clearedList = [];
            return { result: { thread: { status: { type: "idle" } } } };
          }
          if (method === "thread/queue/start") {
            return { error: { code: -32000, message: "queue is empty" } };
          }
          if (method === "thread/turns/list") {
            return { result: { data: [] } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      await assert.rejects(
        clearedDriver.resumeSessionQueue(clearedId),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );
    } finally {
      clearedDriver.dispose();
    }

    // (f) Round 3 hardening checks:
    //     1. Cold resume `queue is empty` with an older turn sharing identical text ("continue")
    //        but a DIFFERENT `clientId` must NOT falsely match as success -> must throw `409 queue_conflict`!
    //     2. Two overlapping `resumeSessionQueue` calls reject the second with `409 queue_conflict`
    //        so the first settling cannot clear `inFlightQueueStarts` early.
    //     3. Ambiguous timeout on `thread/settings/update` evicts the idle managed runtime + snapshot.
    const r3Id = "00000000-0000-4000-8000-000000000990";
    await writeRollout(tmpDir, r3Id, "Codex R3 hardening thread");
    let r3List: Array<Record<string, unknown>> = [
      {
        id: "r3-head",
        clientUserMessageId: "cid-new-continue",
        input: [{ type: "text", text: "continue" }],
      },
    ];
    let holdStartRpc = false;
    let releaseStartRpc: (() => void) | undefined;
    let startRpcStartedResolve!: () => void;
    const startRpcStarted = new Promise<void>((r) => {
      startRpcStartedResolve = r;
    });
    const r3Driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/queue/list") {
            return { result: { data: r3List, nextCursor: null } };
          }
          if (method === "thread/resume") {
            r3List = [];
            return {
              result: {
                approvalPolicy: "on-request",
                sandbox: { type: "readOnly" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "thread/queue/start") {
            if (holdStartRpc) {
              startRpcStartedResolve();
              return new Promise((resolve) => {
                releaseStartRpc = () =>
                  resolve({ result: { turn: { id: "turn_r3_ok" } } });
              });
            }
            return { error: { code: -32000, message: "queue is empty" } };
          }
          if (method === "thread/turns/list") {
            return {
              result: {
                data: [
                  {
                    id: "turn_old_continue",
                    status: "completed",
                    items: [
                      {
                        type: "userMessage",
                        id: "um-old",
                        clientId: "cid-old-different",
                        content: [{ type: "text", text: "continue" }],
                      },
                    ],
                  },
                ],
              },
            };
          }
          if (method === "thread/settings/update") {
            return { error: { code: -32001, message: "request timed out" } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      // Mismatched clientId with identical text "continue" must reject with 409 queue_conflict!
      await assert.rejects(
        r3Driver.resumeSessionQueue(r3Id),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );

      // Ambiguous `thread/settings/update` timeout evicts the managed runtime + cached config snapshot!
      assert.strictEqual(
        (
          r3Driver as unknown as { runtimes: Map<string, unknown> }
        ).runtimes.has(r3Id),
        true,
      );
      await assert.rejects(
        r3Driver.updateSessionConfig(r3Id, { permissionMode: "full-access" }),
        (err: unknown) => err instanceof AgentControlError,
      );
      assert.strictEqual(
        (
          r3Driver as unknown as { runtimes: Map<string, unknown> }
        ).runtimes.has(r3Id),
        false,
        "ambiguous thread/settings/update failure must evict managed runtime",
      );

      // Overlapping Start next rejects the second call with 409 queue_conflict.
      holdStartRpc = true;
      const firstStart = r3Driver.resumeSessionQueue(r3Id);
      await startRpcStarted;
      await assert.rejects(
        r3Driver.resumeSessionQueue(r3Id),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
      );
      releaseStartRpc?.();
      await firstStart;
    } finally {
      r3Driver.dispose();
    }
  });

  test("Copilot PR review fixes: strict fork sidecar check on enqueue & serialized native queue reads/mutations", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-codex-queue-copilot-"),
    );
    try {
      const sessionsDayDir = path.join(tmpDir, "sessions", "2026", "12", "29");
      await fs.mkdir(sessionsDayDir, { recursive: true });

      // 1. Malformed pre-turn fork sidecar MUST fail closed on enqueueSessionMessage
      //    instead of attaching to the shared daemon!
      const badForkId = "00000000-0000-4000-8000-000000000991";
      await fs.writeFile(
        path.join(
          sessionsDayDir,
          `rollout-2026-12-29T10-00-00-${badForkId}.jsonl`,
        ),
        JSON.stringify({
          timestamp: "2026-12-29T10:00:00.000Z",
          type: "session_meta",
          payload: {
            id: badForkId,
            timestamp: "2026-12-29T10:00:00.000Z",
            cwd: tmpDir,
            source: "cli",
            forked_from_id: "00000000-0000-4000-8000-000000000990",
          },
        }) + "\n",
        "utf8",
      );
      const sidecarDir = path.join(tmpDir, ".podium-forks");
      await fs.mkdir(sidecarDir, { recursive: true });
      await fs.writeFile(
        path.join(sidecarDir, `${badForkId}.json`),
        "{ malformed json",
        "utf8",
      );

      let daemonRequests = 0;
      const badForkDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => true,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport(() => {
            if (opts.mode === "daemon") {
              daemonRequests += 1;
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      try {
        await assert.rejects(
          badForkDriver.enqueueSessionMessage(badForkId, {
            text: "Must not attach to daemon with corrupt sidecar",
          }),
          (err: unknown) =>
            err instanceof AgentControlError &&
            err.code === "workspace_forbidden",
        );
        assert.strictEqual(
          daemonRequests,
          0,
          "enqueueSessionMessage must never attach to daemon when fork sidecar is malformed",
        );
      } finally {
        badForkDriver.dispose();
      }

      // 2. Overlapping getSessionQueue read and deleteSessionQueueItem mutation
      //    are serialized per thread so a slower read never overwrites a newer
      //    mutation with an obsolete item list at a higher revision.
      const serId = "00000000-0000-4000-8000-000000000992";
      await fs.writeFile(
        path.join(sessionsDayDir, `rollout-2026-12-29T10-05-00-${serId}.jsonl`),
        JSON.stringify({
          timestamp: "2026-12-29T10:05:00.000Z",
          type: "session_meta",
          payload: {
            id: serId,
            timestamp: "2026-12-29T10:05:00.000Z",
            cwd: tmpDir,
            source: "cli",
          },
        }) + "\n",
        "utf8",
      );

      let queuedItems = [
        {
          id: "cx-ser-1",
          input: [{ type: "text", text: "Queued before delete" }],
          createdAt: "2026-12-29T10:05:01.000Z",
          updatedAt: "2026-12-29T10:05:01.000Z",
        },
      ];
      let releaseFirstList: (() => void) | undefined;
      let listCallCount = 0;
      let markFirstListStarted!: () => void;
      const firstListReady = new Promise<void>((resolve) => {
        markFirstListStarted = resolve;
      });

      const emittedSnapshots: Array<{ revision: number; ids: string[] }> = [];
      const serDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport(async (method, params) => {
            if (method === "thread/queue/list") {
              listCallCount += 1;
              if (listCallCount === 1) {
                markFirstListStarted();
                await new Promise<void>((resolve) => {
                  releaseFirstList = resolve;
                });
              }
              return { result: { data: queuedItems.map((i) => ({ ...i })) } };
            }
            if (method === "thread/queue/delete") {
              const id = (params as { queuedSubmissionId?: string })
                ?.queuedSubmissionId;
              queuedItems = queuedItems.filter((i) => i.id !== id);
              return { result: { deleted: true } };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      serDriver.setOnQueueStateChanged((nativeId, snapshot) => {
        if (nativeId === serId) {
          emittedSnapshots.push({
            revision: snapshot.revision,
            ids: snapshot.items.map((i) => i.id),
          });
        }
      });
      try {
        const readP = serDriver.getSessionQueue(serId, { bumpRevision: true });
        await firstListReady;
        // Start delete while the read is still blocked on thread/queue/list.
        const deleteP = serDriver.deleteSessionQueueItem(serId, "cx-ser-1");
        // Yield a tick to verify delete waits behind the serialized read chain.
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(
          queuedItems.length,
          1,
          "delete must wait behind in-flight read on the same thread",
        );

        releaseFirstList?.();
        const [readSnap, deleteSnap] = await Promise.all([readP, deleteP]);
        assert.deepStrictEqual(
          readSnap.items.map((i) => i.id),
          ["cx-ser-1"],
        );
        assert.deepStrictEqual(deleteSnap.items, []);
        assert.ok(
          deleteSnap.revision > readSnap.revision,
          `delete revision (${deleteSnap.revision}) must be strictly greater than earlier read revision (${readSnap.revision})`,
        );
        assert.deepStrictEqual(emittedSnapshots.at(-1), {
          revision: deleteSnap.revision,
          ids: [],
        });
      } finally {
        serDriver.dispose();
      }

      // 3. Cold sendMessage hitting a persisted queue MUST NOT deadlock with a
      //    concurrent resumeSessionQueue holding `queueChains` while waiting on
      //    `pendingRuntimes` (lock-order inversion regression test).
      const dlId = "00000000-0000-4000-8000-000000000993";
      await fs.writeFile(
        path.join(sessionsDayDir, `rollout-2026-12-29T10-10-00-${dlId}.jsonl`),
        JSON.stringify({
          timestamp: "2026-12-29T10:10:00.000Z",
          type: "session_meta",
          payload: {
            id: dlId,
            timestamp: "2026-12-29T10:10:00.000Z",
            cwd: tmpDir,
            source: "cli",
          },
        }) + "\n",
        "utf8",
      );

      let releaseGuardList: (() => void) | undefined;
      let markGuardListStarted!: () => void;
      const guardListStarted = new Promise<void>((resolve) => {
        markGuardListStarted = resolve;
      });
      let dlListCount = 0;
      let dlStartedCount = 0;
      const dlEmitted: Array<{ revision: number; ids: string[] }> = [];
      const dlItems = [
        {
          id: "cx-dl-1",
          input: [{ type: "text", text: "Persisted queued prompt" }],
          createdAt: "2026-12-29T10:10:01.000Z",
          updatedAt: "2026-12-29T10:10:01.000Z",
        },
      ];
      const dlDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport(async (method) => {
            if (method === "thread/queue/list") {
              dlListCount += 1;
              if (dlListCount === 1) {
                markGuardListStarted();
                await new Promise<void>((resolve) => {
                  releaseGuardList = resolve;
                });
              }
              return { result: { data: dlItems.map((i) => ({ ...i })) } };
            }
            if (method === "thread/resume") {
              return {
                result: {
                  thread: {
                    id: dlId,
                    status: { type: "idle" },
                    turns: [],
                  },
                },
              };
            }
            if (method === "thread/queue/start") {
              dlStartedCount += 1;
              return { result: { started: true } };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      dlDriver.setOnQueueStateChanged((nativeId, snapshot) => {
        if (nativeId === dlId) {
          dlEmitted.push({
            revision: snapshot.revision,
            ids: snapshot.items.map((i) => i.id),
          });
        }
      });
      try {
        const sendP = dlDriver.sendMessage(dlId, {
          text: "Cold send colliding with Start next",
        });
        await guardListStarted;
        // Start resumeSessionQueue while cold send holds `pendingRuntimes`.
        const resumeP = dlDriver.resumeSessionQueue(dlId);
        // Yield so resumeSessionQueue enters `serializeQueueOp` and awaits `pendingRuntimes`.
        await new Promise((r) => setTimeout(r, 15));
        releaseGuardList?.();

        let timer: NodeJS.Timeout | undefined;
        const [sendOutcome, resumeOutcome] = await Promise.race([
          Promise.allSettled([sendP, resumeP]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    "Deadlock: concurrent cold sendMessage and resumeSessionQueue did not settle",
                  ),
                ),
              2000,
            );
          }),
        ]).finally(() => {
          if (timer) {
            clearTimeout(timer);
          }
        });

        assert.strictEqual(sendOutcome.status, "rejected");
        assert.ok(
          sendOutcome.reason instanceof AgentControlError &&
            sendOutcome.reason.code === "queue_conflict",
          `expected 409 queue_conflict, got: ${String(sendOutcome.reason)}`,
        );
        assert.strictEqual(
          resumeOutcome.status,
          "fulfilled",
          `resumeSessionQueue must succeed without deadlocking: ${resumeOutcome.status === "rejected" ? String(resumeOutcome.reason) : ""}`,
        );
        assert.strictEqual(dlStartedCount, 1);
        assert.ok(
          dlEmitted.length >= 1,
          "queue_state refresh must still be published",
        );
      } finally {
        dlDriver.dispose();
      }

      // 4. Permission downgrade started while enqueueSessionMessage is waiting
      //    for `queueChains` MUST complete (applying `thread/settings/update`)
      //    before `enqueueSessionMessage` reserves admission and sends `thread/queue/add`.
      const raceId = "00000000-0000-4000-8000-000000000994";
      await fs.writeFile(
        path.join(
          sessionsDayDir,
          `rollout-2026-12-29T10-15-00-${raceId}.jsonl`,
        ),
        JSON.stringify({
          timestamp: "2026-12-29T10:15:00.000Z",
          type: "session_meta",
          payload: {
            id: raceId,
            timestamp: "2026-12-29T10:15:00.000Z",
            cwd: tmpDir,
            source: "cli",
          },
        }) + "\n",
        "utf8",
      );

      let holdBlockerList = false;
      let releaseBlockerList: (() => void) | undefined;
      let markBlockerListStarted!: () => void;
      const blockerListStarted = new Promise<void>((resolve) => {
        markBlockerListStarted = resolve;
      });
      let holdSettingsRpc = false;
      let releaseSettingsRpc: (() => void) | undefined;
      let markSettingsRpcStarted!: () => void;
      const settingsRpcStarted = new Promise<void>((resolve) => {
        markSettingsRpcStarted = resolve;
      });
      const raceRpcs: string[] = [];

      const raceDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport(async (method, params) => {
            raceRpcs.push(method);
            if (method === "thread/resume") {
              return {
                result: {
                  approvalPolicy: "never",
                  sandbox: { type: "dangerFullAccess" },
                  thread: { id: raceId, status: { type: "idle" }, turns: [] },
                },
              };
            }
            if (method === "thread/queue/start") {
              return { result: { started: true } };
            }
            if (method === "thread/queue/list") {
              if (holdBlockerList) {
                holdBlockerList = false;
                markBlockerListStarted();
                await new Promise<void>((resolve) => {
                  releaseBlockerList = resolve;
                });
              }
              return { result: { data: [], nextCursor: null } };
            }
            if (method === "thread/settings/update") {
              if (holdSettingsRpc) {
                holdSettingsRpc = false;
                markSettingsRpcStarted();
                await new Promise<void>((resolve) => {
                  releaseSettingsRpc = resolve;
                });
              }
              return { result: {} };
            }
            if (method === "thread/queue/add") {
              const p = params as {
                input?: Array<{ text?: string }>;
                clientUserMessageId?: string;
              };
              return {
                result: {
                  queuedSubmission: {
                    id: "cx-race-1",
                    clientUserMessageId: p.clientUserMessageId,
                    input: p.input ?? [],
                  },
                },
              };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      try {
        // Load an idle runtime with full-access permissions.
        await raceDriver.resumeSessionQueue(raceId);
        raceRpcs.length = 0;

        // Hold `queueChains` with an in-flight queue read so enqueue waits on the chain.
        holdBlockerList = true;
        const blockerReadP = raceDriver.getSessionQueue(raceId);
        await blockerListStarted;

        const enqueueP = raceDriver.enqueueSessionMessage(raceId, {
          text: "Must wait for downgrade started while queued",
        });
        // Yield so enqueue passes its outer `awaitPendingConfigUpdates` and parks on `queueChains`.
        await new Promise((r) => setTimeout(r, 15));

        // Now start a permission downgrade while enqueue is parked on `queueChains`
        // (and hold `thread/settings/update` so it is actively suspended when the blocker releases).
        holdSettingsRpc = true;
        const downgradeP = raceDriver.updateSessionConfig(raceId, {
          permissionMode: "read-only",
        });
        await settingsRpcStarted;

        // Release the queue-chain blocker while `thread/settings/update` is still in flight.
        releaseBlockerList?.();
        await blockerReadP;
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(
          raceRpcs.includes("thread/queue/add"),
          false,
          "enqueueSessionMessage must wait for active config update inside serializeQueueOp before thread/queue/add",
        );

        releaseSettingsRpc?.();
        await Promise.all([downgradeP, enqueueP]);
        const settingsIdx = raceRpcs.indexOf("thread/settings/update");
        const addIdx = raceRpcs.indexOf("thread/queue/add");
        assert.ok(
          settingsIdx >= 0 && addIdx > settingsIdx,
          `expected thread/settings/update before thread/queue/add, got: ${raceRpcs.join(", ")}`,
        );
      } finally {
        raceDriver.dispose();
      }

      // 5. Enqueueing against an idle loaded managed thread must disarm the
      //    idle-release timer while settings/reconciliation/add RPCs are in
      //    flight so the client is not closed mid-admission, and must restore
      //    idle release in `finally` if still idle afterward.
      const idleId = "00000000-0000-4000-8000-000000000995";
      await fs.writeFile(
        path.join(
          sessionsDayDir,
          `rollout-2026-12-29T10-20-00-${idleId}.jsonl`,
        ),
        JSON.stringify({
          timestamp: "2026-12-29T10:20:00.000Z",
          type: "session_meta",
          payload: {
            id: idleId,
            timestamp: "2026-12-29T10:20:00.000Z",
            cwd: tmpDir,
            source: "cli",
          },
        }) + "\n",
        "utf8",
      );

      let idleAddCount = 0;
      const idleDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        managedIdleTimeoutMs: 40,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport(async (method, params) => {
            if (method === "thread/resume") {
              return {
                result: {
                  approvalPolicy: "never",
                  sandbox: { type: "dangerFullAccess" },
                  thread: { id: idleId, status: { type: "idle" }, turns: [] },
                },
              };
            }
            if (method === "thread/queue/start") {
              return { result: { started: true } };
            }
            if (method === "thread/queue/list") {
              // Exceed `managedIdleTimeoutMs` (40ms) during retry reconciliation!
              await new Promise((r) => setTimeout(r, 70));
              return { result: { data: [], nextCursor: null } };
            }
            if (method === "thread/turns/list") {
              return { result: { data: [] } };
            }
            if (method === "thread/queue/add") {
              idleAddCount += 1;
              const p = params as {
                input?: Array<{ text?: string }>;
                clientUserMessageId?: string;
              };
              return {
                result: {
                  queuedSubmission: {
                    id: "cx-idle-1",
                    clientUserMessageId: p.clientUserMessageId,
                    input: p.input ?? [],
                  },
                },
              };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      try {
        // Load an idle managed runtime (arms 40ms idle-release timer).
        await idleDriver.resumeSessionQueue(idleId);
        // Immediately enqueue with a clientRequestId (so reconciliation awaits
        // `thread/queue/list` for 70ms > 40ms idle timeout).
        const added = await idleDriver.enqueueSessionMessage(idleId, {
          text: "Must survive idle timeout during enqueue RPCs",
          clientRequestId: "req-idle-timer-1",
        });
        assert.strictEqual(added.item.id, "cx-idle-1");
        assert.strictEqual(idleAddCount, 1);

        // After enqueue completes on an idle runtime, the restored idle-release
        // timer should release the runtime once the timeout elapses.
        const runtimeMap = (
          idleDriver as unknown as { runtimes: Map<string, unknown> }
        ).runtimes;
        assert.strictEqual(runtimeMap.has(idleId), true);
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(
          runtimeMap.has(idleId),
          false,
          "idle-release timer must be restored after enqueue completes on an idle runtime",
        );
      } finally {
        idleDriver.dispose();
      }

      // 6. `resumeSessionQueue` and `updateSessionConfig` on an already-loaded
      //    idle managed thread must both disarm `idleTimer` BEFORE awaiting
      //    `thread/settings/update` (so a slow settings RPC cannot let the idle
      //    timer close the client mid-flight) and restore idle release afterward.
      const cfgIdleId = "00000000-0000-4000-8000-000000000996";
      await fs.writeFile(
        path.join(
          sessionsDayDir,
          `rollout-2026-12-29T10-25-00-${cfgIdleId}.jsonl`,
        ),
        JSON.stringify({
          timestamp: "2026-12-29T10:25:00.000Z",
          type: "session_meta",
          payload: {
            id: cfgIdleId,
            timestamp: "2026-12-29T10:25:00.000Z",
            cwd: tmpDir,
            source: "cli",
          },
        }) + "\n",
        "utf8",
      );

      let cfgSettingsCalls = 0;
      let cfgQueueStartCalls = 0;
      const cfgIdleDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        managedIdleTimeoutMs: 40,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport(async (method) => {
            if (method === "thread/resume") {
              return {
                result: {
                  approvalPolicy: "on-request",
                  sandbox: { type: "workspaceWrite" },
                  thread: {
                    id: cfgIdleId,
                    status: { type: "idle" },
                    turns: [],
                  },
                },
              };
            }
            if (method === "thread/settings/update") {
              cfgSettingsCalls += 1;
              // Exceed `managedIdleTimeoutMs` (40ms) while settings RPC is in flight.
              await new Promise((r) => setTimeout(r, 70));
              return { result: {} };
            }
            if (method === "thread/queue/start") {
              cfgQueueStartCalls += 1;
              return { result: { started: true } };
            }
            if (method === "thread/queue/list") {
              return { result: { data: [], nextCursor: null } };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      try {
        // Load an idle managed runtime (arms 40ms idle-release timer).
        await cfgIdleDriver.resumeSessionQueue(cfgIdleId);
        assert.strictEqual(cfgQueueStartCalls, 1);

        // (a) `updateSessionConfig` awaits slow `thread/settings/update` (70ms > 40ms).
        await cfgIdleDriver.updateSessionConfig(cfgIdleId, {
          effort: "high",
        });
        assert.strictEqual(cfgSettingsCalls, 1);
        const cfgRuntimes = (
          cfgIdleDriver as unknown as {
            runtimes: Map<string, { client: { isOpen: boolean } }>;
            pendingConfigOverrides: Map<string, { effort?: string }>;
          }
        ).runtimes;
        assert.strictEqual(
          cfgRuntimes.get(cfgIdleId)?.client.isOpen,
          true,
          "updateSessionConfig must disarm idleTimer during thread/settings/update",
        );

        // (b) `resumeSessionQueue` with a pending override on an already-loaded
        //     idle runtime must disarm idleTimer BEFORE awaiting `thread/settings/update`.
        (
          cfgIdleDriver as unknown as {
            pendingConfigOverrides: Map<string, { effort?: string }>;
          }
        ).pendingConfigOverrides.set(cfgIdleId, { effort: "low" });
        await cfgIdleDriver.resumeSessionQueue(cfgIdleId);
        assert.strictEqual(cfgSettingsCalls, 2);
        assert.strictEqual(cfgQueueStartCalls, 2);

        // Once idle again, the restored idle-release timer releases the runtime.
        assert.strictEqual(cfgRuntimes.has(cfgIdleId), true);
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(
          cfgRuntimes.has(cfgIdleId),
          false,
          "idle-release timer must be restored after config update / queue start on an idle runtime",
        );

        // (c) Verify `updateSessionConfig` alone also restores idle-release timer.
        await cfgIdleDriver.resumeSessionQueue(cfgIdleId);
        await cfgIdleDriver.updateSessionConfig(cfgIdleId, {
          effort: "medium",
        });
        assert.strictEqual(cfgRuntimes.has(cfgIdleId), true);
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(
          cfgRuntimes.has(cfgIdleId),
          false,
          "idle-release timer must be restored after updateSessionConfig finishes",
        );
      } finally {
        cfgIdleDriver.dispose();
      }

      // 7. Reusing an already-loaded idle pre-turn fork runtime in `enqueueSessionMessage`
      //    or `resumeSessionQueue` must reload & strictly validate the fork sidecar fresh
      //    from disk before deciding whether `thread/settings/update` is needed.
      const reloadForkId = "00000000-0000-4000-8000-000000000997";
      const reloadForkPath = path.join(
        sessionsDayDir,
        `rollout-2026-12-29T10-30-00-${reloadForkId}.jsonl`,
      );
      await fs.writeFile(
        reloadForkPath,
        JSON.stringify({
          timestamp: "2026-12-29T10:30:00.000Z",
          type: "session_meta",
          payload: {
            id: reloadForkId,
            timestamp: "2026-12-29T10:30:00.000Z",
            cwd: tmpDir,
            source: "cli",
            forked_from_id: "00000000-0000-4000-8000-000000000990",
          },
        }) + "\n",
        "utf8",
      );
      const canonicalTmpDir = await fs.realpath(tmpDir);
      const tmpDirStat = await fs.stat(canonicalTmpDir);
      const reloadSidecarPath = path.join(sidecarDir, `${reloadForkId}.json`);
      const makeSidecar = (explicitPermissionMode: string) =>
        JSON.stringify({
          safePermissionMode: "read-only",
          explicitPermissionMode,
          baseSize: 100,
          forkedFrom: "codex:00000000-0000-4000-8000-000000000990",
          canonicalCwd: canonicalTmpDir,
          rolloutPath: reloadForkPath,
          cwdIdentity: {
            canonicalPath: canonicalTmpDir,
            dev: tmpDirStat.dev,
            ino: tmpDirStat.ino,
          },
          createdAt: "2026-12-29T10:30:00.000Z",
        });
      await fs.writeFile(reloadSidecarPath, makeSidecar("full-access"), "utf8");

      const settingsUpdates: Array<Record<string, unknown>> = [];
      const reloadForkDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport((method, params) => {
            if (method === "thread/resume") {
              return {
                result: {
                  approvalPolicy: "never",
                  sandbox: { type: "dangerFullAccess" },
                  thread: {
                    id: reloadForkId,
                    status: { type: "idle" },
                    turns: [],
                  },
                },
              };
            }
            if (method === "thread/settings/update") {
              settingsUpdates.push((params ?? {}) as Record<string, unknown>);
              return { result: {} };
            }
            if (method === "thread/queue/start") {
              return { result: { started: true } };
            }
            if (method === "thread/queue/list") {
              return { result: { data: [], nextCursor: null } };
            }
            if (method === "thread/queue/add") {
              const p = params as {
                input?: Array<{ text?: string }>;
                clientUserMessageId?: string;
              };
              return {
                result: {
                  queuedSubmission: {
                    id: "cx-reload-1",
                    clientUserMessageId: p.clientUserMessageId,
                    input: p.input ?? [],
                  },
                },
              };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      try {
        // Load idle pre-turn fork runtime at full-access.
        await reloadForkDriver.resumeSessionQueue(reloadForkId);
        assert.strictEqual(settingsUpdates.length, 0);

        // Simulate another instance downgrading the sidecar on disk to read-only.
        await fs.writeFile(reloadSidecarPath, makeSidecar("read-only"), "utf8");

        // Enqueueing against the already-loaded idle fork must reload the sidecar
        // fresh and push the read-only downgrade via `thread/settings/update` before `thread/queue/add`.
        await reloadForkDriver.enqueueSessionMessage(reloadForkId, {
          text: "Must run with downgraded read-only permissions",
        });
        assert.strictEqual(settingsUpdates.length, 1);
        assert.deepStrictEqual(settingsUpdates[0].sandboxPolicy, {
          type: "readOnly",
        });

        // Simulate a corrupted sidecar on disk: Start next on the loaded fork must fail closed.
        await fs.writeFile(reloadSidecarPath, "{ corrupt", "utf8");
        await assert.rejects(
          reloadForkDriver.resumeSessionQueue(reloadForkId),
          (err: unknown) =>
            err instanceof AgentControlError &&
            err.code === "workspace_forbidden",
        );
      } finally {
        reloadForkDriver.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("CodexDriver mid-turn updateSessionConfig pushes thread/settings/update strictly, protects running runtime on error, resists Turn 1 turn_context clobber, and rejects pending interactions", async () => {
    const threadId = "00000000-0000-4000-8000-0000000009a1";
    const rolloutPath = await writeRollout(
      tmpDir,
      threadId,
      "Mid-turn config thread",
    );

    let settingsBehavior: "ok" | "unsupported" | "timeout" = "ok";
    const settingsCalls: Array<Record<string, unknown>> = [];
    const transports: ScriptedTransport[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          if (method === "thread/resume") {
            return {
              result: {
                model: "gpt-6.2-astra",
                reasoningEffort: "high",
                approvalPolicy: "on-request",
                sandbox: { type: "workspaceWrite" },
                thread: { status: { type: "idle" } },
              },
            };
          }
          if (method === "turn/start") {
            return { result: { turn: { id: "turn_mt_1" } } };
          }
          if (method === "thread/settings/update") {
            settingsCalls.push((params as Record<string, unknown>) ?? {});
            if (settingsBehavior === "unsupported") {
              return { error: { code: -32601, message: "Method not found" } };
            }
            if (settingsBehavior === "timeout") {
              return {
                error: { code: -32000, message: "Timed out waiting for reply" },
              };
            }
            return { result: {} };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      await driver.getEvents(threadId, 0);
      await driver.sendMessage(threadId, { text: "Turn 1 active" });
      const activeTransport = transports[0];
      assert.strictEqual(
        (await driver.getSession(threadId))?.capabilities.configureSession,
        true,
      );

      // 1. Mid-turn config update calls `thread/settings/update` and updates snapshot.
      const updated = await driver.updateSessionConfig(threadId, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });
      assert.deepStrictEqual(updated.config, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });
      assert.strictEqual(settingsCalls.length, 1);
      assert.deepStrictEqual(settingsCalls[0], {
        threadId,
        model: "gpt-6-mini",
        effort: "low",
        approvalPolicy: "on-request",
        sandboxPolicy: { type: "readOnly" },
      });

      // 2. Active turn's older `turn_context` written to rollout must NOT revert the mid-turn update.
      await fs.appendFile(
        rolloutPath,
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "turn_context",
          payload: {
            model: "gpt-6.2-astra",
            effort: "high",
            approval_policy: "on-request",
            sandbox_policy: { type: "workspaceWrite" },
          },
        })}\n`,
        "utf8",
      );
      await driver.getEvents(threadId, 0);
      assert.deepStrictEqual((await driver.getSession(threadId))?.config, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });

      // 3. `thread/settings/updated` notification updates runtime snapshot cleanly.
      activeTransport.emitNotification("thread/settings/updated", {
        threadId,
        threadSettings: {
          model: "gpt-6.2-astra",
          effort: "medium",
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
      });
      assert.deepStrictEqual((await driver.getSession(threadId))?.config, {
        model: "gpt-6.2-astra",
        effort: "medium",
        permissionMode: "full-access",
      });

      // 4. Unsupported CLI (`-32601`) fails closed mid-turn instead of silently accepting.
      settingsBehavior = "unsupported";
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "xhigh" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.effort,
        "medium",
      );

      // 5. Ambiguous RPC error mid-turn MUST NOT close/evict the running runtime,
      //    and must mark settingsUncertain so re-requesting the previous restrictive
      //    mode forces an explicit thread/settings/update instead of skipping as a no-op.
      settingsBehavior = "timeout";
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "low" }),
        (err: unknown) => err instanceof AgentControlError,
      );
      assert.strictEqual(activeTransport.closed, false);
      assert.strictEqual(
        (await driver.getSession(threadId))?.status,
        "running",
      );
      settingsBehavior = "ok";
      const callsBeforeUncertainResync = settingsCalls.length;
      await driver.updateSessionConfig(threadId, {
        permissionMode: "full-access",
      });
      assert.strictEqual(
        settingsCalls.length,
        callsBeforeUncertainResync + 1,
        "uncertain mid-turn settings must bypass cached-equality skip and send thread/settings/update",
      );

      // 6. Native Turn 2 auto-drain (`turn/started` before Turn 1's rollout `turn_context`
      //    arrives) must NOT let Turn 1's older `turn_context` clobber confirmed mid-turn settings.
      await driver.updateSessionConfig(threadId, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });
      activeTransport.emitNotification("turn/started", {
        threadId,
        turn: { id: "turn_mt_2" },
      });
      await fs.appendFile(
        rolloutPath,
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "turn_context",
          payload: {
            model: "gpt-6.2-astra",
            effort: "medium",
            approval_policy: "never",
            sandbox_policy: { type: "dangerFullAccess" },
          },
        })}\n`,
        "utf8",
      );
      await driver.getEvents(threadId, 0);
      assert.deepStrictEqual((await driver.getSession(threadId))?.config, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });

      // 7. Pending approval interaction disables configureSession and rejects with 409 turn_in_progress.
      settingsBehavior = "ok";
      activeTransport.emitServerRequest(
        77,
        "item/commandExecution/requestApproval",
        {
          threadId,
          turnId: "turn_mt_2",
          command: "rm -rf /tmp/demo",
        },
      );
      const waitingSnap = await driver.getSession(threadId);
      assert.strictEqual(waitingSnap?.status, "waiting_approval");
      assert.strictEqual(waitingSnap?.capabilities.configureSession, false);
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "high" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      await driver.respondInteraction(
        threadId,
        waitingSnap!.pendingInteractions![0].requestId,
        { kind: "approval", decision: "accept" },
      );

      // 8. Fileless newly created session supports mid-turn updateSessionConfig during Turn 1.
      const createdId = "00000000-0000-4000-8000-0000000009a2";
      const filelessDriver = new CodexDriver({
        getCodexHome: () => tmpDir,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        managedIdleTimeoutMs: 60_000,
        createAppServerClient: (opts) => {
          const transport = new ScriptedTransport((method, params) => {
            if (method === "thread/start") {
              return {
                result: {
                  thread: { id: createdId },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "on-request",
                  sandbox: { type: "workspaceWrite" },
                },
              };
            }
            if (method === "turn/start") {
              return { result: { turn: { id: "turn_new_1" } } };
            }
            if (method === "thread/settings/update") {
              settingsCalls.push((params as Record<string, unknown>) ?? {});
              return { result: {} };
            }
            return { result: {} };
          });
          return new CodexAppServerClient({ ...opts, transport });
        },
      });
      try {
        const created = await filelessDriver.createSession({
          cwd: tmpDir,
          text: "First fileless turn",
        });
        assert.strictEqual(created.session.capabilities.configureSession, true);
        const updatedNew = await filelessDriver.updateSessionConfig(createdId, {
          effort: "xhigh",
        });
        assert.strictEqual(updatedNew.config?.effort, "xhigh");
      } finally {
        filelessDriver.dispose();
      }
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver preserves unpersisted mid-turn settings across idle release and blocks running attached daemon threads", async () => {
    const threadId = "00000000-0000-4000-8000-0000000009a3";
    const rolloutPath = await writeRollout(
      tmpDir,
      threadId,
      "Idle release carry thread",
    );
    await fs.appendFile(
      rolloutPath,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "high",
          approval_policy: "never",
          sandbox_policy: { type: "dangerFullAccess" },
        },
      })}\n`,
      "utf8",
    );

    const resumeCalls: Array<Record<string, unknown>> = [];
    const turnStartCalls: Array<Record<string, unknown>> = [];
    const transports: ScriptedTransport[] = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 25,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            resumeCalls.push(p);
            return {
              result: {
                thread: { id: threadId },
                model: (p.model as string) ?? "gpt-6.2-astra",
                reasoningEffort: (p.effort as string) ?? "high",
                approvalPolicy: (p.approvalPolicy as string) ?? "never",
                sandbox:
                  p.sandbox === "read-only"
                    ? { type: "readOnly" }
                    : { type: "dangerFullAccess" },
              },
            };
          }
          if (method === "thread/queue/list") {
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "turn/start") {
            turnStartCalls.push(p);
            return {
              result: { turn: { id: `turn_carry_${turnStartCalls.length}` } },
            };
          }
          if (method === "thread/settings/update") {
            return { result: {} };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      await driver.getEvents(threadId, 0);
      await driver.sendMessage(threadId, { text: "Turn 1" });
      await driver.updateSessionConfig(threadId, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });
      transports[0].emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_carry_1", status: "completed" },
      });
      for (let i = 0; i < 60 && !transports[0].closed; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.strictEqual(transports[0].closed, true);

      // Even after managed idle release (before any Turn 2 wrote a rollout turn_context),
      // the confirmed mid-turn downgrade remains reflected and is sent on cold Turn 2.
      assert.deepStrictEqual((await driver.getSession(threadId))?.config, {
        model: "gpt-6-mini",
        effort: "low",
        permissionMode: "read-only",
      });
      await driver.sendMessage(threadId, { text: "Cold Turn 2" });
      assert.strictEqual(transports.length, 2);
      assert.strictEqual(resumeCalls[1]?.sandbox, "read-only");
      assert.deepStrictEqual(turnStartCalls[1]?.sandboxPolicy, {
        type: "readOnly",
      });
      assert.strictEqual(turnStartCalls[1]?.model, "gpt-6-mini");
      assert.strictEqual(turnStartCalls[1]?.effort, "low");
    } finally {
      driver.dispose();
    }

    // Running daemon-attached thread must NOT allow mid-turn config mutation.
    const attachedId = "00000000-0000-4000-8000-0000000009a4";
    await writeRollout(tmpDir, attachedId, "Attached daemon thread");
    const attachedDriver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => true,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method) => {
          if (method === "thread/loaded/list") {
            return { result: { data: [attachedId] } };
          }
          if (method === "thread/resume") {
            return {
              result: {
                thread: {
                  id: attachedId,
                  status: { type: "active" },
                  turns: [{ id: "turn_ext_1", status: "inProgress" }],
                },
                model: "gpt-6.2-astra",
                reasoningEffort: "high",
                approvalPolicy: "on-request",
                sandbox: { type: "workspaceWrite" },
              },
            };
          }
          if (method === "turn/steer") {
            return { result: { turnId: "turn_ext_1" } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    try {
      await attachedDriver.sendMessage(attachedId, { text: "Steer external" });
      const snap = await attachedDriver.getSession(attachedId);
      assert.strictEqual(snap?.controlMode, "attached");
      assert.strictEqual(snap?.status, "running");
      assert.strictEqual(snap?.capabilities.configureSession, false);
      await assert.rejects(
        attachedDriver.updateSessionConfig(attachedId, { effort: "low" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
    } finally {
      attachedDriver.dispose();
    }
  });

  test("CodexDriver re-emits configureSession=true after sendMessage and idle release, scopes uncertain settings per field, and preserves unpersisted settings across unexpected child crash", async () => {
    const threadId = "00000000-0000-4000-8000-0000000009a5";
    const rolloutPath = await writeRollout(
      tmpDir,
      threadId,
      "Per-field uncertain & emit recovery thread",
    );
    await fs.appendFile(
      rolloutPath,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "high",
          approval_policy: "untrusted",
          sandbox_policy: { type: "workspaceWrite" },
        },
      })}\n`,
      "utf8",
    );

    const deltas: Array<import("../../agents/types").SessionDelta> = [];
    const settingsUpdateParams: Array<Record<string, unknown>> = [];
    const turnStartParams: Array<Record<string, unknown>> = [];
    const transports: ScriptedTransport[] = [];
    let failEffortTimeoutOnce = false;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 25,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            return {
              result: {
                thread: { id: threadId },
                model: (p.model as string) ?? "gpt-6.2-astra",
                reasoningEffort: (p.effort as string) ?? "high",
                approvalPolicy: (p.approvalPolicy as string) ?? "untrusted",
                sandbox:
                  p.sandbox === "read-only"
                    ? { type: "readOnly" }
                    : { type: "workspaceWrite" },
              },
            };
          }
          if (method === "thread/queue/list") {
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "turn/start") {
            turnStartParams.push(p);
            return {
              result: { turn: { id: `turn_scope_${turnStartParams.length}` } },
            };
          }
          if (method === "thread/settings/update") {
            settingsUpdateParams.push(p);
            if (failEffortTimeoutOnce && p.effort !== undefined) {
              failEffortTimeoutOnce = false;
              return { error: { code: -32000, message: "request timed out" } };
            }
            return { result: {} };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });
    driver.startWatching(
      (delta) => deltas.push(delta),
      () => undefined,
    );

    try {
      await driver.getEvents(threadId, 0);
      deltas.length = 0;
      await driver.sendMessage(threadId, { text: "Turn 1" });
      // Allow releaseAdmission's async emitSessionUpdateForThread to flush.
      await new Promise((r) => setTimeout(r, 30));
      const upsertsAfterSend = deltas.filter(
        (d) => d.type === "session_upsert" && d.session?.nativeId === threadId,
      );
      assert.ok(upsertsAfterSend.length > 0);
      assert.strictEqual(
        upsertsAfterSend.at(-1)?.session?.capabilities.configureSession,
        true,
        "last session_upsert after sendMessage must restore configureSession=true",
      );

      // 1. Ambiguous effort-only timeout must NOT mark permissionMode uncertain
      //    (so approvalPolicy: "untrusted" is never overwritten with "on-request").
      failEffortTimeoutOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "low" }),
      );
      await driver.updateSessionConfig(threadId, { effort: "medium" });
      const secondUpdate = settingsUpdateParams.at(-1);
      assert.strictEqual(secondUpdate?.effort, "medium");
      assert.strictEqual(
        secondUpdate?.approvalPolicy,
        undefined,
        "effort-only timeout must not force approvalPolicy resend",
      );

      // 2. Idle release closes client + clears closingSessionGuards, and must
      //    re-emit configureSession=true once the closing guard clears.
      deltas.length = 0;
      transports[0].emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_scope_1", status: "completed" },
      });
      for (let i = 0; i < 60 && !transports[0].closed; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.strictEqual(transports[0].closed, true);
      await new Promise((r) => setTimeout(r, 40));
      const upsertsAfterIdle = deltas.filter(
        (d) => d.type === "session_upsert" && d.session?.nativeId === threadId,
      );
      assert.ok(upsertsAfterIdle.length > 0);
      assert.strictEqual(
        upsertsAfterIdle.at(-1)?.session?.capabilities.configureSession,
        true,
        "closingSessionGuards release must emit configureSession=true",
      );

      // 3. Unexpected child crash preserves confirmed mid-turn downgrade into
      //    pendingConfigOverrides so recovery Turn 3 runs with the downgrade.
      await driver.sendMessage(threadId, { text: "Turn 2" });
      await driver.updateSessionConfig(threadId, {
        permissionMode: "read-only",
      });
      // Simulate unexpected transport crash while Turn 2 is running.
      transports[1].simulateCrash("unexpected crash");
      await new Promise((r) => setTimeout(r, 30));
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.permissionMode,
        "read-only",
        "unexpected child exit must carry unpersisted mid-turn downgrade into pendingConfigOverrides",
      );
      await driver.sendMessage(threadId, { text: "Turn 3 after crash" });
      assert.deepStrictEqual(turnStartParams.at(-1)?.sandboxPolicy, {
        type: "readOnly",
      });
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver preserves untrusted approvalPolicy across permission timeout, preserves prior downgrade across second-edit crash/idle-eviction, blocks mid-turn pre-turn fork permission upgrade, and retains cold Start next unpersistedSettings", async () => {
    const threadId = "00000000-0000-4000-8000-0000000009a6";
    const rolloutPath = await writeRollout(
      tmpDir,
      threadId,
      "R3 Codex safety regressions",
    );
    await fs.appendFile(
      rolloutPath,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "high",
          approval_policy: "untrusted",
          sandbox_policy: { type: "workspaceWrite" },
        },
      })}\n`,
      "utf8",
    );

    const turnStartParams: Array<Record<string, unknown>> = [];
    const transports: ScriptedTransport[] = [];
    let permTimeoutOnce = false;
    let crashOnNextEffort = false;
    let failOnNextIdleEffort = false;
    let failQueueStartOnce = false;
    let queuedItems: Array<{
      id: string;
      input: Array<{ type: string; text: string }>;
    }> = [];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            return {
              result: {
                thread: { id: threadId },
                model: (p.model as string) ?? "gpt-6.2-astra",
                reasoningEffort:
                  ((p.config as Record<string, unknown>)
                    ?.model_reasoning_effort as string) ?? "high",
                approvalPolicy: (p.approvalPolicy as string) ?? "untrusted",
                sandbox:
                  p.sandbox === "read-only"
                    ? { type: "readOnly" }
                    : { type: "workspaceWrite" },
              },
            };
          }
          if (method === "thread/queue/list") {
            return { result: { data: queuedItems, nextCursor: null } };
          }
          if (method === "thread/queue/start") {
            if (failQueueStartOnce) {
              failQueueStartOnce = false;
              return { error: { code: -32000, message: "queue start failed" } };
            }
            return { result: {} };
          }
          if (method === "turn/start") {
            turnStartParams.push(p);
            return {
              result: { turn: { id: `turn_r3_${turnStartParams.length}` } },
            };
          }
          if (method === "thread/settings/update") {
            if (permTimeoutOnce && p.sandboxPolicy !== undefined) {
              permTimeoutOnce = false;
              return { error: { code: -32000, message: "request timed out" } };
            }
            if (crashOnNextEffort && p.effort !== undefined) {
              crashOnNextEffort = false;
              queueMicrotask(() =>
                transport.simulateCrash("crash during effort update"),
              );
              return {
                error: { code: -32098, message: "transport closed" },
              };
            }
            if (failOnNextIdleEffort && p.effort !== undefined) {
              failOnNextIdleEffort = false;
              return { error: { code: -32000, message: "rpc error" } };
            }
            return { result: {} };
          }
          return { result: {} };
        });
        transports.push(transport);
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // 1. Timed-out mid-turn permission edit on an `untrusted` thread must NOT
      //    loosen approvalPolicy to `"on-request"` on the next turn.
      await driver.sendMessage(threadId, { text: "Turn 1" });
      permTimeoutOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(threadId, { permissionMode: "read-only" }),
      );
      transports[0].emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_r3_1", status: "completed" },
      });
      await driver.sendMessage(threadId, { text: "Turn 2" });
      assert.strictEqual(
        turnStartParams.at(-1)?.approvalPolicy,
        "untrusted",
        "uncertain permission recovery must preserve confirmed untrusted approvalPolicy",
      );

      // 2. Crash during a second edit must NOT erase an earlier confirmed
      //    mid-turn `read-only` downgrade.
      await driver.updateSessionConfig(threadId, {
        permissionMode: "read-only",
      });
      crashOnNextEffort = true;
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "low" }),
      );
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.permissionMode,
        "read-only",
        "crash during second edit must keep prior confirmed read-only downgrade",
      );

      // 3. Idle eviction after a failed second edit must ALSO carry prior
      //    confirmed `read-only` downgrade into pendingConfigOverrides.
      await driver.sendMessage(threadId, { text: "Turn 3" });
      assert.deepStrictEqual(turnStartParams.at(-1)?.sandboxPolicy, {
        type: "readOnly",
      });
      transports[1].emitNotification("turn/completed", {
        threadId,
        turn: { id: "turn_r3_3", status: "completed" },
      });
      failOnNextIdleEffort = true;
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "low" }),
      );
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.permissionMode,
        "read-only",
        "idle eviction on failed second edit must carry unpersisted read-only downgrade",
      );

      // 4. Cold `resumeSessionQueue` (`Start next`) that confirms settings via
      //    `thread/resume` and then fails `thread/queue/start` + crashes must
      //    retain those confirmed settings in `pendingConfigOverrides`.
      queuedItems = [
        { id: "q1", input: [{ type: "text", text: "Queued item" }] },
      ];
      failQueueStartOnce = true;
      await assert.rejects(driver.resumeSessionQueue(threadId));
      transports[2].simulateCrash("crash after failed queue start");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(
        (await driver.getSession(threadId))?.config?.permissionMode,
        "read-only",
        "cold Start next must retain confirmed settings in unpersistedSettings until disk turn_context",
      );

      // 5. Mid-turn permission upgrade on a pre-turn fork must be rejected with
      //    `turn_in_progress` before touching `thread/settings/update`.
      const forkId = "00000000-0000-4000-8000-0000000009a7";
      const forkWorkspaceDir = await fs.realpath(
        await fs.mkdtemp(path.join(tmpDir, "fork-ws-")),
      );
      const forkRollout = await writeRollout(
        tmpDir,
        forkId,
        "Pre-turn fork mid-turn guard",
      );
      const rolloutText = (await fs.readFile(forkRollout, "utf8")).replace(
        '"cwd":"/workspace/demo"',
        `"cwd":${JSON.stringify(forkWorkspaceDir)}`,
      );
      await fs.writeFile(forkRollout, rolloutText, "utf8");
      const sidecarDir = path.join(tmpDir, ".podium-forks");
      await fs.mkdir(sidecarDir, { recursive: true });
      const cwdIdentity = await captureDirectoryIdentity(forkWorkspaceDir);
      await fs.writeFile(
        path.join(sidecarDir, `${forkId}.json`),
        JSON.stringify({
          safePermissionMode: "read-only",
          baseSize: (await fs.stat(forkRollout)).size,
          forkedFrom: `codex:${threadId}`,
          canonicalCwd: forkWorkspaceDir,
          cwdIdentity: serializeCwdIdentity(cwdIdentity),
          createdAt: new Date().toISOString(),
        }),
        "utf8",
      );
      queuedItems = [];
      await driver.sendMessage(forkId, { text: "Fork Turn 1" });
      await assert.rejects(
        driver.updateSessionConfig(forkId, { permissionMode: "full-access" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver R4 regressions: preserves untrusted on dangerFullAccess timeout, retains confirmedApprovalPolicy on failed fork rollback, tracks partial resume confirmation, and preserves mixed model+effort on fork sidecar failure", async () => {
    const fullUntrustedId = "00000000-0000-4000-8000-0000000009a8";
    const fullRollout = await writeRollout(
      tmpDir,
      fullUntrustedId,
      "Full access + untrusted approval",
    );
    await fs.appendFile(
      fullRollout,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "high",
          approval_policy: "untrusted",
          sandbox_policy: { type: "dangerFullAccess" },
        },
      })}\n`,
      "utf8",
    );

    const partialId = "00000000-0000-4000-8000-0000000009a9";
    const partialRollout = await writeRollout(
      tmpDir,
      partialId,
      "Partial resume confirmation",
    );
    await fs.appendFile(
      partialRollout,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "high",
          approval_policy: "on-request",
          sandbox_policy: { type: "workspaceWrite" },
        },
      })}\n`,
      "utf8",
    );

    const forkId = "00000000-0000-4000-8000-0000000009aa";
    const forkWs = await fs.realpath(
      await fs.mkdtemp(path.join(tmpDir, "fork-r4-ws-")),
    );
    const forkRollout = await writeRollout(tmpDir, forkId, "R4 fork rollback");
    const forkRolloutText = (await fs.readFile(forkRollout, "utf8")).replace(
      '"cwd":"/workspace/demo"',
      `"cwd":${JSON.stringify(forkWs)}`,
    );
    await fs.writeFile(forkRollout, forkRolloutText, "utf8");
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const forkCwdIdentity = await captureDirectoryIdentity(forkWs);
    await fs.writeFile(
      path.join(sidecarDir, `${forkId}.json`),
      JSON.stringify({
        safePermissionMode: "read-only",
        explicitPermissionMode: "workspace-write",
        baseSize: (await fs.stat(forkRollout)).size,
        forkedFrom: `codex:${partialId}`,
        canonicalCwd: forkWs,
        cwdIdentity: serializeCwdIdentity(forkCwdIdentity),
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const turnStartCalls: Array<Record<string, unknown>> = [];
    const settingsCalls: Array<Record<string, unknown>> = [];
    const resumedTransports = new Map<string, ScriptedTransport[]>();
    const partialResumeCalls: Array<Record<string, unknown>> = [];
    let timeoutPermOnce = false;
    let failRollbackOnce = false;
    let failQueueStartOnce = false;
    let partialAutoStartRunning = false;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            if (typeof p.threadId === "string") {
              const list = resumedTransports.get(p.threadId) ?? [];
              list.push(transport);
              resumedTransports.set(p.threadId, list);
            }
            if (p.threadId === fullUntrustedId) {
              return {
                result: {
                  thread: { id: fullUntrustedId },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "untrusted",
                  sandbox: { type: "dangerFullAccess" },
                },
              };
            }
            if (p.threadId === partialId) {
              partialResumeCalls.push(p);
              // Confirm `read-only` sandbox, but omit requested `low` effort.
              return {
                result: {
                  thread: {
                    id: partialId,
                    ...(partialAutoStartRunning
                      ? { status: { type: "active" } }
                      : { status: { type: "idle" } }),
                  },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: (p.approvalPolicy as string) ?? "on-request",
                  sandbox:
                    p.sandbox === "read-only"
                      ? { type: "readOnly" }
                      : { type: "workspaceWrite" },
                },
              };
            }
            return {
              result: {
                thread: { id: forkId },
                model: "gpt-6.2-astra",
                reasoningEffort: "high",
                approvalPolicy: "untrusted",
                sandbox: { type: "workspaceWrite" },
              },
            };
          }
          if (method === "thread/queue/list") {
            if (p.threadId === partialId) {
              return {
                result: {
                  data: [
                    {
                      id: "q-partial-1",
                      input: [{ type: "text", text: "Queued partial" }],
                    },
                  ],
                  nextCursor: null,
                },
              };
            }
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/queue/start") {
            if (failQueueStartOnce) {
              failQueueStartOnce = false;
              return { error: { code: -32000, message: "queue start failed" } };
            }
            return { result: {} };
          }
          if (method === "turn/start") {
            turnStartCalls.push(p);
            return {
              result: { turn: { id: `turn_r4_${turnStartCalls.length}` } },
            };
          }
          if (method === "thread/settings/update") {
            settingsCalls.push(p);
            if (timeoutPermOnce && p.sandboxPolicy !== undefined) {
              timeoutPermOnce = false;
              return { error: { code: -32000, message: "request timed out" } };
            }
            if (
              failRollbackOnce &&
              p.threadId === forkId &&
              (p.sandboxPolicy as { type?: string } | undefined)?.type ===
                "workspaceWrite"
            ) {
              failRollbackOnce = false;
              return { error: { code: -32000, message: "rollback failed" } };
            }
            return { result: {} };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // 1. dangerFullAccess + untrusted thread: timed-out permission edit must
      //    replay approvalPolicy: "untrusted" (not "never") on the next turn.
      await driver.sendMessage(fullUntrustedId, { text: "Turn 1" });
      timeoutPermOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(fullUntrustedId, {
          permissionMode: "read-only",
        }),
      );
      resumedTransports
        .get(fullUntrustedId)?.[0]
        ?.emitNotification("turn/completed", {
          threadId: fullUntrustedId,
          turn: { id: "turn_r4_1", status: "completed" },
        });
      await driver.sendMessage(fullUntrustedId, { text: "Turn 2" });
      assert.strictEqual(
        turnStartCalls.at(-1)?.approvalPolicy,
        "untrusted",
        "dangerFullAccess timeout recovery must preserve confirmed untrusted approvalPolicy",
      );
      assert.deepStrictEqual(turnStartCalls.at(-1)?.sandboxPolicy, {
        type: "dangerFullAccess",
      });

      // 2. Partial confirmation on cold Start next: thread/resume confirms
      //    read-only but omits effort; follow-up RPC sets effort only. If
      //    thread/queue/start fails and the managed `thread/resume` child exits
      //    before turn_context, retry on a fresh child must send BOTH read-only
      //    and low on the wire.
      await driver.updateSessionConfig(partialId, {
        permissionMode: "read-only",
        effort: "low",
      });
      failQueueStartOnce = true;
      await assert.rejects(driver.resumeSessionQueue(partialId));
      const managedPartialTransport = resumedTransports.get(partialId)?.[0];
      assert.ok(
        managedPartialTransport,
        "expected managed thread/resume transport for partialId",
      );
      managedPartialTransport.simulateCrash("exit after partial resume");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(
        (driver as unknown as { runtimes: Map<string, unknown> }).runtimes.has(
          partialId,
        ),
        false,
        "crashing the thread/resume transport must evict the managed runtime",
      );
      const snapAfterPartial = await driver.getSession(partialId);
      assert.strictEqual(
        snapAfterPartial?.config?.permissionMode,
        "read-only",
        "partial resume confirmation must keep read-only pending after child exit",
      );
      assert.strictEqual(
        snapAfterPartial?.config?.effort,
        "low",
        "follow-up effort update must stay pending after child exit",
      );
      const settingsBeforeRetry = settingsCalls.length;
      await driver.resumeSessionQueue(partialId);
      assert.strictEqual(
        resumedTransports.get(partialId)?.length,
        2,
        "retry Start next must spawn a fresh managed child",
      );
      assert.strictEqual(
        partialResumeCalls.at(-1)?.sandbox,
        "read-only",
        "fresh child thread/resume must re-send read-only sandbox",
      );
      assert.deepStrictEqual(
        partialResumeCalls.at(-1)?.config,
        { model_reasoning_effort: "low" },
        "fresh child thread/resume must re-send low effort",
      );
      const retrySettings = settingsCalls
        .slice(settingsBeforeRetry)
        .filter((c) => c.threadId === partialId);
      assert.strictEqual(
        retrySettings.at(-1)?.effort,
        "low",
        "fresh child must follow up with thread/settings/update for unconfirmed low effort",
      );

      // 2b. RC-52: Cold Start next where `thread/resume` auto-starts a turn
      //     (returns active status) while leaving `effort: "low"` unconfirmed
      //     must still push `thread/settings/update` for subsequent turns AND
      //     fail closed instead of succeeding cleanly.
      resumedTransports
        .get(partialId)?.[1]
        ?.simulateCrash("close before auto-start test");
      await new Promise((r) => setTimeout(r, 20));
      await driver.updateSessionConfig(partialId, {
        permissionMode: "read-only",
        effort: "low",
      });
      partialAutoStartRunning = true;
      const settingsBeforeAutoStart = settingsCalls.length;
      await assert.rejects(
        driver.resumeSessionQueue(partialId),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
        "cold Start next must fail closed when thread/resume auto-starts before confirming all overrides",
      );
      partialAutoStartRunning = false;
      assert.strictEqual(
        settingsCalls
          .slice(settingsBeforeAutoStart)
          .some((c) => c.threadId === partialId && c.effort === "low"),
        true,
        "unconfirmed effort must still be pushed via thread/settings/update for subsequent queued turns",
      );

      // 3. Starting a pre-turn fork whose resumed thread reports `untrusted` +
      //    `workspaceWrite` (matching the fork sidecar) must preserve
      //    `approvalPolicy: "untrusted"` on Fork Turn 1 itself — and when a
      //    mixed model + permission downgrade fails persistForkSidecar AND
      //    rollback RPC, confirmed model stays cached and Turn 2 re-asserts
      //    rollbackMode with `"untrusted"`.
      await driver.sendMessage(forkId, { text: "Fork Turn 1" });
      assert.strictEqual(
        turnStartCalls.at(-1)?.approvalPolicy,
        "untrusted",
        "Fork Turn 1 must preserve resumed approvalPolicy='untrusted' when reasserting the same sandbox",
      );
      assert.deepStrictEqual(turnStartCalls.at(-1)?.sandboxPolicy, {
        type: "workspaceWrite",
      });
      const origPersistSidecar = (
        driver as unknown as {
          persistForkSidecar: (
            id: string,
            data: Record<string, unknown>,
          ) => Promise<void>;
        }
      ).persistForkSidecar.bind(driver);
      let failSidecarOnce = true;
      (
        driver as unknown as {
          persistForkSidecar: (
            id: string,
            data: Record<string, unknown>,
          ) => Promise<void>;
        }
      ).persistForkSidecar = async (
        id: string,
        data: Record<string, unknown>,
      ) => {
        if (failSidecarOnce && id === forkId) {
          failSidecarOnce = false;
          throw new Error("disk full");
        }
        return origPersistSidecar(id, data);
      };
      failRollbackOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(forkId, {
          model: "gpt-5.4",
          permissionMode: "read-only",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      const forkSnap = await driver.getSession(forkId);
      assert.strictEqual(
        forkSnap?.config?.model,
        "gpt-5.4",
        "confirmed model must be preserved when fork sidecar write fails",
      );
      assert.strictEqual(
        forkSnap?.config?.permissionMode,
        "workspace-write",
        "unpersisted fork permission downgrade must be reverted in snapshot",
      );
      resumedTransports.get(forkId)?.[0]?.emitNotification("turn/completed", {
        threadId: forkId,
        turn: { id: "turn_r4_3", status: "completed" },
      });
      await driver.sendMessage(forkId, { text: "Fork Turn 2" });
      assert.strictEqual(
        turnStartCalls.at(-1)?.approvalPolicy,
        "untrusted",
        "failed fork rollback must restore confirmedApprovalPolicy='untrusted' for next turn recovery",
      );
      assert.deepStrictEqual(turnStartCalls.at(-1)?.sandboxPolicy, {
        type: "workspaceWrite",
      });

      // 4. Idle fork sidecar failure with mixed model + permission must let
      //    confirmed model supersede older previousPending model.
      resumedTransports.get(forkId)?.[0]?.emitNotification("turn/completed", {
        threadId: forkId,
        turn: { id: "turn_r4_4", status: "completed" },
      });
      // Seed a stale previousPending model to verify precedence.
      (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(forkId, { model: "gpt-old-stale" });
      failSidecarOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(forkId, {
          model: "gpt-6.2-astra",
          permissionMode: "read-only",
        }),
      );
      const pendingIdleFork = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(forkId);
      assert.strictEqual(
        pendingIdleFork?.model,
        "gpt-6.2-astra",
        "confirmed model must take precedence over stale previousPending on idle fork eviction",
      );
      assert.strictEqual(
        pendingIdleFork?.permissionMode,
        "workspace-write",
        "idle fork eviction must carry prior confirmed permissionMode rather than the unpersisted read-only edit",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver R6 regressions: safe pre-turn fork excludes inherited approvalPolicy='never', and cold Start next reconciles activeTurnId for Stop and preserves 409 queue_conflict on deleted head", async () => {
    const forkNeverId = "00000000-0000-4000-8000-0000000009b1";
    const forkNeverWs = await fs.realpath(
      await fs.mkdtemp(path.join(tmpDir, "fork-never-ws-")),
    );
    const forkNeverRollout = await writeRollout(
      tmpDir,
      forkNeverId,
      "R6 fork never exclusion",
    );
    const forkNeverText = (await fs.readFile(forkNeverRollout, "utf8")).replace(
      '"cwd":"/workspace/demo"',
      `"cwd":${JSON.stringify(forkNeverWs)}`,
    );
    await fs.writeFile(forkNeverRollout, forkNeverText, "utf8");
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const forkNeverIdentity = await captureDirectoryIdentity(forkNeverWs);
    await fs.writeFile(
      path.join(sidecarDir, `${forkNeverId}.json`),
      JSON.stringify({
        safePermissionMode: "read-only",
        explicitPermissionMode: "workspace-write",
        baseSize: (await fs.stat(forkNeverRollout)).size,
        forkedFrom: "codex:00000000-0000-4000-8000-000000000999",
        canonicalCwd: forkNeverWs,
        cwdIdentity: serializeCwdIdentity(forkNeverIdentity),
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const autoActiveId = "00000000-0000-4000-8000-0000000009b2";
    await writeRollout(
      tmpDir,
      autoActiveId,
      "R6 cold auto-start already active",
    );
    const deletedHeadId = "00000000-0000-4000-8000-0000000009b3";
    await writeRollout(tmpDir, deletedHeadId, "R6 cold deleted head");

    const turnStartCalls: Array<Record<string, unknown>> = [];
    const interruptCalls: Array<Record<string, unknown>> = [];
    let deletedQueueItems: Array<Record<string, unknown>> = [
      {
        id: "del-q-1",
        clientUserMessageId: "cid-del-q-1",
        input: [{ type: "text", text: "Concurrently deleted" }],
      },
    ];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            if (p.threadId === forkNeverId) {
              // Simulate a CLI that returns matching workspaceWrite sandbox
              // while retaining inherited approvalPolicy: "never".
              return {
                result: {
                  thread: { id: forkNeverId },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "never",
                  sandbox: { type: "workspaceWrite" },
                },
              };
            }
            if (p.threadId === autoActiveId) {
              // Reports idle on resume, leaves requested `effort: "low"`
              // unconfirmed, and then rejects `thread/queue/start` as already active.
              return {
                result: {
                  thread: { id: autoActiveId, status: { type: "idle" } },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "on-request",
                  sandbox: { type: "readOnly" },
                },
              };
            }
            if (p.threadId === deletedHeadId) {
              deletedQueueItems = [];
              return {
                result: {
                  thread: { id: deletedHeadId, status: { type: "idle" } },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "on-request",
                  sandbox: { type: "readOnly" },
                },
              };
            }
          }
          if (method === "thread/queue/list") {
            if (p.threadId === autoActiveId) {
              return {
                result: {
                  data: [
                    {
                      id: "auto-q-1",
                      clientUserMessageId: "cid-auto-q-1",
                      input: [{ type: "text", text: "Auto-started head" }],
                    },
                  ],
                  nextCursor: null,
                },
              };
            }
            if (p.threadId === deletedHeadId) {
              return {
                result: { data: deletedQueueItems, nextCursor: null },
              };
            }
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/queue/start") {
            if (p.threadId === autoActiveId) {
              return {
                error: {
                  code: -32000,
                  message: "thread already has an active or pending turn",
                },
              };
            }
            if (p.threadId === deletedHeadId) {
              return { error: { code: -32000, message: "queue is empty" } };
            }
            return { result: {} };
          }
          if (method === "thread/turns/list") {
            if (p.threadId === autoActiveId) {
              return {
                result: {
                  data: [
                    {
                      id: "turn_auto_active_1",
                      status: "inProgress",
                      items: [
                        {
                          type: "userMessage",
                          clientId: "cid-auto-q-1",
                          content: [
                            { type: "text", text: "Auto-started head" },
                          ],
                        },
                      ],
                    },
                  ],
                },
              };
            }
            return { result: { data: [] } };
          }
          if (method === "turn/interrupt") {
            interruptCalls.push(p);
            return { result: {} };
          }
          if (method === "turn/start") {
            turnStartCalls.push(p);
            return { result: { turn: { id: "turn_fork_never_1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // 1. RC-59: Safe pre-turn fork whose `thread/resume` returns matching
      //    `workspaceWrite` + inherited `approvalPolicy: "never"` MUST still
      //    force `approvalPolicy: "on-request"` on Fork Turn 1.
      await driver.sendMessage(forkNeverId, { text: "Fork Turn 1 safe check" });
      assert.strictEqual(
        turnStartCalls.at(-1)?.approvalPolicy,
        "on-request",
        "safe pre-turn fork must never preserve inherited approvalPolicy='never'",
      );
      assert.deepStrictEqual(turnStartCalls.at(-1)?.sandboxPolicy, {
        type: "workspaceWrite",
      });

      // 2. RC-58 (Stop after auto-start): Cold `Start next` with unconfirmed
      //    `effort: "low"` where `thread/queue/start` reports already active
      //    must reconcile `runtime.activeTurnId` BEFORE throwing `unsupported`
      //    so `interruptTurn` (Stop) succeeds.
      await driver.updateSessionConfig(autoActiveId, { effort: "low" });
      await assert.rejects(
        driver.resumeSessionQueue(autoActiveId),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      await driver.interruptTurn(autoActiveId);
      assert.strictEqual(
        interruptCalls.some(
          (c) =>
            c.threadId === autoActiveId && c.turnId === "turn_auto_active_1",
        ),
        true,
        "interruptTurn (Stop) must succeed using reconciled activeTurnId after cold auto-start warning",
      );

      // 3. RC-58 (Deleted head): Cold `Start next` with unconfirmed `effort: "low"`
      //    where the queue was concurrently deleted must throw `409 queue_conflict`,
      //    NOT misreport it as `unsupported` auto-start.
      await driver.updateSessionConfig(deletedHeadId, { effort: "low" });
      await assert.rejects(
        driver.resumeSessionQueue(deletedHeadId),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "queue_conflict",
        "concurrently deleted head must surface 409 queue_conflict even when resume left overrides unconfirmed",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver R7 regressions: Start next enforces approvalPolicy='on-request' on safe fork despite matching workspaceWrite + 'never', and reconciles activeTurnId for Stop when settings update fails after cold auto-start", async () => {
    const forkStartNextId = "00000000-0000-4000-8000-0000000009c1";
    const forkWs = await fs.realpath(
      await fs.mkdtemp(path.join(tmpDir, "fork-r7-ws-")),
    );
    const forkRollout = await writeRollout(
      tmpDir,
      forkStartNextId,
      "R7 fork Start next never exclusion",
    );
    const forkText = (await fs.readFile(forkRollout, "utf8")).replace(
      '"cwd":"/workspace/demo"',
      `"cwd":${JSON.stringify(forkWs)}`,
    );
    await fs.writeFile(forkRollout, forkText, "utf8");
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const forkIdentity = await captureDirectoryIdentity(forkWs);
    await fs.writeFile(
      path.join(sidecarDir, `${forkStartNextId}.json`),
      JSON.stringify({
        safePermissionMode: "workspace-write",
        baseSize: (await fs.stat(forkRollout)).size,
        forkedFrom: "codex:00000000-0000-4000-8000-000000000999",
        canonicalCwd: forkWs,
        cwdIdentity: serializeCwdIdentity(forkIdentity),
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const failedSettingsId = "00000000-0000-4000-8000-0000000009c2";
    await writeRollout(
      tmpDir,
      failedSettingsId,
      "R7 cold auto-start failed settings update",
    );

    const settingsUpdates: Array<Record<string, unknown>> = [];
    const queueStarts: Array<Record<string, unknown>> = [];
    const interruptCalls: Array<Record<string, unknown>> = [];

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            if (p.threadId === forkStartNextId) {
              // Matching sandbox (`workspaceWrite`) but inherited `approvalPolicy: "never"`.
              return {
                result: {
                  thread: { id: forkStartNextId, status: { type: "idle" } },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "never",
                  sandbox: { type: "workspaceWrite" },
                },
              };
            }
            if (p.threadId === failedSettingsId) {
              // Reports idle on resume while leaving `effort: "low"` unconfirmed;
              // meanwhile the queued head actually auto-started on the CLI side.
              return {
                result: {
                  thread: { id: failedSettingsId, status: { type: "idle" } },
                  model: "gpt-6.2-astra",
                  reasoningEffort: "high",
                  approvalPolicy: "on-request",
                  sandbox: { type: "readOnly" },
                },
              };
            }
          }
          if (method === "thread/settings/update") {
            settingsUpdates.push(p);
            if (p.threadId === failedSettingsId) {
              return {
                error: {
                  code: -32602,
                  message: "invalid effort value for current session",
                },
              };
            }
            return { result: {} };
          }
          if (method === "thread/queue/list") {
            if (p.threadId === forkStartNextId) {
              return {
                result: {
                  data: [
                    {
                      id: "fork-q-1",
                      clientUserMessageId: "cid-fork-q-1",
                      input: [{ type: "text", text: "Fork queued Turn 1" }],
                    },
                  ],
                  nextCursor: null,
                },
              };
            }
            if (p.threadId === failedSettingsId) {
              return {
                result: {
                  data: [
                    {
                      id: "fail-q-1",
                      clientUserMessageId: "cid-fail-q-1",
                      input: [{ type: "text", text: "Auto-started head" }],
                    },
                  ],
                  nextCursor: null,
                },
              };
            }
            return { result: { data: [], nextCursor: null } };
          }
          if (method === "thread/queue/start") {
            queueStarts.push(p);
            return { result: { turn: { id: "turn_fork_queue_1" } } };
          }
          if (method === "thread/turns/list") {
            if (p.threadId === failedSettingsId) {
              return {
                result: {
                  data: [
                    {
                      id: "turn_failed_settings_active_1",
                      status: "inProgress",
                      items: [
                        {
                          type: "userMessage",
                          clientId: "cid-fail-q-1",
                          content: [
                            { type: "text", text: "Auto-started head" },
                          ],
                        },
                      ],
                    },
                  ],
                },
              };
            }
            return { result: { data: [] } };
          }
          if (method === "turn/interrupt") {
            interruptCalls.push(p);
            return { result: {} };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // 1. RC-63: Sidecar-only safe fork (`workspace-write`) where `thread/resume`
      //    returns matching `workspaceWrite` + inherited `approvalPolicy: "never"`.
      //    `resumeSessionQueue` (`Start next`) MUST NOT treat permissions as
      //    confirmed; it must send `thread/settings/update` with
      //    `approvalPolicy: "on-request"` before `thread/queue/start`.
      await driver.resumeSessionQueue(forkStartNextId);
      const forkSettingsUpdate = settingsUpdates.find(
        (u) => u.threadId === forkStartNextId,
      );
      assert.ok(
        forkSettingsUpdate,
        "Start next on safe fork must call thread/settings/update when thread/resume returned approvalPolicy='never'",
      );
      assert.strictEqual(
        forkSettingsUpdate?.approvalPolicy,
        "on-request",
        "safe fork Start next must override inherited approvalPolicy='never' with 'on-request'",
      );
      assert.deepStrictEqual(forkSettingsUpdate?.sandboxPolicy, {
        type: "workspaceWrite",
      });
      assert.strictEqual(
        queueStarts.some((s) => s.threadId === forkStartNextId),
        true,
        "thread/queue/start should run after thread/settings/update corrects approvalPolicy",
      );

      // 2. RC-64: Cold `Start next` where `thread/resume` reports idle while
      //    auto-starting the head, and follow-up `thread/settings/update`
      //    rejects. Driver must still reconcile `activeTurnId` so `interruptTurn`
      //    (Stop) succeeds while preserving the settings failure for the caller.
      await driver.updateSessionConfig(failedSettingsId, { effort: "low" });
      await assert.rejects(
        driver.resumeSessionQueue(failedSettingsId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          /invalid effort value/i.test(err.message),
        "must preserve the settings update failure for the caller",
      );
      await driver.interruptTurn(failedSettingsId);
      assert.strictEqual(
        interruptCalls.some(
          (c) =>
            c.threadId === failedSettingsId &&
            c.turnId === "turn_failed_settings_active_1",
        ),
        true,
        "interruptTurn (Stop) must succeed after failed settings correction reconciled the auto-started turn",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver R8 regression (RC-69): explicit cold permissionMode='workspace-write' edit on safe pre-turn fork still overrides inherited approvalPolicy='never' before Start next", async () => {
    const forkId = "00000000-0000-4000-8000-0000000009c8";
    const forkWs = await fs.realpath(
      await fs.mkdtemp(path.join(tmpDir, "fork-r8-ws-")),
    );
    const forkRollout = await writeRollout(
      tmpDir,
      forkId,
      "R8 safe fork explicit cold permission edit",
    );
    const forkText = (await fs.readFile(forkRollout, "utf8")).replace(
      '"cwd":"/workspace/demo"',
      `"cwd":${JSON.stringify(forkWs)}`,
    );
    await fs.writeFile(forkRollout, forkText, "utf8");
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const forkIdentity = await captureDirectoryIdentity(forkWs);
    await fs.writeFile(
      path.join(sidecarDir, `${forkId}.json`),
      JSON.stringify({
        safePermissionMode: "workspace-write",
        baseSize: (await fs.stat(forkRollout)).size,
        forkedFrom: "codex:00000000-0000-4000-8000-000000000999",
        canonicalCwd: forkWs,
        cwdIdentity: serializeCwdIdentity(forkIdentity),
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const settingsUpdates: Array<Record<string, unknown>> = [];
    const queueStarts: Array<Record<string, unknown>> = [];
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            return {
              result: {
                thread: { id: forkId, status: { type: "idle" } },
                model: "gpt-6.2-astra",
                reasoningEffort: "high",
                approvalPolicy: "never",
                sandbox: { type: "workspaceWrite" },
              },
            };
          }
          if (method === "thread/settings/update") {
            settingsUpdates.push(p);
            return { result: {} };
          }
          if (method === "thread/queue/list") {
            return {
              result: {
                data: [
                  {
                    id: "fork-r8-q-1",
                    clientUserMessageId: "cid-fork-r8-q-1",
                    input: [{ type: "text", text: "Queued after cold PATCH" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "thread/queue/start") {
            queueStarts.push(p);
            return { result: { turn: { id: "turn_fork_r8_1" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // Explicit cold permission edit keeps `pendingConfigOverrides.permissionMode = "workspace-write"`
      // alongside the updated sidecar.
      await driver.updateSessionConfig(forkId, {
        permissionMode: "workspace-write",
      });
      await driver.resumeSessionQueue(forkId);

      assert.strictEqual(
        settingsUpdates.length,
        1,
        "Start next must still call thread/settings/update when explicit pending permissionMode matches sandbox but thread/resume returned approvalPolicy='never'",
      );
      assert.strictEqual(
        settingsUpdates[0].approvalPolicy,
        "on-request",
        "safe fork Start next must force approvalPolicy='on-request' instead of inherited 'never'",
      );
      assert.deepStrictEqual(settingsUpdates[0].sandboxPolicy, {
        type: "workspaceWrite",
      });
      assert.strictEqual(
        queueStarts.length,
        1,
        "thread/queue/start must proceed after approvalPolicy correction",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver R9 regressions (RC-69): ordinary non-fork thread preserves confirmed approvalPolicy='never' across effort retry, while sidecar-only safe fork retry after settings timeout still forces approvalPolicy='on-request'", async () => {
    // 1. Ordinary non-fork thread (already has rollout `turn_context`):
    //    `thread/resume` returns `approvalPolicy: "never"`, `sandbox: workspaceWrite`.
    //    Pending `{ effort: "low", permissionMode: "workspace-write" }` where
    //    `permissionMode` already matches `currentConfig.permissionMode` must NOT
    //    trigger `forkDisallowsNever` or overwrite `approvalPolicy: "never"`.
    const normalId = "00000000-0000-4000-8000-0000000009c9";
    const normalRollout = await writeRollout(
      tmpDir,
      normalId,
      "R9 ordinary non-fork thread",
    );
    await fs.appendFile(
      normalRollout,
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "turn_context",
        payload: {
          model: "gpt-6.2-astra",
          effort: "high",
          approval_policy: "never",
          sandbox_policy: { type: "workspaceWrite" },
        },
      })}\n`,
      "utf8",
    );

    // 2. Sidecar-only safe pre-turn fork (no rollout `turn_context`):
    //    First `resumeSessionQueue` (`Start next`) times out on
    //    `thread/settings/update` while Turn 1 is active (marking `permissionMode`
    //    in `uncertainSettingsFields`). Second `resumeSessionQueue` retry MUST
    //    still force `approvalPolicy: "on-request"` (NOT preserve `"never"`).
    const forkRetryId = "00000000-0000-4000-8000-0000000009ca";
    const forkWs = await fs.realpath(
      await fs.mkdtemp(path.join(tmpDir, "fork-r9-ws-")),
    );
    const forkRollout = await writeRollout(
      tmpDir,
      forkRetryId,
      "R9 sidecar-only safe fork timeout retry",
    );
    const forkText = (await fs.readFile(forkRollout, "utf8")).replace(
      '"cwd":"/workspace/demo"',
      `"cwd":${JSON.stringify(forkWs)}`,
    );
    await fs.writeFile(forkRollout, forkText, "utf8");
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const forkIdentity = await captureDirectoryIdentity(forkWs);
    await fs.writeFile(
      path.join(sidecarDir, `${forkRetryId}.json`),
      JSON.stringify({
        safePermissionMode: "workspace-write",
        baseSize: (await fs.stat(forkRollout)).size,
        forkedFrom: "codex:00000000-0000-4000-8000-000000000999",
        canonicalCwd: forkWs,
        cwdIdentity: serializeCwdIdentity(forkIdentity),
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const settingsUpdates: Array<Record<string, unknown>> = [];
    let failForkUpdateOnce = true;

    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            const tid = p.threadId as string;
            return {
              result: {
                thread: {
                  id: tid,
                  status: {
                    type: tid === forkRetryId ? "active" : "idle",
                  },
                },
                model: "gpt-6.2-astra",
                reasoningEffort: "high",
                approvalPolicy: "never",
                sandbox: { type: "workspaceWrite" },
              },
            };
          }
          if (method === "thread/turns/list") {
            return {
              result: {
                data: [
                  {
                    id: "turn_fork_r9_active",
                    status: "inProgress",
                    input: [{ type: "text", text: "Existing active turn" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "thread/queue/list") {
            return {
              result: {
                data: [
                  {
                    id: "r9-q-1",
                    clientUserMessageId: "cid-r9-q-1",
                    input: [{ type: "text", text: "Queued message" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "thread/settings/update") {
            settingsUpdates.push(p);
            if (p.threadId === forkRetryId && failForkUpdateOnce) {
              failForkUpdateOnce = false;
              return { error: { code: -32000, message: "request timed out" } };
            }
            return { result: {} };
          }
          if (method === "thread/queue/start") {
            return { result: { turn: { id: "turn_r9_started" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // Case 1: Ordinary non-fork thread with pending effort + matching permissionMode.
      await driver.updateSessionConfig(normalId, {
        effort: "low",
        permissionMode: "workspace-write",
      });
      await driver.resumeSessionQueue(normalId);
      const normalUpdate = settingsUpdates.find((u) => u.threadId === normalId);
      assert.ok(normalUpdate, "expected effort update for ordinary thread");
      assert.strictEqual(normalUpdate?.effort, "low");
      assert.strictEqual(
        normalUpdate?.approvalPolicy,
        undefined,
        "ordinary non-fork thread must NOT rewrite confirmed approvalPolicy='never' when correcting effort",
      );

      // Case 2: Sidecar-only safe fork — first Start next times out on
      // `thread/settings/update` (marking permissionMode uncertain), second
      // retry must STILL send `approvalPolicy: "on-request"`.
      await assert.rejects(
        driver.resumeSessionQueue(forkRetryId),
        (err: unknown) => err instanceof AgentControlError,
      );
      await driver.resumeSessionQueue(forkRetryId);
      const forkUpdates = settingsUpdates.filter(
        (u) => u.threadId === forkRetryId,
      );
      assert.strictEqual(forkUpdates.length, 2);
      assert.strictEqual(
        forkUpdates[0].approvalPolicy,
        "on-request",
        "initial safe fork correction must send approvalPolicy='on-request'",
      );
      assert.strictEqual(
        forkUpdates[1].approvalPolicy,
        "on-request",
        "safe fork retry after ambiguous settings timeout must STILL force approvalPolicy='on-request' rather than preserving inherited 'never'",
      );
    } finally {
      driver.dispose();
    }
  });

  test("CodexDriver R10 regression (RC-80): manual Send on a sidecar-only safe fork after an ambiguous settings timeout still forces approvalPolicy='on-request' instead of preserving inherited 'never'", async () => {
    const forkId = "00000000-0000-4000-8000-0000000009cb";
    const forkWs = await fs.realpath(
      await fs.mkdtemp(path.join(tmpDir, "fork-r10-ws-")),
    );
    const forkRollout = await writeRollout(
      tmpDir,
      forkId,
      "R10 safe fork manual Send after settings timeout",
    );
    const forkText = (await fs.readFile(forkRollout, "utf8")).replace(
      '"cwd":"/workspace/demo"',
      `"cwd":${JSON.stringify(forkWs)}`,
    );
    await fs.writeFile(forkRollout, forkText, "utf8");
    const sidecarDir = path.join(tmpDir, ".podium-forks");
    await fs.mkdir(sidecarDir, { recursive: true });
    const forkIdentity = await captureDirectoryIdentity(forkWs);
    await fs.writeFile(
      path.join(sidecarDir, `${forkId}.json`),
      JSON.stringify({
        safePermissionMode: "workspace-write",
        baseSize: (await fs.stat(forkRollout)).size,
        forkedFrom: "codex:00000000-0000-4000-8000-000000000999",
        canonicalCwd: forkWs,
        cwdIdentity: serializeCwdIdentity(forkIdentity),
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );

    let turnStartParams: Record<string, unknown> | undefined;
    const driver = new CodexDriver({
      getCodexHome: () => tmpDir,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      managedIdleTimeoutMs: 60_000,
      createAppServerClient: (opts) => {
        const transport = new ScriptedTransport((method, params) => {
          const p = (params as Record<string, unknown>) ?? {};
          if (method === "thread/resume") {
            return {
              result: {
                thread: { id: forkId, status: { type: "active" } },
                model: "gpt-6.2-astra",
                reasoningEffort: "high",
                approvalPolicy: "never",
                sandbox: { type: "workspaceWrite" },
              },
            };
          }
          if (method === "thread/turns/list") {
            return {
              result: {
                data: [
                  {
                    id: "turn_fork_r10_active",
                    status: "inProgress",
                    input: [{ type: "text", text: "Existing active turn" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "thread/queue/list") {
            return {
              result: {
                data: [
                  {
                    id: "r10-q-1",
                    clientUserMessageId: "cid-r10-q-1",
                    input: [{ type: "text", text: "Queued message" }],
                  },
                ],
                nextCursor: null,
              },
            };
          }
          if (method === "thread/settings/update") {
            return { error: { code: -32000, message: "request timed out" } };
          }
          if (method === "turn/start") {
            turnStartParams = p;
            return { result: { turn: { id: "turn_r10_manual" } } };
          }
          return { result: {} };
        });
        return new CodexAppServerClient({ ...opts, transport });
      },
    });

    try {
      // 1. First `resumeSessionQueue` times out on `thread/settings/update`
      //    while the thread is active, marking `permissionMode` uncertain.
      await assert.rejects(
        driver.resumeSessionQueue(forkId),
        (err: unknown) => err instanceof AgentControlError,
      );

      // 2. Simulate the active turn finishing without writing rollout
      //    `turn_context` so the fork sidecar remains authoritative, then
      //    dispatch via manual `sendMessage` (`turn/start`).
      const rt = (
        driver as unknown as {
          runtimes: Map<string, { status: string; activeTurnId?: string }>;
        }
      ).runtimes.get(forkId);
      assert.ok(rt);
      rt.status = "idle";
      rt.activeTurnId = undefined;

      await driver.sendMessage(forkId, { text: "Manual Send on safe fork" });
      assert.ok(turnStartParams, "expected turn/start request");
      assert.strictEqual(
        turnStartParams.approvalPolicy,
        "on-request",
        "manual Send on a safe pre-turn fork after settings timeout must force approvalPolicy='on-request' rather than preserving inherited 'never'",
      );
    } finally {
      driver.dispose();
    }
  });
});
