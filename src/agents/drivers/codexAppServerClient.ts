import { type ChildProcess, spawn } from "child_process";
import * as crypto from "crypto";
import * as fsPromises from "fs/promises";
import * as net from "net";
import * as path from "path";
import { StringDecoder } from "string_decoder";

import {
  type ResolvedSpawnSpec,
  buildCliSpawnSpec,
  isCliAvailable,
  terminateChildProcess,
} from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";

export type { ResolvedSpawnSpec };

export type CodexAppServerMode = "daemon" | "managed";

export class CodexRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "CodexRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface CodexServerRequestMessage {
  id: string | number;
  method: string;
  params: unknown;
}

export interface CodexRpcTransport {
  /** Optional async handshake (e.g., WebSocket upgrade over Unix socket). */
  connect?(): Promise<void>;
  send(line: string): void;
  close(): void;
  /** Underlying child OS process ID when backed by a local stdio child process. */
  readonly pid?: number;
  /** Closes the transport and awaits confirmed child process exit (returns true if exited within timeoutMs). */
  closeAndWait?(timeoutMs?: number): Promise<boolean>;
  /** Resolves once the underlying OS process actually exits (even after `closeAndWait` times out). */
  waitForExit?(): Promise<void>;
  onLine(handler: (line: string) => void): void;
  onClose(handler: (reason?: string) => void): void;
}

export interface CodexAppServerClientOptions {
  mode: CodexAppServerMode;
  codexHome?: string;
  /** Optional working directory for managed `codex app-server --stdio` child spawn. */
  cwd?: string;
  /** Daemon control socket path (used when mode === "daemon"). */
  socketPath?: string;
  /** Override executable name/path (default "codex"). */
  codexCommand?: string;
  /** Inject custom transport (primarily for unit tests). */
  transport?: CodexRpcTransport;
  requestTimeoutMs?: number;
  experimentalApi?: boolean;
  clientName?: string;
  clientVersion?: string;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (request: CodexServerRequestMessage) => void;
  onClose?: (reason?: string) => void;
}

export const JSON_RPC_ERROR_TRANSPORT_CLOSED = -32000;
export const JSON_RPC_ERROR_TIMEOUT = -32001;
export const JSON_RPC_ERROR_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_ERROR_INVALID_PARAMS = -32602;
export const JSON_RPC_ERROR_INTERNAL = -32603;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CHILD_KILL_GRACE_MS = 2_000;

const WS_OPCODE_CONTINUATION = 0x0;
const WS_OPCODE_TEXT = 0x1;
const WS_OPCODE_BINARY = 0x2;
const WS_OPCODE_CLOSE = 0x8;
const WS_OPCODE_PING = 0x9;
const WS_OPCODE_PONG = 0xa;

/**
 * Builds a cross-platform `spawn` spec for `codex app-server`.
 *
 * Strips `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` so AM-managed sessions are never
 * misattributed as Codex Desktop, and wraps `.cmd`/`.bat` shims via `cmd.exe`
 * on Windows so Node 22+ never throws `EINVAL`.
 */
export function buildCodexSpawnSpec(
  command: string,
  args: string[],
  options: {
    codexHome?: string;
    cwd?: string;
    baseEnv?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): ResolvedSpawnSpec {
  return buildCliSpawnSpec(command, args, {
    cwd: options.cwd,
    baseEnv: options.baseEnv,
    platform: options.platform,
    stripEnv: ["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"],
    setEnv: options.codexHome ? { CODEX_HOME: options.codexHome } : undefined,
  });
}

/** Checks whether the `codex` CLI binary is discoverable on `PATH` (or at an explicit path). */
export function isCodexCliAvailable(
  command = "codex",
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return isCliAvailable(command, platform);
}

export function getCodexDaemonSocketPath(codexHome: string): string {
  return path.join(codexHome, "app-server-control", "app-server-control.sock");
}

/**
 * Checks whether a local Unix domain socket for `codex app-server daemon`
 * exists. Always returns `false` on Windows.
 */
export async function hasCodexDaemonSocket(
  codexHome: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform === "win32") {
    return false;
  }
  const sockPath = getCodexDaemonSocketPath(codexHome);
  try {
    const stat = await fsPromises.stat(sockPath);
    return stat.isSocket();
  } catch {
    return false;
  }
}

class StdioChildTransport implements CodexRpcTransport {
  private readonly child: ChildProcess;
  private readonly usesWindowsCmdWrapper: boolean;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private stdoutBuffer = "";
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private stderrTail = "";
  private closed = false;
  private exited = false;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;
  private killTimer?: NodeJS.Timeout;

  get pid(): number | undefined {
    return this.child.pid;
  }

  constructor(spec: ResolvedSpawnSpec) {
    this.usesWindowsCmdWrapper = Boolean(spec.usesWindowsCmdWrapper);
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    this.child = spawn(spec.command, spec.args, {
      env: spec.env,
      cwd: spec.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });

    this.child.stdin?.on("error", (err) => {
      this.closeWithReason(`stdin error: ${err.message}`);
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuffer += this.stdoutDecoder.write(chunk);
      const lines = this.stdoutBuffer.split("\n");
      this.stdoutBuffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.length > 0) {
          this.lineHandler?.(line);
        }
      }
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-1024);
      logger.debug(`codex app-server stderr: ${text.trim()}`);
    });

    this.child.once("error", (err) => {
      if (this.child.pid === undefined) {
        this.markExited();
      }
      this.emitClose(`spawn error: ${err.message}`);
    });

    this.child.once("exit", (code, signal) => {
      this.markExited();
      const detail = this.stderrTail.trim();
      const suffix = detail ? ` (${detail.split("\n").pop()})` : "";
      this.emitClose(
        `exited with code=${code ?? "null"} signal=${signal ?? "null"}${suffix}`,
      );
    });

    this.child.once("close", () => {
      if (this.child.pid === undefined) {
        this.markExited();
      }
    });
  }

  send(line: string): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new CodexRpcError(
        JSON_RPC_ERROR_TRANSPORT_CLOSED,
        "Codex app-server transport is closed",
      );
    }
    this.child.stdin.write(`${line}\n`);
  }

  close(): void {
    if (this.closed) {
      if (!this.exited) {
        if (this.killTimer) {
          clearTimeout(this.killTimer);
          this.killTimer = undefined;
        }
        this.killTimer = terminateChildProcess(this.child, {
          usesWindowsCmdWrapper: this.usesWindowsCmdWrapper,
          graceMs: 250,
        });
      }
      return;
    }
    this.closed = true;
    this.killTimer = terminateChildProcess(this.child, {
      usesWindowsCmdWrapper: this.usesWindowsCmdWrapper,
      graceMs: CHILD_KILL_GRACE_MS,
    });
  }

  async closeAndWait(timeoutMs = CHILD_KILL_GRACE_MS): Promise<boolean> {
    const budget = Math.max(50, timeoutMs);
    const graceMs = Math.max(25, Math.floor(budget / 2));
    if (!this.closed) {
      this.closed = true;
      this.killTimer = terminateChildProcess(this.child, {
        usesWindowsCmdWrapper: this.usesWindowsCmdWrapper,
        graceMs,
      });
    } else if (!this.exited) {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
      this.killTimer = terminateChildProcess(this.child, {
        usesWindowsCmdWrapper: this.usesWindowsCmdWrapper,
        graceMs,
      });
    }
    if (
      this.exited ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      this.markExited();
      return true;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), budget);
          timer.unref();
        }),
      ]);
      return result;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  waitForExit(): Promise<void> {
    if (
      this.exited ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      this.markExited();
      return Promise.resolve();
    }
    return this.exitPromise;
  }

  private markExited(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.resolveExit();
  }

  private closeWithReason(reason: string): void {
    if (!this.closed) {
      this.closed = true;
      this.killTimer = terminateChildProcess(this.child, {
        usesWindowsCmdWrapper: this.usesWindowsCmdWrapper,
        graceMs: CHILD_KILL_GRACE_MS,
      });
    }
    const cb = this.closeHandler;
    this.closeHandler = undefined;
    cb?.(reason);
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }

  private emitClose(reason: string): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    this.closed = true;
    const cb = this.closeHandler;
    this.closeHandler = undefined;
    cb?.(reason);
  }
}

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeClientWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65_536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 6);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

/**
 * RFC 6455 WebSocket client over a local Unix domain socket.
 *
 * `codex app-server daemon` listens with `--listen unix://` which serves
 * WebSocket JSON-RPC frames on `app-server-control.sock` (whereas
 * `codex app-server proxy` only bridges raw bytes for WebSocket clients).
 */
export class UnixWebSocketTransport implements CodexRpcTransport {
  private readonly socketPath: string;
  private readonly connectTimeoutMs: number;
  private socket?: net.Socket;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private upgraded = false;
  private closed = false;
  private rxBuf = Buffer.alloc(0);
  private fragmentChunks: Buffer[] = [];
  private fragmentOpcode = 0;

  constructor(socketPath: string, connectTimeoutMs = 5_000) {
    this.socketPath = socketPath;
    this.connectTimeoutMs = connectTimeoutMs;
  }

  connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        new CodexRpcError(
          JSON_RPC_ERROR_TRANSPORT_CLOSED,
          "Unix WebSocket transport is closed",
        ),
      );
    }

    return new Promise<void>((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString("base64");
      const expectedAccept = crypto
        .createHash("sha1")
        .update(`${wsKey}${WS_MAGIC_GUID}`)
        .digest("base64");

      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.close();
          reject(err);
        }
      };

      const timer = setTimeout(() => {
        fail(
          new CodexRpcError(
            JSON_RPC_ERROR_TIMEOUT,
            `Timed out connecting to Codex daemon socket ${this.socketPath}`,
          ),
        );
      }, this.connectTimeoutMs);
      timer.unref();

      const socket = net.createConnection(this.socketPath);
      this.socket = socket;

      socket.once("connect", () => {
        const req = [
          "GET / HTTP/1.1",
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Version: 13",
          "",
          "",
        ].join("\r\n");
        socket.write(req);
      });

      socket.on("data", (chunk: Buffer) => {
        this.rxBuf = Buffer.concat([this.rxBuf, chunk]);

        if (!this.upgraded) {
          const headerEnd = this.rxBuf.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            return;
          }
          const rawHeader = this.rxBuf.subarray(0, headerEnd).toString("utf8");
          this.rxBuf = this.rxBuf.subarray(headerEnd + 4);

          const lines = rawHeader.split("\r\n");
          const statusLine = lines[0] ?? "";
          const acceptHeader = lines
            .slice(1)
            .find((l) => l.toLowerCase().startsWith("sec-websocket-accept:"))
            ?.split(":")
            .slice(1)
            .join(":")
            .trim();

          if (
            !statusLine.includes(" 101 ") ||
            acceptHeader !== expectedAccept
          ) {
            fail(
              new CodexRpcError(
                JSON_RPC_ERROR_TRANSPORT_CLOSED,
                `Unexpected WebSocket upgrade response from Codex daemon: ${statusLine}`,
              ),
            );
            return;
          }

          this.upgraded = true;
          settled = true;
          clearTimeout(timer);
          resolve();
        }

        this.drainFrames();
      });

      socket.once("error", (err) => {
        if (!settled) {
          fail(
            new CodexRpcError(
              JSON_RPC_ERROR_TRANSPORT_CLOSED,
              `Daemon socket error: ${err.message}`,
            ),
          );
        } else {
          this.emitClose(`socket error: ${err.message}`);
        }
      });

      socket.once("close", () => {
        if (!settled) {
          fail(
            new CodexRpcError(
              JSON_RPC_ERROR_TRANSPORT_CLOSED,
              "Daemon socket closed before WebSocket handshake completed",
            ),
          );
        } else {
          this.emitClose("daemon socket closed");
        }
      });
    });
  }

  send(line: string): void {
    if (
      this.closed ||
      !this.upgraded ||
      !this.socket ||
      this.socket.destroyed
    ) {
      throw new CodexRpcError(
        JSON_RPC_ERROR_TRANSPORT_CLOSED,
        "Codex daemon WebSocket is closed",
      );
    }
    this.socket.write(
      encodeClientWsFrame(WS_OPCODE_TEXT, Buffer.from(line, "utf8")),
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const sock = this.socket;
    this.socket = undefined;
    if (sock && !sock.destroyed) {
      try {
        if (this.upgraded) {
          sock.write(encodeClientWsFrame(WS_OPCODE_CLOSE, Buffer.alloc(0)));
        }
        sock.end();
      } catch {
        sock.destroy();
      }
    }
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }

  private drainFrames(): void {
    while (this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0];
      const b1 = this.rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.rxBuf.length < 4) {
          return;
        }
        payloadLen = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuf.length < 10) {
          return;
        }
        payloadLen = Number(this.rxBuf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (this.rxBuf.length < offset + maskLen + payloadLen) {
        return;
      }

      let payload = this.rxBuf.subarray(
        offset + maskLen,
        offset + maskLen + payloadLen,
      );
      if (masked) {
        const maskKey = this.rxBuf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      }

      this.rxBuf = this.rxBuf.subarray(offset + maskLen + payloadLen);

      if (opcode === WS_OPCODE_CLOSE) {
        this.emitClose("daemon closed WebSocket");
        this.socket?.end();
        return;
      }
      if (opcode === WS_OPCODE_PING) {
        if (!this.closed && this.socket && !this.socket.destroyed) {
          this.socket.write(encodeClientWsFrame(WS_OPCODE_PONG, payload));
        }
        continue;
      }
      if (opcode === WS_OPCODE_PONG) {
        continue;
      }

      if (opcode === WS_OPCODE_TEXT || opcode === WS_OPCODE_BINARY) {
        if (fin) {
          if (opcode === WS_OPCODE_TEXT) {
            this.deliverText(payload.toString("utf8"));
          }
        } else {
          this.fragmentOpcode = opcode;
          this.fragmentChunks = [Buffer.from(payload)];
        }
      } else if (
        opcode === WS_OPCODE_CONTINUATION &&
        this.fragmentChunks.length > 0
      ) {
        this.fragmentChunks.push(Buffer.from(payload));
        if (fin) {
          const combined = Buffer.concat(this.fragmentChunks);
          const origOpcode = this.fragmentOpcode;
          this.fragmentChunks = [];
          this.fragmentOpcode = 0;
          if (origOpcode === WS_OPCODE_TEXT) {
            this.deliverText(combined.toString("utf8"));
          }
        }
      }
    }
  }

  private deliverText(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      this.lineHandler?.(trimmed);
    }
  }

  private emitClose(reason: string): void {
    const alreadyClosed = this.closed;
    this.closed = true;
    if (!alreadyClosed || this.closeHandler) {
      const cb = this.closeHandler;
      this.closeHandler = undefined;
      cb?.(reason);
    }
  }
}

interface PendingRpcCall {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Lightweight newline-delimited JSON-RPC client for `codex app-server`.
 *
 * Note: Codex's wire format intentionally omits `"jsonrpc": "2.0"`.
 */
export class CodexAppServerClient {
  readonly mode: CodexAppServerMode;
  private readonly options: CodexAppServerClientOptions;
  private transport?: CodexRpcTransport;
  private closingTransport?: CodexRpcTransport;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpcCall>();
  private connected = false;
  private closed = false;
  private closeReason?: string;

  constructor(options: CodexAppServerClientOptions) {
    this.mode = options.mode;
    this.options = options;
  }

  get isOpen(): boolean {
    return this.connected && !this.closed;
  }

  get pid(): number | undefined {
    return this.transport?.pid;
  }

  async connect(): Promise<unknown> {
    if (this.closed) {
      throw new CodexRpcError(
        JSON_RPC_ERROR_TRANSPORT_CLOSED,
        "CodexAppServerClient is closed",
      );
    }
    if (this.connected) {
      return undefined;
    }

    const transport = this.options.transport ?? this.createDefaultTransport();
    this.transport = transport;

    transport.onLine((line) => this.handleIncomingLine(line));
    transport.onClose((reason) => this.handleTransportClose(reason));

    try {
      if (transport.connect) {
        await transport.connect();
      }

      const initResult = await this.request("initialize", {
        ...(this.options.experimentalApi
          ? { capabilities: { experimentalApi: true } }
          : {}),
        clientInfo: {
          name: this.options.clientName ?? "agent-maestro-podium",
          version: this.options.clientVersion ?? "3.0.0",
        },
      });
      this.notify("initialized");
      this.connected = true;
      return initResult;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    if (this.closed || !this.transport) {
      return Promise.reject(
        new CodexRpcError(
          JSON_RPC_ERROR_TRANSPORT_CLOSED,
          this.closeReason
            ? `Codex app-server closed: ${this.closeReason}`
            : "Codex app-server is not connected",
        ),
      );
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) {
      payload.params = params;
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CodexRpcError(
            JSON_RPC_ERROR_TIMEOUT,
            `Codex app-server request "${method}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.transport!.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          error instanceof Error
            ? error
            : new CodexRpcError(JSON_RPC_ERROR_TRANSPORT_CLOSED, String(error)),
        );
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || !this.transport) {
      return;
    }
    const payload: Record<string, unknown> = { method };
    if (params !== undefined) {
      payload.params = params;
    }
    this.transport.send(JSON.stringify(payload));
  }

  respond(id: string | number, result: unknown): void {
    if (this.closed || !this.transport) {
      throw new CodexRpcError(
        JSON_RPC_ERROR_TRANSPORT_CLOSED,
        "Codex app-server is closed",
      );
    }
    this.transport.send(JSON.stringify({ id, result }));
  }

  respondError(id: string | number, code: number, message: string): void {
    if (this.closed || !this.transport) {
      return;
    }
    this.transport.send(JSON.stringify({ id, error: { code, message } }));
  }

  close(): void {
    if (this.closed) {
      // Retry termination on a retained transport whose earlier `closeAndWait` timed out.
      if (this.closingTransport) {
        this.closingTransport.close();
      }
      return;
    }
    this.closed = true;
    this.connected = false;
    this.rejectAllPending("closed by client");
    const transport = this.transport;
    this.transport = undefined;
    if (transport) {
      this.closingTransport = transport;
      transport.close();
    }
  }

  async closeAndWait(timeoutMs = CHILD_KILL_GRACE_MS): Promise<boolean> {
    const transport = this.transport ?? this.closingTransport;
    if (!this.closed) {
      this.closed = true;
      this.connected = false;
      this.rejectAllPending("closed by client");
    }
    this.transport = undefined;
    if (!transport) {
      return true;
    }
    this.closingTransport = transport;
    if (transport.closeAndWait) {
      const exited = await transport.closeAndWait(timeoutMs);
      if (exited && this.closingTransport === transport) {
        this.closingTransport = undefined;
      }
      return exited;
    }
    transport.close();
    if (this.closingTransport === transport) {
      this.closingTransport = undefined;
    }
    return true;
  }

  waitForExit(): Promise<void> {
    const transport = this.transport ?? this.closingTransport;
    if (transport?.waitForExit) {
      return transport.waitForExit();
    }
    return Promise.resolve();
  }

  private createDefaultTransport(): CodexRpcTransport {
    if (this.mode === "daemon") {
      const socketPath =
        this.options.socketPath ??
        (this.options.codexHome
          ? getCodexDaemonSocketPath(this.options.codexHome)
          : undefined);
      if (!socketPath) {
        throw new CodexRpcError(
          JSON_RPC_ERROR_TRANSPORT_CLOSED,
          "Daemon mode requires socketPath or codexHome",
        );
      }
      return new UnixWebSocketTransport(socketPath);
    }

    const command = this.options.codexCommand ?? "codex";
    const spec = buildCodexSpawnSpec(command, ["app-server", "--stdio"], {
      codexHome: this.options.codexHome,
      cwd: this.options.cwd,
    });
    return new StdioChildTransport(spec);
  }

  private handleIncomingLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      logger.debug(
        `Ignoring non-JSON line from codex app-server: ${line.slice(0, 120)}`,
      );
      return;
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const method = typeof msg.method === "string" ? msg.method : undefined;
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";

    if (method && hasId) {
      const reqId = msg.id as string | number;
      if (!this.options.onServerRequest) {
        logger.warn(
          `Codex app-server sent unhandled server request "${method}"; replying with method not found`,
        );
        this.respondError(
          reqId,
          JSON_RPC_ERROR_METHOD_NOT_FOUND,
          `Unsupported server request: ${method}`,
        );
        return;
      }
      try {
        this.options.onServerRequest({
          id: reqId,
          method,
          params: msg.params,
        });
      } catch (error) {
        logger.warn(`Error handling Codex server request "${method}":`, error);
        this.respondError(
          reqId,
          JSON_RPC_ERROR_INTERNAL,
          error instanceof Error ? error.message : String(error),
        );
      }
      return;
    }

    if (method && !hasId) {
      try {
        this.options.onNotification?.(method, msg.params);
      } catch (error) {
        logger.debug(`Error in Codex notification handler "${method}":`, error);
      }
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const code =
          typeof errObj.code === "number"
            ? errObj.code
            : JSON_RPC_ERROR_TRANSPORT_CLOSED;
        const message =
          typeof errObj.message === "string"
            ? errObj.message
            : "Codex app-server RPC error";
        entry.reject(new CodexRpcError(code, message, errObj.data));
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private handleTransportClose(reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.connected = false;
    this.closeReason = reason;
    const transport = this.transport;
    this.transport = undefined;
    if (transport) {
      this.closingTransport = transport;
    }
    this.rejectAllPending(reason ?? "transport closed");
    this.options.onClose?.(reason);
  }

  private rejectAllPending(reason: string): void {
    const error = new CodexRpcError(
      JSON_RPC_ERROR_TRANSPORT_CLOSED,
      `Codex app-server disconnected: ${reason}`,
    );
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
