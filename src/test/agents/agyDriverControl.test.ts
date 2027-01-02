import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { AcpRpcError } from "../../agents/drivers/acpClient";
import {
  AgyDriver,
  parseAgyModelsCliOutput,
  splitAgyModelAndEffort,
} from "../../agents/drivers/agyDriver";
import {
  AgentControlError,
  type SessionDelta,
  type SessionStreamEvent,
} from "../../agents/types";
import { PodiumSessionConfigStore } from "../../server/utils/podiumSessionConfigStore";
import {
  type AcpConfigOptionEntry,
  ScriptedAcpTransport,
  agyConfigOptions,
  configRpcSummary,
  hasConfigRpc,
  isControlError,
  makeAgyDriver,
  seedAgyForkSession,
  seedAgyManagedSession,
  sleep,
} from "./acpTestFixtures";

const GEMINI_31_MODELS: AcpConfigOptionEntry[] = [
  { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
  { value: "gemini-4-flash", name: "Gemini 4 Flash" },
];

const GEMINI_3_SONNET_MODELS: AcpConfigOptionEntry[] = [
  { value: "gemini-3-pro", name: "Gemini 3 Pro" },
  { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
];

const GEMINI_3_FLASH_MODELS: AcpConfigOptionEntry[] = [
  { value: "gemini-3-pro", name: "Gemini 3 Pro" },
  { value: "gemini-3-flash", name: "Gemini 3 Flash" },
];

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
    const transport = new ScriptedAcpTransport({ pid: 7200 });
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
      await sleep(70);
      assert.equal(transport.closed, false);
      driver.unwatchSession(id);
      await sleep(70);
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
    const streamEvents: SessionStreamEvent[] = [];
    const { driver, transports } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60,
      isPresenceLocked: async () => presenceLocked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Managed Agy" },
      ],
      createTransport: () => new ScriptedAcpTransport({ pid: 7200 }),
    });
    driver.startWatching(
      () => {},
      (_id, ev) => streamEvents.push(ev),
    );

    try {
      // Cold send blocked when external presence lock is held.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked" }),
        isControlError("session_busy"),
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
      await sleep(20);

      // Re-acquire external presence lock while child is idle -> next send fails 409 and closes child.
      presenceLocked = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked while idle" }),
        isControlError("session_busy"),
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
      await sleep(20);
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
      await sleep(110);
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

    const sampleAgyConfigOptions = agyConfigOptions(
      { model: "gemini-4-neon", thought_level: "high", mode: "default" },
      {
        efforts: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
        modes: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    );

    let locked = false;
    const { driver, transports } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => locked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Agy Config Session" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          onSend: (msg, t) => {
            if (msg.method === "session/load" && msg.id !== undefined) {
              t.replyResult(msg.id, { configOptions: sampleAgyConfigOptions });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              msg.id !== undefined
            ) {
              const p = msg.params as { configId?: string; value?: string };
              const updated = sampleAgyConfigOptions.map((c) =>
                c.id === p.configId ? { ...c, currentValue: p.value } : c,
              );
              t.replyResult(msg.id, { configOptions: updated });
              return true;
            }
            return false;
          },
        }),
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
        isControlError("unsupported"),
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
      assert.ok(hasConfigRpc(t, "model", "gemini-4-flash"));
      assert.ok(hasConfigRpc(t, "thought_level", "xhigh"));
      assert.ok(hasConfigRpc(t, "mode", "accept-edits"));

      // Mid-turn update defers for the next turn without sending RPCs during the running turn.
      const runningSnap = await driver.getSession(sessId);
      assert.strictEqual(runningSnap?.capabilities.configureSession, true);
      const sentBeforeMidTurn = t.sent.length;
      const deferred = await driver.updateSessionConfig(sessId, {
        effort: "low",
      });
      assert.strictEqual(deferred.config?.effort, "low");
      assert.strictEqual(
        t.sent.length,
        sentBeforeMidTurn,
        "mid-turn Agy config update must defer without sending RPC mid-turn",
      );

      t.resolvePrompt("end_turn");
      await sleep(20);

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
        isControlError("session_busy"),
      );
    } finally {
      driver.dispose();
    }
  });

  test("restores managed settings after idle before the next Antigravity prompt", async () => {
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await seedAgyManagedSession(tmpDir, id);
    let ignoreModelChange = false;
    const buildCurrentOptions = (current: Record<string, string>) =>
      Object.entries(current).map(([optId, currentValue]) => ({
        id: optId,
        currentValue,
        options: [{ value: currentValue }],
      }));
    const { driver, transports, spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 30,
      fetchAcpSessionList: async () => [
        { sessionId: id, cwd: workspaceDir, title: "Idle" },
      ],
      createTransport: () => {
        const current: Record<string, string> = {
          model: "gemini-3.1-pro",
          thought_level: "low",
          mode: "default",
        };
        return new ScriptedAcpTransport({
          pid: 7200,
          config: { state: current, build: buildCurrentOptions },
          onSend: (msg, t) => {
            if (msg.method !== "session/set_config_option") {
              return false;
            }
            const { configId, value } = msg.params as {
              configId: string;
              value: string;
            };
            if (value === "unavailable-model") {
              t.replyError(msg.id, -32602, "Model unavailable");
              return true;
            }
            if (configId !== "model" || !ignoreModelChange) {
              current[configId] = value;
            }
            if (configId === "model") {
              current.thought_level = "low";
            }
            t.replyResult(msg.id, {
              configOptions: buildCurrentOptions(current),
            });
            return true;
          },
        });
      },
    });
    const waitForRelease = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 100 && !t.closed; i++) {
        await sleep(10);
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
      assert.deepStrictEqual(second.configState, {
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
        isControlError("unsupported"),
      );
      assert.ok(!transports[2].sent.some((m) => m.method === "session/prompt"));
      assert.strictEqual(spawned[2].bypassPermissions, true);
      assert.strictEqual(
        (await driver.getSession(id))?.config?.permissionMode,
        "plan",
      );
      ignoreModelChange = false;
      await driver.sendMessage(id, { text: "retry after recovery" });
      assert.strictEqual(spawned[3].bypassPermissions, false);
      assert.strictEqual(transports[3].configState?.mode, "plan");
      assert.strictEqual(transports[3].configState?.model, config.model);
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

    const agyOptions = agyConfigOptions(
      { model: "gemini-4-flash", mode: "plan" },
      {
        modes: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    );

    let failConfigId: string | undefined = "mode";
    const { driver, transports } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      fetchAcpSessionList: async () => [
        { sessionId: sessA, cwd: workspaceDir, title: "Agy A" },
        { sessionId: sessB, cwd: workspaceDir, title: "Agy B" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          onSend: (msg, t) => {
            if (msg.method === "session/load" && msg.id !== undefined) {
              t.replyResult(msg.id, { configOptions: agyOptions });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              msg.id !== undefined
            ) {
              const p = msg.params as { configId?: string; value?: string };
              if (failConfigId && p.configId === failConfigId) {
                t.replyError(msg.id, -32602, "unsupported option");
              } else {
                const updated = agyOptions.map((c) =>
                  c.id === p.configId ? { ...c, currentValue: p.value } : c,
                );
                t.replyResult(msg.id, { configOptions: updated });
              }
              return true;
            }
            return false;
          },
        }),
    });

    try {
      // Stale effort from earlier `gemini-4-neon-xhigh` cleared when `gemini-4-flash` appears.
      const snapA = await driver.getSession(sessA);
      assert.deepStrictEqual(snapA?.config, { model: "gemini-4-flash" });

      // Invalid effort value rejected with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(sessA, { effort: "bogus" }),
        isControlError("unsupported"),
      );

      // Failed afterLoad replay aborts sendMessage BEFORE session/prompt and clears override.
      await driver.updateSessionConfig(sessA, { permissionMode: "plan" });
      await assert.rejects(
        driver.sendMessage(sessA, { text: "Must abort" }),
        isControlError("unsupported"),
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
      await sleep(15);
      failConfigId = "mode";
      await assert.rejects(
        driver.updateSessionConfig(sessA, {
          model: "gemini-4-neon",
          permissionMode: "plan",
        }),
        isControlError("unsupported"),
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

    const agyOptions = agyConfigOptions(
      { model: "gemini-4-neon", mode: "default" },
      {
        includeNames: true,
        includeType: true,
        omitCategory: true,
        modes: [
          { value: "default", name: "Default" },
          { value: "accept-edits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
        ],
      },
    );

    let nextNewIdx = 1;
    const { driver, spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Existing Agy" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          onSend: (msg, t) => {
            if (msg.method === "session/new" && msg.id !== undefined) {
              const createdId = `88888888-8888-4888-8888-88888888888${nextNewIdx++}`;
              t.replyResult(msg.id, {
                sessionId: createdId,
                configOptions: agyOptions,
              });
              return true;
            }
            if (msg.method === "session/load" && msg.id !== undefined) {
              t.replyResult(msg.id, { configOptions: agyOptions });
              return true;
            }
            if (
              msg.method === "session/set_config_option" &&
              msg.id !== undefined
            ) {
              const p = msg.params as { configId?: string; value?: string };
              const updated = agyOptions.map((c) =>
                c.id === p.configId ? { ...c, currentValue: p.value } : c,
              );
              t.replyResult(msg.id, { configOptions: updated });
              return true;
            }
            return false;
          },
        }),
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
      await sleep(20);

      // 3) Switching an active idle session from safe -> bypassPermissions closes
      //    the safe ACP child and spawns a bypass ACP child on the next turn.
      await driver.sendMessage(sessId, { text: "Safe turn" });
      assert.strictEqual(spawned.length, 2);
      assert.strictEqual(spawned[1].bypassPermissions, false);
      spawned[1].transport.resolvePrompt("end_turn");
      await sleep(20);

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
      await sleep(20);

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
      assert.ok(hasConfigRpc(spawned[3].transport, "mode", "accept-edits"));
      spawned[3].transport.resolvePrompt("end_turn");
    } finally {
      driver.dispose();
    }
  });

  test("defers mid-turn Antigravity config updates (including bypassPermissions toggle) and applies them before the next turn", async () => {
    const sessId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
    await seedAgyManagedSession(tmpDir, sessId);

    // Simulate `agy acp` holding `presence/<id>.lock` while our managed turn runs.
    let presenceLocked = false;
    const { driver, spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => presenceLocked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Mid-turn Agy" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          config: {
            state: {
              model: "gemini-3.1-pro",
              thought_level: "high",
              mode: "default",
            },
            build: (s) => agyConfigOptions(s, { models: GEMINI_31_MODELS }),
          },
        }),
    });

    try {
      // 1. Start Turn 1 (normal non-bypass child). Even when presence lock is held by our
      //    own running turn, mid-turn model/effort/mode changes defer cleanly.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].bypassPermissions, false);
      presenceLocked = true;
      const t1 = spawned[0].transport;
      const sentBeforeMidTurn = t1.sent.length;

      const deferred1 = await driver.updateSessionConfig(sessId, {
        model: "gemini-4-flash",
        effort: "low",
        permissionMode: "plan",
      });
      assert.deepStrictEqual(deferred1.config, {
        model: "gemini-4-flash",
        effort: "low",
        permissionMode: "plan",
      });
      assert.strictEqual(t1.sent.length, sentBeforeMidTurn);

      // 2. While awaiting approval, configureSession is false and PATCH rejects 409.
      t1.emit({
        jsonrpc: "2.0",
        id: 52,
        method: "session/request_permission",
        params: {
          sessionId: sessId,
          toolCall: { toolCallId: "tc-agy-mt", title: "Edit file" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      const waiting = await driver.getSession(sessId);
      assert.strictEqual(waiting?.status, "waiting_approval");
      assert.strictEqual(waiting?.capabilities.configureSession, false);
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "high" }),
        isControlError("turn_in_progress"),
      );
      await driver.respondInteraction(
        sessId,
        waiting!.pendingInteractions![0].requestId,
        { kind: "approval", decision: "accept" },
      );

      // 3. Finish Turn 1 -> reused idle child flushes deferred config before Turn 2 prompt.
      t1.resolvePrompt("end_turn");
      presenceLocked = false;
      await sleep(20);
      const sentBeforeTurn2 = t1.sent.length;
      await driver.sendMessage(sessId, { text: "Queued Turn 2" });
      assert.strictEqual(spawned.length, 1, "must reuse idle Agy child");
      const turn2Msgs = t1.sent.slice(sentBeforeTurn2);
      const promptIdx = turn2Msgs.findIndex(
        (m) => m.method === "session/prompt",
      );
      const modelIdx = turn2Msgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId === "model" &&
          (m.params as Record<string, unknown>)?.value === "gemini-4-flash",
      );
      const effortIdx = turn2Msgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId === "thought_level" &&
          (m.params as Record<string, unknown>)?.value === "low",
      );
      const modeIdx = turn2Msgs.findIndex(
        (m) =>
          m.method === "session/set_config_option" &&
          (m.params as Record<string, unknown>)?.configId === "mode" &&
          (m.params as Record<string, unknown>)?.value === "plan",
      );
      assert.ok(
        modelIdx >= 0 &&
          effortIdx >= 0 &&
          modeIdx >= 0 &&
          promptIdx > modelIdx &&
          promptIdx > effortIdx &&
          promptIdx > modeIdx,
      );

      // 4. Mid-turn toggle into `bypassPermissions` does NOT close the running Turn 2 child,
      //    then restarts the idle child before Turn 3 with `--dangerously-skip-permissions`
      //    while preserving Turn 2's model/effort!
      presenceLocked = true;
      const deferredBypass = await driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
      assert.strictEqual(
        deferredBypass.config?.permissionMode,
        "bypassPermissions",
      );
      assert.strictEqual(
        t1.closed,
        false,
        "running child must NOT be killed during mid-turn bypassPermissions toggle",
      );

      t1.resolvePrompt("end_turn");
      presenceLocked = false;
      await sleep(20);
      await driver.sendMessage(sessId, { text: "Queued Turn 3 (bypass)" });
      assert.strictEqual(t1.closed, true, "idle child must restart for bypass");
      assert.strictEqual(spawned.length, 2);
      assert.strictEqual(spawned[1].bypassPermissions, true);
      const t2 = spawned[1].transport;
      assert.ok(
        hasConfigRpc(t2, "model", "gemini-4-flash"),
        "respawned bypass child must preserve active model",
      );
      assert.ok(
        hasConfigRpc(t2, "thought_level", "low"),
        "respawned bypass child must preserve active effort",
      );
      t2.resolvePrompt("end_turn");
      await sleep(20);
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver preserves unattempted permission downgrade on partial beforePrompt failure, preserves fileless session across bypass respawn, and updates effort options on mid-turn model switch", async () => {
    const sessId = "dddddddd-dddd-4ddd-8ddd-dddddddddd99";
    await seedAgyManagedSession(tmpDir, sessId);
    const createdId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee99";

    let failEffortOnce = false;
    const deltas: SessionDelta[] = [];
    const { driver, spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Hardened Agy" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          config: {
            state: {
              model: "gemini-3.1-pro",
              thought_level: "high",
              mode: "accept-edits",
            },
            build: (s) => agyConfigOptions(s, { models: GEMINI_31_MODELS }),
            newSessionId: () => createdId,
          },
          onSend: (msg, t) => {
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string };
              if (failEffortOnce && p.configId === "thought_level") {
                failEffortOnce = false;
                t.replyError(msg.id, -32602, "thought_level rejected");
                return true;
              }
            }
            return false;
          },
        }),
    });
    driver.startWatching(
      (delta) => deltas.push(delta),
      () => undefined,
    );

    try {
      // 1. Multi-field beforePrompt where `thought_level` fails MUST preserve
      //    unattempted `permissionMode: "plan"` downgrade for retry.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      const t1 = spawned[0].transport;
      await driver.updateSessionConfig(sessId, {
        effort: "low",
        permissionMode: "plan",
      });
      t1.resolvePrompt("end_turn");
      await sleep(20);
      failEffortOnce = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Turn 2 fail effort" }),
        isControlError("unsupported"),
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "plan",
        "unattempted plan downgrade must survive effort failure",
      );
      const sentBeforeRetry = t1.sent.length;
      await driver.sendMessage(sessId, { text: "Turn 2 retry" });
      const retryMsgs = t1.sent.slice(sentBeforeRetry);
      assert.ok(
        hasConfigRpc(retryMsgs, "mode", "plan"),
        "retry must apply preserved plan downgrade before session/prompt",
      );

      // 2. Mid-turn model switch clears stale effort in getConfigOptions.
      await driver.updateSessionConfig(sessId, { model: "gemini-4-flash" });
      const optsMidTurn = await driver.getConfigOptions(sessId);
      assert.strictEqual(optsMidTurn.current?.model, "gemini-4-flash");
      assert.strictEqual(optsMidTurn.current?.effort, undefined);
      t1.resolvePrompt("end_turn");
      await sleep(20);

      // 3. Fileless newly created session toggling `bypassPermissions` mid-turn
      //    must NOT emit `session_removed` or drop session metadata on idle respawn.
      deltas.length = 0;
      const created = await driver.createSession({
        cwd: workspaceDir,
        text: "Fileless Turn 1",
      });
      const filelessTransport1 = spawned.at(-1)!.transport;
      await driver.updateSessionConfig(created.session.nativeId, {
        permissionMode: "bypassPermissions",
      });
      filelessTransport1.resolvePrompt("end_turn");
      await sleep(20);
      await driver.sendMessage(created.session.nativeId, {
        text: "Fileless Turn 2 (bypass)",
      });
      assert.strictEqual(
        deltas.some(
          (d) =>
            d.type === "session_removed" && d.sessionId === created.session.id,
        ),
        false,
        "intentional bypass respawn must not emit session_removed for fileless session",
      );
      const respawned = spawned.at(-1)!;
      assert.strictEqual(respawned.bypassPermissions, true);
      assert.strictEqual(
        (await driver.getSession(created.session.nativeId))?.config
          ?.permissionMode,
        "bypassPermissions",
      );
      respawned.transport.resolvePrompt("end_turn");
      await sleep(20);
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver preserves unattempted plan downgrade on cold afterLoad failure and keeps fileless metadata when bypass restart close times out", async () => {
    const coldId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee98";
    const forkId = "33333333-3333-4333-8333-33333333339d";
    await seedAgyManagedSession(tmpDir, coldId);
    let failEffortOnce = true;
    let stallCloseOnce = false;
    let releaseStalledClose: (() => void) | undefined;

    const twoModes: AcpConfigOptionEntry[] = [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ];
    const deltas: SessionDelta[] = [];
    const { driver, transports: spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      fetchAcpSessionList: async () => [
        { sessionId: coldId, cwd: workspaceDir, title: "Cold Plan Agy" },
        { sessionId: forkId, cwd: workspaceDir, title: "Cold Fork Plan Agy" },
        {
          sessionId: "agy-r4-combined-fork-1",
          cwd: workspaceDir,
          title: "Cold Combined Fork Agy",
        },
        {
          sessionId: "agy-r4-poll-close-1",
          cwd: workspaceDir,
          title: "R4 Poll Close Agy",
        },
      ],
      createTransport: () => {
        let exitPromise: Promise<void> = Promise.resolve();
        return new ScriptedAcpTransport({
          pid: 7200,
          config: {
            state: {
              model: "gemini-4-neon",
              thought_level: "high",
              mode: "default",
            },
            build: (s) => agyConfigOptions(s, { modes: twoModes }),
            newSessionId: () => "agy-fileless-slow-close",
          },
          closeAndWait: async (t) => {
            if (stallCloseOnce) {
              stallCloseOnce = false;
              exitPromise = new Promise<void>((resolve) => {
                releaseStalledClose = () => {
                  t.close();
                  resolve();
                };
              });
              return false;
            }
            t.close();
            return true;
          },
          waitForExit: () => exitPromise,
          onSend: (msg, t) => {
            if (msg.method === "session/set_config_option") {
              const p = msg.params as { configId?: string };
              if (failEffortOnce && p.configId === "thought_level") {
                failEffortOnce = false;
                t.replyError(msg.id, -32602, "thought_level rejected");
                return true;
              }
            }
            return false;
          },
        });
      },
    });
    driver.startWatching(
      (delta) => deltas.push(delta),
      () => undefined,
    );

    try {
      // 1. Cold afterLoad effort failure preserves unattempted `"plan"` downgrade.
      await driver.updateSessionConfig(coldId, {
        effort: "low",
        permissionMode: "plan",
      });
      await assert.rejects(
        driver.sendMessage(coldId, { text: "Cold attempt 1" }),
        isControlError("unsupported"),
      );
      assert.strictEqual(
        (await driver.getSession(coldId))?.config?.permissionMode,
        "plan",
        "cold afterLoad failure must preserve unattempted plan downgrade",
      );
      await driver.sendMessage(coldId, { text: "Cold retry" });
      assert.ok(
        hasConfigRpc(spawned[1], "mode", "plan"),
        "cold retry must apply preserved plan mode",
      );

      // 2. Last session_upsert after sendMessage restores configureSession=true.
      await sleep(30);
      const coldUpserts = deltas.filter(
        (d) => d.type === "session_upsert" && d.session?.nativeId === coldId,
      );
      assert.strictEqual(
        coldUpserts.at(-1)?.session?.capabilities.configureSession,
        true,
        "last session_upsert after Agy sendMessage must have configureSession=true",
      );

      // 3. Delayed child exit after preserveFileless close keeps fileless metadata intact.
      const created = await driver.createSession({
        cwd: workspaceDir,
        text: "Fileless slow close",
      });
      const filelessTransport = spawned.at(-1)!;
      filelessTransport.resolvePrompt("end_turn");
      await sleep(20);
      stallCloseOnce = true;
      const managed = (
        driver as unknown as {
          managed: {
            releaseIdleRuntime: (
              id: string,
              label: string,
              opts: {
                silent?: boolean;
                preserveFileless?: boolean;
                timeoutMs?: number;
              },
            ) => Promise<boolean>;
          };
        }
      ).managed;
      await assert.rejects(
        managed.releaseIdleRuntime(
          created.session.nativeId,
          "test slow bypass switch",
          { silent: true, preserveFileless: true, timeoutMs: 25 },
        ),
        isControlError("session_busy"),
      );
      assert.ok(releaseStalledClose, "expected stalled close hook");
      deltas.length = 0;
      releaseStalledClose();
      await sleep(30);
      const preserved = await driver.getSession(created.session.nativeId);
      assert.ok(
        preserved,
        "fileless session metadata must survive delayed close when preserveFileless=true",
      );
      const delayedUpserts = deltas.filter(
        (d) =>
          d.type === "session_upsert" &&
          d.session?.nativeId === created.session.nativeId,
      );
      assert.strictEqual(
        delayedUpserts.at(-1)?.session?.capabilities.configureSession,
        true,
        "delayed preserveFileless close must re-emit configureSession=true",
      );

      // 4. Cold pre-turn fork `afterLoad` marker persistence failure must keep
      //    restrictive `"plan"` pending so retry does not fall back to stale bypass.
      await seedAgyForkSession(tmpDir, forkId, {
        cwd: workspaceDir,
        forkedFrom: `antigravity:${coldId}`,
        explicitPermissionMode: "bypassPermissions",
        presenceLock: false,
      });
      await driver.updateSessionConfig(forkId, { permissionMode: "plan" });
      // Corrupt the in-memory pending back to test cold `afterLoad` persist failure:
      // simulate a mid-turn deferred `"plan"` hitting a fork-marker write error on cold load.
      await seedAgyForkSession(tmpDir, forkId, {
        cwd: workspaceDir,
        forkedFrom: `antigravity:${coldId}`,
        explicitPermissionMode: "bypassPermissions",
        presenceLock: false,
      });
      const origPersist = (
        driver as unknown as {
          persistPreTurnForkModeIfNeeded: (
            id: string,
            mode: string,
          ) => Promise<void>;
        }
      ).persistPreTurnForkModeIfNeeded.bind(driver);
      let failPersistOnce = true;
      (
        driver as unknown as {
          persistPreTurnForkModeIfNeeded: (
            id: string,
            mode: string,
          ) => Promise<void>;
        }
      ).persistPreTurnForkModeIfNeeded = async (id: string, mode: string) => {
        if (failPersistOnce && id === forkId) {
          failPersistOnce = false;
          throw new AgentControlError("runtime_unavailable", "disk read-only");
        }
        return origPersist(id, mode);
      };
      await assert.rejects(
        driver.sendMessage(forkId, { text: "Cold fork plan attempt 1" }),
        isControlError("runtime_unavailable"),
      );
      const pendingFork = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(forkId);
      assert.strictEqual(
        pendingFork?.permissionMode,
        "plan",
        "cold afterLoad fork-marker write failure must keep restrictive plan pending",
      );

      // 5. RC-27/RC-37: Cold pre-turn fork `afterLoad` with combined model +
      //    effort + permissionMode must preserve model and effort as well as
      //    permissionMode when fork-marker persistence fails.
      const combinedForkId = "agy-r4-combined-fork-1";
      await seedAgyForkSession(tmpDir, combinedForkId, {
        cwd: workspaceDir,
        forkedFrom: `antigravity:${coldId}`,
        explicitPermissionMode: "bypassPermissions",
        presenceLock: false,
      });
      (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(combinedForkId, {
        model: "gemini-4-flash",
        effort: "low",
        permissionMode: "plan",
      });
      let failCombinedPersistOnce = true;
      (
        driver as unknown as {
          persistPreTurnForkModeIfNeeded: (
            id: string,
            mode: string,
          ) => Promise<void>;
        }
      ).persistPreTurnForkModeIfNeeded = async (id: string, mode: string) => {
        if (failCombinedPersistOnce && id === combinedForkId) {
          failCombinedPersistOnce = false;
          throw new AgentControlError("runtime_unavailable", "disk read-only");
        }
        return origPersist(id, mode);
      };
      await assert.rejects(
        driver.sendMessage(combinedForkId, {
          text: "Cold combined fork attempt 1",
        }),
        isControlError("runtime_unavailable"),
      );
      const pendingCombined = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(combinedForkId);
      assert.strictEqual(
        pendingCombined?.model,
        "gemini-4-flash",
        "cold afterLoad fork-marker failure must retain model for retry",
      );
      assert.strictEqual(
        pendingCombined?.effort,
        "low",
        "cold afterLoad fork-marker failure must retain effort for retry",
      );
      assert.strictEqual(
        pendingCombined?.permissionMode,
        "plan",
        "cold afterLoad fork-marker failure must retain permissionMode for retry",
      );

      // 6. RC-26 & RC-36: Child exit during cold `onPollDisk` restores `"plan"`
      //    into `pendingConfigOverrides`, AND an intervening idle PATCH carries
      //    the required mode to `beforePrompt` so a revert before dispatch fails closed.
      const r4SessId = "agy-r4-poll-close-1";
      await seedAgyManagedSession(tmpDir, r4SessId);
      await driver.updateSessionConfig(r4SessId, { permissionMode: "plan" });
      const origPoll = (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(driver);
      let crashOnPollOnce = true;
      (
        driver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id: string, emit: boolean) => {
        const res = await origPoll(id, emit);
        if (crashOnPollOnce && id === r4SessId && spawned.length > 0) {
          crashOnPollOnce = false;
          spawned.at(-1)?.simulateCrash("child closed during onPollDisk");
        }
        return res;
      };
      await assert.rejects(
        driver.sendMessage(r4SessId, { text: "Attempt 1 exits in poll" }),
        isControlError("runtime_unavailable"),
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(r4SessId)?.permissionMode,
        "plan",
        "child exit during cold onPollDisk must restore plan to pendingConfigOverrides",
      );

      // Retry succeeds with `"plan"`, then user downgrades mid-turn and makes an
      // intervening idle model edit; a revert before next send must fail closed.
      await driver.sendMessage(r4SessId, { text: "Turn 1 retry" });
      await driver.updateSessionConfig(r4SessId, { permissionMode: "plan" });
      const activeR4Transport = spawned.at(-1)!;
      activeR4Transport.resolvePrompt("end_turn");
      await sleep(20);
      await driver.updateSessionConfig(r4SessId, { model: "gemini-4-flash" });
      // Inject a trailing revert to `"default"` on the idle child after idle PATCH.
      activeR4Transport.configState!.mode = "default";
      activeR4Transport.emitConfigUpdate(r4SessId);
      await assert.rejects(
        driver.sendMessage(r4SessId, {
          text: "Must abort after post-idle-PATCH revert",
        }),
        isControlError("unsupported"),
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(r4SessId)?.permissionMode,
        "plan",
        "post-idle-PATCH revert caught in beforePrompt must re-queue plan for retry",
      );

      // 7. RC-48: `startPrompt` pre-write failure closing the child must retain
      //    `"plan"` in `pendingConfigOverrides` so retry replays `"plan"`.
      const origSend = activeR4Transport.send.bind(activeR4Transport);
      let failPromptWriteOnce = true;
      activeR4Transport.send = (line: string) => {
        const msg = JSON.parse(line) as { method?: string };
        if (failPromptWriteOnce && msg.method === "session/prompt") {
          failPromptWriteOnce = false;
          activeR4Transport.simulateCrash("EPIPE during agy startPrompt");
          throw new Error("EPIPE during agy startPrompt");
        }
        origSend(line);
      };
      await assert.rejects(
        driver.sendMessage(r4SessId, { text: "Agy startPrompt fails" }),
        isControlError("runtime_unavailable"),
      );
      await sleep(20);
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(r4SessId)?.permissionMode,
        "plan",
        "startPrompt failure closing child must restore plan to pendingConfigOverrides",
      );
      await driver.sendMessage(r4SessId, { text: "Agy startPrompt retry" });
      const agyRetryTransport = spawned.at(-1)!;
      assert.ok(
        hasConfigRpc(agyRetryTransport, "mode", "plan"),
        "retry after startPrompt failure must replay mode='plan'",
      );

      // 8. RC-51: Idle child exiting during post-RPC fork persistence must keep
      //    ALL applied fields (model, effort, permissionMode) pending.
      agyRetryTransport.resolvePrompt("end_turn");
      await sleep(20);
      let crashOnForkPersistOnce = true;
      (
        driver as unknown as {
          persistPreTurnForkModeIfNeeded: (
            id: string,
            mode: string,
          ) => Promise<void>;
        }
      ).persistPreTurnForkModeIfNeeded = async (id: string, mode: string) => {
        if (crashOnForkPersistOnce && id === r4SessId) {
          crashOnForkPersistOnce = false;
          agyRetryTransport.simulateCrash("idle child exited during persist");
        }
        return origPersist(id, mode);
      };
      await driver.updateSessionConfig(r4SessId, {
        model: "gemini-4-flash",
        effort: "low",
        permissionMode: "plan",
      });
      const agyPendingAfterIdleExit = (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(r4SessId);
      assert.strictEqual(
        agyPendingAfterIdleExit?.model,
        "gemini-4-flash",
        "idle child exit during fork persistence must retain model in pendingConfigOverrides",
      );
      assert.strictEqual(
        agyPendingAfterIdleExit?.effort,
        "low",
        "idle child exit during fork persistence must retain effort in pendingConfigOverrides",
      );
      assert.strictEqual(
        agyPendingAfterIdleExit?.permissionMode,
        "plan",
        "idle child exit during fork persistence must retain permissionMode in pendingConfigOverrides",
      );
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver R6 regressions: preserves Plan across idle release despite trailing default notification and clears bypass/elevated state on external lock", async () => {
    const sessId = "agy-r6-reg-1";
    await seedAgyManagedSession(tmpDir, sessId);

    let presenceLocked = false;
    const { driver, spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 40,
      isPresenceLocked: async () => presenceLocked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Agy R6" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          config: {
            state: {
              model: "gemini-4-neon",
              thought_level: "high",
              mode: "default",
            },
            build: (s) => agyConfigOptions(s),
          },
        }),
    });

    const waitForIdleClose = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 120; i++) {
        const transitioning = (
          driver as unknown as {
            managed: { isTransitioning: (id: string) => boolean };
          }
        ).managed.isTransitioning(sessId);
        if (t.closed && !transitioning) {
          break;
        }
        await sleep(10);
      }
      assert.ok(t.closed, "expected idle child to close");
    };

    try {
      // 1. RC-56: Idle PATCH confirms Plan (`"plan"`), then a trailing ACP
      //    notification reports `"default"` before the idle timer fires.
      //    `prepareIdleRelease` must prioritize outstanding `"plan"` so the
      //    replacement child still replays `"plan"` instead of `"default"`.
      await driver.sendMessage(sessId, { text: "Turn 1" });
      const t1 = spawned[0].transport;
      t1.resolvePrompt("end_turn");
      await sleep(10);
      await driver.updateSessionConfig(sessId, { permissionMode: "plan" });
      // Emit trailing notification reporting `mode: "default"` before idle timeout.
      t1.configState!.mode = "default";
      t1.emitConfigUpdate(
        sessId,
        agyConfigOptions(t1.configState!, {
          modes: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        }),
      );
      await waitForIdleClose(t1);
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "plan",
        "idleConfigs must retain Plan despite trailing default notification before idle release",
      );
      await driver.sendMessage(sessId, { text: "Turn 2 after idle release" });
      assert.strictEqual(spawned.length, 2);
      const t2 = spawned[1].transport;
      assert.ok(
        hasConfigRpc(t2, "mode", "plan"),
        "replacement child after idle release must replay mode='plan'",
      );

      // 2. RC-57: Switch to `bypassPermissions` (setting `sessionBypassEnabled`)
      //    and let an external CLI take ownership (`presenceLocked = true`).
      //    External-lock teardown must clear `sessionBypassEnabled` and any
      //    elevated pending permission so the next child spawns WITHOUT
      //    `--dangerously-skip-permissions`.
      t2.resolvePrompt("end_turn");
      await sleep(10);
      await driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
      await driver.sendMessage(sessId, { text: "Turn 3 bypass" });
      assert.strictEqual(spawned.length, 3);
      assert.strictEqual(spawned[2].bypassPermissions, true);
      const t3 = spawned[2].transport;
      t3.resolvePrompt("end_turn");
      await sleep(10);
      // Simulate an external writer opening the session while the bypass child is idle.
      presenceLocked = true;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked by external Agy CLI" }),
        isControlError("session_busy"),
      );
      await waitForIdleClose(t3);
      assert.strictEqual(
        (
          driver as unknown as { sessionBypassEnabled: Set<string> }
        ).sessionBypassEnabled.has(sessId),
        false,
        "external lock teardown must clear sessionBypassEnabled",
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(sessId)?.permissionMode,
        undefined,
        "external lock teardown must clear elevated pending permissionMode",
      );

      presenceLocked = false;
      await driver.sendMessage(sessId, { text: "Turn 4 after external lock" });
      assert.strictEqual(spawned.length, 4);
      assert.strictEqual(
        spawned[3].bypassPermissions,
        false,
        "next child after external writer ownership must NOT spawn with --dangerously-skip-permissions",
      );
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver R7 regressions: busy snapshot hides bypass read-only and write-boundary lock retires idle bypass child + clears sessionBypassEnabled", async () => {
    const sessId = "agy-r7-reg-1";
    await seedAgyManagedSession(tmpDir, sessId);

    let presenceLocked = false;
    const emitted: Array<{
      configureSession?: boolean;
      lockState?: string;
    }> = [];
    const { driver, spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => presenceLocked,
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Agy R7" },
      ],
      createTransport: () => new ScriptedAcpTransport({ pid: 7200 }),
    });

    const waitForClose = async (t: ScriptedAcpTransport) => {
      for (let i = 0; i < 120; i++) {
        const transitioning = (
          driver as unknown as {
            managed: { isTransitioning: (id: string) => boolean };
          }
        ).managed.isTransitioning(sessId);
        if (t.closed && !transitioning) {
          break;
        }
        await sleep(10);
      }
      assert.ok(t.closed, "expected idle bypass child to close");
    };

    try {
      driver.startWatching(
        (delta) => {
          if (
            delta.type === "session_upsert" &&
            delta.session?.nativeId === sessId
          ) {
            emitted.push({
              configureSession: delta.session.capabilities.configureSession,
              lockState: delta.session.lockState,
            });
          }
        },
        () => {},
      );

      // Spawn an idle bypass child and queue pending bypassPermissions.
      await driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
      await driver.sendMessage(sessId, { text: "Turn 1 bypass" });
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].bypassPermissions, true);
      spawned[0].transport.resolvePrompt("end_turn");
      await sleep(10);
      (
        driver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(sessId, {
        permissionMode: "bypassPermissions",
      });

      // Read-only busy snapshot hides bypassPermissions without closing child.
      emitted.length = 0;
      presenceLocked = true;
      const busySnap = await driver.getSession(sessId);
      assert.strictEqual(busySnap?.lockState, "busy");
      assert.strictEqual(
        busySnap?.config?.permissionMode,
        undefined,
        "RC-70: busy snapshot must hide bypassPermissions read-only",
      );
      assert.strictEqual(
        spawned[0].transport.closed,
        false,
        "read-only getSession must not close the idle bypass child",
      );

      // Write boundary (`sendMessage`) retires idle bypass child and clears
      // `sessionBypassEnabled` + pending `bypassPermissions`.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked by external TUI" }),
        isControlError("session_busy"),
      );
      await waitForClose(spawned[0].transport);
      await sleep(30);
      assert.strictEqual(
        emitted.some(
          (e) => e.lockState === "busy" && e.configureSession === false,
        ),
        true,
        "external-lock teardown must emit busy read-only snapshot",
      );
      assert.strictEqual(
        (
          driver as unknown as { sessionBypassEnabled: Set<string> }
        ).sessionBypassEnabled.has(sessId),
        false,
        "write-boundary external lock must clear sessionBypassEnabled",
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(sessId)?.permissionMode,
        undefined,
        "write-boundary external lock must clear pending bypassPermissions",
      );

      // Unlock: next send spawns fresh child WITHOUT `--dangerously-skip-permissions`.
      presenceLocked = false;
      const unlockedSnap = await driver.getSession(sessId);
      assert.strictEqual(unlockedSnap?.capabilities.configureSession, true);
      await driver.sendMessage(sessId, { text: "Turn 2 after unlock" });
      assert.strictEqual(spawned.length, 2);
      assert.strictEqual(
        spawned[1].bypassPermissions,
        false,
        "fresh child after unlock must not spawn with --dangerously-skip-permissions",
      );
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver R8 regression (RC-67): own mid-turn presence lock probed during watching rescan does not retire idle child or drop deferred permissionMode on turn end", async () => {
    const sessId = "agy-r8-reg-own-lock";
    await seedAgyManagedSession(tmpDir, sessId);

    // `agy acp --stdio` holds `presence/<id>.lock` while our own turn runs,
    // then releases it as the turn ends.
    let presenceLocked = false;
    let probeCount = 0;
    const { driver, transports: spawned } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => {
        probeCount += 1;
        return presenceLocked;
      },
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Agy R8 Own Lock" },
      ],
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 7200,
          config: {
            state: {
              model: "gemini-4-neon",
              thought_level: "high",
              mode: "default",
            },
            build: (s) =>
              agyConfigOptions(s, {
                models: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                efforts: [{ value: "high", name: "High" }],
              }),
          },
        }),
    });

    try {
      driver.startWatching(
        () => {},
        () => {},
      );

      await driver.sendMessage(sessId, { text: "Turn 1 holding own lock" });
      assert.strictEqual(spawned.length, 1);

      // Simulate `agy acp` holding its own presence lock during Turn 1.
      presenceLocked = true;
      // Trigger periodic watcher rescan while Turn 1 is active (must NOT cache
      // positive own lock for an active turn) AND manually prime a stale cached
      // positive entry to also verify `onTurnEnded` + fresh re-check defense.
      await (
        driver as unknown as { triggerRescan: () => Promise<void> }
      ).triggerRescan();
      assert.strictEqual(
        (
          driver as unknown as {
            lockProbeCache: Map<string, { locked: boolean; checkedAt: number }>;
          }
        ).lockProbeCache.get(sessId)?.locked,
        undefined,
        "triggerRescan must skip presence lock probing for sessions with an active managed turn",
      );

      // Queue mid-turn permission upgrade (`accept-edits`) and simulate stale
      // cached positive entry right before Turn 1 releases its own lock.
      await driver.updateSessionConfig(sessId, {
        permissionMode: "accept-edits",
      });
      (
        driver as unknown as {
          lockProbeCache: Map<string, { locked: boolean; checkedAt: number }>;
        }
      ).lockProbeCache.set(sessId, { locked: true, checkedAt: Date.now() });

      // Turn 1 releases lock and completes within the 2s cache window.
      presenceLocked = false;
      const probesBeforeEnd = probeCount;
      spawned[0].resolvePrompt("end_turn");
      await sleep(30);

      assert.strictEqual(
        spawned[0].closed,
        false,
        "completion snapshot must not retire the idle child due to a stale own-turn lock cache entry",
      );
      assert.ok(
        probeCount > probesBeforeEnd,
        "post-turn snapshot must perform a fresh lock probe instead of trusting stale cache",
      );
      assert.strictEqual(
        (
          driver as unknown as {
            pendingConfigOverrides: Map<string, Record<string, string>>;
          }
        ).pendingConfigOverrides.get(sessId)?.permissionMode,
        "accept-edits",
        "deferred mid-turn permissionMode must survive turn completion",
      );

      // Queued Turn 2 reuses the idle child and applies `mode: "accept-edits"`.
      await driver.sendMessage(sessId, { text: "Turn 2 with accept-edits" });
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(
        hasConfigRpc(spawned[0], "mode", "accept-edits"),
        true,
        "Turn 2 must flush deferred mode='accept-edits'",
      );
      spawned[0].resolvePrompt("end_turn");
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver R9 regression (RC-70): externally locked busy snapshot hides elevated pre-turn fork bypassPermissions while preserving durable marker", async () => {
    const forkId = "agy-r9-busy-fork-bypass";
    const { markerPath } = await seedAgyForkSession(tmpDir, forkId, {
      cwd: workspaceDir,
      forkedFrom: "antigravity:agy-parent",
      explicitPermissionMode: "bypassPermissions",
      presenceLock: false,
    });

    const { driver } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: undefined,
      isPresenceLocked: async (_lockPath, id) => id === forkId,
      createTransport: () => new ScriptedAcpTransport({ pid: 7200 }),
    });
    try {
      const snap = await driver.getSession(forkId);
      assert.strictEqual(snap?.lockState, "busy");
      assert.strictEqual(
        snap?.config?.permissionMode,
        undefined,
        "busy snapshot must hide elevated fork explicitPermissionMode while externally locked",
      );
      const markerAfter = JSON.parse(await fs.readFile(markerPath, "utf8")) as {
        explicitPermissionMode?: string;
      };
      assert.strictEqual(
        markerAfter.explicitPermissionMode,
        "bypassPermissions",
        "busy snapshot filtering must not mutate durable fork marker metadata",
      );
    } finally {
      driver.dispose();
    }
  });

  test("AgyDriver R10 regressions (RC-76, RC-78): prepareIdleRelease preserves saved Plan on external lock, and cold/warm lock probes abort without committing fork markers or dropping model/effort", async () => {
    const makeR10Transport = (
      initialMode: string,
      afterSetConfig?: (
        configId: string,
        value: string,
      ) => Promise<void> | void,
    ) =>
      new ScriptedAcpTransport({
        pid: 7600,
        config: {
          state: {
            model: "gemini-3-pro",
            thought_level: "high",
            mode: initialMode,
          },
          build: (s) =>
            agyConfigOptions(s, {
              includeNames: true,
              models: GEMINI_3_SONNET_MODELS,
            }),
          afterSetConfig: afterSetConfig
            ? async (configId, value) => {
                await afterSetConfig(configId, value);
              }
            : undefined,
        },
      });

    // 1. RC-76: Idle child in Default with pending Plan ("plan"); external lock
    //    is introduced AFTER `buildSessionSnapshot` (on the controller's
    //    `assertNotExternallyLocked` probe) so the test directly exercises
    //    `assertNotExternallyLocked` -> `prepareIdleRelease`. After unlock,
    //    replacement child MUST replay `mode: "plan"`.
    const planId = "agy-r10-rc76-plan";
    await seedAgyManagedSession(tmpDir, planId);
    let planLocked = false;
    let planLockProbeArmed = false;
    let planLockProbes = 0;
    const { driver: planDriver, transports: planTransports } = makeAgyDriver(
      tmpDir,
      {
        idleTimeoutMs: 60_000,
        isPresenceLocked: async () => {
          if (planLockProbeArmed) {
            planLockProbes += 1;
            // Probe 1 runs inside `buildSessionSnapshot`; Probe 2 runs inside
            // `assertNotExternallyLocked`. Flip to locked on Probe 2.
            if (planLockProbes === 2) {
              planLocked = true;
            }
          }
          return planLocked;
        },
        fetchAcpSessionList: async () => [
          { sessionId: planId, cwd: workspaceDir, title: "Agy RC76 Plan" },
        ],
        createTransport: () => makeR10Transport("default"),
      },
    );
    try {
      await planDriver.sendMessage(planId, { text: "Turn 1 Default" });
      await planDriver.updateSessionConfig(planId, { permissionMode: "plan" });
      planTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      planLockProbeArmed = true;
      await assert.rejects(
        planDriver.sendMessage(planId, { text: "Blocked by external lock" }),
        isControlError("session_busy"),
      );
      assert.ok(
        planLockProbes >= 2,
        "external lock must trigger on assertNotExternallyLocked after buildSessionSnapshot",
      );
      planLockProbeArmed = false;
      await sleep(25);

      planLocked = false;
      await planDriver.sendMessage(planId, { text: "Turn 2 after unlock" });
      assert.strictEqual(planTransports.length, 2);
      assert.strictEqual(
        hasConfigRpc(planTransports[1], "mode", "plan"),
        true,
        "prepareIdleRelease after assertNotExternallyLocked must preserve saved Plan instead of overwriting with live 'default'",
      );
      planTransports[1].resolvePrompt("end_turn");
    } finally {
      planDriver.dispose();
    }

    // 2. RC-78 (cold fork + warm beforePrompt without getSession):
    const forkId = "agy-r10-rc78-cold-fork";
    const { markerPath } = await seedAgyForkSession(tmpDir, forkId, {
      cwd: workspaceDir,
      forkedFrom: "antigravity:agy-parent",
    });
    let coldLocked = false;
    const { driver: coldDriver, transports: coldTransports } = makeAgyDriver(
      tmpDir,
      {
        idleTimeoutMs: 60_000,
        isPresenceLocked: async () => coldLocked,
        createTransport: () =>
          makeR10Transport("plan", (configId) => {
            if (configId === "mode") {
              coldLocked = true;
            }
          }),
      },
    );
    try {
      (
        coldDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(forkId, {
        model: "claude-sonnet-4.6",
        effort: "low",
        permissionMode: "accept-edits",
      });
      await assert.rejects(
        coldDriver.sendMessage(forkId, { text: "Cold fork aborted" }),
        isControlError("session_busy"),
      );
      assert.strictEqual(
        coldTransports[0].sent.some((m) => m.method === "session/prompt"),
        false,
      );
      const markerAfter = JSON.parse(await fs.readFile(markerPath, "utf8")) as {
        explicitPermissionMode?: string;
      };
      assert.strictEqual(
        markerAfter.explicitPermissionMode,
        undefined,
        "aborted cold fork load must NOT commit explicitPermissionMode",
      );
      const remainingCold = (
        coldDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(forkId);
      assert.strictEqual(remainingCold?.model, "claude-sonnet-4.6");
      assert.strictEqual(remainingCold?.effort, "low");
      // Only `bypassPermissions` is cleared on external lock; non-bypass
      // modes (`accept-edits`, `default`, `plan`) remain pending.
      assert.strictEqual(remainingCold?.permissionMode, "accept-edits");
    } finally {
      coldDriver.dispose();
    }

    // Warm beforePrompt active lock probe (no getSession call).
    const warmId = "agy-r10-rc78-warm";
    await seedAgyManagedSession(tmpDir, warmId);
    let warmLocked = false;
    const { driver: warmDriver, transports: warmTransports } = makeAgyDriver(
      tmpDir,
      {
        idleTimeoutMs: 60_000,
        isPresenceLocked: async () => warmLocked,
        fetchAcpSessionList: async () => [
          { sessionId: warmId, cwd: workspaceDir, title: "Agy RC78 Warm" },
        ],
        createTransport: () =>
          makeR10Transport("default", (configId) => {
            if (configId === "model") {
              warmLocked = true;
            }
          }),
      },
    );
    try {
      await warmDriver.sendMessage(warmId, { text: "Warm Turn 1" });
      await warmDriver.updateSessionConfig(warmId, {
        model: "claude-sonnet-4.6",
        effort: "low",
        permissionMode: "accept-edits",
      });
      warmTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      await assert.rejects(
        warmDriver.sendMessage(warmId, { text: "Warm Turn 2 aborted" }),
        isControlError("session_busy"),
      );
      assert.strictEqual(
        warmTransports[0].sent.filter((m) => m.method === "session/prompt")
          .length,
        1,
      );
      assert.strictEqual(warmTransports[0].closed, true);
      const remainingWarm = (
        warmDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.get(warmId);
      assert.strictEqual(remainingWarm?.model, "claude-sonnet-4.6");
      assert.strictEqual(remainingWarm?.effort, "low");
      assert.strictEqual(remainingWarm?.permissionMode, "accept-edits");
    } finally {
      warmDriver.dispose();
    }

    // 3. RC-83 & RC-84: Antigravity cold fork trailing revert during lock probe
    //    does NOT persist upgraded `explicitPermissionMode`.
    const agyRevertId = "agy-r11-rc84-revert-fork";
    const { markerPath: agyRevertMarkerPath } = await seedAgyForkSession(
      tmpDir,
      agyRevertId,
      { cwd: workspaceDir, forkedFrom: "antigravity:agy-parent" },
    );
    let agyRevertProbes = 0;
    const { driver: agyRevertDriver, transports: agyRevertTransports } =
      makeAgyDriver(tmpDir, {
        idleTimeoutMs: 60_000,
        isPresenceLocked: async () => {
          agyRevertProbes += 1;
          // 1: buildSessionSnapshot, 2: controller assertNotExternallyLocked,
          // 3: spawnAndLoadRuntime assertNotExternallyLocked, 4: afterLoad post-load,
          // 5: afterLoad pre-commit -> inject trailing revert to "plan" during probe.
          if (agyRevertProbes === 5) {
            agyRevertTransports[0].emitConfigUpdate(
              agyRevertId,
              agyConfigOptions(
                { model: "gemini-3-pro", thought_level: "high", mode: "plan" },
                { includeNames: true, models: GEMINI_3_SONNET_MODELS },
              ),
            );
          }
          return false;
        },
        createTransport: () => makeR10Transport("plan"),
      });
    try {
      (
        agyRevertDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(agyRevertId, {
        permissionMode: "accept-edits",
      });
      await assert.rejects(
        agyRevertDriver.sendMessage(agyRevertId, {
          text: "Reverted during lock probe",
        }),
        isControlError("unsupported"),
      );
      const markerAfterRevert = JSON.parse(
        await fs.readFile(agyRevertMarkerPath, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(
        markerAfterRevert.explicitPermissionMode,
        undefined,
        "trailing Antigravity mode revert during lock probe must not persist accept-edits to .podium-fork.json",
      );
      assert.strictEqual(
        agyRevertTransports[0].sent.some((m) => m.method === "session/prompt"),
        false,
      );
    } finally {
      agyRevertDriver.dispose();
    }

    // 4. RC-83 (Antigravity warm `beforePrompt` lock probe + downgrades-only
    //    send-time fork persistence): when an external presence lock appears
    //    during warm `beforePrompt` while flushing a pending `accept-edits`
    //    upgrade on a pre-turn fork, the lock probe aborts with `session_busy`,
    //    writes zero Turn 2 prompts, and `.podium-fork.json` is never upgraded.
    const agyWarmDiskId = "agy-r11-rc83-warm-postdisk";
    const { markerPath: agyWarmDiskMarkerPath } = await seedAgyForkSession(
      tmpDir,
      agyWarmDiskId,
      { cwd: workspaceDir, forkedFrom: "antigravity:agy-parent" },
    );
    let agyWarmDiskLocked = false;
    const { driver: agyWarmDiskDriver, transports: agyWarmDiskTransports } =
      makeAgyDriver(tmpDir, {
        idleTimeoutMs: 60_000,
        isPresenceLocked: async () => agyWarmDiskLocked,
        createTransport: () =>
          makeR10Transport("plan", (configId, value) => {
            if (configId === "mode" && value === "accept-edits") {
              agyWarmDiskLocked = true;
            }
          }),
      });
    try {
      // Load a warm runtime on Turn 1 (still fileless / no disk transcript yet).
      await agyWarmDiskDriver.sendMessage(agyWarmDiskId, { text: "Turn 1" });
      await agyWarmDiskDriver.updateSessionConfig(agyWarmDiskId, {
        permissionMode: "accept-edits",
      });
      agyWarmDiskTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      await assert.rejects(
        agyWarmDiskDriver.sendMessage(agyWarmDiskId, {
          text: "Turn 2 blocked by external lock during beforePrompt",
        }),
        isControlError("session_busy"),
      );
      assert.strictEqual(
        agyWarmDiskTransports[0].sent.filter(
          (m) => m.method === "session/prompt",
        ).length,
        1,
        "external lock appearing during warm Antigravity beforePrompt must abort before Turn 2",
      );
      const warmMarkerAfter = JSON.parse(
        await fs.readFile(agyWarmDiskMarkerPath, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(
        warmMarkerAfter.explicitPermissionMode,
        undefined,
        "send-time upgrade must never write accept-edits to .podium-fork.json",
      );
    } finally {
      agyWarmDiskDriver.dispose();
    }
  });

  test("Round 12 RC-87/RC-88/RC-89: Antigravity conditional fork rollback, fileless fork Plan retention across lock, recovery on failed rollback, and idle PATCH rollback", async () => {
    const r12Workspace = path.join(tmpDir, "workspace-r12");
    await fs.mkdir(r12Workspace, { recursive: true });

    const makeR12Transport = (initialMode: string) =>
      new ScriptedAcpTransport({
        pid: 7800,
        config: {
          state: {
            model: "gemini-3-pro",
            thought_level: "high",
            mode: initialMode,
          },
          build: (s) =>
            agyConfigOptions(s, {
              includeNames: true,
              models: GEMINI_3_FLASH_MODELS,
            }),
        },
      });

    const seedAgyFork = async (
      id: string,
      explicitPermissionMode?: string,
    ): Promise<string> =>
      (
        await seedAgyForkSession(tmpDir, id, {
          cwd: r12Workspace,
          forkedFrom: "antigravity:agy-parent-r12",
          explicitPermissionMode,
        })
      ).markerPath;

    // 1. RC-87 & RC-88 (fileless fork Plan downgrade survives brief external lock
    //    appearing BOTH before AND during Plan persistence — Continue after
    //    unlock spawns WITHOUT `--dangerously-skip-permissions` and enforces Plan).
    const planLockBeforeId = "agy-r12-rc88-lock-before-plan";
    const planLockBeforeMarker = await seedAgyFork(
      planLockBeforeId,
      "bypassPermissions",
    );
    let lockBeforeFlag = false;
    const lockBeforeSpawns: Array<{ bypass?: boolean }> = [];
    const { driver: lockBeforeDriver } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => lockBeforeFlag,
      createTransport: (_i, _id, _cwd, opts) => {
        lockBeforeSpawns.push({ bypass: opts?.bypassPermissions });
        return makeR12Transport("default");
      },
    });
    try {
      // Seed cached fork marker revision via initial snapshot (as UI does).
      const initSnap = await lockBeforeDriver.getSession(planLockBeforeId);
      assert.strictEqual(initSnap?.config?.permissionMode, "bypassPermissions");
      // Queue pending Plan downgrade (simulating a deferred mid-turn downgrade
      // that has not yet been written to `.podium-fork.json`).
      (
        lockBeforeDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(planLockBeforeId, {
        permissionMode: "plan",
      });
      // Brief external lock appears BEFORE Plan persistence; external terminal
      // writes no transcript turn, then unlocks.
      lockBeforeFlag = true;
      await assert.rejects(
        lockBeforeDriver.sendMessage(planLockBeforeId, {
          text: "Blocked by brief external lock",
        }),
        isControlError("session_busy"),
      );
      lockBeforeFlag = false;

      // After unlock, disk marker still says bypassPermissions, but `idleConfigs`
      // keyed by the fork-marker revision MUST keep Plan authoritative on Continue.
      const snapUnlocked = await lockBeforeDriver.getSession(planLockBeforeId);
      assert.strictEqual(snapUnlocked?.config?.permissionMode, "plan");

      await lockBeforeDriver.sendMessage(planLockBeforeId, {
        text: "Continue after brief lock",
      });
      assert.deepStrictEqual(
        lockBeforeSpawns,
        [{ bypass: false }],
        "Continue after brief lock must NOT spawn with --dangerously-skip-permissions",
      );
      const markerAfterContinue = JSON.parse(
        await fs.readFile(planLockBeforeMarker, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(markerAfterContinue.explicitPermissionMode, "plan");
    } finally {
      lockBeforeDriver.dispose();
    }

    // 2. RC-87 & RC-88 (lock appearing DURING Plan persistence MUST NOT roll
    //    back Plan to prior `bypassPermissions`, and Continue spawns non-bypass).
    const planLockDuringId = "agy-r12-rc88-lock-during-plan";
    const planLockDuringMarker = await seedAgyFork(
      planLockDuringId,
      "bypassPermissions",
    );
    let lockDuringFlag = false;
    const lockDuringSpawns: Array<{ bypass?: boolean }> = [];
    const { driver: lockDuringDriver } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => lockDuringFlag,
      createTransport: (_i, _id, _cwd, opts) => {
        lockDuringSpawns.push({ bypass: opts?.bypassPermissions });
        return makeR12Transport("default");
      },
    });
    const origDuringWrite = (
      lockDuringDriver as unknown as {
        writeForkMarker: (
          id: string,
          marker: Record<string, unknown>,
          exclusive: boolean,
          expectedSig?: { ino: number; mtimeMs: number; size: number },
        ) => Promise<{ ino: number; mtimeMs: number; size: number }>;
      }
    ).writeForkMarker.bind(lockDuringDriver);
    let lockDuringInjectOnce = true;
    (
      lockDuringDriver as unknown as {
        writeForkMarker: (
          id: string,
          marker: Record<string, unknown>,
          exclusive: boolean,
          expectedSig?: { ino: number; mtimeMs: number; size: number },
        ) => Promise<{ ino: number; mtimeMs: number; size: number }>;
      }
    ).writeForkMarker = async (id, marker, exclusive, expectedSig) => {
      const sig = await origDuringWrite(id, marker, exclusive, expectedSig);
      if (
        id === planLockDuringId &&
        marker.explicitPermissionMode === "plan" &&
        lockDuringInjectOnce
      ) {
        lockDuringInjectOnce = false;
        lockDuringFlag = true;
      }
      return sig;
    };
    try {
      (
        lockDuringDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(planLockDuringId, {
        permissionMode: "plan",
      });
      await assert.rejects(
        lockDuringDriver.sendMessage(planLockDuringId, {
          text: "Plan write aborted by lock",
        }),
        isControlError("session_busy"),
      );
      const markerAfterDuring = JSON.parse(
        await fs.readFile(planLockDuringMarker, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(
        markerAfterDuring.explicitPermissionMode,
        "plan",
        "restrictive Plan write must NOT be rolled back to prior bypassPermissions",
      );
      lockDuringFlag = false;
      await lockDuringDriver.sendMessage(planLockDuringId, {
        text: "Continue in Plan",
      });
      assert.deepStrictEqual(lockDuringSpawns, [
        { bypass: false },
        { bypass: false },
      ]);
    } finally {
      lockDuringDriver.dispose();
    }

    // 3. Codex R13 Critical #3: A 0-byte empty transcript on a pre-turn fork
    //    must NOT make `getPersistedTailRevision` return a numeric mtime or treat
    //    the fork as having persisted history; pending Plan survives brief lock.
    const emptyLogId = "agy-r13-empty-transcript-fork";
    const emptyLogMarker = await seedAgyFork(emptyLogId, "bypassPermissions");
    const emptyLogDir = path.join(
      tmpDir,
      "brain",
      emptyLogId,
      ".system_generated",
      "logs",
    );
    await fs.mkdir(emptyLogDir, { recursive: true });
    await fs.writeFile(path.join(emptyLogDir, "transcript.jsonl"), "", "utf8");
    let emptyLogLocked = false;
    const emptyLogSpawns: Array<{ bypass?: boolean }> = [];
    const { driver: emptyLogDriver } = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => emptyLogLocked,
      createTransport: (_i, _id, _cwd, opts) => {
        emptyLogSpawns.push({ bypass: opts?.bypassPermissions });
        return makeR12Transport("default");
      },
    });
    try {
      const snap0 = await emptyLogDriver.getSession(emptyLogId);
      assert.strictEqual(snap0?.config?.permissionMode, "bypassPermissions");
      (
        emptyLogDriver as unknown as {
          pendingConfigOverrides: Map<string, Record<string, string>>;
        }
      ).pendingConfigOverrides.set(emptyLogId, { permissionMode: "plan" });
      emptyLogLocked = true;
      await assert.rejects(
        emptyLogDriver.sendMessage(emptyLogId, {
          text: "Blocked with 0-byte transcript",
        }),
        isControlError("session_busy"),
      );
      emptyLogLocked = false;
      await emptyLogDriver.sendMessage(emptyLogId, {
        text: "Continue with Plan after 0-byte transcript lock",
      });
      assert.deepStrictEqual(
        emptyLogSpawns,
        [{ bypass: false }],
        "0-byte empty transcript must not lose pending Plan or spawn with bypass",
      );
      const emptyMarkerAfter = JSON.parse(
        await fs.readFile(emptyLogMarker, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(emptyMarkerAfter.explicitPermissionMode, "plan");
    } finally {
      emptyLogDriver.dispose();
    }

    // 4. Codex R13 Critical #4: If `releaseIdleRuntime` fails/times out while
    //    toggling an idle pre-turn fork into `bypassPermissions`, `.podium-fork.json`
    //    MUST NOT be updated with `explicitPermissionMode: "bypassPermissions"`.
    const releaseFailId = "agy-r13-release-fail-bypass";
    const releaseFailMarker = await seedAgyFork(releaseFailId, "plan");
    const { driver: releaseFailDriver, transports: releaseFailTransports } =
      makeAgyDriver(tmpDir, {
        idleTimeoutMs: 60_000,
        createTransport: () => makeR12Transport("plan"),
      });
    try {
      await releaseFailDriver.sendMessage(releaseFailId, { text: "Turn 1" });
      releaseFailTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      const managed = (
        releaseFailDriver as unknown as {
          managed: {
            releaseIdleRuntime: (
              id: string,
              reason: string,
              opts?: unknown,
            ) => Promise<boolean>;
          };
        }
      ).managed;
      managed.releaseIdleRuntime = async () => {
        throw new AgentControlError(
          "runtime_unavailable",
          "idle child timed out on exit",
        );
      };

      await assert.rejects(
        releaseFailDriver.updateSessionConfig(releaseFailId, {
          permissionMode: "bypassPermissions",
        }),
        isControlError("runtime_unavailable"),
      );
      const releaseFailMarkerAfter = JSON.parse(
        await fs.readFile(releaseFailMarker, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(
        releaseFailMarkerAfter.explicitPermissionMode,
        "plan",
        "failed releaseIdleRuntime during bypass toggle must NOT persist bypassPermissions to .podium-fork.json",
      );
    } finally {
      releaseFailDriver.dispose();
    }

    // 5. RC-89 (persist-last ordering): Idle model PATCH flushing a deferred
    //    `permissionMode: "accept-edits"` on a pre-turn Antigravity fork where
    //    a trailing `session/update` reverts `mode` back to `"plan"` during the
    //    post-RPC lock probe (BEFORE fork persistence) rejects with `unsupported`
    //    and NEVER writes `accept-edits` to `.podium-fork.json`.
    const patchId = "agy-r12-rc89-idle-patch-rollback";
    const patchMarkerPath = await seedAgyFork(patchId);
    let patchRevertArmed = false;
    const { driver: patchDriver, transports: patchTransports } = makeAgyDriver(
      tmpDir,
      {
        idleTimeoutMs: 60_000,
        isPresenceLocked: async () => {
          if (patchRevertArmed && patchTransports.length > 0) {
            patchRevertArmed = false;
            patchTransports[0].emitConfigUpdate(
              patchId,
              agyConfigOptions(
                {
                  model: "gemini-3-flash",
                  thought_level: "high",
                  mode: "plan",
                },
                { includeNames: true, models: GEMINI_3_FLASH_MODELS },
              ),
            );
          }
          return false;
        },
        createTransport: () => makeR12Transport("plan"),
      },
    );
    try {
      await patchDriver.sendMessage(patchId, { text: "Turn 1 on fork" });
      await patchDriver.updateSessionConfig(patchId, {
        permissionMode: "accept-edits",
      });
      patchTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      // Arm revert for the post-RPC lock probe inside `performUpdateSessionConfig`:
      // Probe 1 runs before snapshot; Probe 2 runs inside `buildSessionSnapshot`;
      // Probe 3 runs right after `withActiveClient` (before fork persistence).
      let patchProbes = 0;
      const origCheck = (
        patchDriver as unknown as {
          checkPresenceLocked: (id: string, fresh: boolean) => Promise<boolean>;
        }
      ).checkPresenceLocked.bind(patchDriver);
      (
        patchDriver as unknown as {
          checkPresenceLocked: (id: string, fresh: boolean) => Promise<boolean>;
        }
      ).checkPresenceLocked = async (id: string, fresh: boolean) => {
        const res = await origCheck(id, fresh);
        if (id === patchId) {
          patchProbes += 1;
          if (patchProbes === 3) {
            patchTransports[0].emitConfigUpdate(
              patchId,
              agyConfigOptions(
                {
                  model: "gemini-3-flash",
                  thought_level: "high",
                  mode: "plan",
                },
                { includeNames: true, models: GEMINI_3_FLASH_MODELS },
              ),
            );
          }
        }
        return res;
      };

      await assert.rejects(
        patchDriver.updateSessionConfig(patchId, {
          model: "gemini-3-flash",
        }),
        isControlError("unsupported"),
      );
      const patchMarkerAfter = JSON.parse(
        await fs.readFile(patchMarkerPath, "utf8"),
      ) as { explicitPermissionMode?: string };
      assert.strictEqual(
        patchMarkerAfter.explicitPermissionMode,
        undefined,
        "rejected idle model PATCH must never write accept-edits to .podium-fork.json",
      );
    } finally {
      patchDriver.dispose();
    }
  });

  test("PR review regressions: model+effort switch re-applies same effort after model reset, and ambiguous permission timeout closes idle child", async () => {
    // 1. Model A uses thought_level="high"; deferred `{ model: "B", effort: "high" }`
    //    must still send `thought_level="high"` after switching to model B even
    //    though model A already reported "high".
    const effortId = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f201";
    await seedAgyManagedSession(tmpDir, effortId);
    const liveState: Record<string, string> = {
      model: "gemini-3-pro",
      thought_level: "high",
      mode: "plan",
    };
    const buildResettingOpts = (s: Record<string, string>) =>
      agyConfigOptions(s, {
        models: GEMINI_3_FLASH_MODELS,
        efforts: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
        modes: [
          { value: "plan", name: "Plan" },
          { value: "accept-edits", name: "Accept Edits" },
        ],
      });
    const makeResettingTransport = (pid: number) =>
      new ScriptedAcpTransport({
        pid,
        config: {
          state: liveState,
          build: buildResettingOpts,
          afterSetConfig: (configId) => {
            if (configId === "model") {
              liveState.thought_level = "medium";
            }
          },
        },
      });
    const { driver: effortDriver, transports: effortTransports } =
      makeAgyDriver(tmpDir, {
        getHomeDir: () => os.tmpdir(),
        idleTimeoutMs: 60_000,
        fetchAcpSessionList: async () => [
          { sessionId: effortId, cwd: workspaceDir, title: "Effort Reset" },
        ],
        createTransport: (i) => makeResettingTransport(9300 + i),
      });
    try {
      await effortDriver.sendMessage(effortId, { text: "Turn 1 on model A" });
      await effortDriver.updateSessionConfig(effortId, {
        model: "gemini-3-flash",
        effort: "high",
      });
      effortTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      await effortDriver.sendMessage(effortId, { text: "Turn 2 on model B" });
      assert.deepStrictEqual(
        configRpcSummary(effortTransports[0]),
        ["model=gemini-3-flash", "thought_level=high"],
        "deferred model+effort switch must still send explicit thought_level after model change resets it",
      );
      assert.strictEqual(liveState.thought_level, "high");
    } finally {
      effortDriver.dispose();
    }

    // 2. Ambiguous `mode` timeout in both deferred `beforePrompt` and idle
    //    PATCH must close the child AND preserve the prior Plan (`"plan"`)
    //    restriction so a replacement child whose `session/load` defaults to
    //    `"default"` explicitly replays `mode=plan` before dispatching.
    const timeoutId = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f202";
    await seedAgyManagedSession(tmpDir, timeoutId);
    const { driver: timeoutDriver, transports: timeoutTransports } =
      makeAgyDriver(tmpDir, {
        getHomeDir: () => os.tmpdir(),
        idleTimeoutMs: 60_000,
        fetchAcpSessionList: async () => [
          { sessionId: timeoutId, cwd: workspaceDir, title: "Perm Timeout" },
        ],
        createTransport: (i) => {
          // First child loads in Plan; replacement children default to `"default"`
          // so the test proves Plan is explicitly replayed on replacement.
          liveState.mode = i === 0 ? "plan" : "default";
          return makeResettingTransport(9400 + i);
        },
      });
    try {
      await timeoutDriver.sendMessage(timeoutId, { text: "Turn 1 in Plan" });
      await timeoutDriver.updateSessionConfig(timeoutId, {
        permissionMode: "accept-edits",
      });
      timeoutTransports[0].resolvePrompt("end_turn");
      await sleep(25);

      const origApply = (
        timeoutDriver as unknown as {
          applyAgyAcpConfigPatch: (
            id: string,
            client: unknown,
            patch: Record<string, unknown>,
            appliedOut?: Record<string, unknown>,
            failureState?: { failedField?: string },
          ) => Promise<Record<string, unknown>>;
        }
      ).applyAgyAcpConfigPatch.bind(timeoutDriver);
      let failNextAcceptEdits = true;
      (
        timeoutDriver as unknown as {
          applyAgyAcpConfigPatch: (
            id: string,
            client: unknown,
            patch: Record<string, unknown>,
            appliedOut?: Record<string, unknown>,
            failureState?: { failedField?: string },
          ) => Promise<Record<string, unknown>>;
        }
      ).applyAgyAcpConfigPatch = async (
        id,
        client,
        patch,
        appliedOut,
        failureState,
      ) => {
        if (failNextAcceptEdits && patch.permissionMode === "accept-edits") {
          failNextAcceptEdits = false;
          if (failureState) {
            failureState.failedField = "permissionMode";
          }
          throw new AcpRpcError(
            'ACP request "session/set_config_option" timed out after 30000ms',
            undefined,
            undefined,
            true,
          );
        }
        return origApply(id, client, patch, appliedOut, failureState);
      };

      await assert.rejects(
        timeoutDriver.sendMessage(timeoutId, {
          text: "Turn 2 hits ambiguous permission timeout",
        }),
        isControlError("unsupported"),
      );
      assert.strictEqual(
        timeoutTransports[0].closed,
        true,
        "timed-out permissionMode RPC in beforePrompt must close the idle child",
      );

      await timeoutDriver.sendMessage(timeoutId, {
        text: "Turn 2 retry on fresh child",
      });
      assert.strictEqual(
        timeoutTransports.length,
        2,
        "retry after timed-out permission RPC must spawn a fresh child",
      );
      assert.deepStrictEqual(
        configRpcSummary(timeoutTransports[1], "mode"),
        ["mode=plan"],
        "replacement child after deferred permission timeout must replay Plan when session/load defaults to default",
      );

      // Finish Turn 2 (now idle in Plan after `onPromptDispatched` cleared caches),
      // then hit an ambiguous timeout during an idle PATCH to `accept-edits`.
      timeoutTransports[1].resolvePrompt("end_turn");
      await sleep(25);
      failNextAcceptEdits = true;
      await assert.rejects(
        timeoutDriver.updateSessionConfig(timeoutId, {
          permissionMode: "accept-edits",
        }),
        isControlError("unsupported"),
      );
      assert.strictEqual(
        timeoutTransports[1].closed,
        true,
        "timed-out permissionMode RPC in idle PATCH must close the idle child",
      );
      await timeoutDriver.sendMessage(timeoutId, {
        text: "Turn 3 after idle PATCH permission timeout",
      });
      assert.strictEqual(timeoutTransports.length, 3);
      assert.deepStrictEqual(
        configRpcSummary(timeoutTransports[2], "mode"),
        ["mode=plan"],
        "replacement child after idle PATCH permission timeout must also replay Plan",
      );
    } finally {
      timeoutDriver.dispose();
    }
  });

  test("cold replay restores model, effort, and permissionMode when child closes before prompt dispatch without duplicating RPCs on retry", async () => {
    const replayId = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f203";
    await seedAgyManagedSession(tmpDir, replayId);
    const { driver: replayDriver, transports: replayTransports } =
      makeAgyDriver(tmpDir, {
        getHomeDir: () => os.tmpdir(),
        idleTimeoutMs: 60_000,
        fetchAcpSessionList: async () => [
          { sessionId: replayId, cwd: workspaceDir, title: "Replay Restore" },
        ],
        createTransport: (i) =>
          new ScriptedAcpTransport({
            pid: 9450 + i,
            onSend: (msg, t) => {
              if (msg.method === "session/load" && typeof msg.id === "number") {
                // Stateless/partial-echo server: only `mode` is echoed
                // (`model`/`thought_level` are acknowledged without echo, so
                // `afterLoad` consumption is required to avoid repeating them in
                // `beforePrompt` on the same child).
                t.replyResult(msg.id, {
                  configOptions: agyConfigOptions({ mode: "default" }),
                });
                return true;
              }
              if (
                msg.method === "session/set_config_option" &&
                typeof msg.id === "number"
              ) {
                const p = msg.params as { configId?: string; value?: string };
                t.replyResult(msg.id, {
                  configOptions:
                    p.configId === "mode"
                      ? agyConfigOptions({ mode: p.value ?? "default" })
                      : [],
                });
                return true;
              }
              return false;
            },
          }),
      });
    try {
      await replayDriver.updateSessionConfig(replayId, {
        model: "gemini-3-flash",
        effort: "high",
        permissionMode: "plan",
      });

      const origPoll = (
        replayDriver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail.bind(replayDriver);
      let crashOnFirstPostLoadPoll = true;
      (
        replayDriver as unknown as {
          pollSessionTail: (id: string, emit: boolean) => Promise<boolean>;
        }
      ).pollSessionTail = async (id, emit) => {
        if (
          id === replayId &&
          crashOnFirstPostLoadPoll &&
          replayTransports.length === 1
        ) {
          crashOnFirstPostLoadPoll = false;
          replayTransports[0].simulateCrash("child exited with code 1");
          await sleep(15);
        }
        return origPoll(id, emit);
      };

      await assert.rejects(
        replayDriver.sendMessage(replayId, {
          text: "First attempt crashes during onPollDisk",
        }),
        isControlError("runtime_unavailable"),
      );

      await replayDriver.sendMessage(replayId, {
        text: "Retry after pre-dispatch close",
      });
      assert.strictEqual(replayTransports.length, 2);
      assert.deepStrictEqual(
        configRpcSummary(replayTransports[1]),
        ["model=gemini-3-flash", "thought_level=high", "mode=plan"],
        "retry after pre-dispatch close must replay model, effort, and permissionMode exactly once",
      );
    } finally {
      replayDriver.dispose();
    }
  });

  type NodeSqliteModule = {
    DatabaseSync?: new (location: string) => {
      exec: (sql: string) => void;
      prepare: (sql: string) => {
        run: (...args: unknown[]) => unknown;
      };
      close: () => void;
    };
  };

  function loadNodeSqlite(): NodeSqliteModule | undefined {
    const mod = (
      process as unknown as {
        getBuiltinModule?: (id: string) => NodeSqliteModule;
      }
    ).getBuiltinModule?.("node:sqlite");
    return typeof mod?.DatabaseSync === "function" ? mod : undefined;
  }

  async function writeAgyHistoryEntry(
    sessId: string,
    display: string,
  ): Promise<void> {
    await fs.writeFile(
      path.join(tmpDir, "history.jsonl"),
      `${JSON.stringify({
        conversationId: sessId,
        workspace: workspaceDir,
        display,
        timestamp: Date.now(),
      })}\n`,
      "utf8",
    );
  }

  function createAgySummaryDb(
    sqlite: NodeSqliteModule,
    options?: {
      wal?: boolean;
      rows?: Array<{
        id: string;
        nonTopLevel: number;
        nestingDepth: number;
        parentId: string;
      }>;
    },
  ): string {
    const dbPath = path.join(tmpDir, "conversation_summaries.db");
    const db = new sqlite.DatabaseSync!(dbPath);
    try {
      db.exec(`
        ${options?.wal ? "PRAGMA journal_mode = WAL;" : ""}
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          non_top_level NUMERIC NOT NULL DEFAULT 0,
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      for (const row of options?.rows ?? []) {
        db.prepare(
          "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, ?, ?, ?)",
        ).run(row.id, row.nonTopLevel, row.nestingDepth, row.parentId);
      }
    } finally {
      db.close();
    }
    return dbPath;
  }

  test("preserves source: exec on an Antigravity print-mode session during and after a managed follow-up", async function () {
    const sqlite = loadNodeSqlite();
    if (!sqlite) {
      this.skip();
      return;
    }

    const sessId = "77777777-7777-4777-8777-777777777777";
    await seedAgyManagedSession(tmpDir, sessId);
    await writeAgyHistoryEntry(sessId, "Print run");
    createAgySummaryDb(sqlite, {
      rows: [{ id: sessId, nonTopLevel: 1, nestingDepth: 0, parentId: "" }],
    });

    const transport = new ScriptedAcpTransport();
    const { driver } = makeAgyDriver(tmpDir, {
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
      await sleep(20);
      const whileIdleManaged = await driver.getSession(sessId);
      assert.strictEqual(whileIdleManaged?.controlMode, "managed");
      assert.strictEqual(whileIdleManaged?.source, "exec");

      // Wait for idle release and confirm source stays "exec" without flickering.
      await sleep(120);
      const afterRelease = await driver.getSession(sessId);
      assert.strictEqual(afterRelease?.controlMode, "discovered");
      assert.strictEqual(afterRelease?.source, "exec");
    } finally {
      driver.dispose();
    }
  });

  test("retracts a late-indexed nested subagent with session_removed after managed runtime idle release", async function () {
    const sqlite = loadNodeSqlite();
    if (!sqlite) {
      this.skip();
      return;
    }

    const sessId = "88888888-8888-4888-8888-888888888888";
    const parentId = "99999999-9999-4999-8999-999999999999";
    await seedAgyManagedSession(tmpDir, sessId);
    await writeAgyHistoryEntry(sessId, "Transient subagent");
    const dbPath = createAgySummaryDb(sqlite, { wal: true });

    const transport = new ScriptedAcpTransport();
    const { driver } = makeAgyDriver(tmpDir, {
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
      const writer = new sqlite.DatabaseSync!(dbPath);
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
      await sleep(150);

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
    const sqlite = loadNodeSqlite();
    if (!sqlite) {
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
    const transport = new ScriptedAcpTransport({
      config: {
        state: {},
        build: () => defaultConfigOptions,
        newSessionId: () => createdId,
      },
    });
    const { driver } = makeAgyDriver(tmpDir, {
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
      await writeAgyHistoryEntry(nativeId, "Start a Podium New Chat");
      createAgySummaryDb(sqlite, {
        rows: [{ id: nativeId, nonTopLevel: 1, nestingDepth: 0, parentId: "" }],
      });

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
      await sleep(140);
      const afterIdleRelease = await driver.getSession(nativeId);
      assert.strictEqual(afterIdleRelease?.controlMode, "discovered");
      assert.strictEqual(afterIdleRelease?.source, "cli");
    } finally {
      driver.dispose();
    }
  });

  test("persists Antigravity per-session effort and permissionMode (including bypassPermissions) in Podium metadata across restarts without touching Antigravity files", async () => {
    const sessId = "12121212-1212-4121-8121-121212121212";
    const otherId = "12121212-1212-4121-8121-121212121213";
    await seedAgyManagedSession(tmpDir, sessId);
    await seedAgyManagedSession(tmpDir, otherId);
    const metaHome = path.join(tmpDir, "podium-meta-home");

    const makeTransport = (
      initialMode = "default",
      opts?: { includeEffort?: boolean },
    ) =>
      new ScriptedAcpTransport({
        pid: 9100,
        config: {
          state: {
            model: "gemini-4-neon",
            ...(opts?.includeEffort === false ? {} : { thought_level: "high" }),
            mode: initialMode,
          },
          build: (s) =>
            agyConfigOptions(s, {
              includeNames: true,
              ...(opts?.includeEffort === false
                ? { includeEffort: false }
                : {
                    efforts: [
                      { value: "low", name: "Low" },
                      { value: "high", name: "High" },
                      { value: "xhigh", name: "XHigh" },
                    ],
                  }),
            }),
        },
      });

    // 1. User selects `effort: "xhigh"` + `permissionMode: "accept-edits"` and restarts.
    const first = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(metaHome),
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Persist Config" },
        { sessionId: otherId, cwd: workspaceDir, title: "Other Session" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      await first.driver.updateSessionConfig(sessId, {
        effort: "xhigh",
        permissionMode: "accept-edits",
      });
      await first.driver.sendMessage(sessId, { text: "Turn 1" });
      assert.ok(hasConfigRpc(first.transports[0], "thought_level", "xhigh"));
      assert.ok(hasConfigRpc(first.transports[0], "mode", "accept-edits"));
      const done1 = new Promise<void>((resolve) =>
        first.driver.setOnTurnFinished(() => resolve()),
      );
      first.transports[0].resolvePrompt("end_turn");
      await done1;
    } finally {
      first.driver.dispose();
      await first.driver.waitForIdlePersistence();
    }

    // Antigravity's own `brain/<id>/` must stay completely untouched (no sidecars).
    const brainFiles = await fs.readdir(path.join(tmpDir, "brain", sessId));
    assert.strictEqual(
      brainFiles.some((f) => f.startsWith(".podium-")),
      false,
    );

    // 2. Fresh driver after restart reads saved config on `getSession` / `getConfigOptions`
    //    and replays it on `sendMessage` without leaking into `otherId`.
    const second = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(metaHome),
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Persist Config" },
        { sessionId: otherId, cwd: workspaceDir, title: "Other Session" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      const snapAfterRestart = await second.driver.getSession(sessId);
      assert.strictEqual(snapAfterRestart?.config?.effort, "xhigh");
      assert.strictEqual(
        snapAfterRestart?.config?.permissionMode,
        "accept-edits",
      );
      const otherSnap = await second.driver.getSession(otherId);
      assert.strictEqual(otherSnap?.config?.permissionMode, undefined);
      assert.strictEqual(otherSnap?.config?.effort, undefined);

      await second.driver.sendMessage(sessId, { text: "Turn 2 after restart" });
      assert.strictEqual(second.spawned.length, 1);
      assert.strictEqual(second.spawned[0].bypassPermissions, false);
      assert.ok(hasConfigRpc(second.transports[0], "thought_level", "xhigh"));
      assert.ok(hasConfigRpc(second.transports[0], "mode", "accept-edits"));
      const done2 = new Promise<void>((resolve) =>
        second.driver.setOnTurnFinished(() => resolve()),
      );
      second.transports[0].resolvePrompt("end_turn");
      await done2;

      // Switch to `bypassPermissions` (treated equally) and restart again.
      await second.driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
    } finally {
      second.driver.dispose();
      await second.driver.waitForIdlePersistence();
    }

    // 3. Fresh driver after restart restores and spawns with `bypassPermissions`.
    const third = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(metaHome),
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Persist Config" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      const bypassSnap = await third.driver.getSession(sessId);
      assert.strictEqual(
        bypassSnap?.config?.permissionMode,
        "bypassPermissions",
      );
      await third.driver.sendMessage(sessId, { text: "Turn 3 bypass" });
      assert.strictEqual(third.spawned.length, 1);
      assert.strictEqual(third.spawned[0].bypassPermissions, true);
      const done3 = new Promise<void>((resolve) =>
        third.driver.setOnTurnFinished(() => resolve()),
      );
      third.transports[0].resolvePrompt("end_turn");
      await done3;

      // Downgrade mid-turn from `bypassPermissions` -> `plan` and restart:
      // must restore `plan` rather than `bypassPermissions`.
      await third.driver.sendMessage(sessId, { text: "Turn 4 mid-turn edit" });
      await third.driver.updateSessionConfig(sessId, {
        permissionMode: "plan",
      });
      const done4 = new Promise<void>((resolve) =>
        third.driver.setOnTurnFinished(() => resolve()),
      );
      third.transports[0].resolvePrompt("end_turn");
      await done4;
    } finally {
      third.driver.dispose();
      await third.driver.waitForIdlePersistence();
    }

    const fourth = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(metaHome),
      fetchAcpSessionList: async () => [
        { sessionId: sessId, cwd: workspaceDir, title: "Persist Config" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      const downgradedSnap = await fourth.driver.getSession(sessId);
      assert.strictEqual(downgradedSnap?.config?.permissionMode, "plan");
      await fourth.driver.sendMessage(sessId, { text: "Turn 5 plan" });
      assert.strictEqual(fourth.spawned[0].bypassPermissions, false);
      assert.ok(hasConfigRpc(fourth.transports[0], "mode", "plan"));
      const done5 = new Promise<void>((resolve) =>
        fourth.driver.setOnTurnFinished(() => resolve()),
      );
      fourth.transports[0].resolvePrompt("end_turn");
      await done5;
    } finally {
      fourth.driver.dispose();
      await fourth.driver.waitForIdlePersistence();
    }

    // 4. `deleteSession` cleans up the session's entry in Podium's metadata store.
    const defaultAgyHome = path.join(tmpDir, ".gemini", "antigravity-cli");
    await fs.mkdir(path.join(defaultAgyHome, "brain"), { recursive: true });
    await fs.mkdir(path.join(defaultAgyHome, "conversations"), {
      recursive: true,
    });
    await fs.cp(
      path.join(tmpDir, "brain", sessId),
      path.join(defaultAgyHome, "brain", sessId),
      { recursive: true },
    );
    await fs.writeFile(
      path.join(defaultAgyHome, "conversations", `${sessId}.db`),
      "db",
    );
    const deleteStore = new PodiumSessionConfigStore(metaHome);
    const deleter = new AgyDriver({
      getHomeDir: () => tmpDir,
      getAgyHome: () => defaultAgyHome,
      sessionConfigStore: deleteStore,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      probePresenceLockForDelete: async () => "unlocked",
      runDeleteCommand: async (targetId) => {
        await fs.rm(
          path.join(defaultAgyHome, "conversations", `${targetId}.db`),
          { force: true },
        );
        return { code: 0, timedOut: false, stderr: "" };
      },
    });
    try {
      await deleter.deleteSession(sessId);
      await deleter.waitForIdlePersistence();
      assert.strictEqual(
        await new PodiumSessionConfigStore(metaHome).get(
          `antigravity:${sessId}`,
        ),
        undefined,
      );
    } finally {
      deleter.dispose();
    }

    // 5. Edge cases: explicit switch back to `"default"`, external lock revoking
    //    saved `bypassPermissions` (while keeping `plan`), non-effort model
    //    transcript not inheriting stale saved `effort`, New Chat without
    //    explicit effort not polluting the store, and pre-turn fork consistency.
    const edgeHome = path.join(tmpDir, "podium-edge-home");

    // 5a. Explicit `"default"` persists across restart and overrides prior mode.
    const defId = "12121212-1212-4121-8121-121212121220";
    await seedAgyManagedSession(tmpDir, defId);
    const d1 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: defId, cwd: workspaceDir, title: "Default Switch" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      await d1.driver.updateSessionConfig(defId, {
        permissionMode: "bypassPermissions",
      });
      await d1.driver.updateSessionConfig(defId, {
        permissionMode: "default",
      });
    } finally {
      d1.driver.dispose();
      await d1.driver.waitForIdlePersistence();
    }
    const d2 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: defId, cwd: workspaceDir, title: "Default Switch" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      assert.strictEqual(
        (await d2.driver.getSession(defId))?.config?.permissionMode,
        "default",
      );
      await d2.driver.sendMessage(defId, { text: "Default turn" });
      assert.strictEqual(d2.spawned[0].bypassPermissions, false);
      const done = new Promise<void>((r) =>
        d2.driver.setOnTurnFinished(() => r()),
      );
      d2.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      d2.driver.dispose();
      await d2.driver.waitForIdlePersistence();
    }

    // 5b. Write-boundary external lock revokes saved `bypassPermissions`,
    //     while keeping saved `"plan"` intact.
    const lockId = "12121212-1212-4121-8121-121212121221";
    await seedAgyManagedSession(tmpDir, lockId);
    let locked = false;
    const lockRun = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      isPresenceLocked: async () => locked,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: lockId, cwd: workspaceDir, title: "Lock Revoke" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      await lockRun.driver.updateSessionConfig(lockId, {
        permissionMode: "bypassPermissions",
      });
      locked = true;
      await assert.rejects(
        lockRun.driver.sendMessage(lockId, { text: "Blocked by TUI" }),
        isControlError("session_busy"),
      );
      locked = false;
      await lockRun.driver.sendMessage(lockId, { text: "After unlock" });
      assert.strictEqual(lockRun.spawned[0].bypassPermissions, false);
      const done = new Promise<void>((r) =>
        lockRun.driver.setOnTurnFinished(() => r()),
      );
      lockRun.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      lockRun.driver.dispose();
      await lockRun.driver.waitForIdlePersistence();
    }

    // 5c. Suffixed transcript effort (`gemini-4-neon-high`) is overridden by an
    //     explicit same-model `effort: "xhigh"` selection across restart, AND a
    //     subsequent switch to a non-effort model (`gemini-4-flash`) does NOT
    //     inherit that stale `xhigh` effort.
    const modelId = "12121212-1212-4121-8121-121212121222";
    await seedAgyManagedSession(tmpDir, modelId);
    const modelLog = path.join(
      tmpDir,
      "brain",
      modelId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    await fs.appendFile(
      modelLog,
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        content: "Earlier high-effort reply",
        tool_calls: [],
      })}\n`,
      "utf8",
    );
    const m1 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: modelId, cwd: workspaceDir, title: "Model Change" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      await m1.driver.updateSessionConfig(modelId, {
        effort: "xhigh",
        permissionMode: "plan",
      });
    } finally {
      m1.driver.dispose();
      await m1.driver.waitForIdlePersistence();
    }
    // Restart before next turn: `xhigh` must display AND replay on `gemini-4-neon`
    // even though the previous transcript turn recorded `gemini-4-neon-high`.
    const m1b = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: modelId, cwd: workspaceDir, title: "Model Change" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      const snapSameModel = await m1b.driver.getSession(modelId);
      assert.strictEqual(snapSameModel?.config?.model, "gemini-4-neon");
      assert.strictEqual(snapSameModel?.config?.effort, "xhigh");
      assert.strictEqual(snapSameModel?.config?.permissionMode, "plan");
      await m1b.driver.sendMessage(modelId, { text: "Replay xhigh turn" });
      assert.ok(hasConfigRpc(m1b.transports[0], "thought_level", "xhigh"));
      assert.ok(hasConfigRpc(m1b.transports[0], "mode", "plan"));
      const doneSame = new Promise<void>((r) =>
        m1b.driver.setOnTurnFinished(() => r()),
      );
      m1b.transports[0].resolvePrompt("end_turn");
      await doneSame;
    } finally {
      m1b.driver.dispose();
      await m1b.driver.waitForIdlePersistence();
    }
    // Switching externally to `gemini-4-flash` must NOT inherit stale `xhigh`.
    await fs.appendFile(
      modelLog,
      `${JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-flash",
        content: "Non-effort reply",
        tool_calls: [],
      })}\n`,
      "utf8",
    );
    const m2 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: modelId, cwd: workspaceDir, title: "Model Change" },
      ],
      createTransport: () => makeTransport("default", { includeEffort: false }),
    });
    try {
      const snap = await m2.driver.getSession(modelId);
      assert.strictEqual(snap?.config?.model, "gemini-4-flash");
      assert.strictEqual(snap?.config?.effort, undefined);
      assert.strictEqual(snap?.config?.permissionMode, "plan");
    } finally {
      m2.driver.dispose();
    }

    // 5d. New Chat without explicit effort/mode must NOT pollute the store.
    const newId = "12121212-1212-4121-8121-121212121223";
    const newRun = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      createTransport: () =>
        new ScriptedAcpTransport({
          pid: 9150,
          config: {
            state: {
              model: "gemini-4-neon",
              thought_level: "high",
              mode: "default",
            },
            build: (s) => agyConfigOptions(s, { includeNames: true }),
            newSessionId: () => newId,
          },
        }),
    });
    try {
      await newRun.driver.createSession({
        cwd: workspaceDir,
        text: "Default new chat",
      });
      const done = new Promise<void>((r) =>
        newRun.driver.setOnTurnFinished(() => r()),
      );
      newRun.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      newRun.driver.dispose();
      await newRun.driver.waitForIdlePersistence();
    }
    assert.strictEqual(
      await new PodiumSessionConfigStore(edgeHome).get(`antigravity:${newId}`),
      undefined,
    );

    // 5e. Pre-turn fork mid-turn `bypassPermissions` edit does not corrupt
    //     `.podium-fork.json` baseline or cause `beforeSpawn`/`afterLoad` mismatch,
    //     AND a mid-turn downgrade from `bypassPermissions` -> `plan` persists
    //     so bypass is NOT resurrected after Turn 1 writes a transcript & restarts.
    const forkId = "12121212-1212-4121-8121-121212121224";
    await seedAgyForkSession(tmpDir, forkId, {
      cwd: workspaceDir,
      forkedFrom: "antigravity:parent-fork",
      safePermissionMode: "default",
    });
    const f1 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      createTransport: () => makeTransport("default"),
    });
    try {
      await f1.driver.sendMessage(forkId, { text: "Fork Turn 1" });
      await f1.driver.updateSessionConfig(forkId, {
        permissionMode: "bypassPermissions",
      });
    } finally {
      f1.driver.dispose();
      await f1.driver.waitForIdlePersistence();
    }
    const f2 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      createTransport: () => makeTransport("default"),
    });
    try {
      // Fork still has no disk transcript -> `.podium-fork.json` (`default`) wins consistently.
      await f2.driver.sendMessage(forkId, { text: "Fork Retry Turn 1" });
      assert.strictEqual(f2.spawned[0].bypassPermissions, false);
      const done = new Promise<void>((r) =>
        f2.driver.setOnTurnFinished(() => r()),
      );
      f2.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      f2.driver.dispose();
      await f2.driver.waitForIdlePersistence();
    }

    const forkDownId = "12121212-1212-4121-8121-121212121225";
    await seedAgyForkSession(tmpDir, forkDownId, {
      cwd: workspaceDir,
      forkedFrom: "antigravity:parent-fork",
      safePermissionMode: "default",
    });
    const fd1 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      createTransport: () => makeTransport("default"),
    });
    try {
      await fd1.driver.updateSessionConfig(forkDownId, {
        permissionMode: "bypassPermissions",
      });
      await fd1.driver.sendMessage(forkDownId, { text: "Fork Bypass Turn 1" });
      assert.strictEqual(fd1.spawned[0].bypassPermissions, true);
      // Mid-turn downgrade before Turn 1 transcript is flushed to disk.
      await fd1.driver.updateSessionConfig(forkDownId, {
        permissionMode: "plan",
      });
      const done = new Promise<void>((r) =>
        fd1.driver.setOnTurnFinished(() => r()),
      );
      fd1.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      fd1.driver.dispose();
      await fd1.driver.waitForIdlePersistence();
    }
    // Restart BEFORE Turn 1 transcript reaches disk: persisted downgrade (`plan`)
    // must still override the broader `.podium-fork.json` (`bypassPermissions`)
    // in snapshot, spawn, and replay.
    const fdPreDisk = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      createTransport: () => makeTransport("default"),
    });
    try {
      const preDiskSnap = await fdPreDisk.driver.getSession(forkDownId);
      assert.strictEqual(preDiskSnap?.config?.permissionMode, "plan");
      await fdPreDisk.driver.sendMessage(forkDownId, {
        text: "Fork Pre-Disk Plan Retry",
      });
      assert.strictEqual(fdPreDisk.spawned[0].bypassPermissions, false);
      assert.ok(hasConfigRpc(fdPreDisk.transports[0], "mode", "plan"));
      const done = new Promise<void>((r) =>
        fdPreDisk.driver.setOnTurnFinished(() => r()),
      );
      fdPreDisk.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      fdPreDisk.driver.dispose();
      await fdPreDisk.driver.waitForIdlePersistence();
    }
    // Simulate Turn 1 transcript written on disk, then restart: must restore `plan`, never bypass.
    await seedAgyManagedSession(tmpDir, forkDownId);
    const fd2 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        { sessionId: forkDownId, cwd: workspaceDir, title: "Fork Downgraded" },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      const snap = await fd2.driver.getSession(forkDownId);
      assert.strictEqual(snap?.config?.permissionMode, "plan");
      await fd2.driver.sendMessage(forkDownId, { text: "Fork Turn 2 Plan" });
      assert.strictEqual(fd2.spawned[0].bypassPermissions, false);
      assert.ok(hasConfigRpc(fd2.transports[0], "mode", "plan"));
      const done = new Promise<void>((r) =>
        fd2.driver.setOnTurnFinished(() => r()),
      );
      fd2.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      fd2.driver.dispose();
      await fd2.driver.waitForIdlePersistence();
    }

    // 5f. Failed bypass upgrade after idle Plan release persists the restored
    //     Plan baseline so restarting does not fall back to CLI default mode.
    const planRollbackId = "12121212-1212-4121-8121-121212121226";
    await seedAgyManagedSession(tmpDir, planRollbackId);
    let prLoadCount = 0;
    const pr1 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 25,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        {
          sessionId: planRollbackId,
          cwd: workspaceDir,
          title: "Plan Rollback",
        },
      ],
      createTransport: () => {
        prLoadCount += 1;
        if (prLoadCount !== 2) {
          return makeTransport("default");
        }
        return new ScriptedAcpTransport({
          pid: 9160,
          config: {
            state: {
              model: "gemini-4-neon",
              thought_level: "high",
              mode: "default",
            },
            build: (s) =>
              agyConfigOptions(s, {
                includeNames: true,
                efforts: [
                  { value: "low", name: "Low" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "XHigh" },
                ],
              }),
          },
          onSend: (msg, t) => {
            if (msg.method !== "session/set_config_option") {
              return false;
            }
            const { configId, value } = msg.params as {
              configId?: string;
              value?: string;
            };
            if (configId === "thought_level" && value === "xhigh") {
              t.replyError(msg.id, -32602, "unsupported effort");
              return true;
            }
            return false;
          },
        });
      },
    });
    try {
      await pr1.driver.updateSessionConfig(planRollbackId, {
        permissionMode: "plan",
      });
      await pr1.driver.sendMessage(planRollbackId, { text: "Confirmed Plan" });
      const done1 = new Promise<void>((r) =>
        pr1.driver.setOnTurnFinished(() => r()),
      );
      pr1.transports[0].resolvePrompt("end_turn");
      await done1;
      // Wait for idle release so `idleConfigs` records the confirmed Plan baseline.
      await new Promise((r) => setTimeout(r, 80));
      await pr1.driver.updateSessionConfig(planRollbackId, {
        effort: "xhigh",
        permissionMode: "bypassPermissions",
      });
      await assert.rejects(
        pr1.driver.sendMessage(planRollbackId, {
          text: "Upgrade fails on effort",
        }),
        isControlError("unsupported"),
      );
    } finally {
      pr1.driver.dispose();
      await pr1.driver.waitForIdlePersistence();
    }
    const pr2 = makeAgyDriver(tmpDir, {
      idleTimeoutMs: 60_000,
      sessionConfigStore: new PodiumSessionConfigStore(edgeHome),
      fetchAcpSessionList: async () => [
        {
          sessionId: planRollbackId,
          cwd: workspaceDir,
          title: "Plan Rollback",
        },
      ],
      createTransport: () => makeTransport("default"),
    });
    try {
      const snap = await pr2.driver.getSession(planRollbackId);
      assert.strictEqual(snap?.config?.permissionMode, "plan");
      await pr2.driver.sendMessage(planRollbackId, {
        text: "After restart Plan stays intact",
      });
      assert.strictEqual(pr2.spawned[0].bypassPermissions, false);
      assert.ok(hasConfigRpc(pr2.transports[0], "mode", "plan"));
      const done = new Promise<void>((r) =>
        pr2.driver.setOnTurnFinished(() => r()),
      );
      pr2.transports[0].resolvePrompt("end_turn");
      await done;
    } finally {
      pr2.driver.dispose();
      await pr2.driver.waitForIdlePersistence();
    }
  });
});
