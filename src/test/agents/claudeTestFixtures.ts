import * as fs from "fs/promises";
import * as path from "path";

import {
  ClaudeDriver,
  type ClaudeDriverOptions,
} from "../../agents/drivers/claudeDriver";
import {
  ClaudeStreamClient,
  type ClaudeStreamClientOptions,
  type ClaudeStreamTransport,
} from "../../agents/drivers/claudeStreamClient";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { serializeCwdIdentity } from "../../agents/drivers/pathSafety";

export interface ScriptedClaudeTransportOptions {
  pid?: number;
  initializePid?: number;
  deferInitialize?: boolean;
  /**
   * When enabled, auto-replies `success` to `set_model`, `set_permission_mode`,
   * and `apply_flag_settings` control requests (after `onControlSend` returns false).
   */
  autoConfig?: boolean | { sync?: boolean };
  onSend?: (
    msg: Record<string, unknown>,
    transport: ScriptedClaudeTransport,
  ) => boolean;
  onControlSend?: (
    req: Record<string, unknown>,
    reqId: string,
    transport: ScriptedClaudeTransport,
  ) => boolean;
  sendAsync?: (
    line: string,
    transport: ScriptedClaudeTransport,
  ) => Promise<void>;
  notifyOnClose?: boolean;
  deferExitOnClose?: boolean;
  closeAndWaitResult?: boolean;
  closeAndWait?: (
    transport: ScriptedClaudeTransport,
    timeoutMs?: number,
  ) => Promise<boolean>;
}

export class ScriptedClaudeTransport implements ClaudeStreamTransport {
  readonly pid?: number;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  closeAndWaitResult: boolean;
  closeAndWaitCalls = 0;
  deferExitOnClose: boolean;
  sendAsync?: (line: string) => Promise<void>;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly initializePid?: number;
  private readonly deferInitialize: boolean;
  private readonly autoConfig?: { sync?: boolean };
  private pendingInitReqId?: string;
  private readonly onSend?: (
    msg: Record<string, unknown>,
    transport: ScriptedClaudeTransport,
  ) => boolean;
  private readonly onControlSend?: (
    req: Record<string, unknown>,
    reqId: string,
    transport: ScriptedClaudeTransport,
  ) => boolean;
  private readonly notifyOnClose: boolean;
  private exited = false;
  private hasUnfinishedExit = false;
  private resolveExit!: () => void;
  private readonly exitPromise: Promise<void>;
  private readonly customCloseAndWait?: (
    transport: ScriptedClaudeTransport,
    timeoutMs?: number,
  ) => Promise<boolean>;

  constructor(options: ScriptedClaudeTransportOptions = {}) {
    this.pid = options.pid;
    this.initializePid = options.initializePid;
    this.deferInitialize = options.deferInitialize ?? false;
    this.autoConfig =
      options.autoConfig === true
        ? {}
        : options.autoConfig === false
          ? undefined
          : options.autoConfig;
    this.onSend = options.onSend;
    this.onControlSend = options.onControlSend;
    this.notifyOnClose = options.notifyOnClose ?? false;
    this.deferExitOnClose = options.deferExitOnClose ?? false;
    this.closeAndWaitResult = options.closeAndWaitResult ?? true;
    this.customCloseAndWait = options.closeAndWait;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    if (options.sendAsync) {
      const fn = options.sendAsync;
      this.sendAsync = (line: string) => fn(line, this);
    }
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);

    if (this.onSend?.(msg, this)) {
      return;
    }

    if (msg.type === "control_request") {
      const reqId = String(msg.request_id);
      const req = msg.request as Record<string, unknown>;
      if (this.onControlSend?.(req, reqId, this)) {
        return;
      }
      if (req.subtype === "initialize") {
        if (this.deferInitialize) {
          this.pendingInitReqId = reqId;
          return;
        }
        this.replyControlSuccess(
          reqId,
          this.initializePid !== undefined ? { pid: this.initializePid } : {},
        );
      } else if (req.subtype === "interrupt") {
        this.replyControlSuccess(reqId, {});
      } else if (this.autoConfig) {
        if (req.subtype === "set_model") {
          this.replyControlSuccess(
            reqId,
            { model: req.model },
            this.autoConfig,
          );
        } else if (req.subtype === "set_permission_mode") {
          this.replyControlSuccess(reqId, { mode: req.mode }, this.autoConfig);
        } else if (req.subtype === "apply_flag_settings") {
          this.replyControlSuccess(reqId, {}, this.autoConfig);
        }
      }
    }
  }

  replyControlSuccess(
    reqId: string,
    response: Record<string, unknown> = {},
    options: { sync?: boolean } = {},
  ): void {
    const payload = {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: reqId,
        response,
      },
    };
    if (options.sync) {
      if (!this.closed) {
        this.emit(payload);
      }
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) {
        this.emit(payload);
      }
    });
  }

  replyControlError(
    reqId: string,
    error: string,
    options: { sync?: boolean } = {},
  ): void {
    const payload = {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: reqId,
        error,
      },
    };
    if (options.sync) {
      if (!this.closed) {
        this.emit(payload);
      }
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) {
        this.emit(payload);
      }
    });
  }

  resolveDeferredInitialize(): void {
    if (!this.pendingInitReqId) {
      return;
    }
    const reqId = this.pendingInitReqId;
    this.pendingInitReqId = undefined;
    this.emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: reqId,
        response:
          this.initializePid !== undefined ? { pid: this.initializePid } : {},
      },
    });
  }

  close(): void {
    const wasClosed = this.closed;
    this.closed = true;
    if (!wasClosed && !this.deferExitOnClose) {
      this.finishExit();
    }
    if (!wasClosed && this.notifyOnClose) {
      this.closeHandler?.("closed");
    }
  }

  emitCloseBeforeExit(reason = "stdin error: EPIPE"): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.hasUnfinishedExit = true;
    const cb = this.closeHandler;
    this.closeHandler = undefined;
    cb?.(reason);
  }

  finishExit(): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.resolveExit();
  }

  async closeAndWait(timeoutMs?: number): Promise<boolean> {
    this.closeAndWaitCalls += 1;
    if (this.customCloseAndWait) {
      return this.customCloseAndWait(this, timeoutMs);
    }
    if (this.closeAndWaitResult) {
      this.close();
    } else {
      this.hasUnfinishedExit = true;
    }
    return this.closeAndWaitResult;
  }

  waitForExit(): Promise<void> {
    if (this.deferExitOnClose || this.hasUnfinishedExit) {
      return this.exited ? Promise.resolve() : this.exitPromise;
    }
    return Promise.resolve();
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

  emitCanUseTool(
    requestId: string,
    payload: {
      tool_name: string;
      input: Record<string, unknown>;
      permission_suggestions?: Array<Record<string, unknown>>;
      decision_reason?: string;
    },
  ): void {
    this.emit({
      type: "control_request",
      request_id: requestId,
      request: {
        subtype: "can_use_tool",
        ...payload,
      },
    });
  }

  emitResult(
    options: {
      subtype?: string;
      is_error?: boolean;
      result?: string;
      session_id?: string;
      uuid?: string;
      user_message_uuid?: string;
      parent_uuid?: string;
    } = {},
  ): void {
    this.emit({
      type: "result",
      subtype: options.subtype ?? "success",
      is_error: options.is_error ?? false,
      ...(options.result !== undefined ? { result: options.result } : {}),
      ...(options.session_id ? { session_id: options.session_id } : {}),
      ...(options.uuid !== undefined ? { uuid: options.uuid } : {}),
      ...(options.user_message_uuid !== undefined
        ? { user_message_uuid: options.user_message_uuid }
        : {}),
      ...(options.parent_uuid !== undefined
        ? { parent_uuid: options.parent_uuid }
        : {}),
    });
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

export interface SpawnedClaudeTransport {
  opts: ClaudeStreamClientOptions;
  transport: ScriptedClaudeTransport;
}

export function makeClaudeDriver(
  claudeHome: string,
  options: {
    managedIdleTimeoutMs?: number;
    requestTimeoutMs?: number;
    createTransport?: (
      index: number,
      opts: ClaudeStreamClientOptions,
    ) => ScriptedClaudeTransport;
  } & Omit<ClaudeDriverOptions, "getClaudeHome" | "createStreamClient"> = {},
): {
  driver: ClaudeDriver;
  transports: ScriptedClaudeTransport[];
  spawned: SpawnedClaudeTransport[];
} {
  const { createTransport, managedIdleTimeoutMs, requestTimeoutMs, ...rest } =
    options;
  const transports: ScriptedClaudeTransport[] = [];
  const spawned: SpawnedClaudeTransport[] = [];
  const driver = new ClaudeDriver({
    getClaudeHome: () => claudeHome,
    checkCliAvailable: async () => true,
    isPidAlive: () => false,
    ...(managedIdleTimeoutMs !== undefined ? { managedIdleTimeoutMs } : {}),
    ...rest,
    ...(createTransport
      ? {
          createStreamClient: (opts) => {
            const transport = createTransport(transports.length, opts);
            transports.push(transport);
            spawned.push({ opts, transport });
            return new ClaudeStreamClient({
              ...opts,
              ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
              transport,
            });
          },
        }
      : {}),
  });
  return { driver, transports, spawned };
}

export async function writeClaudeSession(
  claudeHome: string,
  sessionId: string,
  options: { cwd?: string; title?: string; projectSlug?: string } = {},
): Promise<string> {
  const dir = path.join(
    claudeHome,
    "projects",
    options.projectSlug ?? "-workspace-demo",
  );
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const records = [
    {
      type: "user",
      uuid: "u1",
      sessionId,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      entrypoint: "cli",
      timestamp: "2026-12-10T03:00:00.000Z",
      message: {
        role: "user",
        content: options.title ?? "Initial prompt",
      },
    },
    {
      type: "assistant",
      uuid: "a1",
      sessionId,
      timestamp: "2026-12-10T03:00:02.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Ready to help." }],
      },
    },
    {
      type: "system",
      subtype: "turn_duration",
      sessionId,
      timestamp: "2026-12-10T03:00:03.000Z",
    },
  ];
  await fs.writeFile(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  return filePath;
}

export async function appendClaudeForkMarker(
  filePath: string,
  sessionId: string,
  cwd: string,
  options: {
    safePermissionMode?: string;
    explicitPermissionMode?: string;
    customTitle?: string;
  } = {},
): Promise<void> {
  const cwdIdentity = await captureDirectoryIdentity(cwd);
  await fs.appendFile(
    filePath,
    `${JSON.stringify({
      type: "custom-title",
      customTitle: options.customTitle ?? "Forked Claude Session",
      sessionId,
      podiumForkSafeMode: options.safePermissionMode ?? "default",
      ...(options.explicitPermissionMode !== undefined
        ? { podiumForkExplicitMode: options.explicitPermissionMode }
        : {}),
      podiumForkCwdIdentity: serializeCwdIdentity(cwdIdentity),
    })}\n`,
    "utf8",
  );
}

export async function writeClaudePidFile(
  claudeHome: string,
  pid: number,
  record: Record<string, unknown>,
): Promise<string> {
  const dir = path.join(claudeHome, "sessions");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${pid}.json`);
  await fs.writeFile(filePath, JSON.stringify(record), "utf8");
  return filePath;
}

export function getClaudeControlRequests(
  messages: ScriptedClaudeTransport | Array<Record<string, unknown>>,
  subtype?: string,
): Array<Record<string, unknown>> {
  const list = Array.isArray(messages) ? messages : messages.sent;
  return list
    .filter((m) => m.type === "control_request")
    .map((m) => m.request as Record<string, unknown>)
    .filter((req) => subtype === undefined || req?.subtype === subtype);
}
