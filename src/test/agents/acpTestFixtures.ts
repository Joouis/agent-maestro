import * as fs from "fs/promises";
import * as path from "path";

import { type AcpTransport } from "../../agents/drivers/acpClient";
import {
  AgyDriver,
  type AgyDriverOptions,
} from "../../agents/drivers/agyDriver";
import {
  CopilotDriver,
  type CopilotDriverOptions,
} from "../../agents/drivers/copilotDriver";
import { captureDirectoryIdentity } from "../../agents/drivers/cwdValidation";
import { serializeCwdIdentity } from "../../agents/drivers/pathSafety";
import {
  AgentControlError,
  type AgentControlErrorCode,
} from "../../agents/types";

export interface AcpConfigOptionEntry {
  value: string;
  name?: string;
}

export interface AcpConfigOptionDescriptor {
  id: string;
  name?: string;
  type?: string;
  category?: string;
  currentValue: string;
  options: AcpConfigOptionEntry[];
}

export interface ScriptedAcpConfigSpec {
  /** Live mutable config state keyed by ACP `configId`. */
  state: Record<string, string>;
  /** Builds the `configOptions` array echoed on `session/load`, `session/new`, and `session/set_config_option`. */
  build: (state: Record<string, string>) => unknown[];
  /**
   * Optional session ID factory enabling `session/new` auto-replies.
   * Omitted on load-only transports so unexpected `session/new` RPCs are not
   * silently answered.
   */
  newSessionId?: () => string;
  /**
   * When true, replies synchronously inside `send()` instead of scheduling a
   * microtask (preserves re-entrancy for tests that intentionally emit inline).
   */
  syncReply?: boolean;
  /**
   * Optional hook invoked when `session/set_config_option` arrives (after the
   * default `state[configId] = value` update). Return `false` to take over
   * replying manually, or a Promise to delay the reply until it settles.
   */
  afterSetConfig?: (
    configId: string,
    value: string,
    msg: Record<string, unknown>,
    transport: ScriptedAcpTransport,
  ) => void | boolean | Promise<void | boolean>;
}

export interface ScriptedAcpTransportOptions {
  pid?: number;
  usesWindowsCmdWrapper?: boolean;
  config?: ScriptedAcpConfigSpec;
  onSend?: (
    msg: Record<string, unknown>,
    transport: ScriptedAcpTransport,
  ) => boolean;
  sendAsync?: (line: string, transport: ScriptedAcpTransport) => Promise<void>;
  onCloseCall?: (transport: ScriptedAcpTransport) => void;
  /** When true, `close()` emits the close callback immediately instead of staying silent. */
  notifyOnClose?: boolean;
  /** When true, `waitForExit()` stays pending after `close()` until `finishExit()` is called. */
  deferExitOnClose?: boolean;
  /** Return value of default `closeAndWait()` (defaults to `true`). */
  closeAndWaitResult?: boolean;
  waitForExit?: () => Promise<void>;
  closeAndWait?: (
    transport: ScriptedAcpTransport,
    timeoutMs?: number,
  ) => Promise<boolean>;
}

export class ScriptedAcpTransport implements AcpTransport {
  readonly pid?: number;
  readonly usesWindowsCmdWrapper?: boolean;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly configState?: Record<string, string>;
  closed = false;
  pendingPromptId?: number;
  closeAndWaitResult: boolean;
  closeAndWaitCalls = 0;
  deferExitOnClose: boolean;
  sendAsync?: (line: string) => Promise<void>;

  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;
  private readonly configSpec?: ScriptedAcpConfigSpec;
  private readonly onSend?: (
    msg: Record<string, unknown>,
    transport: ScriptedAcpTransport,
  ) => boolean;
  private readonly onCloseCall?: (transport: ScriptedAcpTransport) => void;
  private readonly notifyOnClose: boolean;
  private exited = false;
  private hasUnfinishedExit = false;
  private resolveExit!: () => void;
  private readonly exitPromise: Promise<void>;
  private readonly customWaitForExit?: () => Promise<void>;
  private readonly customCloseAndWait?: (
    transport: ScriptedAcpTransport,
    timeoutMs?: number,
  ) => Promise<boolean>;

  constructor(options: ScriptedAcpTransportOptions = {}) {
    this.pid = options.pid;
    this.usesWindowsCmdWrapper = options.usesWindowsCmdWrapper;
    this.configSpec = options.config;
    this.configState = options.config?.state;
    this.onSend = options.onSend;
    this.onCloseCall = options.onCloseCall;
    this.notifyOnClose = options.notifyOnClose ?? false;
    this.deferExitOnClose = options.deferExitOnClose ?? false;
    this.closeAndWaitResult = options.closeAndWaitResult ?? true;
    this.customWaitForExit = options.waitForExit;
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

    const id = msg.id as number | undefined;
    const method = msg.method as string | undefined;
    if (method === "initialize" && id !== undefined) {
      this.replyResult(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      });
    } else if (
      method === "session/new" &&
      id !== undefined &&
      this.configSpec?.newSessionId
    ) {
      this.deliverConfigReply(id, {
        sessionId: this.configSpec.newSessionId(),
        configOptions: this.configSpec.build(this.configSpec.state),
      });
    } else if (method === "session/load" && id !== undefined) {
      if (this.configSpec) {
        this.deliverConfigReply(id, {
          configOptions: this.configSpec.build(this.configSpec.state),
        });
      } else {
        this.replyResult(id, {});
      }
    } else if (
      method === "session/set_config_option" &&
      id !== undefined &&
      this.configSpec
    ) {
      const spec = this.configSpec;
      const params = msg.params as { configId?: string; value?: string };
      if (
        params?.configId &&
        params.value !== undefined &&
        Object.prototype.hasOwnProperty.call(spec.state, params.configId)
      ) {
        spec.state[params.configId] = params.value;
      }
      if (
        spec.afterSetConfig &&
        params?.configId &&
        params.value !== undefined
      ) {
        const hookResult = spec.afterSetConfig(
          params.configId,
          params.value,
          msg,
          this,
        );
        if (hookResult === false) {
          return;
        }
        if (hookResult instanceof Promise) {
          void hookResult.then(
            (handled) => {
              if (handled !== false && !this.closed) {
                this.emit({
                  jsonrpc: "2.0",
                  id,
                  result: { configOptions: spec.build(spec.state) },
                });
              }
            },
            (err: unknown) => {
              if (!this.closed) {
                this.emit({
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: -32603,
                    message:
                      err instanceof Error
                        ? err.message
                        : `afterSetConfig rejected: ${String(err)}`,
                  },
                });
              }
            },
          );
          return;
        }
      }
      this.deliverConfigReply(id, {
        configOptions: spec.build(spec.state),
      });
    } else if (method === "session/prompt" && id !== undefined) {
      this.pendingPromptId = id;
    } else if (method === "session/close" && id !== undefined) {
      this.replyResult(id, {});
    }
  }

  private deliverConfigReply(
    id: number,
    result: Record<string, unknown>,
  ): void {
    if (this.configSpec?.syncReply) {
      if (!this.closed) {
        this.emit({ jsonrpc: "2.0", id, result });
      }
    } else {
      this.replyResult(id, result);
    }
  }

  replyResult(id: unknown, result: unknown): void {
    queueMicrotask(() => {
      if (!this.closed) {
        this.emit({ jsonrpc: "2.0", id, result });
      }
    });
  }

  replyError(id: unknown, code: number, message: string): void {
    queueMicrotask(() => {
      if (!this.closed) {
        this.emit({ jsonrpc: "2.0", id, error: { code, message } });
      }
    });
  }

  emitConfigUpdate(sessionId: string, configOptions?: unknown[]): void {
    const opts =
      configOptions ??
      (this.configSpec ? this.configSpec.build(this.configSpec.state) : []);
    this.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: opts,
        },
      },
    });
  }

  close(): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.onCloseCall?.(this);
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

  finishClose(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }

  waitForExit(): Promise<void> {
    if (this.customWaitForExit) {
      return this.customWaitForExit();
    }
    if (this.deferExitOnClose || this.hasUnfinishedExit) {
      return this.exited ? Promise.resolve() : this.exitPromise;
    }
    return Promise.resolve();
  }

  rejectPrompt(code: number, message: string): void {
    if (this.pendingPromptId === undefined) {
      return;
    }
    const id = this.pendingPromptId;
    this.pendingPromptId = undefined;
    this.emit({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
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

  emitRaw(rawChunk: string): void {
    for (const line of rawChunk.split("\n")) {
      if (line.trim()) {
        this.lineHandler?.(line);
      }
    }
  }

  resolvePrompt(stopReason = "end_turn"): void {
    if (this.pendingPromptId === undefined) {
      return;
    }
    const id = this.pendingPromptId;
    this.pendingPromptId = undefined;
    this.emit({
      jsonrpc: "2.0",
      id,
      result: { stopReason },
    });
  }

  simulateCrash(reason = "child exited"): void {
    this.closed = true;
    this.closeHandler?.(reason);
  }
}

export interface CopilotConfigOptionsOverrides {
  includeModel?: boolean;
  includeEffort?: boolean;
  includePermission?: boolean;
  models?: AcpConfigOptionEntry[];
  efforts?: AcpConfigOptionEntry[];
  permissions?: AcpConfigOptionEntry[];
  permissionCategory?: string | null;
  includeNames?: boolean;
  permissionName?: string;
}

export const DEFAULT_COPILOT_MODELS: AcpConfigOptionEntry[] = [
  { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" },
  { value: "gpt-5.4", name: "GPT-5.4" },
];

export const DEFAULT_COPILOT_EFFORTS: AcpConfigOptionEntry[] = [
  { value: "low", name: "Low" },
  { value: "high", name: "High" },
];

export const DEFAULT_COPILOT_PERMISSIONS: AcpConfigOptionEntry[] = [
  { value: "off", name: "Manual" },
  { value: "on", name: "Allow All" },
];

export function copilotConfigOptions(
  state: Record<string, string>,
  overrides: CopilotConfigOptionsOverrides = {},
): AcpConfigOptionDescriptor[] {
  const out: AcpConfigOptionDescriptor[] = [];
  if (overrides.includeModel ?? state.model !== undefined) {
    out.push({
      id: "model",
      ...(overrides.includeNames ? { name: "Model" } : {}),
      category: "model",
      currentValue: state.model ?? "claude-sonnet-4.6",
      options: overrides.models ?? DEFAULT_COPILOT_MODELS,
    });
  }
  if (overrides.includeEffort ?? state.reasoning_effort !== undefined) {
    out.push({
      id: "reasoning_effort",
      ...(overrides.includeNames ? { name: "Reasoning Effort" } : {}),
      category: "thought_level",
      currentValue: state.reasoning_effort ?? "high",
      options: overrides.efforts ?? DEFAULT_COPILOT_EFFORTS,
    });
  }
  if (overrides.includePermission ?? state.allow_all !== undefined) {
    const category =
      overrides.permissionCategory === undefined
        ? "mode"
        : overrides.permissionCategory;
    out.push({
      id: "allow_all",
      ...(overrides.includeNames || overrides.permissionName !== undefined
        ? { name: overrides.permissionName ?? "Permissions" }
        : {}),
      ...(category !== null ? { category } : {}),
      currentValue: state.allow_all ?? "off",
      options: overrides.permissions ?? DEFAULT_COPILOT_PERMISSIONS,
    });
  }
  return out;
}

export interface AgyConfigOptionsOverrides {
  includeModel?: boolean;
  includeEffort?: boolean;
  includeMode?: boolean;
  models?: AcpConfigOptionEntry[];
  efforts?: AcpConfigOptionEntry[];
  modes?: AcpConfigOptionEntry[];
  includeNames?: boolean;
  effortName?: string;
  includeType?: boolean;
  omitCategory?: boolean;
}

export const DEFAULT_AGY_MODELS: AcpConfigOptionEntry[] = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
  { value: "gemini-4-flash", name: "Gemini 4 Flash" },
];

export const DEFAULT_AGY_EFFORTS: AcpConfigOptionEntry[] = [
  { value: "low", name: "Low" },
  { value: "high", name: "High" },
];

export const DEFAULT_AGY_MODES: AcpConfigOptionEntry[] = [
  { value: "default", name: "Default" },
  { value: "plan", name: "Plan" },
  { value: "accept-edits", name: "Accept Edits" },
];

export function agyConfigOptions(
  state: Record<string, string>,
  overrides: AgyConfigOptionsOverrides = {},
): AcpConfigOptionDescriptor[] {
  const out: AcpConfigOptionDescriptor[] = [];
  if (overrides.includeModel ?? state.model !== undefined) {
    out.push({
      id: "model",
      ...(overrides.includeNames ? { name: "Model" } : {}),
      ...(overrides.includeType ? { type: "select" } : {}),
      ...(!overrides.omitCategory ? { category: "model" } : {}),
      currentValue: state.model ?? "gemini-4-neon",
      options: overrides.models ?? DEFAULT_AGY_MODELS,
    });
  }
  if (overrides.includeEffort ?? state.thought_level !== undefined) {
    out.push({
      id: "thought_level",
      ...(overrides.includeNames
        ? { name: overrides.effortName ?? "Thinking" }
        : {}),
      ...(overrides.includeType ? { type: "select" } : {}),
      ...(!overrides.omitCategory ? { category: "thought_level" } : {}),
      currentValue: state.thought_level ?? "high",
      options: overrides.efforts ?? DEFAULT_AGY_EFFORTS,
    });
  }
  if (overrides.includeMode ?? state.mode !== undefined) {
    out.push({
      id: "mode",
      ...(overrides.includeNames ? { name: "Mode" } : {}),
      ...(overrides.includeType ? { type: "select" } : {}),
      ...(!overrides.omitCategory ? { category: "mode" } : {}),
      currentValue: state.mode ?? "default",
      options: overrides.modes ?? DEFAULT_AGY_MODES,
    });
  }
  return out;
}

export async function seedCopilotSession(
  copilotHome: string,
  sessionId: string,
  cwd: string,
): Promise<string> {
  const dir = path.join(copilotHome, "session-state", sessionId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "workspace.yaml"),
    `id: ${sessionId}\ncwd: ${cwd}\nname: Managed Copilot Test\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "events.jsonl"),
    [
      JSON.stringify({
        type: "session.start",
        id: "s0",
        timestamp: "2026-12-10T04:00:00.000Z",
        data: { context: { cwd } },
      }),
      JSON.stringify({
        type: "user.message",
        id: "u1",
        timestamp: "2026-12-10T04:00:01.000Z",
        data: { content: "Initial Copilot prompt" },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  return dir;
}

export async function seedCopilotForkSession(
  copilotHome: string,
  sessionId: string,
  cwd: string,
  options: {
    forkedFrom: string;
    safeMode?: string;
    explicitMode?: string;
    name?: string;
    includeCwdIdentity?: boolean;
  },
): Promise<{ dir: string; yamlPath: string }> {
  const dir = await seedCopilotSession(copilotHome, sessionId, cwd);
  const yamlPath = path.join(dir, "workspace.yaml");
  const lines = [
    `id: ${sessionId}`,
    `cwd: ${cwd}`,
    `name: ${options.name ?? "Copilot Fork Test"}`,
    `podium_forked_from: ${options.forkedFrom}`,
    `podium_fork_safe_mode: ${options.safeMode ?? "off"}`,
    ...(options.explicitMode !== undefined
      ? [`podium_fork_explicit_mode: ${options.explicitMode}`]
      : []),
  ];
  if (options.includeCwdIdentity !== false) {
    const wsId = await captureDirectoryIdentity(cwd);
    lines.push(`podium_fork_cwd_dev: ${wsId.dev}`);
    lines.push(`podium_fork_cwd_ino: ${wsId.ino}`);
  }
  await fs.writeFile(yamlPath, `${lines.join("\n")}\n`, "utf8");
  return { dir, yamlPath };
}

export async function seedAgyManagedSession(
  agyHome: string,
  sessionId: string,
): Promise<void> {
  const logsDir = path.join(
    agyHome,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await fs.mkdir(logsDir, { recursive: true });
  await fs.writeFile(
    path.join(logsDir, "transcript.jsonl"),
    `${JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-10T07:00:00.000Z",
      content: "<USER_REQUEST>\nInitial agy prompt\n</USER_REQUEST>",
    })}\n`,
    "utf8",
  );
  const convDir = path.join(agyHome, "conversations");
  await fs.mkdir(convDir, { recursive: true });
  await fs.writeFile(path.join(convDir, `${sessionId}.db`), "db", "utf8");
  const presDir = path.join(agyHome, "presence");
  await fs.mkdir(presDir, { recursive: true });
  await fs.writeFile(path.join(presDir, `${sessionId}.lock`), "", "utf8");
}

export async function seedAgyForkSession(
  agyHome: string,
  sessionId: string,
  options: {
    cwd: string;
    forkedFrom: string;
    safePermissionMode?: string;
    explicitPermissionMode?: string;
    presenceLock?: boolean;
  },
): Promise<{ brainDir: string; markerPath: string }> {
  const brainDir = path.join(agyHome, "brain", sessionId);
  const convDir = path.join(agyHome, "conversations");
  await fs.mkdir(brainDir, { recursive: true });
  await fs.mkdir(convDir, { recursive: true });
  await fs.writeFile(path.join(convDir, `${sessionId}.db`), "stub", "utf8");
  if (options.presenceLock !== false) {
    const presDir = path.join(agyHome, "presence");
    await fs.mkdir(presDir, { recursive: true });
    await fs.writeFile(path.join(presDir, `${sessionId}.lock`), "", "utf8");
  }
  const cwdId = await captureDirectoryIdentity(options.cwd);
  const markerPath = path.join(brainDir, ".podium-fork.json");
  await fs.writeFile(
    markerPath,
    JSON.stringify({
      safePermissionMode: options.safePermissionMode ?? "plan",
      ...(options.explicitPermissionMode !== undefined
        ? { explicitPermissionMode: options.explicitPermissionMode }
        : {}),
      forkedFrom: options.forkedFrom,
      cwd: options.cwd,
      cwdIdentity: serializeCwdIdentity(cwdId),
      createdAt: new Date().toISOString(),
    }),
    "utf8",
  );
  return { brainDir, markerPath };
}

export function makeCopilotDriver(
  copilotHome: string,
  options: {
    idleTimeoutMs?: number;
    createTransport?: (
      index: number,
      nativeId: string,
      cwd: string,
    ) => ScriptedAcpTransport;
  } & Omit<CopilotDriverOptions, "getCopilotHome" | "createTransport"> = {},
): { driver: CopilotDriver; transports: ScriptedAcpTransport[] } {
  const { createTransport, idleTimeoutMs, ...rest } = options;
  const transports: ScriptedAcpTransport[] = [];
  const driver = new CopilotDriver({
    getCopilotHome: () => copilotHome,
    checkCliAvailable: async () => true,
    isPidAlive: () => false,
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...rest,
    ...(createTransport
      ? {
          createTransport: (nativeId, cwd) => {
            const t = createTransport(transports.length, nativeId, cwd);
            transports.push(t);
            return t;
          },
        }
      : {}),
  });
  return { driver, transports };
}

export interface SpawnedAgyTransport {
  nativeId: string;
  bypassPermissions: boolean;
  transport: ScriptedAcpTransport;
}

export function makeAgyDriver(
  agyHome: string,
  options: {
    idleTimeoutMs?: number;
    createTransport?: (
      index: number,
      nativeId: string,
      cwd: string,
      opts?: { bypassPermissions?: boolean },
    ) => ScriptedAcpTransport;
  } & Omit<AgyDriverOptions, "getAgyHome" | "createTransport"> = {},
): {
  driver: AgyDriver;
  transports: ScriptedAcpTransport[];
  spawned: SpawnedAgyTransport[];
} {
  const { createTransport, idleTimeoutMs, ...rest } = options;
  const transports: ScriptedAcpTransport[] = [];
  const spawned: SpawnedAgyTransport[] = [];
  const driver = new AgyDriver({
    getAgyHome: () => agyHome,
    checkCliAvailable: async () => true,
    isPresenceLocked: async () => false,
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...rest,
    ...(createTransport
      ? {
          createTransport: (nativeId, cwd, opts) => {
            const t = createTransport(transports.length, nativeId, cwd, opts);
            transports.push(t);
            spawned.push({
              nativeId,
              bypassPermissions: Boolean(opts?.bypassPermissions),
              transport: t,
            });
            return t;
          },
        }
      : {}),
  });
  return { driver, transports, spawned };
}

export function hasConfigRpc(
  messages: ScriptedAcpTransport | Array<Record<string, unknown>>,
  configId: string,
  value?: string,
): boolean {
  const list = Array.isArray(messages) ? messages : messages.sent;
  return list.some((m) => {
    if (m.method !== "session/set_config_option") {
      return false;
    }
    const p = m.params as { configId?: string; value?: string } | undefined;
    return (
      p?.configId === configId && (value === undefined || p.value === value)
    );
  });
}

export function configRpcSummary(
  messages: ScriptedAcpTransport | Array<Record<string, unknown>>,
  configId?: string,
): string[] {
  const list = Array.isArray(messages) ? messages : messages.sent;
  return list
    .filter((m) => m.method === "session/set_config_option")
    .map((m) => m.params as { configId: string; value: string })
    .filter((c) => configId === undefined || c.configId === configId)
    .map((c) => `${c.configId}=${c.value}`);
}

export function isControlError(
  code?: AgentControlErrorCode,
): (err: unknown) => boolean {
  return (err: unknown) =>
    err instanceof AgentControlError &&
    (code === undefined || err.code === code);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
