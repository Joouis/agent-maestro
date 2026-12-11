import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { ClaudeDriver } from "../../agents/drivers/claudeDriver";
import {
  ClaudeStreamClient,
  type ClaudeStreamClientOptions,
  type ClaudeStreamTransport,
} from "../../agents/drivers/claudeStreamClient";
import { AgentControlError, type SessionStreamEvent } from "../../agents/types";

class ScriptedClaudeTransport implements ClaudeStreamTransport {
  readonly pid?: number;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly initializePid?: number;
  private readonly deferInitialize: boolean;
  private pendingInitReqId?: string;
  private readonly onControlSend?: (
    req: Record<string, unknown>,
    reqId: string,
    transport: ScriptedClaudeTransport,
  ) => boolean;

  constructor(
    options: {
      pid?: number;
      initializePid?: number;
      deferInitialize?: boolean;
      onControlSend?: (
        req: Record<string, unknown>,
        reqId: string,
        transport: ScriptedClaudeTransport,
      ) => boolean;
    } = {},
  ) {
    this.pid = options.pid;
    this.initializePid = options.initializePid;
    this.deferInitialize = options.deferInitialize ?? false;
    this.onControlSend = options.onControlSend;
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);

    if (msg.type === "control_request") {
      const reqId = String(msg.request_id);
      const req = msg.request as Record<string, unknown>;
      if (this.onControlSend?.(req, reqId, this)) {
        return;
      }
      if (req.subtype === "initialize") {
        if (this.deferInitialize) {
          this.pendingInitReqId = reqId;
          return;
        }
        queueMicrotask(() => {
          if (!this.closed) {
            this.emit({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: reqId,
                response:
                  this.initializePid !== undefined
                    ? { pid: this.initializePid }
                    : {},
              },
            });
          }
        });
      } else if (req.subtype === "interrupt") {
        queueMicrotask(() => {
          if (!this.closed) {
            this.emit({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: reqId,
                response: {},
              },
            });
          }
        });
      }
    }
  }

  resolveDeferredInitialize(): void {
    if (!this.pendingInitReqId) {
      return;
    }
    const reqId = this.pendingInitReqId;
    this.pendingInitReqId = undefined;
    this.emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: reqId,
        response:
          this.initializePid !== undefined ? { pid: this.initializePid } : {},
      },
    });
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

  emitCanUseTool(
    requestId: string,
    payload: {
      tool_name: string;
      input: Record<string, unknown>;
      permission_suggestions?: Array<Record<string, unknown>>;
      decision_reason?: string;
    },
  ): void {
    this.emit({
      type: "control_request",
      request_id: requestId,
      request: {
        subtype: "can_use_tool",
        ...payload,
      },
    });
  }

  emitResult(
    options: {
      subtype?: string;
      is_error?: boolean;
      result?: string;
      session_id?: string;
    } = {},
  ): void {
    this.emit({
      type: "result",
      subtype: options.subtype ?? "success",
      is_error: options.is_error ?? false,
      ...(options.result !== undefined ? { result: options.result } : {}),
      ...(options.session_id ? { session_id: options.session_id } : {}),
    });
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

async function writeClaudeSession(
  claudeHome: string,
  sessionId: string,
  options: { cwd?: string; title?: string } = {},
): Promise<string> {
  const dir = path.join(claudeHome, "projects", "-workspace-demo");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const records = [
    {
      type: "user",
      uuid: "u1",
      sessionId,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      entrypoint: "cli",
      timestamp: "2026-12-10T03:00:00.000Z",
      message: {
        role: "user",
        content: options.title ?? "Initial prompt",
      },
    },
    {
      type: "assistant",
      uuid: "a1",
      sessionId,
      timestamp: "2026-12-10T03:00:02.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Ready to help." }],
      },
    },
    {
      type: "system",
      subtype: "turn_duration",
      sessionId,
      timestamp: "2026-12-10T03:00:03.000Z",
    },
  ];
  await fs.writeFile(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  return filePath;
}

async function writePidFile(
  claudeHome: string,
  pid: number,
  record: Record<string, unknown>,
): Promise<string> {
  const dir = path.join(claudeHome, "sessions");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${pid}.json`);
  await fs.writeFile(filePath, JSON.stringify(record), "utf8");
  return filePath;
}

suite("ClaudeDriver Interactive Control Test Suite", () => {
  let tmpDir: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-claude-ctrl-"));
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("viewing never spawns claude; per-session capabilities expose interruptTurn only in managed mode; missing cwd throws 503", async () => {
    const sessGood = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const sessMissingCwd = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    await writeClaudeSession(tmpDir, sessGood, {
      cwd: workspaceDir,
      title: "Valid workspace",
    });
    await writeClaudeSession(tmpDir, sessMissingCwd, {
      cwd: path.join(tmpDir, "nonexistent-dir"),
      title: "Deleted workspace",
    });

    const spawned: Array<{
      opts: ClaudeStreamClientOptions;
      transport: ScriptedClaudeTransport;
    }> = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          pid: 5000,
          initializePid: 5001,
        });
        spawned.push({ opts, transport });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      const list = await driver.listSessions(20);
      assert.strictEqual(list.length, 2);
      const goodBefore = list.find((s) => s.nativeId === sessGood)!;
      assert.strictEqual(goodBefore.controlMode, "discovered");
      assert.strictEqual(goodBefore.capabilities.sendMessage, true);
      assert.strictEqual(goodBefore.capabilities.steerTurn, false);
      assert.strictEqual(goodBefore.capabilities.interruptTurn, false);

      await driver.getEvents(sessGood, 0);
      assert.strictEqual(spawned.length, 0, "viewing must never spawn claude");

      // Missing cwd rejects with 503 runtime_unavailable without spawning
      await assert.rejects(
        driver.sendMessage(sessMissingCwd, { text: "Hi" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      assert.strictEqual(spawned.length, 0);

      // Sending on valid session spawns managed child and flips interruptTurn -> true
      const res = await driver.sendMessage(sessGood, { text: "Continue" });
      assert.deepStrictEqual(res, { action: "started" });
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].opts.cwd, workspaceDir);
      assert.strictEqual(spawned[0].opts.claudeHome, tmpDir);

      const goodManaged = await driver.getSession(sessGood);
      assert.strictEqual(goodManaged?.controlMode, "managed");
      assert.strictEqual(goodManaged?.status, "running");
      assert.strictEqual(goodManaged?.capabilities.interruptTurn, true);
      assert.strictEqual(goodManaged?.capabilities.steerTurn, false);
    } finally {
      driver.dispose();
    }
  });

  test("external live PID blocks control with 409 session_busy while stale PIDs and AM-owned real PIDs do not; retry recovers", async () => {
    const sessId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    const alivePids = new Set<number>([9100]);
    const extPidFile = await writePidFile(tmpDir, 9100, {
      pid: 9100,
      sessionId: sessId,
      cwd: workspaceDir,
      status: "idle",
      startedAt: Date.now() - 10_000,
    });
    // Also create a stale dead PID file that must be ignored
    await writePidFile(tmpDir, 9999, {
      pid: 9999,
      sessionId: sessId,
      cwd: workspaceDir,
      status: "busy",
      startedAt: Date.now() - 10_000,
    });

    let transportRef: ScriptedClaudeTransport | undefined;
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createStreamClient: (opts) => {
        // Wrapper child.pid is 8000 (like cmd.exe), real initialize pid is 8001
        transportRef = new ScriptedClaudeTransport({
          pid: 8000,
          initializePid: 8001,
        });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    try {
      const before = await driver.getSession(sessId);
      assert.strictEqual(before?.lockState, "busy");
      assert.strictEqual(before?.status, "idle");

      await assert.rejects(
        driver.sendMessage(sessId, { text: "Try while open elsewhere" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );

      // External window closes
      alivePids.delete(9100);
      await fs.rm(extPidFile, { force: true });

      const res = await driver.sendMessage(sessId, { text: "Retry now" });
      assert.deepStrictEqual(res, { action: "started" });

      // Simulate Claude writing sessions/8001.json using its real initialize PID (NOT wrapper 8000)
      alivePids.add(8001);
      await writePidFile(tmpDir, 8001, {
        pid: 8001,
        sessionId: sessId,
        cwd: workspaceDir,
        status: "busy",
        startedAt: Date.now(),
      });

      const managed = await driver.getSession(sessId);
      assert.strictEqual(managed?.controlMode, "managed");
      assert.notStrictEqual(
        managed?.lockState,
        "busy",
        "AM-owned real PID from initialize must not self-conflict",
      );

      transportRef?.emitResult({ subtype: "success" });
      const res2 = await driver.sendMessage(sessId, { text: "Second turn" });
      assert.deepStrictEqual(res2, { action: "started" });
    } finally {
      driver.dispose();
    }
  });

  test("rejects steer with 400 unsupported, rejects concurrent running turn with 409 turn_in_progress without lockState busy, and deduplicates concurrent spawn", async () => {
    const sessId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let spawnCount = 0;
    let transportRef: ScriptedClaudeTransport | undefined;

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        spawnCount++;
        transportRef = new ScriptedClaudeTransport({
          pid: 6000,
          initializePid: 6001,
          deferInitialize: true,
        });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    try {
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Steer me", mode: "steer" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(spawnCount, 0);

      // Fire two concurrent sendMessages while initialize is still pending
      const first = driver.sendMessage(sessId, { text: "First turn" });
      const second = driver.sendMessage(sessId, { text: "Second concurrent" });

      for (let i = 0; i < 20 && !transportRef; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(transportRef);
      transportRef.resolveDeferredInitialize();

      const results = await Promise.allSettled([first, second]);
      assert.strictEqual(spawnCount, 1, "must spawn only one child");

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      const rejErr = (rejected[0] as PromiseRejectedResult).reason;
      assert.ok(
        rejErr instanceof AgentControlError &&
          rejErr.code === "turn_in_progress",
      );

      // Session must remain unlocked (NOT lockState: "busy") so Stop stays usable
      const session = await driver.getSession(sessId);
      assert.strictEqual(session?.status, "running");
      assert.notStrictEqual(session?.lockState, "busy");
    } finally {
      driver.dispose();
    }
  });

  test("can_use_tool filters permission_suggestions strictly to destination=session and maps Bash vs Edit approval cards", async () => {
    const sessId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let transportRef: ScriptedClaudeTransport | undefined;
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({ pid: 6100 });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "Run command and edit file" });
      assert.ok(transportRef);

      // 1. Bash request with mixed destination suggestions (session + userSettings + projectSettings)
      transportRef.emitCanUseTool("req-bash-1", {
        tool_name: "Bash",
        input: { command: "rm -rf dist" },
        decision_reason: "Needs shell permission",
        permission_suggestions: [
          { type: "addRules", destination: "userSettings", rules: [] },
          {
            type: "addRules",
            destination: "session",
            rules: [{ tool: "Bash" }],
          },
          { type: "addRules", destination: "projectSettings", rules: [] },
        ],
      });

      const pending1 = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending1.length, 1);
      assert.strictEqual(pending1[0].kind, "command_approval");
      assert.strictEqual(pending1[0].command, "rm -rf dist");
      assert.deepStrictEqual(pending1[0].actions, [
        "accept",
        "accept_session",
        "decline",
        "cancel",
      ]);

      await driver.respondInteraction(sessId, pending1[0].requestId, {
        kind: "approval",
        decision: "accept_session",
      });

      const resp1 = transportRef.sent[transportRef.sent.length - 1] as {
        response: {
          response: {
            behavior: string;
            updatedPermissions?: Array<{ destination?: string }>;
          };
        };
      };
      assert.strictEqual(resp1.response.response.behavior, "allow");
      assert.deepStrictEqual(resp1.response.response.updatedPermissions, [
        { type: "addRules", destination: "session", rules: [{ tool: "Bash" }] },
      ]);

      // 2. Edit request with ONLY userSettings suggestions -> accept_session omitted & rejected
      transportRef.emitCanUseTool("req-edit-2", {
        tool_name: "Edit",
        input: {
          file_path: "/workspace/demo/src/app.ts",
          old_string: "a",
          new_string: "b",
        },
        permission_suggestions: [
          { type: "addRules", destination: "userSettings", rules: [] },
        ],
      });

      const pending2 = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending2.length, 1);
      assert.strictEqual(pending2[0].kind, "file_change_approval");
      assert.deepStrictEqual(pending2[0].actions, [
        "accept",
        "decline",
        "cancel",
      ]);

      await assert.rejects(
        driver.respondInteraction(sessId, pending2[0].requestId, {
          kind: "approval",
          decision: "accept_session",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Decline sends deny with interrupt: false
      await driver.respondInteraction(sessId, pending2[0].requestId, {
        kind: "approval",
        decision: "decline",
      });
      const resp2 = transportRef.sent[transportRef.sent.length - 1] as {
        response: { response: { behavior: string; interrupt: boolean } };
      };
      assert.strictEqual(resp2.response.response.behavior, "deny");
      assert.strictEqual(resp2.response.response.interrupt, false);
    } finally {
      driver.dispose();
    }
  });

  test("AskUserQuestion handles single-select, multi-select comma join, and cancel reply", async () => {
    const sessId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let transportRef: ScriptedClaudeTransport | undefined;
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({ pid: 6200 });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "Ask me questions" });
      assert.ok(transportRef);

      transportRef.emitCanUseTool("req-ask-1", {
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            {
              header: "Format",
              question: "Which output format?",
              multiSelect: false,
              options: [
                { label: "JSON", description: "Machine readable" },
                { label: "Markdown", description: "Human readable" },
              ],
            },
            {
              header: "Features",
              question: "Which features should we enable?",
              multiSelect: true,
              options: [
                { label: "Auth" },
                { label: "Cache" },
                { label: "Metrics" },
              ],
            },
          ],
        },
      });

      const sessionWaiting = await driver.getSession(sessId);
      assert.strictEqual(sessionWaiting?.status, "waiting_question");

      const pending = driver.getPendingInteractions(sessId);
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0].kind, "user_input");
      assert.deepStrictEqual(pending[0].actions, ["cancel"]);
      assert.strictEqual(pending[0].questions?.length, 2);
      assert.strictEqual(pending[0].questions?.[0].id, "0");
      assert.strictEqual(pending[0].questions?.[0].allowCustomAnswer, true);
      assert.strictEqual(pending[0].questions?.[1].id, "1");
      assert.strictEqual(pending[0].questions?.[1].multiSelect, true);

      await driver.respondInteraction(sessId, pending[0].requestId, {
        kind: "user_input",
        answers: {
          "0": ["JSON"],
          "1": ["Auth", "Metrics"],
        },
      });

      const answerMsg = transportRef.sent[transportRef.sent.length - 1] as {
        response: {
          response: {
            behavior: string;
            updatedInput: { answers: Record<string, string> };
          };
        };
      };
      assert.strictEqual(answerMsg.response.response.behavior, "allow");
      assert.deepStrictEqual(answerMsg.response.response.updatedInput.answers, {
        "Which output format?": "JSON",
        "Which features should we enable?": "Auth, Metrics",
      });

      // Second AskUserQuestion cancelled via { kind: "cancel" }
      transportRef.emitCanUseTool("req-ask-2", {
        tool_name: "AskUserQuestion",
        input: {
          questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
        },
      });
      const pending2 = driver.getPendingInteractions(sessId);
      await driver.respondInteraction(sessId, pending2[0].requestId, {
        kind: "cancel",
      });

      const cancelMsg = transportRef.sent[transportRef.sent.length - 1] as {
        response: { response: { behavior: string; interrupt: boolean } };
      };
      assert.strictEqual(cancelMsg.response.response.behavior, "deny");
      assert.strictEqual(cancelMsg.response.response.interrupt, true);
    } finally {
      driver.dispose();
    }
  });

  test("unified interruptTurn works during running and waiting_question, maps error_during_execution to idle, and throws turn_not_running when idle", async () => {
    const sessId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let transportRef: ScriptedClaudeTransport | undefined;
    const streamEvents: SessionStreamEvent[] = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({ pid: 6300 });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    driver.startWatching(
      () => undefined,
      (id, ev) => {
        if (id === sessId) {
          streamEvents.push(ev);
        }
      },
    );

    try {
      // Idle discovered session throws turn_not_running
      await assert.rejects(
        driver.interruptTurn(sessId),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_not_running",
      );

      // 1. Running turn -> interrupt sends control_request { subtype: "interrupt" }
      await driver.sendMessage(sessId, { text: "Sleep 20" });
      assert.ok(transportRef);
      await driver.interruptTurn(sessId);

      assert.ok(
        transportRef.sent.some(
          (m) =>
            m.type === "control_request" &&
            (m.request as Record<string, unknown>)?.subtype === "interrupt",
        ),
        "expected interrupt control_request while running",
      );

      // Claude responds with result: error_during_execution -> mapped to idle (not error)
      transportRef.emitResult({
        subtype: "error_during_execution",
        is_error: true,
      });
      const afterInterrupt = await driver.getSession(sessId);
      assert.strictEqual(afterInterrupt?.status, "idle");

      // Idle managed session throws turn_not_running
      await assert.rejects(
        driver.interruptTurn(sessId),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_not_running",
      );

      // 2. Waiting on question -> interrupt denies pending can_use_tool with interrupt: true (no separate interrupt RPC)
      await driver.sendMessage(sessId, { text: "Ask and interrupt" });
      const interruptCallsBefore = transportRef.sent.filter(
        (m) =>
          m.type === "control_request" &&
          (m.request as Record<string, unknown>)?.subtype === "interrupt",
      ).length;

      transportRef.emitCanUseTool("req-q-int", {
        tool_name: "AskUserQuestion",
        input: { questions: [{ question: "Pick one", options: [] }] },
      });
      assert.strictEqual(
        (await driver.getSession(sessId))?.status,
        "waiting_question",
      );

      await driver.interruptTurn(sessId);

      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.outcome === "cancelled",
        ),
      );
      const interruptCallsAfter = transportRef.sent.filter(
        (m) =>
          m.type === "control_request" &&
          (m.request as Record<string, unknown>)?.subtype === "interrupt",
      ).length;
      assert.strictEqual(
        interruptCallsAfter,
        interruptCallsBefore,
        "unified Stop during waiting_* should deny pending can_use_tool instead of sending separate interrupt RPC",
      );

      const lastSent = transportRef.sent[transportRef.sent.length - 1] as {
        response: { response: { behavior: string; interrupt: boolean } };
      };
      assert.strictEqual(lastSent.response.response.behavior, "deny");
      assert.strictEqual(lastSent.response.response.interrupt, true);

      transportRef.emitResult({
        subtype: "error_during_execution",
        is_error: true,
      });
      assert.strictEqual((await driver.getSession(sessId))?.status, "idle");
    } finally {
      driver.dispose();
    }
  });

  test("pending interactions survive JSONL reset, expire on unexpected child crash, and idle timeout releases managed child", async () => {
    const sessId = "12121212-1212-4121-8121-121212121212";
    const filePath = await writeClaudeSession(tmpDir, sessId, {
      cwd: workspaceDir,
    });

    let transportRef: ScriptedClaudeTransport | undefined;
    const streamEvents: SessionStreamEvent[] = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 60,
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({ pid: 6400 });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    driver.startWatching(
      () => undefined,
      (id, ev) => {
        if (id === sessId) {
          streamEvents.push(ev);
        }
      },
    );

    try {
      await driver.getEvents(sessId, 0);
      await driver.sendMessage(sessId, { text: "Wait for approval" });
      assert.ok(transportRef);

      transportRef.emitCanUseTool("req-persist-1", {
        tool_name: "Bash",
        input: { command: "echo hi" },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);

      // Truncate JSONL file and trigger stream activity so active tail sees truncation reset
      await fs.writeFile(
        filePath,
        `${JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: sessId,
          cwd: workspaceDir,
          timestamp: "2026-12-10T03:00:00.000Z",
          message: { role: "user", content: "Truncated" },
        })}\n`,
        "utf8",
      );
      transportRef.emit({ type: "assistant", message: { content: [] } });
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(
        streamEvents.some((e) => e.kind === "reset"),
        "truncation should emit reset",
      );
      assert.strictEqual(
        driver.getPendingInteractions(sessId).length,
        1,
        "pending interactions must survive JSONL reset",
      );

      // Child crash expires pending interactions
      transportRef.simulateCrash("SIGKILL");
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.outcome === "expired",
        ),
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.controlMode,
        "discovered",
      );

      // Next turn completes and releases child after managedIdleTimeoutMs
      await driver.sendMessage(sessId, { text: "Quick turn" });
      const secondTransport = transportRef!;
      secondTransport.emitResult({ subtype: "success" });

      const deadline = Date.now() + 1000;
      while (!secondTransport.closed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(
        secondTransport.closed,
        true,
        "managed child should be released after idle timeout",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.controlMode,
        "discovered",
      );
    } finally {
      driver.dispose();
    }
  });

  test("cross-OS mount disables control and foreign pidDomain marks session busy; dispose() mid-connect closes child cleanly", async () => {
    const sessId = "34343434-3434-4343-8343-343434343434";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    // 1. Cross-OS mount test (simulate Linux reading /mnt/c/... via driver platform + getClaudeHome)
    const crossOsDriver = new ClaudeDriver({
      getClaudeHome: () => "/mnt/c/Users/dev/.claude",
      platform: "linux",
      checkCliAvailable: async () => true,
      getCliVersion: async () => "2.1.333",
    });
    const probeInfo = await crossOsDriver.probe();
    assert.strictEqual(probeInfo.cliAvailable, true);
    assert.strictEqual(probeInfo.cliVersion, "2.1.333");
    assert.strictEqual(probeInfo.capabilities.sendMessage, false);
    assert.ok(probeInfo.warnings.some((w) => w.includes("cross-OS mount")));
    crossOsDriver.dispose();

    // Uninstalled Claude (no CLI, no dir) must emit no noisy warnings, even on cross-OS path.
    const uninstalledClaude = new ClaudeDriver({
      getClaudeHome: () => path.join(tmpDir, "missing-claude-home"),
      platform: "linux",
      checkCliAvailable: async () => false,
    });
    const uninstalledInfo = await uninstalledClaude.probe();
    assert.strictEqual(uninstalledInfo.installed, false);
    assert.strictEqual(uninstalledInfo.cliAvailable, false);
    assert.strictEqual(uninstalledInfo.cliVersion, undefined);
    assert.deepStrictEqual(uninstalledInfo.warnings, []);
    uninstalledClaude.dispose();

    // Regular file at projectsRoot must report storageReadable: false with warning.
    const fileClaudeHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-claude-file-"),
    );
    try {
      await fs.writeFile(path.join(fileClaudeHome, "projects"), "not-a-dir");
      const fileClaude = new ClaudeDriver({
        getClaudeHome: () => fileClaudeHome,
        platform: "linux",
        checkCliAvailable: async () => true,
      });
      try {
        const fileInfo = await fileClaude.probe();
        assert.strictEqual(fileInfo.storageReadable, false);
        assert.ok(fileInfo.warnings.some((w) => w.includes("not a directory")));
      } finally {
        fileClaude.dispose();
      }
    } finally {
      await fs.rm(fileClaudeHome, { recursive: true, force: true });
    }

    // Overflow boundary: 50 valid Claude sessions + 1 zero-byte stub -> exact 50 (not capped);
    // adding a 51st valid session -> 50 with sessionCountCapped: true.
    const capClaudeHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-claude-cap-"),
    );
    try {
      const projDir = path.join(capClaudeHome, "projects", "demo");
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(
        path.join(projDir, "00000000-0000-4000-8000-000000000000.jsonl"),
        "",
      );
      for (let i = 1; i <= 50; i++) {
        const pad = String(i).padStart(2, "0");
        const id = `10000000-0000-4000-8000-0000000000${pad}`;
        await fs.writeFile(
          path.join(projDir, `${id}.jsonl`),
          `${JSON.stringify({
            type: "user",
            uuid: `u-${i}`,
            timestamp: "2026-12-10T01:00:00.000Z",
            cwd: "/repo",
            message: { role: "user", content: `Prompt ${i}` },
          })}\n`,
        );
      }
      const capClaude = new ClaudeDriver({
        getClaudeHome: () => capClaudeHome,
        platform: "linux",
        checkCliAvailable: async () => true,
      });
      try {
        const fiftyInfo = await capClaude.probe();
        assert.strictEqual(fiftyInfo.sessionCount, 50);
        assert.strictEqual(fiftyInfo.sessionCountCapped, undefined);

        const id51 = "10000000-0000-4000-8000-000000000051";
        await fs.writeFile(
          path.join(projDir, `${id51}.jsonl`),
          `${JSON.stringify({
            type: "user",
            uuid: "u-51",
            timestamp: "2026-12-10T02:00:00.000Z",
            cwd: "/repo",
            message: { role: "user", content: "Prompt 51" },
          })}\n`,
        );
        const cappedInfo = await capClaude.probe();
        assert.strictEqual(cappedInfo.sessionCount, 50);
        assert.strictEqual(cappedInfo.sessionCountCapped, true);
      } finally {
        capClaude.dispose();
      }
    } finally {
      await fs.rm(capClaudeHome, { recursive: true, force: true });
    }

    // Claude installed via readable storage only (CLI missing) emits CLI warning, not "directory not found".
    const watchOnlyClaude = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      platform: "linux",
      checkCliAvailable: async () => false,
    });
    const watchOnlyInfo = await watchOnlyClaude.probe();
    assert.strictEqual(watchOnlyInfo.installed, true);
    assert.strictEqual(watchOnlyInfo.cliAvailable, false);
    assert.strictEqual(watchOnlyInfo.storageReadable, true);
    assert.ok(
      watchOnlyInfo.warnings.some((w) => w.includes("Claude CLI not found")),
    );
    assert.ok(
      !watchOnlyInfo.warnings.some((w) => w.includes("directory not found")),
    );
    watchOnlyClaude.dispose();

    // 2. Foreign pidDomain in sessions/*.json marks session busy even if isPidAlive returns false
    await writePidFile(tmpDir, 7777, {
      pid: 7777,
      sessionId: sessId,
      cwd: workspaceDir,
      status: "busy",
      pidDomain: "win32:host:pid:7777",
      startedAt: Date.now(),
    });
    const foreignDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      platform: "linux",
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
    });
    const foreignSession = await foreignDriver.getSession(sessId);
    assert.strictEqual(foreignSession?.lockState, "busy");
    assert.strictEqual(foreignSession?.status, "idle");
    foreignDriver.dispose();

    // Clean up foreign PID file for dispose-race check
    await fs.rm(path.join(tmpDir, "sessions", "7777.json"), { force: true });

    // 3. dispose() while initialize is in flight closes child IMMEDIATELY (before initialize resolves)
    let inflightTransport: ScriptedClaudeTransport | undefined;
    const raceDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        inflightTransport = new ScriptedClaudeTransport({
          pid: 6500,
          deferInitialize: true,
        });
        return new ClaudeStreamClient({
          ...opts,
          transport: inflightTransport,
        });
      },
    });

    const sendPromise = raceDriver.sendMessage(sessId, { text: "Race" });
    for (let i = 0; i < 20 && !inflightTransport; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(inflightTransport);
    raceDriver.dispose();
    // Must already be closed without waiting for initialize to resolve.
    assert.strictEqual(inflightTransport.closed, true);

    await assert.rejects(
      sendPromise,
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "runtime_unavailable",
    );
  });

  test("dispose() emits expired for pending interactions, external PID started after AM spawn is detected when initialize reports PID, unknown question ID is rejected, and crash during running sets error status", async () => {
    const sessId = "56565656-5656-4565-8565-565656565656";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    const alivePids = new Set<number>();
    let transportRef: ScriptedClaudeTransport | undefined;
    const streamEvents: SessionStreamEvent[] = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({
          pid: 7000,
          initializePid: 7001,
        });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    driver.startWatching(
      () => undefined,
      (id, ev) => {
        if (id === sessId) {
          streamEvents.push(ev);
        }
      },
    );

    // 1. probe() aligns with discovered capabilities (approveInteraction: false)
    const probe = await driver.probe();
    assert.strictEqual(probe.capabilities.approveInteraction, false);

    await driver.sendMessage(sessId, { text: "Start turn" });
    assert.ok(transportRef);

    // 2. An external process spawned AFTER AM (different PID 7999) is NOT hidden by spawn-window fallback
    //    because initialize reported real PID 7001.
    alivePids.add(7999);
    await writePidFile(tmpDir, 7999, {
      pid: 7999,
      sessionId: sessId,
      cwd: workspaceDir,
      status: "busy",
      startedAt: Date.now() + 500,
    });
    const owners = await (
      driver as unknown as {
        scanExternalSessionOwners: () => Promise<Map<string, unknown>>;
      }
    ).scanExternalSessionOwners();
    assert.ok(
      owners.has(sessId),
      "external PID opened after AM spawn must be detected when initialize reported real PID",
    );
    alivePids.delete(7999);
    await fs.rm(path.join(tmpDir, "sessions", "7999.json"), { force: true });

    // 3. Unknown question ID in AskUserQuestion reply is rejected with 400 unsupported
    transportRef.emitCanUseTool("req-unk-q", {
      tool_name: "AskUserQuestion",
      input: {
        questions: [{ question: "Valid?", options: [{ label: "Yes" }] }],
      },
    });
    const pending = driver.getPendingInteractions(sessId);
    assert.strictEqual(pending.length, 1);
    await assert.rejects(
      driver.respondInteraction(sessId, pending[0].requestId, {
        kind: "user_input",
        answers: { bogus_id: ["Yes"] },
      }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "unsupported",
    );

    // 4. Crash while running transitions discovered session to error status until next send
    const crashTransport = transportRef;
    crashTransport.simulateCrash("SIGABRT");
    const afterCrash = await driver.getSession(sessId);
    assert.strictEqual(afterCrash?.status, "error");

    // 5. Next send clears error status; dispose() while a new pending interaction exists emits `expired`
    await driver.sendMessage(sessId, { text: "Recover after crash" });
    assert.ok(transportRef && transportRef !== crashTransport);
    transportRef.emitCanUseTool("req-disp-1", {
      tool_name: "Bash",
      input: { command: "ls" },
    });
    const dispPending = driver.getPendingInteractions(sessId);
    assert.strictEqual(dispPending.length, 1);

    driver.dispose();
    assert.ok(
      streamEvents.some(
        (e) =>
          e.kind === "interaction_resolved" &&
          e.resolution.requestId === dispPending[0].requestId &&
          e.resolution.outcome === "expired",
      ),
      "dispose() must emit expired for pending interactions",
    );
  });

  test("re-checks external owner when reusing idle runtime, clears busy lock cleanly across fallback polls, handles control_cancel_request, and resets interruptRequested on failed interrupt", async () => {
    const sessId = "67676767-6767-4676-8676-676767676767";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    const alivePids = new Set<number>();
    let rejectNextInterrupt = false;
    let transportRef: ScriptedClaudeTransport | undefined;
    const deltas: Array<{ status?: string; lockState?: string }> = [];
    const streamEvents: SessionStreamEvent[] = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      fallbackPollMs: 40,
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({
          pid: 7100,
          initializePid: 7101,
          onControlSend: (req, reqId, t) => {
            if (req.subtype === "interrupt" && rejectNextInterrupt) {
              rejectNextInterrupt = false;
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "error",
                    request_id: reqId,
                    error: "interrupt failed",
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    driver.startWatching(
      (delta) => {
        if (delta.session?.nativeId === sessId) {
          deltas.push({
            status: delta.session.status,
            lockState: delta.session.lockState,
          });
        }
      },
      (id, ev) => {
        if (id === sessId) {
          streamEvents.push(ev);
        }
      },
    );

    try {
      // 1. Complete one turn so managed runtime sits idle in the 60s window
      await driver.sendMessage(sessId, { text: "Turn 1" });
      assert.ok(transportRef);
      const firstTransport = transportRef;

      // Also test control_cancel_request removing a withdrawn permission card
      firstTransport.emitCanUseTool("req-withdraw", {
        tool_name: "Bash",
        input: { command: "echo hi" },
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 1);
      firstTransport.emit({
        type: "control_cancel_request",
        request_id: "req-withdraw",
      });
      assert.strictEqual(driver.getPendingInteractions(sessId).length, 0);
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "interaction_resolved" &&
            e.resolution.outcome === "cancelled",
        ),
      );

      // Failed sendInterrupt resets interruptRequested so a later crash still records error
      rejectNextInterrupt = true;
      await assert.rejects(
        driver.interruptTurn(sessId),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      firstTransport.emitResult({ subtype: "success" });

      // 2. External Claude window opens during the 60s idle window -> next sendMessage
      //    must tear down AM's idle child and reject with 409 session_busy
      alivePids.add(8888);
      const extPidFile = await writePidFile(tmpDir, 8888, {
        pid: 8888,
        sessionId: sessId,
        cwd: workspaceDir,
        status: "idle",
        startedAt: Date.now() + 1000,
      });

      await assert.rejects(
        driver.sendMessage(sessId, { text: "Should collide" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        firstTransport.closed,
        true,
        "idle managed child must be closed when external writer takes over",
      );

      // Wait for fallback poll to observe lockState: "busy"
      let deadline = Date.now() + 1500;
      while (
        !deltas.some((d) => d.lockState === "busy") &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        deltas.some((d) => d.lockState === "busy"),
        "fallback poll should emit busy lockState",
      );

      // 3. External Claude window exits -> fallback poll must clear busy lock cleanly
      //    even though the JSONL file's mtime/size did not change!
      deltas.length = 0;
      alivePids.delete(8888);
      await fs.rm(extPidFile, { force: true });

      deadline = Date.now() + 1500;
      while (
        !deltas.some((d) => d.lockState === undefined) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const unlocked = await driver.getSession(sessId);
      assert.strictEqual(
        unlocked?.lockState,
        undefined,
        "busy lock must clear after external owner exits without JSONL changes",
      );
      assert.strictEqual(unlocked?.capabilities.sendMessage, true);
    } finally {
      driver.dispose();
    }
  });
});
