import * as assert from "assert";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { AcpClient } from "../../agents/drivers/acpClient";
import { buildClaudeSpawnSpec } from "../../agents/drivers/claudeStreamClient";
import { JSON_RPC_ERROR_TIMEOUT } from "../../agents/drivers/codexAppServerClient";
import { AgentControlError, type SessionDelta } from "../../agents/types";
import {
  ScriptedAcpTransport,
  isControlError,
  makeAgyDriver,
  makeCopilotDriver,
  sleep,
} from "./acpTestFixtures";
import {
  ScriptedClaudeTransport,
  makeClaudeDriver,
} from "./claudeTestFixtures";
import {
  ScriptedCodexTransport,
  codexRpcRoutes,
  makeCodexDriver,
} from "./codexTestFixtures";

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
    const deltas: SessionDelta[] = [];

    const { driver, transports } = makeCodexDriver(codexHome, {
      platform: process.platform,
      timeoutReconcileGraceMs: 10,
      createTransport: () =>
        new ScriptedCodexTransport(
          codexRpcRoutes({
            "config/read": () => ({
              result: {
                config: configReadSandboxMode
                  ? {
                      approval_policy: "on-request",
                      sandbox_mode: configReadSandboxMode,
                    }
                  : {},
              },
            }),
            "thread/start": (params) => {
              threadSeq += 1;
              const threadId = `thread-new-${threadSeq}`;
              capturedThreadStart = params;
              return {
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
              };
            },
            "turn/start": (params, t) => {
              capturedTurnStart = params;
              const threadId = String(capturedTurnStart.threadId);
              if (failTurnStartTimeout) {
                return {
                  error: {
                    code: JSON_RPC_ERROR_TIMEOUT,
                    message: "turn/start timed out",
                  },
                };
              }
              t.emitNotification("turn/started", {
                threadId,
                turn: { id: `turn-${threadSeq}` },
              });
              if (emitSyncTurnCompleted) {
                // Deliver fast synchronous turn/completed BEFORE the turn/start RPC reply.
                t.emitNotification("turn/completed", {
                  threadId,
                  turn: { id: `turn-${threadSeq}`, status: "completed" },
                });
              }
              return { result: { turn: { id: `turn-${threadSeq}` } } };
            },
            "thread/turns/list": () => ({ result: { data: [] } }),
          }),
          { syncReply: true, notifyOnClose: true },
        ),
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
      await sleep(60);
      assert.strictEqual(transports.at(-1)?.closed, true);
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
      const { driver: freshDiscoveryDriver } = makeCodexDriver(codexHome, {
        platform: process.platform,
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
      const { driver: crossDriver } = makeCodexDriver(
        "/mnt/c/Users/dev/.codex",
        { platform: "linux" },
      );
      const probeInfo = await crossDriver.probe();
      assert.strictEqual(probeInfo.capabilities.createSession, false);
      await assert.rejects(
        () => crossDriver.createSession({ cwd: projectDir, text: "Hi" }),
        isControlError("unsupported"),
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
    const { driver: customDriver } = makeClaudeDriver(customClaudeHome, {
      getHomedir: () => fakeHome,
      platform: process.platform,
    });
    try {
      await assert.rejects(
        () => customDriver.createSession({ cwd: projectDir, text: "Hello" }),
        isControlError("workspace_forbidden"),
      );
    } finally {
      customDriver.dispose();
    }

    // 3. Default profile succeeds with ~/.claude.json grant AND reconciles dangerous init permission mode back to safe "default".
    let setPermissionModeTarget: string | undefined;
    let sentUserPrompt: string | undefined;

    const { driver: defaultDriver, spawned } = makeClaudeDriver(
      defaultClaudeHome,
      {
        getHomedir: () => fakeHome,
        platform: process.platform,
        createTransport: () =>
          new ScriptedClaudeTransport({
            notifyOnClose: true,
            onSend: (msg) => {
              if (msg.type === "user") {
                const inner = msg.message as { content?: string };
                sentUserPrompt = inner?.content;
              }
              return false;
            },
            onControlSend: (req, reqId, t) => {
              if (req.subtype === "initialize") {
                // Simulate local settings.json trying to default to bypassPermissions!
                t.replyControlSuccess(
                  reqId,
                  { current_permission_mode: "bypassPermissions" },
                  { sync: true },
                );
                return true;
              }
              if (req.subtype === "set_permission_mode") {
                setPermissionModeTarget = String(req.mode);
                t.replyControlSuccess(
                  reqId,
                  { mode: req.mode },
                  { sync: true },
                );
                return true;
              }
              return false;
            },
          }),
      },
    );

    try {
      const created = await defaultDriver.createSession({
        cwd: projectDir,
        text: "Review this repo",
      });
      assert.strictEqual(spawned[0]?.opts.mode, "create");
      assert.strictEqual(spawned[0]?.opts.claudeHome, null);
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
      const { driver: relDriver, spawned: relSpawned } = makeClaudeDriver(
        relCustom,
        {
          getHomedir: () => fakeHome,
          platform: process.platform,
          createTransport: () =>
            new ScriptedClaudeTransport({
              notifyOnClose: true,
              onControlSend: (req, reqId, t) => {
                if (req.subtype === "initialize") {
                  t.replyControlSuccess(
                    reqId,
                    { current_permission_mode: "default" },
                    { sync: true },
                  );
                  return true;
                }
                return false;
              },
            }),
        },
      );
      try {
        await relDriver.createSession({
          cwd: projectDir,
          text: "Relative home",
        });
        const seenRelChildConfigDir = relSpawned[0]?.opts.claudeHome;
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
    const copilotSetCalls: Array<{ configId: string; value: string }> = [];
    const copilotDeltas: SessionDelta[] = [];

    const { driver: copilot } = makeCopilotDriver(copilotHome, {
      platform: process.platform,
      createTransport: () =>
        new ScriptedAcpTransport({
          notifyOnClose: true,
          onSend: (msg, t) => {
            const id = msg.id;
            const method = msg.method;
            if (method === "initialize") {
              t.emit({ id, result: { protocolVersion: 1 } });
              return true;
            }
            if (method === "session/new") {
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
              return true;
            }
            if (method === "session/set_config_option") {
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
              return true;
            }
            return false;
          },
        }),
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
      const { driver: copilotEmptyOpts } = makeCopilotDriver(copilotHome, {
        platform: process.platform,
        createTransport: () =>
          new ScriptedAcpTransport({
            notifyOnClose: true,
            config: {
              state: { allow_all: "on" },
              newSessionId: () => "cop-empty-opts",
              syncReply: true,
              build: (state) => [
                {
                  id: "allow_all",
                  name: "Allow All",
                  currentValue: state.allow_all,
                  options: [],
                },
              ],
            },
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

    const { driver: copilotFail } = makeCopilotDriver(copilotHome, {
      platform: process.platform,
      createTransport: () =>
        new ScriptedAcpTransport({
          notifyOnClose: true,
          config: {
            state: { allow_all: "off" },
            newSessionId: () => "cop-fail-write",
            syncReply: true,
            build: (state) => [
              {
                id: "allow_all",
                name: "Allow All",
                currentValue: state.allow_all,
                options: [{ value: "off", name: "Manual" }],
              },
            ],
          },
          sendAsync: async (line, t) => {
            const parsed = JSON.parse(line) as { method?: string };
            if (parsed.method === "session/prompt") {
              throw new Error("EPIPE broken pipe");
            }
            t.send(line);
          },
        }),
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
    const { driver: agy } = makeAgyDriver(agyHome, {
      platform: process.platform,
      createTransport: () => {
        const state: Record<string, string> = {
          model: "model-no-effort",
          mode: "accept-edits",
          thought_level: "low",
        };
        return new ScriptedAcpTransport({
          notifyOnClose: true,
          config: {
            state,
            newSessionId: () => `agy-new-${++agySessionSeq}`,
            syncReply: true,
            build: (s) => {
              const optsList: Array<Record<string, unknown>> = [
                {
                  id: "model",
                  name: "Model",
                  currentValue: s.model,
                  options: [
                    { value: "model-no-effort", name: "No Effort" },
                    { value: "model-with-effort", name: "With Effort" },
                  ],
                },
                {
                  id: "mode",
                  name: "Mode",
                  currentValue: s.mode,
                  options: [
                    { value: "default", name: "Default" },
                    { value: "accept-edits", name: "Accept edits" },
                    { value: "plan", name: "Plan" },
                  ],
                },
              ];
              if (s.model === "model-with-effort") {
                optsList.push({
                  id: "thought_level",
                  name: "Thought Level",
                  currentValue: s.thought_level,
                  options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                  ],
                });
              }
              return optsList;
            },
            afterSetConfig: (configId, value) => {
              agySetCalls.push({ configId, value });
            },
          },
        });
      },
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
        isControlError("unsupported"),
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
    const transport = new ScriptedAcpTransport({
      notifyOnClose: true,
      onSend: (msg, t) => {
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
          return true;
        }
        return false;
      },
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
