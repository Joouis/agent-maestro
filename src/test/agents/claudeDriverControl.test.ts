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
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { serializeCwdIdentity } from "../../agents/drivers/pathSafety";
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

  test("restores managed settings after idle when Claude has not used the new selection yet", async () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const file = await writeClaudeSession(tmpDir, id, { cwd: workspaceDir });
    // The last message straddles the 64 KiB metadata window on cold resume.
    await fs.appendFile(
      file,
      JSON.stringify({
        type: "assistant",
        uuid: "large",
        sessionId: id,
        message: {
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text: "x".repeat(70_000) }],
        },
      }) + "\n",
    );
    let externalOwner = false;
    const spawned: Array<{
      opts: ClaudeStreamClientOptions;
      transport: ScriptedClaudeTransport;
    }> = [];
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 8989 && externalOwner,
      managedIdleTimeoutMs: 40,
      createStreamClient: (opts) => {
        if (spawned.length === 1) {
          externalOwner = true;
        }
        const transport = new ScriptedClaudeTransport({
          onControlSend(req, request_id, t) {
            if (req.subtype === "initialize") {
              return false;
            }
            if (req.model === "unavailable-model") {
              queueMicrotask(() =>
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "error",
                    request_id,
                    error: "Model unavailable",
                  },
                }),
              );
              return true;
            }
            queueMicrotask(() =>
              t.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id,
                  response: { model: req.model, mode: req.mode },
                },
              }),
            );
            return true;
          },
        });
        spawned.push({ opts, transport });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });
    try {
      await driver.sendMessage(id, { text: "first" });
      spawned[0].transport.emitResult();
      const config = {
        model: "claude-opus-5-5",
        effort: "high",
        permissionMode: "plan",
      };
      await driver.updateSessionConfig(id, config);
      const waitForRelease = async (transport: ScriptedClaudeTransport) => {
        for (let i = 0; i < 100 && !transport.closed; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(transport.closed);
      };
      await waitForRelease(spawned[0].transport);
      driver.stopWatching();
      // Claude writes accounting records as the child shuts down.
      await fs.appendFile(
        file,
        JSON.stringify({ type: "cost-state", sessionId: id }) + "\n",
      );
      assert.deepStrictEqual((await driver.getSession(id))?.config, config);
      // A new selection made after idle must also survive a failed ownership check.
      await driver.updateSessionConfig(id, { effort: "low" });
      await writePidFile(tmpDir, 8989, {
        pid: 8989,
        sessionId: id,
        cwd: workspaceDir,
        status: "idle",
      });
      await assert.rejects(
        driver.sendMessage(id, { text: "owner changed" }),
        (e: unknown) =>
          e instanceof AgentControlError && e.code === "session_busy",
      );
      assert.ok(!spawned[1].transport.sent.some((m) => m.type === "user"));
      assert.strictEqual(spawned[1].opts.initialEffort, "low");
      externalOwner = false;
      await driver.sendMessage(id, { text: "continue" });
      assert.strictEqual(spawned[2].opts.initialModel, config.model);
      assert.strictEqual(spawned[2].opts.initialEffort, "low");
      assert.strictEqual(
        spawned[2].opts.initialPermissionMode,
        config.permissionMode,
      );
      spawned[2].transport.emitResult();
      await driver.updateSessionConfig(id, config);
      await fs.appendFile(
        file,
        JSON.stringify({
          type: "assistant",
          uuid: "external",
          sessionId: id,
          message: {
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: "External turn" }],
          },
        }) + "\n",
      );
      assert.strictEqual((await driver.getSession(id))?.controlMode, "managed");
      await assert.rejects(
        driver.updateSessionConfig(id, { model: "unavailable-model" }),
        /Model unavailable/,
      );
      await waitForRelease(spawned[2].transport);
      assert.strictEqual(
        (await driver.getSession(id))?.config?.model,
        "claude-sonnet-5-5",
      );
    } finally {
      driver.dispose();
    }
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

  async function managedSession() {
    const id = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    const file = await writeClaudeSession(tmpDir, id, { cwd: workspaceDir });
    const transport = new ScriptedClaudeTransport({ pid: 6300 });
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) =>
        new ClaudeStreamClient({ ...opts, transport }),
    });
    return { id, file, driver, transport };
  }

  test("rebuilds a managed Claude transcript under a new generation after disconnect", async () => {
    const { id, file, driver } = await managedSession();
    try {
      const cursor = (await driver.getEvents(id)).at(-1)!.seq;
      await driver.sendMessage(id, { text: "work" });
      const previous = driver.getTurnJournal(id)!;
      assert.equal(driver["runtimes"].get(id)?.journal, previous);
      driver.stopWatching();
      const replacement = Array.from({ length: cursor + 2 }, (_, i) => ({
        type: "user",
        uuid: "new-" + i,
        sessionId: id,
        message: { role: "user", content: "New prompt " + i },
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
      assert.equal(driver["runtimes"].get(id)?.journal, current);
    } finally {
      driver.dispose();
    }
  });

  test("Claude leaves a cancellation unassigned after an unread identical prompt", async () => {
    const { id, file, driver, transport } = await managedSession();
    const write = (uuid: string) =>
      fs.appendFile(
        file,
        JSON.stringify({
          type: "user",
          uuid,
          sessionId: id,
          message: { role: "user", content: "same" },
        }) + "\n",
      );
    try {
      await driver.getEvents(id);
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      await write("A");
      reader.readNewLines = async () => {
        throw new Error("EACCES");
      };
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      assert.equal(driver["runtimes"].get(id)?.journal, undefined);
      transport.emitResult();
      await new Promise<void>((resolve) => setImmediate(resolve));
      reader.readNewLines = read;
      const beforeC = await driver.getEvents(id);
      assert.ok(beforeC.some((e) => e.type === "user_message" && e.id === "A"));
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      assert.ok(driver["runtimes"].get(id)?.journal);
      await write("B");
      await driver.interruptTurn(id);
      transport.emit({
        type: "result",
        is_error: true,
        subtype: "error_during_execution",
        terminal_reason: "aborted_streaming",
        result: "Cancelled",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await driver.getEvents(id);
      const before = driver.getTurnJournal(id)?.snapshot();
      await write("C");
      await driver.getEvents(id);
      assert.deepStrictEqual(
        [before, driver.getTurnJournal(id)?.snapshot()],
        [[], []],
      );
    } finally {
      driver.dispose();
    }
  });
  test("an untracked retry cannot inherit a missing Claude prompt's outcome", async () => {
    const { id, file, driver, transport } = await managedSession();
    try {
      await driver.sendMessage(id, { text: "same" });
      assert.ok(driver["runtimes"].get(id)?.journal);
      transport.emitResult({ is_error: true, result: "old failure" });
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
      assert.equal(driver["runtimes"].get(id)?.journal, undefined);
      await fs.appendFile(
        file,
        JSON.stringify({
          type: "user",
          uuid: "retry",
          sessionId: id,
          message: { role: "user", content: "same" },
        }) + "\n",
      );
      reader.readNewLines = read;
      await driver.getEvents(id);
      assert.deepEqual(driver.getTurnJournal(id)!.snapshot(), []);
    } finally {
      driver.dispose();
    }
  });

  test("an unread Claude prompt cannot inherit a later failure when refresh silently fails", async () => {
    const { id, file, driver, transport } = await managedSession();
    try {
      await driver.getEvents(id);
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      await fs.appendFile(
        file,
        JSON.stringify({
          type: "user",
          uuid: "old",
          sessionId: id,
          message: { role: "user", content: "same" },
        }) + "\n",
      );
      reader.readNewLines = async () => {
        throw new Error("EACCES");
      };
      assert.equal(
        (await driver.sendMessage(id, { text: "same" })).action,
        "started",
      );
      transport.emitResult({ is_error: true, result: "failed" });
      reader.readNewLines = read;
      await driver.getEvents(id);
      assert.deepEqual(driver.getTurnJournal(id)?.snapshot(), []);
      assert.equal(driver["runtimes"].get(id)?.journal, undefined);
      await driver.sendMessage(id, { text: "recovered" });
      assert.ok(driver["runtimes"].get(id)?.journal);
      transport.emitResult();
    } finally {
      driver.dispose();
    }
  });

  test("distinguishes Claude streaming cancellation from a concurrent model failure after Stop", async () => {
    const id = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    const file = await writeClaudeSession(tmpDir, id, { cwd: workspaceDir });
    const transport = new ScriptedClaudeTransport({ pid: 6300 });
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) =>
        new ClaudeStreamClient({ ...opts, transport }),
    });
    driver.startWatching(
      () => {},
      () => {},
    );
    try {
      await driver.getEvents(id);
      for (const [prompt, reason, outcome] of [
        ["stream", "aborted_streaming", "interrupted"],
        ["cancel", undefined, "interrupted"],
        ["failure", "error", "failed"],
      ] as const) {
        await driver.sendMessage(id, { text: prompt });
        await fs.appendFile(
          file,
          JSON.stringify({
            type: "user",
            uuid: prompt,
            sessionId: id,
            message: { role: "user", content: prompt },
          }) + "\n",
        );
        await driver.interruptTurn(id);
        transport.emit({
          type: "result",
          is_error: true,
          subtype: "error_during_execution",
          terminal_reason: reason,
          result: reason === "error" ? "Model unavailable" : "Cancelled",
        });
        await driver.getEvents(id);
        const fact = driver
          .getTurnJournal(id)
          ?.snapshot()
          .find((item) => item.opener.id === prompt);
        assert.equal(fact?.completion.outcome, outcome);
        if (outcome === "failed") {
          assert.equal(fact?.reason, "Model unavailable");
        }
      }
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

      // 2. Waiting on question -> interrupt denies pending can_use_tool with interrupt: true
      //    and sends a best-effort `interrupt` (`cancel_queued: true`) so any message queued behind a background task is also cancelled.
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
      const interruptRequestsAfter = transportRef.sent.filter(
        (m) =>
          m.type === "control_request" &&
          (m.request as Record<string, unknown>)?.subtype === "interrupt",
      );
      assert.strictEqual(
        interruptRequestsAfter.length,
        interruptCallsBefore + 1,
        "unified Stop during waiting_* should also issue follow-up cancel_queued interrupt",
      );
      assert.strictEqual(
        (
          interruptRequestsAfter[interruptRequestsAfter.length - 1]
            .request as Record<string, unknown>
        )?.cancel_queued,
        true,
      );

      const denySent = transportRef.sent.find(
        (m) =>
          m.type === "control_response" &&
          (m.response as Record<string, unknown>)?.request_id === "req-q-int",
      ) as {
        response: { response: { behavior: string; interrupt: boolean } };
      };
      assert.ok(denySent);
      assert.strictEqual(denySent.response.response.behavior, "deny");
      assert.strictEqual(denySent.response.response.interrupt, true);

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

  test("renameSession appends native custom-title record (handling missing trailing newline) and enforces busy/running/cross-OS guards", async () => {
    const sessId = "78787878-7878-4787-8787-787878787878";
    const filePath = await writeClaudeSession(tmpDir, sessId, {
      cwd: workspaceDir,
    });
    // Strip trailing newline to verify we prepend `\n` before appending custom-title.
    const initialRaw = (await fs.readFile(filePath, "utf8")).replace(
      /\n+$/,
      "",
    );
    await fs.writeFile(filePath, initialRaw, "utf8");

    const alivePids = new Set<number>();
    let transportRef: ScriptedClaudeTransport | undefined;
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createStreamClient: (opts) => {
        transportRef = new ScriptedClaudeTransport({
          pid: 7400,
          initializePid: 7401,
        });
        return new ClaudeStreamClient({ ...opts, transport: transportRef });
      },
    });

    try {
      const renamed = await driver.renameSession(
        sessId,
        "  Refactor\nAuth Pipeline  ",
      );
      assert.strictEqual(renamed.title, "Refactor Auth Pipeline");
      assert.strictEqual(renamed.capabilities.renameSession, true);

      // Verify valid JSONL on disk with native custom-title record.
      const diskLines = (await fs.readFile(filePath, "utf8"))
        .trim()
        .split("\n");
      const lastRecord = JSON.parse(diskLines[diskLines.length - 1]) as {
        type: string;
        customTitle: string;
        sessionId: string;
      };
      assert.deepStrictEqual(lastRecord, {
        type: "custom-title",
        customTitle: "Refactor Auth Pipeline",
        sessionId: sessId,
      });

      // Fresh driver instance reading from disk prefers the custom title.
      const readerDriver = new ClaudeDriver({
        getClaudeHome: () => tmpDir,
        checkCliAvailable: async () => true,
      });
      try {
        const listed = await readerDriver.listSessions();
        assert.strictEqual(listed[0]?.title, "Refactor Auth Pipeline");
      } finally {
        readerDriver.dispose();
      }

      // Rejects with 409 session_busy when an external Claude PID owns the session.
      alivePids.add(9191);
      const extPidFile = await writePidFile(tmpDir, 9191, {
        pid: 9191,
        sessionId: sessId,
        cwd: workspaceDir,
        status: "idle",
      });
      await assert.rejects(
        driver.renameSession(sessId, "While Busy"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      alivePids.delete(9191);
      await fs.rm(extPidFile, { force: true });

      // Rejects with 409 turn_in_progress while a managed turn is actively running.
      await driver.sendMessage(sessId, { text: "Start turn" });
      await assert.rejects(
        driver.renameSession(sessId, "During Turn"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      // Even if an external PID appears while a managed turn is running,
      // Stop (`interruptTurn`) must stay enabled while `renameSession` is false.
      alivePids.add(9193);
      const extPidRunning = await writePidFile(tmpDir, 9193, {
        pid: 9193,
        sessionId: sessId,
        cwd: workspaceDir,
        status: "idle",
      });
      const runningLockedSnap = await driver.getSession(sessId);
      assert.strictEqual(runningLockedSnap?.lockState, "busy");
      assert.strictEqual(runningLockedSnap?.capabilities.renameSession, false);
      assert.strictEqual(runningLockedSnap?.capabilities.interruptTurn, true);
      alivePids.delete(9193);
      await fs.rm(extPidRunning, { force: true });
      transportRef?.emitResult({ subtype: "success" });

      // After turn completes, rename succeeds again.
      const renamed2 = await driver.renameSession(sessId, "After Turn");
      assert.strictEqual(renamed2.title, "After Turn");

      // While an idle managed runtime exists AND an external PID holds the same
      // session, capabilities.renameSession must be false (matching 409 behavior).
      alivePids.add(9192);
      const extPidManaged = await writePidFile(tmpDir, 9192, {
        pid: 9192,
        sessionId: sessId,
        cwd: workspaceDir,
        status: "idle",
      });
      const managedBusySnap = await driver.getSession(sessId);
      assert.strictEqual(managedBusySnap?.lockState, "busy");
      assert.strictEqual(managedBusySnap?.capabilities.renameSession, false);
      alivePids.delete(9192);
      await fs.rm(extPidManaged, { force: true });

      // Path-traversal nativeId is rejected with session_not_found.
      await assert.rejects(
        driver.renameSession("../evil", "Traversal"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_not_found",
      );

      // Symlinked transcript file is refused safely (target remains unmodified).
      if (process.platform !== "win32") {
        const outsidePath = path.join(tmpDir, "outside.jsonl");
        await fs.writeFile(outsidePath, '{"type":"user"}\n', "utf8");
        const symId = "89898989-8989-4898-8898-898989898989";
        const symPath = path.join(path.dirname(filePath), `${symId}.jsonl`);
        await fs.symlink(outsidePath, symPath);
        await assert.rejects(
          driver.renameSession(symId, "Symlink Attack"),
          (err: unknown) =>
            err instanceof AgentControlError &&
            err.code === "session_not_found",
        );
        assert.strictEqual(
          await fs.readFile(outsidePath, "utf8"),
          '{"type":"user"}\n',
        );
      }

      // Cold-read reverse scan: custom-title beyond the 64 KiB head window AND
      // outside the 64 KiB tail window, plus a multibyte UTF-8 custom-title
      // straddling the exact `stat.size - 64 KiB` tail boundary.
      const midId = "77777777-7777-4777-8777-777777777777";
      const midPath = path.join(path.dirname(filePath), `${midId}.jsonl`);
      const makeAssistantLine = (text: string) =>
        `${JSON.stringify({
          type: "assistant",
          sessionId: midId,
          timestamp: "2026-12-10T10:05:00.000Z",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text }],
          },
        })}\n`;
      const initialUserLine = `${JSON.stringify({
        type: "user",
        sessionId: midId,
        cwd: workspaceDir,
        entrypoint: "cli",
        timestamp: "2026-12-10T10:00:00.000Z",
        message: { role: "user", content: "Original prompt" },
      })}\n`;
      const headPad = makeAssistantLine("a".repeat(70 * 1024));
      const midTitleRecord = `${JSON.stringify({
        type: "custom-title",
        customTitle: "Middle Reverse Scan Title",
        sessionId: midId,
      })}\n`;
      const tailPad = makeAssistantLine("b".repeat(80 * 1024));
      await fs.writeFile(
        midPath,
        initialUserLine + headPad + midTitleRecord + tailPad,
        "utf8",
      );

      // Second file: multibyte UTF-8 custom-title placed right across `stat.size - 64 KiB`
      // (with `entrypoint` in line 1 so the head scan early-exits before the title).
      const boundaryId = "66666666-6666-4666-8666-666666666666";
      const boundaryPath = path.join(
        path.dirname(filePath),
        `${boundaryId}.jsonl`,
      );
      const utf8Title = "边界多字节标题 🚀 测试";
      const boundaryTitleRecord = `${JSON.stringify({
        type: "custom-title",
        customTitle: utf8Title,
        sessionId: boundaryId,
      })}\n`;
      const titleBuf = Buffer.from(boundaryTitleRecord, "utf8");
      // Place the boundary right inside the multibyte UTF-8 bytes of the title.
      const splitOffset = titleBuf.indexOf(Buffer.from("标题", "utf8")) + 1;
      assert.ok(splitOffset > 1);
      const tailAfterTitleBytes = 64 * 1024 - (titleBuf.length - splitOffset);
      const tailTemplate = JSON.stringify({
        type: "assistant",
        sessionId: boundaryId,
        timestamp: "2026-12-10T10:06:00.000Z",
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "" }],
        },
      });
      const exactTailFillerLen =
        tailAfterTitleBytes - Buffer.byteLength(`${tailTemplate}\n`, "utf8");
      assert.ok(exactTailFillerLen > 0);
      const exactTailLine = `${JSON.stringify({
        type: "assistant",
        sessionId: boundaryId,
        timestamp: "2026-12-10T10:06:00.000Z",
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "z".repeat(exactTailFillerLen) }],
        },
      })}\n`;
      await fs.writeFile(
        boundaryPath,
        `${JSON.stringify({
          type: "user",
          sessionId: boundaryId,
          cwd: workspaceDir,
          entrypoint: "cli",
          timestamp: "2026-12-10T10:00:00.000Z",
          message: { role: "user", content: "Boundary prompt" },
        })}\n` +
          headPad.replace(midId, boundaryId) +
          boundaryTitleRecord +
          exactTailLine,
        "utf8",
      );

      const coldReader = new ClaudeDriver({
        getClaudeHome: () => tmpDir,
        checkCliAvailable: async () => true,
      });
      try {
        const coldListed = await coldReader.listSessions();
        assert.strictEqual(
          coldListed.find((s) => s.nativeId === midId)?.title,
          "Middle Reverse Scan Title",
        );
        assert.strictEqual(
          coldListed.find((s) => s.nativeId === boundaryId)?.title,
          utf8Title,
        );
      } finally {
        coldReader.dispose();
      }
    } finally {
      driver.dispose();
    }

    // Missing CLI -> renameSession rejected with runtime_unavailable (matches capability).
    const noCliDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => false,
    });
    try {
      await assert.rejects(
        noCliDriver.renameSession(sessId, "No CLI"),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
    } finally {
      noCliDriver.dispose();
    }

    // Cross-OS mount rejects with 400 unsupported.
    const crossOsDriver = new ClaudeDriver({
      getClaudeHome: () => "/mnt/c/Users/dev/.claude",
      platform: "linux",
      checkCliAvailable: async () => true,
    });
    try {
      await assert.rejects(
        crossOsDriver.renameSession(sessId, "Blocked"),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
    } finally {
      crossOsDriver.dispose();
    }
  });

  test("extracts JSONL config, discovers initialize catalog (aligning resolvedModel IDs), and applies cold & live updateSessionConfig", async () => {
    const sessId = "90909090-9090-4909-8909-909090909090";
    const dir = path.join(tmpDir, "projects", "-workspace-demo");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${sessId}.jsonl`);
    await fs.writeFile(
      filePath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: sessId,
          cwd: workspaceDir,
          entrypoint: "cli",
          permissionMode: "acceptEdits",
          timestamp: "2026-12-11T08:00:00.000Z",
          message: { role: "user", content: "Inspect config" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          sessionId: sessId,
          effort: "high",
          timestamp: "2026-12-11T08:00:02.000Z",
          message: {
            id: "msg_1",
            role: "assistant",
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Done." }],
          },
        }),
        JSON.stringify({
          type: "system",
          subtype: "turn_duration",
          sessionId: sessId,
          timestamp: "2026-12-11T08:00:03.000Z",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const spawned: Array<{
      opts: ClaudeStreamClientOptions;
      transport: ScriptedClaudeTransport;
    }> = [];
    const alivePids = new Set<number>();

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          pid: 7500,
          initializePid: 7501,
          onControlSend: (req, reqId, t) => {
            if (req.subtype === "initialize") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {
                      pid: 7501,
                      current_permission_mode: "default",
                      models: [
                        {
                          value: "default",
                          resolvedModel: "claude-opus-5-5",
                          displayName: "Default (recommended)",
                          supportedEffortLevels: [
                            "low",
                            "medium",
                            "high",
                            "xhigh",
                            "max",
                          ],
                        },
                        {
                          value: "sonnet",
                          resolvedModel: "claude-sonnet-5-5",
                          displayName: "Sonnet",
                          supportedEffortLevels: ["low", "medium", "high"],
                        },
                      ],
                    },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "set_model") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { model: req.model },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "apply_flag_settings") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {},
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        spawned.push({ opts, transport });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      const snap = await driver.getSession(sessId);
      assert.deepStrictEqual(snap?.config, {
        model: "claude-opus-5-5",
        effort: "high",
        permissionMode: "acceptEdits",
      });
      assert.strictEqual(snap?.capabilities.configureSession, true);

      // 1. getConfigOptions probes with --no-session-persistence and maps alias -> resolvedModel.
      const options = await driver.getConfigOptions(sessId);
      assert.strictEqual(spawned.length, 1);
      assert.strictEqual(spawned[0].opts.noSessionPersistence, true);
      assert.strictEqual(spawned[0].transport.closed, true);
      assert.ok(options.models.some((m) => m.value === "claude-sonnet-5-5"));
      assert.strictEqual(
        options.permissionModes.find((m) => m.value === "bypassPermissions")
          ?.dangerous,
        true,
      );

      // 2. Invalid effort / permissionMode rejected with 400 unsupported.
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "ultra" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      await assert.rejects(
        driver.updateSessionConfig(sessId, { permissionMode: "bogus" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // 3. Cold update queues initial flags passed when managed process spawns.
      const coldUpdated = await driver.updateSessionConfig(sessId, {
        model: "claude-sonnet-5-5",
        effort: "medium",
        permissionMode: "plan",
      });
      assert.deepStrictEqual(coldUpdated.config, {
        model: "claude-sonnet-5-5",
        effort: "medium",
        permissionMode: "plan",
      });

      await driver.sendMessage(sessId, { text: "First managed turn" });
      assert.strictEqual(spawned.length, 2);
      assert.strictEqual(spawned[1].opts.initialModel, "claude-sonnet-5-5");
      assert.strictEqual(spawned[1].opts.initialEffort, "medium");
      assert.strictEqual(spawned[1].opts.initialPermissionMode, "plan");

      // While running, updateSessionConfig defers changes for the next turn
      // (does NOT send live control requests during the active turn).
      const runningSnap = await driver.getSession(sessId);
      assert.strictEqual(runningSnap?.capabilities.configureSession, true);
      const liveTransport = spawned[1].transport;
      const sentCountBeforeMidTurn = liveTransport.sent.length;
      const midTurnDeferred = await driver.updateSessionConfig(sessId, {
        effort: "low",
      });
      assert.strictEqual(midTurnDeferred.config?.effort, "low");
      assert.strictEqual(
        liveTransport.sent.length,
        sentCountBeforeMidTurn,
        "mid-turn update must defer without sending control requests to running child",
      );

      // Finish turn -> live update sends set_model, set_permission_mode, apply_flag_settings.
      liveTransport.emitResult({ subtype: "success" });

      const liveUpdated = await driver.updateSessionConfig(sessId, {
        model: "claude-opus-5-5",
        permissionMode: "bypassPermissions",
        effort: "xhigh",
      });
      assert.deepStrictEqual(liveUpdated.config, {
        model: "claude-opus-5-5",
        permissionMode: "bypassPermissions",
        effort: "xhigh",
      });
      assert.ok(
        liveTransport.sent.some(
          (m) =>
            m.type === "control_request" &&
            (m.request as Record<string, unknown>)?.subtype === "set_model" &&
            (m.request as Record<string, unknown>)?.model === "claude-opus-5-5",
        ),
      );
      assert.ok(
        liveTransport.sent.some(
          (m) =>
            m.type === "control_request" &&
            (m.request as Record<string, unknown>)?.subtype ===
              "set_permission_mode" &&
            (m.request as Record<string, unknown>)?.mode ===
              "bypassPermissions",
        ),
      );
      assert.ok(
        liveTransport.sent.some(
          (m) =>
            m.type === "control_request" &&
            (m.request as Record<string, unknown>)?.subtype ===
              "apply_flag_settings" &&
            (
              (m.request as Record<string, unknown>)?.settings as Record<
                string,
                unknown
              >
            )?.effortLevel === "xhigh",
        ),
      );

      // External PID blocks updateSessionConfig with 409 session_busy.
      alivePids.add(9595);
      const extPid = await writePidFile(tmpDir, 9595, {
        pid: 9595,
        sessionId: sessId,
        cwd: workspaceDir,
        status: "idle",
      });
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "low" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      alivePids.delete(9595);
      await fs.rm(extPid, { force: true });
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver deduplicates default alias, ignores <synthetic> models, preserves empty supportedEfforts, consumes overrides, and retries without bypass flag on root rejection", async () => {
    const sessId = "91919191-9191-4919-8919-919191919191";
    const dir = path.join(tmpDir, "projects", "-workspace-demo");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${sessId}.jsonl`);
    await fs.writeFile(
      filePath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: sessId,
          cwd: workspaceDir,
          entrypoint: "cli",
          permissionMode: "default",
          timestamp: "2026-12-11T08:00:00.000Z",
          message: { role: "user", content: "Test edge cases" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          sessionId: sessId,
          timestamp: "2026-12-11T08:00:01.000Z",
          message: {
            id: "msg_real",
            role: "assistant",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "Real reply" }],
          },
        }),
        // Synthetic assistant error line must NOT overwrite real model!
        JSON.stringify({
          type: "assistant",
          uuid: "a2",
          sessionId: sessId,
          timestamp: "2026-12-11T08:00:02.000Z",
          message: {
            id: "msg_syn",
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text: "Synthetic notice" }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const spawned: Array<{
      opts: ClaudeStreamClientOptions;
      transport: ScriptedClaudeTransport;
    }> = [];
    let failPermissionOnce = false;

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      managedIdleTimeoutMs: 30,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          pid: 7600 + spawned.length,
          initializePid: 7700 + spawned.length,
          onControlSend: (req, reqId, t) => {
            if (req.subtype === "initialize") {
              // Simulate Claude rejecting `--allow-dangerously-skip-permissions` under root
              if (opts.allowDangerouslySkipPermissions) {
                queueMicrotask(() => {
                  t.simulateCrash(
                    "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons",
                  );
                });
                return true;
              }
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {
                      pid: 7700,
                      models: [
                        {
                          value: "default",
                          resolvedModel: "claude-opus-5-5",
                          displayName: "Default",
                          supportedEffortLevels: ["low", "high"],
                        },
                        {
                          value: "opus",
                          resolvedModel: "claude-opus-5-5",
                          displayName: "Opus",
                          supportedEffortLevels: ["low", "high"],
                        },
                        {
                          value: "haiku",
                          resolvedModel: "claude-haiku-4-5",
                          displayName: "Haiku",
                          supportsEffort: false,
                          supportedEffortLevels: [],
                        },
                      ],
                    },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "set_model") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { model: req.model },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                if (failPermissionOnce) {
                  failPermissionOnce = false;
                  t.emit({
                    type: "control_response",
                    response: {
                      subtype: "error",
                      request_id: reqId,
                      error: "mode rejected",
                    },
                  });
                } else {
                  t.emit({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id: reqId,
                      response: { mode: req.mode },
                    },
                  });
                }
              });
              return true;
            }
            if (req.subtype === "apply_flag_settings") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {},
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        spawned.push({ opts, transport });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      // `<synthetic>` model ignored; real `claude-opus-5-5` preserved.
      const snap = await driver.getSession(sessId);
      assert.strictEqual(snap?.config?.model, "claude-opus-5-5");

      // Probe deduplicates `default` and `opus` both resolving to `claude-opus-5-5`,
      // preserves `supportedEfforts: []` for Haiku, and omits allowDangerouslySkipPermissions.
      const options = await driver.getConfigOptions(sessId);
      assert.ok(!spawned[0].opts.allowDangerouslySkipPermissions);
      assert.deepStrictEqual(
        options.models.map((m) => m.value),
        ["claude-opus-5-5", "claude-haiku-4-5"],
      );
      assert.deepStrictEqual(options.models[1].supportedEfforts, []);

      // Queue cold model override -> sendMessage tries with allowDangerouslySkipPermissions,
      // gets root rejection, automatically retries WITHOUT the flag, and hides bypassPermissions.
      await driver.updateSessionConfig(sessId, { model: "claude-haiku-4-5" });
      await driver.sendMessage(sessId, { text: "Fallback spawn" });
      assert.strictEqual(spawned.length, 3);
      assert.strictEqual(spawned[1].opts.allowDangerouslySkipPermissions, true);
      assert.strictEqual(
        spawned[2].opts.allowDangerouslySkipPermissions,
        false,
      );
      assert.strictEqual(spawned[2].opts.initialModel, "claude-haiku-4-5");

      const optsAfterFallback = await driver.getConfigOptions(sessId);
      assert.strictEqual(
        optsAfterFallback.permissionModes.some(
          (m) => m.value === "bypassPermissions",
        ),
        false,
        "bypassPermissions must be hidden after root rejection fallback",
      );
      assert.strictEqual(
        optsAfterFallback.editable.effort,
        false,
        "Haiku with empty supportedEfforts must disable effort editing",
      );
      // Direct PATCH for bypassPermissions also rejects once allowBypassFlagUnsupported is detected.
      await assert.rejects(
        driver.updateSessionConfig(sessId, {
          permissionMode: "bypassPermissions",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      // Finish turn -> live mixed-case effort normalizes to lowercase, and partial live failure preserves model.
      spawned[2].transport.emitResult({ subtype: "success" });
      failPermissionOnce = true;
      await assert.rejects(
        driver.updateSessionConfig(sessId, {
          model: "claude-opus-5-5",
          permissionMode: "plan",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const afterPartial = await driver.getSession(sessId);
      assert.strictEqual(afterPartial?.config?.model, "claude-opus-5-5");
      assert.notStrictEqual(afterPartial?.config?.permissionMode, "plan");

      const mixedCaseEffort = await driver.updateSessionConfig(sessId, {
        effort: "High",
      });
      assert.strictEqual(mixedCaseEffort.config?.effort, "high");
      const haiku = await driver.updateSessionConfig(sessId, {
        model: "claude-haiku-4-5",
      });
      assert.strictEqual(haiku.config?.effort, undefined);

      // After idle release, consumed overrides must NOT shadow later external JSONL edits.
      await new Promise((r) => setTimeout(r, 70));
      await fs.appendFile(
        filePath,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a3",
          sessionId: sessId,
          timestamp: "2026-12-11T08:05:00.000Z",
          message: {
            id: "msg_ext",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: "External CLI turn" }],
          },
        })}\n`,
        "utf8",
      );
      const afterExternal = await driver.getSession(sessId);
      assert.strictEqual(afterExternal?.config?.model, "claude-sonnet-5-5");
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver clears rejected bypassPermissions override on cold spawn, reconciles mismatched initialize permission mode, and ignores unrelated 'root' paths in errors", async () => {
    const sessId = "92929292-9292-4929-8929-929292929292";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let modeBehavior:
      "root-path-error" | "bypass-rejected" | "mode-mismatch-fail" =
      "root-path-error";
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
          pid: 7800 + spawned.length,
          initializePid: 7900 + spawned.length,
          onControlSend: (req, reqId, t) => {
            if (req.subtype === "initialize") {
              if (modeBehavior === "root-path-error") {
                queueMicrotask(() => {
                  t.simulateCrash("ENOENT: /root/project not accessible");
                });
                return true;
              }
              if (
                modeBehavior === "bypass-rejected" &&
                opts.allowDangerouslySkipPermissions
              ) {
                queueMicrotask(() => {
                  t.simulateCrash(
                    "--dangerously-skip-permissions cannot be used with root/sudo privileges",
                  );
                });
                return true;
              }
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {
                      pid: 7900,
                      current_permission_mode: "default",
                      models: [],
                    },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "error",
                    request_id: reqId,
                    error: "cannot switch to plan mode",
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        spawned.push({ opts, transport });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      // 1. Unrelated error mentioning `/root/` must NOT retry or disable bypassPermissions.
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Unrelated root error" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      assert.strictEqual(spawned.length, 1);
      const optsAfterRootErr = await driver.getConfigOptions(sessId);
      assert.ok(
        optsAfterRootErr.permissionModes.some(
          (m) => m.value === "bypassPermissions",
        ),
        "unrelated /root/ path error must not hide bypassPermissions",
      );

      // 2. Cold `plan` request where initialize reports `default` and `set_permission_mode` fails
      //    must abort BEFORE sending user message and clear the unapplied override.
      modeBehavior = "mode-mismatch-fail";
      await driver.updateSessionConfig(sessId, { permissionMode: "plan" });
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Must not run as default" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const mismatchTransport = spawned[spawned.length - 1].transport;
      assert.strictEqual(
        mismatchTransport.sent.some((m) => m.type === "user"),
        false,
      );
      assert.strictEqual(mismatchTransport.closed, true);
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        undefined,
      );

      // 3. Cold `bypassPermissions` rejected by CLI must clear pending mode, set unsupported,
      //    and allow subsequent normal sendMessage to succeed without getting wedged!
      modeBehavior = "bypass-rejected";
      await driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Blocked bypass" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        undefined,
      );
      const recovered = await driver.sendMessage(sessId, {
        text: "Now succeeds normally",
      });
      assert.strictEqual(recovered.action, "started");

      // 4. Live set_permission_mode that resolves with a DIFFERENT mode must reject (not silently succeed).
      spawned[spawned.length - 1].transport.emitResult({ subtype: "success" });
      await assert.rejects(
        driver.updateSessionConfig(sessId, { permissionMode: "plan" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver Scenario 5: cancel_queued interrupt receipt, UUID/origin result filtering, pending-approval cancel_queued, and conservative queueOutcome", async () => {
    const sessId = "93939393-9393-4939-8939-939393939393";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    const finishedEvents: Array<
      import("../../agents/types").TurnFinishedEvent
    > = [];
    const interruptRequests: Array<Record<string, unknown>> = [];
    let nextInterruptReceipt: Record<string, unknown> = {};
    const spawned: ScriptedClaudeTransport[] = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          pid: 8100 + spawned.length,
          initializePid: 8200 + spawned.length,
          onControlSend: (req, reqId, t) => {
            if (req.subtype === "interrupt") {
              interruptRequests.push(req);
              const payload = nextInterruptReceipt;
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: payload,
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        spawned.push(transport);
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });
    driver.setOnTurnFinished((ev) => finishedEvents.push(ev));

    try {
      // 1. Send human user message -> verify uuid is attached on wire.
      await driver.sendMessage(sessId, { text: "Human turn 1" });
      const transport = spawned[0];
      const userFrame1 = transport.sent.find((m) => m.type === "user");
      const uuid1 = String(userFrame1?.uuid ?? "");
      assert.ok(uuid1.length > 0, "user frame must carry a uuid");
      assert.strictEqual(driver.hasActiveManagedTurn(sessId), true);

      // 2. Unrelated background-task result (mismatched user_message_uuids & non-human origin)
      //    MUST be ignored without mutating status or emitting onTurnFinished.
      transport.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        terminal_reason: "completed",
        user_message_uuids: ["bg-task-uuid-999"],
        origin: { kind: "task-notification" },
      });
      transport.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        terminal_reason: "completed",
        origin: { kind: "task-notification" },
      });
      transport.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        terminal_reason: "completed",
        origin_kind: "task_notification",
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(driver.hasActiveManagedTurn(sessId), true);
      assert.strictEqual(finishedEvents.length, 0);

      // 3. Scenario 5: Stop while Podium's message is queued behind a background task.
      //    `interrupt` sends `cancel_queued: true`; receipt naming `uuid1` finishes turn immediately as interrupted.
      nextInterruptReceipt = { cancelled: [uuid1] };
      await driver.interruptTurn(sessId);
      assert.strictEqual(
        interruptRequests[interruptRequests.length - 1]?.cancel_queued,
        true,
      );
      assert.strictEqual(driver.hasActiveManagedTurn(sessId), false);
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(finishedEvents.length, 1);
      assert.strictEqual(finishedEvents[0].outcome, "interrupted");

      // 4. Conservative queueOutcome: `stop_reason: "max_tokens"` emits `outcome: "failed"` for Host queue
      //    without breaking normal turn lifecycle, whereas clean `end_turn` emits `"completed"`.
      nextInterruptReceipt = {};
      await driver.sendMessage(sessId, { text: "Turn hitting max tokens" });
      const userFrame2 = transport.sent.filter((m) => m.type === "user").at(-1);
      const uuid2 = String(userFrame2?.uuid ?? "");
      transport.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "max_tokens",
        terminal_reason: "max_tokens",
        user_message_uuids: [uuid2],
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(finishedEvents.length, 2);
      assert.strictEqual(finishedEvents[1].outcome, "failed");

      // Clean end_turn emits completed.
      await driver.sendMessage(sessId, { text: "Clean turn" });
      const userFrame3 = transport.sent.filter((m) => m.type === "user").at(-1);
      const uuid3 = String(userFrame3?.uuid ?? "");
      transport.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        terminal_reason: "completed",
        user_message_uuids: [uuid3],
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(finishedEvents.length, 3);
      assert.strictEqual(finishedEvents[2].outcome, "completed");

      // 5. Pending-approval Stop path also sends `cancel_queued: true`.
      await driver.sendMessage(sessId, { text: "Approval turn" });
      const userFrame4 = transport.sent.filter((m) => m.type === "user").at(-1);
      const uuid4 = String(userFrame4?.uuid ?? "");
      transport.emitCanUseTool("ctrl-approve-1", {
        tool_name: "Bash",
        input: { command: "echo hi" },
      });
      await new Promise((r) => setTimeout(r, 15));
      nextInterruptReceipt = { cancelled: [uuid4] };
      await driver.interruptTurn(sessId);
      assert.strictEqual(
        interruptRequests[interruptRequests.length - 1]?.cancel_queued,
        true,
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(finishedEvents.length, 4);
      assert.strictEqual(finishedEvents[3].outcome, "interrupted");

      // 6. Idle stray `origin: { kind: "human" }` result emitted AFTER turn already finished
      //    must be ignored and MUST NOT trigger a duplicate `onTurnFinished`!
      transport.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        terminal_reason: "completed",
        origin: { kind: "human" },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(finishedEvents.length, 4);
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver marks mid-write stdin failure as uncertainDispatch while keeping pre-write closed errors non-uncertain", async () => {
    const sessId = "94949494-9494-4949-8949-949494949494";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let nextWriteFailure: "none" | "pre-closed" | "write-error" = "write-error";
    const { ClaudePreWriteClosedError, ClaudePromptWriteError } =
      await import("../../agents/drivers/claudeStreamClient");

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        const base = new ScriptedClaudeTransport({
          pid: 9100,
          initializePid: 9200,
        });
        const transport = Object.assign(base, {
          async sendAsync(line: string): Promise<void> {
            const parsed = JSON.parse(line) as { type?: string };
            if (parsed.type === "user") {
              if (nextWriteFailure === "write-error") {
                throw new ClaudePromptWriteError("broken pipe mid-write");
              }
              if (nextWriteFailure === "pre-closed") {
                throw new ClaudePreWriteClosedError("stdin already closed");
              }
            }
            base.send(line);
          },
        });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      await assert.rejects(
        () => driver.sendMessage(sessId, { text: "Mid-write fail" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable" &&
          err.uncertainDispatch === true,
      );

      nextWriteFailure = "pre-closed";
      await assert.rejects(
        () => driver.sendMessage(sessId, { text: "Pre-write closed" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable" &&
          err.uncertainDispatch !== true,
      );
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver sets activeUserMessageUuid before awaiting stdin confirmation so stray results are ignored and mid-write Stop matches cancellation receipt", async () => {
    const sessId = "95959595-9595-4959-8959-959595959595";
    await writeClaudeSession(tmpDir, sessId, { cwd: workspaceDir });

    let releaseWrite!: () => void;
    let writeStartedResolve!: () => void;
    const writeStarted = new Promise<void>((r) => {
      writeStartedResolve = r;
    });
    let capturedPromptUuid = "";
    let transportRef!: ScriptedClaudeTransport;
    const finishedEvents: Array<{ nativeId: string; outcome: string }> = [];

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      createStreamClient: (opts) => {
        const base = new ScriptedClaudeTransport({
          pid: 9300,
          initializePid: 9400,
          onControlSend: (req, reqId, t) => {
            if (req.subtype === "interrupt") {
              queueMicrotask(() => {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { cancelled: [capturedPromptUuid] },
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        transportRef = base;
        const transport = Object.assign(base, {
          async sendAsync(line: string): Promise<void> {
            const parsed = JSON.parse(line) as { type?: string; uuid?: string };
            if (parsed.type === "user") {
              capturedPromptUuid = String(parsed.uuid ?? "");
              writeStartedResolve();
              await new Promise<void>((resolve) => {
                releaseWrite = resolve;
              });
            }
            base.send(line);
          },
        });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });
    driver.setOnTurnFinished((ev) => finishedEvents.push(ev));

    try {
      const sendP = driver.sendMessage(sessId, { text: "Pending stdin write" });
      await writeStarted;
      assert.ok(capturedPromptUuid.length > 0);

      // 1. While stdin confirmation is still pending, a stray result with another UUID
      //    must be IGNORED (must NOT finish or advance the turn).
      transportRef.emit({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        terminal_reason: "completed",
        user_message_uuids: ["unrelated-prev-uuid"],
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(
        finishedEvents.length,
        0,
        "stray result carrying another UUID must be ignored while write confirmation is pending",
      );

      // 2. Calling interruptTurn while stdin confirmation is pending must match
      //    the pre-assigned prompt UUID in `receipt.cancelled` and finish as interrupted!
      await driver.interruptTurn(sessId);
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(finishedEvents.length, 1);
      assert.strictEqual(finishedEvents[0].outcome, "interrupted");

      releaseWrite();
      await sendP;
    } finally {
      driver.dispose();
    }
  });

  test("defers mid-turn updateSessionConfig on managed Claude child, flushes before next turn on reused idle child, aborts on rejected permission, and rejects while awaiting approval", async () => {
    const sessId = "99999999-9999-4999-8999-999999999991";
    const dir = path.join(tmpDir, "projects", "-workspace-demo");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${sessId}.jsonl`),
      `${JSON.stringify({
        type: "user",
        uuid: "u-mt-1",
        sessionId: sessId,
        cwd: workspaceDir,
        entrypoint: "cli",
        permissionMode: "default",
        timestamp: "2026-12-11T08:00:00.000Z",
        message: { role: "user", content: "Seed turn" },
      })}\n`,
      "utf8",
    );

    const alivePids = new Set<number>();
    let rejectNextPermissionMode = false;
    const spawned: ScriptedClaudeTransport[] = [];
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          onControlSend: (req, reqId, tr) => {
            if (req.subtype === "set_permission_mode") {
              if (rejectNextPermissionMode) {
                rejectNextPermissionMode = false;
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "error",
                    request_id: reqId,
                    error: "Permission mode rejected",
                  },
                });
                return true;
              }
              tr.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: reqId,
                  response: { mode: req.mode },
                },
              });
              return true;
            }
            if (req.subtype === "set_model") {
              tr.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: reqId,
                  response: { model: req.model },
                },
              });
              return true;
            }
            if (req.subtype === "apply_flag_settings") {
              tr.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: reqId,
                  response: {},
                },
              });
              return true;
            }
            return false;
          },
        });
        spawned.push(transport);
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "Turn 1" });
      assert.strictEqual(spawned.length, 1);
      const t = spawned[0];
      const sentBefore = t.sent.length;

      // 1. Mid-turn config update defers all three fields without sending RPCs yet.
      const deferred = await driver.updateSessionConfig(sessId, {
        model: "claude-sonnet-5-5",
        effort: "medium",
        permissionMode: "plan",
      });
      assert.deepStrictEqual(deferred.config, {
        model: "claude-sonnet-5-5",
        effort: "medium",
        permissionMode: "plan",
      });
      assert.strictEqual(t.sent.length, sentBefore);

      // 2. While a pending approval interaction exists, configureSession is false and PATCH rejects 409.
      t.emit({
        type: "control_request",
        request_id: "perm-mt-1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo hi" },
        },
      });
      const waitingSnap = await driver.getSession(sessId);
      assert.strictEqual(waitingSnap?.status, "waiting_approval");
      assert.strictEqual(waitingSnap?.capabilities.configureSession, false);
      await assert.rejects(
        driver.updateSessionConfig(sessId, { effort: "high" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      await driver.respondInteraction(
        sessId,
        waitingSnap!.pendingInteractions![0].requestId,
        { kind: "approval", decision: "accept" },
      );

      // 3. Finish Turn 1 -> reused idle child flushes deferred config BEFORE Turn 2 user message.
      t.emitResult({ subtype: "success" });
      const sentBeforeTurn2 = t.sent.length;
      await driver.sendMessage(sessId, { text: "Queued Turn 2" });
      assert.strictEqual(spawned.length, 1, "must reuse idle Claude child");
      const turn2Msgs = t.sent.slice(sentBeforeTurn2);
      const modelIdx = turn2Msgs.findIndex(
        (m) =>
          m.type === "control_request" &&
          (m.request as Record<string, unknown>)?.subtype === "set_model" &&
          (m.request as Record<string, unknown>)?.model === "claude-sonnet-5-5",
      );
      const permIdx = turn2Msgs.findIndex(
        (m) =>
          m.type === "control_request" &&
          (m.request as Record<string, unknown>)?.subtype ===
            "set_permission_mode" &&
          (m.request as Record<string, unknown>)?.mode === "plan",
      );
      const effortIdx = turn2Msgs.findIndex(
        (m) =>
          m.type === "control_request" &&
          (m.request as Record<string, unknown>)?.subtype ===
            "apply_flag_settings",
      );
      const userIdx = turn2Msgs.findIndex((m) => m.type === "user");
      assert.ok(
        modelIdx >= 0 &&
          permIdx >= 0 &&
          effortIdx >= 0 &&
          userIdx > modelIdx &&
          userIdx > permIdx &&
          userIdx > effortIdx,
        "deferred model/permission/effort must apply before user prompt",
      );

      // 4. If applying a deferred mid-turn permission change fails before Turn 3,
      //    sendMessage aborts without dispatching the user prompt and clears the rejected override.
      await driver.updateSessionConfig(sessId, {
        permissionMode: "bypassPermissions",
      });
      t.emitResult({ subtype: "success" });
      rejectNextPermissionMode = true;
      const sentBeforeTurn3 = t.sent.length;
      await assert.rejects(
        driver.sendMessage(sessId, { text: "Must abort before prompt" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      const turn3Msgs = t.sent.slice(sentBeforeTurn3);
      assert.strictEqual(
        turn3Msgs.some((m) => m.type === "user"),
        false,
        "user prompt must not be sent when deferred config flush fails",
      );
      assert.strictEqual(
        (await driver.getSession(sessId))?.config?.permissionMode,
        "plan",
        "rejected deferred permission override must be cleared",
      );

      // 5. Mid-turn effort override followed by an idle model-only edit drops stale
      //    pending effort rather than carrying it onto the new model.
      await driver.sendMessage(sessId, { text: "Turn 4" });
      await driver.updateSessionConfig(sessId, { effort: "xhigh" });
      t.emitResult({ subtype: "success" });
      const sentBeforeModelOnly = t.sent.length;
      const switched = await driver.updateSessionConfig(sessId, {
        model: "claude-opus-5-5",
      });
      assert.strictEqual(switched.config?.model, "claude-opus-5-5");
      assert.strictEqual(switched.config?.effort, undefined);
      const modelOnlyMsgs = t.sent.slice(sentBeforeModelOnly);
      assert.strictEqual(
        modelOnlyMsgs.some(
          (m) =>
            m.type === "control_request" &&
            (m.request as Record<string, unknown>)?.subtype ===
              "apply_flag_settings",
        ),
        false,
        "idle model-only edit must not replay stale mid-turn effort",
      );
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver serializes concurrent sendMessage during delayed deferred config flush and defers pre-turn fork mode persistence until live confirmation", async () => {
    const sessId = "97979797-9797-4979-8979-979797979797";
    const sessionPath = await writeClaudeSession(tmpDir, sessId, {
      cwd: workspaceDir,
    });
    // Mark as a pre-turn fork with safe mode "default" (via custom-title marker, matching forkSession).
    const cwdIdentity = await captureDirectoryIdentity(workspaceDir);
    await fs.appendFile(
      sessionPath,
      `${JSON.stringify({
        type: "custom-title",
        customTitle: "Forked Claude Session",
        sessionId: sessId,
        podiumForkSafeMode: "default",
        podiumForkCwdIdentity: serializeCwdIdentity(cwdIdentity),
      })}\n`,
      "utf8",
    );

    let releaseSetModel: (() => void) | undefined;
    let delayNextSetModel = false;
    const spawned: ScriptedClaudeTransport[] = [];
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          onControlSend: (req, reqId, tr) => {
            if (req.subtype === "set_model") {
              const reply = () =>
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { model: req.model },
                  },
                });
              if (delayNextSetModel) {
                delayNextSetModel = false;
                releaseSetModel = reply;
              } else {
                queueMicrotask(reply);
              }
              return true;
            }
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        spawned.push(transport);
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      await driver.sendMessage(sessId, { text: "Fork Turn 1" });
      const t = spawned[0];

      // Mid-turn permissionMode edit on a pre-turn fork must NOT write
      // `podiumForkExplicitMode` to disk before live confirmation!
      await driver.updateSessionConfig(sessId, {
        model: "claude-sonnet-5-5",
        permissionMode: "bypassPermissions",
      });
      const jsonlMidTurn = await fs.readFile(sessionPath, "utf8");
      assert.strictEqual(
        jsonlMidTurn.includes('"podiumForkExplicitMode":"bypassPermissions"'),
        false,
        "mid-turn pre-turn fork permissionMode must not persist before live RPC confirmation",
      );

      // Finish Turn 1 and issue two concurrent sendMessage calls while set_model is delayed.
      t.emitResult({ subtype: "success" });
      delayNextSetModel = true;
      const userCountBefore = t.sent.filter((m) => m.type === "user").length;
      const firstSend = driver.sendMessage(sessId, { text: "Concurrent A" });
      for (let i = 0; i < 40 && !releaseSetModel; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(releaseSetModel, "expected first send to pause on set_model");

      await assert.rejects(
        driver.sendMessage(sessId, { text: "Concurrent B" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "turn_in_progress",
      );
      releaseSetModel();
      await firstSend;

      const userCountAfter = t.sent.filter((m) => m.type === "user").length;
      assert.strictEqual(
        userCountAfter,
        userCountBefore + 1,
        "only one user prompt may be dispatched across concurrent sendMessage calls",
      );
      const jsonlAfterConfirm = await fs.readFile(sessionPath, "utf8");
      assert.strictEqual(
        jsonlAfterConfirm.includes(
          '"podiumForkExplicitMode":"bypassPermissions"',
        ),
        true,
        "pre-turn fork permissionMode persists once confirmed live before Turn 2",
      );
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver emits configureSession=true after sendMessage admission clears and persists pre-turn fork mode on cold resume", async () => {
    const sessId = "98989898-9898-4989-8989-989898989898";
    const sessionPath = await writeClaudeSession(tmpDir, sessId, {
      cwd: workspaceDir,
    });
    const cwdIdentity = await captureDirectoryIdentity(workspaceDir);
    await fs.appendFile(
      sessionPath,
      `${JSON.stringify({
        type: "custom-title",
        customTitle: "Cold Fork Claude Session",
        sessionId: sessId,
        podiumForkSafeMode: "default",
        podiumForkCwdIdentity: serializeCwdIdentity(cwdIdentity),
      })}\n`,
      "utf8",
    );

    const deltas: Array<import("../../agents/types").SessionDelta> = [];
    const spawned: ScriptedClaudeTransport[] = [];
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 25,
      createStreamClient: (opts) => {
        const transport = new ScriptedClaudeTransport({
          onControlSend: (req, reqId, tr) => {
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                tr.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        spawned.push(transport);
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });
    driver.startWatching(
      (delta) => deltas.push(delta),
      () => undefined,
    );

    try {
      await driver.sendMessage(sessId, { text: "Turn 1" });
      await new Promise((r) => setTimeout(r, 30));
      const upserts = deltas.filter(
        (d) => d.type === "session_upsert" && d.session?.nativeId === sessId,
      );
      assert.ok(upserts.length > 0);
      assert.strictEqual(
        upserts.at(-1)?.session?.capabilities.configureSession,
        true,
        "last session_upsert after Claude sendMessage must have configureSession=true",
      );

      // Queue mid-turn permissionMode upgrade, let Turn 1 finish and idle-release
      // so Turn 2 takes the cold `acquireSessionRuntime` path.
      await driver.updateSessionConfig(sessId, {
        permissionMode: "acceptEdits",
      });
      spawned[0].emitResult({ subtype: "success" });
      for (let i = 0; i < 60 && !spawned[0].closed; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.strictEqual(spawned[0].closed, true);

      await driver.sendMessage(sessId, { text: "Cold Turn 2" });
      assert.strictEqual(spawned.length, 2);
      const jsonlAfterCold = await fs.readFile(sessionPath, "utf8");
      assert.strictEqual(
        jsonlAfterCold.includes('"podiumForkExplicitMode":"acceptEdits"'),
        true,
        "cold resume must persist confirmed deferred pre-turn fork permissionMode",
      );

      // 3. Disposal during cold `persistPreTurnForkModeIfNeeded` must close
      //    the connecting client and never register it in `runtimes`.
      const disposeSessId = "98989898-9898-4989-8989-989898989899";
      const disposeSessionPath = await writeClaudeSession(
        tmpDir,
        disposeSessId,
        { cwd: workspaceDir },
      );
      await fs.appendFile(
        disposeSessionPath,
        `${JSON.stringify({
          type: "custom-title",
          customTitle: "Dispose Fork Claude Session",
          sessionId: disposeSessId,
          podiumForkSafeMode: "default",
          podiumForkCwdIdentity: serializeCwdIdentity(cwdIdentity),
        })}\n`,
        "utf8",
      );
      const disposeDriver = new ClaudeDriver({
        getClaudeHome: () => tmpDir,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        managedIdleTimeoutMs: 60_000,
        createStreamClient: (opts) => {
          const tr = new ScriptedClaudeTransport({
            onControlSend: (req, reqId, transport) => {
              if (req.subtype === "set_permission_mode") {
                queueMicrotask(() => {
                  transport.emit({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id: reqId,
                      response: { mode: req.mode },
                    },
                  });
                });
                return true;
              }
              return false;
            },
          });
          spawned.push(tr);
          return new ClaudeStreamClient({ ...opts, transport: tr });
        },
      });
      await disposeDriver.updateSessionConfig(disposeSessId, {
        permissionMode: "acceptEdits",
      });
      let releasePersist: (() => void) | undefined;
      (
        disposeDriver as unknown as {
          persistPreTurnForkModeIfNeeded: () => Promise<void>;
        }
      ).persistPreTurnForkModeIfNeeded = () =>
        new Promise<void>((resolve) => {
          releasePersist = resolve;
        });
      const coldSend = disposeDriver.sendMessage(disposeSessId, {
        text: "Dispose during fork persist",
      });
      for (let i = 0; i < 40 && !releasePersist; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(
        releasePersist,
        "expected cold resume to pause on fork persist",
      );
      disposeDriver.dispose();
      assert.strictEqual(
        spawned.at(-1)?.closed,
        true,
        "dispose() must close client tracked in connectingClients during fork persistence",
      );
      releasePersist();
      await assert.rejects(
        coldSend,
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );
      const rtMap = (
        disposeDriver as unknown as { runtimes: Map<string, unknown> }
      ).runtimes;
      assert.strictEqual(
        rtMap.has(disposeSessId),
        false,
        "disposed ClaudeDriver must never register runtime after fork persistence",
      );
    } finally {
      driver.dispose();
    }
  });

  test("PR review regressions: rechecks external owner after deferred flush and closes idle child on timed-out permission upgrade", async () => {
    // 1. External terminal starts `claude --resume <id>` WHILE deferred `set_model`
    //    RPC is in flight during `sendMessage`: post-flush scan must retire the
    //    idle child and reject with `session_busy` without dispatching a prompt.
    const extSessId = "abababab-abab-4bab-8bab-ababababab01";
    await writeClaudeSession(tmpDir, extSessId, { cwd: workspaceDir });
    const alivePids = new Set<number>();
    let releaseSetModel: (() => void) | undefined;
    const extTransports: ScriptedClaudeTransport[] = [];
    const extDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => alivePids.has(pid),
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        const tr = new ScriptedClaudeTransport({
          pid: 7400,
          initializePid: 7401,
          onControlSend: (req, reqId, transport) => {
            if (req.subtype === "set_model") {
              releaseSetModel = () => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { model: req.model },
                  },
                });
              };
              return true;
            }
            return false;
          },
        });
        extTransports.push(tr);
        return new ClaudeStreamClient({ ...opts, transport: tr });
      },
    });
    try {
      await extDriver.sendMessage(extSessId, { text: "Turn 1" });
      await extDriver.updateSessionConfig(extSessId, {
        model: "claude-opus-4-6",
      });
      extTransports[0].emitResult({ subtype: "success" });
      await new Promise((r) => setTimeout(r, 20));

      const turn2 = extDriver.sendMessage(extSessId, {
        text: "Turn 2 races external terminal",
      });
      for (let i = 0; i < 40 && !releaseSetModel; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(releaseSetModel, "expected deferred set_model to be in flight");

      // External terminal opens the session while `set_model` is in flight.
      alivePids.add(9888);
      await writePidFile(tmpDir, 9888, {
        pid: 9888,
        sessionId: extSessId,
        cwd: workspaceDir,
        status: "busy",
        startedAt: Date.now() + 1_000,
      });
      releaseSetModel();

      await assert.rejects(
        turn2,
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "session_busy",
      );
      assert.strictEqual(
        extTransports[0].closed,
        true,
        "post-flush external owner collision must close idle managed child",
      );
      const userMsgs = extTransports[0].sent.filter((m) => m.type === "user");
      assert.strictEqual(
        userMsgs.length,
        1,
        "Turn 2 prompt must NOT be written after post-flush external owner detection",
      );
    } finally {
      extDriver.dispose();
    }

    // 2. Ambiguous `set_permission_mode` timeout during deferred flush (and
    //    direct idle edit) closes the potentially diverged idle child AND
    //    preserves a previously confirmed `plan` restriction so the replacement
    //    child spawns with `initialPermissionMode: "plan"` rather than
    //    silently falling back to broader default permissions.
    const timeoutSessId = "abababab-abab-4bab-8bab-ababababab02";
    await writeClaudeSession(tmpDir, timeoutSessId, { cwd: workspaceDir });
    const timeoutTransports: ScriptedClaudeTransport[] = [];
    const timeoutSpawns: Array<{ permissionMode?: string }> = [];
    const timeoutDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        const idx = timeoutTransports.length;
        timeoutSpawns.push({ permissionMode: opts.initialPermissionMode });
        const tr = new ScriptedClaudeTransport({
          pid: 7500 + idx,
          initializePid: 7500 + idx,
          onControlSend: (req, reqId, transport) => {
            if (req.subtype === "set_permission_mode") {
              if (req.mode === "acceptEdits") {
                // Swallow response so `sendControlRequest` hits its timeout
                // on both the deferred-flush (child 0) and idle-edit (child 1)
                // paths.
                return true;
              }
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        timeoutTransports.push(tr);
        return new ClaudeStreamClient({
          ...opts,
          requestTimeoutMs: 40,
          transport: tr,
        });
      },
    });
    try {
      // Establish confirmed Plan mode on the non-fork live child before Turn 1.
      await timeoutDriver.updateSessionConfig(timeoutSessId, {
        permissionMode: "plan",
      });
      await timeoutDriver.sendMessage(timeoutSessId, { text: "Turn 1" });
      assert.strictEqual(timeoutSpawns[0]?.permissionMode, "plan");

      // Queue a mid-turn upgrade to `acceptEdits`, then finish Turn 1.
      await timeoutDriver.updateSessionConfig(timeoutSessId, {
        permissionMode: "acceptEdits",
      });
      timeoutTransports[0].emitResult({ subtype: "success" });
      await new Promise((r) => setTimeout(r, 20));

      await assert.rejects(
        timeoutDriver.sendMessage(timeoutSessId, {
          text: "Turn 2 hits ambiguous permission timeout",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        timeoutTransports[0].closed,
        true,
        "ambiguous set_permission_mode timeout must close the idle child",
      );
      const snapAfterDeferredTimeout =
        await timeoutDriver.getSession(timeoutSessId);
      assert.strictEqual(
        snapAfterDeferredTimeout?.config?.permissionMode,
        "plan",
        "snapshot must retain Plan after timed-out deferred acceptEdits upgrade",
      );

      // Retry spawns a fresh child initialized with Plan instead of broader
      // defaults.
      await timeoutDriver.sendMessage(timeoutSessId, {
        text: "Turn 2 retry on fresh child",
      });
      assert.strictEqual(
        timeoutTransports.length,
        2,
        "retry after timed-out permission upgrade must spawn a fresh child",
      );
      assert.strictEqual(
        timeoutSpawns[1]?.permissionMode,
        "plan",
        "replacement child after deferred permission timeout must restore Plan",
      );
      timeoutTransports[1].emitResult({ subtype: "success" });
      await new Promise((r) => setTimeout(r, 20));

      // Direct idle edit path: session is idle in confirmed Plan, and an idle
      // PATCH to `acceptEdits` times out -> child 1 is closed, Plan is
      // preserved, and Turn 3 spawns child 2 with `initialPermissionMode: "plan"`.
      await assert.rejects(
        timeoutDriver.updateSessionConfig(timeoutSessId, {
          permissionMode: "acceptEdits",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(
        timeoutTransports[1].closed,
        true,
        "ambiguous idle set_permission_mode timeout must close the idle child",
      );
      const snapAfterIdleTimeout =
        await timeoutDriver.getSession(timeoutSessId);
      assert.strictEqual(
        snapAfterIdleTimeout?.config?.permissionMode,
        "plan",
        "snapshot must retain Plan after timed-out idle acceptEdits edit",
      );

      await timeoutDriver.sendMessage(timeoutSessId, {
        text: "Turn 3 after idle permission timeout",
      });
      assert.strictEqual(timeoutTransports.length, 3);
      assert.strictEqual(
        timeoutSpawns[2]?.permissionMode,
        "plan",
        "replacement child after idle permission timeout must restore Plan",
      );
    } finally {
      timeoutDriver.dispose();
    }

    // 3. Non-fork child exits during the post-flush external-owner scan (after
    //    `applyLiveConfigPatch` succeeded, before `sendUserMessageConfirmed`):
    //    the flushed `{ model, effort, permissionMode: "plan" }` selection must
    //    be restored to `pendingConfigOverrides` so the retry spawns with Plan
    //    and re-applies model + effort rather than silently dropping restrictions.
    const crashFlushId = "abababab-abab-4bab-8bab-ababababab03";
    await writeClaudeSession(tmpDir, crashFlushId, { cwd: workspaceDir });
    const crashFlushTransports: ScriptedClaudeTransport[] = [];
    const spawnCalls: Array<{
      permissionMode?: string;
      model?: string;
      effort?: string;
    }> = [];
    const crashFlushDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        spawnCalls.push({
          permissionMode: opts.initialPermissionMode,
          model: opts.initialModel,
          effort: opts.initialEffort,
        });
        const tr = new ScriptedClaudeTransport({
          pid: 7600 + crashFlushTransports.length,
          initializePid: 7600 + crashFlushTransports.length,
          onControlSend: (req, reqId, transport) => {
            if (req.subtype === "set_model") {
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { model: req.model },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "apply_flag_settings") {
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {},
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        crashFlushTransports.push(tr);
        return new ClaudeStreamClient({ ...opts, transport: tr });
      },
    });
    try {
      await crashFlushDriver.sendMessage(crashFlushId, { text: "Turn 1" });
      await crashFlushDriver.updateSessionConfig(crashFlushId, {
        model: "claude-opus-4-6",
        effort: "low",
        permissionMode: "plan",
      });
      crashFlushTransports[0].emitResult({ subtype: "success" });
      await new Promise((r) => setTimeout(r, 20));

      const origScan = (
        crashFlushDriver as unknown as {
          scanExternalSessionOwners: () => Promise<Map<string, number>>;
        }
      ).scanExternalSessionOwners.bind(crashFlushDriver);
      let scanCount = 0;
      (
        crashFlushDriver as unknown as {
          scanExternalSessionOwners: () => Promise<Map<string, number>>;
        }
      ).scanExternalSessionOwners = async () => {
        scanCount += 1;
        // Scan 1 is pre-flush; Scan 2 is immediately after `applyLiveConfigPatch`.
        if (scanCount === 2) {
          crashFlushTransports[0].simulateCrash("child crashed post-flush");
        }
        return origScan();
      };

      await assert.rejects(
        crashFlushDriver.sendMessage(crashFlushId, {
          text: "Turn 2 crashes during post-flush scan",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );

      // Snapshot must still reflect the restored Plan + model + effort overrides.
      const snapAfterCrash = await crashFlushDriver.getSession(crashFlushId);
      assert.strictEqual(snapAfterCrash?.config?.permissionMode, "plan");
      assert.strictEqual(snapAfterCrash?.config?.model, "claude-opus-4-6");
      assert.strictEqual(snapAfterCrash?.config?.effort, "low");

      // Retry spawns child #2 with the restored Plan restriction, model, and effort.
      await crashFlushDriver.sendMessage(crashFlushId, {
        text: "Turn 2 retry on fresh child",
      });
      assert.strictEqual(crashFlushTransports.length, 2);
      assert.strictEqual(spawnCalls[1]?.permissionMode, "plan");
      assert.strictEqual(spawnCalls[1]?.model, "claude-opus-4-6");
      assert.strictEqual(spawnCalls[1]?.effort, "low");
    } finally {
      crashFlushDriver.dispose();
    }

    // 4. Child exits partway through a deferred `{ permissionMode: "plan",
    //    effort: "high" }` flush (after `set_permission_mode` succeeds, while
    //    `apply_flag_settings` is in flight): `recordApplied()` must NOT
    //    discard Plan or effort on the dead child, so retry spawns with Plan
    //    and effort rather than silently restoring broader permissions.
    const partialCrashId = "abababab-abab-4bab-8bab-ababababab04";
    await writeClaudeSession(tmpDir, partialCrashId, { cwd: workspaceDir });
    const partialCrashTransports: ScriptedClaudeTransport[] = [];
    const partialSpawnCalls: Array<{
      permissionMode?: string;
      model?: string;
      effort?: string;
    }> = [];
    const partialCrashDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        const idx = partialCrashTransports.length;
        partialSpawnCalls.push({
          permissionMode: opts.initialPermissionMode,
          model: opts.initialModel,
          effort: opts.initialEffort,
        });
        const tr = new ScriptedClaudeTransport({
          pid: 7700 + idx,
          initializePid: 7700 + idx,
          onControlSend: (req, reqId, transport) => {
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "apply_flag_settings") {
              if (idx === 0) {
                // Child crashes mid-flush after Plan was acknowledged.
                queueMicrotask(() => {
                  transport.simulateCrash("child crashed during effort flush");
                });
                return true;
              }
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: {},
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        partialCrashTransports.push(tr);
        return new ClaudeStreamClient({ ...opts, transport: tr });
      },
    });
    try {
      await partialCrashDriver.sendMessage(partialCrashId, { text: "Turn 1" });
      await partialCrashDriver.updateSessionConfig(partialCrashId, {
        permissionMode: "plan",
        effort: "high",
      });
      partialCrashTransports[0].emitResult({ subtype: "success" });
      await new Promise((r) => setTimeout(r, 20));

      await assert.rejects(
        partialCrashDriver.sendMessage(partialCrashId, {
          text: "Turn 2 crashes mid-flush during effort",
        }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable",
      );

      // Both Plan and effort must still be pending for the replacement child.
      const snapAfterPartial =
        await partialCrashDriver.getSession(partialCrashId);
      assert.strictEqual(snapAfterPartial?.config?.permissionMode, "plan");
      assert.strictEqual(snapAfterPartial?.config?.effort, "high");

      await partialCrashDriver.sendMessage(partialCrashId, {
        text: "Turn 2 retry spawns with Plan and high effort",
      });
      assert.strictEqual(partialCrashTransports.length, 2);
      assert.strictEqual(partialSpawnCalls[1]?.permissionMode, "plan");
      assert.strictEqual(partialSpawnCalls[1]?.effort, "high");
    } finally {
      partialCrashDriver.dispose();
    }

    // 5. Partial flush where `set_permission_mode("plan")` succeeds and
    //    `apply_flag_settings` rejects with an RPC error while the child stays
    //    open, and the child THEN exits unexpectedly before retry: the accepted
    //    Plan restriction must still be restored to `pendingConfigOverrides` so
    //    the replacement child spawns in Plan instead of broader permissions.
    const partialRejectId = "abababab-abab-4bab-8bab-ababababab05";
    await writeClaudeSession(tmpDir, partialRejectId, { cwd: workspaceDir });
    const partialRejectTransports: ScriptedClaudeTransport[] = [];
    const partialRejectSpawns: Array<{
      permissionMode?: string;
      model?: string;
      effort?: string;
    }> = [];
    const partialRejectDriver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      managedIdleTimeoutMs: 60_000,
      createStreamClient: (opts) => {
        const idx = partialRejectTransports.length;
        partialRejectSpawns.push({
          permissionMode: opts.initialPermissionMode,
          model: opts.initialModel,
          effort: opts.initialEffort,
        });
        const tr = new ScriptedClaudeTransport({
          pid: 7800 + idx,
          initializePid: 7800 + idx,
          onControlSend: (req, reqId, transport) => {
            if (req.subtype === "set_permission_mode") {
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: reqId,
                    response: { mode: req.mode },
                  },
                });
              });
              return true;
            }
            if (req.subtype === "apply_flag_settings") {
              queueMicrotask(() => {
                transport.emit({
                  type: "control_response",
                  response: {
                    subtype: "error",
                    request_id: reqId,
                    error: "effort level unsupported",
                  },
                });
              });
              return true;
            }
            return false;
          },
        });
        partialRejectTransports.push(tr);
        return new ClaudeStreamClient({ ...opts, transport: tr });
      },
    });
    try {
      await partialRejectDriver.sendMessage(partialRejectId, {
        text: "Turn 1",
      });
      await partialRejectDriver.updateSessionConfig(partialRejectId, {
        permissionMode: "plan",
        effort: "high",
      });
      partialRejectTransports[0].emitResult({ subtype: "success" });
      await new Promise((r) => setTimeout(r, 20));

      // Effort rejects while child stays open; Plan was confirmed on the child.
      await assert.rejects(
        partialRejectDriver.sendMessage(partialRejectId, {
          text: "Turn 2 partial flush rejects effort",
        }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      assert.strictEqual(partialRejectTransports[0].closed, false);

      // Child then exits unexpectedly before retry or idle release.
      partialRejectTransports[0].simulateCrash(
        "child exited after partial flush error",
      );
      await new Promise((r) => setTimeout(r, 20));

      const snapAfterExit =
        await partialRejectDriver.getSession(partialRejectId);
      assert.strictEqual(
        snapAfterExit?.config?.permissionMode,
        "plan",
        "accepted Plan restriction must survive unexpected child exit after effort rejection",
      );

      await partialRejectDriver.sendMessage(partialRejectId, {
        text: "Turn 2 retry spawns with preserved Plan restriction",
      });
      assert.strictEqual(partialRejectTransports.length, 2);
      assert.strictEqual(partialRejectSpawns[1]?.permissionMode, "plan");
    } finally {
      partialRejectDriver.dispose();
    }
  });
});
