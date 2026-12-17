import * as assert from "assert";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SecretStorage } from "vscode";

import { codexQuestionReply } from "../../agents/codexQuestionReply";
import { CopilotConnector } from "../../agents/copilotConnector";
import { CodexAppServerClient } from "../../agents/drivers/codexAppServerClient";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import {
  completedThreadState,
  isDesktopCodexWriter,
  isInteractiveCodexCommand,
  latestCompletedTurn,
  submitCodexReply,
} from "../../agents/drivers/codexExternalReply";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import { SessionHub } from "../../agents/sessionHub";
import { SendMessageRequestSchema } from "../../server/schemas/podium";

suite("External reply transports", () => {
  test("native queue requires completed turn, no pending work and a valid submission receipt", async () => {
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
    status = "completed";
    assert.deepEqual(await completedThreadState(client, "abc", "cli", "last"), {
      queued: true,
    });
    queued = false;
    assert.ok(await completedThreadState(client, "abc", "cli", "last"));
    assert.equal(await submitCodexReply(client, "abc", "hello"), "receipt");
    assert.equal(methods.filter((m) => m === "thread/queue/add").length, 1);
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
    assert.equal(await latestCompletedTurn(file), "current");
    await fs.appendFile(file, event("task_started"));
    await fs.utimes(file, 1, 1);
    assert.equal(await latestCompletedTurn(file), undefined);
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
    assert.strictEqual(await latestCompletedTurn(file), "b");
    await fs.writeFile(file, starts + record("task_complete", "a"));
    assert.strictEqual(await latestCompletedTurn(file), undefined);
    await fs.writeFile(
      file,
      starts + record("turn_aborted", "b") + record("task_complete", "a"),
    );
    assert.strictEqual(await latestCompletedTurn(file), undefined);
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
              return { data: [] };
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
      assert.strictEqual(await driver.externalReplyState(id, "q1"), undefined);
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
    const driver = new CodexDriver({
      platform: "darwin",
      getCodexHome: () => home,
      checkCliAvailable: async () => true,
      checkExternalWriter: async () => "desktop:123",
      createAppServerClient: () =>
        ({
          connect: async () => {},
          close: () => {},
          request: async (method: string) => {
            if (method === "thread/turns/list") {
              return { data: [{ id: "done", status: "completed" }] };
            }
            if (method === "thread/queue/list") {
              return { data: submissions ? [{ id: "pending" }] : [] };
            }
            assert.equal(method, "thread/queue/add");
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
        clientRequestId: randomUUID(),
      });
      clock = 31000;
      const held = (await hub.getSessionDetail(key))!;
      assert.strictEqual(
        held.externalReplyContext,
        initial.externalReplyContext,
      );
      assert.strictEqual(held.externalReplyToken, undefined);
      assert.strictEqual(held.capabilities.sendMessage, false);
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
        type: "response_item",
        payload: "a".repeat(size * 1024),
      });
      await fs.writeFile(file, done + "\n" + extra + "\n");
      assert.equal(
        await latestCompletedTurn(file),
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
      fail = true;
      await assert.rejects(
        hub.sendMessage(key, {
          mode: "externalReply",
          text: "test",
          externalReplyToken: offer,
          clientRequestId: randomUUID(),
        }),
        { code: "session_busy" },
      );
      fail = false;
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
