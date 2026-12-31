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
  /**
   * Writes a single JSON-RPC line and resolves once the underlying stream's
   * write callback completes (rejecting on immediate broken-pipe/closed errors).
   */
  sendAsync?(line: string): Promise<void>;
  close(): void;
  /** Closes the transport and awaits confirmed child process exit (returns true if exited within timeoutMs). */
  closeAndWait?(timeoutMs?: number): Promise<boolean>;
  /** Resolves once the underlying OS process actually exits (even after `closeAndWait` times out). */
  waitForExit?(): Promise<void>;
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
  /** Return false to cancel a form that the current session cannot handle. */
  onElicitation?: (
    rpcId: string | number,
    params: Record<string, unknown>,
  ) => boolean;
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
  readonly timedOut?: boolean;

  constructor(
    message: string,
    code?: number,
    data?: unknown,
    timedOut?: boolean,
  ) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
    this.timedOut = timedOut;
  }
}

/**
 * Thrown by `AcpClient.startPrompt` when the underlying transport write fails
 * partway through (`sendAsync` rejection after attempting to write the prompt
 * frame), leaving turn-1 dispatch state uncertain.
 */
export class AcpPromptWriteError extends AcpRpcError {
  constructor(message: string) {
    super(message);
    this.name = "AcpPromptWriteError";
  }
}

/**
 * Thrown when a transport refuses a write BEFORE attempting to send any bytes
 * (e.g. transport already closed or stdin already destroyed), so retrying is
 * guaranteed safe and never duplicates turn 1.
 */
export class AcpPreWriteClosedError extends AcpRpcError {
  constructor(message: string) {
    super(message);
    this.name = "AcpPreWriteClosedError";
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
  /** Optional synchronous callback invoked inside `handleLine` BEFORE the next line in the same chunk is parsed. */
  onResult?: (result: Record<string, unknown>) => void;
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
  private exited = false;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;
  private killTimer?: NodeJS.Timeout;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  constructor(label: string, spec: ResolvedSpawnSpec) {
    this.usesCmdWrapper = Boolean(spec.usesWindowsCmdWrapper);
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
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
      if (this.child.pid === undefined) {
        this.markExited();
      }
      this.handleExit(`spawn error: ${err.message}`);
    });

    this.child.on("exit", (code, signal) => {
      this.markExited();
      this.handleExit(
        signal ? `exited with signal ${signal}` : `exited with code ${code}`,
      );
    });

    this.child.once("close", () => {
      if (this.child.pid === undefined) {
        this.markExited();
      }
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
      throw new AcpPreWriteClosedError("ACP transport is closed");
    }
    this.child.stdin.write(`${line}\n`);
  }

  sendAsync(line: string): Promise<void> {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(
        new AcpPreWriteClosedError("ACP transport is closed"),
      );
    }
    const stdin = this.child.stdin;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error | null) => {
        if (settled) {
          return;
        }
        settled = true;
        stdin.off("error", onError);
        stdin.off("close", onClose);
        if (err) {
          reject(
            err instanceof AcpRpcError
              ? err
              : new AcpRpcError(`ACP stdin write failed: ${err.message}`),
          );
        } else {
          resolve();
        }
      };
      const onError = (err: Error) => finish(err);
      const onClose = () =>
        finish(new AcpRpcError("ACP transport closed during write"));
      stdin.once("error", onError);
      stdin.once("close", onClose);
      try {
        stdin.write(`${line}\n`, (err) => {
          finish(err ?? null);
        });
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) {
      if (!this.exited) {
        if (this.killTimer) {
          clearTimeout(this.killTimer);
          this.killTimer = undefined;
        }
        this.killTimer = terminateChildProcess(this.child, {
          usesWindowsCmdWrapper: this.usesCmdWrapper,
          graceMs: 250,
        });
      }
      return;
    }
    this.closed = true;
    this.killTimer = terminateChildProcess(this.child, {
      usesWindowsCmdWrapper: this.usesCmdWrapper,
      graceMs: CHILD_KILL_GRACE_MS,
    });
  }

  async closeAndWait(timeoutMs = CHILD_KILL_GRACE_MS): Promise<boolean> {
    const budget = Math.max(50, timeoutMs);
    const graceMs = Math.max(25, Math.floor(budget / 2));
    if (!this.closed) {
      this.closed = true;
      this.killTimer = terminateChildProcess(this.child, {
        usesWindowsCmdWrapper: this.usesCmdWrapper,
        graceMs,
      });
    } else if (!this.exited) {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
      this.killTimer = terminateChildProcess(this.child, {
        usesWindowsCmdWrapper: this.usesCmdWrapper,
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
      return await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), budget);
          timer.unref();
        }),
      ]);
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
  private readonly onElicitation?: AcpClientOptions["onElicitation"];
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
    this.onElicitation = options.onElicitation;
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
      ...(this.onElicitation ? { elicitation: { form: {} } } : {}),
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
    onResult?: (result: Record<string, unknown>) => void;
  }): Promise<Record<string, unknown>> {
    // Suppress replayed historical message/tool `session/update` chunks while
    // `session/load` is in flight (the canonical disk JSONL is already tailed),
    // while still forwarding config/mode updates in wire order.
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
        (result) => {
          if (this.loadingSessionId === params.sessionId) {
            this.loadingSessionId = null;
          }
          params.onResult?.(result);
        },
      );
    } finally {
      if (this.loadingSessionId === params.sessionId) {
        this.loadingSessionId = null;
      }
    }
  }

  async forkSession(params: {
    sessionId: string;
    cwd: string;
    mcpServers?: unknown[];
    onResult?: (result: Record<string, unknown>) => void;
  }): Promise<Record<string, unknown>> {
    return this.sendRequest(
      "session/fork",
      {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      this.controlTimeoutMs,
      params.onResult,
    );
  }

  async newSession(params: {
    cwd: string;
    mcpServers?: unknown[];
    onResult?: (result: Record<string, unknown>) => void;
  }): Promise<Record<string, unknown>> {
    return this.sendRequest(
      "session/new",
      {
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
      },
      this.controlTimeoutMs,
      params.onResult,
    );
  }

  async setConfigOption(params: {
    sessionId: string;
    configId: string;
    value: string;
    onResult?: (result: Record<string, unknown>) => void;
  }): Promise<Record<string, unknown>> {
    return this.sendRequest(
      "session/set_config_option",
      {
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
      },
      this.controlTimeoutMs,
      params.onResult,
    );
  }

  /**
   * Sends `session/prompt` and resolves once the request frame has been written
   * to the transport without immediate write/EPIPE errors, returning an
   * asynchronous `completion` promise for the long-running turn result.
   */
  async startPrompt(params: {
    sessionId: string;
    text: string;
  }): Promise<{ completion: Promise<AcpPromptResult> }> {
    if (this.closed) {
      throw new AcpPreWriteClosedError(`ACP client (${this.label}) is closed`);
    }
    const id = this.nextId++;
    let resolveCompletion!: (raw: Record<string, unknown>) => void;
    let rejectCompletion!: (err: Error) => void;
    const rawCompletion = new Promise<Record<string, unknown>>(
      (resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      },
    );

    const entry: PendingRpc = {
      method: "session/prompt",
      resolve: resolveCompletion,
      reject: rejectCompletion,
    };
    this.pending.set(id, entry);

    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "session/prompt",
      params: {
        sessionId: params.sessionId,
        prompt: [{ type: "text", text: params.text }],
      },
    });

    try {
      if (this.transport.sendAsync) {
        await this.transport.sendAsync(frame);
      } else {
        this.transport.send(frame);
      }
    } catch (err) {
      this.pending.delete(id);
      // Avoid unhandled rejection on the unused completion promise.
      rawCompletion.catch(() => undefined);
      if (err instanceof AcpPreWriteClosedError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new AcpPromptWriteError(message);
    }

    const completion = rawCompletion.then((raw) => ({
      stopReason: asString(raw.stopReason),
      usage: asRecord(raw.usage),
      raw,
    }));

    return { completion };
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
    this.respond(rpcId, { outcome });
  }

  respondElicitation(
    rpcId: string | number,
    content?: Record<string, unknown>,
  ): void {
    this.respond(
      rpcId,
      content ? { action: "accept", content } : { action: "cancel" },
    );
  }

  private respond(
    rpcId: string | number,
    result: Record<string, unknown>,
  ): void {
    if (this.closed) {
      return;
    }
    this.transport.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        result,
      }),
    );
  }

  close(): void {
    if (this.closed) {
      // Retry termination in case a prior `closeAndWait` timed out on a stubborn child.
      this.transport.close();
      return;
    }
    this.closed = true;
    this.rejectAllPending(new AcpRpcError(`ACP client (${this.label}) closed`));
    this.transport.close();
  }

  async closeAndWait(timeoutMs = CHILD_KILL_GRACE_MS): Promise<boolean> {
    if (!this.closed) {
      this.closed = true;
      this.rejectAllPending(
        new AcpRpcError(`ACP client (${this.label}) closed`),
      );
    }
    if (this.transport.closeAndWait) {
      return this.transport.closeAndWait(timeoutMs);
    }
    this.transport.close();
    return true;
  }

  waitForExit(): Promise<void> {
    if (this.transport.waitForExit) {
      return this.transport.waitForExit();
    }
    return Promise.resolve();
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null,
    onResult?: (result: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(
        new AcpRpcError(`ACP client (${this.label}) is closed`),
      );
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: PendingRpc = { method, resolve, reject, onResult };
      if (timeoutMs !== null && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new AcpRpcError(
              `ACP request "${method}" timed out after ${timeoutMs}ms`,
              undefined,
              undefined,
              true,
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
      const result = asRecord(msg.result) ?? {};
      if (entry.onResult) {
        try {
          entry.onResult(result);
        } catch (err) {
          logger.debug(
            `[acp:${this.label}] onResult callback error for ${entry.method}:`,
            err,
          );
        }
      }
      entry.resolve(result);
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
            const kind = asString(update.sessionUpdate);
            const isConfigUpdate =
              kind === "config_option_update" ||
              kind === "current_mode_update" ||
              Array.isArray(update.configOptions) ||
              typeof update.currentModeId === "string";
            if (!isConfigUpdate) {
              return;
            }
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
    if (method === "elicitation/create" && this.onElicitation) {
      if (params.mode !== "form") {
        logger.debug(
          `[acp:${this.label}] cancelling unsupported elicitation mode: ${String(params.mode ?? "missing")}`,
        );
        this.respondElicitation(rpcId);
      } else if (!this.onElicitation(rpcId, params)) {
        logger.debug(
          `[acp:${this.label}] cancelling rejected form elicitation`,
        );
        this.respondElicitation(rpcId);
      }
      return;
    }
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
