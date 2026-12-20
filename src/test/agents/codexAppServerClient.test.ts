import * as assert from "assert";
import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as net from "net";
import * as os from "os";
import * as path from "path";

import {
  CodexAppServerClient,
  CodexRpcError,
  type CodexRpcTransport,
  type CodexServerRequestMessage,
  UnixWebSocketTransport,
  buildCodexSpawnSpec,
  getCodexDaemonSocketPath,
  hasCodexDaemonSocket,
} from "../../agents/drivers/codexAppServerClient";

class MockRpcTransport implements CodexRpcTransport {
  readonly sent: Record<string, unknown>[] = [];
  closed = false;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    this.sent.push(JSON.parse(line) as Record<string, unknown>);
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

  pushIncoming(payload: unknown): void {
    this.lineHandler?.(JSON.stringify(payload));
  }

  pushRawLine(line: string): void {
    this.lineHandler?.(line);
  }

  triggerClose(reason?: string): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

suite("CodexAppServerClient Test Suite", () => {
  test("performs initialize -> initialized handshake without jsonrpc field", async () => {
    const transport = new MockRpcTransport();
    const client = new CodexAppServerClient({
      mode: "managed",
      transport,
      clientName: "am-test",
      clientVersion: "3.0.1",
    });

    const connectPromise = client.connect();
    assert.strictEqual(transport.sent.length, 1);
    const initMsg = transport.sent[0];
    assert.strictEqual(initMsg.id, 1);
    assert.strictEqual(initMsg.method, "initialize");
    assert.strictEqual("jsonrpc" in initMsg, false);
    assert.deepStrictEqual(initMsg.params, {
      clientInfo: { name: "am-test", version: "3.0.1" },
    });

    transport.pushIncoming({ id: 1, result: { userAgent: "codex/0.172.0" } });
    const res = await connectPromise;
    assert.deepStrictEqual(res, { userAgent: "codex/0.172.0" });
    assert.strictEqual(client.isOpen, true);

    // Must immediately emit initialized notification without an id.
    assert.strictEqual(transport.sent.length, 2);
    assert.deepStrictEqual(transport.sent[1], { method: "initialized" });
    client.close();
  });

  test("correlates concurrent requests, rejects RPC errors, and dispatches notifications", async () => {
    const transport = new MockRpcTransport();
    const notifications: Array<{ method: string; params: unknown }> = [];
    const client = new CodexAppServerClient({
      mode: "managed",
      transport,
      onNotification: (method, params) =>
        notifications.push({ method, params }),
    });

    const connectP = client.connect();
    transport.pushIncoming({ id: 1, result: {} });
    await connectP;

    const reqA = client.request<{ ok: boolean }>("thread/resume", {
      threadId: "t1",
    });
    const reqB = client.request("turn/start", { threadId: "t1" });

    // Non-JSON noise lines must be ignored safely.
    transport.pushRawLine("not-valid-json");

    // Server notification arrives out-of-band.
    transport.pushIncoming({
      method: "turn/started",
      params: { threadId: "t1", turn: { id: "turn-1" } },
    });

    // Respond out of order: B errors, A succeeds.
    transport.pushIncoming({
      id: 3,
      error: { code: -32600, message: "thread already has an active writer" },
    });
    transport.pushIncoming({
      id: 2,
      result: { ok: true },
    });

    const resA = await reqA;
    assert.deepStrictEqual(resA, { ok: true });
    await assert.rejects(reqB, (err: unknown) => {
      assert.ok(err instanceof CodexRpcError);
      assert.strictEqual(err.code, -32600);
      assert.match(err.message, /active writer/);
      return true;
    });

    assert.strictEqual(notifications.length, 1);
    assert.strictEqual(notifications[0].method, "turn/started");
    client.close();
  });

  test("routes server-to-client requests and replies with error when unhandled", async () => {
    const transport = new MockRpcTransport();
    const received: CodexServerRequestMessage[] = [];
    const client = new CodexAppServerClient({
      mode: "managed",
      transport,
      onServerRequest: (req) => {
        received.push(req);
        client.respond(req.id, { decision: "accept" });
      },
    });

    const connectP = client.connect();
    transport.pushIncoming({ id: 1, result: {} });
    await connectP;

    transport.pushIncoming({
      id: "srv-42",
      method: "item/commandExecution/requestApproval",
      params: { command: "ls" },
    });

    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].id, "srv-42");
    assert.deepStrictEqual(transport.sent[transport.sent.length - 1], {
      id: "srv-42",
      result: { decision: "accept" },
    });
    client.close();

    // Without an onServerRequest handler, client must reply with JSON-RPC -32601 error.
    const transport2 = new MockRpcTransport();
    const client2 = new CodexAppServerClient({
      mode: "managed",
      transport: transport2,
    });
    const connect2 = client2.connect();
    transport2.pushIncoming({ id: 1, result: {} });
    await connect2;

    transport2.pushIncoming({
      id: 99,
      method: "item/permissions/requestApproval",
      params: {},
    });

    const errReply = transport2.sent[transport2.sent.length - 1];
    assert.strictEqual(errReply.id, 99);
    assert.strictEqual((errReply.error as { code: number }).code, -32601);
    client2.close();
  });

  test("rejects pending requests on timeout and unexpected transport close", async () => {
    const transport = new MockRpcTransport();
    let closedReason: string | undefined;
    const client = new CodexAppServerClient({
      mode: "managed",
      transport,
      requestTimeoutMs: 25,
      onClose: (reason) => {
        closedReason = reason;
      },
    });

    const connectP = client.connect();
    transport.pushIncoming({ id: 1, result: {} });
    await connectP;

    await assert.rejects(
      client.request("slow/method", undefined, 20),
      (err: unknown) => err instanceof CodexRpcError && err.code === -32001,
    );

    const inflight = client.request("never/returns", undefined, 5_000);
    transport.triggerClose("process crashed");
    await assert.rejects(
      inflight,
      (err: unknown) =>
        err instanceof CodexRpcError && /process crashed/.test(err.message),
    );
    assert.strictEqual(client.isOpen, false);
    assert.strictEqual(closedReason, "process crashed");
  });

  test("buildCodexSpawnSpec strips originator override and wraps Windows .cmd shims", () => {
    const unixSpec = buildCodexSpawnSpec("codex", ["app-server", "--stdio"], {
      codexHome: "/tmp/codex-home",
      baseEnv: {
        PATH: "/usr/bin",
        CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex-desktop",
      },
      platform: "linux",
    });

    assert.strictEqual(unixSpec.command, "codex");
    assert.deepStrictEqual(unixSpec.args, ["app-server", "--stdio"]);
    assert.strictEqual(unixSpec.env.CODEX_HOME, "/tmp/codex-home");
    assert.strictEqual(
      unixSpec.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE,
      undefined,
    );

    const winCmdSpec = buildCodexSpawnSpec(
      "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
      ["app-server", "--stdio"],
      {
        codexHome: "C:\\Users\\dev\\.codex",
        baseEnv: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex-desktop",
        },
        platform: "win32",
      },
    );

    assert.strictEqual(winCmdSpec.command, "C:\\Windows\\System32\\cmd.exe");
    assert.strictEqual(winCmdSpec.windowsVerbatimArguments, true);
    assert.strictEqual(winCmdSpec.args[0], "/d");
    assert.strictEqual(winCmdSpec.args[1], "/s");
    assert.strictEqual(winCmdSpec.args[2], "/c");
    assert.ok(winCmdSpec.args[3].includes("codex.cmd app-server --stdio"));
    assert.strictEqual(
      winCmdSpec.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE,
      undefined,
    );
  });

  test("hasCodexDaemonSocket always returns false on Windows and when socket is absent", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-daemon-sock-"));
    try {
      assert.strictEqual(
        getCodexDaemonSocketPath(tmpDir),
        path.join(tmpDir, "app-server-control", "app-server-control.sock"),
      );
      assert.strictEqual(await hasCodexDaemonSocket(tmpDir, "win32"), false);
      assert.strictEqual(await hasCodexDaemonSocket(tmpDir, "linux"), false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("UnixWebSocketTransport completes RFC 6455 upgrade over Unix socket and exchanges JSON-RPC frames", async function () {
    if (process.platform === "win32") {
      this.skip();
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-ws-unix-"));
    const sockPath = path.join(tmpDir, "control.sock");

    function encodeServerTextFrame(text: string): Buffer {
      const payload = Buffer.from(text, "utf8");
      if (payload.length < 126) {
        return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
      }
      const hdr = Buffer.alloc(4);
      hdr[0] = 0x81;
      hdr[1] = 126;
      hdr.writeUInt16BE(payload.length, 2);
      return Buffer.concat([hdr, payload]);
    }

    const server = net.createServer((socket) => {
      let upgraded = false;
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf("\r\n\r\n");
          if (end === -1) {
            return;
          }
          const hdr = buf.subarray(0, end).toString("utf8");
          buf = buf.subarray(end + 4);
          const key = hdr
            .split("\r\n")
            .find((l) => l.toLowerCase().startsWith("sec-websocket-key:"))!
            .split(":")[1]
            .trim();
          const accept = crypto
            .createHash("sha1")
            .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest("base64");
          socket.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          );
          upgraded = true;
        }
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) {
              break;
            }
            len = buf.readUInt16BE(2);
            offset = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) {
            break;
          }
          const payload = Buffer.allocUnsafe(len);
          const raw = buf.subarray(offset + maskLen, offset + maskLen + len);
          if (masked) {
            const mask = buf.subarray(offset, offset + 4);
            for (let i = 0; i < len; i++) {
              payload[i] = raw[i] ^ mask[i & 3];
            }
          } else {
            raw.copy(payload);
          }
          buf = buf.subarray(offset + maskLen + len);
          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString("utf8")) as {
              id?: number;
              method?: string;
            };
            if (msg.method === "initialize") {
              socket.write(
                encodeServerTextFrame(
                  JSON.stringify({ id: msg.id, result: { ok: true } }),
                ),
              );
            } else if (msg.method === "thread/loaded/list") {
              socket.write(
                encodeServerTextFrame(
                  JSON.stringify({ id: msg.id, result: { data: ["t-1"] } }),
                ),
              );
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    const client = new CodexAppServerClient({
      mode: "daemon",
      transport: new UnixWebSocketTransport(sockPath),
    });

    try {
      const init = await client.connect();
      assert.deepStrictEqual(init, { ok: true });
      const loaded = await client.request<{ data: string[] }>(
        "thread/loaded/list",
        {},
      );
      assert.deepStrictEqual(loaded, { data: ["t-1"] });
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
