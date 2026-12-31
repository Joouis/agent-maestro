import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  AcpClient,
  type AcpPermissionRequest,
  AcpRpcError,
  type AcpTransport,
} from "../../agents/drivers/acpClient";
import {
  parseAcpConfigOptionsList,
  parseAcpLoadConfigState,
  stripModelPricingText,
} from "../../agents/drivers/acpConfigOptions";
import {
  isCrossOsMount,
  isSafeNativeId,
} from "../../agents/drivers/pathSafety";
import { buildCliSpawnSpec } from "../../utils/cliSpawn";

class MockAcpTransport implements AcpTransport {
  readonly pid?: number;
  readonly usesWindowsCmdWrapper?: boolean;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly onSend?: (
    msg: Record<string, unknown>,
    transport: MockAcpTransport,
  ) => void;

  constructor(
    options: {
      pid?: number;
      usesWindowsCmdWrapper?: boolean;
      onSend?: (
        msg: Record<string, unknown>,
        transport: MockAcpTransport,
      ) => void;
    } = {},
  ) {
    this.pid = options.pid;
    this.usesWindowsCmdWrapper = options.usesWindowsCmdWrapper;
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

  emitRaw(line: string): void {
    this.lineHandler?.(line);
  }

  simulateClose(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

suite("AcpClient & PathSafety Test Suite", () => {
  test("pathSafety validates native IDs and detects cross-OS mounts bidirectionally", () => {
    assert.strictEqual(isSafeNativeId("abc123-def_456.789"), true);
    assert.strictEqual(isSafeNativeId(""), false);
    assert.strictEqual(isSafeNativeId("."), false);
    assert.strictEqual(isSafeNativeId(".."), false);
    assert.strictEqual(isSafeNativeId("a..b"), false);
    assert.strictEqual(isSafeNativeId("../secret"), false);
    assert.strictEqual(isSafeNativeId("nested/id"), false);
    assert.strictEqual(isSafeNativeId("id\\bad"), false);

    assert.strictEqual(
      isCrossOsMount("/mnt/c/Users/dev/.copilot", "linux"),
      true,
    );
    assert.strictEqual(isCrossOsMount("/home/dev/.copilot", "linux"), false);
    assert.strictEqual(
      isCrossOsMount("\\\\wsl$\\Ubuntu\\home\\dev\\.copilot", "win32"),
      true,
    );
    assert.strictEqual(
      isCrossOsMount("\\\\wsl.localhost\\Ubuntu\\home\\dev", "win32"),
      true,
    );
    assert.strictEqual(
      isCrossOsMount("C:\\Users\\dev\\.copilot", "win32"),
      false,
    );
  });

  test("buildCliSpawnSpec passes setEnv and wraps Windows .cmd commands for ACP CLIs", () => {
    const linuxSpec = buildCliSpawnSpec("copilot", ["--acp"], {
      cwd: "/workspace/demo",
      platform: "linux",
      baseEnv: { PATH: "/usr/bin" },
      setEnv: { COPILOT_HOME: "/tmp/custom-copilot" },
    });
    assert.strictEqual(linuxSpec.command, "copilot");
    assert.deepStrictEqual(linuxSpec.args, ["--acp"]);
    assert.strictEqual(linuxSpec.env.COPILOT_HOME, "/tmp/custom-copilot");

    const winSpec = buildCliSpawnSpec("copilot.cmd", ["--acp"], {
      cwd: "C:\\workspace\\demo",
      platform: "win32",
      baseEnv: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    });
    assert.strictEqual(winSpec.usesWindowsCmdWrapper, true);
    assert.strictEqual(winSpec.command, "C:\\Windows\\System32\\cmd.exe");
  });

  test("handles initialize, session/list, session/load replay suppression, timeout-free prompt, numeric & string permission IDs, and unknown server requests", async () => {
    const permissions: AcpPermissionRequest[] = [];
    const sessionUpdates: Array<{
      sessionId: string;
      update: Record<string, unknown>;
    }> = [];
    const vendorNotifications: Array<{
      method: string;
      params: Record<string, unknown>;
    }> = [];

    let pendingPromptId: number | undefined;

    const transport = new MockAcpTransport({
      pid: 4321,
      onSend(msg, t) {
        const id = msg.id as number | undefined;
        const method = msg.method as string | undefined;
        if (method === "initialize" && id !== undefined) {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: "test-acp", version: "1.2.3" },
                agentCapabilities: { loadSession: true },
              },
            });
          });
        } else if (method === "session/list" && id !== undefined) {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id,
              result: {
                sessions: [
                  {
                    sessionId: "sess-1",
                    cwd: "/repo/a",
                    title: "Session A",
                    updatedAt: "2026-12-10T01:00:00.000Z",
                  },
                ],
              },
            });
          });
        } else if (method === "session/load" && id !== undefined) {
          // Replay notification during load must be suppressed.
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  text: "replayed",
                },
              },
            });
            t.emit({
              jsonrpc: "2.0",
              id,
              result: { modes: { currentModeId: "default" } },
            });
          });
        } else if (method === "session/prompt" && id !== undefined) {
          pendingPromptId = id;
        } else if (method === "session/close" && id !== undefined) {
          queueMicrotask(() => {
            t.emit({ jsonrpc: "2.0", id, result: {} });
          });
        }
      },
    });

    const client = new AcpClient({
      label: "test",
      transport,
      controlTimeoutMs: 40,
      clientCapabilitiesMeta: {
        "github.com/copilot": { events: ["assistant.turn_start"] },
      },
      onPermissionRequest: (req) => permissions.push(req),
      onSessionUpdate: (sessionId, update) =>
        sessionUpdates.push({ sessionId, update }),
      onVendorNotification: (method, params) =>
        vendorNotifications.push({ method, params }),
    });

    const init = await client.initialize();
    assert.strictEqual(init.protocolVersion, 1);
    assert.strictEqual(init.agentInfo?.name, "test-acp");
    assert.deepStrictEqual(
      (transport.sent[0].params as Record<string, unknown>).clientCapabilities,
      {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: { "github.com/copilot": { events: ["assistant.turn_start"] } },
      },
    );

    const listed = await client.listSessions();
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].sessionId, "sess-1");
    assert.strictEqual(listed[0].cwd, "/repo/a");

    await client.loadSession({ sessionId: "sess-1", cwd: "/repo/a" });
    assert.strictEqual(
      sessionUpdates.length,
      0,
      "replayed session/update during session/load must be suppressed",
    );

    // Non-JSON stdout noise should be ignored safely.
    transport.emitRaw("not-json-banner");

    // Start prompt and verify it does NOT time out past controlTimeoutMs (40ms).
    const promptPromise = client.prompt({
      sessionId: "sess-1",
      text: "Run command",
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(pendingPromptId !== undefined);

    // Live session/update after load IS forwarded.
    transport.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-1",
        update: { sessionUpdate: "agent_message_chunk", text: "live" },
      },
    });
    assert.strictEqual(sessionUpdates.length, 1);

    // Vendor notification forwarded.
    transport.emit({
      jsonrpc: "2.0",
      method: "github.com/copilot/sessionEvent",
      params: { sessionId: "sess-1", type: "assistant.turn_start" },
    });
    assert.strictEqual(vendorNotifications.length, 1);
    assert.strictEqual(
      vendorNotifications[0].method,
      "github.com/copilot/sessionEvent",
    );

    // Numeric rpcId (Copilot style) & string rpcId (agy style) both preserved.
    transport.emit({
      jsonrpc: "2.0",
      id: 0,
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-1", kind: "execute", title: "Run pwd" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      id: "2",
      method: "session/request_permission",
      params: {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-2", name: "run_command" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    assert.strictEqual(permissions.length, 2);
    assert.strictEqual(permissions[0].rpcId, 0);
    assert.strictEqual(permissions[1].rpcId, "2");

    client.respondPermission(0, {
      outcome: "selected",
      optionId: "allow_once",
    });
    client.respondPermission("2", { outcome: "cancelled" });
    const permReplies = transport.sent.filter((m) => m.result !== undefined);
    assert.deepStrictEqual(permReplies[0], {
      jsonrpc: "2.0",
      id: 0,
      result: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    assert.deepStrictEqual(permReplies[1], {
      jsonrpc: "2.0",
      id: "2",
      result: { outcome: { outcome: "cancelled" } },
    });

    // Unknown server request receives JSON-RPC -32601 error so agent never hangs.
    transport.emit({
      jsonrpc: "2.0",
      id: "srv-99",
      method: "fs/read_text_file",
      params: { path: "/etc/passwd" },
    });
    const methodNotFound = transport.sent.find((m) => m.id === "srv-99");
    assert.ok(methodNotFound);
    assert.strictEqual(
      (methodNotFound.error as Record<string, unknown>).code,
      -32601,
    );

    // Cancel notification format.
    client.cancel("sess-1");
    assert.ok(
      transport.sent.some(
        (m) =>
          m.method === "session/cancel" &&
          (m.params as Record<string, unknown>).sessionId === "sess-1",
      ),
    );

    // Resolve the prompt request cleanly.
    transport.emit({
      jsonrpc: "2.0",
      id: pendingPromptId,
      result: { stopReason: "end_turn" },
    });
    const promptRes = await promptPromise;
    assert.strictEqual(promptRes.stopReason, "end_turn");

    await client.closeSession("sess-1");
    client.close();
    assert.strictEqual(client.isClosed, true);
  });

  test("advertises elicitation.form capability when onElicitation is set, forwards form requests, cancels non-form/rejected requests, and sends accept/cancel responses", async () => {
    const received: Array<{
      rpcId: string | number;
      params: Record<string, unknown>;
    }> = [];
    const transport = new MockAcpTransport({
      onSend(msg, t) {
        if (msg.method === "initialize" && msg.id !== undefined) {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: 1 },
            });
          });
        }
      },
    });
    const client = new AcpClient({
      label: "elicit-test",
      transport,
      onElicitation: (rpcId, params) => {
        received.push({ rpcId, params });
        return params.accept !== false;
      },
    });

    await client.initialize();
    assert.deepStrictEqual(
      (transport.sent[0].params as Record<string, unknown>).clientCapabilities,
      {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
    );

    // Non-form elicitation is cancelled without invoking callback.
    transport.emit({
      jsonrpc: "2.0",
      id: 10,
      method: "elicitation/create",
      params: { mode: "url", url: "https://example.test" },
    });
    assert.strictEqual(received.length, 0);
    assert.deepStrictEqual(
      transport.sent.find((m) => m.id === 10),
      { jsonrpc: "2.0", id: 10, result: { action: "cancel" } },
    );

    // Rejected form elicitation is cancelled automatically.
    transport.emit({
      jsonrpc: "2.0",
      id: 11,
      method: "elicitation/create",
      params: { mode: "form", accept: false },
    });
    assert.strictEqual(received.length, 1);
    assert.deepStrictEqual(
      transport.sent.find((m) => m.id === 11),
      { jsonrpc: "2.0", id: 11, result: { action: "cancel" } },
    );

    // Accepted form elicitation awaits explicit respondElicitation.
    transport.emit({
      jsonrpc: "2.0",
      id: 12,
      method: "elicitation/create",
      params: { mode: "form", message: "Choose" },
    });
    assert.strictEqual(received.length, 2);
    assert.strictEqual(
      transport.sent.find((m) => m.id === 12),
      undefined,
    );

    client.respondElicitation(12, { color: "Blue" });
    assert.deepStrictEqual(
      transport.sent.find((m) => m.id === 12),
      {
        jsonrpc: "2.0",
        id: 12,
        result: { action: "accept", content: { color: "Blue" } },
      },
    );

    client.close();
  });

  test("rejects RPC errors with code, times out hung control RPCs, and rejects in-flight requests on crash", async () => {
    const transport = new MockAcpTransport({
      onSend(msg, t) {
        if (msg.method === "session/load") {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32002, message: "Session not found" },
            });
          });
        }
      },
    });
    const client = new AcpClient({
      label: "err-test",
      transport,
      controlTimeoutMs: 30,
    });

    await assert.rejects(
      client.loadSession({ sessionId: "s1", cwd: "/repo" }),
      (err: unknown) => err instanceof AcpRpcError && err.code === -32002,
    );

    // Hung initialize times out after controlTimeoutMs.
    await assert.rejects(
      client.initialize(),
      (err: unknown) =>
        err instanceof AcpRpcError && err.message.includes("timed out"),
    );

    // In-flight prompt rejects when child crashes.
    const promptPromise = client.prompt({ sessionId: "s1", text: "Hi" });
    transport.simulateClose("SIGKILL");
    await assert.rejects(
      promptPromise,
      (err: unknown) =>
        err instanceof AcpRpcError && err.message.includes("SIGKILL"),
    );
  });

  test("StdioAcpTransport handles split chunked UTF-8 JSON-RPC lines from a real child process", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-acp-stdio-"));
    const scriptPath = path.join(tmpDir, "fake-acp.mjs");
    try {
      await fs.writeFile(
        scriptPath,
        [
          'import * as readline from "readline";',
          "const rl = readline.createInterface({ input: process.stdin });",
          'rl.on("line", (line) => {',
          "  const msg = JSON.parse(line);",
          '  if (msg.method === "initialize") {',
          '    const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "stdio-fake-中文" } } }) + "\\n";',
          "    const buf = Buffer.from(payload, 'utf8');",
          "    const mid = Math.floor(buf.length / 2);",
          "    process.stdout.write(buf.subarray(0, mid));",
          "    setTimeout(() => process.stdout.write(buf.subarray(mid)), 10);",
          "  }",
          "});",
        ].join("\n"),
        "utf8",
      );

      const client = new AcpClient({
        label: "stdio-test",
        spawnSpec: {
          command: process.execPath,
          args: [scriptPath],
          cwd: tmpDir,
          env: { ...process.env },
        },
        controlTimeoutMs: 5_000,
      });

      const res = await client.initialize();
      assert.strictEqual(res.protocolVersion, 1);
      assert.strictEqual(res.agentInfo?.name, "stdio-fake-中文");
      client.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("stripModelPricingText strips pricing/cost-tier text while preserving qualitative descriptions", () => {
    assert.strictEqual(stripModelPricingText(undefined), undefined);
    assert.strictEqual(stripModelPricingText(""), undefined);
    assert.strictEqual(
      stripModelPricingText(
        "Use the default model (currently Opus 5.5) · $4/$20 per Mtok",
      ),
      "Use the default model (currently Opus 5.5)",
    );
    assert.strictEqual(
      stripModelPricingText(
        "Fable 5.2 · Most capable for your hardest and longest-running tasks · $8/$40 per Mtok",
      ),
      "Fable 5.2 · Most capable for your hardest and longest-running tasks",
    );
    assert.strictEqual(
      stripModelPricingText(
        "Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)",
      ),
      "Haiku 5.5 · Fastest for quick answers",
    );
    assert.strictEqual(
      stripModelPricingText("Versatile · Medium cost"),
      "Versatile",
    );
    assert.strictEqual(
      stripModelPricingText("Powerful · Very high cost"),
      "Powerful",
    );
    assert.strictEqual(
      stripModelPricingText("Lightweight · Low cost"),
      "Lightweight",
    );
    assert.strictEqual(
      stripModelPricingText("Compact model ($1/$5 per Mtok)"),
      "Compact model",
    );
    assert.strictEqual(
      stripModelPricingText("Fast coding model (0.33x)"),
      "Fast coding model",
    );
    assert.strictEqual(stripModelPricingText("Fast model · 1x"), "Fast model");
    assert.strictEqual(stripModelPricingText("$5/$15 per Mtok"), undefined);
    assert.strictEqual(
      stripModelPricingText(
        "Best for everyday, complex tasks (claude-opus-5.5[1m])",
      ),
      "Best for everyday, complex tasks (claude-opus-5.5[1m])",
    );
    assert.strictEqual(
      stripModelPricingText("Fast, go-to model for coding and everyday work."),
      "Fast, go-to model for coding and everyday work.",
    );
    assert.strictEqual(
      stripModelPricingText("Let Copilot pick the best model"),
      "Let Copilot pick the best model",
    );
  });

  test("parseAcpConfigOptionsList and parseAcpLoadConfigState strip pricing only on model options", () => {
    const parsed = parseAcpConfigOptionsList([
      {
        id: "model",
        category: "model",
        currentValue: "claude-sonnet-4.5",
        options: [
          {
            value: "claude-sonnet-4.5",
            name: "Claude Sonnet 4.5",
            description: "Versatile · Medium cost",
          },
          {
            value: "gpt-5",
            name: "GPT-5",
            description: "$5/$15 per Mtok",
          },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "xhigh",
        options: [
          { value: "low", name: "low", description: "Minimal reasoning." },
          { value: "xhigh", name: "xhigh" },
          { value: "turbo", name: "turbo" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        currentValue: "agent",
        options: [
          {
            value: "agent",
            name: "Agent",
            description: "Full access · Medium cost guard",
          },
        ],
      },
    ]);

    assert.deepStrictEqual(parsed.models, [
      {
        value: "claude-sonnet-4.5",
        label: "Claude Sonnet 4.5",
        description: "Versatile",
      },
      {
        value: "gpt-5",
        label: "GPT-5",
      },
    ]);
    assert.deepStrictEqual(parsed.efforts, [
      { value: "low", label: "Low", description: "Minimal reasoning." },
      { value: "xhigh", label: "XHigh" },
      { value: "turbo", label: "Turbo" },
    ]);
    assert.strictEqual(
      parsed.permissionModes[0]?.description,
      "Full access · Medium cost guard",
    );

    const legacy = parseAcpLoadConfigState({
      models: {
        currentModelId: "claude-opus-4.5",
        availableModels: [
          {
            modelId: "claude-opus-4.5",
            name: "Claude Opus 4.5",
            description: "Powerful · Very high cost",
          },
        ],
      },
    });
    assert.deepStrictEqual(legacy.models, [
      {
        value: "claude-opus-4.5",
        label: "Claude Opus 4.5",
        description: "Powerful",
      },
    ]);
  });
});
