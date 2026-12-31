import * as fs from "fs/promises";
import * as path from "path";

import {
  CodexAppServerClient,
  type CodexAppServerClientOptions,
  type CodexRpcTransport,
} from "../../agents/drivers/codexAppServerClient";
import {
  CodexDriver,
  type CodexDriverOptions,
} from "../../agents/drivers/codexDriver";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { serializeCwdIdentity } from "../../agents/drivers/pathSafety";

export interface CodexRpcCallRecord {
  method: string;
  params: unknown;
}

export type CodexRpcResponse =
  { result?: unknown; error?: { code: number; message: string } } | undefined;

export type CodexRpcHandler = (
  method: string,
  params: unknown,
  transport: ScriptedCodexTransport,
) => CodexRpcResponse | Promise<CodexRpcResponse>;

export interface ScriptedCodexTransportOptions {
  notifyOnClose?: boolean;
  deferExitOnClose?: boolean;
  closeAndWaitResult?: boolean;
  /** When true, delivers synchronous handler responses inline instead of via `queueMicrotask`. */
  syncReply?: boolean;
}

export class ScriptedCodexTransport implements CodexRpcTransport {
  readonly calls: CodexRpcCallRecord[] = [];
  readonly sent: Array<Record<string, unknown>> = [];
  readonly serverResponses: Array<{
    id: string | number;
    result?: unknown;
    error?: { code: number; message: string };
  }> = [];
  closed = false;
  closeAndWaitResult: boolean;
  closeAndWaitCalls = 0;
  deferExitOnClose: boolean;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly handler: CodexRpcHandler;
  private readonly notifyOnClose: boolean;
  private readonly syncReply: boolean;
  private exited = false;
  private hasUnfinishedExit = false;
  private resolveExit!: () => void;
  private readonly exitPromise: Promise<void>;

  constructor(
    handler: CodexRpcHandler,
    options: ScriptedCodexTransportOptions = {},
  ) {
    this.handler = handler;
    this.notifyOnClose = options.notifyOnClose ?? false;
    this.syncReply = options.syncReply ?? false;
    this.deferExitOnClose = options.deferExitOnClose ?? false;
    this.closeAndWaitResult = options.closeAndWaitResult ?? true;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  send(line: string): void {
    if (this.closed) {
      throw new Error("transport closed");
    }
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);
    if (typeof msg.method === "string") {
      this.calls.push({ method: msg.method, params: msg.params });
      if (msg.id !== undefined) {
        const response =
          msg.method === "initialize"
            ? { result: { userAgent: "codex/0.172.0" } }
            : this.handler(msg.method, msg.params, this);
        const emit = (resolved: CodexRpcResponse) => {
          if (resolved && !this.closed) {
            this.lineHandler?.(JSON.stringify({ id: msg.id, ...resolved }));
          }
        };
        if (response instanceof Promise) {
          void response.then(emit, (err: unknown) => {
            if (!this.closed) {
              this.lineHandler?.(
                JSON.stringify({
                  id: msg.id,
                  error: {
                    code: -32603,
                    message:
                      err instanceof Error
                        ? err.message
                        : `rpc handler rejected: ${String(err)}`,
                  },
                }),
              );
            }
          });
        } else if (response) {
          if (this.syncReply) {
            emit(response);
          } else {
            queueMicrotask(() => emit(response));
          }
        }
      }
      return;
    }

    // Response from client to a server-initiated request.
    if (typeof msg.id === "number" || typeof msg.id === "string") {
      this.serverResponses.push({
        id: msg.id,
        ...(msg.result !== undefined ? { result: msg.result } : {}),
        ...(msg.error !== undefined
          ? { error: msg.error as { code: number; message: string } }
          : {}),
      });
    }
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

  async closeAndWait(): Promise<boolean> {
    this.closeAndWaitCalls += 1;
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

  emitRaw(obj: Record<string, unknown>): void {
    this.lineHandler?.(JSON.stringify(obj));
  }

  emitNotification(method: string, params?: unknown): void {
    this.lineHandler?.(JSON.stringify({ method, params }));
  }

  emitServerRequest(
    id: string | number,
    method: string,
    params?: unknown,
  ): void {
    this.lineHandler?.(JSON.stringify({ id, method, params }));
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

export interface SpawnedCodexTransport {
  mode: "daemon" | "managed";
  opts: CodexAppServerClientOptions;
  transport: ScriptedCodexTransport;
}

export type CodexRpcRouteMap = Record<
  string,
  (
    params: Record<string, unknown>,
    transport: ScriptedCodexTransport,
  ) => CodexRpcResponse | Promise<CodexRpcResponse>
>;

export function codexRpcRoutes(
  routes: CodexRpcRouteMap,
  fallback: CodexRpcHandler = (method) => {
    if (method === "thread/backgroundTerminals/list") {
      return { result: { data: [], nextCursor: null } };
    }
    return { result: {} };
  },
): CodexRpcHandler {
  return (method, params, transport) => {
    if (Object.prototype.hasOwnProperty.call(routes, method)) {
      return routes[method](
        (params as Record<string, unknown>) ?? {},
        transport,
      );
    }
    return fallback(method, params, transport);
  };
}

export const IDLE_THREAD_RESUME = {
  result: { thread: { status: { type: "idle" } } },
} as const;

export const EMPTY_QUEUE_LIST = {
  result: { data: [], nextCursor: null },
} as const;

export function makeCodexDriver(
  codexHome: string,
  options: {
    managedIdleTimeoutMs?: number;
    handler?: CodexRpcHandler;
    routes?: CodexRpcRouteMap;
    createTransport?: (
      index: number,
      opts: CodexAppServerClientOptions,
    ) => ScriptedCodexTransport;
  } & Omit<CodexDriverOptions, "getCodexHome" | "createAppServerClient"> = {},
): {
  driver: CodexDriver;
  transports: ScriptedCodexTransport[];
  spawned: SpawnedCodexTransport[];
} {
  const { handler, routes, createTransport, managedIdleTimeoutMs, ...rest } =
    options;
  const transports: ScriptedCodexTransport[] = [];
  const spawned: SpawnedCodexTransport[] = [];
  const resolvedHandler =
    handler ?? (routes ? codexRpcRoutes(routes) : undefined);
  const hasFactory = Boolean(createTransport || resolvedHandler);
  const driver = new CodexDriver({
    getCodexHome: () => codexHome,
    checkCliAvailable: async () => true,
    checkDaemonSocket: async () => false,
    ...(managedIdleTimeoutMs !== undefined ? { managedIdleTimeoutMs } : {}),
    ...rest,
    ...(hasFactory
      ? {
          createAppServerClient: (opts) => {
            const transport = createTransport
              ? createTransport(transports.length, opts)
              : new ScriptedCodexTransport(resolvedHandler!);
            transports.push(transport);
            spawned.push({ mode: opts.mode, opts, transport });
            return new CodexAppServerClient({ ...opts, transport });
          },
        }
      : {}),
  });
  return { driver, transports, spawned };
}

export async function writeCodexRollout(
  codexHome: string,
  nativeId: string,
  titleOrOptions:
    | string
    | {
        title?: string;
        cwd?: string;
        forkedFromId?: string;
        dateParts?: [string, string, string];
        timestampPrefix?: string;
        includeTurn?: boolean;
        extraRecords?: Array<Record<string, unknown>>;
      } = "Demo thread",
): Promise<string> {
  const opts =
    typeof titleOrOptions === "string"
      ? { title: titleOrOptions }
      : titleOrOptions;
  const [yyyy, mm, dd] = opts.dateParts ?? ["2026", "12", "09"];
  const tsPrefix = opts.timestampPrefix ?? `${yyyy}-${mm}-${dd}T12-00-00`;
  const isoDate = `${yyyy}-${mm}-${dd}T12:00`;
  const filePath = path.join(
    codexHome,
    "sessions",
    yyyy,
    mm,
    dd,
    `rollout-${tsPrefix}-${nativeId}.jsonl`,
  );
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const records: Array<Record<string, unknown>> = [
    {
      timestamp: `${isoDate}:00.000Z`,
      type: "session_meta",
      payload: {
        id: nativeId,
        timestamp: `${isoDate}:00.000Z`,
        cwd: opts.cwd ?? "/workspace/demo",
        source: "cli",
        ...(opts.forkedFromId !== undefined
          ? { forked_from_id: opts.forkedFromId }
          : {}),
      },
    },
  ];
  if (opts.includeTurn !== false) {
    records.push(
      {
        timestamp: `${isoDate}:01.000Z`,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "UserMessage",
            id: "u1",
            content: [{ type: "text", text: opts.title ?? "Demo thread" }],
          },
        },
      },
      {
        timestamp: `${isoDate}:02.000Z`,
        type: "event_msg",
        payload: { type: "task_complete" },
      },
    );
  }
  if (opts.extraRecords?.length) {
    records.push(...opts.extraRecords);
  }
  await fs.writeFile(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  return filePath;
}

export async function appendCodexTurnContext(
  rolloutPath: string,
  payload: Record<string, unknown>,
  timestamp = new Date().toISOString(),
): Promise<void> {
  await fs.appendFile(
    rolloutPath,
    `${JSON.stringify({
      timestamp,
      type: "turn_context",
      payload,
    })}\n`,
    "utf8",
  );
}

export async function seedCodexForkSession(
  codexHome: string,
  nativeId: string,
  options: {
    workspaceDir?: string;
    title?: string;
    forkedFrom?: string;
    forkedFromId?: string;
    safePermissionMode?: string;
    explicitPermissionMode?: string;
    baseSize?: number;
    includeTurn?: boolean;
    dateParts?: [string, string, string];
    timestampPrefix?: string;
    extraRecords?: Array<Record<string, unknown>>;
    createdAt?: string;
  } = {},
): Promise<{
  rolloutPath: string;
  sidecarPath: string;
  canonicalCwd: string;
}> {
  const wsDir =
    options.workspaceDir ??
    (await fs.mkdtemp(path.join(codexHome, "fork-ws-")));
  await fs.mkdir(wsDir, { recursive: true });
  const canonicalCwd = await fs.realpath(wsDir);
  const rolloutPath = await writeCodexRollout(codexHome, nativeId, {
    title: options.title ?? "Forked thread",
    cwd: canonicalCwd,
    forkedFromId: options.forkedFromId,
    includeTurn: options.includeTurn,
    dateParts: options.dateParts,
    timestampPrefix: options.timestampPrefix,
    extraRecords: options.extraRecords,
  });
  const baseSize =
    options.baseSize !== undefined
      ? options.baseSize
      : (await fs.stat(rolloutPath)).size;
  const cwdIdentity = serializeCwdIdentity(
    await captureDirectoryIdentity(canonicalCwd),
  );
  const sidecarDir = path.join(codexHome, ".podium-forks");
  await fs.mkdir(sidecarDir, { recursive: true });
  const sidecarPath = path.join(sidecarDir, `${nativeId}.json`);
  await fs.writeFile(
    sidecarPath,
    JSON.stringify({
      safePermissionMode: options.safePermissionMode ?? "workspace-write",
      ...(options.explicitPermissionMode !== undefined
        ? { explicitPermissionMode: options.explicitPermissionMode }
        : {}),
      baseSize,
      forkedFrom:
        options.forkedFrom ??
        `codex:${options.forkedFromId ?? "00000000-0000-4000-8000-000000000999"}`,
      canonicalCwd,
      cwdIdentity,
      createdAt: options.createdAt ?? new Date().toISOString(),
    }),
    "utf8",
  );
  return { rolloutPath, sidecarPath, canonicalCwd };
}
