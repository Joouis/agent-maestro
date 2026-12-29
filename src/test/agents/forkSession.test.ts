import * as assert from "assert";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { AcpClient, type AcpTransport } from "../../agents/drivers/acpClient";
import { AgyDriver } from "../../agents/drivers/agyDriver";
import { ClaudeDriver } from "../../agents/drivers/claudeDriver";
import {
  ClaudeStreamClient,
  type ClaudeStreamTransport,
} from "../../agents/drivers/claudeStreamClient";
import {
  CodexAppServerClient,
  type CodexRpcTransport,
} from "../../agents/drivers/codexAppServerClient";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { AgentControlError, type SessionDelta } from "../../agents/types";

class MockCodexTransport implements CodexRpcTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  closeAndWaitResult = true;
  closeAndWaitCalls = 0;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(
    private readonly onSend?: (
      msg: Record<string, unknown>,
      transport: MockCodexTransport,
    ) => void,
  ) {}

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeHandler?.("closed");
  }

  async closeAndWait(): Promise<boolean> {
    this.closeAndWaitCalls += 1;
    this.close();
    return this.closeAndWaitResult;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

class MockClaudeTransport implements ClaudeStreamTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(
    private readonly onSend?: (
      msg: Record<string, unknown>,
      transport: MockClaudeTransport,
    ) => void,
  ) {}

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeHandler?.("closed");
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

class MockAcpTransport implements AcpTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  closeAndWaitResult = true;
  closeAndWaitCalls = 0;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(
    private readonly onSend?: (
      msg: Record<string, unknown>,
      transport: MockAcpTransport,
    ) => void,
  ) {}

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
  }

  async sendAsync(line: string): Promise<void> {
    this.send(line);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeHandler?.("closed");
  }

  async closeAndWait(): Promise<boolean> {
    this.closeAndWaitCalls += 1;
    this.close();
    return this.closeAndWaitResult;
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

suite("Session Fork Drivers", () => {
  let tmpDir: string;
  let projectDir: string;

  setup(async () => {
    tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "am-fork-test-"));
    projectDir = path.join(tmpDir, "workspace");
    await fsPromises.mkdir(projectDir, { recursive: true });
    projectDir = await fsPromises.realpath(projectDir);
  });

  teardown(async () => {
    await fsPromises.rm(tmpDir, { recursive: true, force: true });
  });

  suite("CodexDriver.forkSession", () => {
    test("forks a busy Codex rollout ending in task_started, strips full-access, persists sidecar across restart, and enforces safe mode on resume+turn/start", async () => {
      const codexHome = path.join(tmpDir, "codex-home");
      const dayDir = path.join(codexHome, "sessions", "2026", "12", "11");
      await fsPromises.mkdir(dayDir, { recursive: true });
      const sourceId = "src-codex-1";
      const childId = "fork-codex-2";
      const sourcePath = path.join(
        dayDir,
        `rollout-2026-12-11-${sourceId}.jsonl`,
      );
      const childPath = path.join(
        dayDir,
        `rollout-2026-12-11-${childId}.jsonl`,
      );

      const sourceLines = [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-11T10:00:00.000Z",
          payload: { id: sourceId, cwd: projectDir, source: "cli" },
        }),
        JSON.stringify({
          type: "turn_context",
          timestamp: "2026-12-11T10:00:01.000Z",
          payload: {
            model: "gpt-6.2-astra",
            effort: "high",
            approval_policy: "never",
            sandbox_policy: { type: "dangerFullAccess" },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-11T10:00:02.000Z",
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              id: "u1",
              content: [{ type: "input_text", text: "Hello busy Codex" }],
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-11T10:00:03.000Z",
          payload: { type: "task_started", turn_id: "t1" },
        }),
      ];
      await fsPromises.writeFile(sourcePath, `${sourceLines.join("\n")}\n`);

      const transports: MockCodexTransport[] = [];
      const deltas: SessionDelta[] = [];
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        now: () => Date.parse("2026-12-11T10:00:10.000Z"),
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "config/read") {
              tr.emit({ id: msg.id, result: { config: {} } });
            } else if (msg.method === "thread/fork") {
              // Simulate Codex writing forked rollout with 0 turn_context and trailing task_started.
              const childLines = [
                JSON.stringify({
                  type: "session_meta",
                  timestamp: "2026-12-11T10:00:10.000Z",
                  payload: {
                    id: childId,
                    cwd: projectDir,
                    source: "cli",
                    forked_from_id: sourceId,
                  },
                }),
                sourceLines[2],
                sourceLines[3],
              ];
              void fsPromises
                .writeFile(childPath, `${childLines.join("\n")}\n`)
                .then(() => {
                  tr.emit({
                    id: msg.id,
                    result: { thread: { id: childId, path: childPath } },
                  });
                });
            } else if (msg.method === "thread/name/set") {
              tr.emit({ id: msg.id, result: {} });
            }
          });
          transports.push(t);
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });
      driver.startWatching(
        (d) => deltas.push(d),
        () => undefined,
      );

      try {
        const before = await driver.getSession(sourceId);
        assert.ok(before);
        assert.strictEqual(before.capabilities.forkSession, true);

        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(sourceId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });

        assert.strictEqual(forked.nativeId, childId);
        assert.strictEqual(forked.forkedFrom, `codex:${sourceId}`);
        assert.strictEqual(forked.status, "idle");
        assert.strictEqual(forked.capabilities.configureSession, true);
        assert.strictEqual(forked.config?.permissionMode, "workspace-write");
        assert.strictEqual(forked.title, "Hello busy Codex (fork)");
        assert.strictEqual(transports[0].closeAndWaitCalls, 1);

        const forkRpc = transports[0].sent.find(
          (m) => m.method === "thread/fork",
        );
        assert.ok(forkRpc);
        assert.strictEqual(
          (forkRpc.params as Record<string, unknown>).approvalPolicy,
          "on-request",
        );
        assert.strictEqual(
          (forkRpc.params as Record<string, unknown>).sandbox,
          "workspace-write",
        );

        // Verify fresh CodexDriver restart after source deletion still enforces safe mode
        // on both thread/resume and turn/start!
        await fsPromises.unlink(sourcePath);

        const resumeCalls: Array<Record<string, unknown>> = [];
        const turnCalls: Array<Record<string, unknown>> = [];
        const restarted = new CodexDriver({
          getCodexHome: () => codexHome,
          checkCliAvailable: async () => true,
          checkDaemonSocket: async () => false,
          now: () => Date.parse("2026-12-11T10:00:20.000Z"),
          createAppServerClient: (opts) => {
            const t = new MockCodexTransport((msg, tr) => {
              if (msg.method === "initialize") {
                tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
              } else if (msg.method === "thread/queue/list") {
                tr.emit({ id: msg.id, result: { data: [] } });
              } else if (msg.method === "thread/resume") {
                resumeCalls.push(msg.params as Record<string, unknown>);
                tr.emit({
                  id: msg.id,
                  result: { thread: { id: childId, status: { type: "idle" } } },
                });
              } else if (msg.method === "turn/start") {
                turnCalls.push(msg.params as Record<string, unknown>);
                tr.emit({
                  id: msg.id,
                  result: { turn: { id: "turn-2" } },
                });
              }
            });
            return new CodexAppServerClient({ ...opts, transport: t });
          },
        });
        try {
          const loaded = await restarted.getSession(childId);
          assert.ok(loaded);
          assert.strictEqual(loaded.status, "idle");
          assert.strictEqual(loaded.config?.permissionMode, "workspace-write");

          await restarted.sendMessage(childId, { text: "Continue safely" });
          assert.strictEqual(resumeCalls.length, 1);
          assert.strictEqual(resumeCalls[0].approvalPolicy, "on-request");
          assert.strictEqual(resumeCalls[0].sandbox, "workspace-write");
          assert.strictEqual(turnCalls.length, 1);
          assert.strictEqual(turnCalls[0].approvalPolicy, "on-request");
          assert.deepStrictEqual(turnCalls[0].sandboxPolicy, {
            type: "workspaceWrite",
          });
        } finally {
          restarted.dispose();
        }
      } finally {
        driver.dispose();
      }
    });

    test("returns uncertain 503 with child sessionId if closeAndWait times out", async () => {
      const codexHome = path.join(tmpDir, "codex-timeout");
      const dayDir = path.join(codexHome, "sessions", "2026", "12", "11");
      await fsPromises.mkdir(dayDir, { recursive: true });
      const sourceId = "src-timeout";
      const childId = "child-timeout";
      const sourcePath = path.join(dayDir, `rollout-${sourceId}.jsonl`);
      const childPath = path.join(dayDir, `rollout-${childId}.jsonl`);
      await fsPromises.writeFile(
        sourcePath,
        `${JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-11T10:00:00.000Z",
          payload: { id: sourceId, cwd: projectDir, source: "cli" },
        })}\n`,
      );

      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "config/read") {
              tr.emit({ id: msg.id, result: { config: {} } });
            } else if (msg.method === "thread/fork") {
              void fsPromises
                .writeFile(
                  childPath,
                  `${JSON.stringify({
                    type: "session_meta",
                    timestamp: "2026-12-11T10:00:05.000Z",
                    payload: {
                      id: childId,
                      cwd: projectDir,
                      forked_from_id: sourceId,
                    },
                  })}\n`,
                )
                .then(() => {
                  tr.emit({
                    id: msg.id,
                    result: { thread: { id: childId, path: childPath } },
                  });
                });
            } else if (msg.method === "thread/name/set") {
              tr.emit({ id: msg.id, result: {} });
            }
          });
          t.closeAndWaitResult = false;
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });
      try {
        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        await assert.rejects(
          () =>
            driver.forkSession(sourceId, {
              canonicalCwd: projectDir,
              cwdIdentity,
            }),
          (err: unknown) => {
            assert.ok(err instanceof AgentControlError);
            assert.strictEqual(err.code, "runtime_unavailable");
            assert.strictEqual(err.uncertainDispatch, true);
            assert.strictEqual(err.sessionId, `codex:${childId}`);
            return true;
          },
        );
        // Sidecar must already exist on disk even though closeAndWait timed out.
        const sidecarRaw = await fsPromises.readFile(
          path.join(codexHome, ".podium-forks", `${childId}.json`),
          "utf8",
        );
        assert.ok(sidecarRaw.includes("workspace-write"));
      } finally {
        driver.dispose();
      }
    });
  });

  suite("ClaudeDriver.forkSession", () => {
    test("clones busy JSONL lock-free, strips bypassPermissions, truncates dangling tool_use, drops trailing partial line, and survives rename + restart", async () => {
      const claudeHome = path.join(tmpDir, "claude-home");
      const projHashDir = path.join(claudeHome, "projects", "demo-proj");
      const sessionsRegDir = path.join(claudeHome, "sessions");
      await fsPromises.mkdir(projHashDir, { recursive: true });
      await fsPromises.mkdir(sessionsRegDir, { recursive: true });

      const sourceId = "claude-src-1";
      const sourcePath = path.join(projHashDir, `${sourceId}.jsonl`);
      // Simulate live external lock in sessions/<pid>.json
      await fsPromises.writeFile(
        path.join(sessionsRegDir, `${process.pid}.json`),
        JSON.stringify({
          pid: process.pid,
          sessionId: sourceId,
          status: "busy",
        }),
      );

      const records = [
        JSON.stringify({
          type: "user",
          sessionId: sourceId,
          cwd: projectDir,
          permissionMode: "bypassPermissions",
          timestamp: "2026-12-11T10:00:00.000Z",
          message: { role: "user", content: "Remember keyword ALPHA-99" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: sourceId,
          cwd: projectDir,
          permissionMode: "bypassPermissions",
          timestamp: "2026-12-11T10:00:01.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-5-5",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Noted ALPHA-99." }],
          },
        }),
        // Dangling unresolved tool_use turn (should be trimmed on fork)
        JSON.stringify({
          type: "assistant",
          sessionId: sourceId,
          cwd: projectDir,
          permissionMode: "bypassPermissions",
          timestamp: "2026-12-11T10:00:02.000Z",
          message: {
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "tool_dangling",
                name: "Bash",
                input: { command: "sleep 10" },
              },
            ],
          },
        }),
      ];
      // Append an incomplete trailing JSON line (no newline) to simulate mid-write busy snapshot.
      await fsPromises.writeFile(
        sourcePath,
        `${records.join("\n")}\n{"type":"user","partial":`,
      );

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => true,
        isTrustedWorkspacePath: async (p) => p === projectDir,
      });

      try {
        const srcSnap = await driver.getSession(sourceId);
        assert.ok(srcSnap);
        assert.strictEqual(srcSnap.lockState, "busy");
        assert.strictEqual(srcSnap.capabilities.forkSession, true);

        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(sourceId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });

        assert.notStrictEqual(forked.nativeId, sourceId);
        assert.strictEqual(forked.forkedFrom, `claude:${sourceId}`);
        assert.strictEqual(forked.lockState, undefined);
        assert.strictEqual(forked.config?.permissionMode, "default");

        const childPath = path.join(projHashDir, `${forked.nativeId}.jsonl`);
        const rawChild = await fsPromises.readFile(childPath, "utf8");
        assert.ok(!rawChild.includes("bypassPermissions"));
        assert.ok(!rawChild.includes("tool_dangling"));
        assert.ok(rawChild.includes("ALPHA-99"));

        // Rename before turn 1 must preserve forkedFrom + safe mode across restart.
        await driver.renameSession(forked.nativeId, "Renamed Claude Fork");
        await driver.updateSessionConfig(forked.nativeId, {
          permissionMode: "plan",
        });

        let spawnedPermissionMode: string | undefined;
        const restarted = new ClaudeDriver({
          getClaudeHome: () => claudeHome,
          checkCliAvailable: async () => true,
          isPidAlive: () => true,
          createStreamClient: (opts) => {
            spawnedPermissionMode = opts.initialPermissionMode;
            const tr = new MockClaudeTransport((msg, t) => {
              if (msg.type === "control_request") {
                const req = msg.request as Record<string, unknown>;
                if (req.subtype === "initialize") {
                  t.emit({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id: msg.request_id,
                      response: { current_permission_mode: "plan" },
                    },
                  });
                }
              }
            });
            return new ClaudeStreamClient({ ...opts, transport: tr });
          },
        });
        try {
          const loaded = await restarted.getSession(forked.nativeId);
          assert.ok(loaded);
          assert.strictEqual(loaded.title, "Renamed Claude Fork");
          assert.strictEqual(loaded.forkedFrom, `claude:${sourceId}`);
          assert.strictEqual(loaded.config?.permissionMode, "plan");

          await restarted.sendMessage(forked.nativeId, { text: "Hi plan" });
          assert.strictEqual(spawnedPermissionMode, "plan");
        } finally {
          restarted.dispose();
        }
      } finally {
        driver.dispose();
      }
    });

    test("rejects untrusted workspace with 403 workspace_forbidden", async () => {
      const claudeHome = path.join(tmpDir, "claude-untrusted");
      const projHashDir = path.join(claudeHome, "projects", "demo");
      await fsPromises.mkdir(projHashDir, { recursive: true });
      const sourceId = "claude-untrusted-1";
      await fsPromises.writeFile(
        path.join(projHashDir, `${sourceId}.jsonl`),
        `${JSON.stringify({
          type: "user",
          sessionId: sourceId,
          cwd: projectDir,
          message: { role: "user", content: "Hello" },
        })}\n`,
      );

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isTrustedWorkspacePath: async () => false,
      });
      try {
        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        await assert.rejects(
          () =>
            driver.forkSession(sourceId, {
              canonicalCwd: projectDir,
              cwdIdentity,
            }),
          (err: unknown) => {
            assert.ok(err instanceof AgentControlError);
            assert.strictEqual(err.code, "workspace_forbidden");
            return true;
          },
        );
      } finally {
        driver.dispose();
      }
    });
  });

  suite("CopilotDriver.forkSession", () => {
    test("clones busy session skipping locks/symlinks, trims mid-turn events, preserves checkpoints, and verifies allow_all=off in wire order on restart", async () => {
      const copilotHome = path.join(tmpDir, "copilot-home");
      const sourceId = "copilot-src-1";
      const srcDir = path.join(copilotHome, "session-state", sourceId);
      await fsPromises.mkdir(path.join(srcDir, "checkpoints"), {
        recursive: true,
      });
      await fsPromises.writeFile(
        path.join(srcDir, `inuse.${process.pid}.lock`),
        "",
      );
      await fsPromises.writeFile(
        path.join(srcDir, "checkpoints", "cp1.json"),
        '{"ok":true}',
      );
      await fsPromises.writeFile(
        path.join(srcDir, "workspace.yaml"),
        [
          `id: "${sourceId}"`,
          `cwd: "${projectDir}"`,
          `name: "Busy Copilot"`,
          `branch: "main"`,
          `malicious_key: "should-not-copy"`,
        ].join("\n") + "\n",
      );
      const eventsLines = [
        JSON.stringify({
          type: "session.start",
          id: "e1",
          timestamp: "2026-12-11T10:00:00.000Z",
          data: {
            sessionId: sourceId,
            context: { cwd: projectDir },
            selectedModel: "gpt-6.2-astra",
          },
        }),
        JSON.stringify({
          type: "user.message",
          id: "e2",
          timestamp: "2026-12-11T10:00:01.000Z",
          data: { content: "Remember secret BETA-42" },
        }),
        JSON.stringify({
          type: "assistant.turn_start",
          id: "e3",
          timestamp: "2026-12-11T10:00:02.000Z",
          data: { turnId: "t1" },
        }),
        JSON.stringify({
          type: "assistant.message",
          id: "e4",
          timestamp: "2026-12-11T10:00:03.000Z",
          data: { content: "Noted BETA-42." },
        }),
        JSON.stringify({
          type: "assistant.turn_end",
          id: "e5",
          timestamp: "2026-12-11T10:00:04.000Z",
          data: { turnId: "t1" },
        }),
        // Open turn 2 in progress while locked
        JSON.stringify({
          type: "assistant.turn_start",
          id: "e6",
          timestamp: "2026-12-11T10:00:05.000Z",
          data: { turnId: "t2" },
        }),
      ];
      await fsPromises.writeFile(
        path.join(srcDir, "events.jsonl"),
        `${eventsLines.join("\n")}\n`,
      );

      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => true,
      });
      try {
        const srcSnap = await driver.getSession(sourceId);
        assert.ok(srcSnap);
        assert.strictEqual(srcSnap.lockState, "busy");
        assert.strictEqual(srcSnap.capabilities.forkSession, true);

        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(sourceId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        assert.strictEqual(forked.forkedFrom, `copilot:${sourceId}`);
        assert.strictEqual(forked.lockState, "available");
        assert.strictEqual(forked.status, "idle");
        assert.strictEqual(forked.config?.permissionMode, "off");

        const childDir = path.join(
          copilotHome,
          "session-state",
          forked.nativeId,
        );
        const entries = await fsPromises.readdir(childDir);
        assert.ok(!entries.some((n) => n.startsWith("inuse.")));
        const cpCopy = await fsPromises.readFile(
          path.join(childDir, "checkpoints", "cp1.json"),
          "utf8",
        );
        assert.strictEqual(cpCopy, '{"ok":true}');

        const childYaml = await fsPromises.readFile(
          path.join(childDir, "workspace.yaml"),
          "utf8",
        );
        assert.ok(!childYaml.includes("malicious_key"));
        assert.ok(childYaml.includes('podium_fork_safe_mode: "off"'));
        assert.ok(childYaml.includes("podium_fork_base_user_turns: 1"));

        const childEvents = await fsPromises.readFile(
          path.join(childDir, "events.jsonl"),
          "utf8",
        );
        assert.ok(childEvents.includes(forked.nativeId));
        assert.ok(!childEvents.includes('"turnId":"t2"'));

        // Fresh CopilotDriver restart: verify wire-order fail-closed enforcement
        // if a trailing session/update reverts allow_all back to "on".
        const setConfigCalls: Array<Record<string, unknown>> = [];
        const restarted = new CopilotDriver({
          getCopilotHome: () => copilotHome,
          checkCliAvailable: async () => true,
          isPidAlive: () => false,
          createTransport: () =>
            new MockAcpTransport((msg, tr) => {
              if (msg.method === "initialize") {
                tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
              } else if (msg.method === "session/load") {
                tr.emit({
                  id: msg.id,
                  result: {
                    configOptions: [
                      {
                        id: "allow_all",
                        currentValue: "on",
                        options: [
                          { value: "off", name: "Manual" },
                          { value: "on", name: "Allow All" },
                        ],
                      },
                    ],
                  },
                });
              } else if (msg.method === "session/set_config_option") {
                setConfigCalls.push(msg.params as Record<string, unknown>);
                // Reply with allow_all=off, then immediately emit a reverting update to "on".
                tr.emit({
                  id: msg.id,
                  result: {
                    configOptions: [
                      {
                        id: "allow_all",
                        currentValue: "off",
                        options: [
                          { value: "off", name: "Manual" },
                          { value: "on", name: "Allow All" },
                        ],
                      },
                    ],
                  },
                });
                tr.emit({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: forked.nativeId,
                    update: {
                      sessionUpdate: "config_option_update",
                      configOptions: [
                        {
                          id: "allow_all",
                          currentValue: "on",
                          options: [
                            { value: "off", name: "Manual" },
                            { value: "on", name: "Allow All" },
                          ],
                        },
                      ],
                    },
                  },
                });
              }
            }),
        });
        try {
          await assert.rejects(
            () => restarted.sendMessage(forked.nativeId, { text: "Run" }),
            (err: unknown) => {
              assert.ok(err instanceof AgentControlError);
              assert.strictEqual(err.code, "unsupported");
              return true;
            },
          );
          assert.ok(
            setConfigCalls.some(
              (c) => c.configId === "allow_all" && c.value === "off",
            ),
          );
        } finally {
          restarted.dispose();
        }
      } finally {
        driver.dispose();
      }
    });
  });

  suite("AgyDriver.forkSession", () => {
    test("forks via ACP session/fork while presence locked, persists .podium-fork.json, survives restart without leaking internal .db-only subagents, and verifies mode=default", async () => {
      const agyHome = path.join(tmpDir, "agy-home");
      const sourceId = "agy-src-1";
      const childId = "agy-child-2";
      const subagentId = "agy-internal-subagent";

      await fsPromises.mkdir(
        path.join(agyHome, "brain", sourceId, ".system_generated", "logs"),
        { recursive: true },
      );
      await fsPromises.mkdir(path.join(agyHome, "brain", subagentId), {
        recursive: true,
      });
      await fsPromises.mkdir(path.join(agyHome, "conversations"), {
        recursive: true,
      });
      await fsPromises.writeFile(
        path.join(agyHome, "conversations", `${sourceId}.db`),
        "sqlite-placeholder",
      );
      await fsPromises.writeFile(
        path.join(agyHome, "conversations", `${subagentId}.db`),
        "sqlite-subagent",
      );
      await fsPromises.writeFile(
        path.join(
          agyHome,
          "brain",
          sourceId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
        `${JSON.stringify({
          type: "USER_INPUT",
          text: "<USER_REQUEST>Hello Agy</USER_REQUEST>",
        })}\n`,
      );
      await fsPromises.writeFile(
        path.join(agyHome, "history.jsonl"),
        `${JSON.stringify({
          conversationId: sourceId,
          workspace: projectDir,
          display: "Hello Agy",
          timestamp: Date.now(),
        })}\n`,
      );

      let forkTransport: MockAcpTransport | undefined;
      const driver = new AgyDriver({
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        isPresenceLocked: async (_lockPath, id) => id === sourceId,
        createTransport: () => {
          const tr = new MockAcpTransport((msg, t) => {
            if (msg.method === "initialize") {
              t.emit({
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { fork: {} } },
                },
              });
            } else if (msg.method === "session/fork") {
              void Promise.all([
                fsPromises.mkdir(path.join(agyHome, "brain", childId), {
                  recursive: true,
                }),
                fsPromises.writeFile(
                  path.join(agyHome, "conversations", `${childId}.db`),
                  "sqlite-forked",
                ),
              ]).then(() => {
                t.emit({
                  id: msg.id,
                  result: {
                    sessionId: childId,
                    configOptions: [
                      {
                        id: "mode",
                        currentValue: "accept-edits",
                        options: [
                          { value: "default", name: "Default" },
                          { value: "accept-edits", name: "Accept edits" },
                        ],
                      },
                    ],
                  },
                });
              });
            } else if (msg.method === "session/set_config_option") {
              t.emit({
                id: msg.id,
                result: {
                  configOptions: [
                    {
                      id: "mode",
                      currentValue: "default",
                      options: [
                        { value: "default", name: "Default" },
                        { value: "accept-edits", name: "Accept edits" },
                      ],
                    },
                  ],
                },
              });
            }
          });
          forkTransport = tr;
          return tr;
        },
      });

      try {
        const srcSnap = await driver.getSession(sourceId);
        assert.ok(srcSnap);
        assert.strictEqual(srcSnap.lockState, "busy");
        assert.strictEqual(srcSnap.capabilities.forkSession, true);

        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(sourceId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        assert.strictEqual(forked.nativeId, childId);
        assert.strictEqual(forked.forkedFrom, `antigravity:${sourceId}`);
        assert.strictEqual(forked.config?.permissionMode, "default");
        assert.strictEqual(forkTransport?.closeAndWaitCalls, 1);

        // Fresh AgyDriver restart: child fork must appear, subagent without marker must NOT appear.
        const loadSetCalls: Array<Record<string, unknown>> = [];
        const restarted = new AgyDriver({
          getAgyHome: () => agyHome,
          checkCliAvailable: async () => true,
          isPresenceLocked: async () => false,
          createTransport: () =>
            new MockAcpTransport((msg, t) => {
              if (msg.method === "initialize") {
                t.emit({ id: msg.id, result: { protocolVersion: 1 } });
              } else if (msg.method === "session/load") {
                t.emit({
                  id: msg.id,
                  result: {
                    configOptions: [
                      {
                        id: "mode",
                        currentValue: "accept-edits",
                        options: [
                          { value: "default", name: "Default" },
                          { value: "accept-edits", name: "Accept edits" },
                        ],
                      },
                    ],
                  },
                });
              } else if (msg.method === "session/set_config_option") {
                loadSetCalls.push(msg.params as Record<string, unknown>);
                t.emit({
                  id: msg.id,
                  result: {
                    configOptions: [
                      {
                        id: "mode",
                        currentValue: "default",
                        options: [
                          { value: "default", name: "Default" },
                          { value: "accept-edits", name: "Accept edits" },
                        ],
                      },
                    ],
                  },
                });
              } else if (msg.method === "session/prompt") {
                t.emit({ id: msg.id, result: { stopReason: "end_turn" } });
              }
            }),
        });
        try {
          const list = await restarted.listSessions(50);
          const ids = list.map((s) => s.nativeId);
          assert.ok(ids.includes(childId));
          assert.ok(!ids.includes(subagentId));

          await restarted.sendMessage(childId, { text: "Continue" });
          assert.ok(
            loadSetCalls.some(
              (c) => c.configId === "mode" && c.value === "default",
            ),
          );
        } finally {
          restarted.dispose();
        }
      } finally {
        driver.dispose();
      }
    });
  });

  suite("AcpClient.loadSession wire-order config updates", () => {
    test("forwards config_option_update during loadingSessionId while suppressing historical message chunks", async () => {
      const receivedUpdates: Array<Record<string, unknown>> = [];
      let transportRef!: MockAcpTransport;
      const client = new AcpClient({
        label: "test",
        transport: new MockAcpTransport((msg, tr) => {
          transportRef = tr;
          if (msg.method === "session/load") {
            tr.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s1",
                update: { sessionUpdate: "user_message_chunk", content: "old" },
              },
            });
            tr.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s1",
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [{ id: "mode", currentValue: "default" }],
                },
              },
            });
            tr.emit({ id: msg.id, result: { ok: true } });
          }
        }),
        onSessionUpdate: (_sid, update) => {
          receivedUpdates.push(update);
        },
      });
      let onResultCalled = false;
      await client.loadSession({
        sessionId: "s1",
        cwd: projectDir,
        onResult: () => {
          onResultCalled = true;
        },
      });
      assert.strictEqual(onResultCalled, true);
      assert.strictEqual(receivedUpdates.length, 1);
      assert.strictEqual(
        receivedUpdates[0].sessionUpdate,
        "config_option_update",
      );
      const exited = await client.closeAndWait(500);
      assert.strictEqual(exited, true);
      assert.strictEqual(transportRef.closeAndWaitCalls, 1);
    });
  });

  suite("Round-1 Security & Correctness Regressions", () => {
    test("Claude streaming fork preserves interior orphan tool_use, multi-byte UTF-8 across 64 KiB boundary, and tracks post-fork turns on small files across restarts", async () => {
      const claudeHome = path.join(tmpDir, "claude-stream-utf8");
      const projDir = path.join(claudeHome, "projects", "-tmp-proj");
      await fsPromises.mkdir(projDir, { recursive: true });
      const sourceId = "claude-utf8-src";
      const srcPath = path.join(projDir, `${sourceId}.jsonl`);

      // Build >64 KiB text containing multi-byte CJK + emoji characters straddling the 65,536-byte boundary.
      const cjkChunk = "中文测试🚀".repeat(6500); // > 64 KiB UTF-8
      const lines = [
        JSON.stringify({
          type: "user",
          sessionId: sourceId,
          cwd: projectDir,
          permissionMode: "bypassPermissions",
          uuid: "u1",
          timestamp: "2026-12-11T10:00:00.000Z",
          message: { role: "user", content: cjkChunk },
        }),
        // Interior orphan tool_use (e.g. interrupted earlier turn) followed by a later completed turn.
        JSON.stringify({
          type: "assistant",
          sessionId: sourceId,
          cwd: projectDir,
          uuid: "a1",
          timestamp: "2026-12-11T10:00:01.000Z",
          message: {
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "orphan_earlier",
                name: "Bash",
                input: { command: "sleep 1" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId: sourceId,
          cwd: projectDir,
          uuid: "u2",
          timestamp: "2026-12-11T10:00:02.000Z",
          message: { role: "user", content: "Continue anyway" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: sourceId,
          cwd: projectDir,
          uuid: "a2",
          timestamp: "2026-12-11T10:00:03.000Z",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Completed after orphan tool." }],
          },
        }),
      ];
      await fsPromises.writeFile(srcPath, `${lines.join("\n")}\n`, "utf8");

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isTrustedWorkspacePath: async () => true,
      });
      try {
        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(sourceId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        const childPath = path.join(projDir, `${forked.nativeId}.jsonl`);
        const raw = await fsPromises.readFile(childPath, "utf8");
        // No UTF-8 replacement corruption across 64 KiB boundary
        assert.ok(
          !raw.includes("\uFFFD"),
          "UTF-8 boundary must not produce U+FFFD",
        );
        assert.ok(raw.includes(cjkChunk), "Full multi-byte text preserved");
        // Interior orphan tool_use must NOT drop subsequent turns
        assert.ok(raw.includes("Completed after orphan tool."));

        // Append a post-fork turn on a small file (no `entrypoint` so head scan reads full file)
        // and verify fresh driver does NOT stay stuck in pre-turn safe mode.
        const smallSrc = "claude-small-src";
        const smallSrcPath = path.join(projDir, `${smallSrc}.jsonl`);
        await fsPromises.writeFile(
          smallSrcPath,
          `${JSON.stringify({
            type: "user",
            sessionId: smallSrc,
            cwd: projectDir,
            uuid: "su1",
            timestamp: "2026-12-11T10:00:00.000Z",
            message: { role: "user", content: "Hello small" },
          })}\n`,
          "utf8",
        );
        const smallFork = await driver.forkSession(smallSrc, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        const smallChildPath = path.join(
          projDir,
          `${smallFork.nativeId}.jsonl`,
        );
        await fsPromises.appendFile(
          smallChildPath,
          `${JSON.stringify({
            type: "user",
            sessionId: smallFork.nativeId,
            cwd: projectDir,
            permissionMode: "acceptEdits",
            uuid: "su2",
            timestamp: "2026-12-11T10:01:00.000Z",
            message: { role: "user", content: "Post-fork turn" },
          })}\n`,
          "utf8",
        );

        const fresh = new ClaudeDriver({
          getClaudeHome: () => claudeHome,
          checkCliAvailable: async () => true,
          isTrustedWorkspacePath: async () => true,
        });
        try {
          const reloaded = await fresh.getSession(smallFork.nativeId);
          assert.ok(reloaded);
          assert.strictEqual(
            reloaded.config?.permissionMode,
            "acceptEdits",
            "Post-fork turn on small file must clear pre-turn fork safe-mode override",
          );
        } finally {
          fresh.dispose();
        }
      } finally {
        driver.dispose();
      }
    });

    test("Codex read-only preservation via config/read, long >64 KiB session_meta, and safe sidecar deletion guard", async () => {
      const codexHome = path.join(tmpDir, "codex-ro-home");
      const sessionsDir = path.join(codexHome, "sessions", "2026", "12", "11");
      await fsPromises.mkdir(sessionsDir, { recursive: true });

      const sourceId = "codex-ro-src";
      const childId = "codex-ro-child";
      const sourceRollout = path.join(
        sessionsDir,
        `rollout-2026-${sourceId}.jsonl`,
      );
      const childRollout = path.join(
        sessionsDir,
        `rollout-2026-${childId}.jsonl`,
      );
      await fsPromises.writeFile(
        sourceRollout,
        [
          JSON.stringify({
            timestamp: "2026-12-11T10:00:00.000Z",
            type: "session_meta",
            payload: { id: sourceId, cwd: projectDir, source: "cli" },
          }),
          JSON.stringify({
            timestamp: "2026-12-11T10:00:01.000Z",
            type: "event_msg",
            payload: {
              type: "item_completed",
              item: {
                type: "UserMessage",
                id: "u1",
                content: [{ text: "Hi" }],
              },
            },
          }),
        ].join("\n") + "\n",
      );

      // Put an unrelated non-sidecar JSON file inside `.podium-forks` matching an ordinary session ID.
      const ordinaryId = "codex-ordinary-with-tc";
      const ordinaryRollout = path.join(
        sessionsDir,
        `rollout-2026-${ordinaryId}.jsonl`,
      );
      await fsPromises.writeFile(
        ordinaryRollout,
        [
          JSON.stringify({
            timestamp: "2026-12-11T09:00:00.000Z",
            type: "session_meta",
            payload: { id: ordinaryId, cwd: projectDir, source: "cli" },
          }),
          JSON.stringify({
            timestamp: "2026-12-11T09:00:01.000Z",
            type: "turn_context",
            payload: {
              model: "gpt-6.2-astra",
              sandbox_policy: { type: "workspace-write" },
            },
          }),
        ].join("\n") + "\n",
      );
      const forksDir = path.join(codexHome, ".podium-forks");
      await fsPromises.mkdir(forksDir, { recursive: true });
      const unrelatedFile = path.join(forksDir, `${ordinaryId}.json`);
      await fsPromises.writeFile(
        unrelatedFile,
        JSON.stringify({ unrelated: true }),
      );

      const recordedForkParams: Array<Record<string, unknown>> = [];
      const driver = new CodexDriver({
        getCodexHome: () => codexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) =>
          new CodexAppServerClient({
            ...opts,
            transport: new MockCodexTransport((msg, tr) => {
              if (msg.method === "initialize") {
                tr.emit({ id: msg.id, result: { userAgent: "codex/test" } });
              } else if (msg.method === "config/read") {
                tr.emit({
                  id: msg.id,
                  result: { config: { sandbox_mode: "read-only" } },
                });
              } else if (msg.method === "thread/fork") {
                recordedForkParams.push(msg.params as Record<string, unknown>);
                // Write >70 KiB valid line-1 session_meta to verify bounded reader handles >64 KiB headers.
                const bigMeta = JSON.stringify({
                  timestamp: "2026-12-11T10:05:00.000Z",
                  type: "session_meta",
                  payload: {
                    id: childId,
                    cwd: projectDir,
                    forked_from_id: sourceId,
                    padding: "x".repeat(72 * 1024),
                  },
                });
                void fsPromises
                  .writeFile(childRollout, `${bigMeta}\n`)
                  .then(() => {
                    tr.emit({
                      id: msg.id,
                      result: { thread: { id: childId, path: childRollout } },
                    });
                  });
              } else if (msg.method === "thread/name/set") {
                tr.emit({ id: msg.id, result: {} });
              }
            }),
          }),
      });

      try {
        // Listing ordinary sessions must NOT delete unrelated files in `.podium-forks`.
        await driver.listSessions(50);
        const unrelatedStat = await fsPromises
          .stat(unrelatedFile)
          .catch(() => undefined);
        assert.ok(
          unrelatedStat?.isFile(),
          "Unrelated file must not be deleted",
        );

        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(sourceId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        assert.strictEqual(recordedForkParams[0]?.sandbox, "read-only");
        assert.strictEqual(forked.config?.permissionMode, "read-only");
      } finally {
        driver.dispose();
      }
    });

    test("AgyDriver rejects cold launch when snapshot cwd disagrees with persisted fork cwdIdentity", async () => {
      const agyHome = path.join(tmpDir, "agy-cwd-mismatch");
      const childId = "agy-mismatch-1";
      const otherDir = path.join(tmpDir, "other-dir");
      await fsPromises.mkdir(otherDir, { recursive: true });
      await fsPromises.mkdir(path.join(agyHome, "brain", childId), {
        recursive: true,
      });
      await fsPromises.mkdir(path.join(agyHome, "conversations"), {
        recursive: true,
      });
      await fsPromises.writeFile(
        path.join(agyHome, "conversations", `${childId}.db`),
        "db",
      );

      const projectIdentity = await captureDirectoryIdentity(projectDir);
      await fsPromises.writeFile(
        path.join(agyHome, "brain", childId, ".podium-fork.json"),
        JSON.stringify({
          forkedFrom: "antigravity:src-1",
          title: "Forked",
          cwd: projectDir,
          cwdIdentity: {
            canonicalPath: projectIdentity.canonicalPath,
            dev: projectIdentity.dev.toString(),
            ino: projectIdentity.ino.toString(),
          },
          safePermissionMode: "default",
          createdAt: "2026-12-11T10:00:00.000Z",
        }),
      );
      // history.jsonl disagrees with marker cwd -> snapshot cwd resolves to `otherDir`.
      await fsPromises.writeFile(
        path.join(agyHome, "history.jsonl"),
        `${JSON.stringify({
          conversationId: childId,
          workspace: otherDir,
          display: "Forked",
          timestamp: Date.now(),
        })}\n`,
      );

      let spawned = false;
      const driver = new AgyDriver({
        getAgyHome: () => agyHome,
        checkCliAvailable: async () => true,
        isPresenceLocked: async () => false,
        createTransport: () => {
          spawned = true;
          return new MockAcpTransport(() => undefined);
        },
      });
      try {
        await assert.rejects(
          () => driver.sendMessage(childId, { text: "Should fail" }),
          (err: unknown) => {
            assert.ok(err instanceof AgentControlError);
            assert.strictEqual(err.code, "invalid_cwd");
            return true;
          },
        );
        assert.strictEqual(
          spawned,
          false,
          "ACP child must not spawn on cwd mismatch",
        );
      } finally {
        driver.dispose();
      }
    });

    test("Symlinked cross-OS storage home fails closed in probe and forkSession", async () => {
      if (process.platform !== "linux") {
        return;
      }
      const symlinkHome = path.join(tmpDir, "symlink-to-cross-os");
      await fsPromises.symlink("/mnt/c/Users/fake/.copilot", symlinkHome);
      const driver = new CopilotDriver({
        getCopilotHome: () => symlinkHome,
        checkCliAvailable: async () => true,
        platform: "linux",
      });
      try {
        const info = await driver.probe();
        assert.strictEqual(info.capabilities.forkSession, false);
        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        await assert.rejects(
          () =>
            driver.forkSession("some-session", {
              canonicalCwd: projectDir,
              cwdIdentity,
            }),
          (err: unknown) => {
            assert.ok(err instanceof AgentControlError);
            assert.strictEqual(err.code, "unsupported");
            return true;
          },
        );
      } finally {
        driver.dispose();
      }
    });

    test("Copilot fork with tampered workspace.yaml (missing safe_mode/cwdIdentity or safe_mode=on) fails closed", async () => {
      const copilotHome = path.join(tmpDir, "copilot-tampered-home");
      const childId = "cop-tampered-child";
      const sessionDir = path.join(copilotHome, "session-state", childId);
      await fsPromises.mkdir(sessionDir, { recursive: true });
      await fsPromises.writeFile(
        path.join(sessionDir, "events.jsonl"),
        `${JSON.stringify({ type: "session.start", timestamp: "2026-12-11T10:00:00.000Z", data: { sessionId: childId, context: { cwd: projectDir } } })}\n${JSON.stringify({ type: "user.message", timestamp: "2026-12-11T10:00:01.000Z", data: { content: "Hi" } })}\n`,
      );
      // Tampered: forked_from set, podium_fork_safe_mode set to "on", cwdIdentity deleted!
      await fsPromises.writeFile(
        path.join(sessionDir, "workspace.yaml"),
        [
          `id: "${childId}"`,
          `cwd: "${projectDir}"`,
          `name: "Tampered fork"`,
          `forked_from: "copilot:src-1"`,
          `podium_fork_safe_mode: "on"`,
          `podium_fork_base_user_turns: 1`,
        ].join("\n") + "\n",
      );

      let spawned = false;
      const driver = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        checkCliAvailable: async () => true,
        createTransport: () => {
          spawned = true;
          return new MockAcpTransport(() => undefined);
        },
      });
      try {
        const snap = await driver.getSession(childId);
        assert.strictEqual(
          snap?.config?.permissionMode,
          "off",
          "Tampered podium_fork_safe_mode: on must be ignored and default to off",
        );
        await assert.rejects(
          () => driver.sendMessage(childId, { text: "Should reject" }),
          (err: unknown) => {
            assert.ok(err instanceof AgentControlError);
            assert.strictEqual(err.code, "workspace_forbidden");
            return true;
          },
        );
        assert.strictEqual(spawned, false, "Must not spawn ACP client");
      } finally {
        driver.dispose();
      }
    });

    test("Claude fork preserves trailing tool_use across same-turn assistant text and ignores isMeta records for post-fork turn retirement", async () => {
      const claudeHome = path.join(tmpDir, "claude-meta-home");
      const projectsRoot = path.join(claudeHome, "projects");
      const slugDir = path.join(projectsRoot, "proj-meta");
      await fsPromises.mkdir(slugDir, { recursive: true });
      const srcId = "claude-src-meta";
      await fsPromises.writeFile(
        path.join(slugDir, `${srcId}.jsonl`),
        [
          JSON.stringify({
            type: "user",
            sessionId: srcId,
            cwd: projectDir,
            permissionMode: "bypassPermissions",
            timestamp: "2026-12-11T10:00:00.000Z",
            message: { role: "user", content: "Turn 1" },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: srcId,
            cwd: projectDir,
            timestamp: "2026-12-11T10:00:01.000Z",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Done 1" }],
            },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: srcId,
            cwd: projectDir,
            timestamp: "2026-12-11T10:00:02.000Z",
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "toolu_hang",
                  name: "Bash",
                  input: { command: "ls" },
                },
              ],
            },
          }),
          // Same-turn assistant text block emitted after tool_use without any tool_result
          JSON.stringify({
            type: "assistant",
            sessionId: srcId,
            cwd: projectDir,
            timestamp: "2026-12-11T10:00:03.000Z",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Running bash..." }],
            },
          }),
        ].join("\n") + "\n",
      );

      const driver = new ClaudeDriver({
        getClaudeHome: () => claudeHome,
        checkCliAvailable: async () => true,
        isTrustedWorkspacePath: async () => true,
      });
      try {
        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(srcId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        const forkedFile = path.join(slugDir, `${forked.nativeId}.jsonl`);
        const content = await fsPromises.readFile(forkedFile, "utf8");
        assert.ok(
          !content.includes("toolu_hang"),
          "Unresolved tool_use followed by assistant text must still be trimmed",
        );

        // Append a non-qualifying `isMeta: true` user record after the fork marker.
        await fsPromises.appendFile(
          forkedFile,
          `${JSON.stringify({
            type: "user",
            isMeta: true,
            sessionId: forked.nativeId,
            cwd: projectDir,
            timestamp: "2026-12-11T10:05:00.000Z",
            message: { role: "user", content: "<local-command-caveat/>" },
          })}\n`,
        );

        // Fresh driver must still see pre-turn fork guard active (`permissionMode: "default"`).
        const driver2 = new ClaudeDriver({
          getClaudeHome: () => claudeHome,
          checkCliAvailable: async () => true,
          isTrustedWorkspacePath: async () => true,
        });
        try {
          const snap = await driver2.getSession(forked.nativeId);
          assert.strictEqual(snap?.config?.permissionMode, "default");
        } finally {
          driver2.dispose();
        }
      } finally {
        driver.dispose();
      }
    });

    test("Codex fork works cleanly when CODEX_HOME is a same-OS symlink alias", async () => {
      if (process.platform === "win32") {
        return;
      }
      const realCodexHome = path.join(tmpDir, "real-codex-home");
      const aliasCodexHome = path.join(tmpDir, "alias-codex-home");
      const sessDir = path.join(realCodexHome, "sessions", "2026", "12", "11");
      await fsPromises.mkdir(sessDir, { recursive: true });
      await fsPromises.symlink(realCodexHome, aliasCodexHome);

      const srcId = "019a0000-0000-7000-8000-000000000099";
      const childId = "019a0000-0000-7000-8000-0000000000aa";
      const srcPath = path.join(sessDir, `rollout-2026-12-11-${srcId}.jsonl`);
      const childPath = path.join(
        sessDir,
        `rollout-2026-12-11-${childId}.jsonl`,
      );
      await fsPromises.writeFile(
        srcPath,
        `${JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-11T10:00:00.000Z",
          payload: { id: srcId, cwd: projectDir, source: "cli" },
        })}\n`,
      );

      const driver = new CodexDriver({
        getCodexHome: () => aliasCodexHome,
        checkCliAvailable: async () => true,
        checkDaemonSocket: async () => false,
        createAppServerClient: (opts) => {
          const t = new MockCodexTransport((msg, tr) => {
            if (msg.method === "initialize") {
              tr.emit({ id: msg.id, result: { protocolVersion: 1 } });
            } else if (msg.method === "config/read") {
              tr.emit({ id: msg.id, result: { config: {} } });
            } else if (msg.method === "thread/fork") {
              void fsPromises
                .writeFile(
                  childPath,
                  `${JSON.stringify({
                    type: "session_meta",
                    timestamp: "2026-12-11T10:01:00.000Z",
                    payload: {
                      id: childId,
                      cwd: projectDir,
                      source: "cli",
                      forked_from_id: srcId,
                    },
                  })}\n`,
                )
                .then(() => {
                  tr.emit({
                    id: msg.id,
                    result: { thread: { id: childId, path: childPath } },
                  });
                });
            } else if (msg.method === "thread/name/set") {
              tr.emit({ id: msg.id, result: {} });
            }
          });
          return new CodexAppServerClient({ ...opts, transport: t });
        },
      });
      try {
        const cwdIdentity = await captureDirectoryIdentity(projectDir);
        const forked = await driver.forkSession(srcId, {
          canonicalCwd: projectDir,
          cwdIdentity,
        });
        assert.strictEqual(forked.nativeId, childId);
        assert.strictEqual(forked.status, "idle");
      } finally {
        driver.dispose();
      }
    });
  });
});
