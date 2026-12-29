import * as assert from "assert";
import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";

import {
  type ClaudeControlRequestMessage,
  ClaudePreWriteClosedError,
  ClaudePromptWriteError,
  type ClaudeResultMessage,
  ClaudeStreamClient,
  ClaudeStreamError,
  type ClaudeStreamTransport,
  buildClaudeSpawnSpec,
} from "../../agents/drivers/claudeStreamClient";
import { terminateChildProcess } from "../../utils/cliSpawn";

class MockClaudeTransport implements ClaudeStreamTransport {
  readonly pid?: number;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly onSend?: (
    msg: Record<string, unknown>,
    transport: MockClaudeTransport,
  ) => void;

  constructor(
    options: {
      pid?: number;
      onSend?: (
        msg: Record<string, unknown>,
        transport: MockClaudeTransport,
      ) => void;
    } = {},
  ) {
    this.pid = options.pid;
    this.onSend = options.onSend;
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSend?.(parsed, this);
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

  simulateClose(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

suite("ClaudeStreamClient & cliSpawn Test Suite", () => {
  test("buildClaudeSpawnSpec sets CLAUDE_CONFIG_DIR, strips nested env vars, and wraps Windows .cmd", () => {
    const linuxSpec = buildClaudeSpawnSpec("claude", "sess-123", {
      cwd: "/workspace/demo",
      claudeHome: "/custom/claude-home",
      platform: "linux",
      baseEnv: {
        PATH: "/usr/bin",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "cli",
        CLAUDE_CODE_SSE_PORT: "12345",
        KEEP_ME: "ok",
      },
    });

    assert.strictEqual(linuxSpec.command, "claude");
    assert.deepStrictEqual(linuxSpec.args, [
      "-p",
      "--resume",
      "sess-123",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-prompt-tool",
      "stdio",
    ]);

    // `--allow-dangerously-skip-permissions` is opt-in (or implied by bypassPermissions) and never set on noSessionPersistence probes.
    const bypassSpec = buildClaudeSpawnSpec("claude", "sess-123", {
      cwd: "/workspace/demo",
      platform: "linux",
      allowDangerouslySkipPermissions: true,
    });
    assert.ok(bypassSpec.args.includes("--allow-dangerously-skip-permissions"));

    const probeSpec = buildClaudeSpawnSpec("claude", "probe", {
      cwd: "/tmp",
      platform: "linux",
      noSessionPersistence: true,
      allowDangerouslySkipPermissions: true,
      initialModel: "claude-sonnet-5-5",
      initialEffort: "high",
      initialPermissionMode: "plan",
    });
    assert.deepStrictEqual(probeSpec.args, [
      "-p",
      "--no-session-persistence",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-prompt-tool",
      "stdio",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
      "--permission-mode",
      "plan",
    ]);
    assert.strictEqual(linuxSpec.env.CLAUDE_CONFIG_DIR, "/custom/claude-home");
    assert.strictEqual(linuxSpec.env.AGENT_MAESTRO_MANAGED_SESSION, "1");
    assert.strictEqual(linuxSpec.env.CLAUDECODE, undefined);
    assert.strictEqual(linuxSpec.env.CLAUDE_CODE_ENTRYPOINT, undefined);
    assert.strictEqual(linuxSpec.env.CLAUDE_CODE_SSE_PORT, undefined);
    assert.strictEqual(linuxSpec.env.KEEP_ME, "ok");
    assert.strictEqual(linuxSpec.usesWindowsCmdWrapper, undefined);

    // Persisted create stamps CLAUDE_CODE_ENTRYPOINT="podium" even when host had a different value,
    // while read-only noSessionPersistence probes leave it unset.
    const createSpec = buildClaudeSpawnSpec("claude", "sess-new", {
      cwd: "/workspace/demo",
      mode: "create",
      platform: "linux",
      baseEnv: {
        PATH: "/usr/bin",
        CLAUDE_CODE_ENTRYPOINT: "cli",
      },
    });
    assert.strictEqual(createSpec.env.CLAUDE_CODE_ENTRYPOINT, "podium");
    assert.strictEqual(probeSpec.env.CLAUDE_CODE_ENTRYPOINT, undefined);
    const createProbeSpec = buildClaudeSpawnSpec("claude", "sess-probe", {
      cwd: "/workspace/demo",
      mode: "create",
      noSessionPersistence: true,
      platform: "linux",
      baseEnv: {
        PATH: "/usr/bin",
        CLAUDE_CODE_ENTRYPOINT: "cli",
      },
    });
    assert.strictEqual(createProbeSpec.env.CLAUDE_CODE_ENTRYPOINT, undefined);

    const winCreateSpec = buildClaudeSpawnSpec("claude.cmd", "sess-win-new", {
      cwd: "C:\\workspace\\demo",
      mode: "create",
      platform: "win32",
      baseEnv: {
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        Claude_Code_Entrypoint: "cli",
      },
    });
    assert.strictEqual(winCreateSpec.env.Claude_Code_Entrypoint, undefined);
    assert.strictEqual(winCreateSpec.env.CLAUDE_CODE_ENTRYPOINT, "podium");

    const winSpec = buildClaudeSpawnSpec(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd",
      "sess-win",
      {
        cwd: "C:\\workspace\\demo",
        platform: "win32",
        baseEnv: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      },
    );
    assert.strictEqual(winSpec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.strictEqual(winSpec.usesWindowsCmdWrapper, true);
    assert.strictEqual(winSpec.args[0], "/d");
    assert.strictEqual(winSpec.args[1], "/s");
    assert.strictEqual(winSpec.args[2], "/c");
    assert.ok(winSpec.args[3].includes("sess-win"));

    // Windows cmd.exe quoting neutralizes %ENV% expansion with "^%" outside quotes
    const envVarSpec = buildClaudeSpawnSpec("claude.cmd", "id%PATH%end", {
      cwd: "C:\\workspace\\demo",
      platform: "win32",
      baseEnv: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.ok(envVarSpec.args[3].includes('"id"^%"PATH"^%"end"'));

    // Trailing backslash before closing quote is doubled so CommandLineToArgvW
    // does not treat it as an escaped quote; newlines are rejected.
    const trailSpec = buildClaudeSpawnSpec("claude.cmd", "dir with space\\", {
      cwd: "C:\\workspace\\demo",
      platform: "win32",
      baseEnv: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.ok(trailSpec.args[3].includes('"dir with space\\\\"'));
    assert.throws(() =>
      buildClaudeSpawnSpec("claude.cmd", "bad\narg", {
        cwd: "C:\\workspace\\demo",
        platform: "win32",
        baseEnv: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      }),
    );
  });

  test("terminateChildProcess uses taskkill /T /F /PID on Windows .cmd wrappers after grace period", async () => {
    const fakeChild = new EventEmitter() as unknown as ChildProcess & {
      pid: number;
      exitCode: number | null;
      killed: boolean;
      killCalls: Array<NodeJS.Signals | undefined>;
    };
    fakeChild.pid = 7777;
    fakeChild.exitCode = null;
    fakeChild.killed = false;
    fakeChild.killCalls = [];
    fakeChild.kill = ((sig?: NodeJS.Signals) => {
      fakeChild.killCalls.push(sig);
      return true;
    }) as ChildProcess["kill"];

    const taskkillCalls: number[] = [];
    const timer = terminateChildProcess(fakeChild, {
      platform: "win32",
      usesWindowsCmdWrapper: true,
      graceMs: 15,
      runTaskkill: (pid) => {
        taskkillCalls.push(pid);
      },
    });
    assert.ok(timer);
    await new Promise((r) => setTimeout(r, 40));

    assert.deepStrictEqual(taskkillCalls, [7777]);
    assert.strictEqual(fakeChild.killCalls.length, 0);
  });

  test("initialize captures real pid alongside wrapper pid and handles control_request/control_response and result", async () => {
    const receivedControls: ClaudeControlRequestMessage[] = [];
    const receivedCancels: string[] = [];
    const receivedResults: ClaudeResultMessage[] = [];

    const transport = new MockClaudeTransport({
      pid: 1001, // e.g., cmd.exe wrapper PID
      onSend(msg, t) {
        if (msg.type === "control_request") {
          const req = msg.request as Record<string, unknown>;
          if (req.subtype === "initialize") {
            queueMicrotask(() => {
              t.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: msg.request_id,
                  response: { pid: 2002, commands: [] },
                },
              });
            });
          } else if (req.subtype === "interrupt") {
            queueMicrotask(() => {
              t.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: msg.request_id,
                  response: {},
                },
              });
            });
          }
        }
      },
    });

    const client = new ClaudeStreamClient({
      sessionId: "sess-abc",
      cwd: "/workspace/demo",
      transport,
      onControlRequest: (req) => receivedControls.push(req),
      onControlCancel: (reqId) => receivedCancels.push(reqId),
      onResult: (res) => receivedResults.push(res),
    });

    const initRes = await client.connect();
    assert.strictEqual(initRes.pid, 2002);
    assert.deepStrictEqual(client.getOwnedPids().sort(), [1001, 2002]);

    // Matching system/init does not close the client
    transport.emit({
      type: "system",
      subtype: "init",
      session_id: "sess-abc",
    });
    assert.strictEqual(client.isOpen, true);

    const sentUuid = client.sendUserMessage("Hello Claude");
    assert.strictEqual(typeof sentUuid, "string");
    assert.ok(sentUuid.length > 0);
    assert.deepStrictEqual(transport.sent[1], {
      type: "user",
      uuid: sentUuid,
      message: { role: "user", content: "Hello Claude" },
    });

    // Inbound can_use_tool control_request
    transport.emit({
      type: "control_request",
      request_id: "srv-req-1",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "ls" },
      },
    });
    assert.strictEqual(receivedControls.length, 1);
    assert.strictEqual(receivedControls[0].requestId, "srv-req-1");
    assert.strictEqual(receivedControls[0].subtype, "can_use_tool");

    client.respondControlSuccess("srv-req-1", {
      behavior: "allow",
      updatedInput: { command: "ls" },
    });
    assert.deepStrictEqual(transport.sent[2], {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "srv-req-1",
        response: { behavior: "allow", updatedInput: { command: "ls" } },
      },
    });

    await client.sendInterrupt();

    // Inbound control_cancel_request is dispatched cleanly
    transport.emit({
      type: "control_cancel_request",
      request_id: "srv-req-cancelled",
    });
    assert.deepStrictEqual(receivedCancels, ["srv-req-cancelled"]);

    transport.emit({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      session_id: "sess-abc",
    });
    assert.strictEqual(receivedResults.length, 1);
    assert.strictEqual(receivedResults[0].subtype, "success");
    assert.strictEqual(receivedResults[0].isError, false);

    client.close();
  });

  test("closes client and invokes onSessionIdMismatch when system/init reports a different session_id", async () => {
    let mismatchReported: string | undefined;
    let closeReason: string | undefined;

    const transport = new MockClaudeTransport({
      onSend(msg, t) {
        if (msg.type === "control_request") {
          queueMicrotask(() => {
            t.emit({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: { pid: 3003 },
              },
            });
          });
        }
      },
    });

    const client = new ClaudeStreamClient({
      sessionId: "expected-session",
      cwd: "/workspace/demo",
      transport,
      onSessionIdMismatch: (id) => {
        mismatchReported = id;
      },
      onClose: (reason) => {
        closeReason = reason;
      },
    });

    await client.connect();
    transport.emit({
      type: "system",
      subtype: "init",
      session_id: "unexpected-other-session",
    });

    assert.strictEqual(mismatchReported, "unexpected-other-session");
    assert.strictEqual(client.isOpen, false);
    assert.strictEqual(transport.closed, true);
    assert.ok(closeReason?.includes("unexpected session_id"));
  });

  test("automatically sends control_response error for unhandled control_request and rejects pending calls on close/timeout", async () => {
    const transport = new MockClaudeTransport();
    const client = new ClaudeStreamClient({
      sessionId: "sess-err",
      cwd: "/workspace/demo",
      transport,
      requestTimeoutMs: 40,
    });

    // Connect times out cleanly if initialize receives no response
    await assert.rejects(
      client.connect(),
      (err: unknown) =>
        err instanceof ClaudeStreamError && err.message.includes("timed out"),
    );

    // Connected client auto-errors on unhandled inbound control_request and rejects pending calls on close
    const transport2 = new MockClaudeTransport({
      onSend(msg, t) {
        if (
          msg.type === "control_request" &&
          (msg.request as Record<string, unknown>)?.subtype === "initialize"
        ) {
          queueMicrotask(() => {
            t.emit({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: msg.request_id,
                response: { pid: 4004 },
              },
            });
          });
        }
      },
    });
    const client2 = new ClaudeStreamClient({
      sessionId: "sess-err-2",
      cwd: "/workspace/demo",
      transport: transport2,
      requestTimeoutMs: 500,
    });
    await client2.connect();

    transport2.emit({
      type: "control_request",
      request_id: "unhandled-1",
      request: { subtype: "hook_callback" },
    });
    assert.deepStrictEqual(transport2.sent[1], {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: "unhandled-1",
        error: "Unsupported control request: hook_callback",
      },
    });

    const pending = client2.sendInterrupt();
    transport2.simulateClose("EOF");
    await assert.rejects(
      pending,
      (err: unknown) =>
        err instanceof ClaudeStreamError && err.message.includes("EOF"),
    );
  });

  test("default stdio transport handles child exit and stdin EPIPE without crashing host", async () => {
    let closeReason: string | undefined;
    const client = new ClaudeStreamClient({
      sessionId: "sess-epipe",
      cwd: process.cwd(),
      claudeCommand: process.execPath,
      requestTimeoutMs: 500,
      onClose: (reason) => {
        closeReason = reason;
      },
    });

    // Spawning node with claude args exits immediately with non-zero code;
    // connect() must reject cleanly without throwing uncaught stdin EPIPE.
    await assert.rejects(
      client.connect(),
      (err: unknown) => err instanceof ClaudeStreamError,
    );
    assert.strictEqual(client.isOpen, false);
    assert.ok(
      closeReason === undefined || typeof closeReason === "string",
      "close handler either fired cleanly or client closed",
    );
  });

  test("sendUserMessageConfirmed distinguishes pre-write closed from mid-write failure", async () => {
    let asyncMode: "ok" | "pre-closed" | "write-error" = "ok";
    const transport: ClaudeStreamTransport & {
      emit: (obj: Record<string, unknown>) => void;
    } = (() => {
      const base = new MockClaudeTransport({
        onSend(msg, t) {
          if (msg.type === "control_request") {
            queueMicrotask(() => {
              t.emit({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: msg.request_id,
                  response: { pid: 5050 },
                },
              });
            });
          }
        },
      });
      return Object.assign(base, {
        async sendAsync(line: string): Promise<void> {
          if (asyncMode === "pre-closed") {
            throw new ClaudePreWriteClosedError("already closed");
          }
          if (asyncMode === "write-error") {
            throw new Error("EPIPE partway through write");
          }
          base.send(line);
        },
      });
    })();

    const client = new ClaudeStreamClient({
      sessionId: "sess-write-confirm",
      cwd: "/workspace/demo",
      transport,
    });
    await client.connect();

    const okUuid = await client.sendUserMessageConfirmed("hello");
    assert.ok(okUuid.length > 0);

    asyncMode = "pre-closed";
    await assert.rejects(
      () => client.sendUserMessageConfirmed("retry-safe"),
      (err: unknown) => err instanceof ClaudePreWriteClosedError,
    );

    asyncMode = "write-error";
    await assert.rejects(
      () => client.sendUserMessageConfirmed("uncertain"),
      (err: unknown) => err instanceof ClaudePromptWriteError,
    );

    client.close();
    await assert.rejects(
      () => client.sendUserMessageConfirmed("after-close"),
      (err: unknown) => err instanceof ClaudePreWriteClosedError,
    );
  });
});
