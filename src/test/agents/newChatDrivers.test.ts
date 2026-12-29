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
  buildClaudeSpawnSpec,
} from "../../agents/drivers/claudeStreamClient";
import {
  CodexAppServerClient,
  type CodexRpcTransport,
  JSON_RPC_ERROR_TIMEOUT,
} from "../../agents/drivers/codexAppServerClient";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import { AgentControlError, type SessionDelta } from "../../agents/types";

class MockCodexTransport implements CodexRpcTransport {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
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
  failSendAsyncError?: Error;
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
    if (this.failSendAsyncError) {
      throw this.failSendAsyncError;
    }
    this.send(line);
  }

  emit(payload: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  emitRaw(rawChunk: string): void {
    for (const line of rawChunk.split("\n")) {
      if (line.trim()) {
        this.lineHandler?.(line);
      }
    }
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

suite("Multi-Agent New Chat Driver Creation", () => {
  let tmpRoot: string;
  let projectDir: string;

  setup(async () => {
    tmpRoot = await fsPromises.realpath(
      await fsPromises.mkdtemp(path.join(os.tmpdir(), "am-drivers-newchat-")),
    );
    projectDir = path.join(tmpRoot, "my-project");
    await fsPromises.mkdir(projectDir, { recursive: true });
  });

  teardown(async () => {
    await fsPromises.rm(tmpRoot, { recursive: true, force: true });
  });

  test("CodexDriver.createSession enforces safe default permissionMode, registers runtime before turn/start, and reconciles timed-out fileless child", async () => {
    const codexHome = path.join(tmpRoot, "codex-home");
    await fsPromises.mkdir(codexHome, { recursive: true });

    let capturedThreadStart: Record<string, unknown> | undefined;
    let capturedTurnStart: Record<string, unknown> | undefined;
    let failTurnStartTimeout = false;
    let configReadSandboxMode: string | undefined;
    let emitSyncTurnCompleted = false;
    let threadSeq = 0;
    let lastTransport: MockCodexTransport | undefined;
    const deltas: SessionDelta[] = [];

    const driver = new CodexDriver({
      getCodexHome: () => codexHome,
      platform: process.platform,
      timeoutReconcileGraceMs: 10,
      checkCliAvailable: async () => true,
      checkDaemonSocket: async () => false,
      createAppServerClient: (opts) => {
        const transport = new MockCodexTransport((msg, t) => {
          const id = msg.id;
          const method = msg.method;
          if (method === "initialize") {
            t.emit({ id, result: {} });
          } else if (method === "config/read") {
            t.emit({
              id,
              result: {
                config: configReadSandboxMode
                  ? {
                      approval_policy: "on-request",
                      sandbox_mode: configReadSandboxMode,
                    }
                  : {},
              },
            });
          } else if (method === "thread/start") {
            threadSeq += 1;
            const threadId = `thread-new-${threadSeq}`;
            capturedThreadStart = msg.params as Record<string, unknown>;
            t.emit({
              id,
              result: {
                thread: {
                  id: threadId,
                  path: path.join(
                    codexHome,
                    "sessions",
                    "2026",
                    "12",
                    "11",
                    `rollout-${threadId}.jsonl`,
                  ),
                },
                model: "gpt-6.2-sol",
                reasoningEffort: "high",
              },
            });
          } else if (method === "turn/start") {
            capturedTurnStart = msg.params as Record<string, unknown>;
            const threadId = String(capturedTurnStart.threadId);
            if (failTurnStartTimeout) {
              t.emit({
                id,
                error: {
                  code: JSON_RPC_ERROR_TIMEOUT,
                  message: "turn/start timed out",
                },
              });
              return;
            }
            t.emit({
              method: "turn/started",
              params: { threadId, turn: { id: `turn-${threadSeq}` } },
            });
            if (emitSyncTurnCompleted) {
              // Deliver fast synchronous turn/completed BEFORE the turn/start RPC reply.
              t.emit({
                method: "turn/completed",
                params: {
                  threadId,
                  turn: { id: `turn-${threadSeq}`, status: "completed" },
                },
              });
            }
            t.emit({ id, result: { turn: { id: `turn-${threadSeq}` } } });
          } else if (method === "thread/turns/list") {
            t.emit({ id, result: { data: [] } });
          }
        });
        lastTransport = transport;
        return new CodexAppServerClient({
          ...opts,
          transport,
        });
      },
    });

    driver.startWatching(
      (delta) => deltas.push(delta),
      () => undefined,
    );

    try {
      // 1. Cold cache + config.toml "read-only" honors "read-only" instead of widening to workspace-write.
      configReadSandboxMode = "read-only";
      emitSyncTurnCompleted = true;
      const roRes = await driver.createSession({
        cwd: projectDir,
        text: "Inspect only",
      });
      assert.strictEqual(roRes.session.id, "codex:thread-new-1");
      assert.strictEqual(capturedThreadStart?.sandbox, "read-only");
      assert.deepStrictEqual(capturedTurnStart?.sandboxPolicy, {
        type: "readOnly",
      });
      // Fast synchronous turn/completed settles returned session to idle instead of stuck running.
      assert.strictEqual(roRes.session.status, "idle");

      // 2. Omitting permissionMode when config.toml specifies danger-full-access falls back to safe "workspace-write".
      configReadSandboxMode = "danger-full-access";
      emitSyncTurnCompleted = false;
      const res = await driver.createSession({
        cwd: projectDir,
        text: "Fix unit tests",
        config: { model: "gpt-6.2-sol", effort: "High" },
      });
      assert.strictEqual(res.session.id, "codex:thread-new-2");
      assert.strictEqual(res.turnId, "turn-2");
      assert.strictEqual(capturedThreadStart?.approvalPolicy, "on-request");
      assert.strictEqual(capturedThreadStart?.sandbox, "workspace-write");
      assert.deepStrictEqual(capturedThreadStart?.config, {
        model_reasoning_effort: "high",
      });
      assert.deepStrictEqual(capturedTurnStart?.sandboxPolicy, {
        type: "workspaceWrite",
      });
      assert.strictEqual(capturedTurnStart?.effort, "high");

      // Fileless session is visible in listSessions and getSession immediately.
      const listed = await driver.listSessions(20);
      assert.ok(listed.some((s) => s.id === "codex:thread-new-2"));
      const fetched = await driver.getSession("thread-new-2");
      assert.strictEqual(fetched?.cwd, projectDir);

      // 3. Timed-out turn/start throws uncertainDispatch error and bounded reconciliation closes stuck child & removes fileless ghost even when a 0-byte rollout placeholder exists.
      failTurnStartTimeout = true;
      const zeroByteRollout = path.join(
        codexHome,
        "sessions",
        "2026",
        "12",
        "11",
        "rollout-thread-new-3.jsonl",
      );
      await fsPromises.mkdir(path.dirname(zeroByteRollout), {
        recursive: true,
      });
      await fsPromises.writeFile(zeroByteRollout, "", "utf8");
      await assert.rejects(
        () =>
          driver.createSession({
            cwd: projectDir,
            text: "Will timeout",
          }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.uncertainDispatch === true &&
          err.sessionId === "codex:thread-new-3",
      );

      // Wait for 10ms reconciliation grace window to clean up stuck child and emit session_removed.
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(lastTransport?.closed, true);
      assert.ok(
        deltas.some(
          (d) =>
            d.type === "session_removed" &&
            d.sessionId === "codex:thread-new-3",
        ),
      );
      // 0-byte rollout must not be rediscovered by listSessions or getSession,
      // and must not consume the discovery limit when a valid rollout exists.
      const validRollout = path.join(
        codexHome,
        "sessions",
        "2026",
        "12",
        "10",
        "rollout-valid-older.jsonl",
      );
      await fsPromises.mkdir(path.dirname(validRollout), { recursive: true });
      await fsPromises.writeFile(
        validRollout,
        `${JSON.stringify({
          type: "session_meta",
          payload: { id: "valid-older", cwd: projectDir },
        })}\n`,
        "utf8",
      );
      const afterRemove = await driver.listSessions(20);
      assert.ok(!afterRemove.some((s) => s.id === "codex:thread-new-3"));
      assert.ok(afterRemove.some((s) => s.id === "codex:valid-older"));
      assert.strictEqual(await driver.getSession("thread-new-3"), undefined);

      // Fresh driver with only the newer 0-byte rollout + older valid rollout on disk:
      // `listSessions(1)` must skip the empty rollout and return `codex:valid-older`.
      const freshDiscoveryDriver = new CodexDriver({
        getCodexHome: () => codexHome,
        platform: process.platform,
        checkCliAvailable: async () => true,
      });
      try {
        const topOne = await freshDiscoveryDriver.listSessions(1);
        assert.deepStrictEqual(
          topOne.map((s) => s.id),
          ["codex:valid-older"],
        );
      } finally {
        freshDiscoveryDriver.dispose();
      }

      // 3. Cross-OS codexHome disables createSession capability in probe().
      const crossDriver = new CodexDriver({
        getCodexHome: () => "/mnt/c/Users/dev/.codex",
        platform: "linux",
        checkCliAvailable: async () => true,
      });
      const probeInfo = await crossDriver.probe();
      assert.strictEqual(probeInfo.capabilities.createSession, false);
      await assert.rejects(
        () => crossDriver.createSession({ cwd: projectDir, text: "Hi" }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );
      crossDriver.dispose();
    } finally {
      driver.dispose();
    }
  });

  test("ClaudeDriver.createSession enforces per-profile trust, strips inherited CLAUDE_CONFIG_DIR on default profile, and reconciles safe permissionMode", async () => {
    const fakeHome = path.join(tmpRoot, "fake-home");
    const defaultClaudeHome = path.join(fakeHome, ".claude");
    const customClaudeHome = path.join(tmpRoot, "custom-claude-profile");
    await fsPromises.mkdir(defaultClaudeHome, { recursive: true });
    await fsPromises.mkdir(customClaudeHome, { recursive: true });

    // Trust projectDir ONLY in default ~/.claude.json, NOT in customClaudeHome/.claude.json.
    await fsPromises.writeFile(
      path.join(fakeHome, ".claude.json"),
      JSON.stringify({
        projects: {
          [projectDir]: { hasTrustDialogAccepted: true },
        },
      }),
      "utf8",
    );

    // 1. Default profile strips inherited host CLAUDE_CONFIG_DIR (case-insensitively on Windows).
    const defaultSpawn = buildClaudeSpawnSpec("claude", "sess-1", {
      cwd: projectDir,
      mode: "create",
      claudeHome: null,
      baseEnv: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: customClaudeHome },
      platform: "linux",
    });
    assert.strictEqual(defaultSpawn.env.CLAUDE_CONFIG_DIR, undefined);
    assert.ok(defaultSpawn.args.includes("--session-id"));
    assert.ok(!defaultSpawn.args.includes("--resume"));

    const winDefaultSpawn = buildClaudeSpawnSpec("claude", "sess-win", {
      cwd: "C:\\work\\repo",
      mode: "create",
      claudeHome: null,
      baseEnv: {
        PATH: "C:\\Windows",
        Claude_Config_Dir: "C:\\custom\\.claude",
      },
      platform: "win32",
    });
    assert.strictEqual(winDefaultSpawn.env.Claude_Config_Dir, undefined);
    assert.strictEqual(winDefaultSpawn.env.CLAUDE_CONFIG_DIR, undefined);

    // 2. Two-profile conflicting-grant test: custom profile MUST NOT inherit ~/.claude.json trust grant.
    const customDriver = new ClaudeDriver({
      getClaudeHome: () => customClaudeHome,
      getHomedir: () => fakeHome,
      platform: process.platform,
      checkCliAvailable: async () => true,
    });
    try {
      await assert.rejects(
        () => customDriver.createSession({ cwd: projectDir, text: "Hello" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "workspace_forbidden",
      );
    } finally {
      customDriver.dispose();
    }

    // 3. Default profile succeeds with ~/.claude.json grant AND reconciles dangerous init permission mode back to safe "default".
    let seenModeArg: string | undefined;
    let seenClaudeHomeArg: string | null | undefined;
    let setPermissionModeTarget: string | undefined;
    let sentUserPrompt: string | undefined;

    const defaultDriver = new ClaudeDriver({
      getClaudeHome: () => defaultClaudeHome,
      getHomedir: () => fakeHome,
      platform: process.platform,
      checkCliAvailable: async () => true,
      createStreamClient: (opts) => {
        seenModeArg = opts.mode;
        seenClaudeHomeArg = opts.claudeHome;
        const transport = new MockClaudeTransport((msg, t) => {
          if (msg.type === "control_request") {
            const req = msg.request as Record<string, unknown>;
            if (req.subtype === "initialize") {
              t.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: msg.request_id,
                  // Simulate local settings.json trying to default to bypassPermissions!
                  response: { current_permission_mode: "bypassPermissions" },
                },
              });
            } else if (req.subtype === "set_permission_mode") {
              setPermissionModeTarget = String(req.mode);
              t.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: msg.request_id,
                  response: { mode: req.mode },
                },
              });
            }
          } else if (msg.type === "user") {
            const inner = msg.message as { content?: string };
            sentUserPrompt = inner?.content;
          }
        });
        return new ClaudeStreamClient({ ...opts, transport });
      },
    });

    try {
      const created = await defaultDriver.createSession({
        cwd: projectDir,
        text: "Review this repo",
      });
      assert.strictEqual(seenModeArg, "create");
      assert.strictEqual(seenClaudeHomeArg, null);
      assert.strictEqual(setPermissionModeTarget, "default");
      assert.strictEqual(sentUserPrompt, "Review this repo");
      assert.strictEqual(created.session.config?.permissionMode, "default");
      assert.strictEqual(created.session.controlMode, "managed");
      assert.strictEqual(created.session.source, "podium");

      // 4. Relative custom claudeHome resolves to ONE absolute path for both trust lookup & child env.
      const relCustom = path.relative(process.cwd(), customClaudeHome);
      await fsPromises.writeFile(
        path.join(customClaudeHome, ".claude.json"),
        JSON.stringify({
          projects: { [projectDir]: { hasTrustDialogAccepted: true } },
        }),
        "utf8",
      );
      let seenRelChildConfigDir: string | null | undefined;
      const relDriver = new ClaudeDriver({
        getClaudeHome: () => relCustom,
        getHomedir: () => fakeHome,
        platform: process.platform,
        checkCliAvailable: async () => true,
        createStreamClient: (opts) => {
          seenRelChildConfigDir = opts.claudeHome;
          const transport = new MockClaudeTransport((msg, t) => {
            if (msg.type === "control_request") {
              const req = msg.request as Record<string, unknown>;
              if (req.subtype === "initialize") {
                t.emit({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: msg.request_id,
                    response: { current_permission_mode: "default" },
                  },
                });
              }
            }
          });
          return new ClaudeStreamClient({ ...opts, transport });
        },
      });
      try {
        await relDriver.createSession({
          cwd: projectDir,
          text: "Relative home",
        });
        assert.strictEqual(seenRelChildConfigDir, path.resolve(relCustom));
        assert.ok(path.isAbsolute(seenRelChildConfigDir ?? ""));
      } finally {
        relDriver.dispose();
      }
    } finally {
      defaultDriver.dispose();
    }
  });

  test("Copilot & Agy ACP creation enforce safe permission defaults, receive-order config reconciliation, and pre-201 write-failure rejection", async () => {
    const copilotHome = path.join(tmpRoot, "copilot-home");
    const agyHome = path.join(tmpRoot, "agy-home");
    await fsPromises.mkdir(copilotHome, { recursive: true });
    await fsPromises.mkdir(agyHome, { recursive: true });

    // Copilot: session/new reports allow_all: "on", driver MUST force safe "off" before prompt;
    // also verify sendAsync failure rejects with 503 instead of returning 201!
    let copilotSetCalls: Array<{ configId: string; value: string }> = [];
    let failPromptWrite = false;
    const copilotDeltas: SessionDelta[] = [];

    const copilot = new CopilotDriver({
      getCopilotHome: () => copilotHome,
      platform: process.platform,
      checkCliAvailable: async () => true,
      createTransport: () => {
        const transport = new MockAcpTransport((msg, t) => {
          const id = msg.id;
          const method = msg.method;
          if (method === "initialize") {
            t.emit({ id, result: { protocolVersion: 1 } });
          } else if (method === "session/new") {
            // Emit an OLDER pre-reply `allow_all: "off"` update BEFORE the newer
            // `session/new` reply reporting `allow_all: "on"` — wire order must
            // preserve the reply's `"on"` so the driver MUST force `"off"`!
            t.emitRaw(
              [
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "cop-new-1",
                    update: {
                      sessionUpdate: "config_option_update",
                      configOptions: [
                        {
                          id: "allow_all",
                          name: "Allow All",
                          currentValue: "off",
                          options: [
                            { value: "off", name: "Manual" },
                            { value: "on", name: "Allow All" },
                          ],
                        },
                      ],
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    sessionId: "cop-new-1",
                    configOptions: [
                      {
                        id: "allow_all",
                        name: "Allow All",
                        currentValue: "on",
                        options: [
                          { value: "off", name: "Manual" },
                          { value: "on", name: "Allow All" },
                        ],
                      },
                    ],
                  },
                }),
              ].join("\n"),
            );
          } else if (method === "session/set_config_option") {
            const params = msg.params as { configId: string; value: string };
            copilotSetCalls.push(params);
            // Send response followed immediately in the SAME chunk by a notification
            // confirming wire receive-order application via synchronous onResult.
            t.emitRaw(
              [
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    configOptions: [
                      {
                        id: "allow_all",
                        name: "Allow All",
                        currentValue: params.value,
                        options: [
                          { value: "off", name: "Manual" },
                          { value: "on", name: "Allow All" },
                        ],
                      },
                    ],
                  },
                }),
              ].join("\n"),
            );
          } else if (method === "session/prompt") {
            if (failPromptWrite) {
              // unreachable when sendAsync rejects first
            }
          }
        });
        if (failPromptWrite) {
          const origSendAsync = transport.sendAsync.bind(transport);
          transport.sendAsync = async (line: string) => {
            const parsed = JSON.parse(line) as { method?: string };
            if (parsed.method === "session/prompt") {
              throw new Error("EPIPE broken pipe");
            }
            return origSendAsync(line);
          };
        }
        return transport;
      },
    });
    copilot.startWatching(
      (d) => copilotDeltas.push(d),
      () => undefined,
    );

    try {
      const created = await copilot.createSession({
        cwd: projectDir,
        text: "Hello Copilot",
      });
      assert.strictEqual(created.session.id, "copilot:cop-new-1");
      assert.strictEqual(created.session.config?.permissionMode, "off");
      assert.ok(
        copilotSetCalls.some(
          (c) => c.configId === "allow_all" && c.value === "off",
        ),
      );
      // Regression: Copilot CLI writes `workspace.yaml` BEFORE `events.jsonl` appears.
      // `createSession` must NOT prune `createdSessions` prematurely when only `workspace.yaml` exists,
      // otherwise immediate `getSession()` / SSE `/events` requests right after 201 return 404.
      const copSessionDir = path.join(
        copilotHome,
        "session-state",
        "cop-new-1",
      );
      await fsPromises.mkdir(copSessionDir, { recursive: true });
      await fsPromises.writeFile(
        path.join(copSessionDir, "workspace.yaml"),
        `id: cop-new-1\ncwd: ${projectDir}\nname: Hello Copilot\n`,
        "utf8",
      );
      assert.ok(await copilot.getSession("cop-new-1"));
      assert.ok(await copilot.getSession("cop-new-1"));

      // Verify Copilot accepts setter confirmation replies that omit option arrays (`options: []`).
      const copilotEmptyOpts = new CopilotDriver({
        getCopilotHome: () => copilotHome,
        platform: process.platform,
        checkCliAvailable: async () => true,
        createTransport: () =>
          new MockAcpTransport((msg, t) => {
            const id = msg.id;
            const method = msg.method;
            if (method === "initialize") {
              t.emit({ id, result: { protocolVersion: 1 } });
            } else if (method === "session/new") {
              t.emit({
                id,
                result: {
                  sessionId: "cop-empty-opts",
                  configOptions: [
                    {
                      id: "allow_all",
                      name: "Allow All",
                      currentValue: "on",
                      options: [],
                    },
                  ],
                },
              });
            } else if (method === "session/set_config_option") {
              const params = msg.params as { configId: string; value: string };
              t.emit({
                id,
                result: {
                  configOptions: [
                    {
                      id: params.configId,
                      name: "Allow All",
                      currentValue: params.value,
                      options: [],
                    },
                  ],
                },
              });
            }
          }),
      });
      try {
        const emptyRes = await copilotEmptyOpts.createSession({
          cwd: projectDir,
          text: "Confirm empty option list setter reply",
        });
        assert.strictEqual(emptyRes.session.id, "copilot:cop-empty-opts");
        assert.strictEqual(emptyRes.session.config?.permissionMode, "off");
      } finally {
        copilotEmptyOpts.dispose();
      }

      // Verify pre-201 stdin write failure rejects with 503 runtime_unavailable.
      copilot.dispose();
    } finally {
      copilot.dispose();
    }

    failPromptWrite = true;
    const copilotFail = new CopilotDriver({
      getCopilotHome: () => copilotHome,
      platform: process.platform,
      checkCliAvailable: async () => true,
      createTransport: () => {
        const transport = new MockAcpTransport((msg, t) => {
          const id = msg.id;
          const method = msg.method;
          if (method === "initialize") {
            t.emit({ id, result: { protocolVersion: 1 } });
          } else if (method === "session/new") {
            t.emit({
              id,
              result: {
                sessionId: "cop-fail-write",
                configOptions: [
                  {
                    id: "allow_all",
                    name: "Allow All",
                    currentValue: "off",
                    options: [{ value: "off", name: "Manual" }],
                  },
                ],
              },
            });
          }
        });
        const origSendAsync = transport.sendAsync.bind(transport);
        transport.sendAsync = async (line: string) => {
          const parsed = JSON.parse(line) as { method?: string };
          if (parsed.method === "session/prompt") {
            throw new Error("EPIPE broken pipe");
          }
          return origSendAsync(line);
        };
        return transport;
      },
    });
    try {
      await assert.rejects(
        () =>
          copilotFail.createSession({ cwd: projectDir, text: "Fail write" }),
        (err: unknown) =>
          err instanceof AgentControlError &&
          err.code === "runtime_unavailable" &&
          err.uncertainDispatch === true &&
          err.sessionId === "copilot:cop-fail-write",
      );
      assert.strictEqual(
        await copilotFail.getSession("cop-fail-write"),
        undefined,
      );
      // Provisional session was NOT published before startPrompt succeeded.
      assert.strictEqual(
        (await copilotFail.listSessions(20)).some(
          (s) => s.id === "copilot:cop-fail-write",
        ),
        false,
      );
    } finally {
      copilotFail.dispose();
    }

    // Antigravity:
    //  - session/new reports "accept-edits" -> omitting permissionMode forces "default"
    //  - applying model BEFORE effort enables thought_level supported by the selected model
    //    even when the initial default model had no efforts.
    const agySetCalls: Array<{ configId: string; value: string }> = [];
    let agySessionSeq = 0;
    const agy = new AgyDriver({
      getAgyHome: () => agyHome,
      platform: process.platform,
      checkCliAvailable: async () => true,
      createTransport: () =>
        new MockAcpTransport((msg, t) => {
          const id = msg.id;
          const method = msg.method;
          let activeModel = "model-no-effort";
          if (method === "initialize") {
            t.emit({ id, result: { protocolVersion: 1 } });
          } else if (method === "session/new") {
            agySessionSeq += 1;
            t.emit({
              id,
              result: {
                sessionId: `agy-new-${agySessionSeq}`,
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    currentValue: activeModel,
                    options: [
                      { value: "model-no-effort", name: "No Effort" },
                      { value: "model-with-effort", name: "With Effort" },
                    ],
                  },
                  {
                    id: "mode",
                    name: "Mode",
                    currentValue: "accept-edits",
                    options: [
                      { value: "default", name: "Default" },
                      { value: "accept-edits", name: "Accept edits" },
                      { value: "plan", name: "Plan" },
                    ],
                  },
                ],
              },
            });
          } else if (method === "session/set_config_option") {
            const params = msg.params as { configId: string; value: string };
            agySetCalls.push(params);
            if (params.configId === "model") {
              activeModel = params.value;
            }
            const optsList: Array<Record<string, unknown>> = [
              {
                id: "model",
                name: "Model",
                currentValue: activeModel,
                options: [
                  { value: "model-no-effort", name: "No Effort" },
                  { value: "model-with-effort", name: "With Effort" },
                ],
              },
              {
                id: "mode",
                name: "Mode",
                currentValue:
                  params.configId === "mode" ? params.value : "accept-edits",
                options: [
                  { value: "default", name: "Default" },
                  { value: "accept-edits", name: "Accept edits" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ];
            if (activeModel === "model-with-effort") {
              optsList.push({
                id: "thought_level",
                name: "Thought Level",
                currentValue:
                  params.configId === "thought_level" ? params.value : "low",
                options: [
                  { value: "low", name: "Low" },
                  { value: "high", name: "High" },
                ],
              });
            }
            t.emit({
              id,
              result: { configOptions: optsList },
            });
          }
        }),
    });
    try {
      // Reject invalid "auto" mode cleanly.
      await assert.rejects(
        () =>
          agy.createSession({
            cwd: projectDir,
            text: "Bad mode",
            config: { permissionMode: "auto" },
          }),
        (err: unknown) =>
          err instanceof AgentControlError && err.code === "unsupported",
      );

      const created = await agy.createSession({
        cwd: projectDir,
        text: "Hello Antigravity",
        config: { model: "model-with-effort", effort: "high" },
      });
      assert.strictEqual(created.session.id, "antigravity:agy-new-1");
      assert.strictEqual(created.session.config?.permissionMode, "default");
      // Model was applied BEFORE thought_level, so "high" was applied instead of dropped.
      assert.deepStrictEqual(
        agySetCalls.map((c) => `${c.configId}=${c.value}`),
        ["model=model-with-effort", "thought_level=high", "mode=default"],
      );
      // Fileless session appears in listSessions immediately.
      const list = await agy.listSessions(20);
      assert.ok(list.some((s) => s.id === "antigravity:agy-new-1"));
    } finally {
      agy.dispose();
    }
  });

  test("AcpClient.setConfigOption invokes onResult synchronously before subsequent same-chunk notifications", async () => {
    const order: string[] = [];
    const transport = new MockAcpTransport((msg, t) => {
      if (msg.method === "session/set_config_option") {
        t.emitRaw(
          [
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                configOptions: [{ id: "mode", currentValue: "default" }],
              },
            }),
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "s1",
                update: {
                  sessionUpdate: "current_mode_update",
                  currentModeId: "accept-edits",
                },
              },
            }),
          ].join("\n"),
        );
      }
    });
    const client = new AcpClient({
      label: "test",
      transport,
      onSessionUpdate: (_sid, update) => {
        order.push(`update:${String(update.currentModeId)}`);
      },
    });
    await client.setConfigOption({
      sessionId: "s1",
      configId: "mode",
      value: "default",
      onResult: () => {
        order.push("response:default");
      },
    });
    assert.deepStrictEqual(order, ["response:default", "update:accept-edits"]);
    client.close();
  });
});
