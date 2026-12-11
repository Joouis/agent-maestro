import { randomUUID } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  buildCliSpawnSpec,
  createCliVersionCache,
  isCliAvailable,
  probeCliVersion,
} from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";
import type { AgentDriver, ProbeOptions } from "../driver";
import { JsonlTailer } from "../jsonlTailer";
import {
  type AgentCapabilities,
  AgentControlError,
  type AgentInfo,
  type AssistantMessagePhase,
  type InteractionReply,
  MAX_SESSION_TITLE_LENGTH,
  type PendingInteraction,
  type SendMessageInput,
  type SendMessageResult,
  type SessionControlMode,
  type SessionDelta,
  type SessionLockState,
  type SessionStatus,
  type SessionStreamEvent,
  type ToolKind,
  type UnifiedEvent,
  type UnifiedSession,
  makeSessionId,
  normalizeSessionTitle,
} from "../types";
import {
  AcpClient,
  type AcpClientOptions,
  type AcpTransport,
} from "./acpClient";
import { AcpManagedSessionController } from "./acpManagedController";
import { isCrossOsMount, isPidAlive, isSafeNativeId } from "./pathSafety";

const READ_ONLY_COPILOT_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: false,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
  renameSession: false,
};

const DISCOVERED_COPILOT_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
  renameSession: true,
};

const MANAGED_COPILOT_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: true,
  interruptTurn: true,
  forkSession: false,
  renameSession: true,
};

const MAX_HOT_TAILS = 12;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const CLI_CHECK_CACHE_MS = 30_000;
const MAX_TITLE_LENGTH = MAX_SESSION_TITLE_LENGTH;
const WORKSPACE_YAML_CONFLICT_RETRIES = 3;
const INUSE_LOCK_PATTERN = /^inuse\.(\d+)\.lock$/;
const SHELL_EXIT_CODE_PATTERN =
  /<shellId:\s*\d+\s+completed with exit code\s+(\d+)>/;
const WRAPPER_PID_WINDOW_MS = 2_000;

const BUSY_LOCK_REASON = "Open in another Copilot CLI window — live watch only";
const CLI_MISSING_REASON =
  "GitHub Copilot CLI (`copilot`) not found on PATH — live watch only";
const CROSS_OS_MOUNT_WARNING =
  "Copilot home is on a cross-OS mount — interactive control disabled (live watch only)";

const COPILOT_ACP_META = {
  "github.com/copilot": {
    events: ["assistant.turn_start", "assistant.idle", "session.idle"],
  },
};

export interface CopilotDriverOptions {
  /** Resolves the Copilot home directory (defaults to `COPILOT_HOME` or `~/.copilot`). */
  getCopilotHome?: () => string;
  /** Override `copilot` binary path/name (default `"copilot"`). */
  copilotCommand?: string;
  /** Override fallback poll interval (ms) while watching. */
  pollIntervalMs?: number;
  /** Override idle release timeout (ms) for managed ACP runtimes (default 60s). */
  idleTimeoutMs?: number;
  /** Override platform for cross-OS mount tests. */
  platform?: NodeJS.Platform;
  /** Injectable CLI availability check for tests. */
  checkCliAvailable?: () => Promise<boolean>;
  /** Injectable CLI version check for tests. */
  getCliVersion?: () => Promise<string | undefined>;
  /** Injectable PID liveness check for tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable ACP transport factory for unit tests. */
  createTransport?: (nativeId: string, cwd: string) => AcpTransport;
}

interface CopilotWorkspaceMeta {
  id?: string;
  cwd?: string;
  name?: string;
  clientName?: string;
  lastClientName?: string;
  createdAt?: string;
  updatedAt?: string;
}

interface CopilotNormalizerState {
  seq: number;
  turnRunning: boolean;
  pendingPermissionIds: Set<string>;
  sawError: boolean;
  firstUserText?: string;
  startCwd?: string;
  startTime?: string;
}

interface CopilotSessionTail {
  nativeId: string;
  sessionDir: string;
  eventsPath: string;
  tailer: JsonlTailer;
  normalizer: CopilotNormalizerState;
  events: UnifiedEvent[];
  lastMtimeMs: number;
  polling?: Promise<void>;
  pendingEmitEvents: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function truncateTitle(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_TITLE_LENGTH) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_TITLE_LENGTH - 1)}…`;
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // Fallback for non-JSON YAML escape sequences.
    }
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\ntr])/g, (_match, ch: string) => {
        switch (ch) {
          case "n":
            return "\n";
          case "t":
            return "\t";
          case "r":
            return "\r";
          default:
            return ch;
        }
      });
  }
  return trimmed;
}

function formatYamlScalar(value: string): string {
  // Always double-quote with JSON.stringify (valid YAML 1.2 string scalar) so
  // leading `-`, `:`, `#`, reserved booleans/null, numbers, dates, or escapes
  // can never be misparsed as non-string YAML constructs.
  return JSON.stringify(value);
}

const TOP_LEVEL_YAML_KEY_PATTERN = /^([A-Za-z0-9_.-]+):(.*)$/;
const YAML_BLOCK_SCALAR_HEADER_PATTERN = /^[|>][+-]?\d*[+-]?(?:\s+#.*)?$/;

/**
 * Updates (or inserts) top-level `name` and `user_named: true` in Copilot CLI's
 * `workspace.yaml` while preserving unrelated keys, nested blocks, comments,
 * and line endings. Indented nested keys (e.g. `  name:`) are never rewritten,
 * and multiline block-scalar continuations under a top-level `name:` or
 * `user_named:` are cleanly removed.
 */
export function updateCopilotWorkspaceYamlTitle(
  existingText: string,
  title: string,
  nativeId: string,
): string {
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let hasId = false;
  let updatedName = false;
  let updatedUserNamed = false;
  const formattedName = formatYamlScalar(title);
  const nextLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Only match top-level keys starting at column 0 (never indented nested keys).
    const match = TOP_LEVEL_YAML_KEY_PATTERN.exec(line);
    if (!match) {
      nextLines.push(line);
      continue;
    }

    const key = match[1];

    if (key === "id") {
      hasId = true;
      nextLines.push(line);
      continue;
    }

    if (key === "name" || key === "user_named") {
      // Skip all continuation lines belonging to a replaced scalar (block,
      // folded, multiline quoted, or multiline plain scalar), including blank
      // lines followed by more indented continuation lines, while preserving
      // trailing blank separator lines before the next top-level key.
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next !== "" && /^[ \t]/.test(next)) {
          i++;
        } else if (next === "") {
          let lookahead = i + 2;
          while (lookahead < lines.length && lines[lookahead] === "") {
            lookahead++;
          }
          if (lookahead < lines.length && /^[ \t]/.test(lines[lookahead])) {
            i++;
          } else {
            break;
          }
        } else {
          break;
        }
      }
      if (key === "name") {
        if (!updatedName) {
          updatedName = true;
          nextLines.push(`name: ${formattedName}`);
        }
      } else if (!updatedUserNamed) {
        updatedUserNamed = true;
        nextLines.push("user_named: true");
      }
      continue;
    }

    nextLines.push(line);
  }

  if (!hasId && nextLines.length === 0) {
    nextLines.push(`id: ${nativeId}`);
  }
  if (!updatedName) {
    nextLines.push(`name: ${formattedName}`);
  }
  if (!updatedUserNamed) {
    nextLines.push("user_named: true");
  }

  return `${nextLines.join(eol)}${eol}`;
}

/**
 * Parses Copilot CLI's top-level `workspace.yaml` key-value metadata without
 * pulling in a YAML parser dependency. Only column-0 top-level keys are read so
 * nested indented keys cannot clobber top-level metadata.
 */
export function parseCopilotWorkspaceYaml(text: string): CopilotWorkspaceMeta {
  const meta: CopilotWorkspaceMeta = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || rawLine.startsWith("#") || /^[ \t]/.test(rawLine)) {
      continue;
    }
    const match = TOP_LEVEL_YAML_KEY_PATTERN.exec(rawLine);
    if (!match) {
      continue;
    }
    const key = match[1];
    const rawRest = match[2].trim();
    if (!rawRest) {
      continue;
    }
    let value: string;
    if (YAML_BLOCK_SCALAR_HEADER_PATTERN.test(rawRest)) {
      const blockLines: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next === "" || /^[ \t]/.test(next)) {
          blockLines.push(next.trim());
          i++;
        } else {
          break;
        }
      }
      value = blockLines.filter(Boolean).join(" ").trim();
    } else {
      value = unquoteYamlValue(rawRest);
    }
    if (!value) {
      continue;
    }
    switch (key) {
      case "id":
        meta.id = value;
        break;
      case "cwd":
        meta.cwd = value;
        break;
      case "name":
        meta.name = value;
        break;
      case "client_name":
        meta.clientName = value;
        break;
      case "last_client_name":
        meta.lastClientName = value;
        break;
      case "created_at":
        meta.createdAt = value;
        break;
      case "updated_at":
        meta.updatedAt = value;
        break;
    }
  }
  return meta;
}

function normalizeCopilotSource(clientName?: string): string {
  if (!clientName) {
    return "cli";
  }
  const lower = clientName.toLowerCase();
  if (lower.includes("cli")) {
    return "cli";
  }
  if (lower.includes("vscode")) {
    return "vscode";
  }
  const slash = clientName.lastIndexOf("/");
  return slash >= 0 ? clientName.slice(slash + 1) : clientName;
}

function extractCopilotErrorMessage(errorField: unknown): string | undefined {
  if (typeof errorField === "string") {
    return errorField;
  }
  const rec = asRecord(errorField);
  if (!rec) {
    return undefined;
  }
  const message = asString(rec.message);
  if (message) {
    return message;
  }
  try {
    return JSON.stringify(rec);
  } catch {
    return undefined;
  }
}

export function classifyCopilotToolKind(
  toolName: string,
  mcpServerName?: string,
): ToolKind {
  const lower = toolName.toLowerCase();
  if (
    lower === "bash" ||
    lower === "powershell" ||
    lower === "shell" ||
    lower === "run_shell_command" ||
    lower === "execute"
  ) {
    return "command";
  }
  if (lower === "view" || lower === "read_file" || lower === "cat") {
    return "file_read";
  }
  if (
    lower === "edit" ||
    lower === "create" ||
    lower === "write_file" ||
    lower === "apply_patch" ||
    lower === "replace_string_in_file"
  ) {
    return "file_edit";
  }
  if (
    lower === "rg" ||
    lower === "grep" ||
    lower === "glob" ||
    lower === "find" ||
    lower === "list_dir"
  ) {
    return "search";
  }
  if (lower === "web_search" || lower === "web_fetch") {
    return "web";
  }
  if (lower === "task" || lower === "agent" || lower === "subagent") {
    return "subagent";
  }
  if (mcpServerName) {
    return "mcp";
  }
  return "other";
}

function summarizeCopilotToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  toolTitle?: string,
): string | undefined {
  if (!args) {
    return toolTitle;
  }
  const cmd = asString(args.command) ?? asString(args.cmd);
  if (cmd) {
    return truncateTitle(cmd);
  }
  const filePath = asString(args.path) ?? asString(args.file_path);
  if (filePath) {
    return filePath;
  }
  const query =
    asString(args.query) ?? asString(args.pattern) ?? asString(args.url);
  if (query) {
    return truncateTitle(query);
  }
  return toolTitle ?? toolName;
}

function createCopilotNormalizerState(): CopilotNormalizerState {
  return {
    seq: 0,
    turnRunning: false,
    pendingPermissionIds: new Set<string>(),
    sawError: false,
  };
}

/**
 * Normalizes a single line from Copilot CLI's `events.jsonl` into zero or more
 * Podium `UnifiedEvent` records, mutating `state` incrementally.
 */
export function normalizeCopilotEventLine(
  rawLine: string,
  state: CopilotNormalizerState,
): UnifiedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return [];
  }
  const record = asRecord(parsed);
  if (!record) {
    return [];
  }
  const type = asString(record.type);
  if (!type) {
    return [];
  }
  const data = asRecord(record.data) ?? {};
  const ts = asString(record.timestamp) ?? new Date().toISOString();
  const id = asString(record.id) ?? `cop-${state.seq + 1}`;
  const turnId = asString(data.turnId);

  type UnifiedEventInput = UnifiedEvent extends infer E
    ? E extends UnifiedEvent
      ? Omit<E, "seq">
      : never
    : never;

  const out: UnifiedEvent[] = [];
  const push = (ev: UnifiedEventInput) => {
    state.seq += 1;
    out.push({ ...ev, seq: state.seq } as UnifiedEvent);
  };

  switch (type) {
    case "session.start": {
      const ctx = asRecord(data.context);
      const cwd = asString(ctx?.cwd);
      if (cwd && !state.startCwd) {
        state.startCwd = cwd;
      }
      const startTime = asString(data.startTime) ?? ts;
      if (!state.startTime) {
        state.startTime = startTime;
      }
      break;
    }

    case "user.message": {
      if (data.source === "memory" || data.agentMode === "memory") {
        break;
      }
      const content =
        typeof data.content === "string" ? data.content.trim() : "";
      if (!content) {
        break;
      }
      if (!state.firstUserText) {
        state.firstUserText = content;
      }
      state.sawError = false;
      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "user_message",
        id: asString(data.messageId) ?? id,
        text: content,
      });
      break;
    }

    case "assistant.turn_start": {
      state.turnRunning = true;
      state.sawError = false;
      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "turn_status",
        status: "running",
      });
      break;
    }

    case "assistant.message": {
      const msgId = asString(data.messageId) ?? id;
      const reasoning =
        typeof data.reasoningText === "string" ? data.reasoningText.trim() : "";
      if (reasoning) {
        push({
          ts,
          ...(turnId ? { turnId } : {}),
          type: "assistant_thinking",
          id: `${msgId}:thinking`,
          text: reasoning,
        });
      }
      const content =
        typeof data.content === "string" ? data.content.trim() : "";
      const hasTools =
        Array.isArray(data.toolRequests) && data.toolRequests.length > 0;
      if (content) {
        // Only tag `commentary` when tool calls accompany this message; leave
        // `phase` omitted otherwise so TranscriptItem promotes pre-tool prose
        // into the Work Log and keeps trailing replies as `assistant_final`.
        const phase: AssistantMessagePhase | undefined = hasTools
          ? "commentary"
          : undefined;
        push({
          ts,
          ...(turnId ? { turnId } : {}),
          type: "assistant_text",
          id: msgId,
          text: content,
          ...(phase ? { phase } : {}),
        });
      }
      break;
    }

    case "tool.execution_start": {
      const callId = asString(data.toolCallId) ?? id;
      const toolName = asString(data.toolName) ?? "tool";
      const args = asRecord(data.arguments);
      const mcpServerName = asString(data.mcpServerName);
      const toolTitle = asString(data.toolTitle);
      const kind = classifyCopilotToolKind(toolName, mcpServerName);
      const summary = summarizeCopilotToolCall(toolName, args, toolTitle);
      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "tool_call",
        callId,
        name: toolName,
        kind,
        ...(summary ? { summary } : {}),
        ...(data.arguments !== undefined ? { input: data.arguments } : {}),
        ...(mcpServerName ? { meta: { mcpServerName } } : {}),
        status: "running",
      });
      break;
    }

    case "tool.execution_complete": {
      const callId = asString(data.toolCallId) ?? id;
      const resultRec = asRecord(data.result);
      const shellRec = asRecord(data.shellExecution);
      const rawContent =
        typeof resultRec?.content === "string" ? resultRec.content : undefined;
      const errMessage = extractCopilotErrorMessage(data.error);
      const output = rawContent ?? errMessage ?? "";

      let exitCode: number | undefined;
      if (typeof shellRec?.exitCode === "number") {
        exitCode = shellRec.exitCode;
      } else if (rawContent) {
        const match = SHELL_EXIT_CODE_PATTERN.exec(rawContent);
        if (match) {
          exitCode = Number(match[1]);
        }
      }

      const isError =
        data.success === false || (exitCode !== undefined && exitCode !== 0);

      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "tool_result",
        callId,
        output,
        isError,
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      break;
    }

    case "permission.requested": {
      const reqId = asString(data.requestId) ?? id;
      state.pendingPermissionIds.add(reqId);
      break;
    }

    case "permission.completed": {
      const reqId = asString(data.requestId);
      if (reqId) {
        state.pendingPermissionIds.delete(reqId);
      }
      break;
    }

    case "assistant.turn_end":
    case "session.shutdown": {
      state.turnRunning = false;
      state.pendingPermissionIds.clear();
      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "turn_status",
        status: "idle",
      });
      break;
    }

    case "session.error": {
      state.turnRunning = false;
      state.pendingPermissionIds.clear();
      state.sawError = true;
      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "turn_status",
        status: "error",
        error: extractCopilotErrorMessage(data.error) ?? asString(data.message),
      });
      break;
    }

    default:
      // Skip accounting, model telemetry, instruction, and system prompt records.
      break;
  }

  return out;
}

/**
 * GitHub Copilot CLI driver for Podium:
 * - Passive live watch via `<copilotHome>/session-state/<id>/events.jsonl` + `workspace.yaml`
 * - Active external-session lock detection via `inuse.<pid>.lock`
 * - Managed control (prompts, inline ACP approvals, cancel) via `copilot --acp`
 */
export class CopilotDriver implements AgentDriver {
  readonly id = "copilot" as const;

  private readonly getCopilotHome: () => string;
  private readonly copilotCommand: string;
  private readonly pollIntervalMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly checkCliAvailableFn: () => Promise<boolean>;
  private readonly getCliVersionCached: (
    force?: boolean,
  ) => Promise<string | undefined>;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly createTransportFn?: (
    nativeId: string,
    cwd: string,
  ) => AcpTransport;
  private readonly managed: AcpManagedSessionController;

  private readonly activeTails = new Map<string, CopilotSessionTail>();
  private readonly viewedNativeIds = new Set<string>();
  private readonly lastEmittedState = new Map<string, string>();
  /** Extra AM-owned PIDs discovered via Windows `.cmd` wrapper lock window. */
  private readonly extraOwnedPidsBySession = new Map<string, Set<number>>();
  private readonly renameChains = new Map<string, Promise<unknown>>();
  private readonly sendAdmissions = new Map<string, number>();
  private disposed = false;

  private cliAvailableCache?: { value: boolean; checkedAt: number };
  private watching = false;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
  private dirWatcher?: fs.FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private rescanInFlight?: Promise<void>;

  constructor(options: CopilotDriverOptions = {}) {
    this.getCopilotHome =
      options.getCopilotHome ??
      (() => process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"));
    this.copilotCommand = options.copilotCommand ?? "copilot";
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.platform = options.platform ?? process.platform;
    this.checkCliAvailableFn =
      options.checkCliAvailable ??
      (() => isCliAvailable(this.copilotCommand, this.platform));
    // Skip spawning `--version` when unit tests stub `checkCliAvailable` without `getCliVersion`.
    const rawVersionProbe =
      options.getCliVersion ??
      (options.checkCliAvailable
        ? async () => undefined
        : () =>
            probeCliVersion(this.copilotCommand, { platform: this.platform }));
    this.getCliVersionCached = createCliVersionCache(rawVersionProbe);
    this.isPidAliveFn = options.isPidAlive ?? isPidAlive;
    this.createTransportFn = options.createTransport;

    this.managed = new AcpManagedSessionController({
      agentId: "copilot",
      displayName: "GitHub Copilot",
      busyLockReason: BUSY_LOCK_REASON,
      idleTimeoutMs: options.idleTimeoutMs,
      createClient: (nativeId, cwd, callbacks) =>
        this.createAcpClient(nativeId, cwd, callbacks),
      assertNotExternallyLocked: async (nativeId) => {
        const lock = await this.inspectExternalLock(nativeId);
        if (lock.busy) {
          void this.emitSessionUpdate(nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }
      },
      beforeSpawn: async (nativeId) => {
        const existing = await this.readLockEntries(nativeId);
        return new Set(existing.map((e) => e.pid));
      },
      afterLoad: async (nativeId, info) => {
        if (!info.usesWindowsCmdWrapper) {
          return;
        }
        const preExisting =
          info.preSpawnContext instanceof Set
            ? (info.preSpawnContext as Set<number>)
            : new Set<number>();
        const entries = await this.readLockEntries(nativeId);
        const minTs = info.spawnStartedAtMs - WRAPPER_PID_WINDOW_MS;
        const maxTs = info.loadResolvedAtMs + WRAPPER_PID_WINDOW_MS;
        for (const entry of entries) {
          if (
            !preExisting.has(entry.pid) &&
            entry.mtimeMs >= minTs &&
            entry.mtimeMs <= maxTs
          ) {
            let set = this.extraOwnedPidsBySession.get(nativeId);
            if (!set) {
              set = new Set();
              this.extraOwnedPidsBySession.set(nativeId, set);
            }
            set.add(entry.pid);
          }
        }
      },
      onRuntimeClosed: (nativeId) => {
        this.extraOwnedPidsBySession.delete(nativeId);
      },
      shouldPollOnVendorNotification: (nativeId, method, params) => {
        if (method !== "github.com/copilot/sessionEvent") {
          return false;
        }
        const sessionId = asString(params.sessionId);
        if (sessionId && sessionId !== nativeId) {
          return false;
        }
        const eventType =
          asString(params.type) ?? asString(asRecord(params.event)?.type);
        return (
          eventType === "assistant.idle" ||
          eventType === "session.idle" ||
          eventType === "assistant.turn_end"
        );
      },
      onPollDisk: async (nativeId) => {
        await this.pollSessionTail(nativeId, true);
      },
      onSessionChanged: async (nativeId) => {
        await this.emitSessionUpdate(nativeId);
      },
      onStreamEvent: (nativeId, event) => {
        this.onEventCb?.(nativeId, event);
      },
    });
  }

  setOnPendingInteractionsChanged(cb: (() => void) | undefined): void {
    this.managed.setOnPendingInteractionsChanged(cb);
  }

  async probe(options?: ProbeOptions): Promise<AgentInfo> {
    const copilotHome = this.getCopilotHome();
    const sessionStateDir = path.join(copilotHome, "session-state");
    const crossOs = isCrossOsMount(copilotHome, this.platform);
    const cliAvailable = await this.isCliAvailableCached(true);
    const cliVersionPromise = cliAvailable
      ? this.getCliVersionCached(Boolean(options?.refresh))
      : Promise.resolve(undefined);

    const warnings: string[] = [];
    let storageReadable = false;
    let storageReadError = false;
    let sessionCount = 0;

    try {
      const st = await fsPromises.stat(sessionStateDir);
      if (!st.isDirectory()) {
        storageReadError = true;
        warnings.push(
          `Copilot session storage path is not a directory (${sessionStateDir})`,
        );
      } else {
        await fsPromises.access(
          sessionStateDir,
          fs.constants.R_OK | fs.constants.X_OK,
        );
        const dirs = await this.discoverSessionDirs(true);
        storageReadable = true;
        let validCount = 0;
        for (const dir of dirs) {
          if (await this.buildSessionSnapshot(dir.nativeId)) {
            validCount++;
          }
        }
        sessionCount = validCount;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        storageReadError = true;
        warnings.push(
          `Unable to read Copilot session storage (${sessionStateDir}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } else if (cliAvailable) {
        warnings.push(
          `Copilot session storage directory not found at ${sessionStateDir}`,
        );
      }
    }

    const installed = cliAvailable || storageReadable || storageReadError;
    if (crossOs && installed) {
      warnings.push(CROSS_OS_MOUNT_WARNING);
    } else if (!cliAvailable && (storageReadable || storageReadError)) {
      warnings.push(CLI_MISSING_REASON);
    }

    const canControl = cliAvailable && !crossOs;
    const cliVersion = await cliVersionPromise;
    return {
      id: this.id,
      displayName: "GitHub Copilot",
      installed,
      cliAvailable,
      ...(cliVersion ? { cliVersion } : {}),
      storagePath: sessionStateDir,
      storageReadable,
      sessionCount,
      capabilities: canControl
        ? { ...DISCOVERED_COPILOT_CAPABILITIES }
        : { ...READ_ONLY_COPILOT_CAPABILITIES },
      warnings,
    };
  }

  async listSessions(limit = 50): Promise<UnifiedSession[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const dirs = await this.discoverSessionDirs();
    const sessions: UnifiedSession[] = [];

    for (const dir of dirs) {
      if (sessions.length >= boundedLimit) {
        break;
      }
      const session = await this.buildSessionSnapshot(dir.nativeId);
      if (session) {
        sessions.push(session);
      }
    }

    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getSession(nativeId: string): Promise<UnifiedSession | undefined> {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    return this.buildSessionSnapshot(nativeId);
  }

  async getEvents(nativeId: string, afterSeq = 0): Promise<UnifiedEvent[]> {
    if (!isSafeNativeId(nativeId)) {
      return [];
    }
    const tail = await this.ensureTail(nativeId);
    if (!tail) {
      return [];
    }
    await this.pollTail(tail, false);
    return afterSeq > 0
      ? tail.events.filter((e) => e.seq > afterSeq)
      : [...tail.events];
  }

  getPendingInteractions(nativeId: string): PendingInteraction[] {
    return this.managed.getPendingInteractions(nativeId);
  }

  hasPendingInteractions(): boolean {
    return this.managed.hasPendingInteractions();
  }

  async sendMessage(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (isCrossOsMount(this.getCopilotHome(), this.platform)) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    const session = await this.buildSessionSnapshot(nativeId);
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    // Wait for any in-flight rename on this session, then mark send admission
    // active so a concurrent rename cannot slip in before `managed.sendMessage`
    // marks the turn active.
    while (this.renameChains.has(nativeId)) {
      await this.renameChains.get(nativeId)?.catch(() => undefined);
    }

    this.sendAdmissions.set(
      nativeId,
      (this.sendAdmissions.get(nativeId) ?? 0) + 1,
    );
    try {
      await this.ensureTail(nativeId);
      return await this.managed.sendMessage(nativeId, session.cwd, input);
    } finally {
      const remaining = (this.sendAdmissions.get(nativeId) ?? 1) - 1;
      if (remaining <= 0) {
        this.sendAdmissions.delete(nativeId);
      } else {
        this.sendAdmissions.set(nativeId, remaining);
      }
    }
  }

  async interruptTurn(nativeId: string): Promise<void> {
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    return this.managed.interruptTurn(nativeId);
  }

  async respondInteraction(
    nativeId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void> {
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    return this.managed.respondInteraction(nativeId, requestId, reply);
  }

  async renameSession(
    nativeId: string,
    title: string,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    const normalized = normalizeSessionTitle(title);
    if (!normalized) {
      throw new AgentControlError(
        "unsupported",
        "Session title cannot be empty",
      );
    }
    if (normalized.length > MAX_TITLE_LENGTH) {
      throw new AgentControlError(
        "unsupported",
        `Session title must be ${MAX_TITLE_LENGTH} characters or fewer`,
      );
    }
    if (isCrossOsMount(this.getCopilotHome(), this.platform)) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    const prev = this.renameChains.get(nativeId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.performRenameSession(nativeId, normalized));
    this.renameChains.set(nativeId, run);
    try {
      return await run;
    } finally {
      if (this.renameChains.get(nativeId) === run) {
        this.renameChains.delete(nativeId);
      }
    }
  }

  private async validateSessionPathsForRename(
    nativeId: string,
  ): Promise<{ sessionDir: string; yamlPath: string }> {
    const copilotHome = this.getCopilotHome();
    const sessionStateDir = path.join(copilotHome, "session-state");
    const sessionDir = this.getSessionDir(nativeId);
    const eventsPath = path.join(sessionDir, "events.jsonl");

    try {
      const [stateStat, dirStat, eventsStat] = await Promise.all([
        fsPromises.lstat(sessionStateDir),
        fsPromises.lstat(sessionDir),
        fsPromises.lstat(eventsPath),
      ]);
      if (
        !stateStat.isDirectory() ||
        stateStat.isSymbolicLink() ||
        !dirStat.isDirectory() ||
        dirStat.isSymbolicLink() ||
        !eventsStat.isFile() ||
        eventsStat.isSymbolicLink()
      ) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      const [realHome, realState, realSessionDir] = await Promise.all([
        fsPromises.realpath(copilotHome),
        fsPromises.realpath(sessionStateDir),
        fsPromises.realpath(sessionDir),
      ]);
      const stateRel = path.relative(realHome, realState);
      const sessRel = path.relative(realState, realSessionDir);
      if (
        stateRel === "" ||
        stateRel.startsWith("..") ||
        path.isAbsolute(stateRel) ||
        sessRel === "" ||
        sessRel.startsWith("..") ||
        path.isAbsolute(sessRel)
      ) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      throw new AgentControlError("session_not_found", "Session not found");
    }

    return { sessionDir, yamlPath: path.join(sessionDir, "workspace.yaml") };
  }

  private async performRenameSession(
    nativeId: string,
    title: string,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }

    const { sessionDir, yamlPath } =
      await this.validateSessionPathsForRename(nativeId);

    const assertWritable = async () => {
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Copilot driver has been disposed",
        );
      }
      if (
        (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
        this.managed.hasActiveTurn(nativeId)
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot rename while a turn is running; wait for completion first",
        );
      }
      const externalLock = await this.inspectExternalLock(nativeId);
      if (externalLock.busy) {
        void this.emitSessionUpdate(nativeId);
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }
    };

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let renamed = false;

    for (
      let attempt = 0;
      attempt < WORKSPACE_YAML_CONFLICT_RETRIES;
      attempt++
    ) {
      await assertWritable();

      let existingRaw = "";
      let existingMode = 0o600;
      let beforeSig: { ino: number; mtimeMs: number; size: number } | undefined;

      // Pre-check symlink via lstat BEFORE open so platforms without O_NOFOLLOW
      // (Windows) refuse symlinked workspace.yaml before reading its target.
      try {
        const preStat = await fsPromises.lstat(yamlPath);
        if (!preStat.isFile() || preStat.isSymbolicLink()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to overwrite non-regular workspace.yaml",
          );
        }
      } catch (lstatErr) {
        if (lstatErr instanceof AgentControlError) {
          throw lstatErr;
        }
        if ((lstatErr as NodeJS.ErrnoException).code !== "ENOENT") {
          throw lstatErr;
        }
      }

      try {
        const readHandle = await fsPromises.open(
          yamlPath,
          fs.constants.O_RDONLY | noFollow,
        );
        try {
          const st = await readHandle.stat();
          if (!st.isFile()) {
            throw new AgentControlError(
              "unsupported",
              "Refusing to overwrite non-regular workspace.yaml",
            );
          }
          existingMode = st.mode & 0o777;
          beforeSig = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
          existingRaw = await readHandle.readFile("utf8");
        } finally {
          await readHandle.close();
        }
      } catch (error) {
        if (error instanceof AgentControlError) {
          throw error;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP") {
          throw new AgentControlError(
            "unsupported",
            "Refusing to overwrite non-regular workspace.yaml",
          );
        }
        if (code !== "ENOENT") {
          throw error;
        }
      }

      const nextYaml = updateCopilotWorkspaceYamlTitle(
        existingRaw,
        title,
        nativeId,
      );
      const tmpPath = path.join(
        sessionDir,
        `.workspace.yaml.${process.pid}.${randomUUID()}.tmp`,
      );
      let concurrentChange = false;
      try {
        await fsPromises.writeFile(tmpPath, nextYaml, {
          encoding: "utf8",
          mode: existingMode,
          flag: "wx",
        });

        await this.validateSessionPathsForRename(nativeId);
        await assertWritable();

        // Optimistic concurrency check: verify workspace.yaml was not swapped
        // or updated by another writer between read and atomic rename. (A tiny
        // gap remains between lstat and rename because POSIX rename has no
        // compare-and-swap; external-lock + active-turn checks above prevent
        // concurrent Copilot CLI writers in practice.)
        try {
          const postStat = await fsPromises.lstat(yamlPath);
          if (!postStat.isFile() || postStat.isSymbolicLink()) {
            throw new AgentControlError(
              "unsupported",
              "Refusing to overwrite non-regular workspace.yaml",
            );
          }
          if (
            !beforeSig ||
            postStat.ino !== beforeSig.ino ||
            postStat.mtimeMs !== beforeSig.mtimeMs ||
            postStat.size !== beforeSig.size
          ) {
            concurrentChange = true;
          }
        } catch (statErr) {
          if (statErr instanceof AgentControlError) {
            throw statErr;
          }
          if ((statErr as NodeJS.ErrnoException).code === "ENOENT") {
            if (beforeSig !== undefined) {
              concurrentChange = true;
            }
          } else {
            throw statErr;
          }
        }

        if (concurrentChange) {
          await fsPromises.unlink(tmpPath).catch(() => undefined);
          continue;
        }

        await fsPromises.rename(tmpPath, yamlPath);
        renamed = true;
        break;
      } catch (error) {
        await fsPromises.unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    }

    if (!renamed) {
      throw new AgentControlError(
        "session_busy",
        "workspace.yaml was modified concurrently; please retry",
      );
    }

    const updated = await this.buildSessionSnapshot(nativeId);
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const fingerprint = JSON.stringify([
      updated.title,
      updated.status,
      updated.controlMode,
      updated.lockState,
      updated.updatedAt,
      updated.pendingInteractions?.map((p) => p.requestId),
    ]);
    this.lastEmittedState.set(nativeId, fingerprint);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: updated.id,
      session: updated,
    });
    return updated;
  }

  watchSession(nativeId: string): void {
    if (!isSafeNativeId(nativeId)) {
      return;
    }
    this.viewedNativeIds.add(nativeId);
    if (this.watching) {
      void this.ensureTail(nativeId).then((tail) => {
        if (tail) {
          void this.pollTail(tail, true);
        }
      });
    }
  }

  unwatchSession(nativeId: string): void {
    this.viewedNativeIds.delete(nativeId);
    this.pruneInactiveTails();
  }

  startWatching(
    onSession: (delta: SessionDelta) => void,
    onEvent: (nativeId: string, streamEvent: SessionStreamEvent) => void,
  ): void {
    this.onSessionCb = onSession;
    this.onEventCb = onEvent;
    if (this.watching) {
      return;
    }
    this.watching = true;

    const sessionStateDir = path.join(this.getCopilotHome(), "session-state");
    try {
      if (fs.existsSync(sessionStateDir)) {
        this.dirWatcher = fs.watch(sessionStateDir, () => {
          void this.triggerRescan();
        });
        this.dirWatcher.on("error", (err) => {
          logger.debug("CopilotDriver directory watcher error:", err);
        });
      }
    } catch (err) {
      logger.debug("CopilotDriver failed to watch session-state dir:", err);
    }

    void this.triggerRescan();
    this.pollTimer = setInterval(() => {
      void this.triggerRescan();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  stopWatching(): void {
    this.watching = false;
    if (this.dirWatcher) {
      this.dirWatcher.close();
      this.dirWatcher = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.activeTails.clear();
    this.lastEmittedState.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.managed.dispose();
    this.extraOwnedPidsBySession.clear();
    this.stopWatching();
  }

  private createAcpClient(
    nativeId: string,
    cwd: string,
    callbacks: Pick<
      AcpClientOptions,
      | "onPermissionRequest"
      | "onSessionUpdate"
      | "onVendorNotification"
      | "onClose"
    >,
  ): AcpClient {
    if (this.createTransportFn) {
      return new AcpClient({
        label: "copilot",
        transport: this.createTransportFn(nativeId, cwd),
        clientCapabilitiesMeta: COPILOT_ACP_META,
        ...callbacks,
      });
    }
    const copilotHome = this.getCopilotHome();
    const spawnSpec = buildCliSpawnSpec(this.copilotCommand, ["--acp"], {
      cwd,
      platform: this.platform,
      setEnv: { COPILOT_HOME: copilotHome },
    });
    return new AcpClient({
      label: "copilot",
      spawnSpec,
      clientCapabilitiesMeta: COPILOT_ACP_META,
      ...callbacks,
    });
  }

  private async isCliAvailableCached(force = false): Promise<boolean> {
    const now = Date.now();
    if (
      !force &&
      this.cliAvailableCache &&
      now - this.cliAvailableCache.checkedAt < CLI_CHECK_CACHE_MS
    ) {
      return this.cliAvailableCache.value;
    }
    const value = await this.checkCliAvailableFn().catch(() => false);
    this.cliAvailableCache = { value, checkedAt: now };
    return value;
  }

  private getSessionDir(nativeId: string): string {
    return path.join(this.getCopilotHome(), "session-state", nativeId);
  }

  private async discoverSessionDirs(
    throwOnError = false,
  ): Promise<Array<{ nativeId: string; eventsPath: string; mtimeMs: number }>> {
    const sessionStateDir = path.join(this.getCopilotHome(), "session-state");
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(sessionStateDir, {
        withFileTypes: true,
      });
    } catch (err) {
      if (throwOnError) {
        throw err;
      }
      return [];
    }

    const found: Array<{
      nativeId: string;
      eventsPath: string;
      mtimeMs: number;
    }> = [];

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !isSafeNativeId(entry.name)) {
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      const eventsPath = path.join(sessionStateDir, entry.name, "events.jsonl");
      try {
        const st = await fsPromises.lstat(eventsPath);
        if (!st.isFile() || st.isSymbolicLink()) {
          continue;
        }
        found.push({
          nativeId: entry.name,
          eventsPath,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // Skip empty workspace-only directories (e.g. vscode-agent-host stubs without events.jsonl).
      }
    }

    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found;
  }

  private async readWorkspaceMeta(
    nativeId: string,
  ): Promise<CopilotWorkspaceMeta> {
    const yamlPath = path.join(this.getSessionDir(nativeId), "workspace.yaml");
    try {
      const st = await fsPromises.lstat(yamlPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return {};
      }
      const raw = await fsPromises.readFile(yamlPath, "utf8");
      return parseCopilotWorkspaceYaml(raw);
    } catch {
      return {};
    }
  }

  private async readLockEntries(
    nativeId: string,
  ): Promise<Array<{ pid: number; mtimeMs: number }>> {
    const sessionDir = this.getSessionDir(nativeId);
    let names: string[];
    try {
      names = await fsPromises.readdir(sessionDir);
    } catch {
      return [];
    }

    const entries: Array<{ pid: number; mtimeMs: number }> = [];
    for (const name of names) {
      const match = INUSE_LOCK_PATTERN.exec(name);
      if (!match) {
        continue;
      }
      const pid = Number(match[1]);
      if (!Number.isInteger(pid) || pid <= 0) {
        continue;
      }
      try {
        const st = await fsPromises.lstat(path.join(sessionDir, name));
        if (st.isFile() && !st.isSymbolicLink()) {
          entries.push({ pid, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Lock removed concurrently.
      }
    }
    return entries;
  }

  private async inspectExternalLock(
    nativeId: string,
  ): Promise<{ busy: boolean; externalPids: number[] }> {
    const ownedPids = this.managed.getOwnedPids();
    const extraOwned = this.extraOwnedPidsBySession.get(nativeId);
    const lockEntries = await this.readLockEntries(nativeId);
    const externalAlive: number[] = [];

    for (const entry of lockEntries) {
      if (ownedPids.has(entry.pid) || extraOwned?.has(entry.pid)) {
        continue;
      }
      if (this.isPidAliveFn(entry.pid)) {
        externalAlive.push(entry.pid);
      }
    }

    return { busy: externalAlive.length > 0, externalPids: externalAlive };
  }

  private async ensureTail(
    nativeId: string,
  ): Promise<CopilotSessionTail | undefined> {
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      return existing;
    }
    const sessionDir = this.getSessionDir(nativeId);
    const eventsPath = path.join(sessionDir, "events.jsonl");
    try {
      const st = await fsPromises.lstat(eventsPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return undefined;
      }
    } catch {
      return undefined;
    }

    const tail: CopilotSessionTail = {
      nativeId,
      sessionDir,
      eventsPath,
      tailer: new JsonlTailer(eventsPath),
      normalizer: createCopilotNormalizerState(),
      events: [],
      lastMtimeMs: 0,
      pendingEmitEvents: false,
    };
    this.activeTails.set(nativeId, tail);
    return tail;
  }

  private async pollSessionTail(
    nativeId: string,
    emitEvents: boolean,
  ): Promise<void> {
    const tail = await this.ensureTail(nativeId);
    if (!tail) {
      return;
    }
    await this.pollTail(tail, emitEvents);
  }

  private async pollTail(
    tail: CopilotSessionTail,
    emitEvents: boolean,
  ): Promise<boolean> {
    if (emitEvents) {
      tail.pendingEmitEvents = true;
    }
    if (tail.polling) {
      await tail.polling;
      return false;
    }
    let changed = false;
    const run = async () => {
      const result = await tail.tailer.readNewLines();
      const shouldEmit =
        emitEvents ||
        tail.pendingEmitEvents ||
        this.viewedNativeIds.has(tail.nativeId);
      tail.pendingEmitEvents = false;
      if (result.truncated) {
        tail.events = [];
        tail.normalizer = createCopilotNormalizerState();
        changed = true;
        if (shouldEmit) {
          this.onEventCb?.(tail.nativeId, { kind: "reset" });
        }
      }
      if (result.mtimeMs > 0) {
        tail.lastMtimeMs = result.mtimeMs;
      }
      for (const line of result.lines) {
        const normalized = normalizeCopilotEventLine(line, tail.normalizer);
        for (const ev of normalized) {
          tail.events.push(ev);
          changed = true;
          if (shouldEmit) {
            this.onEventCb?.(tail.nativeId, { kind: "event", event: ev });
          }
        }
      }
    };
    tail.polling = run().finally(() => {
      tail.polling = undefined;
    });
    await tail.polling;
    return changed;
  }

  private async buildSessionSnapshot(
    nativeId: string,
  ): Promise<UnifiedSession | undefined> {
    const tail = await this.ensureTail(nativeId);
    if (!tail) {
      return undefined;
    }
    await this.pollTail(tail, false);

    const workspaceMeta = await this.readWorkspaceMeta(nativeId);
    const hasDisplayableContent =
      Boolean(workspaceMeta.name) ||
      tail.events.some(
        (e) =>
          e.type === "user_message" ||
          e.type === "assistant_text" ||
          e.type === "tool_call",
      );
    if (!hasDisplayableContent && !this.managed.hasRuntime(nativeId)) {
      return undefined;
    }

    const crossOs = isCrossOsMount(this.getCopilotHome(), this.platform);
    const cliAvailable =
      Boolean(this.createTransportFn) || (await this.isCliAvailableCached());
    const runtime = this.managed.getRuntime(nativeId);
    const pendingInteractions = this.managed.getPendingInteractions(nativeId);
    const externalLock = await this.inspectExternalLock(nativeId);

    const controlMode: SessionControlMode = runtime ? "managed" : "discovered";

    let status: SessionStatus;
    if (runtime) {
      status =
        pendingInteractions.length > 0 ? "waiting_approval" : runtime.status;
    } else if (externalLock.busy) {
      if (tail.normalizer.pendingPermissionIds.size > 0) {
        status = "waiting_approval";
      } else if (tail.normalizer.turnRunning) {
        status = "running";
      } else {
        status = tail.normalizer.sawError ? "error" : "idle";
      }
    } else {
      status = tail.normalizer.sawError ? "error" : "idle";
    }

    let lockState: SessionLockState | undefined;
    let lockReason: string | undefined;
    let capabilities: AgentCapabilities;

    if (runtime) {
      if (externalLock.busy) {
        lockState = "busy";
        lockReason = BUSY_LOCK_REASON;
        capabilities = {
          ...READ_ONLY_COPILOT_CAPABILITIES,
          // Keep Stop / inline approvals available if Podium's own managed child
          // is still running or awaiting approval.
          interruptTurn: this.managed.hasActiveTurn(nativeId),
          approveInteraction: pendingInteractions.length > 0,
        };
      } else {
        lockState = "available";
        capabilities = {
          ...MANAGED_COPILOT_CAPABILITIES,
          renameSession: !this.managed.hasActiveTurn(nativeId),
        };
      }
    } else if (crossOs) {
      capabilities = { ...READ_ONLY_COPILOT_CAPABILITIES };
      lockReason = CROSS_OS_MOUNT_WARNING;
    } else if (!cliAvailable) {
      capabilities = { ...READ_ONLY_COPILOT_CAPABILITIES };
      lockReason = CLI_MISSING_REASON;
    } else if (externalLock.busy) {
      lockState = "busy";
      lockReason = BUSY_LOCK_REASON;
      capabilities = { ...READ_ONLY_COPILOT_CAPABILITIES };
    } else {
      lockState = "available";
      capabilities = { ...DISCOVERED_COPILOT_CAPABILITIES };
    }

    const title = truncateTitle(
      workspaceMeta.name ||
        tail.normalizer.firstUserText ||
        `Copilot session ${nativeId.slice(0, 8)}`,
    );
    const cwd = workspaceMeta.cwd ?? tail.normalizer.startCwd ?? "";
    const source = normalizeCopilotSource(
      workspaceMeta.lastClientName ?? workspaceMeta.clientName,
    );

    const createdAt =
      workspaceMeta.createdAt ??
      tail.normalizer.startTime ??
      new Date(tail.lastMtimeMs || Date.now()).toISOString();

    const yamlUpdatedMs = workspaceMeta.updatedAt
      ? Date.parse(workspaceMeta.updatedAt)
      : NaN;
    const latestMs = Math.max(
      Number.isNaN(yamlUpdatedMs) ? 0 : yamlUpdatedMs,
      tail.lastMtimeMs,
    );
    const updatedAt =
      latestMs > 0 ? new Date(latestMs).toISOString() : createdAt;

    return {
      id: makeSessionId(this.id, nativeId),
      agentId: this.id,
      nativeId,
      title,
      cwd,
      source,
      controlMode,
      status,
      capabilities,
      ...(lockState ? { lockState } : {}),
      ...(lockReason ? { lockReason } : {}),
      ...(pendingInteractions.length > 0 ? { pendingInteractions } : {}),
      createdAt,
      updatedAt,
    };
  }

  private async emitSessionUpdate(nativeId: string): Promise<void> {
    if (!this.watching || !this.onSessionCb) {
      return;
    }
    const session = await this.buildSessionSnapshot(nativeId);
    if (!session) {
      return;
    }
    const fingerprint = JSON.stringify([
      session.title,
      session.status,
      session.controlMode,
      session.lockState,
      session.updatedAt,
      session.pendingInteractions?.map((p) => p.requestId),
    ]);
    if (this.lastEmittedState.get(nativeId) === fingerprint) {
      return;
    }
    this.lastEmittedState.set(nativeId, fingerprint);
    this.onSessionCb({
      type: "session_upsert",
      sessionId: session.id,
      session,
    });
  }

  private async triggerRescan(): Promise<void> {
    if (!this.watching) {
      return;
    }
    if (this.rescanInFlight) {
      return this.rescanInFlight;
    }
    const run = async () => {
      const dirs = await this.discoverSessionDirs();
      const hotIds = new Set<string>(
        dirs.slice(0, MAX_HOT_TAILS).map((d) => d.nativeId),
      );
      for (const viewed of this.viewedNativeIds) {
        hotIds.add(viewed);
      }
      for (const nativeId of hotIds) {
        if (!this.watching) {
          break;
        }
        const tail = await this.ensureTail(nativeId);
        if (!tail) {
          continue;
        }
        await this.pollTail(tail, true);
        await this.emitSessionUpdate(nativeId);
      }
      this.pruneInactiveTails(hotIds);
    };
    this.rescanInFlight = run().finally(() => {
      this.rescanInFlight = undefined;
    });
    return this.rescanInFlight;
  }

  private pruneInactiveTails(keepIds?: Set<string>): void {
    if (this.activeTails.size <= MAX_HOT_TAILS) {
      return;
    }
    const entries = Array.from(this.activeTails.values()).sort(
      (a, b) => b.lastMtimeMs - a.lastMtimeMs,
    );
    let keptHot = 0;
    for (const tail of entries) {
      if (
        this.viewedNativeIds.has(tail.nativeId) ||
        this.managed.hasRuntime(tail.nativeId) ||
        keepIds?.has(tail.nativeId)
      ) {
        continue;
      }
      if (keptHot < MAX_HOT_TAILS) {
        keptHot += 1;
        continue;
      }
      this.activeTails.delete(tail.nativeId);
    }
  }
}
