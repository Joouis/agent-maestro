import { type ChildProcess, spawn } from "child_process";
import { StringDecoder } from "string_decoder";

import {
  type ResolvedSpawnSpec,
  terminateChildProcess,
} from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";

export interface AcpTransport {
  readonly pid?: number;
  readonly usesWindowsCmdWrapper?: boolean;
  send(line: string): void;
  close(): void;
  onLine(handler: (line: string) => void): void;
  onClose(handler: (reason?: string) => void): void;
}

export interface AcpInitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface AcpSessionSummary {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

export interface AcpPromptResult {
  stopReason?: string;
  usage?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?:
    "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpPermissionToolCall {
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  args?: Record<string, unknown>;
  rawInput?: unknown;
}

export interface AcpPermissionRequest {
  rpcId: string | number;
  sessionId?: string;
  toolCall?: AcpPermissionToolCall;
  options: AcpPermissionOption[];
  rawParams: Record<string, unknown>;
}

export type AcpPermissionOutcome =
  { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface AcpClientOptions {
  /** Human-readable label for logging (e.g. "copilot" or "antigravity"). */
  label: string;
  /** Spawn spec when using stdio transport (required unless `transport` is injected). */
  spawnSpec?: ResolvedSpawnSpec;
  /** Injectable transport for unit tests. */
  transport?: AcpTransport;
  /** Default RPC timeout for control requests (`initialize`, `session/load`, `session/list`). */
  controlTimeoutMs?: number;
  /** Optional vendor-specific `clientCapabilities._meta` passed in `initialize`. */
  clientCapabilitiesMeta?: Record<string, unknown>;
  onPermissionRequest?: (request: AcpPermissionRequest) => void;
  onSessionUpdate?: (
    sessionId: string,
    update: Record<string, unknown>,
  ) => void;
  onVendorNotification?: (
    method: string,
    params: Record<string, unknown>,
  ) => void;
  onClose?: (reason?: string) => void;
}

export class AcpRpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const LIST_SESSIONS_TIMEOUT_MS = 10_000;
const CLOSE_SESSION_TIMEOUT_MS = 3_000;
const CHILD_KILL_GRACE_MS = 2_000;

interface PendingRpc {
  method: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

class StdioAcpTransport implements AcpTransport {
  private readonly child: ChildProcess;
  private readonly usesCmdWrapper: boolean;
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private closed = false;
  private killTimer?: NodeJS.Timeout;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(label: string, spec: ResolvedSpawnSpec) {
    this.usesCmdWrapper = Boolean(spec.usesWindowsCmdWrapper);
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(spec.windowsVerbatimArguments
        ? { windowsVerbatimArguments: true }
        : {}),
    });

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += this.decoder.write(chunk);
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const raw = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.length > 0) {
          this.lineHandler?.(line);
        }
      }
    });

    this.child.stdin?.on("error", (err) => {
      logger.debug(`[acp:${label}:stdin] ${err.message}`);
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        logger.debug(`[acp:${label}:stderr] ${text}`);
      }
    });

    this.child.on("error", (err) => {
      this.handleExit(`spawn error: ${err.message}`);
    });

    this.child.on("exit", (code, signal) => {
      this.handleExit(
        signal ? `exited with signal ${signal}` : `exited with code ${code}`,
      );
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get usesWindowsCmdWrapper(): boolean {
    return this.usesCmdWrapper;
  }

  send(line: string): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new AcpRpcError("ACP transport is closed");
    }
    this.child.stdin.write(`${line}\n`);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.killTimer = terminateChildProcess(this.child, {
      usesWindowsCmdWrapper: this.usesCmdWrapper,
      graceMs: CHILD_KILL_GRACE_MS,
    });
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }

  private handleExit(reason: string): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    const tail = (this.buffer + this.decoder.end()).trim();
    this.buffer = "";
    if (tail.length > 0) {
      this.lineHandler?.(tail);
    }
    const wasClosed = this.closed;
    this.closed = true;
    const handler = this.closeHandler;
    this.closeHandler = undefined;
    if (!wasClosed) {
      handler?.(reason);
    }
  }
}

/**
 * Reusable JSON-RPC 2.0 over stdio client for Agent Client Protocol (ACP v1)
 * servers such as `copilot --acp` and `agy acp --stdio`.
 */
export class AcpClient {
  private readonly label: string;
  private readonly transport: AcpTransport;
  private readonly controlTimeoutMs: number;
  private readonly clientCapabilitiesMeta?: Record<string, unknown>;
  private readonly onPermissionRequestCb?: (req: AcpPermissionRequest) => void;
  private readonly onSessionUpdateCb?: (
    sessionId: string,
    update: Record<string, unknown>,
  ) => void;
  private readonly onVendorNotificationCb?: (
    method: string,
    params: Record<string, unknown>,
  ) => void;
  private readonly onCloseCb?: (reason?: string) => void;

  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private loadingSessionId: string | null = null;

  constructor(options: AcpClientOptions) {
    this.label = options.label;
    this.controlTimeoutMs =
      options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.clientCapabilitiesMeta = options.clientCapabilitiesMeta;
    this.onPermissionRequestCb = options.onPermissionRequest;
    this.onSessionUpdateCb = options.onSessionUpdate;
    this.onVendorNotificationCb = options.onVendorNotification;
    this.onCloseCb = options.onClose;

    if (options.transport) {
      this.transport = options.transport;
    } else if (options.spawnSpec) {
      this.transport = new StdioAcpTransport(options.label, options.spawnSpec);
    } else {
      throw new AcpRpcError("AcpClient requires either transport or spawnSpec");
    }

    this.transport.onLine((line) => this.handleLine(line));
    this.transport.onClose((reason) => this.handleTransportClose(reason));
  }

  get pid(): number | undefined {
    return this.transport.pid;
  }

  get usesWindowsCmdWrapper(): boolean {
    return Boolean(this.transport.usesWindowsCmdWrapper);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async initialize(options?: {
    clientCapabilitiesMeta?: Record<string, unknown>;
  }): Promise<AcpInitializeResult> {
    const meta = options?.clientCapabilitiesMeta ?? this.clientCapabilitiesMeta;
    const clientCapabilities: Record<string, unknown> = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      ...(meta ? { _meta: meta } : {}),
    };
    const raw = await this.sendRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "agent-maestro", version: "3.0.0" },
        clientCapabilities,
      },
      this.controlTimeoutMs,
    );
    const agentInfoRec = asRecord(raw.agentInfo);
    return {
      protocolVersion:
        typeof raw.protocolVersion === "number"
          ? raw.protocolVersion
          : undefined,
      agentInfo: agentInfoRec
        ? {
            name: asString(agentInfoRec.name),
            title: asString(agentInfoRec.title),
            version: asString(agentInfoRec.version),
          }
        : undefined,
      agentCapabilities: asRecord(raw.agentCapabilities),
      raw,
    };
  }

  async listSessions(
    timeoutMs = LIST_SESSIONS_TIMEOUT_MS,
  ): Promise<AcpSessionSummary[]> {
    const raw = await this.sendRequest("session/list", {}, timeoutMs);
    const rawList = Array.isArray(raw.sessions) ? raw.sessions : [];
    const out: AcpSessionSummary[] = [];
    for (const item of rawList) {
      const rec = asRecord(item);
      const sessionId = asString(rec?.sessionId);
      if (!sessionId) {
        continue;
      }
      out.push({
        sessionId,
        cwd: asString(rec?.cwd),
        title: asString(rec?.title),
        updatedAt: asString(rec?.updatedAt),
      });
    }
    return out;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: unknown[];
  }): Promise<Record<string, unknown>> {
    // Suppress replayed `session/update` history chunks while `session/load`
    // is in flight because the canonical disk JSONL is already tailed.
    this.loadingSessionId = params.sessionId;
    try {
      return await this.sendRequest(
        "session/load",
        {
          sessionId: params.sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
        },
        this.controlTimeoutMs,
      );
    } finally {
      if (this.loadingSessionId === params.sessionId) {
        this.loadingSessionId = null;
      }
    }
  }

  async newSession(params: {
    cwd: string;
    mcpServers?: unknown[];
  }): Promise<Record<string, unknown>> {
    return this.sendRequest(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      this.controlTimeoutMs,
    );
  }

  async setConfigOption(params: {
    sessionId: string;
    configId: string;
    value: string;
  }): Promise<Record<string, unknown>> {
    return this.sendRequest(
      "session/set_config_option",
      {
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
      },
      this.controlTimeoutMs,
    );
  }

  /**
   * Sends `session/prompt` with NO control timeout because an agent turn may
   * run for many minutes or pause awaiting human permission approval.
   */
  async prompt(params: {
    sessionId: string;
    text: string;
  }): Promise<AcpPromptResult> {
    const raw = await this.sendRequest(
      "session/prompt",
      {
        sessionId: params.sessionId,
        prompt: [{ type: "text", text: params.text }],
      },
      null,
    );
    return {
      stopReason: asString(raw.stopReason),
      usage: asRecord(raw.usage),
      raw,
    };
  }

  cancel(sessionId: string): void {
    if (this.closed) {
      return;
    }
    this.sendNotification("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      await this.sendRequest(
        "session/close",
        { sessionId },
        CLOSE_SESSION_TIMEOUT_MS,
      );
    } catch {
      // Best-effort cleanup before tearing down child process.
    }
  }

  respondPermission(
    rpcId: string | number,
    outcome: AcpPermissionOutcome,
  ): void {
    if (this.closed) {
      return;
    }
    this.transport.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        result: { outcome },
      }),
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rejectAllPending(new AcpRpcError(`ACP client (${this.label}) closed`));
    this.transport.close();
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(
        new AcpRpcError(`ACP client (${this.label}) is closed`),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: PendingRpc = { method, resolve, reject };
      if (timeoutMs !== null && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new AcpRpcError(
              `ACP request "${method}" timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        entry.timer.unref();
      }
      this.pending.set(id, entry);
      try {
        this.transport.send(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        );
      } catch (err) {
        if (entry.timer) {
          clearTimeout(entry.timer);
        }
        this.pending.delete(id);
        reject(err instanceof Error ? err : new AcpRpcError(String(err)));
      }
    });
  }

  private sendNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    this.transport.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      logger.debug(
        `[acp:${this.label}] ignoring non-JSON stdout line: ${line.slice(0, 120)}`,
      );
      return;
    }

    const msg = asRecord(parsed);
    if (!msg) {
      return;
    }

    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const method = asString(msg.method);

    // 1. Server -> Client JSON-RPC request (both `id` and `method` present).
    if (hasId && method) {
      this.handleServerRequest(
        msg.id as string | number,
        method,
        asRecord(msg.params) ?? {},
      );
      return;
    }

    // 2. Response to one of our outgoing JSON-RPC requests.
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      const errRec = asRecord(msg.error);
      if (errRec) {
        const message =
          asString(errRec.message) ?? `ACP "${entry.method}" failed with error`;
        const code = typeof errRec.code === "number" ? errRec.code : undefined;
        entry.reject(new AcpRpcError(message, code, errRec.data));
        return;
      }
      entry.resolve(asRecord(msg.result) ?? {});
      return;
    }

    // 3. Server -> Client notification (`method` without `id`).
    if (method) {
      const params = asRecord(msg.params) ?? {};
      if (method === "session/update") {
        const sessionId = asString(params.sessionId);
        const update = asRecord(params.update);
        if (sessionId && update) {
          if (this.loadingSessionId === sessionId) {
            return;
          }
          this.onSessionUpdateCb?.(sessionId, update);
        }
        return;
      }
      this.onVendorNotificationCb?.(method, params);
    }
  }

  private handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === "session/request_permission") {
      const rawOptions = Array.isArray(params.options) ? params.options : [];
      const options: AcpPermissionOption[] = [];
      for (const rawOpt of rawOptions) {
        const rec = asRecord(rawOpt);
        const optionId = asString(rec?.optionId);
        if (!optionId) {
          continue;
        }
        options.push({
          optionId,
          name: asString(rec?.name) ?? optionId,
          kind: asString(rec?.kind),
        });
      }
      const rawToolCall = asRecord(params.toolCall);
      const toolCall: AcpPermissionToolCall | undefined = rawToolCall
        ? {
            toolCallId: asString(rawToolCall.toolCallId),
            name: asString(rawToolCall.name),
            title: asString(rawToolCall.title),
            kind: asString(rawToolCall.kind),
            status: asString(rawToolCall.status),
            args: asRecord(rawToolCall.args),
            rawInput: rawToolCall.rawInput,
          }
        : undefined;
      if (this.onPermissionRequestCb) {
        this.onPermissionRequestCb({
          rpcId,
          sessionId: asString(params.sessionId),
          toolCall,
          options,
          rawParams: params,
        });
      } else {
        this.respondPermission(rpcId, { outcome: "cancelled" });
      }
      return;
    }

    logger.warn(
      `[acp:${this.label}] rejecting unsupported server request "${method}"`,
    );
    try {
      this.transport.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId,
          error: {
            code: -32601,
            message: `Unsupported client method: ${method}`,
          },
        }),
      );
    } catch {
      // Ignore send error on closing transport.
    }
  }

  private handleTransportClose(reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rejectAllPending(
      new AcpRpcError(
        `ACP process (${this.label}) closed${reason ? `: ${reason}` : ""}`,
      ),
    );
    this.onCloseCb?.(reason);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      entry.reject(err);
    }
  }
}
