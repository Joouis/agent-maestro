import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  CopilotDriver,
  normalizeCopilotEventLine,
  parseCopilotWorkspaceYaml,
} from "../../agents/drivers/copilotDriver";
import { notificationRequests } from "../../agents/interactionSignals";
import type { SessionDelta, SessionStreamEvent } from "../../agents/types";

async function writeCopilotSession(
  copilotHome: string,
  sessionId: string,
  options: {
    yaml?: string;
    events?: unknown[];
    inusePids?: number[];
  } = {},
): Promise<string> {
  const dir = path.join(copilotHome, "session-state", sessionId);
  await fs.mkdir(dir, { recursive: true });
  if (options.yaml !== undefined) {
    await fs.writeFile(path.join(dir, "workspace.yaml"), options.yaml, "utf8");
  }
  if (options.events !== undefined) {
    await fs.writeFile(
      path.join(dir, "events.jsonl"),
      `${options.events.map((e) => JSON.stringify(e)).join("\n")}\n`,
      "utf8",
    );
  }
  for (const pid of options.inusePids ?? []) {
    await fs.writeFile(path.join(dir, `inuse.${pid}.lock`), "", "utf8");
  }
  return dir;
}

suite("CopilotDriver Discovery, Normalizer & Live Tail Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-copilot-driver-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("parses workspace.yaml fields including quoted strings and Windows paths", () => {
    const meta = parseCopilotWorkspaceYaml(
      [
        "id: 11111111-1111-4111-8111-111111111111",
        'cwd: "C:\\\\Users\\\\dev\\\\repo"',
        "name: 'Fix: auth flow'",
        "client_name: copilot-cli",
        "last_client_name: github-copilot-developer",
        "created_at: 2026-12-10T01:00:00.000Z",
        "updated_at: 2026-12-10T01:05:00.000Z",
      ].join("\n"),
    );

    assert.strictEqual(meta.id, "11111111-1111-4111-8111-111111111111");
    assert.strictEqual(meta.cwd, "C:\\Users\\dev\\repo");
    assert.strictEqual(meta.name, "Fix: auth flow");
    assert.strictEqual(meta.clientName, "copilot-cli");
    assert.strictEqual(meta.lastClientName, "github-copilot-developer");
    assert.strictEqual(meta.createdAt, "2026-12-10T01:00:00.000Z");
    assert.strictEqual(meta.updatedAt, "2026-12-10T01:05:00.000Z");
  });

  test("normalizes Copilot events.jsonl records including reasoning, commentary/final phases, tool error objects, shellExecution.exitCode, and permission status", () => {
    const state = {
      seq: 0,
      turnRunning: false,
      pendingPermissionIds: new Set<string>(),
      sawError: false,
    };

    const records = [
      {
        type: "session.start",
        id: "e1",
        timestamp: "2026-12-10T01:00:00.000Z",
        data: {
          sessionId: "sess-1",
          startTime: "2026-12-10T01:00:00.000Z",
          context: { cwd: "/workspace/demo" },
        },
      },
      // Internal memory extraction prompt must be ignored
      {
        type: "user.message",
        id: "e-mem",
        timestamp: "2026-12-10T01:00:00.500Z",
        data: { content: "internal memory", agentMode: "memory" },
      },
      // Real user message
      {
        type: "user.message",
        id: "e2",
        timestamp: "2026-12-10T01:00:01.000Z",
        data: { content: "Inspect files and run pwd" },
      },
      {
        type: "assistant.turn_start",
        id: "e3",
        timestamp: "2026-12-10T01:00:01.100Z",
        data: { turnId: "t1" },
      },
      {
        type: "assistant.message",
        id: "e4",
        timestamp: "2026-12-10T01:00:02.000Z",
        data: {
          messageId: "m1",
          reasoningText: "Let me check the workspace first.",
          content: "Running pwd now.",
          toolRequests: [{ toolCallId: "tc-1", name: "bash" }],
        },
      },
      {
        type: "permission.requested",
        id: "e5",
        timestamp: "2026-12-10T01:00:02.200Z",
        data: { requestId: "perm-1" },
      },
      {
        type: "permission.completed",
        id: "e6",
        timestamp: "2026-12-10T01:00:02.500Z",
        data: { requestId: "perm-1" },
      },
      {
        type: "tool.execution_start",
        id: "e7",
        timestamp: "2026-12-10T01:00:02.600Z",
        data: {
          toolCallId: "tc-1",
          toolName: "bash",
          arguments: { command: "pwd", description: "Print directory" },
        },
      },
      {
        type: "tool.execution_complete",
        id: "e8",
        timestamp: "2026-12-10T01:00:02.900Z",
        data: {
          toolCallId: "tc-1",
          success: true,
          shellExecution: { exitCode: 0 },
          result: {
            content: "/workspace/demo\n<shellId: 1 completed with exit code 0>",
          },
        },
      },
      // Failed tool with object error `{ message, code }`
      {
        type: "tool.execution_start",
        id: "e9",
        timestamp: "2026-12-10T01:00:03.000Z",
        data: {
          toolCallId: "tc-2",
          toolName: "view",
          arguments: { path: "/missing.txt" },
        },
      },
      {
        type: "tool.execution_complete",
        id: "e10",
        timestamp: "2026-12-10T01:00:03.200Z",
        data: {
          toolCallId: "tc-2",
          success: false,
          error: { message: "ENOENT: no such file", code: "ENOENT" },
        },
      },
      // Final assistant message without toolRequests
      {
        type: "assistant.message",
        id: "e11",
        timestamp: "2026-12-10T01:00:04.000Z",
        data: {
          messageId: "m2",
          content: "Done.",
          toolRequests: [],
        },
      },
      {
        type: "assistant.turn_end",
        id: "e12",
        timestamp: "2026-12-10T01:00:04.100Z",
        data: { turnId: "t1" },
      },
    ];

    const events: ReturnType<typeof normalizeCopilotEventLine> = [];
    let sawPendingPermission = false;
    for (const r of records) {
      events.push(...normalizeCopilotEventLine(JSON.stringify(r), state));
      if (state.pendingPermissionIds.has("perm-1")) {
        sawPendingPermission = true;
      }
    }
    assert.strictEqual(sawPendingPermission, true);
    assert.strictEqual(state.pendingPermissionIds.size, 0);

    const userMsgs = events.filter((e) => e.type === "user_message");
    assert.strictEqual(userMsgs.length, 1);
    assert.strictEqual(userMsgs[0].text, "Inspect files and run pwd");

    const thinking = events.filter((e) => e.type === "assistant_thinking");
    assert.strictEqual(thinking.length, 1);
    assert.strictEqual(thinking[0].text, "Let me check the workspace first.");

    const assistantTexts = events.filter((e) => e.type === "assistant_text");
    assert.strictEqual(assistantTexts.length, 2);
    assert.strictEqual(assistantTexts[0].phase, "commentary");
    assert.strictEqual(
      assistantTexts[1].phase,
      undefined,
      "trailing assistant_message without toolRequests leaves phase omitted for TranscriptItem",
    );

    const toolCalls = events.filter((e) => e.type === "tool_call");
    assert.strictEqual(toolCalls.length, 2);
    assert.strictEqual(toolCalls[0].kind, "command");
    assert.strictEqual(toolCalls[0].summary, "pwd");
    assert.strictEqual(toolCalls[1].kind, "file_read");

    const toolResults = events.filter((e) => e.type === "tool_result");
    assert.strictEqual(toolResults.length, 2);
    assert.strictEqual(toolResults[0].exitCode, 0);
    assert.strictEqual(toolResults[0].isError, false);
    assert.strictEqual(toolResults[1].isError, true);
    assert.strictEqual(toolResults[1].output, "ENOENT: no such file");

    const statuses = events
      .filter((e) => e.type === "turn_status")
      .map((e) => e.status);
    assert.deepStrictEqual(statuses, ["running", "idle"]);
  });

  test("distinguishes ask_user, permissions and stale history on a locked session", async () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-000000000012";
    const dir = await writeCopilotSession(tmpDir, id, {
      yaml: "name: Cards\ncwd: /demo\n",
      inusePids: [9001],
      events: [
        { type: "assistant.turn_start", data: { turnId: "t" } },
        {
          type: "tool.execution_start",
          data: {
            toolCallId: "call",
            toolName: "ask_user",
            arguments: { question: "Choose?", choices: ["Blue", "Green"] },
          },
        },
      ],
    });
    const append = async (type: string, data: unknown) =>
      fs.appendFile(
        path.join(dir, "events.jsonl"),
        JSON.stringify({ type, data }) + "\n",
      );
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 9001,
    });
    try {
      const beforeWatch = new Date(Date.now() - 60_000);
      await fs.utimes(path.join(dir, "events.jsonl"), beforeWatch, beforeWatch);
      const session = (await driver.listSessions(10))[0];
      assert.strictEqual(session.status, "waiting_question");
      assert.strictEqual(session.observedRequestId, "call");
      const observed: string[] = [];
      driver.startWatching(
        (delta) => {
          if (delta.session?.observedRequestId) {
            observed.push(delta.session.observedRequestId);
          }
        },
        () => {},
      );
      // Join the initial scan so a delayed first upsert cannot escape the assertion.
      const watcher = driver as unknown as { triggerRescan(): Promise<void> };
      await watcher.triggerRescan();
      assert.deepStrictEqual(observed, []);
      assert.ok(!session.pendingInteractions?.length);
      await append("tool.execution_complete", {
        toolCallId: "call",
        success: true,
        result: { content: "User selected: Blue" },
      });
      assert.strictEqual((await driver.getSession(id))?.status, "running");
      await append("permission.requested", {
        requestId: "p",
        permissionRequest: { kind: "extension-permission-access" },
      });
      assert.strictEqual(
        (await driver.getSession(id))?.status,
        "waiting_approval",
      );
      await watcher.triggerRescan();
      assert.deepStrictEqual(observed, ["p"]);
      await append("permission.requested", { requestId: "p2" });
      await watcher.triggerRescan();
      assert.deepStrictEqual(
        notificationRequests((await driver.getSession(id))!).map(
          (i) => i.requestId,
        ),
        ["observed:waiting_approval:p", "observed:waiting_approval:p2"],
      );
      await append("permission.completed", { requestId: "p2" });
      driver.stopWatching();
      await append("permission.completed", {
        requestId: "p",
        decisionSource: "host_policy",
        result: { kind: "approved" },
      });
      await append("tool.execution_start", {
        toolCallId: "other",
        toolName: "ask_user",
        mcpServerName: "third-party",
        arguments: { question: "Ignore?" },
      });
      assert.strictEqual((await driver.getSession(id))?.status, "running");
      const events = await driver.getEvents(id, 0);
      assert.ok(
        events.some(
          (e) =>
            e.type === "tool_result" &&
            e.approval?.decision === "accepted" &&
            e.approval.byPolicy,
        ),
      );
      await append("assistant.turn_end", {});
      assert.strictEqual((await driver.getSession(id))?.status, "idle");
    } finally {
      driver.dispose();
    }
  });

  test("normalizes structured ask_user forms and attaches human_response.recorded field values to tool_result", () => {
    const state: Parameters<typeof normalizeCopilotEventLine>[1] = {
      seq: 0,
      turnRunning: false,
      pendingPermissionIds: new Set<string>(),
      sawError: false,
    };
    const formArgs = {
      message: "Confirm release settings",
      requestedSchema: {
        type: "object",
        properties: {
          color: {
            type: "string",
            title: "Color",
            oneOf: [
              { const: "blue", title: "Sky Blue" },
              { const: "green", title: "Forest Green" },
            ],
          },
          checks: {
            type: "array",
            title: "Checks",
            items: { type: "string", enum: ["lint", "test"] },
          },
          confirm: {
            type: "boolean",
            title: "Proceed?",
          },
        },
      },
    };
    const lines = [
      { type: "assistant.turn_start", data: { turnId: "0" } },
      {
        type: "tool.execution_start",
        data: {
          toolCallId: "call_form_1",
          toolName: "ask_user",
          arguments: formArgs,
          turnId: "0",
        },
      },
      {
        type: "human_response.recorded",
        data: {
          toolCallId: "call_form_1",
          response: {
            responseKind: "ask_user",
            ...formArgs,
            content: {
              color: "blue",
              checks: ["lint", "test"],
              confirm: true,
            },
          },
        },
      },
      {
        type: "tool.execution_complete",
        data: {
          toolCallId: "call_form_1",
          turnId: "0",
          success: true,
          result: {
            content:
              "User responded: color=blue, checks=lint, test, confirm=true",
          },
        },
      },
      // Cancelled form with populated default content must NOT attach questionAnswers.
      {
        type: "tool.execution_start",
        data: {
          toolCallId: "call_form_2",
          toolName: "ask_user",
          arguments: formArgs,
          turnId: "0",
        },
      },
      {
        type: "human_response.recorded",
        data: {
          toolCallId: "call_form_2",
          response: {
            responseKind: "ask_user",
            ...formArgs,
            action: "cancel",
            content: {
              color: "blue",
              checks: ["lint"],
              confirm: false,
            },
          },
        },
      },
      {
        type: "tool.execution_complete",
        data: {
          toolCallId: "call_form_2",
          turnId: "0",
          success: true,
          result: { content: "User cancelled the request." },
        },
      },
      // Partial response omitting an optional field (Copilot CLI omits `required` in human_response.recorded).
      {
        type: "tool.execution_start",
        data: {
          toolCallId: "call_form_3",
          toolName: "ask_user",
          arguments: {
            ...formArgs,
            requestedSchema: {
              ...formArgs.requestedSchema,
              required: ["color"],
            },
          },
          turnId: "0",
        },
      },
      {
        type: "human_response.recorded",
        data: {
          toolCallId: "call_form_3",
          response: {
            responseKind: "ask_user",
            ...formArgs,
            action: "accept",
            content: {
              color: "green",
            },
          },
        },
      },
      {
        type: "tool.execution_complete",
        data: {
          toolCallId: "call_form_3",
          turnId: "0",
          success: true,
          result: { content: "User responded: color=green" },
        },
      },
    ];
    const events: ReturnType<typeof normalizeCopilotEventLine> = [];
    for (const r of lines) {
      events.push(...normalizeCopilotEventLine(JSON.stringify(r), state));
    }
    const results = events.filter((e) => e.type === "tool_result");
    assert.strictEqual(results.length, 3);
    assert.deepStrictEqual(
      { ...results[0].questionAnswers },
      {
        color: "Sky Blue",
        checks: "lint, test",
        confirm: "Yes",
      },
    );
    assert.strictEqual(results[1].questionAnswers, undefined);
    assert.deepStrictEqual(
      { ...results[2].questionAnswers },
      {
        color: "Forest Green",
      },
    );
    assert.strictEqual(state.questionId, undefined);
  });

  test("discovers real Copilot sessions, skips empty vscode-agent-host stubs and zero-message files, uses max(yaml, mtime), and detects inuse.<pid>.lock", async () => {
    const validId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const emptyStubId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    const zeroMsgId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc3";

    // Real session with live external PID lock (pid 9001) and stale lock (pid 9002).
    const validDir = await writeCopilotSession(tmpDir, validId, {
      yaml: [
        `id: ${validId}`,
        "cwd: /workspace/demo",
        "name: Copilot real session",
        "client_name: github/cli",
        "last_client_name: github/sdk-cli",
        "created_at: 2026-12-10T01:00:00.000Z",
        "updated_at: 2026-12-10T01:00:05.000Z",
      ].join("\n"),
      events: [
        {
          type: "session.start",
          id: "s0",
          timestamp: "2026-12-10T01:00:00.000Z",
          data: { context: { cwd: "/workspace/demo" } },
        },
        {
          type: "user.message",
          id: "u1",
          timestamp: "2026-12-10T01:00:01.000Z",
          data: { content: "Hello Copilot" },
        },
      ],
      inusePids: [9001, 9002],
    });
    // Set mtime newer than workspace.yaml updated_at so max(yaml, mtime) chooses mtime.
    const newerTs = new Date("2026-12-10T02:00:00.000Z");
    await fs.utimes(path.join(validDir, "events.jsonl"), newerTs, newerTs);

    // Empty vscode-agent-host dir with workspace.yaml only (no events.jsonl).
    await writeCopilotSession(tmpDir, emptyStubId, {
      yaml: `id: ${emptyStubId}\ncwd: /workspace/demo\nclient_name: vscode-agent-host\n`,
    });

    // Zero-message events.jsonl (only session.start, no user/assistant messages).
    await writeCopilotSession(tmpDir, zeroMsgId, {
      yaml: `id: ${zeroMsgId}\ncwd: /workspace/demo\n`,
      events: [
        {
          type: "session.start",
          id: "s0",
          timestamp: "2026-12-10T01:00:00.000Z",
          data: { context: { cwd: "/workspace/demo" } },
        },
      ],
    });

    const alivePids = new Set<number>([9001]);
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      checkCliAvailable: async () => true,
      getCliVersion: async () => "1.0.124",
      isPidAlive: (pid) => alivePids.has(pid),
    });

    try {
      const info = await driver.probe();
      assert.strictEqual(info.id, "copilot");
      assert.strictEqual(info.installed, true);
      assert.strictEqual(info.cliAvailable, true);
      assert.strictEqual(info.cliVersion, "1.0.124");
      assert.strictEqual(info.storageReadable, true);
      assert.strictEqual(info.sessionCount, 1);

      const sessions = await driver.listSessions(20);
      assert.strictEqual(sessions.length, 1);
      assert.strictEqual(sessions[0].id, `copilot:${validId}`);
      assert.strictEqual(sessions[0].title, "Copilot real session");
      assert.strictEqual(sessions[0].source, "sdk");
      assert.strictEqual(sessions[0].updatedAt, "2026-12-10T02:00:00.000Z");
      assert.strictEqual(sessions[0].lockState, "busy");
      assert.strictEqual(sessions[0].capabilities.sendMessage, false);

      // Once PID 9001 exits (leaving only stale lock files), session unlocks immediately.
      alivePids.clear();
      const refreshed = await driver.getSession(validId);
      assert.strictEqual(refreshed?.lockState, "available");
      assert.strictEqual(refreshed?.capabilities.sendMessage, true);
    } finally {
      driver.dispose();
    }
  });

  test("degrades gracefully to watch-only on cross-OS mounts and tails live appends + truncation", async () => {
    const sessId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd4";
    const dir = await writeCopilotSession(tmpDir, sessId, {
      yaml: `id: ${sessId}\ncwd: /workspace/demo\n`,
      events: [
        {
          type: "user.message",
          id: "u1",
          timestamp: "2026-12-10T03:00:00.000Z",
          data: { content: "Initial message" },
        },
      ],
    });

    // Uninstalled Copilot on a cross-OS path emits no warnings.
    const uninstalledCrossOs = new CopilotDriver({
      getCopilotHome: () => "/mnt/c/Users/dev/nonexistent-copilot-home",
      platform: "linux",
      checkCliAvailable: async () => false,
    });
    const uninstalledProbe = await uninstalledCrossOs.probe();
    assert.strictEqual(uninstalledProbe.installed, false);
    assert.deepStrictEqual(uninstalledProbe.warnings, []);
    uninstalledCrossOs.dispose();

    // Unreadable / non-traversable session-state directory (chmod 0400) reports storageReadable: false with warning (POSIX non-root).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const restrictedHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-copilot-perm-"),
      );
      const restrictedState = path.join(restrictedHome, "session-state");
      await fs.mkdir(restrictedState, { recursive: true });
      await fs.chmod(restrictedState, 0o400);
      try {
        const permDriver = new CopilotDriver({
          getCopilotHome: () => restrictedHome,
          checkCliAvailable: async () => true,
        });
        try {
          const permProbe = await permDriver.probe();
          assert.strictEqual(permProbe.installed, true);
          assert.strictEqual(permProbe.storageReadable, false);
          assert.ok(
            permProbe.warnings.some((w) =>
              w.includes("Unable to read Copilot session storage"),
            ),
          );
        } finally {
          permDriver.dispose();
        }
      } finally {
        await fs.chmod(restrictedState, 0o755);
        await fs.rm(restrictedHome, { recursive: true, force: true });
      }
    }

    // Regular file at session-state path must emit not-a-directory warning.
    const fileCopilotHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-copilot-file-"),
    );
    try {
      await fs.writeFile(
        path.join(fileCopilotHome, "session-state"),
        "not-a-dir",
      );
      const fileDriver = new CopilotDriver({
        getCopilotHome: () => fileCopilotHome,
        checkCliAvailable: async () => true,
      });
      try {
        const fileProbe = await fileDriver.probe();
        assert.strictEqual(fileProbe.storageReadable, false);
        assert.ok(
          fileProbe.warnings.some((w) => w.includes("not a directory")),
        );
      } finally {
        fileDriver.dispose();
      }
    } finally {
      await fs.rm(fileCopilotHome, { recursive: true, force: true });
    }

    // Bidirectional cross-OS probe disables sendMessage with warning (Linux /mnt/<drive> & Windows UNC WSL).
    const crossOsLinux = new CopilotDriver({
      getCopilotHome: () => "/mnt/c/Users/dev/.copilot",
      platform: "linux",
      checkCliAvailable: async () => true,
    });
    const crossProbeLinux = await crossOsLinux.probe();
    assert.strictEqual(crossProbeLinux.capabilities.sendMessage, false);
    assert.ok(crossProbeLinux.warnings.some((w) => w.includes("cross-OS")));
    crossOsLinux.dispose();

    const crossOsWin = new CopilotDriver({
      getCopilotHome: () => "\\\\wsl.localhost\\Ubuntu\\home\\dev\\.copilot",
      platform: "win32",
      checkCliAvailable: async () => true,
    });
    const crossProbeWin = await crossOsWin.probe();
    assert.strictEqual(crossProbeWin.capabilities.sendMessage, false);
    assert.ok(crossProbeWin.warnings.some((w) => w.includes("cross-OS")));
    crossOsWin.dispose();

    // Live tail appends & truncation reset.
    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      pollIntervalMs: 30,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
    });
    const deltas: SessionDelta[] = [];
    const streamEvents: SessionStreamEvent[] = [];

    try {
      await driver.listSessions(10);
      driver.startWatching(
        (d) => deltas.push(d),
        (_nativeId, ev) => streamEvents.push(ev),
      );
      driver.watchSession(sessId);

      await fs.appendFile(
        path.join(dir, "events.jsonl"),
        `${JSON.stringify({
          type: "assistant.message",
          id: "a1",
          timestamp: "2026-12-10T03:00:05.000Z",
          data: { messageId: "m1", content: "Live reply", toolRequests: [] },
        })}\n`,
        "utf8",
      );

      await new Promise((r) => setTimeout(r, 120));
      assert.ok(
        streamEvents.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text === "Live reply",
        ),
        "expected appended assistant_text event",
      );

      // Truncate file to trigger reset.
      await fs.writeFile(
        path.join(dir, "events.jsonl"),
        `${JSON.stringify({
          type: "user.message",
          id: "u-reset",
          timestamp: "2026-12-10T03:00:10.000Z",
          data: { content: "Reset" },
        })}\n`,
        "utf8",
      );
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(
        streamEvents.some((e) => e.kind === "reset"),
        "expected reset event after truncation",
      );
    } finally {
      driver.dispose();
    }
  });

  test("isolates an unreadable oversized session across probe(), listSessions(), and live rescan while keeping healthy sessions visible", async () => {
    const goodId = "11111111-1111-4111-8111-111111111111";
    const badId = "22222222-2222-4222-8222-222222222222";
    const goodDir = path.join(tmpDir, "session-state", goodId);
    const badDir = path.join(tmpDir, "session-state", badId);
    await fs.mkdir(goodDir, { recursive: true });
    await fs.mkdir(badDir, { recursive: true });

    await fs.writeFile(
      path.join(goodDir, "workspace.yaml"),
      `cwd: /repo/good\nname: Healthy Copilot\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(goodDir, "events.jsonl"),
      `${JSON.stringify({
        type: "user.message",
        id: "u-good",
        timestamp: "2026-12-10T04:00:00.000Z",
        data: { content: "Hello healthy session" },
      })}\n`,
      "utf8",
    );

    await fs.writeFile(
      path.join(badDir, "workspace.yaml"),
      `cwd: /repo/bad\nname: Huge Copilot\n`,
      "utf8",
    );
    // Exceed injected `maxUnreadBytes: 512` to simulate a multi-gigabyte file.
    await fs.writeFile(
      path.join(badDir, "events.jsonl"),
      `${JSON.stringify({
        type: "user.message",
        id: "u-bad",
        timestamp: "2026-12-10T04:00:05.000Z",
        data: { content: "X".repeat(1024) },
      })}\n`,
      "utf8",
    );

    // Ensure badDir has a newer mtime so it is scanned FIRST in probe, listSessions, and rescan.
    const nowSec = Date.now() / 1000;
    await fs.utimes(
      path.join(goodDir, "events.jsonl"),
      nowSec - 10,
      nowSec - 10,
    );
    await fs.utimes(path.join(badDir, "events.jsonl"), nowSec, nowSec);

    const driver = new CopilotDriver({
      getCopilotHome: () => tmpDir,
      pollIntervalMs: 30,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      tailerOptions: { maxUnreadBytes: 512 },
    });

    try {
      const probe = await driver.probe();
      assert.strictEqual(probe.installed, true);
      assert.strictEqual(probe.storageReadable, true);
      assert.strictEqual(probe.sessionCount, 1);
      assert.ok(
        probe.warnings.some((w) =>
          w.includes("1 Copilot session could not be read"),
        ),
        `expected per-session warning, got: ${JSON.stringify(probe.warnings)}`,
      );
      assert.ok(
        !probe.warnings.some((w) =>
          w.includes("Unable to read Copilot session storage"),
        ),
      );

      const sessions = await driver.listSessions(10);
      assert.strictEqual(sessions.length, 1);
      assert.strictEqual(sessions[0]?.nativeId, goodId);

      // Direct getEvents on an oversized transcript must not throw uncaught JsonlTailLimitError;
      // background runtime baseline initialization must degrade cleanly to baselineUnverified = true.
      const badEvents = await driver.getEvents(badId, 0);
      assert.deepStrictEqual(badEvents, []);
      await (
        driver as unknown as {
          initBackgroundRuntimeTracker(
            id: string,
            isNew: boolean,
          ): Promise<void>;
        }
      ).initBackgroundRuntimeTracker(badId, false);
      const badBgState = (
        driver as unknown as {
          backgroundTrackers: Map<
            string,
            { baselineUnverified: boolean; lastObservedLineCount: number }
          >;
        }
      ).backgroundTrackers.get(badId);
      assert.ok(
        badBgState,
        "expected background tracker for oversized session",
      );
      assert.strictEqual(badBgState.baselineUnverified, true);
      assert.strictEqual(
        badBgState.lastObservedLineCount,
        Number.MAX_SAFE_INTEGER,
      );

      // Rescan (WITHOUT calling watchSession on goodId, so only triggerRescan drives updates)
      // must continue past `badId` (which sorts FIRST because it has the newer mtime)
      // and emit a session_upsert delta for `goodId`.
      const rescanDeltas: SessionDelta[] = [];
      driver.startWatching(
        (delta) => rescanDeltas.push(delta),
        () => undefined,
      );
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(
        rescanDeltas.some(
          (d) => d.type === "session_upsert" && d.session?.nativeId === goodId,
        ),
        "expected initial triggerRescan to continue past newest failing session and emit healthy session",
      );
      assert.strictEqual(
        rescanDeltas.some(
          (d) => d.type === "session_upsert" && d.session?.nativeId === badId,
        ),
        false,
        "unreadable oversized session must not be resurrected by triggerRescan upserts",
      );
      rescanDeltas.length = 0;

      await fs.appendFile(
        path.join(goodDir, "events.jsonl"),
        `${JSON.stringify({
          type: "assistant.message",
          id: "a-good",
          timestamp: "2026-12-10T04:00:10.000Z",
          data: {
            messageId: "m-good",
            content: "Still alive",
            toolRequests: [],
          },
        })}\n`,
        "utf8",
      );
      // Keep `badDir` strictly newer so `badId` remains ordered ahead of `goodId` in the rescan loop.
      const afterAppendSec = Date.now() / 1000;
      await fs.utimes(
        path.join(badDir, "events.jsonl"),
        afterAppendSec + 5,
        afterAppendSec + 5,
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(
        rescanDeltas.some(
          (d) => d.type === "session_upsert" && d.session?.nativeId === goodId,
        ),
        "expected subsequent triggerRescan to continue past failing session and emit update for healthy session",
      );

      // Healthy session that later appends > maxUnreadBytes stays visible in listSessions()
      // (consistent with live updates), reports a probe() warning, clears stale history on
      // oversized inode replacement, and recovers after truncation below the limit.
      await fs.appendFile(
        path.join(goodDir, "events.jsonl"),
        `${JSON.stringify({
          type: "assistant.message",
          id: "a-huge-append",
          timestamp: "2026-12-10T04:00:15.000Z",
          data: {
            messageId: "m-huge-append",
            content: "Y".repeat(1024),
            toolRequests: [],
          },
        })}\n`,
        "utf8",
      );
      const afterOversizedAppendList = await driver.listSessions(10);
      assert.strictEqual(
        afterOversizedAppendList.some((s) => s.nativeId === goodId),
        true,
        "previously readable session must stay listed after an oversized incremental append",
      );
      const afterOversizedAppendProbe = await driver.probe();
      assert.ok(
        afterOversizedAppendProbe.warnings.some((w) =>
          w.includes("2 Copilot sessions could not be read"),
        ),
        `expected probe warning for both badId and oversized goodId append, got: ${JSON.stringify(afterOversizedAppendProbe.warnings)}`,
      );

      // Atomic inode replacement whose full reread exceeds maxUnreadBytes must invalidate
      // obsolete events from the replaced file and emit a reset rather than serving stale history.
      // Attach onEventCb via startWatching (without calling stopWatching, which clears activeTails)
      // and watch goodId so the active tail holds the pre-replacement inode & cached events.
      const streamResets: string[] = [];
      driver.startWatching(
        (delta) => rescanDeltas.push(delta),
        (nativeId, ev) => {
          if (ev.kind === "reset") {
            streamResets.push(nativeId);
          }
        },
      );
      driver.watchSession(goodId);
      const replacementPath = path.join(goodDir, "events.jsonl.replacement");
      await fs.writeFile(
        replacementPath,
        `${JSON.stringify({
          type: "user.message",
          id: "u-replaced-oversized",
          timestamp: "2026-12-10T04:00:20.000Z",
          data: { content: "R".repeat(1024) },
        })}\n`,
        "utf8",
      );
      await fs.rename(replacementPath, path.join(goodDir, "events.jsonl"));
      // Poll until the active replacement is observed (avoiding contention with
      // the 30ms rescan loop that may have sampled pre-rename state).
      let eventsAfterOversizedReplace = await driver.getEvents(goodId, 0);
      const replaceDeadline = Date.now() + 1_000;
      while (
        (eventsAfterOversizedReplace.length > 0 ||
          !streamResets.includes(goodId) ||
          !rescanDeltas.some(
            (d) =>
              d.type === "session_removed" &&
              d.sessionId === `copilot:${goodId}`,
          )) &&
        Date.now() < replaceDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
        eventsAfterOversizedReplace = await driver.getEvents(goodId, 0);
      }
      assert.deepStrictEqual(
        eventsAfterOversizedReplace,
        [],
        "failed oversized inode replacement must clear obsolete events from the old file",
      );
      assert.ok(
        streamResets.includes(goodId),
        "failed oversized inode replacement must emit a stream reset to watchers",
      );
      assert.ok(
        rescanDeltas.some(
          (d) =>
            d.type === "session_removed" && d.sessionId === `copilot:${goodId}`,
        ),
        "transitioning a previously visible session to hidden unreadable must emit session_removed",
      );

      // Once truncated/rewritten back under maxUnreadBytes, reading recovers cleanly.
      await fs.writeFile(
        path.join(goodDir, "events.jsonl"),
        `${JSON.stringify({
          type: "user.message",
          id: "u-recovered",
          timestamp: "2026-12-10T04:00:25.000Z",
          data: { content: "Recovered cleanly" },
        })}\n`,
        "utf8",
      );
      let recoveredEvents = await driver.getEvents(goodId, 0);
      const recoverDeadline = Date.now() + 1_000;
      while (recoveredEvents.length !== 1 && Date.now() < recoverDeadline) {
        await new Promise((r) => setTimeout(r, 15));
        recoveredEvents = await driver.getEvents(goodId, 0);
      }
      assert.strictEqual(recoveredEvents.length, 1);
      assert.strictEqual(recoveredEvents[0]?.type, "user_message");
      assert.strictEqual(recoveredEvents[0]?.text, "Recovered cleanly");
      const recoveredList = await driver.listSessions(10);
      assert.strictEqual(
        recoveredList.some((s) => s.nativeId === goodId),
        true,
      );

      // A session whose initial live upsert was suppressed by the stale
      // observed-request guard must still be tracked as visible so a subsequent
      // transition to hidden unreadable emits `session_removed`.
      const staleReqId = "44444444-4444-4444-8444-444444444444";
      const staleReqDir = path.join(tmpDir, "session-state", staleReqId);
      await fs.mkdir(staleReqDir, { recursive: true });
      await fs.writeFile(
        path.join(staleReqDir, "workspace.yaml"),
        `cwd: /repo/stale-req\nname: Stale Request Session\n`,
        "utf8",
      );
      const staleReqEventsPath = path.join(staleReqDir, "events.jsonl");
      await fs.writeFile(
        staleReqEventsPath,
        `${JSON.stringify({
          type: "assistant.turn_start",
          id: "turn-stale-req",
          timestamp: "2026-12-10T03:00:00.000Z",
          data: { turnId: "t-stale" },
        })}\n${JSON.stringify({
          type: "tool.execution_start",
          id: "t-stale-ask",
          timestamp: "2026-12-10T03:00:01.000Z",
          data: {
            toolCallId: "ask-stale-1",
            toolName: "ask_user",
            arguments: { question: "Continue?" },
          },
        })}\n`,
        "utf8",
      );
      // Set mtime strictly before startWatching's `watchingSince` so the initial
      // emitSessionUpdate suppresses the stale observedRequestId alert.
      const beforeWatch = new Date(Date.now() - 60_000);
      await fs.utimes(staleReqEventsPath, beforeWatch, beforeWatch);
      await fs.writeFile(
        path.join(staleReqDir, `inuse.${process.pid}.lock`),
        "",
        "utf8",
      );
      const staleDeltas: SessionDelta[] = [];
      const staleDriver = new CopilotDriver({
        getCopilotHome: () => tmpDir,
        checkCliAvailable: async () => true,
        isPidAlive: () => true,
        pollIntervalMs: 30,
        tailerOptions: { maxUnreadBytes: 512 },
      });
      try {
        const listedStale = await staleDriver.listSessions(10);
        const staleSession = listedStale.find((s) => s.nativeId === staleReqId);
        assert.strictEqual(staleSession?.observedRequestId, "ask-stale-1");
        staleDriver.startWatching(
          (delta) => staleDeltas.push(delta),
          () => undefined,
        );
        await (
          staleDriver as unknown as { triggerRescan(): Promise<void> }
        ).triggerRescan();
        assert.strictEqual(
          staleDeltas.some(
            (d) =>
              d.type === "session_upsert" &&
              d.sessionId === `copilot:${staleReqId}`,
          ),
          false,
          "initial stale observedRequestId alert should remain suppressed",
        );
        // Replace with an oversized transcript -> must emit session_removed.
        const staleTmp = path.join(staleReqDir, "events.jsonl.tmp");
        await fs.writeFile(
          staleTmp,
          `${JSON.stringify({
            type: "user.message",
            id: "u-stale-huge",
            timestamp: "2026-12-10T04:30:00.000Z",
            data: { content: "X".repeat(1024) },
          })}\n`,
          "utf8",
        );
        await fs.rename(staleTmp, staleReqEventsPath);
        const staleRemoveDeadline = Date.now() + 1_000;
        while (
          !staleDeltas.some(
            (d) =>
              d.type === "session_removed" &&
              d.sessionId === `copilot:${staleReqId}`,
          ) &&
          Date.now() < staleRemoveDeadline
        ) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(
          staleDeltas.some(
            (d) =>
              d.type === "session_removed" &&
              d.sessionId === `copilot:${staleReqId}`,
          ),
          "session with suppressed initial stale-request alert must still emit session_removed when hidden",
        );
      } finally {
        staleDriver.dispose();
      }
    } finally {
      driver.dispose();
    }

    // D-02 driver-level check: a historical oversized line skipped BEFORE the managed
    // runtime baseline keeps cursor verification & post-baseline task tracking working,
    // while an oversized line skipped AFTER baseline flags `postBaselineSkippedLines`.
    const skipHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-copilot-skip-"),
    );
    try {
      const skipId = "33333333-3333-4333-8333-333333333333";
      const skipDir = path.join(skipHome, "session-state", skipId);
      await fs.mkdir(skipDir, { recursive: true });
      await fs.writeFile(
        path.join(skipDir, "workspace.yaml"),
        `cwd: /repo/skip\nname: Skip Test\n`,
        "utf8",
      );
      await fs.writeFile(
        path.join(skipDir, "events.jsonl"),
        `${JSON.stringify({
          type: "user.message",
          id: "u1",
          timestamp: "2026-12-10T04:00:00.000Z",
          data: { content: "Hi" },
        })}\n${JSON.stringify({
          type: "tool.execution_complete",
          id: "huge-old",
          timestamp: "2026-12-10T04:00:01.000Z",
          data: {
            toolCallId: "old",
            success: true,
            result: { content: "A".repeat(400) },
          },
        })}\n`,
        "utf8",
      );
      const skipDriver = new CopilotDriver({
        getCopilotHome: () => skipHome,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
        tailerOptions: { maxLineBytes: 256 },
      });
      try {
        // Initialize runtime tracker over a file with a historical skipped line.
        await (
          skipDriver as unknown as {
            initBackgroundRuntimeTracker(
              id: string,
              isNew: boolean,
            ): Promise<void>;
          }
        ).initBackgroundRuntimeTracker(skipId, false);
        const bgState = (
          skipDriver as unknown as {
            backgroundTrackers: Map<
              string,
              {
                lastObservedLineCount: number;
                baselineUnverified: boolean;
                baselineSkippedLines?: number;
                postBaselineSkippedLines: boolean;
              }
            >;
          }
        ).backgroundTrackers.get(skipId)!;
        assert.strictEqual(bgState.baselineUnverified, false);
        assert.strictEqual(bgState.lastObservedLineCount, 2);
        assert.strictEqual(bgState.baselineSkippedLines, 1);
        assert.strictEqual(bgState.postBaselineSkippedLines, false);

        // Append a post-baseline oversized line and re-poll -> flags postBaselineSkippedLines.
        await fs.appendFile(
          path.join(skipDir, "events.jsonl"),
          `${JSON.stringify({
            type: "tool.execution_complete",
            id: "huge-new",
            timestamp: "2026-12-10T04:00:05.000Z",
            data: {
              toolCallId: "new",
              success: true,
              result: { content: "B".repeat(400) },
            },
          })}\n`,
          "utf8",
        );
        const tail = (
          skipDriver as unknown as {
            activeTails: Map<string, unknown>;
          }
        ).activeTails.get(skipId)!;
        // Simulate active runtime presence so pollTailInternal updates bgState.
        (
          skipDriver as unknown as {
            managed: { hasRuntime: (id: string) => boolean };
          }
        ).managed.hasRuntime = () => true;
        const polled = await (
          skipDriver as unknown as {
            pollTail(t: unknown, emit: boolean): Promise<boolean>;
          }
        ).pollTail(tail, false);
        assert.strictEqual(polled, true);
        assert.strictEqual(bgState.lastObservedLineCount, 3);
        assert.strictEqual(bgState.postBaselineSkippedLines, true);
      } finally {
        skipDriver.dispose();
      }
    } finally {
      await fs.rm(skipHome, { recursive: true, force: true });
    }

    // Fresh CLI install with missing session-state dir reports storageMissing: true and zero warnings.
    const freshHome = path.join(tmpDir, "fresh-copilot-home");
    const freshDriver = new CopilotDriver({
      getCopilotHome: () => freshHome,
      checkCliAvailable: async () => true,
    });
    try {
      const freshProbe = await freshDriver.probe();
      assert.strictEqual(freshProbe.installed, true);
      assert.strictEqual(freshProbe.storageReadable, false);
      assert.strictEqual(freshProbe.storageMissing, true);
      assert.deepStrictEqual(freshProbe.warnings, []);
    } finally {
      freshDriver.dispose();
    }
  });
});
