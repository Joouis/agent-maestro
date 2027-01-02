import * as assert from "assert";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SecretStorage } from "vscode";

import { codexQuestionReply } from "../../agents/codexQuestionReply";
import { CopilotConnector } from "../../agents/copilotConnector";
import {
  CodexAppServerClient,
  CodexRpcError,
  JSON_RPC_ERROR_METHOD_NOT_FOUND,
} from "../../agents/drivers/codexAppServerClient";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import {
  completedThreadState,
  isDesktopCodexWriter,
  isInteractiveCodexCommand,
  lookupCodexReply,
  probeRolloutCompletion,
  submitCodexReply,
} from "../../agents/drivers/codexExternalReply";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import { SessionHub } from "../../agents/sessionHub";
import { SendMessageRequestSchema } from "../../server/schemas/podium";

suite("External reply transports", () => {
  const unfinishedTurn = {
    blockedReason: "Codex may still be working.",
    showLastUpdate: true,
  };

  test("native queue requires a finished turn, no pending work and a valid submission receipt", async () => {
    const methods: string[] = [];
    let status = "interrupted",
      queued = true;
    const client = {
      request: async (method: string, params: Record<string, unknown>) => {
        methods.push(method);
        assert.equal(params.threadId, "abc");
        if (method === "thread/turns/list") {
          return { data: [{ id: "last", status }] };
        }
        if (method === "thread/queue/list") {
          return { data: queued ? [{}] : [] };
        }
        if (method === "thread/queue/add") {
          assert.equal(params.clientUserMessageId, "request-1");
          assert.deepEqual(params.input, [
            { type: "text", text: "hello", text_elements: [] },
          ]);
          return { queuedSubmission: { id: "receipt" } };
        }
        assert.fail(method);
      },
    } as unknown as CodexAppServerClient;
    assert.equal(
      await completedThreadState(client, "abc", "cli", "last"),
      undefined,
    );
    status = "failed";
    assert.equal(
      await completedThreadState(client, "abc", "desktop:1", "other"),
      undefined,
    );
    const pending = await completedThreadState(client, "abc", "cli", "last");
    assert.ok(typeof pending === "object");
    assert.match(pending.blockedReason, /queued message/i);
    queued = false;
    assert.equal(
      typeof (await completedThreadState(client, "abc", "desktop:1", "last")),
      "string",
    );
    status = "completed";
    assert.ok(await completedThreadState(client, "abc", "cli", "last"));
    assert.equal(
      await submitCodexReply(client, "abc", "hello", "request-1"),
      "receipt",
    );
    assert.equal(methods.filter((m) => m === "thread/queue/add").length, 1);
  });
  test("lookup follows a client ID from queue to transcript and detects edits without writing", async () => {
    const input = { clientRequestId: randomUUID(), text: "continue" };
    const content = [{ type: "text", text: input.text }];
    const queued = [
      { clientUserMessageId: input.clientRequestId, input: content },
    ];
    const items = [{ type: "userMessage", clientId: "earlier", content }];
    const client = {
      request: async (method: string, params: Record<string, unknown>) => {
        assert.equal(params.threadId, "test");
        if (method === "thread/queue/list") {
          return { data: queued };
        }
        assert.equal(method, "thread/turns/list");
        assert.equal(params.itemsView, "full");
        return { data: [{ items }] };
      },
    } as unknown as CodexAppServerClient;
    const check = () => lookupCodexReply(client, "test", input);
    assert.equal(await check(), "queued");
    content[0].text = "changed";
    assert.equal(await check(), "edited");
    queued.pop();
    content[0].text = input.text;
    assert.equal(await check(), "unknown");
    items.push({ ...items[0], clientId: input.clientRequestId });
    assert.equal(await check(), "delivered");
    content[0].text = "changed";
    assert.equal(await check(), "edited");
  });
  test("only the explicit mode accepts a token and both request parameters are required", () => {
    const msg = {
      mode: "externalReply",
      text: "hello",
      externalReplyToken: randomUUID(),
      clientRequestId: randomUUID(),
    };
    assert.ok(SendMessageRequestSchema.safeParse(msg).success);
    for (const invalid of [
      { ...msg, clientRequestId: undefined },
      { ...msg, externalReplyToken: undefined },
      { ...msg, mode: "auto" },
    ]) {
      assert.ok(!SendMessageRequestSchema.safeParse(invalid).success);
    }
  });
  let home: string, service: CopilotConnector, secrets: Map<string, string>;
  setup(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "am-cp-idle-"));
    secrets = new Map();
    const storage = {
      get: async (k: string) => secrets.get(k),
      store: async (k: string, v: string) => {
        secrets.set(k, v);
      },
      delete: async (k: string) => {
        secrets.delete(k);
      },
    } as unknown as SecretStorage;
    service = new CopilotConnector(
      () => home,
      33333,
      storage,
      path.resolve(__dirname, "../../../assets/copilot/extension.mjs"),
    );
  });
  teardown(async () => {
    service.reset();
    await fs.rm(home, { recursive: true, force: true });
  });
  test("install and repair rotate a private connector credential, preserve siblings and remove only owned files", async () => {
    const file = path.join(home, "agent-maestro", "connector.json");
    assert.equal((await service.configure("install")).status, "installed");
    const key = JSON.parse(await fs.readFile(file, "utf8")).secret;
    assert.ok(await service.authenticate(key));
    assert.ok(!(await service.authenticate("not-a-connector")));
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    }
    await fs.writeFile(path.join(home, "agent-maestro", "keep"), "ok");
    await service.configure("repair");
    assert.ok(!(await service.authenticate(key)));
    await service.configure("uninstall");
    assert.equal(secrets.size, 0);
    assert.equal(
      await fs.readFile(path.join(home, "agent-maestro", "keep"), "utf8"),
      "ok",
    );
    await assert.rejects(fs.stat(file), { code: "ENOENT" });
  });
  test("never overwrite an unrelated extension at the destination", async () => {
    const dir = path.join(home, "extensions", "agent-maestro");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "extension.mjs");
    await fs.writeFile(file, "keep");
    for (const action of ["install", "repair", "uninstall"] as const) {
      await assert.rejects(service.configure(action));
    }
    assert.equal(await fs.readFile(file, "utf8"), "keep");
  });
  test("a silent turn cannot inherit an older completion and a standalone app-server is not a TUI", async () => {
    const file = path.join(home, "rollout.jsonl");
    const event = (type: string) =>
      JSON.stringify({
        type: "event_msg",
        payload: { type, turn_id: "current" },
      }) + "\n";
    await fs.writeFile(file, event("task_complete"));
    assert.equal(await probeRolloutCompletion(file), "current");
    await fs.appendFile(file, event("task_started"));
    await fs.utimes(file, 1, 1);
    assert.deepStrictEqual(await probeRolloutCompletion(file), unfinishedTurn);
    assert.equal(isInteractiveCodexCommand("codex --no-daemon"), true);
    assert.equal(
      isInteractiveCodexCommand("codex --config x app-server --stdio"),
      false,
    );
  });
  test("desktop needs a launcher in the same bundle, while ordinary TUI prompts can mention review", () => {
    const root = "/Applications/ChatGPT.app/Contents/";
    const exe = root + "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
    assert.ok(
      isDesktopCodexWriter(
        exe,
        root +
          "Frameworks/Codex Framework.framework/Helpers/Codex (Aperitif).app/Contents/MacOS/Codex (Aperitif)",
      ),
    );
    assert.ok(!isDesktopCodexWriter(exe, "/bin/zsh"));
    assert.ok(
      !isDesktopCodexWriter(
        exe,
        "/Applications/Codex.app/Contents/MacOS/Codex",
      ),
    );
    assert.ok(isInteractiveCodexCommand("codex please review this change"));
    assert.ok(!isInteractiveCodexCommand("codex --config x review"));
    assert.ok(!isInteractiveCodexCommand("codex -C /tmp/My Project exec test"));
    assert.ok(!isInteractiveCodexCommand("codex --image preview.png review"));
    assert.ok(!isInteractiveCodexCommand("codex --add-dir /tmp exec"));
    assert.ok(isInteractiveCodexCommand("codex --image review"));
  });
  test("a delayed completion cannot replace the latest started Codex turn for idle replies", async () => {
    const file = path.join(home, "late.jsonl");
    const record = (type: string, turn_id: string) =>
      JSON.stringify({ type: "event_msg", payload: { type, turn_id } }) + "\n";
    const starts = record("task_started", "a") + record("task_started", "b");
    await fs.writeFile(
      file,
      starts + record("task_complete", "b") + record("task_complete", "a"),
    );
    assert.strictEqual(await probeRolloutCompletion(file), "b");
    await fs.writeFile(file, starts + record("task_complete", "a"));
    assert.deepStrictEqual(await probeRolloutCompletion(file), unfinishedTurn);
    await fs.writeFile(
      file,
      starts + record("turn_aborted", "b") + record("task_complete", "a"),
    );
    assert.strictEqual(await probeRolloutCompletion(file), undefined);
    // An older turn's delayed abort must not block a later turn that completed.
    await fs.writeFile(
      file,
      starts + record("turn_aborted", "a") + record("task_complete", "b"),
    );
    assert.strictEqual(await probeRolloutCompletion(file), "b");
    // In a truncated tail without task_started, a turn with both task_complete
    // and turn_aborted for the same ID must still be rejected.
    await fs.writeFile(
      file,
      record("task_complete", "solo") + record("turn_aborted", "solo"),
    );
    assert.strictEqual(await probeRolloutCompletion(file), undefined);
  });

  test("late command results from earlier turns do not mask a completed Codex turn", async () => {
    const file = path.join(home, "late-commands.jsonl");
    const event = (type: string, turn_id?: string, item?: object) =>
      JSON.stringify({ type: "event_msg", payload: { type, turn_id, item } }) +
      "\n";
    const command = (turn: string | undefined, status = "failed") =>
      event("item_completed", turn, {
        type: "CommandExecution",
        id: "cmd-" + turn,
        status,
        exit_code: status === "failed" ? -1 : 0,
      });
    const done =
      event("task_started", "current") + event("task_complete", "current");
    const old = command("old");
    const check = async (
      records: string,
      expected?: string | typeof unfinishedTurn,
    ) => {
      await fs.writeFile(file, records);
      assert.deepStrictEqual(await probeRolloutCompletion(file), expected);
    };
    await check(
      event("task_started", "old") + event("task_complete", "old") + done + old,
      "current",
    );
    const priorCompletion = event("task_complete", "old");
    await check(done + old + command("older", "completed"), "current");
    await check(done + old + priorCompletion + old, "current");
    await check(
      event("task_started", "current") +
        command("current") +
        event("task_complete", "current") +
        priorCompletion,
      "current",
    );
    await check(
      done +
        old +
        event("task_started", "next") +
        event("task_complete", "next"),
      "next",
    );
    const nextStart = event("task_started", "next");
    await check(done + nextStart + old, unfinishedTurn);
    await check(done + nextStart + priorCompletion + old, unfinishedTurn);
    await check(done + nextStart + '{"type":');
    for (const blocker of [
      command("current"),
      command(undefined),
      command(""),
      command(" "),
      command(" current "),
      command("old", "in_progress"),
      event("item_completed", "old", { type: "AgentMessage" }),
      event("item_completed", "old", { type: "UserMessage" }),
      event("item_started", "old", { type: "CommandExecution" }),
      event("user_message", "other"),
      event("agent_message", "other"),
      event("turn_aborted", "current"),
      '{"type":',
    ]) {
      await check(done + blocker + old);
      await check(done + blocker + priorCompletion + old);
    }
    const response = (type: string, extra: object = {}) =>
      JSON.stringify({
        type: "response_item",
        payload: { type, call_id: "t", ...extra },
      }) + "\n";
    for (const type of [
      "function_call",
      "custom_tool_call",
      "function_call_output",
      "custom_tool_call_output",
      "reasoning",
      "unknown_tool_output",
    ]) {
      await check(done + old + response(type));
    }
    await check(done + old + response("message", { role: "user" }));
    const metadata = response("function_call", { name: "untrusted_input" });
    await check(done + old + '{"type":"response_item","payload":{}}\n');
    const output = response("function_call_output");
    await check(done + old + metadata);
    await check(done + old + output + metadata);
    await check(done + old + metadata + output + output);
    await check(
      done +
        old +
        metadata +
        response("function_call_output", { call_id: "unrelated" }),
    );
    await check(done + old + metadata + output, "current");
    await check(old);
    await check(
      event("task_started", "current") + event("task_complete", "older") + old,
      unfinishedTurn,
    );
    await check(
      event("task_complete", "older") + event("task_complete", "current") + old,
    );
    await check(done + event("task_complete", "old") + command("current"));
  });

  test("a newly requested Codex goal blocks idle replies before its turn starts", async () => {
    const file = path.join(home, "goal.jsonl");
    const record = (payload: object) =>
      JSON.stringify({ type: "event_msg", payload }) + "\n";
    const done =
      record({ type: "task_complete", turn_id: "finished" }) +
      record({
        type: "item_completed",
        turn_id: "old",
        item: { type: "CommandExecution", status: "failed", exit_code: -1 },
      });
    const goal = {
      type: "thread_goal_updated",
      goal: { status: "active", objective: "Test" },
    };
    await fs.writeFile(file, done + record(goal));
    assert.strictEqual(await probeRolloutCompletion(file), undefined);
    await fs.writeFile(file, done + record({ ...goal, origin: "automatic" }));
    assert.strictEqual(await probeRolloutCompletion(file), "finished");
    await fs.writeFile(
      file,
      done + record({ ...goal, goal: { ...goal.goal, status: "complete" } }),
    );
    assert.strictEqual(await probeRolloutCompletion(file), "finished");
  });

  test("Desktop restart preserves a verified idle offer after six late commands and still rechecks before dispatch", async () => {
    const id = randomUUID();
    const dir = path.join(home, "sessions", "2026", "12", "17");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "rollout-2026-12-17T04-14-50-" + id + ".jsonl");
    const record = (type: string, payload: object) =>
      JSON.stringify({ type, payload }) + "\n";
    const event = (type: string, turn_id: string, item?: object) =>
      record("event_msg", { type, turn_id, item });
    const old = Array.from({ length: 6 }, (_, i) => "earlier-" + i);
    const done =
      record("session_meta", {
        id,
        cwd: home,
        source: "vscode",
        originator: "Codex Desktop",
      }) +
      old
        .map((t) => event("task_started", t) + event("task_complete", t))
        .join("") +
      event("task_started", "latest") +
      record("turn_context", { turn_id: "latest", cwd: home }) +
      record("response_item", {
        type: "function_call_output",
        call_id: "large",
        output: "x".repeat(600 * 1024),
      }) +
      event("task_complete", "latest");
    const cleanup = old
      .map((t, i) =>
        event("item_completed", t, {
          type: "CommandExecution",
          id: "cmd-" + i,
          status: "failed",
          exit_code: -1,
        }),
      )
      .join("");
    await fs.writeFile(file, done);
    let turn = { id: "latest", status: "completed" },
      queued = false,
      writer = "desktop:123",
      connections = 0,
      submissions = 0;
    let duringCheck = "";
    let onQueue: (() => Promise<void>) | undefined;
    let onRename: (() => Promise<void>) | undefined;
    const driver = new CodexDriver({
      platform: "darwin",
      getCodexHome: () => home,
      checkCliAvailable: async () => true,
      checkExternalWriter: async () => writer,
      checkDaemonSocket: async () => false,
      createAppServerClient: () =>
        ({
          connect: async () => {
            connections++;
          },
          close() {},
          request: async (method: string) => {
            if (method === "thread/turns/list") {
              return { data: [turn] };
            }
            if (method === "thread/name/set") {
              await onRename?.();
              return {};
            }
            if (method === "thread/queue/list") {
              await onQueue?.();
              if (duringCheck) {
                await fs.appendFile(file, duringCheck);
              }
              return { data: queued ? [{}] : [] };
            }
            assert.strictEqual(method, "thread/queue/add");
            submissions++;
            return { queuedSubmission: { id: "receipt" } };
          },
        }) as unknown as CodexAppServerClient,
    });
    let clock = Date.now();
    const hub = new SessionHub([driver], { now: () => clock });
    const key = "codex:" + id;
    const detail = async () => (await hub.getSessionDetail(key))!;
    const send = (token: string) =>
      hub.sendMessage(key, {
        text: "test",
        mode: "externalReply",
        externalReplyToken: token,
        clientRequestId: randomUUID(),
      });
    try {
      await hub.listSessions();
      const before = (await detail()).externalReplyToken;
      assert.ok(before);
      writer = "desktop:456";
      await fs.appendFile(file, cleanup);
      const after = (await detail()).externalReplyToken;
      assert.ok(after && before !== after);
      await assert.rejects(send(before), { code: "session_busy" });
      turn = { id: "another", status: "completed" };
      assert.strictEqual((await detail()).externalReplyToken, undefined);
      turn = { id: "latest", status: "inProgress" };
      const working = await detail();
      assert.strictEqual(working.externalReplyToken, undefined);
      assert.match(working.externalReplyBlockedReason ?? "", /still working/i);
      turn.status = "completed";
      queued = true;
      const waiting = await detail();
      assert.strictEqual(waiting.externalReplyToken, undefined);
      assert.match(waiting.externalReplyBlockedReason ?? "", /queue/i);
      // Hold a rename in another tab until the queue check has returned.
      for (const hasMessage of [true, false]) {
        queued = hasMessage;
        let release!: () => void;
        let rename!: Promise<unknown>;
        onQueue = () =>
          new Promise<void>((started, reject) => {
            onRename = () =>
              new Promise<void>((resolve) => {
                release = resolve;
                started();
              });
            rename = driver.renameSession(id, queued ? "First" : "Second");
            void rename.catch(reject);
          });
        const pending = await detail();
        release();
        await rename;
        assert.strictEqual(pending.capabilities.sendMessage, false);
        assert.strictEqual(pending.externalReplyToken, undefined);
        assert.match(
          pending.externalReplyBlockedReason ?? "",
          queued ? /queue/i : /confirm.*idle/i,
        );
      }
      queued = false;
      onQueue = undefined;
      for (const type of ["function_call_output", "unknown_tool_output"]) {
        const beforeOutput = (await detail()).externalReplyToken;
        assert.ok(beforeOutput);
        duringCheck = record("response_item", {
          type,
          call_id: "unrelated",
          output: "ok",
        });
        await assert.rejects(send(beforeOutput), { code: "session_busy" });
        assert.strictEqual(submissions, 0);
        duringCheck = "";
        turn.id = "after-" + type;
        await fs.appendFile(
          file,
          event("task_started", turn.id) + event("task_complete", turn.id),
        );
      }
      const stale = (await detail()).externalReplyToken;
      assert.ok(stale);
      duringCheck = event("item_completed", turn.id, {
        id: "same",
        type: "CommandExecution",
        status: "completed",
        exit_code: 0,
      });
      await assert.rejects(send(stale), {
        code: "session_busy",
        message: /confirm.*idle/i,
      });
      assert.strictEqual(submissions, 0);
      duringCheck = "";
      const blocked = await detail();
      assert.strictEqual(blocked.externalReplyToken, undefined);
      assert.strictEqual(blocked.capabilities.sendMessage, false);
      assert.match(blocked.externalReplyBlockedReason ?? "", /confirm.*idle/i);
      await fs.appendFile(file, event("task_started", "new"));
      const updated = Math.floor(clock / 1000) - 4 * 60;
      await fs.utimes(file, updated, updated);
      const beforeProbe = connections;
      for (const [minutes, age] of [
        [-1, undefined],
        [0, "just now"],
        [4, "4m ago"],
        [5, "5m ago"],
        [60, "1h ago"],
        [1440, "1d ago"],
      ] as const) {
        clock = updated * 1000 + minutes * 60_000;
        const quiet = await detail();
        assert.strictEqual(quiet.externalReplyToken, undefined);
        assert.strictEqual(quiet.capabilities.sendMessage, false);
        assert.strictEqual(
          quiet.externalReplyBlockedReason,
          unfinishedTurn.blockedReason,
        );
        assert.strictEqual(quiet.externalReplyUpdateAge, age);
      }
      assert.strictEqual(connections, beforeProbe);
      assert.strictEqual(submissions, 0);
      await fs.appendFile(
        file,
        record("event_msg", {
          type: "task_complete",
          turn_id: "new",
          error: { message: "Request Failed: 413 failed to parse request" },
        }),
      );
      turn = { id: "new", status: "failed" };
      const finished = await detail();
      assert.strictEqual(finished.externalReplyBlockedReason, undefined);
      assert.strictEqual(finished.externalReplyUpdateAge, undefined);
      const token = finished.externalReplyToken;
      assert.ok(token);
      await fs.appendFile(file, cleanup);
      await send(token);
      await assert.rejects(send(token), { code: "session_busy" });
      assert.strictEqual(submissions, 1);
    } finally {
      hub.dispose();
    }
  });

  test("a live Desktop question offer accepts its exact answer once and refuses a stale or unrelated reply", async () => {
    const id = randomUUID(),
      dir = path.join(home, "sessions", "2026", "12", "09");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "rollout-2026-12-09T12-00-00-" + id + ".jsonl");
    const questions = [{ title: "Pick?", options: ["Blue", "Green"] }];
    const item = (type: string, id: string) => ({
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn",
        item: {
          type,
          id,
          delivery: "async",
          phase: "final_answer",
          questions,
          content: [{ type: "Text", text: "Pick?\n- Blue\n- Green" }],
        },
      },
    });
    const recs = [
      {
        type: "session_meta",
        payload: {
          id,
          cwd: home,
          source: "vscode",
          originator: "Codex Desktop",
        },
      },
      { type: "turn_context", payload: { turn_id: "turn", cwd: home } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
      item("AgentMessage", "q1"),
      {
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "previous" },
      },
    ];
    await fs.writeFile(
      file,
      recs.map((r) => JSON.stringify(r) + "\n").join(""),
    );
    const writes: string[] = [];
    const quiet = new Date(Date.now() - 5 * 60_000);
    await fs.utimes(file, quiet, quiet);
    let writer = "desktop:123";
    let queueMode = "empty";
    const driver = new CodexDriver({
      platform: "darwin",
      getCodexHome: () => home,
      checkCliAvailable: async () => true,
      checkExternalWriter: async () => writer,
      createAppServerClient: () =>
        ({
          connect: async () => {},
          close() {},
          request: async (
            method: string,
            args: { input: { text: string }[] },
          ) => {
            if (method === "thread/turns/list") {
              return { data: [{ id: "turn", status: "interrupted" }] };
            }
            if (method === "thread/queue/list") {
              if (queueMode === "timeout") {
                throw new Error("timeout");
              }
              if (queueMode === "unsupported") {
                throw new CodexRpcError(
                  JSON_RPC_ERROR_METHOD_NOT_FOUND,
                  "unknown method",
                );
              }
              return { data: queueMode === "queued" ? [{}] : [] };
            }
            assert.equal(method, "thread/queue/add");
            writes.push(args.input[0].text);
            return { queuedSubmission: { id: "receipt" } };
          },
        }) as unknown as CodexAppServerClient,
    });
    const hub = new SessionHub([driver]);
    const key = "codex:" + id;
    const text = codexQuestionReply("q1", questions, ["Blue"]);
    const offer = async () => {
      const detail = await hub.getSessionDetail(key);
      assert.ok(detail?.externalReplyToken);
      return detail.externalReplyToken;
    };
    const send = (token: string, value = text) =>
      hub.sendMessage(key, {
        mode: "externalReply",
        text: value,
        clientRequestId: randomUUID(),
        externalReplyToken: token,
      });
    try {
      await driver.listSessions();
      assert.strictEqual(
        (await hub.getSessionDetail(key))?.status,
        "waiting_question",
      );
      writer = "cli:321";
      const reopened = await hub.getSessionDetail(key);
      assert.strictEqual(reopened?.externalReplyToken, undefined);
      assert.strictEqual(reopened?.capabilities.sendMessage, false);
      assert.strictEqual(reopened?.lockState, "busy");
      writer = "desktop:123";
      for (queueMode of ["timeout", "unsupported", "queued"]) {
        const blocked = await hub.getSessionDetail(key);
        assert.strictEqual(blocked?.externalReplyToken, undefined);
        assert.strictEqual(blocked?.capabilities.sendMessage, false);
        assert.strictEqual(blocked?.lockState, "busy");
      }
      await fs.utimes(file, new Date(), new Date());
      const waiting = await hub.getSessionDetail(key);
      assert.strictEqual(waiting?.status, "waiting_question");
      assert.strictEqual(waiting?.externalReplyBlockedReason, undefined);
      queueMode = "empty";
      await assert.rejects(async () => send("missing"));
      await assert.rejects(send(await offer(), "unrelated"));
      await assert.rejects(
        send(await offer(), codexQuestionReply("q2", questions, ["Blue"])),
      );
      const first = await offer();
      writer = "desktop:456";
      await assert.rejects(send(first));
      assert.equal(writes.length, 0);
      const accepted = await offer();
      await send(accepted);
      await assert.rejects(send(accepted));
      assert.deepStrictEqual(writes, [text]);
      await fs.appendFile(
        file,
        JSON.stringify(item("UserMessage", "reply")) + "\n",
      );
      const answered = await driver.externalReplyState(id, "q1");
      assert.ok(typeof answered === "object" && answered.blockedReason);
      assert.deepStrictEqual(writes, [text]);
    } finally {
      hub.dispose();
    }
  });
  test("a Codex queue waiting beyond the submission hold retains its receipt without another offer", async () => {
    const id = randomUUID(),
      dir = path.join(home, "sessions", "2026", "12", "09");
    await fs.mkdir(dir, { recursive: true });
    const records = [
      { type: "session_meta", payload: { id, cwd: home, source: "cli" } },
      { type: "turn_context", payload: { turn_id: "done", cwd: home } },
      {
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "done" },
      },
    ];
    await fs.writeFile(
      path.join(dir, "rollout-2026-12-09T12-00-00-" + id + ".jsonl"),
      records
        .map((r) => JSON.stringify({ ...r, timestamp: "2026-12-09T12:00:00Z" }))
        .join("\n") + "\n",
    );
    let clock = 0,
      submissions = 0;
    const clientRequestId = randomUUID();
    const driver = new CodexDriver({
      platform: "darwin",
      getCodexHome: () => home,
      checkCliAvailable: async () => true,
      checkExternalWriter: async () => "desktop:123",
      createAppServerClient: () =>
        ({
          connect: async () => {},
          close: () => {},
          request: async (method: string, params: Record<string, unknown>) => {
            if (method === "thread/turns/list") {
              return { data: [{ id: "done", status: "completed" }] };
            }
            if (method === "thread/queue/list") {
              return {
                data: submissions
                  ? [
                      {
                        id: "pending",
                        clientUserMessageId: clientRequestId,
                        input: [{ type: "text", text: "sample" }],
                      },
                    ]
                  : [],
              };
            }
            assert.equal(method, "thread/queue/add");
            assert.equal(params.clientUserMessageId, clientRequestId);
            submissions++;
            return { queuedSubmission: { id: "pending" } };
          },
        }) as unknown as CodexAppServerClient,
    });
    const hub = new SessionHub([driver], { now: () => clock });
    try {
      await hub.listSessions();
      const key = "codex:" + id;
      const initial = (await hub.getSessionDetail(key))!;
      assert.ok(initial.externalReplyToken);
      await hub.sendMessage(key, {
        mode: "externalReply",
        text: "sample",
        externalReplyToken: initial.externalReplyToken,
        clientRequestId,
      });
      clock = 31000;
      const held = (await hub.getSessionDetail(key))!;
      assert.strictEqual(
        held.externalReplyContext,
        initial.externalReplyContext,
      );
      assert.strictEqual(held.externalReplyToken, undefined);
      assert.strictEqual(held.capabilities.sendMessage, false);
      clock = 125000;
      assert.equal(
        await hub.getExternalReplyStatus(key, {
          text: "sample",
          clientRequestId,
        }),
        "queued",
      );
      assert.equal(submissions, 1);
    } finally {
      hub.dispose();
    }
  });

  test("large trailing records are scanned up to a bounded window", async () => {
    const file = path.join(home, "tail.jsonl");
    const done = JSON.stringify({
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "finished" },
    });
    for (const size of [96, 600]) {
      const extra = JSON.stringify({
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          padding: "a".repeat(size * 1024),
        },
      });
      await fs.writeFile(file, done + "\n" + extra + "\n");
      assert.equal(
        await probeRolloutCompletion(file),
        size === 96 ? "finished" : undefined,
      );
    }
  });
  test("Codex probe failure before submission allows a refresh of the same idle turn", async () => {
    const id = randomUUID();
    const dir = path.join(home, "sessions", "2026", "12", "09");
    await fs.mkdir(dir, { recursive: true });
    const records = [
      { type: "session_meta", payload: { id, cwd: home, source: "cli" } },
      { type: "turn_context", payload: { turn_id: "done", cwd: home } },
      {
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "done" },
      },
    ];
    await fs.writeFile(
      path.join(dir, "rollout-2026-12-09T12-00-00-" + id + ".jsonl"),
      records
        .map((r) => JSON.stringify({ ...r, timestamp: "2026-12-09T12:00:00Z" }))
        .join("\n") + "\n",
    );
    let fail = false;
    let unsupported = false;
    let selectedHome = home;
    let switchAfter = 0;
    let submissions = 0;
    const driver = new CodexDriver({
      platform: "darwin",
      getCodexHome: () => selectedHome,
      checkCliAvailable: async () => true,
      checkExternalWriter: async () => {
        if (switchAfter > 0 && --switchAfter === 0) {
          selectedHome = path.join(home, "other");
        }
        return "desktop:123";
      },
      createAppServerClient: () =>
        ({
          connect: async () => {
            if (fail) {
              throw new Error("timeout");
            }
          },
          request: async (method: string) => {
            if (method === "thread/turns/list") {
              if (unsupported) {
                throw new CodexRpcError(
                  JSON_RPC_ERROR_METHOD_NOT_FOUND,
                  "unknown method",
                );
              }
              return { data: [{ id: "done", status: "completed" }] };
            }
            if (method === "thread/queue/add") {
              submissions++;
            }
            assert.equal(method, "thread/queue/list");
            return { data: [] };
          },
          close: () => {},
        }) as unknown as CodexAppServerClient,
    });
    const hub = new SessionHub([driver]);
    try {
      await hub.listSessions();
      const key = "codex:" + id;
      const offer = (await hub.getSessionDetail(key))?.externalReplyToken;
      assert.ok(offer);
      const sidecars = path.join(home, ".podium-forks");
      await fs.mkdir(sidecars, { recursive: true });
      const sidecar = path.join(sidecars, id + ".json");
      await fs.writeFile(sidecar, "invalid");
      const unsafe = await hub.getSessionDetail(key);
      assert.strictEqual(unsafe?.capabilities.sendMessage, false);
      assert.ok(unsafe?.externalReplyBlockedReason);
      await fs.unlink(sidecar);
      const refreshed = (await hub.getSessionDetail(key))?.externalReplyToken;
      assert.ok(refreshed);
      fail = true;
      await assert.rejects(
        hub.sendMessage(key, {
          mode: "externalReply",
          text: "test",
          externalReplyToken: refreshed,
          clientRequestId: randomUUID(),
        }),
        { code: "session_busy" },
      );
      const unavailable = await hub.getSessionDetail(key);
      assert.strictEqual(unavailable?.capabilities.sendMessage, false);
      assert.match(
        unavailable?.externalReplyBlockedReason ?? "",
        /confirm.*idle/i,
      );
      fail = false;
      unsupported = true;
      const legacy = await hub.getSessionDetail(key);
      assert.match(legacy?.externalReplyBlockedReason ?? "", /\bDoctor\b/);
      assert.strictEqual(legacy?.capabilities.sendMessage, false);
      unsupported = false;
      const next = (await hub.getSessionDetail(key))?.externalReplyToken;
      assert.ok(next && next !== offer);
      switchAfter = 2;
      await assert.rejects(
        hub.sendMessage(key, {
          mode: "externalReply",
          text: "test",
          externalReplyToken: next,
          clientRequestId: randomUUID(),
        }),
        { code: "session_busy" },
      );
      assert.notEqual(selectedHome, home);
      assert.equal(submissions, 0);
    } finally {
      hub.dispose();
    }
  });
  test("a replacement poll recovers even when the old connection closes late", async () => {
    const old = new AbortController(),
      fresh = new AbortController();
    const poll = {
      id: "demo",
      connection: randomUUID(),
      ownerPid: process.pid,
      seq: 1,
      idle: randomUUID(),
      kind: "poll" as const,
    };
    const replacement = { ...poll, connection: randomUUID() };
    const a = service.exchange(poll, old.signal);
    const b = service.exchange(replacement, fresh.signal);
    assert.equal(service.state(poll.id), undefined);
    const overlap = service.exchange(replacement, fresh.signal);
    await b;
    assert.equal(service.state(poll.id), undefined);
    old.abort();
    await a;
    const c = service.exchange(replacement, fresh.signal);
    await overlap;
    assert.ok(service.state(poll.id));
    fresh.abort();
    await c;
  });
  test("a home switch isolates even a live poll with the same native session ID", async () => {
    const original = home;
    const cancel = new AbortController();
    const input = {
      id: "demo",
      connection: randomUUID(),
      ownerPid: process.pid,
      seq: 1,
      idle: randomUUID(),
      kind: "poll" as const,
    };
    const first = service.epoch;
    const poll = service.exchange(input, cancel.signal, first);
    try {
      const offer = service.state(input.id);
      assert.ok(offer);
      home = path.join(original, "other");
      assert.equal(service.owns(input.id), false);
      assert.equal(service.state(input.id), undefined);
      assert.equal((await service.status()).connected, 0);
      await assert.rejects(service.exchange(input, cancel.signal, first), {
        code: "session_busy",
      });
      await assert.rejects(service.exchange(input, cancel.signal), {
        code: "session_busy",
      });
      await assert.rejects(service.send(input.id, offer, "test"), {
        code: "session_busy",
      });
      const next = service.exchange(
        { ...input, connection: randomUUID() },
        cancel.signal,
      );
      assert.ok(service.state(input.id));
      await assert.rejects(service.send(input.id, offer, "test"), {
        code: "session_busy",
      });
      cancel.abort();
      assert.deepEqual(await next, {});
      assert.deepEqual(await poll, {});
    } finally {
      home = original;
      cancel.abort();
    }
  });
  test("uninstall follows its original home even across a settings change and formatted JSON", async () => {
    const original = home;
    const other = path.join(original, "other");
    const config = (root: string) =>
      path.join(root, "agent-maestro", "connector.json");
    try {
      await service.configure("install");
      await fs.writeFile(
        config(home),
        JSON.stringify(
          JSON.parse(await fs.readFile(config(home), "utf8")),
          null,
          2,
        ),
      );
      assert.equal((await service.status()).status, "installed");
      home = other;
      await service.configure("install");
      home = original;
      const pending = service.configure("uninstall");
      home = other;
      assert.deepEqual(await pending, { status: "absent", connected: 0 });
      await assert.rejects(fs.stat(config(original)), { code: "ENOENT" });
      assert.equal((await service.status()).status, "installed");
      assert.equal(secrets.size, 1);
    } finally {
      home = original;
    }
  });
  test("rotation ends old polls without surrendering ownership and rejects requests authenticated before rotation", async () => {
    await service.configure("install");
    const epoch = service.epoch;
    const input = {
      id: "demo",
      connection: randomUUID(),
      ownerPid: process.pid,
      seq: 1,
      idle: randomUUID(),
      kind: "poll" as const,
    };
    const a = new AbortController();
    const previous = service.exchange(input, a.signal, epoch);
    await service.configure("repair");
    await previous;
    assert.ok(service.owns(input.id));
    assert.equal(service.state(input.id), undefined);
    await assert.rejects(service.exchange(input, a.signal, epoch));
    const next = service.exchange(
      { ...input, connection: randomUUID() },
      a.signal,
    );
    assert.ok(service.state(input.id));
    assert.equal(service.owns(input.id, new Set([process.pid])), false);
    a.abort();
    await next;
    assert.ok(service.owns(input.id));
    await service.configure("uninstall");
    assert.ok(service.owns(input.id));
    assert.equal(service.state(input.id), undefined);
  });
  test("uninstall revokes access even if the script was replaced or the entire home disappeared", async () => {
    await service.configure("install");
    const script = path.join(
      home,
      "extensions",
      "agent-maestro",
      "extension.mjs",
    );
    const config = path.join(home, "agent-maestro", "connector.json");
    await fs.writeFile(
      config,
      (await fs.readFile(config, "utf8")).slice(0, -12),
    );
    assert.equal((await service.configure("repair")).status, "installed");
    await fs.writeFile(script, "preserve");
    await assert.rejects(service.configure("uninstall"));
    assert.equal(secrets.size, 0);
    assert.equal(await fs.readFile(script, "utf8"), "preserve");
    await assert.rejects(fs.stat(config));
    await fs.unlink(script);
    await service.configure("install");
    await fs.rm(home, { recursive: true });
    assert.equal((await service.status()).status, "repair");
    await service.configure("uninstall");
    assert.equal(secrets.size, 0);
  });
  test("desktop-only replies require an active idle poll and matched receipt. A lost poll never authorizes ACP takeover", async () => {
    const id = randomUUID();
    const dir = path.join(home, "session-state", id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "workspace.yaml"),
      "cwd: " + home + "\nname: Test\n",
    );
    await fs.writeFile(
      path.join(dir, "events.jsonl"),
      JSON.stringify({
        type: "user.message",
        id: "seed",
        timestamp: new Date().toISOString(),
        data: { content: "seed" },
      }) + "\n",
    );
    const driver = new CopilotDriver({
      getCopilotHome: () => home,
      checkCliAvailable: async () => false,
      connector: service,
    });
    const data = {
      id,
      ownerPid: process.pid,
      seq: 1,
      idle: randomUUID(),
      connection: randomUUID(),
    };
    const abort = new AbortController();
    try {
      const poll = service.exchange({ ...data, kind: "poll" }, abort.signal);
      const state = await driver.externalReplyState(id);
      assert.ok(state);
      // If a previously readable transcript disappears (`ENOENT`), externalReplyState
      // must fail closed rather than dispatching over stale cached events.
      const eventsPath = path.join(dir, "events.jsonl");
      const savedEvents = await fs.readFile(eventsPath, "utf8");
      await fs.unlink(eventsPath);
      try {
        assert.equal(
          await driver.externalReplyState(id),
          undefined,
          "externalReplyState must reject missing transcript even when tail was cached",
        );
      } finally {
        await fs.writeFile(eventsPath, savedEvents, "utf8");
      }
      const restoredState = await driver.externalReplyState(id);
      assert.equal(restoredState, state);
      const sent = driver.sendExternalReply(id, state, "text");
      const cmd = await poll;
      assert.equal(cmd.text, "text");
      await assert.rejects(
        service.exchange(
          {
            ...data,
            kind: "receipt",
            requestId: randomUUID(),
            receiptId: "bad",
          },
          abort.signal,
        ),
      );
      await service.exchange(
        {
          ...data,
          kind: "receipt",
          requestId: cmd.requestId,
          receiptId: "correct",
        },
        abort.signal,
      );
      assert.equal(await sent, "correct");
      const next = service.exchange(
        { ...data, seq: 2, idle: randomUUID(), kind: "poll" },
        abort.signal,
      );
      await assert.rejects(driver.sendExternalReply(id, state, "stale"), {
        code: "session_busy",
      });
      abort.abort();
      await next;
      assert.ok(service.owns(id));
      assert.equal(await driver.externalReplyState(id), undefined);
    } finally {
      driver.dispose();
    }
  });
});
