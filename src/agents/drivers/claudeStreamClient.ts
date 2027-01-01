import { type ChildProcess, spawn } from "child_process";
import { randomUUID } from "crypto";
import { StringDecoder } from "string_decoder";

import {
  type ResolvedSpawnSpec,
  buildCliSpawnSpec,
  isCliAvailable,
  terminateChildProcess,
} from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";

export interface ClaudeStreamTransport {
  readonly pid?: number;
  send(line: string): void;
  /**
   * Writes a single NDJSON line and resolves once the underlying stream's
   * write callback completes (rejecting with `ClaudePreWriteClosedError` if
   * closed before attempting any bytes, or `ClaudePromptWriteError` if the
   * write fails partway through).
   */
  sendAsync?(line: string): Promise<void>;
  close(): void;
  closeAndWait?(timeoutMs?: number): Promise<boolean>;
  waitForExit?(): Promise<void>;
  onLine(handler: (line: string) => void): void;
  onClose(handler: (reason?: string) => void): void;
}

export interface ClaudePermissionSuggestion {
  type: string;
  destination?: string;
  [key: string]: unknown;
}

export interface ClaudeControlRequestMessage {
  requestId: string;
  subtype: string;
  rawRequest: Record<string, unknown>;
}

export interface ClaudeResultMessage {
  terminalReason?: string;
  stopReason?: string;
  subtype?: string;
  isError: boolean;
  result?: string;
  sessionId?: string;
  /** Plural user-message UUID list emitted by Claude Code when attributing a turn result. */
  userMessageUuids?: string[];
  /** Singular user-message UUID emitted by some Claude Code builds. */
  userMessageUuid?: string;
  /** Origin kind (e.g. `"human"`, `"task-notification"`) when reported on result frames. */
  originKind?: string;
}

export interface ClaudeInterruptReceipt {
  cancelled?: string[];
  stillQueued?: string[];
}

export interface ClaudeStreamClientOptions {
  /** Session ID to resume or create (omit when `noSessionPersistence` is true for read-only metadata probing). */
  sessionId: string;
  /** `"resume"` passes `--resume <sessionId>` (default); `"create"` passes `--session-id <sessionId>`. */
  mode?: "resume" | "create";
  cwd: string;
  /**
   * Effective custom `CLAUDE_CONFIG_DIR` for this spawn, or `null` to explicitly
   * select the default `~/.claude` profile (stripping any inherited host
   * `CLAUDE_CONFIG_DIR` so trust lookup and child runtime always agree).
   * Omit (`undefined`) to preserve existing behavior when not explicitly specified.
   */
  claudeHome?: string | null;
  claudeCommand?: string;
  /** Optional startup overrides passed as CLI flags when spawning `claude`. */
  initialModel?: string;
  initialEffort?: string;
  initialPermissionMode?: string;
  /** Pass `--allow-dangerously-skip-permissions` to enable switching into `bypassPermissions`. */
  allowDangerouslySkipPermissions?: boolean;
  /** Spawn without persisting a session (used for read-only model/config catalog probing). */
  noSessionPersistence?: boolean;
  /** Inject custom transport (primarily for unit tests). */
  transport?: ClaudeStreamTransport;
  requestTimeoutMs?: number;
  onControlRequest?: (request: ClaudeControlRequestMessage) => void;
  onControlCancel?: (requestId: string) => void;
  onResult?: (result: ClaudeResultMessage) => void;
  onStreamActivity?: (eventType: string, msg: Record<string, unknown>) => void;
  onSessionIdMismatch?: (reportedSessionId: string) => void;
  onClose?: (reason?: string) => void;
}

export interface ClaudeInitializeResult {
  pid?: number;
  raw: Record<string, unknown>;
}

export class ClaudeStreamError extends Error {
  readonly code?: "timeout" | "closed" | "rpc_error";

  constructor(message: string, code?: "timeout" | "closed" | "rpc_error") {
    super(message);
    this.name = "ClaudeStreamError";
    this.code = code;
  }
}

/**
 * Thrown when a Claude stdio transport refuses a write BEFORE attempting to
 * send any bytes (e.g. already closed or stdin already destroyed), so retrying
 * is guaranteed safe and never duplicates a turn.
 */
export class ClaudePreWriteClosedError extends ClaudeStreamError {
  constructor(message: string) {
    super(message);
    this.name = "ClaudePreWriteClosedError";
  }
}

/**
 * Thrown when `stdin.write` fails partway through writing a user prompt frame,
 * leaving turn delivery uncertain.
 */
export class ClaudePromptWriteError extends ClaudeStreamError {
  constructor(message: string) {
    super(message);
    this.name = "ClaudePromptWriteError";
  }
}

const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;
const CHILD_KILL_GRACE_MS = 2_000;

const CLAUDE_STRIPPED_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
];

export const CLAUDE_MANAGED_SESSION_ENV_VAR = "AGENT_MAESTRO_MANAGED_SESSION";

/**
 * Builds a cross-platform `spawn` spec for `claude -p --resume <id>` in
 * bidirectional SDK `stream-json` mode.
 */
export function buildClaudeSpawnSpec(
  command: string,
  sessionId: string,
  options: {
    cwd: string;
    mode?: "resume" | "create";
    claudeHome?: string | null;
    baseEnv?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    initialModel?: string;
    initialEffort?: string;
    initialPermissionMode?: string;
    allowDangerouslySkipPermissions?: boolean;
    noSessionPersistence?: boolean;
  },
): ResolvedSpawnSpec {
  const args = ["-p"];
  if (options.noSessionPersistence) {
    args.push("--no-session-persistence");
  } else if (options.mode === "create") {
    args.push("--session-id", sessionId);
  } else {
    args.push("--resume", sessionId);
  }
  if (
    !options.noSessionPersistence &&
    (options.allowDangerouslySkipPermissions ||
      options.initialPermissionMode === "bypassPermissions")
  ) {
    args.push("--allow-dangerously-skip-permissions");
  }
  args.push(
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool",
    "stdio",
  );
  if (options.initialModel) {
    args.push("--model", options.initialModel);
  }
  if (options.initialEffort) {
    args.push("--effort", options.initialEffort);
  }
  if (options.initialPermissionMode) {
    args.push("--permission-mode", options.initialPermissionMode);
  }

  const stripEnv =
    options.claudeHome === null
      ? [...CLAUDE_STRIPPED_ENV_VARS, "CLAUDE_CONFIG_DIR"]
      : CLAUDE_STRIPPED_ENV_VARS;
  const setEnv: Record<string, string> = {
    [CLAUDE_MANAGED_SESSION_ENV_VAR]: "1",
    // Without an explicit entrypoint, Claude CLI stamps new `-p --input-format stream-json`
    // transcripts as `sdk-cli`, which Podium's sidebar hides by default.
    ...(options.mode === "create" && !options.noSessionPersistence
      ? { CLAUDE_CODE_ENTRYPOINT: "podium" }
      : {}),
    ...(typeof options.claudeHome === "string" && options.claudeHome.length > 0
      ? { CLAUDE_CONFIG_DIR: options.claudeHome }
      : {}),
  };

  return buildCliSpawnSpec(command, args, {
    cwd: options.cwd,
    baseEnv: options.baseEnv,
    platform: options.platform,
    stripEnv,
    setEnv,
  });
}

export function isClaudeCliAvailable(
  command = "claude",
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return isCliAvailable(command, platform);
}

class ClaudeStdioTransport implements ClaudeStreamTransport {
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

  constructor(spec: ResolvedSpawnSpec) {
    this.usesWindowsCmdWrapper = Boolean(spec.usesWindowsCmdWrapper);
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });

    this.child.stdin?.on("error", (err) => {
      // A broken stdin pipe does not guarantee the child has already exited;
      // terminate it explicitly so it cannot linger as an orphaned writer.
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
      logger.debug(`claude stream-json stderr: ${text.trim()}`);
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

  get pid(): number | undefined {
    return this.child.pid;
  }

  send(line: string): void {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new ClaudePreWriteClosedError("Claude stream transport is closed");
    }
    this.child.stdin.write(`${line}\n`);
  }

  sendAsync(line: string): Promise<void> {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(
        new ClaudePreWriteClosedError("Claude stream transport is closed"),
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
            err instanceof ClaudeStreamError
              ? err
              : new ClaudePromptWriteError(
                  `Claude stdin write failed: ${err.message}`,
                ),
          );
        } else {
          resolve();
        }
      };
      const onError = (err: Error) => finish(err);
      const onClose = () =>
        finish(
          new ClaudePromptWriteError("Claude transport closed during write"),
        );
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

interface PendingControlCall {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Bidirectional SDK `stream-json` stdio client for Claude Code.
 */
export class ClaudeStreamClient {
  readonly targetSessionId: string;
  private readonly options: ClaudeStreamClientOptions;
  private transport?: ClaudeStreamTransport;
  private nextReqSeq = 1;
  private readonly pendingControls = new Map<string, PendingControlCall>();
  private connected = false;
  private closed = false;
  private closeReason?: string;
  private reportedPid?: number;
  private sessionMismatchError?: string;

  constructor(options: ClaudeStreamClientOptions) {
    this.targetSessionId = options.sessionId;
    this.options = options;
  }

  get isOpen(): boolean {
    return this.connected && !this.closed;
  }

  get hasReportedPid(): boolean {
    return this.reportedPid !== undefined;
  }

  /**
   * Returns all known PIDs associated with this child (wrapper PID on Windows
   * plus the real `claude` PID reported by `initialize`).
   */
  getOwnedPids(): number[] {
    const pids = new Set<number>();
    if (this.transport?.pid) {
      pids.add(this.transport.pid);
    }
    if (this.reportedPid) {
      pids.add(this.reportedPid);
    }
    return Array.from(pids);
  }

  async connect(): Promise<ClaudeInitializeResult> {
    if (this.closed) {
      throw new ClaudeStreamError("ClaudeStreamClient is closed", "closed");
    }
    if (this.connected) {
      return { pid: this.reportedPid, raw: {} };
    }

    const transport =
      this.options.transport ?? this.createDefaultStdioTransport();
    this.transport = transport;
    transport.onLine((line) => this.handleIncomingLine(line));
    transport.onClose((reason) => this.handleTransportClose(reason));

    try {
      const initPayload = await this.sendControlRequest({
        subtype: "initialize",
      });
      const pid =
        typeof initPayload.pid === "number" && Number.isInteger(initPayload.pid)
          ? initPayload.pid
          : undefined;
      if (pid) {
        this.reportedPid = pid;
      }
      this.connected = true;
      return { pid, raw: initPayload };
    } catch (error) {
      this.close();
      throw error;
    }
  }

  sendUserMessage(text: string, uuid = randomUUID()): string {
    if (this.closed || !this.transport) {
      throw new ClaudePreWriteClosedError(
        this.closeReason
          ? `Claude process closed: ${this.closeReason}`
          : "Claude stream client is not connected",
      );
    }
    this.transport.send(
      JSON.stringify({
        type: "user",
        uuid,
        message: { role: "user", content: text },
      }),
    );
    return uuid;
  }

  async sendUserMessageConfirmed(
    text: string,
    uuid = randomUUID(),
  ): Promise<string> {
    if (this.closed || !this.transport) {
      throw new ClaudePreWriteClosedError(
        this.closeReason
          ? `Claude process closed: ${this.closeReason}`
          : "Claude stream client is not connected",
      );
    }
    const payload = JSON.stringify({
      type: "user",
      uuid,
      message: { role: "user", content: text },
    });
    if (this.transport.sendAsync) {
      try {
        await this.transport.sendAsync(payload);
      } catch (error) {
        if (error instanceof ClaudePreWriteClosedError) {
          throw error;
        }
        if (error instanceof ClaudePromptWriteError) {
          throw error;
        }
        throw new ClaudePromptWriteError(
          error instanceof Error ? error.message : String(error),
        );
      }
    } else {
      this.transport.send(payload);
    }
    return uuid;
  }

  async sendInterrupt(options?: {
    cancelQueued?: boolean;
  }): Promise<ClaudeInterruptReceipt> {
    const res = await this.sendControlRequest({
      subtype: "interrupt",
      ...(options?.cancelQueued ? { cancel_queued: true } : {}),
    });
    const toStringList = (val: unknown): string[] | undefined =>
      Array.isArray(val)
        ? val.filter((entry): entry is string => typeof entry === "string")
        : undefined;
    const cancelled = toStringList(res.cancelled) ?? toStringList(res.canceled);
    const stillQueued =
      toStringList(res.still_queued) ?? toStringList(res.stillQueued);
    return {
      ...(cancelled ? { cancelled } : {}),
      ...(stillQueued ? { stillQueued } : {}),
    };
  }

  async setModel(model: string): Promise<string | undefined> {
    const res = await this.sendControlRequest({
      subtype: "set_model",
      model,
    });
    return typeof res.model === "string" ? res.model : undefined;
  }

  async setPermissionMode(mode: string): Promise<string | undefined> {
    const res = await this.sendControlRequest({
      subtype: "set_permission_mode",
      mode,
    });
    return typeof res.mode === "string" ? res.mode : undefined;
  }

  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    await this.sendControlRequest({
      subtype: "apply_flag_settings",
      settings,
    });
  }

  async stopTask(taskId: string): Promise<Record<string, unknown>> {
    return this.sendControlRequest({
      subtype: "stop_task",
      task_id: taskId,
    });
  }

  sendControlRequest(
    request: Record<string, unknown>,
    timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.closed || !this.transport) {
      return Promise.reject(
        new ClaudeStreamError(
          this.closeReason
            ? `Claude process closed: ${this.closeReason}`
            : "Claude stream client is not connected",
          "closed",
        ),
      );
    }

    const requestId = `am_ctrl_${this.nextReqSeq++}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(requestId);
        reject(
          new ClaudeStreamError(
            `Claude control request "${String(request.subtype ?? "unknown")}" timed out after ${timeoutMs}ms`,
            "timeout",
          ),
        );
      }, timeoutMs);
      timer.unref();

      this.pendingControls.set(requestId, { resolve, reject, timer });

      try {
        this.transport!.send(
          JSON.stringify({
            type: "control_request",
            request_id: requestId,
            request,
          }),
        );
      } catch (error) {
        clearTimeout(timer);
        this.pendingControls.delete(requestId);
        reject(
          error instanceof Error ? error : new ClaudeStreamError(String(error)),
        );
      }
    });
  }

  respondControlSuccess(
    requestId: string,
    response: Record<string, unknown>,
  ): void {
    if (this.closed || !this.transport) {
      throw new ClaudeStreamError("Claude stream client is closed", "closed");
    }
    this.transport.send(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response,
        },
      }),
    );
  }

  respondControlError(requestId: string, errorMessage: string): void {
    if (this.closed || !this.transport) {
      return;
    }
    this.transport.send(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: errorMessage,
        },
      }),
    );
  }

  close(): void {
    if (this.closed) {
      this.transport?.close();
      return;
    }
    this.closed = true;
    this.connected = false;
    this.rejectAllPending(this.sessionMismatchError ?? "closed by client");
    this.transport?.close();
  }

  async closeAndWait(timeoutMs = CHILD_KILL_GRACE_MS): Promise<boolean> {
    if (!this.closed) {
      this.closed = true;
      this.connected = false;
      this.rejectAllPending(this.sessionMismatchError ?? "closed by client");
    }
    const transport = this.transport;
    if (!transport) {
      return true;
    }
    if (transport.closeAndWait) {
      return transport.closeAndWait(timeoutMs);
    }
    transport.close();
    return true;
  }

  waitForExit(): Promise<void> {
    const transport = this.transport;
    if (transport?.waitForExit) {
      return transport.waitForExit();
    }
    return Promise.resolve();
  }

  private createDefaultStdioTransport(): ClaudeStreamTransport {
    const command = this.options.claudeCommand ?? "claude";
    const spec = buildClaudeSpawnSpec(command, this.targetSessionId, {
      cwd: this.options.cwd,
      mode: this.options.mode,
      claudeHome: this.options.claudeHome,
      initialModel: this.options.initialModel,
      initialEffort: this.options.initialEffort,
      initialPermissionMode: this.options.initialPermissionMode,
      allowDangerouslySkipPermissions:
        this.options.allowDangerouslySkipPermissions,
      noSessionPersistence: this.options.noSessionPersistence,
    });
    return new ClaudeStdioTransport(spec);
  }

  private handleIncomingLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      logger.debug(
        `Ignoring non-JSON line from claude stream-json: ${line.slice(0, 120)}`,
      );
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) {
      return;
    }

    const type = typeof msg.type === "string" ? msg.type : undefined;
    if (!type) {
      return;
    }

    if (type === "control_response") {
      const resp = asRecord(msg.response);
      const reqId =
        typeof resp?.request_id === "string" ? resp.request_id : undefined;
      if (reqId && this.pendingControls.has(reqId)) {
        const entry = this.pendingControls.get(reqId)!;
        this.pendingControls.delete(reqId);
        clearTimeout(entry.timer);

        if (resp?.subtype === "error") {
          const errMsg =
            typeof resp.error === "string"
              ? resp.error
              : "Claude control request failed";
          entry.reject(new ClaudeStreamError(errMsg, "rpc_error"));
        } else {
          entry.resolve(asRecord(resp?.response) ?? {});
        }
      }
      return;
    }

    if (type === "control_cancel_request") {
      const reqId =
        typeof msg.request_id === "string" ? msg.request_id : undefined;
      if (reqId) {
        this.options.onControlCancel?.(reqId);
      }
      return;
    }

    if (type === "control_request") {
      const reqId =
        typeof msg.request_id === "string" ? msg.request_id : undefined;
      const reqBody = asRecord(msg.request);
      const subtype =
        typeof reqBody?.subtype === "string" ? reqBody.subtype : undefined;
      if (!reqId || !reqBody || !subtype) {
        return;
      }

      if (!this.options.onControlRequest) {
        logger.warn(
          `Claude sent unhandled control_request "${subtype}" (id=${reqId}); replying with error`,
        );
        this.respondControlError(
          reqId,
          `Unsupported control request: ${subtype}`,
        );
        return;
      }

      try {
        this.options.onControlRequest({
          requestId: reqId,
          subtype,
          rawRequest: reqBody,
        });
      } catch (error) {
        logger.warn(
          `Error handling Claude control_request "${subtype}":`,
          error,
        );
        this.respondControlError(
          reqId,
          error instanceof Error ? error.message : String(error),
        );
      }
      return;
    }

    // Claude's stream-json CLI emits `system/init` only after the first `user`
    // message arrives, so waiting on it inside `connect()` would deadlock.
    // We verify `session_id` as soon as `system/init` arrives and abort immediately
    // on any mismatch.
    if (type === "system" && msg.subtype === "init") {
      const reportedSessionId =
        typeof msg.session_id === "string" ? msg.session_id : undefined;
      if (reportedSessionId && reportedSessionId !== this.targetSessionId) {
        const verb = this.options.mode === "create" ? "started" : "resumed";
        this.sessionMismatchError = `Claude ${verb} into unexpected session_id "${reportedSessionId}" (expected "${this.targetSessionId}")`;
        logger.warn(this.sessionMismatchError);
        this.options.onSessionIdMismatch?.(reportedSessionId);
        this.close();
        this.options.onClose?.(this.sessionMismatchError);
        return;
      }
    }

    if (type === "result") {
      const rawUuids = Array.isArray(msg.user_message_uuids)
        ? msg.user_message_uuids.filter(
            (entry): entry is string => typeof entry === "string",
          )
        : undefined;
      const rawOrigin = asRecord(msg.origin);
      const originKind =
        typeof rawOrigin?.kind === "string"
          ? rawOrigin.kind
          : typeof msg.origin === "string"
            ? msg.origin
            : typeof msg.origin_kind === "string"
              ? msg.origin_kind
              : undefined;
      const resultMsg: ClaudeResultMessage = {
        terminalReason:
          typeof msg.terminal_reason === "string"
            ? msg.terminal_reason
            : undefined,
        stopReason:
          typeof msg.stop_reason === "string" ? msg.stop_reason : undefined,
        subtype: typeof msg.subtype === "string" ? msg.subtype : undefined,
        isError: Boolean(msg.is_error),
        result: typeof msg.result === "string" ? msg.result : undefined,
        sessionId:
          typeof msg.session_id === "string" ? msg.session_id : undefined,
        ...(rawUuids ? { userMessageUuids: rawUuids } : {}),
        ...(typeof msg.user_message_uuid === "string"
          ? { userMessageUuid: msg.user_message_uuid }
          : {}),
        ...(originKind ? { originKind } : {}),
      };
      this.options.onResult?.(resultMsg);
      this.options.onStreamActivity?.(type, msg);
      return;
    }

    if (type === "assistant" || type === "user" || type === "system") {
      this.options.onStreamActivity?.(type, msg);
    }
  }

  private handleTransportClose(reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.connected = false;
    this.closeReason = reason;
    this.rejectAllPending(reason ?? "transport closed");
    this.options.onClose?.(reason);
  }

  private rejectAllPending(reason: string): void {
    const error = new ClaudeStreamError(
      `Claude process closed: ${reason}`,
      "closed",
    );
    for (const [id, entry] of this.pendingControls) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pendingControls.delete(id);
    }
  }
}
