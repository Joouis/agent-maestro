import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import type { AcpTransport } from "../../agents/drivers/acpClient";
import {
  AgyDriver,
  parseAgyModelsCliOutput,
  splitAgyModelAndEffort,
} from "../../agents/drivers/agyDriver";
import { AgentControlError, type SessionStreamEvent } from "../../agents/types";

class ScriptedAgyTransport implements AcpTransport {
  readonly pid?: number;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  pendingPromptId?: number;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(pid = 7200) {
    this.pid = pid;
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);

    const id = msg.id as number | undefined;
    const method = msg.method as string | undefined;
    if (method === "initialize" && id !== undefined) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          });
        }
      });
    } else if (method === "session/load" && id !== undefined) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit({ jsonrpc: "2.0", id, result: {} });
        }
      });
    } else if (method === "session/prompt" && id !== undefined) {
      this.pendingPromptId = id;
    } else if (method === "session/close" && id !== undefined) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.emit({ jsonrpc: "2.0", id, result: {} });
        }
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

  emit(obj: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(obj));
  }

  resolvePrompt(stopReason = "end_turn"): void {
    if (this.pendingPromptId === undefined) {
      return;
    }
    const id = this.pendingPromptId;
    this.pendingPromptId = undefined;
    this.emit({ jsonrpc: "2.0", id, result: { stopReason } });
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

async function seedAgyManagedSession(
  agyHome: string,
  sessionId: string,
): Promise<void> {
  const logsDir = path.join(
    agyHome,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await fs.mkdir(logsDir, { recursive: true });
  await fs.writeFile(
    path.join(logsDir, "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-10T07:00:00.000Z",
      content: "<USER_REQUEST>\nInitial agy prompt\n</USER_REQUEST>",
    })}\n`,
    "utf8",
  );
  const convDir = path.join(agyHome, "conversations");
  await fs.mkdir(convDir, { recursive: true });
  await fs.writeFile(path.join(convDir, `${sessionId}.db`), "db", "utf8");
  const presDir = path.join(agyHome, "presence");
  await fs.mkdir(presDir, { recursive: true });
  await fs.writeFile(path.join(presDir, `${sessionId}.lock`), "", "utf8");
}

suite("AgyDriver Managed ACP Control Test Suite", () => {
  let tmpDir: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-agy-ctrl-"));
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function managedSession(idleTimeoutMs?: number) {
    const id = "33333333-3333-4333-8333-333333333333";
    await seedAgyManagedSession(tmpDir, id);
    const transport = new ScriptedAgyTransport();
    const driver = new AgyDriver({
      idleTimeoutMs,
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Managed Agy" },
      ],
      createTransport: () => transport,
    });
    const file = path.join(
      tmpDir,
      "brain",
      id,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    return { id, file, driver, transport };
  }

  test("defers idle release while an unanswered Agy question is being viewed", async () => {
    const { id, file, driver, transport } = await managedSession(30);
    try {
      driver.watchSession(id);
      await driver.sendMessage(id, { text: "Pick a color" });
      const questions = [{ question: "Color?", options: ["Blue", "Green"] }];
      await fs.appendFile(
        file,
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "ask_question", args: { questions } }],
        }) + "\n",
      );
      const finished = new Promise<void>((resolve) =>
        driver.setOnTurnFinished(() => resolve()),
      );
      transport.resolvePrompt();
      await finished;
      assert.equal(driver.hasPendingQuestion(id), true);
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.equal(transport.closed, false);
      driver.unwatchSession(id);
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.equal(transport.closed, true);
      assert.equal(driver.hasPendingQuestion(id), false);
    } finally {
      driver.dispose();
    }
  });

  test("rebuilds a managed Agy transcript under a new generation after disconnect", async () => {
    const { id, file, driver } = await managedSession();
    try {
      const cursor = (await driver.getEvents(id)).at(-1)!.seq;
      await driver.sendMessage(id, { text: "work" });
      const previous = driver.getTurnJournal(id)!;
      assert.equal(driver["managed"].getTurnJournal(id), previous);
      driver.stopWatching();
      const replacement = Array.from({ length: cursor + 2 }, (_, i) => ({
        step_index: i,
        type: "USER_INPUT",
        content: "New prompt " + i,
      }));
      await fs.writeFile(
        file + ".new",
        replacement.map((x) => JSON.stringify(x)).join("\n") + "\n",
      );
      await fs.rename(file + ".new", file);
      const resumed = await driver.getEvents(id, cursor);
      assert.equal(resumed.length, 2);
      const current = driver.getTurnJournal(id)!;
      assert.notEqual(current.generation, previous.generation);
      assert.equal(driver["managed"].getTurnJournal(id), current);
    } finally {
      driver.dispose();
    }
  });

  test("a stable compact fallback tracks cancellation while the full log is incomplete", async () => {
    const { id, file, driver, transport } = await managedSession();
    try {
      await driver.getEvents(id);
      await fs.writeFile(
        path.join(path.dirname(file), "transcript_full.jsonl"),
        '{"step_index":',
      );
      await driver.sendMessage(id, { text: "next" });
      await fs.appendFile(
        file,
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "next" }) +
          "\n",
      );
      transport.resolvePrompt("cancelled");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await driver.getEvents(id);
      const outcome = driver.getTurnJournal(id)!.snapshot()[0];
      assert.equal(outcome?.completion.outcome, "interrupted");
      assert.equal(outcome.opener.id, "agy-user-1");
    } finally {
      driver.dispose();
    }
  });

  test("a full log read failure still leaves the compact fallback unverified", async () => {
    const { id, file, driver } = await managedSession();
    try {
      const full = path.join(path.dirname(file), "transcript_full.jsonl");
      await fs.copyFile(file, full);
      await driver.getEvents(id);
      const tail = driver["activeTails"].get(id)!;
      assert.equal(tail.tailer.filePath, full);
      tail.tailer.readNewLines = async () => {
        throw new Error("EIO");
      };
      assert.equal(await driver["pollSessionTail"](id, false), false);
      assert.equal(tail.tailer.filePath, file);
    } finally {
      driver.dispose();
    }
  });

  test("Agy leaves a cancellation unassigned after an unread identical prompt", async () => {
    const { id, file, driver, transport } = await managedSession();
    const write = (step: number) =>
      fs.appendFile(
        file,
        JSON.stringify({
          step_index: step,
          type: "USER_INPUT",
          content: "same",
        }) + "\n",
      );
    try {
      await driver.getEvents(id);
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      await write(1);
      reader.readNewLines = async () => {
        throw new Error("EACCES");
      };
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      assert.equal(driver["managed"].getTurnJournal(id), undefined);
      transport.resolvePrompt();
      await new Promise<void>((resolve) => setImmediate(resolve));
      reader.readNewLines = read;
      const beforeC = await driver.getEvents(id);
      assert.ok(
        beforeC.some((e) => e.type === "user_message" && e.id === "agy-user-1"),
      );
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      assert.ok(driver["managed"].getTurnJournal(id));
      await write(2);
      transport.resolvePrompt("cancelled");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await driver.getEvents(id);
      const before = driver.getTurnJournal(id)?.snapshot();
      await write(3);
      await driver.getEvents(id);
      assert.deepStrictEqual(
        [before, driver.getTurnJournal(id)?.snapshot()],
        [[], []],
      );
    } finally {
      driver.dispose();
    }
  });
  test("an untracked retry cannot inherit a missing Agy prompt's outcome", async () => {
    const { id, file, driver, transport } = await managedSession();
    try {
      await driver.sendMessage(id, { text: "same" });
      assert.ok(driver["managed"].getTurnJournal(id));
      transport.resolvePrompt("cancelled");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await driver.getEvents(id);
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      reader.readNewLines = async () => {
        throw new Error("EACCES");
      };
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      assert.equal(driver["managed"].getTurnJournal(id), undefined);
      await fs.appendFile(
        file,
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "same" }) +
          "\n",
      );
      reader.readNewLines = read;
      await driver.getEvents(id);
      assert.deepEqual(driver.getTurnJournal(id)!.snapshot(), []);
    } finally {
      driver.dispose();
    }
  });

  test("an unread Agy prompt cannot inherit a later cancellation when refresh silently fails", async () => {
    const { id, driver, transport } = await managedSession();
    try {
      await driver.getEvents(id);
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      await fs.appendFile(
        reader.filePath,
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "same" }) +
          "\n",
      );
      reader.readNewLines = async () => {
        throw new Error("EACCES");
      };
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      transport.resolvePrompt("cancelled");
      await new Promise<void>((resolve) => setImmediate(resolve));
      reader.readNewLines = read;
      await driver.getEvents(id);
      assert.deepEqual(driver.getTurnJournal(id)?.snapshot(), []);
      assert.equal(driver["managed"].getTurnJournal(id), undefined);
      await driver.sendMessage(id, { text: "recovered" });
      assert.ok(driver["managed"].getTurnJournal(id));
      transport.resolvePrompt();
    } finally {
      driver.dispose();
    }
  });

  test("handles non-blocking sendMessage, string-ID permissions (allow_once/reject_once without accept_session), unified interruptTurn, external presence lock on cold & idle reuse, idle release, and crash expiry", async () => {
    const sessId = "33333333-3333-4333-8333-333333333333";
    await seedAgyManagedSession(tmpDir, sessId);

    let presenceLocked = true;
    const transports: ScriptedAgyTransport[] = [];
    const streamEvents: SessionStreamEvent[] = [];

    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      idleTimeoutMs: 60,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => presenceLocked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Managed Agy" },
      ],
      createTransport: () => {
        const t = new ScriptedAgyTransport();
        transports.push(t);
        return t;
      },
    });
    driver.startWatching(
      () => {},
      (_id, ev) => streamEvents.push(ev),
    );

    try {
      // Cold send blocked when external presence lock is held.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(transports.length, 0);

      // Release presence lock -> sendMessage returns started immediately.
      presenceLocked = false;
      const sendRes = await driver.sendMessage(sessId, { text: "Run command" });
      assert.strictEqual(sendRes.action, "started");
      assert.strictEqual(transports.length, 1);

      const t = transports[0];
      // Inbound agy permission request uses STRING rpcId and only allow_once/reject_once.
      t.emit({
        jsonrpc: "2.0",
        id: "2",
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: {
            toolCallId: "tc-agy-1",
            name: "run_command",
            title: "Run echo hi",
            kind: "execute",
            args: { CommandLine: "echo hi" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });

      const pending = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending.length, 1);
      assert.deepStrictEqual(pending[0].actions, [
        "accept",
        "decline",
        "cancel",
      ]);
      assert.strictEqual(pending[0].sessionScopeSummary, undefined);

      await driver.respondInteraction(sessId, pending[0].requestId, {
        kind: "approval",
        decision: "accept",
      });
      assert.ok(
        t.sent.some(
          (m) =>
            m.id === "2" &&
            (
              (m.result as Record<string, unknown>)?.outcome as Record<
                string,
                unknown
              >
            )?.optionId === "allow",
        ),
      );

      // Interrupt running turn.
      await driver.interruptTurn(sessId);
      assert.ok(t.sent.some((m) => m.method === "session/cancel"));

      t.resolvePrompt("cancelled");
      await new Promise((r) => setTimeout(r, 20));

      // Re-acquire external presence lock while child is idle -> next send fails 409 and closes child.
      presenceLocked = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked while idle" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(t.closed, true);

      // Unlock, start a new turn, open permission, then crash -> pending expires.
      presenceLocked = false;
      await driver.sendMessage(sessId, { text: "Crash turn" });
      const t2 = transports[1];
      t2.emit({
        jsonrpc: "2.0",
        id: "9",
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: { toolCallId: "tc-agy-2", kind: "execute", title: "Run" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);
      t2.simulateCrash("killed");
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.outcome === "expired",
        ),
      );

      // Start one more turn and verify idle release after 60ms.
      await driver.sendMessage(sessId, { text: "Idle release" });
      const t3 = transports[2];
      t3.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 110));
      assert.strictEqual(t3.closed, true);
    } finally {
      driver.dispose();
    }
  });

  test("splits Agy model/effort names, parses `agy models` CLI output, and applies cold & live ACP session/set_config_option", async () => {
    assert.deepStrictEqual(splitAgyModelAndEffort("gemini-4-neon-xhigh"), {
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    assert.deepStrictEqual(splitAgyModelAndEffort("gemini-4-flash"), {
      model: "gemini-4-flash",
    });

    const parsedCli = parseAgyModelsCliOutput(
      [
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-flash\tGemini 4 Flash",
      ].join("\n"),
    );
    assert.strictEqual(parsedCli.models.length, 2);
    assert.deepStrictEqual(parsedCli.models[0], {
      value: "gemini-4-neon",
      label: "Gemini 4 Neon",
      supportedEfforts: ["low", "high", "xhigh"],
    });
    assert.deepStrictEqual(parsedCli.models[1], {
      value: "gemini-4-flash",
      label: "Gemini 4 Flash",
      supportedEfforts: [],
    });

    const sessId = "66666666-6666-4666-8666-666666666666";
    await seedAgyManagedSession(tmpDir, sessId);
    const transcriptPath = path.join(
      tmpDir,
      "brain",
      sessId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.appendFile(
      transcriptPath,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T07:00:05.000Z",
        model: "gemini-4-neon-high",
        content: "Ready.",
        tool_calls: [],
      })}\n`,
      "utf8",
    );

    const agyConfigOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-flash", name: "Gemini 4 Flash" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    ];

    class ConfigScriptedAgyTransport extends ScriptedAgyTransport {
      override send(line: string): void {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        const method = msg.method as string | undefined;
        if (method === "session/load" && id !== undefined) {
          this.sent.push(msg);
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: { configOptions: agyConfigOptions },
              });
            }
          });
          return;
        }
        if (method === "session/set_config_option" && id !== undefined) {
          this.sent.push(msg);
          const p = msg.params as { configId?: string; value?: string };
          const updated = agyConfigOptions.map((c) =>
            c.id === p.configId ? { ...c, currentValue: p.value } : c,
          );
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: { configOptions: updated },
              });
            }
          });
          return;
        }
        super.send(line);
      }
    }

    const transports: ConfigScriptedAgyTransport[] = [];
    let locked = false;
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => locked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Agy Config Session" },
      ],
      createTransport: () => {
        const t = new ConfigScriptedAgyTransport();
        transports.push(t);
        return t;
      },
    });

    try {
      const snap = await driver.getSession(sessId);
      assert.deepStrictEqual(snap?.config, {
        model: "gemini-4-neon",
        effort: "high",
      });
      assert.strictEqual(snap?.capabilities.configureSession, true);

      // Invalid permission mode rejects with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(sessId, {
          permissionMode: "bogusMode",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Cold update queues values and replays on session/load.
      const cold = await driver.updateSessionConfig(sessId, {
        model: "gemini-4-flash",
        effort: "xhigh",
        permissionMode: "accept-edits",
      });
      assert.deepStrictEqual(cold.config, {
        model: "gemini-4-flash",
        effort: "xhigh",
        permissionMode: "accept-edits",
      });

      await driver.sendMessage(sessId, { text: "Run turn" });
      assert.strictEqual(transports.length, 1);
      const t = transports[0];
      assert.ok(
        t.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId === "model" &&
            (m.params as Record<string, unknown>)?.value === "gemini-4-flash",
        ),
      );
      assert.ok(
        t.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId ===
              "thought_level" &&
            (m.params as Record<string, unknown>)?.value === "xhigh",
        ),
      );
      assert.ok(
        t.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId === "mode" &&
            (m.params as Record<string, unknown>)?.value === "accept-edits",
        ),
      );

      // Mid-turn update rejects with 409 turn_in_progress.
      await assert.rejects(
        driver.updateSessionConfig(sessId, { permissionMode: "plan" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );

      t.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      const opts = await driver.getConfigOptions(sessId);
      assert.deepStrictEqual(
        opts.permissionModes.map((m) => m.value),
        ["default", "accept-edits", "plan", "bypassPermissions"],
      );
      assert.strictEqual(
        opts.permissionModes.find((m) => m.value === "bypassPermissions")
          ?.dangerous,
        true,
      );

      const live = await driver.updateSessionConfig(sessId, {
        permissionMode: "plan",
      });
      assert.strictEqual(live.config?.permissionMode, "plan");

      // External presence lock on idle managed runtime marks lockState=busy,
      // sets configureSession=false, and blocks config update with 409 session_busy.
      locked = true;
      const lockedIdleOpts = await driver.getConfigOptions(sessId);
      assert.strictEqual(lockedIdleOpts.editable.model, false);
      assert.strictEqual(lockedIdleOpts.editable.permissionMode, false);
      assert.strictEqual((await driver.getSession(sessId))?.lockState, "busy");
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "low" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
    } finally {
      driver.dispose();
    }
  });

  test("restores managed settings after idle before the next Antigravity prompt", async () => {
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await seedAgyManagedSession(tmpDir, id);
    const transports: ResumeTransport[] = [];
    const bypassFlags: boolean[] = [];
    let ignoreModelChange = false;
    class ResumeTransport extends ScriptedAgyTransport {
      readonly current: Record<string, string> = {
        model: "gemini-3.1-pro",
        thought_level: "low",
        mode: "default",
      };
      override send(line: string): void {
        const msg = JSON.parse(line);
        if (
          msg.method !== "session/load" &&
          msg.method !== "session/set_config_option"
        ) {
          super.send(line);
          return;
        }
        this.sent.push(msg);
        if (msg.method === "session/set_config_option") {
          const { configId, value } = msg.params;
          if (value === "unavailable-model") {
            queueMicrotask(() =>
              this.emit({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32602, message: "Model unavailable" },
              }),
            );
            return;
          }
          if (configId !== "model" || !ignoreModelChange) {
            this.current[configId] = value;
          }
          if (configId === "model") {
            this.current.thought_level = "low";
          }
        }
        const configOptions = Object.entries(this.current).map(
          ([id, currentValue]) => ({
            id,
            currentValue,
            options: [{ value: currentValue }],
          }),
        );
        queueMicrotask(() =>
          this.emit({ jsonrpc: "2.0", id: msg.id, result: { configOptions } }),
        );
      }
    }
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      idleTimeoutMs: 30,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Idle" },
      ],
      createTransport: (_nativeId, _cwd, options) => {
        const t = new ResumeTransport();
        bypassFlags.push(options?.bypassPermissions === true);
        transports.push(t);
        return t;
      },
    });
    const waitForRelease = async (t: ResumeTransport) => {
      for (let i = 0; i < 100 && !t.closed; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(t.closed);
    };
    try {
      const config = {
        model: "gemini-4-carbon",
        effort: "high",
        permissionMode: "plan",
      };
      await driver.updateSessionConfig(id, config);
      await driver.sendMessage(id, { text: "first" });
      const log = path.join(
        tmpDir,
        "brain",
        id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const response = (step_index: number, model: string) =>
        JSON.stringify({
          step_index,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model,
          content: "Done",
          tool_calls: [],
        }) + "\n";
      await fs.appendFile(log, response(1, "gemini-4-carbon-high"));
      transports[0].resolvePrompt("end_turn");
      await driver.updateSessionConfig(id, { permissionMode: "plan" });
      driver.stopWatching();
      await waitForRelease(transports[0]);
      assert.strictEqual(
        (await driver.getSession(id))?.controlMode,
        "discovered",
      );
      assert.deepStrictEqual(
        (await driver.getConfigOptions(id)).current,
        config,
      );
      await driver.sendMessage(id, { text: "second" });
      const second = transports[1];
      assert.deepStrictEqual(second.current, {
        model: config.model,
        thought_level: config.effort,
        mode: config.permissionMode,
      });
      assert.strictEqual(second.sent.at(-1)?.method, "session/prompt");
      // Finish the turn while a watcher still holds a pre-append read.
      const tail = driver["activeTails"].get(id)!.tailer;
      const read = tail.readNewLines.bind(tail);
      let sampled!: () => void;
      const started = new Promise<void>((resolve) => {
        sampled = resolve;
      });
      let resume!: () => void;
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      tail.readNewLines = async () => {
        const result = await read();
        tail.readNewLines = read;
        sampled();
        await gate;
        return result;
      };
      const snapshot = driver.getSession(id);
      await started;
      await fs.appendFile(log, response(2, "gemini-4-carbon-high"));
      second.resolvePrompt("end_turn");
      await new Promise<void>((resolve) => setImmediate(resolve));
      resume();
      await snapshot;
      await waitForRelease(second);
      assert.deepStrictEqual((await driver.getSession(id))?.config, config);
      await driver.updateSessionConfig(id, {
        permissionMode: "bypassPermissions",
      });
      ignoreModelChange = true;
      await assert.rejects(
        driver.sendMessage(id, { text: "do not send to the default model" }),
        (e: unknown) =>
          e instanceof AgentControlError && e.code === "unsupported",
      );
      assert.ok(!transports[2].sent.some((m) => m.method === "session/prompt"));
      assert.strictEqual(bypassFlags[2], true);
      assert.strictEqual(
        (await driver.getSession(id))?.config?.permissionMode,
        "plan",
      );
      ignoreModelChange = false;
      await driver.sendMessage(id, { text: "retry after recovery" });
      assert.strictEqual(bypassFlags[3], false);
      assert.strictEqual(transports[3].current.mode, "plan");
      assert.strictEqual(transports[3].current.model, config.model);
      assert.strictEqual(transports[3].sent.at(-1)?.method, "session/prompt");
      transports[3].resolvePrompt("end_turn");
      await waitForRelease(transports[3]);
      await fs.appendFile(log, response(3, "gemini-3.1-pro-low"));
      assert.deepStrictEqual((await driver.getSession(id))?.config, {
        model: "gemini-3.1-pro",
        effort: "low",
      });
      await driver.sendMessage(id, { text: "after external turn" });
      assert.ok(
        !transports[4].sent.some(
          (m) => m.method === "session/set_config_option",
        ),
      );
      transports[4].resolvePrompt("end_turn");
      await driver.updateSessionConfig(id, config);
      // The watcher can observe an external turn while the old process is still idle.
      await fs.appendFile(log, response(4, "gemini-4-neon-low"));
      assert.strictEqual((await driver.getSession(id))?.controlMode, "managed");
      await assert.rejects(
        driver.updateSessionConfig(id, { model: "unavailable-model" }),
        /Model unavailable/,
      );
      await waitForRelease(transports[4]);
      assert.deepStrictEqual((await driver.getSession(id))?.config, {
        model: "gemini-4-neon",
        effort: "low",
      });
      const changed = await driver.updateSessionConfig(id, {
        model: "gemini-4-carbon",
      });
      assert.strictEqual(changed.config?.effort, undefined);
      await driver.sendMessage(id, { text: "switch back" });
      transports[5].resolvePrompt("end_turn");
      await driver.updateSessionConfig(id, config);
      await waitForRelease(transports[5]);
      const previous = await driver.updateSessionConfig(id, {
        model: "gemini-4-neon",
      });
      assert.strictEqual(previous.config?.effort, undefined);
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver clears stale effort on non-effort models, validates effort, aborts on afterLoad failure, handles current_mode_update, and isolates per-session current config", async () => {
    const sessA = "77777777-7777-4777-8777-777777777771";
    const sessB = "77777777-7777-4777-8777-777777777772";
    await seedAgyManagedSession(tmpDir, sessA);
    await seedAgyManagedSession(tmpDir, sessB);

    const transcriptA = path.join(
      tmpDir,
      "brain",
      sessA,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.appendFile(
      transcriptA,
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T07:01:00.000Z",
          model: "gemini-4-neon-xhigh",
          content: "First",
          tool_calls: [],
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T07:02:00.000Z",
          model: "gemini-4-flash",
          content: "Switched to non-effort model",
          tool_calls: [],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const agyConfigOptions = [
      {
        id: "model",
        category: "model",
        currentValue: "gemini-4-flash",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-flash", name: "Gemini 4 Flash" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        currentValue: "plan",
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    ];

    let failConfigId: string | undefined = "mode";
    class EdgeAgyTransport extends ScriptedAgyTransport {
      override send(line: string): void {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        const method = msg.method as string | undefined;
        if (method === "session/load" && id !== undefined) {
          this.sent.push(msg);
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: { configOptions: agyConfigOptions },
              });
            }
          });
          return;
        }
        if (method === "session/set_config_option" && id !== undefined) {
          this.sent.push(msg);
          const p = msg.params as { configId?: string; value?: string };
          queueMicrotask(() => {
            if (!this.closed) {
              if (failConfigId && p.configId === failConfigId) {
                this.emit({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -32602, message: "unsupported option" },
                });
              } else {
                const updated = agyConfigOptions.map((c) =>
                  c.id === p.configId ? { ...c, currentValue: p.value } : c,
                );
                this.emit({
                  jsonrpc: "2.0",
                  id,
                  result: { configOptions: updated },
                });
              }
            }
          });
          return;
        }
        super.send(line);
      }
    }

    const transports: EdgeAgyTransport[] = [];
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: sessA, cwd: workspaceDir, title: "Agy A" },
        { sessionId: sessB, cwd: workspaceDir, title: "Agy B" },
      ],
      createTransport: () => {
        const t = new EdgeAgyTransport();
        transports.push(t);
        return t;
      },
    });

    try {
      // Stale effort from earlier `gemini-4-neon-xhigh` cleared when `gemini-4-flash` appears.
      const snapA = await driver.getSession(sessA);
      assert.deepStrictEqual(snapA?.config, { model: "gemini-4-flash" });

      // Invalid effort value rejected with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(sessA, { effort: "bogus" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Failed afterLoad replay aborts sendMessage BEFORE session/prompt and clears override.
      await driver.updateSessionConfig(sessA, { permissionMode: "plan" });
      await assert.rejects(
        driver.sendMessage(sessA, { text: "Must abort" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(transports.length, 1);
      assert.strictEqual(
        transports[0].sent.some((m) => m.method === "session/prompt"),
        false,
      );
      assert.strictEqual(
        (await driver.getSession(sessA))?.config?.permissionMode,
        undefined,
      );

      // Load sessA cleanly -> current_mode_update updates mode live, and sessA's current
      // config does NOT leak into unprobed sessB.
      failConfigId = undefined;
      await driver.sendMessage(sessA, { text: "Start A" });
      const liveA = transports[transports.length - 1];
      liveA.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sessA,
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId: "accept-edits",
          },
        },
      });
      assert.strictEqual(
        (await driver.getSession(sessA))?.config?.permissionMode,
        "accept-edits",
      );

      const optsB = await driver.getConfigOptions(sessB);
      assert.strictEqual(optsB.current?.permissionMode, undefined);
      assert.strictEqual(optsB.current?.model, undefined);

      // Agent-level getConfigOptions() must NOT inherit sessA's current mode or invent efforts when ACP omits thought_level.
      const agentOpts = await driver.getConfigOptions();
      assert.strictEqual(agentOpts.current, undefined);
      assert.deepStrictEqual(agentOpts.efforts, []);
      assert.strictEqual(agentOpts.editable.effort, false);

      // Model with no `thought_level` in ACP disables effort editing instead of inventing defaults.
      const optsA = await driver.getConfigOptions(sessA);
      assert.deepStrictEqual(optsA.efforts, []);
      assert.strictEqual(optsA.editable.effort, false);

      // Partial live failure keeps earlier model update while failing mode.
      liveA.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 15));
      failConfigId = "mode";
      await assert.rejects(
        driver.updateSessionConfig(sessA, {
          model: "gemini-4-neon",
          permissionMode: "plan",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(sessA))?.config?.model,
        "gemini-4-neon",
      );
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver supports bypassPermissions (--dangerously-skip-permissions) on createSession and idle session switching", async () => {
    const sessId = "77777777-7777-4777-8777-777777777777";
    await seedAgyManagedSession(tmpDir, sessId);

    const agyConfigOptions = [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-flash", name: "Gemini 4 Flash" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    ];

    let nextNewIdx = 1;
    class BypassAgyTransport extends ScriptedAgyTransport {
      readonly bypassPermissions: boolean;
      constructor(bypassPermissions: boolean) {
        super();
        this.bypassPermissions = bypassPermissions;
      }
      override send(line: string): void {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        const method = msg.method as string | undefined;
        if (method === "session/new" && id !== undefined) {
          this.sent.push(msg);
          const createdId = `88888888-8888-4888-8888-88888888888${nextNewIdx++}`;
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: {
                  sessionId: createdId,
                  configOptions: agyConfigOptions,
                },
              });
            }
          });
          return;
        }
        if (method === "session/load" && id !== undefined) {
          this.sent.push(msg);
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: { configOptions: agyConfigOptions },
              });
            }
          });
          return;
        }
        if (method === "session/set_config_option" && id !== undefined) {
          this.sent.push(msg);
          const p = msg.params as { configId?: string; value?: string };
          queueMicrotask(() => {
            if (!this.closed) {
              const updated = agyConfigOptions.map((c) =>
                c.id === p.configId ? { ...c, currentValue: p.value } : c,
              );
              this.emit({
                jsonrpc: "2.0",
                id,
                result: { configOptions: updated },
              });
            }
          });
          return;
        }
        super.send(line);
      }
    }

    const spawned: Array<{
      nativeId: string;
      bypassPermissions: boolean;
      transport: BypassAgyTransport;
    }> = [];

    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      idleTimeoutMs: 60_000,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Existing Agy" },
      ],
      createTransport: (nativeId, _cwd, opts) => {
        const bypassPermissions = Boolean(opts?.bypassPermissions);
        const t = new BypassAgyTransport(bypassPermissions);
        spawned.push({ nativeId, bypassPermissions, transport: t });
        return t;
      },
    });

    try {
      // 1) Agent-level catalog exposes dangerous bypassPermissions option.
      const agentOpts = await driver.getConfigOptions();
      assert.ok(
        agentOpts.permissionModes.some(
          (m) => m.value === "bypassPermissions" && m.dangerous === true,
        ),
      );

      // 2) New Chat with bypassPermissions spawns ACP with bypass flag and does
      //    NOT send invalid `configId: "mode", value: "bypassPermissions"` over ACP.
      const created = await driver.createSession({
        cwd: workspaceDir,
        text: "Run in yolo mode",
        config: {
          model: "gemini-4-flash",
          permissionMode: "bypassPermissions",
        },
      });
      assert.strictEqual(
        created.session.config?.permissionMode,
        "bypassPermissions",
      );
      assert.strictEqual(created.session.config?.model, "gemini-4-flash");
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].bypassPermissions, true);
      assert.strictEqual(
        spawned[0].transport.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.value ===
              "bypassPermissions",
        ),
        false,
      );
      spawned[0].transport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      // 3) Switching an active idle session from safe -> bypassPermissions closes
      //    the safe ACP child and spawns a bypass ACP child on the next turn.
      await driver.sendMessage(sessId, { text: "Safe turn" });
      assert.strictEqual(spawned.length, 2);
      assert.strictEqual(spawned[1].bypassPermissions, false);
      spawned[1].transport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      const switchedToBypass = await driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
      assert.strictEqual(
        switchedToBypass.config?.permissionMode,
        "bypassPermissions",
      );
      assert.strictEqual(
        spawned[1].transport.closed,
        true,
        "Idle safe ACP child must be closed when switching to bypassPermissions",
      );

      await driver.sendMessage(sessId, { text: "Bypass turn" });
      assert.strictEqual(spawned.length, 3);
      assert.strictEqual(spawned[2].bypassPermissions, true);
      spawned[2].transport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));

      // 4) Switching back from bypassPermissions -> accept-edits closes the bypass
      //    child and respawns a normal child with mode=accept-edits.
      const switchedBack = await driver.updateSessionConfig(sessId, {
        permissionMode: "accept-edits",
      });
      assert.strictEqual(switchedBack.config?.permissionMode, "accept-edits");
      assert.strictEqual(spawned[2].transport.closed, true);

      await driver.sendMessage(sessId, { text: "Accept-edits turn" });
      assert.strictEqual(spawned.length, 4);
      assert.strictEqual(spawned[3].bypassPermissions, false);
      assert.ok(
        spawned[3].transport.sent.some(
          (m) =>
            m.method === "session/set_config_option" &&
            (m.params as Record<string, unknown>)?.configId === "mode" &&
            (m.params as Record<string, unknown>)?.value === "accept-edits",
        ),
      );
      spawned[3].transport.resolvePrompt("end_turn");
    } finally {
      driver.dispose();
    }
  });

  test("preserves source: exec on an Antigravity print-mode session during and after a managed follow-up", async function () {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (location: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => {
              run: (...args: unknown[]) => unknown;
            };
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (typeof sqlite?.DatabaseSync !== "function") {
      this.skip();
      return;
    }

    const sessId = "77777777-7777-4777-8777-777777777777";
    await seedAgyManagedSession(tmpDir, sessId);
    await fs.writeFile(
      path.join(tmpDir, "history.jsonl"),
      `${JSON.stringify({
        conversationId: sessId,
        workspace: workspaceDir,
        display: "Print run",
        timestamp: Date.now(),
      })}\n`,
      "utf8",
    );
    const db = new sqlite.DatabaseSync(
      path.join(tmpDir, "conversation_summaries.db"),
    );
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          non_top_level NUMERIC NOT NULL DEFAULT 0,
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      db.prepare(
        "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, 1, 0, '')",
      ).run(sessId);
    } finally {
      db.close();
    }

    const transport = new ScriptedAgyTransport();
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      idleTimeoutMs: 60,
      pollIntervalMs: 60_000,
      createTransport: () => transport,
    });
    try {
      assert.strictEqual((await driver.getSession(sessId))?.source, "exec");

      const sendRes = await driver.sendMessage(sessId, { text: "Follow-up" });
      assert.strictEqual(sendRes.action, "started");
      const whileRunning = await driver.getSession(sessId);
      assert.strictEqual(whileRunning?.controlMode, "managed");
      assert.strictEqual(whileRunning?.source, "exec");

      transport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 20));
      const whileIdleManaged = await driver.getSession(sessId);
      assert.strictEqual(whileIdleManaged?.controlMode, "managed");
      assert.strictEqual(whileIdleManaged?.source, "exec");

      // Wait for idle release and confirm source stays "exec" without flickering.
      await new Promise((r) => setTimeout(r, 120));
      const afterRelease = await driver.getSession(sessId);
      assert.strictEqual(afterRelease?.controlMode, "discovered");
      assert.strictEqual(afterRelease?.source, "exec");
    } finally {
      driver.dispose();
    }
  });

  test("retracts a late-indexed nested subagent with session_removed after managed runtime idle release", async function () {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (location: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => {
              run: (...args: unknown[]) => unknown;
            };
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (typeof sqlite?.DatabaseSync !== "function") {
      this.skip();
      return;
    }

    const sessId = "88888888-8888-4888-8888-888888888888";
    const parentId = "99999999-9999-4999-8999-999999999999";
    await seedAgyManagedSession(tmpDir, sessId);
    await fs.writeFile(
      path.join(tmpDir, "history.jsonl"),
      `${JSON.stringify({
        conversationId: sessId,
        workspace: workspaceDir,
        display: "Transient subagent",
        timestamp: Date.now(),
      })}\n`,
      "utf8",
    );

    const dbPath = path.join(tmpDir, "conversation_summaries.db");
    const initDb = new sqlite.DatabaseSync(dbPath);
    try {
      initDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          non_top_level NUMERIC NOT NULL DEFAULT 0,
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
    } finally {
      initDb.close();
    }

    const transport = new ScriptedAgyTransport();
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      idleTimeoutMs: 60,
      pollIntervalMs: 60_000,
      createTransport: () => transport,
    });
    const removed: Array<{ sessionId: string; deleted?: boolean }> = [];
    try {
      driver.startWatching(
        (delta) => {
          if (delta.type === "session_removed") {
            removed.push({
              sessionId: delta.sessionId,
              deleted: delta.deleted,
            });
          }
        },
        () => {},
      );
      await (
        driver as unknown as { triggerRescan(): Promise<void> }
      ).triggerRescan();

      await driver.sendMessage(sessId, { text: "Follow-up" });

      // While the managed runtime is open, record the session as a nested subagent.
      const writer = new sqlite.DatabaseSync(dbPath);
      try {
        writer
          .prepare(
            "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, 1, 1, ?)",
          )
          .run(sessId, parentId);
      } finally {
        writer.close();
      }

      // Managed guard keeps it visible until idle release, then handlePostRuntimeClose
      // must retract it via `session_removed` rather than leaving a stale row.
      assert.ok(await driver.getSession(sessId));
      transport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 150));

      assert.strictEqual(await driver.getSession(sessId), undefined);
      assert.deepStrictEqual(
        removed.filter((r) => r.sessionId === `antigravity:${sessId}`),
        [{ sessionId: `antigravity:${sessId}`, deleted: undefined }],
      );
      driver.stopWatching();
    } finally {
      driver.dispose();
    }
  });

  test("keeps a Podium-created New Chat session classified as cli across consecutive snapshots after hydration even if non_top_level = 1", async function () {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (location: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => {
              run: (...args: unknown[]) => unknown;
            };
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (typeof sqlite?.DatabaseSync !== "function") {
      this.skip();
      return;
    }

    const createdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const defaultConfigOptions = [
      {
        id: "mode",
        category: "mode",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      },
    ];
    class CreateSessionTransport extends ScriptedAgyTransport {
      override send(line: string): void {
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        if (msg.method === "session/new" && id !== undefined) {
          this.sent.push(msg);
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: {
                  sessionId: createdId,
                  configOptions: defaultConfigOptions,
                },
              });
            }
          });
          return;
        }
        if (msg.method === "session/set_config_option" && id !== undefined) {
          this.sent.push(msg);
          queueMicrotask(() => {
            if (!this.closed) {
              this.emit({
                jsonrpc: "2.0",
                id,
                result: { configOptions: defaultConfigOptions },
              });
            }
          });
          return;
        }
        super.send(line);
      }
    }

    const transport = new CreateSessionTransport();
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      idleTimeoutMs: 60,
      pollIntervalMs: 60_000,
      createTransport: () => transport,
    });
    try {
      const created = await driver.createSession({
        cwd: workspaceDir,
        text: "Start a Podium New Chat",
      });
      const nativeId = created.session.nativeId;
      assert.strictEqual(nativeId, createdId);
      assert.strictEqual(created.session.source, "cli");

      // Materialize transcript + history.jsonl so hydration deletes `createdSessions`,
      // and write a `non_top_level = 1` summary row to simulate an ACP-created DB row.
      await seedAgyManagedSession(tmpDir, nativeId);
      await fs.writeFile(
        path.join(tmpDir, "history.jsonl"),
        `${JSON.stringify({
          conversationId: nativeId,
          workspace: workspaceDir,
          display: "Start a Podium New Chat",
          timestamp: Date.now(),
        })}\n`,
        "utf8",
      );
      const db = new sqlite.DatabaseSync(
        path.join(tmpDir, "conversation_summaries.db"),
      );
      try {
        db.exec(`
          CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            non_top_level NUMERIC NOT NULL DEFAULT 0,
            nesting_depth INTEGER NOT NULL DEFAULT 0,
            parent_conversation_id TEXT NOT NULL DEFAULT ''
          );
        `);
        db.prepare(
          "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, 1, 0, '')",
        ).run(nativeId);
      } finally {
        db.close();
      }

      // First hydrated snapshot clears temporary `createdSessions`.
      const firstHydrated = await driver.getSession(nativeId);
      assert.strictEqual(firstHydrated?.source, "cli");
      assert.strictEqual(
        (
          driver as unknown as { createdSessions: Map<string, unknown> }
        ).createdSessions.has(nativeId),
        false,
      );

      // Consecutive snapshots (while managed and after idle release) must keep `cli`.
      const secondHydrated = await driver.getSession(nativeId);
      assert.strictEqual(secondHydrated?.source, "cli");

      transport.resolvePrompt("end_turn");
      await new Promise((r) => setTimeout(r, 140));
      const afterIdleRelease = await driver.getSession(nativeId);
      assert.strictEqual(afterIdleRelease?.controlMode, "discovered");
      assert.strictEqual(afterIdleRelease?.source, "cli");
    } finally {
      driver.dispose();
    }
  });
});
