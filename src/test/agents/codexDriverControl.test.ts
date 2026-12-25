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

      // Mid-turn updateSessionConfig rejects with 409 turn_in_progress and configureSession is false.
      const runningSnap = await driver.getSession(threadId);
      assert.strictEqual(runningSnap?.capabilities.configureSession, false);
      await assert.rejects(
        driver.updateSessionConfig(threadId, { effort: "low" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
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
});
