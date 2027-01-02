import { execFile } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";
import { StringDecoder } from "string_decoder";
import { promisify } from "util";

import {
  buildCliSpawnSpec,
  createCliVersionCache,
  isCliAvailable,
  probeCliVersion,
} from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";
import {
  BoundedTaskOutputBuffer,
  ManagedBackgroundTaskTracker,
  PHASE1_TASK_CAPABILITIES,
  SessionTaskProjectionStore,
  activitySummariesEqual,
  deriveSessionActivitySummary,
  sanitizeTaskId,
  truncateTaskMultiline,
  truncateTaskSingleLine,
} from "../backgroundTasks";
import type { CopilotConnector } from "../copilotConnector";
import { copilotQuestionAnswers, readCopilotForm } from "../copilotQuestions";
import type { AgentDriver, ProbeOptions } from "../driver";
import { readQuestions } from "../interactionSignals";
import {
  JsonlTailLimitError,
  JsonlTailer,
  type JsonlTailerOptions,
} from "../jsonlTailer";
import { deriveForkTitle } from "../sessionSemantics";
import {
  TurnJournal,
  createJournalFactory,
  createTurnStarter,
  turnCompletion,
} from "../turnJournal";
import {
  type AgentCapabilities,
  AgentControlError,
  type AgentInfo,
  type AssistantMessagePhase,
  type CreateSessionInput,
  type CreateSessionResult,
  type DeleteSessionOptions,
  type DriverForkSessionInput,
  type InteractionReply,
  MAX_SESSION_TITLE_LENGTH,
  type PendingInteraction,
  type PendingInteractionOrigin,
  type ReadTaskOutputOptions,
  type SendMessageInput,
  type SendMessageResult,
  type SessionActivitySummary,
  type SessionConfig,
  type SessionConfigOption,
  type SessionConfigOptions,
  type SessionControlMode,
  type SessionDelta,
  type SessionLockState,
  type SessionStatus,
  type SessionStreamEvent,
  type SessionTask,
  type SessionTaskKind,
  type SessionTaskSnapshot,
  type SessionTaskState,
  type TaskOutputResult,
  type ToolKind,
  type ToolTaskRef,
  type TurnFinishedEvent,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  makeSessionId,
  normalizeSessionTitle,
} from "../types";
import {
  AcpClient,
  type AcpClientOptions,
  AcpRpcError,
  type AcpTransport,
} from "./acpClient";
import {
  IdleSessionConfigs,
  type ParsedAcpSessionConfigState,
  applySessionSelection,
  formatEffortLabel,
  mergeConfigValues,
  parseAcpConfigOptionsList,
  parseAcpLoadConfigState,
} from "./acpConfigOptions";
import { AcpManagedSessionController } from "./acpManagedController";
import { CopilotTurns } from "./copilotTurns";
import { verifyAuthorizedDirectoryIdentity } from "./cwdValidation";
import {
  FORK_SOURCE_MAX_BYTES,
  O_NOFOLLOW_FLAG,
  assertSafeDescendantDir,
  checkExactCaseEntry,
  isCrossOsStorageHome,
  isPidAlive,
  isSafeNativeId,
  openSafeRegularFile,
  parseSerializedCwdIdentity,
  probePidLiveness,
  readSafeBoundedTextFile,
  reverifyDirIdentity,
  unlinkOwnedStagingFile,
} from "./pathSafety";

const READ_ONLY_COPILOT_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: false,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
  renameSession: false,
  configureSession: false,
  createSession: false,
  deleteSession: false,
  queueMessage: false,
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
  configureSession: true,
  createSession: true,
  deleteSession: true,
  queueMessage: true,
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
  configureSession: true,
  createSession: true,
  deleteSession: true,
  queueMessage: true,
};

const COPILOT_DANGEROUS_PERMISSION_VALUES = new Set(["on"]);

const COPILOT_PERMISSION_RANK: Record<string, number> = {
  off: 0,
  auto: 1,
  on: 2,
};

function isCopilotPermissionDowngrade(
  nextMode: string,
  priorMode: string | undefined,
  safeMode: string | undefined,
): boolean {
  const baseline = priorMode ?? safeMode ?? "off";
  const nextRank = COPILOT_PERMISSION_RANK[nextMode] ?? 2;
  const baselineRank = COPILOT_PERMISSION_RANK[baseline] ?? 0;
  return nextRank < baselineRank;
}

const COPILOT_FALLBACK_EFFORTS: readonly SessionConfigOption[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" },
];

const COPILOT_FALLBACK_PERMISSION_MODES: readonly SessionConfigOption[] = [
  {
    value: "off",
    label: "Manual",
    description: "Require approval for tool, path, and URL requests.",
  },
  {
    value: "auto",
    label: "Assisted",
    description:
      "LLM review approves requests it judges safe; prompts otherwise.",
  },
  {
    value: "on",
    label: "Allow All",
    description: "Automatically approve all tool, path, and URL requests.",
    dangerous: true,
  },
];

const COPILOT_VALID_PERMISSION_VALUES = new Set(["off", "auto", "on"]);
const COPILOT_VALID_EFFORT_VALUES = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const MAX_HOT_TAILS = 12;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const CLI_CHECK_CACHE_MS = 30_000;
const CONFIG_CATALOG_CACHE_MS = 60_000;
const CONFIG_CATALOG_FAILURE_BACKOFF_MS = 30_000;
const MAX_TITLE_LENGTH = MAX_SESSION_TITLE_LENGTH;
const WORKSPACE_YAML_CONFLICT_RETRIES = 3;
const INUSE_LOCK_PATTERN = /^inuse\.(\d+)\.lock$/;
const INUSE_LOCK_OR_HOLD_PATTERN = /^inuse\.(\d+)\.(?:lock|hold)$/i;
const COPILOT_LOCK_FILE_PATTERN =
  /^(?:inuse\.\d+\.(?:lock|hold)|\.workspace-fork\.lock)$/i;
const COPILOT_SQLITE_SESSION_ID_TABLES = [
  "turns",
  "checkpoints",
  "session_files",
  "session_refs",
  "forge_trajectory_events",
  "assistant_usage_events",
  "search_index",
] as const;
const COPILOT_AUX_SUBDIRS = ["checkpoints", "files", "research"] as const;
const COPILOT_FORK_AUX_MAX_BYTES = 32 * 1024 * 1024;
const COPILOT_FORK_AUX_MAX_DEPTH = 8;
const COPILOT_FORK_AUX_MAX_ENTRIES = 500;
const COPILOT_YAML_ALLOWLIST_KEYS = [
  "git_root",
  "repository",
  "host_type",
  "branch",
  "client_name",
  "last_client_name",
] as const;
const SHELL_EXIT_CODE_PATTERN =
  /<shellId:\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s+completed with exit code\s+(\d+)>/;
const COPILOT_SHELL_ID_PATTERN =
  /\bshellId\s*:\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)/i;
const COPILOT_SYSTEM_NOTIFICATION_WRAPPER =
  /^<system_notification>\s*([\s\S]*?)\s*<\/system_notification>$/i;
const COPILOT_SHELL_EXEC_TOOLS = new Set([
  "bash",
  "powershell",
  "shell",
  "run_shell_command",
  "execute",
  "run_in_terminal",
]);
const COPILOT_SHELL_INSPECT_TOOLS = new Set([
  "read_bash",
  "list_bash",
  "stop_bash",
  "write_bash",
  "read_powershell",
  "list_powershell",
  "stop_powershell",
  "write_powershell",
]);
const ACTIVITY_UPSERT_DEBOUNCE_MS = 500;
const COPILOT_FORK_BASE_USER_TURNS_VERSION = 2;
const WRAPPER_PID_WINDOW_MS = 2_000;
const LOCK_PROBE_TIMEOUT_MS = 2_000;
const LOCK_PROBE_MAX_BUFFER = 64 * 1024;
const execFileAsync = promisify(execFile);

/**
 * Checks Linux `/proc/locks` output for any lock row targeting `inode`.
 * Handles both standard lines (`<id>: <class> <type> <mode> <pid> <maj>:<min>:<ino> ...`)
 * and blocked-waiter lines (`<id>: -> <class> <type> <mode> <pid> <maj>:<min>:<ino> ...`).
 * Matches inode only (ignoring `<maj>:<min>`) because btrfs reports different device IDs
 * in `stat` vs `/proc/locks`.
 */
export function hasLinuxProcLockForInode(
  procLocksText: string,
  inode: bigint,
): boolean {
  if (inode <= 0n) {
    return false;
  }
  for (const rawLine of procLocksText.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const fields = line.split(/\s+/);
    const offset = fields[1] === "->" ? 1 : 0;
    const devIno = fields[5 + offset];
    if (!devIno) {
      continue;
    }
    const match = /^[0-9a-f]+:[0-9a-f]+:(\d+)$/i.exec(devIno);
    if (match && BigInt(match[1]) === inode) {
      return true;
    }
  }
  return false;
}

const BUSY_LOCK_REASON = "Open in another Copilot CLI window — live watch only";
const CLI_MISSING_REASON =
  "GitHub Copilot CLI (`copilot`) not found on PATH — live watch only";
const CROSS_OS_MOUNT_WARNING =
  "Copilot home is on a cross-OS mount — interactive control disabled (live watch only)";

const COPILOT_ACP_META = {
  "github.com/copilot": {
    events: [
      "assistant.turn_start",
      "assistant.idle",
      "session.idle",
      "subagent.started",
      "subagent.completed",
      "subagent.failed",
      "session.background_tasks_changed",
      "system.notification",
      "tool.shell_output",
    ],
  },
};

const COPILOT_MAX_SHELL_OUTPUT_BUFFERS = 64;
const COPILOT_PERMISSION_CORRELATION_RETRIES = 3;
const COPILOT_PERMISSION_CORRELATION_DELAY_MS = 50;

export interface CopilotDriverOptions {
  connector?: CopilotConnector;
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
  /** Injectable execFile runner for macOS lsof lock probing in tests. */
  execLockProbe?: (
    command: string,
    args: string[],
    options: { timeout: number; maxBuffer: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Injectable ACP transport factory for unit tests. */
  createTransport?: (nativeId: string, cwd: string) => AcpTransport;
  /** Override bounded subagent permission correlation delay (default 50ms; for unit tests). */
  permissionCorrelationDelayMs?: number;
  /** Override bounded subagent permission correlation retry attempts (default 3; for unit tests). */
  permissionCorrelationRetries?: number;
  /** Optional `JsonlTailer` limits (for unit tests exercising oversized transcripts). */
  tailerOptions?: JsonlTailerOptions;
}

interface CopilotSharedCatalog {
  models: SessionConfigOption[];
  efforts: SessionConfigOption[];
  permissionModes: SessionConfigOption[];
  defaultCurrent?: SessionConfig;
  fetchedAt: number;
}

interface CopilotWorkspaceMeta {
  id?: string;
  cwd?: string;
  name?: string;
  gitRoot?: string;
  repository?: string;
  hostType?: string;
  branch?: string;
  clientName?: string;
  lastClientName?: string;
  createdAt?: string;
  updatedAt?: string;
  forkedFrom?: string;
  forkSafeMode?: string;
  forkExplicitMode?: string;
  forkBaseUserTurns?: number;
  forkBaseUserTurnsVersion?: number;
  forkCwdDev?: string;
  forkCwdIno?: string;
}

interface CopilotDiskTaskState {
  id: string;
  kind: "shell" | "subagent";
  nativeTaskId: string;
  label: string;
  detail?: string;
  resultSummary?: string;
  originCallId?: string;
  state: SessionTaskState;
  stateEvidence: "transcript" | "inferred";
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
  toolCalls?: number;
  tokens?: number;
}

interface CopilotNormalizerState {
  turns?: CopilotTurns;
  seq: number;
  turnRunning: boolean;
  stepEnded?: boolean;
  pendingPermissionIds: Set<string>;
  questionId?: string;
  questionTurnId?: string;
  questionAnswers?: Map<string, Record<string, string>>;
  permissions?: Map<string, { turnId?: string; recorded: boolean }>;
  /** Lowercased tool names remembered from `tool.execution_start` to gate exit-code parsing. */
  toolNamesByCallId?: Map<string, string>;
  /** Root shell call IDs launched with `mode: "async"`. */
  asyncShellCallIds?: Set<string>;
  /** Launch metadata for root async shell and subagent tool calls awaiting completion/correlation. */
  pendingTaskCalls?: Map<
    string,
    {
      kind: "shell" | "subagent";
      label: string;
      detail?: string;
      startedAt: string;
    }
  >;
  /** Disk-projected background shells and inline `agentId` subagents. */
  diskTasks?: Map<string, CopilotDiskTaskState>;
  /** Maps subagent `toolCallId` -> canonical task ID (`sub-<agentId>` or `sub-call-<toolCallId>`). */
  subagentTaskIdByCallId?: Map<string, string>;
  /** Maps `agentId` -> canonical task ID (`sub-<agentId>`). */
  subagentTaskIdByAgentId?: Map<string, string>;
  /** Subagent `toolCallId`s already superseded by a newer invocation of the same `agentId`. */
  supersededSubagentCallIds?: Set<string>;
  /** Subagent `toolCallId`s that already recorded a terminal disk event (handles completion-before-start). */
  completedSubagentCallIds?: Set<string>;
  /** Maps child `toolCallId` observed inside subagent `tool.execution_start` / `permission.requested` -> `agentId`. */
  subagentAgentByToolCallId?: Map<string, string>;
  sawError: boolean;
  /** Root non-memory user prompt count (v2 fork baseline; excludes subagent `user.message`). */
  userTurnCount?: number;
  /** Legacy pre-v2 user prompt count including subagent `user.message` records for existing forks. */
  legacyUserTurnCount?: number;
  firstUserText?: string;
  startCwd?: string;
  startTime?: string;
  model?: string;
  effort?: string;
}

interface CopilotLiveTaskMeta {
  id: string;
  kind: "shell" | "subagent";
  nativeTaskId: string;
  label?: string;
  detail?: string;
  originCallId?: string;
  startedAt?: string;
  state: "running" | "completed" | "failed" | "cancelled";
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
  toolCalls?: number;
  tokens?: number;
}

interface CopilotBackgroundRuntimeState {
  tracker: ManagedBackgroundTaskTracker;
  /** Highest 1-based disk line count already observed by this tracker (survives `stopWatching()` tail rebuilds). */
  lastObservedLineCount: number;
  /** Last observed `events.jsonl` byte size (used to detect truncation/replacement across tail rebuilds). */
  lastObservedSize: number;
  /** Last observed `events.jsonl` `(dev, ino)` file identity (used to detect replacement across tail rebuilds). */
  lastObservedFileId?: { dev: number; ino: number };
  /** True when the initial disk baseline poll failed on a non-empty `events.jsonl` or a replacement could not verify its boundary. */
  baselineUnverified: boolean;
  /** Number of oversized lines skipped by the tailer when this runtime's baseline was established (undefined if baseline was never cleanly established). */
  baselineSkippedLines?: number;
  /** True if any oversized line was skipped AFTER this runtime's baseline (requires explicit confirmation before Delete without breaking cursor/floor tracking). */
  postBaselineSkippedLines: boolean;
  /** Maps Copilot `task` toolCallId -> tracker key (`sub-<agentId>` once reconciled, or `sub-call-<toolCallId>`). */
  subagentKeyByToolCallId: Map<string, string>;
  /** Maps Copilot `agentId` -> latest `toolCallId` when learned from `subagent.started`. */
  toolCallIdByAgentId: Map<string, string>;
  /**
   * `agentId`s currently tracked as active (owns `sub-<agentId>` via an active
   * invocation). Distinct from `toolCallIdByAgentId` so a follow-up agent-only
   * `system.notification` (`agent_idle`/`agent_completed`/`agent_failed`) right
   * after `subagent.completed(callId, agentId)` still sees the completed
   * invocation instead of queueing an unmatched token that would later eat a
   * resumed invocation (`call2`).
   */
  activeCallIdByAgentId: Map<string, string>;
  /** Invocation-scoped completed `toolCallId`s (suppresses late disk `subagent.started` for that specific invocation without blocking future resumptions of the same `agentId`). */
  completedSubagentCallIds: Set<string>;
  /** `agentId`s whose terminal event arrived before its `subagent.started` was mapped; consumed once by the matching delayed `subagent.started` (or cleared when a new invocation starts). */
  unmatchedCompletedAgentIds: Map<string, number>;
  /**
   * Deduplication keys for agent-only `system.notification` events
   * (`agent_idle`/`agent_completed`/`agent_failed`) already processed on disk
   * or vendor streams, keyed by `eventId` (when present) or
   * `<kindType>:<agentId>:<timestamp>` (when timestamp is present). Prevents a
   * delayed vendor duplicate of an earlier invocation's `agent_idle` from
   * completing a newer resumed invocation of the same `agentId`.
   */
  seenAgentNotificationKeys: Set<string>;
  /**
   * Timestamp (ms) of the latest active invocation start per `agentId`, when
   * known from `subagent.started.timestamp`, used to reject older delayed
   * agent-only notifications that carry an earlier timestamp than `call2`.
   */
  activeStartMsByAgentId: Map<string, number>;
  /** Root async shell calls seen on disk awaiting `tool.execution_complete` to learn `shellId`. */
  asyncShellCalls: Map<
    string,
    {
      label?: string;
      detail?: string;
      startedAt?: string;
      unverifiedReplay?: boolean;
    }
  >;
  /** True while a `fileReplaced` poll left a buffered partial line in the tailer; propagates `isUnverifiedReplay` to the next poll's first completed line. */
  pendingPartialReplayLine?: boolean;
  /** True after a `fileReplaced` truncation leaves the file empty (0 lines); marks the next repopulation poll as unverified replay. */
  pendingEmptyReplay?: boolean;
  /** Canonical task IDs upserted during an unverified `fileReplaced` replay (kept in `tracker` conservatively for Delete/idle, never promoted to runtime-confirmed `"running"`). */
  unverifiedReplayIds: Set<string>;
  /** Runtime-confirmed task metadata keyed by canonical task ID (`shell-*` / `sub-*`). */
  liveTaskMeta: Map<string, CopilotLiveTaskMeta>;
  /** Bounded live shell output ring buffers keyed by canonical task ID (`shell-*`). */
  shellOutputBuffers: Map<string, BoundedTaskOutputBuffer>;
  /** Maps root async shell launch `toolCallId` -> canonical shell task ID (`shell-<shellId>`). */
  shellTaskIdByCallId: Map<string, string>;
  activityEmitTimer?: NodeJS.Timeout;
  lastEmittedActivity?: SessionActivitySummary;
}

interface CopilotChildTarget {
  agentId?: string;
  originCallId?: string;
  /** Currently active `toolCallId` invocation for this child (guards against delayed terminal records from earlier invocations). */
  activeCallId?: string;
  /** Invocation `toolCallId`s whose terminal `subagent.completed` / `subagent.failed` has already been processed. */
  completedCallIds?: Set<string>;
}

interface CopilotChildTaskTail {
  key: string;
  parentNativeId: string;
  taskId: string;
  target: CopilotChildTarget;
  eventsPath: string;
  tailer: JsonlTailer;
  normalizer: CopilotNormalizerState;
  journal: TurnJournal;
  events: UnifiedEvent[];
  lastMtimeMs: number;
  lastSize: number;
  fileId?: { dev: number; ino: number };
  polling?: Promise<void>;
  initHolders: number;
  listeners: Set<(event: SessionStreamEvent) => void>;
  pollTimer?: NodeJS.Timeout;
  taskProjection: SessionTaskProjectionStore;
}

interface CopilotSessionTail {
  nativeId: string;
  sessionDir: string;
  eventsPath: string;
  tailer: JsonlTailer;
  normalizer: CopilotNormalizerState;
  journal: TurnJournal;
  events: UnifiedEvent[];
  /** Number of non-empty JSONL lines read since file start / last truncation. */
  lineCount: number;
  lastMtimeMs: number;
  lastSize: number;
  fileId?: { dev: number; ino: number };
  polling?: Promise<void>;
  pendingEmitEvents: boolean;
  lastReadError?: unknown;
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

export function updateCopilotWorkspaceYamlKey(
  existingText: string,
  keyName: string,
  formattedValue: string,
): string {
  const eol = existingText.includes("\r\n") ? "\r\n" : "\n";
  const lines = existingText ? existingText.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  let updated = false;
  const nextLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = TOP_LEVEL_YAML_KEY_PATTERN.exec(line);
    if (match && match[1] === keyName) {
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next !== "" && /^[ \t]/.test(next)) {
          i++;
        } else {
          break;
        }
      }
      if (!updated) {
        updated = true;
        nextLines.push(`${keyName}: ${formattedValue}`);
      }
      continue;
    }
    nextLines.push(line);
  }
  if (!updated) {
    nextLines.push(`${keyName}: ${formattedValue}`);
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
      case "git_root":
        meta.gitRoot = value;
        break;
      case "repository":
        meta.repository = value;
        break;
      case "host_type":
        meta.hostType = value;
        break;
      case "branch":
        meta.branch = value;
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
      case "forked_from":
        if (/^copilot:[A-Za-z0-9._-]+$/.test(value)) {
          meta.forkedFrom = value;
        }
        break;
      case "podium_fork_safe_mode":
        if (value === "off") {
          meta.forkSafeMode = value;
        }
        break;
      case "podium_fork_explicit_mode":
        if (COPILOT_VALID_PERMISSION_VALUES.has(value)) {
          meta.forkExplicitMode = value;
        }
        break;
      case "podium_fork_base_user_turns": {
        const parsedTurns = Number(value);
        if (Number.isSafeInteger(parsedTurns) && parsedTurns >= 0) {
          meta.forkBaseUserTurns = parsedTurns;
        }
        break;
      }
      case "podium_fork_base_user_turns_version": {
        const parsedVersion = Number(value);
        if (Number.isSafeInteger(parsedVersion) && parsedVersion >= 1) {
          meta.forkBaseUserTurnsVersion = parsedVersion;
        }
        break;
      }
      case "podium_fork_cwd_dev":
        if (/^\d+$/.test(value)) {
          meta.forkCwdDev = value;
        }
        break;
      case "podium_fork_cwd_ino":
        if (/^\d+$/.test(value)) {
          meta.forkCwdIno = value;
        }
        break;
    }
  }
  return meta;
}

function normalizeCopilotSource(clientName?: string): string {
  if (!clientName) {
    return "cli";
  }
  const lower = clientName.trim().toLowerCase();
  const client = lower.slice(lower.lastIndexOf("/") + 1);
  // Explicit SDK client labels must win over the generic CLI substring.
  if (client === "sdk" || client === "sdk-cli" || client === "copilot-sdk") {
    return "sdk";
  }
  if (client === "exec") {
    return "exec";
  }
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
    lower === "replace_string_in_file" ||
    lower === "str_replace_editor"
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

/**
 * Shared detector for Copilot CLI subagent `events.jsonl` records.
 * Copilot tags child records with top-level `agentId`, tags child `user.message`
 * with `data.source: "agent-<parentId>"`, and tags child `assistant.turn_start` /
 * `assistant.turn_end` with `data.parentToolCallId`. Sharing one predicate
 * across live normalization, `CopilotTurns`, and fork/permission reconstruction
 * prevents child records from leaking into parent transcript state.
 */
export function isCopilotSubagentRecord(
  record: Record<string, unknown>,
  data: Record<string, unknown> = asRecord(record.data) ?? {},
): boolean {
  const type = asString(record.type);
  if (type && type.startsWith("subagent.")) {
    return true;
  }
  if (asString(record.agentId)) {
    return true;
  }
  const source = asString(data.source);
  if (source?.startsWith("agent-")) {
    return true;
  }
  if (asString(data.parentToolCallId)) {
    return true;
  }
  return false;
}

function unwrapCopilotSystemNotification(raw: string): string {
  const trimmed = raw.trim();
  const match = COPILOT_SYSTEM_NOTIFICATION_WRAPPER.exec(trimmed);
  return (match ? match[1] : trimmed).trim();
}

function extractCopilotShellIdFromResult(
  data: Record<string, unknown>,
  rawContent: string | undefined,
): string | undefined {
  const resultRec = asRecord(data.result);
  const shellRec = asRecord(data.shellExecution);
  const direct =
    (typeof resultRec?.shellId === "number"
      ? String(resultRec.shellId)
      : asString(resultRec?.shellId)) ??
    (typeof shellRec?.shellId === "number"
      ? String(shellRec.shellId)
      : asString(shellRec?.shellId)) ??
    (typeof data.shellId === "number"
      ? String(data.shellId)
      : asString(data.shellId));
  if (direct) {
    return direct;
  }
  if (!rawContent) {
    return undefined;
  }
  const match = COPILOT_SHELL_ID_PATTERN.exec(rawContent);
  return match?.[1];
}

function parseCopilotSystemNotification(data: Record<string, unknown>):
  | {
      origin: "background_task" | "subagent";
      taskId?: string;
      status: SessionTaskState;
      label?: string;
      text: string;
    }
  | undefined {
  const kind = asRecord(data.kind);
  const kindType = asString(kind?.type);
  if (!kindType) {
    return undefined;
  }
  const rawContent = typeof data.content === "string" ? data.content : "";
  const cleanedText = unwrapCopilotSystemNotification(rawContent);
  if (
    kindType === "shell_completed" ||
    kindType === "shell_detached_completed"
  ) {
    const rawShellId =
      typeof kind?.shellId === "number"
        ? String(kind.shellId)
        : asString(kind?.shellId);
    const exitCode =
      typeof kind?.exitCode === "number" ? kind.exitCode : undefined;
    const label = asString(kind?.description);
    const status: SessionTaskState =
      exitCode === undefined || exitCode === 0 ? "completed" : "failed";
    const text =
      cleanedText ||
      (label
        ? `Background command "${label}" ${status}`
        : `Background command ${status}`);
    return {
      origin: "background_task",
      ...(rawShellId ? { taskId: `shell-${rawShellId}` } : {}),
      status,
      ...(label ? { label } : {}),
      text,
    };
  }
  if (
    kindType === "agent_idle" ||
    kindType === "agent_completed" ||
    kindType === "agent_failed"
  ) {
    const agentId = asString(kind?.agentId);
    const label = asString(kind?.displayName) ?? asString(kind?.description);
    const status: SessionTaskState =
      kindType === "agent_failed" ? "failed" : "completed";
    const text =
      cleanedText ||
      (label ? `Subagent "${label}" ${status}` : `Subagent ${status}`);
    return {
      origin: "subagent",
      ...(agentId ? { taskId: `sub-${agentId}` } : {}),
      status,
      ...(label ? { label } : {}),
      text,
    };
  }
  return undefined;
}

function summarizeCopilotToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  toolTitle?: string,
): string | undefined {
  const lower = toolName.toLowerCase();
  if (COPILOT_SHELL_INSPECT_TOOLS.has(lower)) {
    const rawShellId =
      typeof args?.shellId === "number"
        ? String(args.shellId)
        : (asString(args?.shellId) ?? asString(args?.shell_id));
    if (lower.startsWith("list_")) {
      return undefined;
    }
    return rawShellId ? `shell ${rawShellId}` : undefined;
  }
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
    userTurnCount: 0,
    legacyUserTurnCount: 0,
  };
}

function summarizeCopilotSubagentLabel(
  data: Record<string, unknown>,
  fallback?: string,
): string {
  const displayName =
    asString(data.agentDisplayName) ?? asString(data.displayName);
  const agentName = asString(data.agentName) ?? asString(data.agentType);
  const description =
    asString(data.agentDescription) ?? asString(data.description);
  if (
    displayName &&
    agentName &&
    displayName.toLowerCase() !== agentName.toLowerCase()
  ) {
    return (
      truncateTaskSingleLine(`${displayName} (${agentName})`, 160) ??
      displayName
    );
  }
  return (
    truncateTaskSingleLine(
      displayName ?? description ?? agentName ?? fallback,
      160,
    ) ?? "Subagent"
  );
}

function recordCopilotSubagentDiskEvent(
  type: string,
  record: Record<string, unknown>,
  data: Record<string, unknown>,
  state: CopilotNormalizerState,
): void {
  const ts = asString(record.timestamp);
  const agentId = asString(record.agentId) ?? asString(data.agentId);
  const diskTasks = (state.diskTasks ??= new Map());
  const byCallId = (state.subagentTaskIdByCallId ??= new Map());
  const byAgentId = (state.subagentTaskIdByAgentId ??= new Map());
  const superseded = (state.supersededSubagentCallIds ??= new Set());
  const completed = (state.completedSubagentCallIds ??= new Set());

  const ensureSubagentTask = (
    resolvedAgentId: string | undefined,
    toolCallId: string | undefined,
    initialLabel?: string,
    initialDetail?: string,
  ): CopilotDiskTaskState | undefined => {
    const canonicalId = resolvedAgentId
      ? sanitizeTaskId("sub", resolvedAgentId)
      : toolCallId
        ? sanitizeTaskId("sub-call", toolCallId)
        : undefined;
    if (!canonicalId) {
      return undefined;
    }
    let task =
      (resolvedAgentId
        ? diskTasks.get(byAgentId.get(resolvedAgentId) ?? canonicalId)
        : undefined) ??
      (toolCallId
        ? diskTasks.get(byCallId.get(toolCallId) ?? canonicalId)
        : undefined);

    // Reconcile a placeholder `sub-call-<toolCallId>` onto canonical `sub-<agentId>`.
    if (resolvedAgentId && toolCallId) {
      const prevCallTaskId = byCallId.get(toolCallId);
      const placeholder =
        prevCallTaskId && prevCallTaskId !== canonicalId
          ? diskTasks.get(prevCallTaskId)
          : undefined;
      if (placeholder) {
        const existingCanonical = diskTasks.get(canonicalId);
        if (existingCanonical && existingCanonical !== placeholder) {
          if (
            !existingCanonical.originCallId ||
            existingCanonical.originCallId === toolCallId
          ) {
            existingCanonical.originCallId = toolCallId;
            if (!existingCanonical.detail && placeholder.detail) {
              existingCanonical.detail = placeholder.detail;
            }
            if (!existingCanonical.startedAt && placeholder.startedAt) {
              existingCanonical.startedAt = placeholder.startedAt;
            }
          }
          diskTasks.delete(prevCallTaskId);
          task = existingCanonical;
        } else {
          diskTasks.delete(prevCallTaskId);
          placeholder.id = canonicalId;
          placeholder.nativeTaskId = resolvedAgentId;
          diskTasks.set(canonicalId, placeholder);
          task = placeholder;
        }
      }
    }

    if (!task) {
      const pendingCall = toolCallId
        ? state.pendingTaskCalls?.get(toolCallId)
        : undefined;
      task = {
        id: canonicalId,
        kind: "subagent",
        nativeTaskId: resolvedAgentId ?? toolCallId ?? canonicalId,
        label: initialLabel ?? pendingCall?.label ?? "Subagent",
        ...((initialDetail ?? pendingCall?.detail)
          ? { detail: initialDetail ?? pendingCall?.detail }
          : {}),
        ...(toolCallId ? { originCallId: toolCallId } : {}),
        state: "unknown",
        stateEvidence: "transcript",
        ...((
          type === "subagent.started"
            ? (ts ?? pendingCall?.startedAt)
            : pendingCall?.startedAt
        )
          ? {
              startedAt:
                type === "subagent.started"
                  ? (ts ?? pendingCall?.startedAt)
                  : pendingCall?.startedAt,
            }
          : {}),
      };
      diskTasks.set(canonicalId, task);
    }

    if (resolvedAgentId) {
      byAgentId.set(resolvedAgentId, task.id);
    }
    if (toolCallId) {
      byCallId.set(toolCallId, task.id);
      if (!task.originCallId) {
        task.originCallId = toolCallId;
      }
    }
    return task;
  };

  if (type === "subagent.started") {
    const toolCallId = asString(data.toolCallId);
    if (toolCallId && superseded.has(toolCallId)) {
      const stalePlaceholderId = byCallId.get(toolCallId);
      const canonicalId = agentId ? sanitizeTaskId("sub", agentId) : undefined;
      if (stalePlaceholderId && stalePlaceholderId !== canonicalId) {
        diskTasks.delete(stalePlaceholderId);
      }
      return;
    }
    const pendingCall = toolCallId
      ? state.pendingTaskCalls?.get(toolCallId)
      : undefined;
    const label = summarizeCopilotSubagentLabel(data, pendingCall?.label);
    const detail = truncateTaskSingleLine(
      asString(data.agentDescription) ?? pendingCall?.detail,
      240,
    );
    const canonicalId = agentId ? sanitizeTaskId("sub", agentId) : undefined;
    const existingCanonical = agentId
      ? diskTasks.get(byAgentId.get(agentId) ?? canonicalId!)
      : undefined;
    const prevPlaceholderId = toolCallId ? byCallId.get(toolCallId) : undefined;
    const prevPlaceholder =
      prevPlaceholderId && prevPlaceholderId !== canonicalId
        ? diskTasks.get(prevPlaceholderId)
        : undefined;
    const alreadyCompleted = Boolean(toolCallId && completed.has(toolCallId));
    if (alreadyCompleted) {
      // Completion-before-start for `toolCallId`: reconcile placeholder onto
      // canonical `sub-<agentId>` and enrich missing metadata without wiping
      // its recorded terminal outcome/timing/usage.
      if (
        existingCanonical &&
        existingCanonical.originCallId &&
        existingCanonical.originCallId !== toolCallId
      ) {
        if (prevPlaceholder) {
          superseded.add(existingCanonical.originCallId);
          diskTasks.delete(prevPlaceholderId!);
          prevPlaceholder.id = canonicalId!;
          prevPlaceholder.nativeTaskId = agentId!;
          if (label && label !== "Subagent") {
            prevPlaceholder.label = label;
          }
          if (detail && !prevPlaceholder.detail) {
            prevPlaceholder.detail = detail;
          }
          if (ts) {
            prevPlaceholder.startedAt = ts;
          }
          diskTasks.set(canonicalId!, prevPlaceholder);
          byAgentId.set(agentId!, canonicalId!);
          byCallId.set(toolCallId!, canonicalId!);
        }
        return;
      }
      const task = ensureSubagentTask(agentId, toolCallId, label, detail);
      if (!task) {
        return;
      }
      if (label && label !== "Subagent") {
        task.label = label;
      }
      if (detail && !task.detail) {
        task.detail = detail;
      }
      if (ts) {
        task.startedAt = ts;
      }
      return;
    }
    const task = ensureSubagentTask(agentId, toolCallId, label, detail);
    if (!task) {
      return;
    }
    if (toolCallId && task.originCallId && task.originCallId !== toolCallId) {
      superseded.add(task.originCallId);
    }
    task.label = label;
    if (detail) {
      task.detail = detail;
    }
    if (toolCallId) {
      task.originCallId = toolCallId;
    }
    // A resumable Copilot subagent can be re-invoked with a new `toolCallId`:
    // reset terminal fields so the new run starts cleanly without inheriting
    // an earlier run's exit status.
    task.state = "unknown";
    task.stateEvidence = "transcript";
    task.startedAt = ts ?? task.startedAt;
    task.endedAt = undefined;
    task.durationMs = undefined;
    task.resultSummary = undefined;
    task.toolCalls = 0;
    task.tokens = undefined;
    return;
  }

  if (type === "subagent.configured") {
    const toolCallId = asString(data.toolCallId);
    if (toolCallId && superseded.has(toolCallId)) {
      return;
    }
    const existingCanonical = agentId
      ? diskTasks.get(byAgentId.get(agentId) ?? sanitizeTaskId("sub", agentId))
      : undefined;
    if (
      toolCallId &&
      existingCanonical?.originCallId &&
      existingCanonical.originCallId !== toolCallId
    ) {
      return;
    }
    const task = ensureSubagentTask(agentId, toolCallId);
    if (!task) {
      return;
    }
    const label = summarizeCopilotSubagentLabel(data);
    if (label && label !== "Subagent") {
      task.label = label;
    }
    const desc = truncateTaskSingleLine(asString(data.agentDescription), 240);
    if (desc) {
      task.detail = desc;
    }
    return;
  }

  if (type === "permission.requested") {
    if (!agentId) {
      return;
    }
    const permRec = asRecord(data.permissionRequest);
    const permToolCallId =
      asString(permRec?.toolCallId) ?? asString(data.toolCallId);
    if (permToolCallId) {
      const map = (state.subagentAgentByToolCallId ??= new Map());
      map.set(permToolCallId, agentId);
    }
    return;
  }

  if (type === "tool.execution_start") {
    if (!agentId) {
      return;
    }
    const childToolCallId = asString(data.toolCallId);
    if (childToolCallId) {
      const map = (state.subagentAgentByToolCallId ??= new Map());
      map.set(childToolCallId, agentId);
    }
    const task = ensureSubagentTask(agentId, undefined);
    if (!task) {
      return;
    }
    task.toolCalls = (task.toolCalls ?? 0) + 1;
    const toolName = asString(data.toolName) ?? "tool";
    const summary = summarizeCopilotToolCall(
      toolName,
      asRecord(data.arguments),
      asString(data.toolTitle),
    );
    const snippet = truncateTaskSingleLine(summary ?? toolName, 240);
    if (snippet) {
      task.detail = snippet;
    }
    return;
  }

  if (type === "assistant.message") {
    if (!agentId) {
      return;
    }
    const content = typeof data.content === "string" ? data.content.trim() : "";
    if (!content) {
      return;
    }
    const task = ensureSubagentTask(agentId, undefined);
    if (!task) {
      return;
    }
    const hasTools =
      Array.isArray(data.toolRequests) && data.toolRequests.length > 0;
    if (data.phase === "final_answer" || !hasTools || !task.resultSummary) {
      task.resultSummary = truncateTaskMultiline(content, 2_000);
    }
    return;
  }

  if (type === "subagent.completed" || type === "subagent.failed") {
    const toolCallId = asString(data.toolCallId);
    const canonicalId = agentId ? sanitizeTaskId("sub", agentId) : undefined;
    const existingCanonical = agentId
      ? diskTasks.get(byAgentId.get(agentId) ?? canonicalId!)
      : undefined;
    const existingIsTerminal = Boolean(
      existingCanonical &&
      (existingCanonical.state === "completed" ||
        existingCanonical.state === "failed" ||
        existingCanonical.state === "cancelled"),
    );
    const isStaleInvocation = Boolean(
      toolCallId &&
      (superseded.has(toolCallId) ||
        (existingCanonical?.originCallId &&
          existingCanonical.originCallId !== toolCallId &&
          !existingIsTerminal)),
    );
    if (isStaleInvocation) {
      const stalePlaceholderId = byCallId.get(toolCallId!);
      if (stalePlaceholderId && stalePlaceholderId !== canonicalId) {
        diskTasks.delete(stalePlaceholderId);
      }
      return;
    }
    const isNewerCompletion = Boolean(
      toolCallId &&
      existingCanonical?.originCallId &&
      existingCanonical.originCallId !== toolCallId &&
      existingIsTerminal,
    );
    if (isNewerCompletion && existingCanonical?.originCallId) {
      superseded.add(existingCanonical.originCallId);
      existingCanonical.originCallId = toolCallId;
      existingCanonical.resultSummary = undefined;
      existingCanonical.durationMs = undefined;
      existingCanonical.toolCalls = undefined;
      existingCanonical.tokens = undefined;
      existingCanonical.startedAt = undefined;
      existingCanonical.endedAt = undefined;
      existingCanonical.detail = undefined;
    }
    const task = ensureSubagentTask(agentId, toolCallId);
    if (!task) {
      return;
    }
    if (toolCallId) {
      completed.add(toolCallId);
    }
    const label = summarizeCopilotSubagentLabel(
      data,
      isNewerCompletion ? undefined : task.label,
    );
    if (label && label !== "Subagent") {
      task.label = label;
    }
    task.state = type === "subagent.failed" ? "failed" : "completed";
    task.stateEvidence = "transcript";
    if (ts) {
      task.endedAt = ts;
    }
    if (
      typeof data.durationMs === "number" &&
      Number.isFinite(data.durationMs)
    ) {
      task.durationMs = Math.max(0, Math.round(data.durationMs));
    }
    if (
      typeof data.totalToolCalls === "number" &&
      Number.isFinite(data.totalToolCalls)
    ) {
      task.toolCalls = Math.max(0, Math.floor(data.totalToolCalls));
    }
    if (
      typeof data.totalTokens === "number" &&
      Number.isFinite(data.totalTokens)
    ) {
      task.tokens = Math.max(0, Math.floor(data.totalTokens));
    }
    if (type === "subagent.failed") {
      const errText =
        extractCopilotErrorMessage(data.error) ?? asString(data.reason);
      if (errText) {
        task.resultSummary = truncateTaskMultiline(errText, 2_000);
      }
    }
  }
}

/**
 * Normalizes a single line from Copilot CLI's `events.jsonl` into zero or more
 * Podium `UnifiedEvent` records, mutating `state` incrementally.
 */
export function normalizeCopilotEventLine(
  rawLine: string,
  state: CopilotNormalizerState,
  journal?: TurnJournal,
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

  // Track legacy pre-v2 user turn counts (which previously counted subagent
  // `user.message` records) so pre-v2 forks remain upgrade-compatible, then
  // isolate all subagent records BEFORE mutating `CopilotTurns` or parent state
  // while projecting their inline summary into `state.diskTasks`.
  if (isCopilotSubagentRecord(record, data)) {
    if (
      type === "user.message" &&
      data.source !== "memory" &&
      data.agentMode !== "memory"
    ) {
      state.legacyUserTurnCount = (state.legacyUserTurnCount ?? 0) + 1;
    }
    recordCopilotSubagentDiskEvent(type, record, data, state);
    return [];
  }

  const ts = asString(record.timestamp) ?? new Date().toISOString();
  const id = asString(record.id) ?? `cop-${state.seq + 1}`;
  if (type === "system.notification") {
    const notice = parseCopilotSystemNotification(data);
    if (!notice) {
      return [];
    }
    const kind = asRecord(data.kind);
    const kindType = asString(kind?.type);
    const diskTasks = (state.diskTasks ??= new Map());
    if (
      kindType === "shell_completed" ||
      kindType === "shell_detached_completed"
    ) {
      const rawShellId =
        typeof kind?.shellId === "number"
          ? String(kind.shellId)
          : asString(kind?.shellId);
      if (rawShellId) {
        const canonicalId = sanitizeTaskId("shell", rawShellId);
        const existing = diskTasks.get(canonicalId);
        const exitCode =
          typeof kind?.exitCode === "number" ? kind.exitCode : undefined;
        const startedAtMs =
          typeof kind?.startedAt === "number" && Number.isFinite(kind.startedAt)
            ? kind.startedAt
            : undefined;
        const endedMs = Date.parse(ts);
        const existingStartMs = existing?.startedAt
          ? Date.parse(existing.startedAt)
          : Number.NaN;
        const isStaleShellNotice = Boolean(
          existing &&
          Number.isFinite(existingStartMs) &&
          ((startedAtMs !== undefined && startedAtMs < existingStartMs) ||
            (Number.isFinite(endedMs) && endedMs < existingStartMs)),
        );
        if (!isStaleShellNotice) {
          const startedAt =
            existing?.startedAt ??
            (startedAtMs !== undefined
              ? new Date(startedAtMs).toISOString()
              : undefined);
          const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
          const durationMs =
            Number.isFinite(endedMs) &&
            Number.isFinite(startMs) &&
            endedMs >= startMs
              ? endedMs - startMs
              : undefined;
          const label =
            existing?.label ??
            truncateTaskSingleLine(asString(kind?.description), 160) ??
            `Shell ${rawShellId}`;
          diskTasks.set(canonicalId, {
            ...(existing ?? {
              id: canonicalId,
              kind: "shell",
              nativeTaskId: rawShellId,
              label,
            }),
            label,
            state: notice.status,
            stateEvidence: "transcript",
            ...(startedAt ? { startedAt } : {}),
            endedAt: ts,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
          });
        }
      }
    } else if (
      kindType === "agent_idle" ||
      kindType === "agent_completed" ||
      kindType === "agent_failed"
    ) {
      const agentId = asString(kind?.agentId);
      if (agentId) {
        const canonicalId = sanitizeTaskId("sub", agentId);
        const existing = diskTasks.get(canonicalId);
        const label = summarizeCopilotSubagentLabel(
          kind ?? {},
          existing?.label,
        );
        const detail =
          existing?.detail ??
          truncateTaskSingleLine(asString(kind?.description), 240);
        diskTasks.set(canonicalId, {
          ...(existing ?? {
            id: canonicalId,
            kind: "subagent",
            nativeTaskId: agentId,
            label,
          }),
          label:
            existing?.label && existing.label !== "Subagent"
              ? existing.label
              : label,
          ...(detail ? { detail } : {}),
          // Preserve a prior failed state from `subagent.failed` if a later
          // `agent_idle` notification arrives.
          state: existing?.state === "failed" ? "failed" : notice.status,
          stateEvidence: "transcript",
          endedAt: existing?.endedAt ?? ts,
        });
        (state.subagentTaskIdByAgentId ??= new Map()).set(agentId, canonicalId);
      }
    }
    state.seq += 1;
    // Passive `agent_notice` (`opensTurn` omitted): deliberately skip
    // `CopilotTurns.owner`/`observe` so completion notifications remain
    // turn-neutral and never alter parent foreground turn ownership.
    return [
      {
        seq: state.seq,
        ts,
        type: "agent_notice",
        id,
        origin: notice.origin,
        ...(notice.taskId ? { taskId: notice.taskId } : {}),
        status: notice.status,
        ...(notice.label ? { label: notice.label } : {}),
        text: notice.text,
      },
    ];
  }

  const turns = (state.turns ??= new CopilotTurns());
  const step =
    typeof data.turnId === "number"
      ? String(data.turnId)
      : asString(data.turnId);
  const interactionId = asString(data.interactionId);
  const turnId = turns.owner(
    type,
    interactionId,
    step,
    type === "permission.completed"
      ? "permission:" + asString(data.requestId)
      : asString(data.toolCallId),
  );

  type UnifiedEventInput = UnifiedEvent extends infer E
    ? E extends UnifiedEvent
      ? Omit<E, "seq">
      : never
    : never;

  const out: UnifiedEvent[] = [];
  const push = (ev: UnifiedEventInput) => {
    state.seq += 1;
    const event = { ...ev, seq: state.seq } as UnifiedEvent;
    turns.observe(
      event,
      type,
      step,
      asString(record.timestamp),
      data.delivery !== "idle" && data.delivery !== undefined,
    );
    out.push(event);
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
      const selectedModel = asString(data.selectedModel);
      if (selectedModel) {
        state.model = selectedModel;
      }
      const effort = asString(data.reasoningEffort);
      if (effort) {
        state.effort = effort;
      }
      break;
    }

    case "session.model_change": {
      const nextModel = asString(data.newModel);
      if (nextModel) {
        state.model = nextModel;
      }
      const nextEffort = asString(data.reasoningEffort);
      if (nextEffort) {
        state.effort = nextEffort;
      }
      break;
    }

    case "session.resume": {
      const selectedModel = asString(data.selectedModel);
      if (selectedModel) {
        state.model = selectedModel;
      }
      const nextEffort = asString(data.reasoningEffort);
      if (nextEffort) {
        state.effort = nextEffort;
      }
      break;
    }

    case "user.message": {
      if (data.source === "memory" || data.agentMode === "memory") {
        break;
      }
      state.userTurnCount = (state.userTurnCount ?? 0) + 1;
      state.legacyUserTurnCount = (state.legacyUserTurnCount ?? 0) + 1;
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
      state.stepEnded = false;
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
          : data.phase === "final_answer"
            ? "final"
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
      const lowerToolName = toolName.toLowerCase();
      const args = asRecord(data.arguments);
      const mcpServerName = asString(data.mcpServerName);
      const toolTitle = asString(data.toolTitle);
      (state.toolNamesByCallId ??= new Map()).set(callId, lowerToolName);
      if (
        !mcpServerName &&
        COPILOT_SHELL_EXEC_TOOLS.has(lowerToolName) &&
        asString(args?.mode)?.toLowerCase() === "async"
      ) {
        (state.asyncShellCallIds ??= new Set()).add(callId);
        const label =
          truncateTaskSingleLine(
            asString(args?.description) ??
              asString(args?.command) ??
              asString(args?.cmd) ??
              toolTitle,
            160,
          ) ?? "Background command";
        const detail = truncateTaskSingleLine(
          asString(args?.command) ?? asString(args?.cmd),
          240,
        );
        (state.pendingTaskCalls ??= new Map()).set(callId, {
          kind: "shell",
          label,
          ...(detail && detail !== label ? { detail } : {}),
          startedAt: ts,
        });
      }
      if (!mcpServerName && readQuestions("copilot", toolName, args)) {
        state.questionId = callId;
        state.questionTurnId = turnId;
      }
      const kind = classifyCopilotToolKind(toolName, mcpServerName);
      if (kind === "subagent") {
        const label =
          truncateTaskSingleLine(
            asString(args?.name) ??
              asString(args?.description) ??
              asString(args?.agent_type) ??
              toolTitle,
            160,
          ) ?? "Subagent";
        const detail = truncateTaskSingleLine(
          asString(args?.description) ?? asString(args?.prompt),
          240,
        );
        (state.pendingTaskCalls ??= new Map()).set(callId, {
          kind: "subagent",
          label,
          ...(detail && detail !== label ? { detail } : {}),
          startedAt: ts,
        });
      }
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

    case "human_response.recorded": {
      const callId = asString(data.toolCallId);
      const recordedAnswers = callId
        ? copilotQuestionAnswers(data.response)
        : undefined;
      if (callId && recordedAnswers) {
        (state.questionAnswers ??= new Map()).set(callId, recordedAnswers);
      }
      break;
    }

    case "tool.execution_complete": {
      const callId = asString(data.toolCallId) ?? id;
      if (state.questionId === callId) {
        state.questionId = undefined;
        state.questionTurnId = undefined;
      }
      const recordedAnswers = state.questionAnswers?.get(callId);
      state.questionAnswers?.delete(callId);
      const lowerToolName = state.toolNamesByCallId?.get(callId);
      state.toolNamesByCallId?.delete(callId);
      const wasAsyncShell = state.asyncShellCallIds?.delete(callId) ?? false;
      const resultRec = asRecord(data.result);
      const shellRec = asRecord(data.shellExecution);
      const rawContent =
        typeof resultRec?.content === "string" ? resultRec.content : undefined;
      const errMessage = extractCopilotErrorMessage(data.error);
      const output = rawContent ?? errMessage ?? "";

      let exitCode: number | undefined;
      const isShellInspectTool =
        lowerToolName !== undefined &&
        COPILOT_SHELL_INSPECT_TOOLS.has(lowerToolName);
      if (typeof shellRec?.exitCode === "number" && !isShellInspectTool) {
        exitCode = shellRec.exitCode;
      } else if (
        rawContent &&
        !isShellInspectTool &&
        (lowerToolName === undefined ||
          COPILOT_SHELL_EXEC_TOOLS.has(lowerToolName))
      ) {
        // Only shell execution tools own `<shellId: N completed with exit code X>`;
        // inspection tools like `read_bash` quote another shell's status and must
        // not be misclassified as failed tool calls.
        const match = SHELL_EXIT_CODE_PATTERN.exec(rawContent);
        if (match) {
          exitCode = Number(match[2]);
        }
      }

      const isError =
        data.success === false || (exitCode !== undefined && exitCode !== 0);
      const backgrounded =
        wasAsyncShell && data.success !== false && exitCode === undefined;

      const pendingCall = state.pendingTaskCalls?.get(callId);
      state.pendingTaskCalls?.delete(callId);
      let taskRef: ToolTaskRef | undefined;
      if (backgrounded) {
        const rawShellId =
          extractCopilotShellIdFromResult(data, rawContent) ?? callId;
        const canonicalId = sanitizeTaskId("shell", rawShellId);
        const diskTasks = (state.diskTasks ??= new Map());
        const existing = diskTasks.get(canonicalId);
        const isRelaunch =
          Boolean(existing?.originCallId) && existing!.originCallId !== callId;
        diskTasks.set(canonicalId, {
          ...(existing && !isRelaunch
            ? existing
            : {
                id: canonicalId,
                kind: "shell",
                nativeTaskId: rawShellId,
                label: pendingCall?.label ?? `Shell ${rawShellId}`,
                ...(pendingCall?.detail ? { detail: pendingCall.detail } : {}),
                state: "unknown",
                stateEvidence: "transcript",
                startedAt: pendingCall?.startedAt ?? ts,
              }),
          originCallId: callId,
          label: pendingCall?.label ?? existing?.label ?? `Shell ${rawShellId}`,
          ...(pendingCall?.detail
            ? { detail: pendingCall.detail }
            : !isRelaunch && existing?.detail
              ? { detail: existing.detail }
              : {}),
        });
        taskRef = { taskId: canonicalId, kind: "shell" };
      } else if (pendingCall?.kind === "subagent") {
        const mappedTaskId = state.subagentTaskIdByCallId?.get(callId);
        if (mappedTaskId) {
          taskRef = {
            taskId: mappedTaskId,
            kind: "subagent",
            openTranscript: true,
          };
          const subTask = state.diskTasks?.get(mappedTaskId);
          const isStaleCall = Boolean(
            state.supersededSubagentCallIds?.has(callId) ||
            (subTask?.originCallId && subTask.originCallId !== callId),
          );
          if (subTask && !isStaleCall) {
            subTask.originCallId = callId;
            if (isError && subTask.state === "unknown") {
              subTask.state = "failed";
              subTask.endedAt = subTask.endedAt ?? ts;
            } else if (
              !isError &&
              subTask.state === "unknown" &&
              rawContent &&
              !rawContent.toLowerCase().includes("running in background")
            ) {
              // Synchronous subagent return whose `subagent.completed` wasn't logged.
              if (!subTask.resultSummary) {
                subTask.resultSummary = truncateTaskMultiline(
                  rawContent,
                  2_000,
                );
              }
            }
          }
        }
      }

      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "tool_result",
        callId,
        output,
        ...(recordedAnswers ? { questionAnswers: recordedAnswers } : {}),
        ...(backgrounded ? { backgrounded: true } : {}),
        ...(taskRef ? { task: taskRef } : {}),
        isError,
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      break;
    }

    case "permission.requested": {
      const reqId = asString(data.requestId) ?? id;
      state.pendingPermissionIds.add(reqId);
      const kind = asString(asRecord(data.permissionRequest)?.kind);
      (state.permissions ??= new Map()).set(reqId, {
        turnId,
        recorded: !!kind,
      });
      if (kind) {
        push({
          ts,
          turnId,
          type: "tool_call",
          callId: "permission:" + reqId,
          kind: "other",
          name: "permission.requested",
          summary:
            kind === "extension-permission-access" ? "Extension access" : kind,
          meta: { permission: true },
          status: "running",
        });
      }
      break;
    }

    case "permission.completed": {
      const reqId = asString(data.requestId);
      if (reqId) {
        state.pendingPermissionIds.delete(reqId);
        const permission = state.permissions?.get(reqId);
        state.permissions?.delete(reqId);
        if (permission?.recorded) {
          const result = asString(asRecord(data.result)?.kind);
          const decision =
            result === "approved"
              ? "accepted"
              : result === "denied-interactively-by-user" || result === "denied"
                ? "declined"
                : result === "cancelled"
                  ? "cancelled"
                  : undefined;
          push({
            ts,
            turnId,
            type: "tool_result",
            callId: "permission:" + reqId,
            output: result ?? "Completed",
            ...(decision
              ? {
                  approval: {
                    decision,
                    byPolicy: data.decisionSource === "host_policy",
                  },
                }
              : {}),
          });
        }
      }
      break;
    }

    case "session.fusion_completed":
    case "session.usage_checkpoint": {
      turns.retireEnded("checkpoint");
      break;
    }
    case "abort":
    case "assistant.turn_end":
    case "session.shutdown":
    case "session.error": {
      if (type === "session.shutdown") {
        state.pendingPermissionIds.clear();
        state.permissions?.clear();
        state.toolNamesByCallId?.clear();
        state.asyncShellCallIds?.clear();
        state.questionId = undefined;
        state.questionTurnId = undefined;
        state.questionAnswers?.clear();
        state.turnRunning = false;
        state.stepEnded = false;
        state.turns = undefined;
        push({ ts, type: "turn_status", status: "idle", sessionEnded: true });
        break;
      }
      state.stepEnded = true;
      if (type !== "assistant.turn_end") {
        // A late terminal can belong to an earlier, overlapping request.
        const unowned = !turnId && !turns.stillWorking();
        for (const requestId of state.pendingPermissionIds) {
          if (
            unowned ||
            (turnId && state.permissions?.get(requestId)?.turnId === turnId)
          ) {
            state.pendingPermissionIds.delete(requestId);
            state.permissions?.delete(requestId);
          }
        }
        if (unowned || (turnId && state.questionTurnId === turnId)) {
          if (state.questionId) {
            state.questionAnswers?.delete(state.questionId);
          }
          state.questionId = undefined;
          state.questionTurnId = undefined;
        }
      }
      if (type === "abort") {
        const aborted = turns.abort(turnId);
        if (
          aborted &&
          journal &&
          (interactionId || journal.acceptsAbort(aborted.opener))
        ) {
          journal.interrupt(
            aborted.opener,
            aborted.last,
            turnCompletion(
              "interrupted",
              aborted.started,
              Date.parse(asString(record.timestamp) ?? ""),
            ).durationMs,
          );
        }
        break;
      }
      const failed = type === "session.error";
      push({
        ts,
        ...(turnId ? { turnId } : {}),
        type: "turn_status",
        status: failed ? "error" : "idle",
        ...(failed
          ? {
              error:
                extractCopilotErrorMessage(data.error) ??
                asString(data.message),
            }
          : {}),
      });
      break;
    }

    default:
      // Skip accounting, model telemetry, instruction, and system prompt records.
      break;
  }

  // A log can start in the middle of an unowned step. Completing a tool
  // cannot end that step, but may release a step that has already ended.
  if (
    state.stepEnded &&
    (type === "assistant.turn_end" ||
      type === "abort" ||
      type === "session.error" ||
      type === "tool.execution_complete" ||
      type === "permission.completed")
  ) {
    state.turnRunning =
      !!state.questionId ||
      state.pendingPermissionIds.size > 0 ||
      turns.stillWorking();
    if (type === "session.error") {
      state.sawError = !state.turnRunning;
    }
  }
  return out;
}

/**
 * Isolated subagent event projector for Copilot CLI's shared `events.jsonl`.
 * Filters strictly to records belonging to `target` (never mutating parent
 * `CopilotTurns` or `activeTails`), dynamically binding `target.agentId` from
 * `subagent.started` when the caller opened a `sub-call-<toolCallId>` task.
 */
export function normalizeCopilotChildEventLine(
  rawLine: string,
  state: CopilotNormalizerState,
  target: CopilotChildTarget,
  journal?: TurnJournal,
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
  const recordAgentId = asString(record.agentId) ?? asString(data.agentId);
  const recordToolCallId = asString(data.toolCallId);
  const parentToolCallId = asString(data.parentToolCallId);

  if (
    type === "subagent.started" ||
    type === "subagent.configured" ||
    type === "subagent.completed" ||
    type === "subagent.failed"
  ) {
    const matchesTarget =
      (Boolean(target.agentId) && recordAgentId === target.agentId) ||
      (Boolean(target.originCallId) &&
        recordToolCallId === target.originCallId);
    if (!matchesTarget) {
      return [];
    }
    if (recordAgentId && !target.agentId) {
      target.agentId = recordAgentId;
    }
    if (recordToolCallId && !target.originCallId) {
      target.originCallId = recordToolCallId;
    }
    const ts = asString(record.timestamp) ?? new Date().toISOString();
    if (type === "subagent.started") {
      if (recordToolCallId) {
        if (target.completedCallIds?.has(recordToolCallId)) {
          // Ignore delayed start for an already-completed invocation so it
          // cannot revive an idle child or clobber a newer `activeCallId`.
          return [];
        }
        target.activeCallId = recordToolCallId;
      }
      state.turnRunning = true;
      state.seq += 1;
      return [{ seq: state.seq, ts, type: "turn_status", status: "running" }];
    }
    if (type === "subagent.completed" || type === "subagent.failed") {
      if (recordToolCallId) {
        if (target.activeCallId && target.activeCallId !== recordToolCallId) {
          // Reject stale delayed completion from an earlier invocation while a
          // newer invocation (`target.activeCallId`) is still running.
          return [];
        }
        if (target.completedCallIds?.has(recordToolCallId)) {
          return [];
        }
        (target.completedCallIds ??= new Set()).add(recordToolCallId);
        if (target.activeCallId === recordToolCallId) {
          target.activeCallId = undefined;
        }
      } else {
        target.activeCallId = undefined;
      }
      state.turnRunning = false;
      state.seq += 1;
      const failed = type === "subagent.failed";
      const errText = failed
        ? (extractCopilotErrorMessage(data.error) ?? asString(data.reason))
        : undefined;
      return [
        {
          seq: state.seq,
          ts,
          type: "turn_status",
          status: failed ? "error" : "idle",
          ...(errText ? { error: errText } : {}),
        },
      ];
    }
    return [];
  }

  const belongsToChild =
    (Boolean(target.agentId) && recordAgentId === target.agentId) ||
    (!recordAgentId &&
      Boolean(target.originCallId) &&
      parentToolCallId === target.originCallId);
  if (!belongsToChild) {
    return [];
  }

  // Strip subagent wrapper markers on a shallow clone so the shared line
  // normalizer projects the child's own messages, tools, permissions, and turns
  // cleanly into its isolated `CopilotNormalizerState`.
  const childData: Record<string, unknown> = { ...data };
  if (
    typeof childData.source === "string" &&
    childData.source.startsWith("agent-")
  ) {
    delete childData.source;
  }
  delete childData.parentToolCallId;
  const childRecord: Record<string, unknown> = { ...record, data: childData };
  delete childRecord.agentId;
  return normalizeCopilotEventLine(JSON.stringify(childRecord), state, journal);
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
  private readonly customIsPidAliveProvided: boolean;
  private readonly execLockProbeFn: (
    command: string,
    args: string[],
    options: { timeout: number; maxBuffer: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly deleteGeneration = new Map<string, number>();
  private readonly createTransportFn?: (
    nativeId: string,
    cwd: string,
  ) => AcpTransport;
  private readonly permissionCorrelationDelayMs: number;
  private readonly permissionCorrelationRetries: number;
  private readonly tailerOptions?: JsonlTailerOptions;
  private readonly loggedSnapshotErrors = new Set<string>();
  private readonly managed: AcpManagedSessionController;

  private readonly activeTails = new Map<string, CopilotSessionTail>();
  private readonly pendingTails = new Map<
    string,
    Promise<CopilotSessionTail | undefined>
  >();
  private readonly viewedNativeIds = new Set<string>();
  private readonly lastEmittedState = new Map<string, string>();
  /** Tracks sessions currently emitted as visible to `onSessionCb`, independent of `lastEmittedState` forced-reemit clears. */
  private readonly emittedVisibleSessions = new Set<string>();
  /** Newly-created fileless session metadata retained until canonical disk records land. */
  private readonly createdSessions = new Map<
    string,
    { cwd: string; title: string; createdAt: string; config?: SessionConfig }
  >();
  /** Provisional metadata staged during `afterCreate` and promoted ONLY once `startPrompt` succeeds. */
  private readonly stagedCreatedSessions = new Map<
    string,
    { cwd: string; title: string; createdAt: string; config?: SessionConfig }
  >();
  /** Driver-owned terminal runtime error messages surviving ACP runtime close. */
  private readonly lastErrorBySession = new Map<string, string>();
  /** Extra AM-owned PIDs discovered via Windows `.cmd` wrapper lock window. */
  private readonly extraOwnedPidsBySession = new Map<string, Set<number>>();
  private readonly renameChains = new Map<string, Promise<unknown>>();
  private readonly configChains = new Map<string, Promise<unknown>>();
  private readonly activeConfigUpdates = new Map<
    string,
    Set<Promise<unknown>>
  >();
  private readonly sendAdmissions = new Map<string, number>();
  /** Short-lived ACP clients created for read-only config-options probing, tracked for `dispose()`. */
  private readonly probeClients = new Set<AcpClient>();
  private configProbeInFlight?: Promise<CopilotSharedCatalog | undefined>;
  private configProbeFailedAt = 0;
  /** Per-session config overrides queued for `session/set_config_option` upon load or applied immediately on live runtimes. */
  private readonly pendingConfigOverrides = new Map<string, SessionConfig>();
  /** Pending overrides verified in `beforePrompt` and consumed strictly in `onPromptDispatched` after `startPrompt` writes the frame. */
  private readonly pendingDispatchConsume = new Map<
    string,
    { applied: SessionConfig; clearStaleEffort: boolean }
  >();
  /** Permission mode already confirmed on the live runtime (via `afterLoad` or idle PATCH) that must fail closed if a trailing `session/update` reverts it before `startPrompt`. */
  private readonly confirmedLivePermission = new Map<string, string>();
  /** Config fields replayed during `afterLoad` and consumed from `pendingConfigOverrides` so `beforePrompt` does not repeat RPCs, retained until `onPromptDispatched` so a pre-dispatch close restores them for retry. */
  private readonly unconfirmedReplayConfig = new Map<string, SessionConfig>();
  /** Turn-count-gated restrictive idle permissionMode (`"off"`) preserved across ordinary idle release when no external turn ran. */
  private readonly idleConfigs = new IdleSessionConfigs();
  /** Latest ACP configOptions state observed per live session. */
  private readonly acpConfigBySession = new Map<
    string,
    ParsedAcpSessionConfigState
  >();
  /** Shared option lists discovered from ACP (never leaks per-session `current` into other sessions). */
  private latestAcpCatalog?: CopilotSharedCatalog;
  /** Per-managed-runtime background task tracker (active ONLY while an ACP child is open). */
  private readonly backgroundTrackers = new Map<
    string,
    CopilotBackgroundRuntimeState
  >();
  private readonly taskProjection = new SessionTaskProjectionStore();
  /** Per-session coalesced `session_upsert` timers and last emitted activity summaries (covers both managed runtime and disk-only `unknown` transitions). */
  private readonly activityEmitTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastEmittedActivityBySession = new Map<
    string,
    SessionActivitySummary | undefined
  >();
  /** Isolated on-demand child subagent projectors over parent `events.jsonl` (polled only while subscribed, never in `activeTails`). */
  private readonly childTaskTails = new Map<string, CopilotChildTaskTail>();
  private disposed = false;

  private cliAvailableCache?: { value: boolean; checkedAt: number };
  private watching = false;
  private watchingSince = 0;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
  private dirWatcher?: fs.FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private rescanInFlight?: Promise<void>;

  private readonly connector?: CopilotConnector;
  constructor(options: CopilotDriverOptions = {}) {
    this.connector = options.connector;
    if (this.connector) {
      this.connector.onChange = (id) => {
        if (!this.managed.hasRuntime(id)) {
          void this.emitSessionUpdate(id).catch(() => {});
        }
      };
    }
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
    this.customIsPidAliveProvided = Boolean(options.isPidAlive);
    this.execLockProbeFn =
      options.execLockProbe ??
      ((command, args, opts) => execFileAsync(command, args, opts));
    this.createTransportFn = options.createTransport;
    this.permissionCorrelationDelayMs =
      options.permissionCorrelationDelayMs ??
      COPILOT_PERMISSION_CORRELATION_DELAY_MS;
    this.permissionCorrelationRetries =
      options.permissionCorrelationRetries ??
      COPILOT_PERMISSION_CORRELATION_RETRIES;
    this.tailerOptions = options.tailerOptions;

    this.managed = new AcpManagedSessionController({
      agentId: "copilot",
      displayName: "GitHub Copilot",
      busyLockReason: BUSY_LOCK_REASON,
      readForm: readCopilotForm,
      idleTimeoutMs: options.idleTimeoutMs,
      platform: this.platform,
      createClient: (nativeId, cwd, callbacks) =>
        this.createAcpClient(nativeId, cwd, callbacks),
      createClientForNew: (cwd, callbacks) =>
        this.createAcpClient("__new__", cwd, callbacks),
      assertNotExternallyLocked: async (nativeId) => {
        const lock = await this.inspectExternalLock(nativeId);
        if (lock.busy) {
          this.clearElevatedPendingOnExternalLock(nativeId);
          this.emitSessionUpdateSafely("externalLock", nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }
      },
      beforeSpawn: async (nativeId, launchCwd) => {
        const workspaceMeta = await this.readWorkspaceMeta(nativeId);
        let tail: CopilotSessionTail | undefined;
        if (workspaceMeta.forkedFrom || workspaceMeta.forkSafeMode) {
          tail = await this.requireVerifiedForkTail(nativeId);
        } else {
          tail = await this.ensureTail(nativeId);
          if (tail) {
            await this.pollTail(tail, false);
          }
        }
        const isPreTurnFork = this.isPreTurnForkWorkspace(workspaceMeta, tail);
        let verifiedCwd: string | undefined;
        if (isPreTurnFork) {
          const parsedIdentity =
            workspaceMeta.cwd &&
            workspaceMeta.forkCwdDev &&
            workspaceMeta.forkCwdIno
              ? parseSerializedCwdIdentity(
                  {
                    canonicalPath: workspaceMeta.cwd,
                    dev: workspaceMeta.forkCwdDev,
                    ino: workspaceMeta.forkCwdIno,
                  },
                  workspaceMeta.cwd,
                )
              : undefined;
          if (!parsedIdentity) {
            throw new AgentControlError(
              "workspace_forbidden",
              "Copilot fork metadata is missing a valid authorized workspace identity",
            );
          }
          const verified = await verifyAuthorizedDirectoryIdentity(
            launchCwd,
            parsedIdentity,
            { platform: this.platform },
          );
          verifiedCwd = verified.canonicalPath;
        }
        const existing = await this.readLockEntries(nativeId);
        return {
          preExistingPids: new Set(existing.map((e) => e.pid)),
          workspaceMeta,
          isPreTurnFork,
          requiresVerifiedCwd: isPreTurnFork,
          verifiedCwd,
        };
      },
      afterLoad: async (nativeId, info) => {
        // Apply notifications received BEFORE `session/load` reply first, then
        // apply `loadResult`, then replay notifications received AFTER the reply
        // so wire receive order is strictly preserved.
        for (const update of info.preReplyUpdates) {
          this.applyCopilotConfigUpdate(nativeId, update, false);
        }

        const parsed = parseAcpLoadConfigState(info.loadResult, {
          permissionConfigId: "allow_all",
          markDangerousValues: COPILOT_DANGEROUS_PERMISSION_VALUES,
        });
        this.applyParsedCopilotConfigState(nativeId, parsed, false);

        for (const update of info.postReplyUpdates) {
          this.applyCopilotConfigUpdate(nativeId, update, false);
        }

        const preCtx = asRecord(info.preSpawnContext);
        const workspaceMeta = preCtx?.workspaceMeta as
          CopilotWorkspaceMeta | undefined;
        const isPreTurnFork = preCtx?.isPreTurnFork === true;

        // Capture the Windows `.cmd` wrapper's single live lock PID BEFORE
        // checking external ownership. If multiple live candidate PIDs appeared
        // in the startup window, ownership is ambiguous (e.g. wrapper child +
        // external terminal) — do NOT exempt either so the ownership check fails
        // closed as `session_busy`.
        if (info.usesWindowsCmdWrapper) {
          const preExisting =
            preCtx?.preExistingPids instanceof Set
              ? (preCtx.preExistingPids as Set<number>)
              : new Set<number>();
          const ownedPids = this.managed.getOwnedPids();
          const entries = await this.readLockEntries(nativeId);
          const minTs = info.spawnStartedAtMs - WRAPPER_PID_WINDOW_MS;
          const maxTs = info.loadResolvedAtMs + WRAPPER_PID_WINDOW_MS;
          const candidates = entries.filter(
            (entry) =>
              !preExisting.has(entry.pid) &&
              !ownedPids.has(entry.pid) &&
              entry.mtimeMs >= minTs &&
              entry.mtimeMs <= maxTs &&
              this.isPidAliveFn(entry.pid),
          );
          if (candidates.length === 1) {
            let set = this.extraOwnedPidsBySession.get(nativeId);
            if (!set) {
              set = new Set();
              this.extraOwnedPidsBySession.set(nativeId, set);
            }
            set.add(candidates[0].pid);
          }
        }

        // Verify external ownership BEFORE replaying config or writing fork
        // downgrade markers so an external CLI that took ownership during
        // `session/load` never mutates fork metadata or drops queued selections.
        const postLoadLock = await this.inspectExternalLock(nativeId);
        if (postLoadLock.busy) {
          this.clearElevatedPendingOnExternalLock(nativeId);
          this.emitSessionUpdateSafely("afterLoad", nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }

        const queued = this.pendingConfigOverrides.get(nativeId);
        const restored = this.idleConfigs.get(
          nativeId,
          this.getCopilotIdleRevision(nativeId),
        );
        const pending = applySessionSelection(restored, queued);
        const forkEffectiveBaseline = isPreTurnFork
          ? (workspaceMeta?.forkExplicitMode ??
            workspaceMeta?.forkSafeMode ??
            "off")
          : undefined;
        const requiredForkPermissionMode = isPreTurnFork
          ? (pending?.permissionMode ?? forkEffectiveBaseline ?? "off")
          : pending?.permissionMode;

        const patchToApply: UpdateSessionConfigInput = {
          ...(pending?.model !== undefined ? { model: pending.model } : {}),
          ...(pending?.effort !== undefined ? { effort: pending.effort } : {}),
          ...(requiredForkPermissionMode !== undefined
            ? { permissionMode: requiredForkPermissionMode }
            : {}),
        };

        const replayApplied: SessionConfig = {};
        if (
          patchToApply.model !== undefined ||
          patchToApply.effort !== undefined ||
          patchToApply.permissionMode !== undefined
        ) {
          const failureState: { failedField?: keyof SessionConfig } = {};
          try {
            await this.applyCopilotAcpConfigPatch(
              nativeId,
              info.client,
              patchToApply,
              replayApplied,
              failureState,
            );
          } catch (error) {
            logger.warn(
              `[copilot] Failed to replay queued session config on load for ${nativeId}:`,
              error,
            );
            this.acpConfigBySession.delete(nativeId);
            // The failed child is discarded, so keep already-applied and
            // unattempted fields (especially restrictive `permissionMode: "off"`
            // downgrades) pending for retry while dropping only the failing field.
            if (
              queued &&
              this.pendingConfigOverrides.get(nativeId) === queued &&
              failureState.failedField &&
              queued[failureState.failedField] !== undefined
            ) {
              this.consumePendingOverrides(nativeId, {
                [failureState.failedField]: queued[failureState.failedField],
              });
            }
            await this.pollSessionTail(nativeId, true).catch(() => undefined);
            this.lastEmittedState.delete(nativeId);
            this.emitSessionUpdateSafely("afterLoad", nativeId);
            if (error instanceof AgentControlError) {
              throw error;
            }
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Failed to apply queued Copilot configuration: ${error.message}`
                : "Failed to apply queued Copilot configuration",
            );
          }
        }

        // Fail-closed wire-order verification before downgrade fork persistence
        // and prompt dispatch when a fork permission guard or explicit pending
        // permissionMode is required.
        if (requiredForkPermissionMode !== undefined) {
          let effectivePerm =
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
          if (effectivePerm !== requiredForkPermissionMode) {
            try {
              await this.applyCopilotAcpConfigPatch(nativeId, info.client, {
                permissionMode: requiredForkPermissionMode,
              });
            } catch (error) {
              throw new AgentControlError(
                "unsupported",
                error instanceof Error
                  ? `Copilot rejected permission mode "${requiredForkPermissionMode}": ${error.message}`
                  : `Copilot rejected permission mode "${requiredForkPermissionMode}"`,
              );
            }
            effectivePerm =
              this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
            if (effectivePerm !== requiredForkPermissionMode) {
              throw new AgentControlError(
                "unsupported",
                `Copilot failed to confirm permission mode "${requiredForkPermissionMode}" (effective: ${effectivePerm ?? "unknown"})`,
              );
            }
          }
        }

        // At send time, persist ONLY strict permission downgrades to
        // `workspace.yaml` (never send-time upgrades, so a failed/aborted send
        // safely falls back to the narrower disk baseline without rollback).
        if (isPreTurnFork && requiredForkPermissionMode !== undefined) {
          const preCommitLock = await this.inspectExternalLock(nativeId);
          if (preCommitLock.busy) {
            this.clearElevatedPendingOnExternalLock(nativeId);
            this.emitSessionUpdateSafely("afterLoad", nativeId);
            throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
          }
          try {
            await this.persistPreTurnForkModeIfNeeded(
              nativeId,
              requiredForkPermissionMode,
              { downgradesOnly: true },
            );
          } catch (persistErr) {
            logger.warn(
              `[copilot] Failed to persist fork explicit mode on load for ${nativeId}:`,
              persistErr,
            );
            this.acpConfigBySession.delete(nativeId);
            await this.pollSessionTail(nativeId, true).catch(() => undefined);
            this.lastEmittedState.delete(nativeId);
            this.emitSessionUpdateSafely("afterLoad", nativeId);
            if (persistErr instanceof AgentControlError) {
              throw persistErr;
            }
            throw new AgentControlError(
              "unsupported",
              persistErr instanceof Error
                ? `Failed to apply queued Copilot configuration: ${persistErr.message}`
                : "Failed to apply queued Copilot configuration",
            );
          }
        }

        // Re-verify effective permission mode synchronously after any
        // post-RPC awaits so a trailing `session/update` revert aborts before
        // `pendingConfigOverrides` is consumed.
        if (requiredForkPermissionMode !== undefined) {
          const postAwaitPerm =
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
          if (postAwaitPerm !== requiredForkPermissionMode) {
            throw new AgentControlError(
              "unsupported",
              `Copilot permission mode reverted to "${postAwaitPerm ?? "unknown"}" before prompt dispatch (expected "${requiredForkPermissionMode}")`,
            );
          }
          this.confirmedLivePermission.set(
            nativeId,
            requiredForkPermissionMode,
          );
        }
        // Consume fields already applied during `afterLoad` so `beforePrompt`
        // does not repeat acknowledged RPCs on the same child, while retaining
        // them in `unconfirmedReplayConfig` (and `confirmedLivePermission`)
        // until `onPromptDispatched` so a pre-dispatch close restores them.
        if (queued && this.pendingConfigOverrides.get(nativeId) === queued) {
          if (Object.keys(replayApplied).length > 0) {
            this.unconfirmedReplayConfig.set(nativeId, { ...replayApplied });
            this.consumePendingOverrides(nativeId, replayApplied, {
              clearStaleEffort:
                replayApplied.model !== undefined &&
                queued.effort === undefined,
            });
          }
        }
        await this.initBackgroundRuntimeTracker(nativeId, false);
      },
      afterCreate: async (nativeId, info) => {
        // Apply notifications received BEFORE `session/new` reply first, then
        // apply `newResult`, then replay notifications received AFTER the reply
        // so wire receive order is strictly preserved.
        for (const update of info.preReplyUpdates) {
          this.applyCopilotConfigUpdate(nativeId, update, false);
        }

        const parsed = parseAcpLoadConfigState(info.newResult, {
          permissionConfigId: "allow_all",
          markDangerousValues: COPILOT_DANGEROUS_PERMISSION_VALUES,
        });
        this.applyParsedCopilotConfigState(nativeId, parsed, false);

        for (const update of info.postReplyUpdates) {
          this.applyCopilotConfigUpdate(nativeId, update, false);
        }

        const targetPermission = info.requestedConfig?.permissionMode ?? "off";
        // Apply model first so effort options/current reflect the selected model.
        const currentAfterInit = this.acpConfigBySession.get(nativeId)?.current;
        if (
          info.requestedConfig?.model &&
          currentAfterInit?.model !== info.requestedConfig.model
        ) {
          try {
            await this.applyCopilotAcpConfigPatch(nativeId, info.client, {
              model: info.requestedConfig.model,
            });
          } catch (error) {
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Failed to apply Copilot model configuration: ${error.message}`
                : "Failed to apply Copilot model configuration",
            );
          }
        }

        const stateAfterModel = this.acpConfigBySession.get(nativeId);
        const currentAfterModel = stateAfterModel?.current;
        const remainingPatch: UpdateSessionConfigInput = {};
        if (
          info.requestedConfig?.effort &&
          currentAfterModel?.effort !== info.requestedConfig.effort &&
          (stateAfterModel === undefined ||
            stateAfterModel.efforts.length === 0 ||
            stateAfterModel.efforts.some(
              (e) => e.value === info.requestedConfig?.effort,
            ))
        ) {
          remainingPatch.effort = info.requestedConfig.effort;
        }
        if (currentAfterModel?.permissionMode !== targetPermission) {
          remainingPatch.permissionMode = targetPermission;
        }

        if (
          remainingPatch.effort !== undefined ||
          remainingPatch.permissionMode !== undefined
        ) {
          try {
            await this.applyCopilotAcpConfigPatch(
              nativeId,
              info.client,
              remainingPatch,
            );
          } catch (error) {
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Failed to apply Copilot session configuration: ${error.message}`
                : "Failed to apply Copilot session configuration",
            );
          }
        }

        // Capture the Windows .cmd wrapper's single live lock PID BEFORE
        // verifying external ownership and final permission mode (skip if
        // multiple live PIDs appeared ambiguously so ownership check fails
        // closed with `session_busy`).
        if (info.usesWindowsCmdWrapper) {
          const ownedPids = this.managed.getOwnedPids();
          const entries = await this.readLockEntries(nativeId);
          const minTs = info.spawnStartedAtMs - WRAPPER_PID_WINDOW_MS;
          const maxTs = info.createResolvedAtMs + WRAPPER_PID_WINDOW_MS;
          const candidates = entries.filter(
            (entry) =>
              !ownedPids.has(entry.pid) &&
              entry.mtimeMs >= minTs &&
              entry.mtimeMs <= maxTs &&
              this.isPidAliveFn(entry.pid),
          );
          if (candidates.length === 1) {
            let set = this.extraOwnedPidsBySession.get(nativeId);
            if (!set) {
              set = new Set();
              this.extraOwnedPidsBySession.set(nativeId, set);
            }
            set.add(candidates[0].pid);
          }
        }

        // Verify effective permission mode BEFORE final external-ownership
        // check, then re-verify effective permission mode synchronously right
        // before `startPrompt` dispatch (fail closed on missing/reverted mode).
        let effectivePerm =
          this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
        if (effectivePerm !== targetPermission) {
          try {
            await this.applyCopilotAcpConfigPatch(nativeId, info.client, {
              permissionMode: targetPermission,
            });
          } catch (error) {
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Copilot rejected permission mode "${targetPermission}": ${error.message}`
                : `Copilot rejected permission mode "${targetPermission}"`,
            );
          }
          effectivePerm =
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
          if (effectivePerm !== targetPermission) {
            throw new AgentControlError(
              "unsupported",
              `Copilot failed to confirm permission mode "${targetPermission}" (effective: ${effectivePerm ?? "unknown"})`,
            );
          }
        }

        // Verify external ownership after wrapper PID classification and any
        // permission-confirmation RPC, immediately before final synchronous
        // permission check and Turn 1 dispatch, so ambiguous Windows lock PIDs
        // or a concurrent external writer fail closed.
        const postCreateLock = await this.inspectExternalLock(nativeId);
        if (postCreateLock.busy) {
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }

        const finalCreatePerm =
          this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
        if (finalCreatePerm !== targetPermission) {
          throw new AgentControlError(
            "unsupported",
            `Copilot permission mode reverted to "${finalCreatePerm ?? "unknown"}" before prompt dispatch (expected "${targetPermission}")`,
          );
        }

        const effectiveConfig = mergeConfigValues(
          {
            ...(info.requestedConfig?.model
              ? { model: info.requestedConfig.model }
              : {}),
            ...(info.requestedConfig?.effort
              ? { effort: info.requestedConfig.effort }
              : {}),
            permissionMode: targetPermission,
          },
          this.acpConfigBySession.get(nativeId)?.current,
        );
        this.lastErrorBySession.delete(nativeId);
        this.stagedCreatedSessions.set(nativeId, {
          cwd: info.cwd,
          title:
            truncateTitle(info.text) ||
            `Copilot session ${nativeId.slice(0, 8)}`,
          createdAt: new Date().toISOString(),
          ...(effectiveConfig ? { config: effectiveConfig } : {}),
        });
        await this.initBackgroundRuntimeTracker(nativeId, true);
      },
      onCreateCommitted: (nativeId) => {
        const staged = this.stagedCreatedSessions.get(nativeId);
        if (staged) {
          this.stagedCreatedSessions.delete(nativeId);
          this.createdSessions.set(nativeId, staged);
        }
      },
      onConfigUpdate: (nativeId, update) => {
        this.applyCopilotConfigUpdate(nativeId, update, true);
      },
      beginTurn: createTurnStarter(
        this.activeTails,
        (nativeId) => this.getTurnJournal(nativeId),
        this.newJournal,
      ),
      beforePrompt: async (nativeId, client) => {
        this.pendingDispatchConsume.delete(nativeId);
        const pending = this.pendingConfigOverrides.get(nativeId);
        const idlePerm = this.idleConfigs.get(
          nativeId,
          this.getCopilotIdleRevision(nativeId),
        )?.permissionMode;
        const workspaceMeta = await this.readWorkspaceMeta(nativeId);
        let tail = this.activeTails.get(nativeId);
        if (workspaceMeta.forkedFrom || workspaceMeta.forkSafeMode) {
          tail = await this.requireVerifiedForkTail(nativeId);
        }
        const isPreTurnFork = this.isPreTurnForkWorkspace(workspaceMeta, tail);
        const forkRequiredPerm = isPreTurnFork
          ? (workspaceMeta.forkExplicitMode ??
            workspaceMeta.forkSafeMode ??
            "off")
          : undefined;
        const confirmedPerm = this.confirmedLivePermission.get(nativeId);
        const preRequestPerm =
          confirmedPerm ??
          this.acpConfigBySession.get(nativeId)?.current?.permissionMode ??
          idlePerm;
        const expectedPerm =
          pending?.permissionMode ??
          confirmedPerm ??
          idlePerm ??
          forkRequiredPerm;

        const applied: SessionConfig = {};
        const failureState: { failedField?: keyof SessionConfig } = {};
        let preserveAllPending = false;
        let skipConsumePerm = false;
        let abortedForExternalLock = false;
        try {
          if (pending) {
            const liveCurrent = this.acpConfigBySession.get(nativeId)?.current;
            const diffPatch: UpdateSessionConfigInput = {};
            if (
              pending.model !== undefined &&
              liveCurrent?.model !== pending.model
            ) {
              diffPatch.model = pending.model;
            }
            if (
              pending.effort !== undefined &&
              (diffPatch.model !== undefined ||
                liveCurrent?.effort !== pending.effort)
            ) {
              diffPatch.effort = pending.effort;
            }
            if (
              pending.permissionMode !== undefined &&
              pending.permissionMode !== confirmedPerm &&
              liveCurrent?.permissionMode !== pending.permissionMode
            ) {
              diffPatch.permissionMode = pending.permissionMode;
            }
            if (
              diffPatch.model !== undefined ||
              diffPatch.effort !== undefined ||
              diffPatch.permissionMode !== undefined
            ) {
              await this.applyCopilotAcpConfigPatch(
                nativeId,
                client,
                diffPatch,
                applied,
                failureState,
              );
              await this.pollSessionTail(nativeId, true).catch(() => undefined);
            }
            // At send time, persist ONLY strict permission downgrades on
            // pre-turn forks (never upgrades, avoiding rollback complexity).
            if (isPreTurnFork && pending.permissionMode !== undefined) {
              try {
                await this.persistPreTurnForkModeIfNeeded(
                  nativeId,
                  pending.permissionMode,
                  { downgradesOnly: true },
                );
              } catch (persistErr) {
                preserveAllPending = true;
                client.close();
                throw persistErr;
              }
            }
          }

          // End `beforePrompt` with one external-lock probe, followed by one
          // synchronous check that the effective permission mode still matches.
          const finalLock = await this.inspectExternalLock(nativeId);
          if (finalLock.busy) {
            preserveAllPending = true;
            abortedForExternalLock = true;
            this.clearElevatedPendingOnExternalLock(nativeId);
            throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
          }

          if (expectedPerm !== undefined) {
            const finalPerm =
              this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
            if (finalPerm !== expectedPerm) {
              skipConsumePerm = true;
              this.confirmedLivePermission.delete(nativeId);
              if (pending?.permissionMode === undefined) {
                const nextPending = applySessionSelection(
                  this.pendingConfigOverrides.get(nativeId),
                  { permissionMode: expectedPerm },
                );
                if (nextPending) {
                  this.pendingConfigOverrides.set(nativeId, nextPending);
                }
              }
              throw new AgentControlError(
                "unsupported",
                `Copilot permission mode reverted to "${finalPerm ?? "unknown"}" before prompt dispatch (expected "${expectedPerm}")`,
              );
            }
          }

          if (pending) {
            this.pendingDispatchConsume.set(nativeId, {
              applied: { ...pending },
              clearStaleEffort:
                pending.model !== undefined && pending.effort === undefined,
            });
          }
        } catch (error) {
          logger.warn(
            `[copilot] Failed to apply deferred session config before prompt for ${nativeId}:`,
            error,
          );
          // If a `permissionMode` RPC timed out (ambiguous outcome: the child
          // may already have switched to a broader mode), close the child so a
          // subsequent retry reloads with a clean explicit baseline.
          const ambiguousPermTimeout =
            failureState.failedField === "permissionMode" &&
            error instanceof AcpRpcError &&
            error.timedOut === true;
          // If the child closed partway through `beforePrompt` (including on a
          // timed-out `permissionMode` RPC), preserve acknowledged fields in
          // `pendingConfigOverrides` so a retry reloads with the full selection.
          const runtimeClosed =
            client.isClosed || !this.managed.hasRuntime(nativeId);
          if (ambiguousPermTimeout || runtimeClosed) {
            delete applied.model;
            delete applied.effort;
            delete applied.permissionMode;
            if (ambiguousPermTimeout) {
              if (preRequestPerm === "off") {
                // Preserve the last confirmed Manual (`"off"`) mode across the
                // replacement `session/load` in case the server defaults broader
                // (e.g. `"on"`), since `client.close()` bypasses `prepareIdleRelease`.
                this.confirmedLivePermission.set(nativeId, "off");
              }
              client.close();
            }
            if (
              runtimeClosed &&
              !ambiguousPermTimeout &&
              !(error instanceof AgentControlError) &&
              !(error instanceof AcpRpcError && typeof error.code === "number")
            ) {
              failureState.failedField = undefined;
            }
          }
          if (pending && !preserveAllPending) {
            const toConsume: SessionConfig = { ...applied };
            if (skipConsumePerm) {
              delete toConsume.permissionMode;
            }
            if (
              failureState.failedField &&
              pending[failureState.failedField] !== undefined
            ) {
              toConsume[failureState.failedField] =
                pending[failureState.failedField];
            }
            if (Object.keys(toConsume).length > 0) {
              this.consumePendingOverrides(nativeId, toConsume, {
                clearStaleEffort:
                  applied.model !== undefined && pending.effort === undefined,
              });
            }
          }
          if (
            ambiguousPermTimeout &&
            preRequestPerm === "off" &&
            this.pendingConfigOverrides.get(nativeId)?.permissionMode ===
              undefined
          ) {
            const restored = applySessionSelection(
              this.pendingConfigOverrides.get(nativeId),
              { permissionMode: "off" },
            );
            if (restored) {
              this.pendingConfigOverrides.set(nativeId, restored);
            }
          }
          if (!abortedForExternalLock) {
            await this.pollSessionTail(nativeId, true).catch(() => undefined);
          }
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("beforePrompt", nativeId);
          if (error instanceof AgentControlError) {
            throw error;
          }
          throw new AgentControlError(
            "unsupported",
            error instanceof Error
              ? `Failed to apply deferred Copilot configuration: ${error.message}`
              : "Failed to apply deferred Copilot configuration",
          );
        }
      },
      onTurnStart: (nativeId) => {
        this.lastErrorBySession.delete(nativeId);
      },
      onPromptDispatched: (nativeId) => {
        const toConsume = this.pendingDispatchConsume.get(nativeId);
        this.pendingDispatchConsume.delete(nativeId);
        this.confirmedLivePermission.delete(nativeId);
        this.unconfirmedReplayConfig.delete(nativeId);
        if (toConsume) {
          this.consumePendingOverrides(nativeId, toConsume.applied, {
            clearStaleEffort: toConsume.clearStaleEffort,
          });
        }
        this.idleConfigs.forget(nativeId);
      },
      prepareIdleRelease: (nativeId) => {
        const revision = this.getCopilotIdleRevision(nativeId);
        return () => {
          const savedIdlePerm = this.idleConfigs.get(
            nativeId,
            revision,
          )?.permissionMode;
          const outstandingPerm =
            this.pendingConfigOverrides.get(nativeId)?.permissionMode ??
            this.confirmedLivePermission.get(nativeId) ??
            (savedIdlePerm === "off"
              ? "off"
              : this.acpConfigBySession.get(nativeId)?.current?.permissionMode);
          if (outstandingPerm === "off") {
            this.idleConfigs.remember(nativeId, revision, {
              permissionMode: "off",
            });
          } else {
            this.idleConfigs.forget(nativeId);
          }
        };
      },
      onPromptError: async (nativeId, errorMessage) => {
        const hasDisk = await this.hasDisplayableDiskSession(nativeId);
        if (!hasDisk) {
          return { fileless: true };
        }
        this.lastErrorBySession.set(nativeId, errorMessage);
        return { fileless: false };
      },
      onRuntimeClosed: async (nativeId, _pid, terminalError, closeOpts) => {
        this.clearBackgroundRuntimeTracker(nativeId);
        this.publishTaskSnapshot(nativeId);
        const confirmedPerm = this.confirmedLivePermission.get(nativeId);
        this.confirmedLivePermission.delete(nativeId);
        const replayed = this.unconfirmedReplayConfig.get(nativeId);
        this.unconfirmedReplayConfig.delete(nativeId);
        this.extraOwnedPidsBySession.delete(nativeId);
        this.acpConfigBySession.delete(nativeId);
        this.pendingDispatchConsume.delete(nativeId);
        if (closeOpts?.externalLock) {
          if (replayed) {
            const restored = applySessionSelection(
              replayed,
              this.pendingConfigOverrides.get(nativeId),
            );
            if (restored) {
              this.pendingConfigOverrides.set(nativeId, restored);
            }
          }
          this.clearElevatedPendingOnExternalLock(nativeId);
        } else if (!closeOpts?.idleRelease) {
          // Unexpected close before `onPromptDispatched` must re-queue both
          // cold-replayed config (`model`/`effort`/`permissionMode`) and any
          // confirmed idle-PATCH `permissionMode` for the replacement child,
          // with any newer `pendingConfigOverrides` winning over older replay.
          const restoreBase = applySessionSelection(
            replayed,
            confirmedPerm !== undefined
              ? { permissionMode: confirmedPerm }
              : undefined,
          );
          if (restoreBase) {
            const restored = applySessionSelection(
              restoreBase,
              this.pendingConfigOverrides.get(nativeId),
            );
            if (restored) {
              this.pendingConfigOverrides.set(nativeId, restored);
            }
          }
        }
        await this.handlePostRuntimeClose(
          nativeId,
          terminalError,
          Boolean(closeOpts?.silent),
          Boolean(closeOpts?.preserveFileless),
        );
      },
      isSendAdmitted: (nativeId) =>
        (this.sendAdmissions.get(nativeId) ?? 0) > 0,
      onVendorNotification: (nativeId, method, params) => {
        this.handleCopilotVendorNotification(nativeId, method, params);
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
          eventType === "assistant.turn_end" ||
          eventType === "session.background_tasks_changed" ||
          eventType === "subagent.started" ||
          eventType === "subagent.completed" ||
          eventType === "subagent.failed" ||
          eventType === "system.notification"
        );
      },
      resolvePermissionContext: (nativeId, req) =>
        this.resolveCopilotPermissionContext(
          nativeId,
          req.toolCall?.toolCallId,
        ),
      onInteractionChanged: (nativeId) => {
        this.publishTaskSnapshot(nativeId);
      },
      onPollDisk: (nativeId) => this.pollSessionTail(nativeId, true),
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

  setOnTaskStateChanged(
    cb: ((nativeId: string, snapshot: SessionTaskSnapshot) => void) | undefined,
  ): void {
    this.taskProjection.setOnChanged(cb);
  }

  getCachedTaskSnapshot(nativeId: string): SessionTaskSnapshot | undefined {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    const existing = this.taskProjection.getCached(nativeId);
    if (existing) {
      return existing;
    }
    if (
      !this.activeTails.has(nativeId) &&
      !this.backgroundTrackers.has(nativeId)
    ) {
      return undefined;
    }
    return this.publishTaskSnapshot(nativeId, { emit: false });
  }

  async refreshTaskSnapshot(
    nativeId: string,
  ): Promise<SessionTaskSnapshot | undefined> {
    if (!isSafeNativeId(nativeId) || this.disposed) {
      return undefined;
    }
    const tail = await this.ensureTail(nativeId);
    if (tail) {
      await this.pollTail(tail, false);
    } else if (!this.backgroundTrackers.has(nativeId)) {
      return undefined;
    }
    return this.publishTaskSnapshot(nativeId, { emit: true });
  }

  private buildProjectedTasks(nativeId: string): SessionTask[] {
    const tasks = new Map<string, SessionTask>();
    const tail = this.activeTails.get(nativeId);
    const bgState = this.managed.hasRuntime(nativeId)
      ? this.backgroundTrackers.get(nativeId)
      : undefined;
    const pendingByTaskId = new Map<string, string[]>();
    for (const p of this.managed.getPendingInteractions(nativeId)) {
      if (p.origin?.taskId) {
        const list = pendingByTaskId.get(p.origin.taskId) ?? [];
        list.push(p.requestId);
        pendingByTaskId.set(p.origin.taskId, list);
      }
    }
    if (tail?.normalizer.diskTasks) {
      for (const disk of tail.normalizer.diskTasks.values()) {
        const pendingIds = pendingByTaskId.get(disk.id);
        const canReadShell =
          disk.kind === "shell" &&
          Boolean(bgState?.shellOutputBuffers.has(disk.id));
        tasks.set(disk.id, {
          id: disk.id,
          kind: disk.kind,
          nativeTaskId: disk.nativeTaskId,
          label: disk.label,
          ...(disk.detail ? { detail: disk.detail } : {}),
          ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
          ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
          state: disk.state === "running" ? "unknown" : disk.state,
          stateEvidence: disk.stateEvidence,
          ...(disk.startedAt ? { startedAt: disk.startedAt } : {}),
          ...(disk.endedAt ? { endedAt: disk.endedAt } : {}),
          ...(disk.durationMs !== undefined
            ? { durationMs: disk.durationMs }
            : {}),
          ...(disk.exitCode !== undefined ? { exitCode: disk.exitCode } : {}),
          ...(disk.toolCalls !== undefined || disk.tokens !== undefined
            ? {
                usage: {
                  ...(disk.toolCalls !== undefined
                    ? { toolCalls: disk.toolCalls }
                    : {}),
                  ...(disk.tokens !== undefined ? { tokens: disk.tokens } : {}),
                },
              }
            : {}),
          ...(pendingIds && pendingIds.length > 0
            ? { pendingInteractionIds: pendingIds }
            : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(disk.kind === "subagent" ? { openTranscript: true } : {}),
            ...(canReadShell ? { readOutput: true } : {}),
          },
        });
      }
    }

    if (bgState) {
      const verifiedActiveByCanonicalId = new Map<
        string,
        { id: string; kind: SessionTaskKind; label?: string; startedAt: number }
      >();
      for (const tracked of bgState.tracker.getActiveTasks()) {
        const canonicalId = this.canonicalizeTrackedTaskId(tracked);
        if (bgState.unverifiedReplayIds.has(canonicalId)) {
          continue;
        }
        verifiedActiveByCanonicalId.set(canonicalId, tracked);
      }
      // First apply live vendor/disk metadata (which may include live running
      // tasks whose disk lines haven't flushed yet, or live terminal fields).
      for (const live of bgState.liveTaskMeta.values()) {
        const existing = tasks.get(live.id);
        const isTrackedActive = verifiedActiveByCanonicalId.has(live.id);
        const resolvedState: SessionTaskState = isTrackedActive
          ? "running"
          : live.state === "running"
            ? existing && existing.state !== "unknown"
              ? existing.state
              : "unknown"
            : live.state;
        const resolvedEvidence =
          resolvedState === "running" || live.state !== "running"
            ? "runtime"
            : (existing?.stateEvidence ?? "transcript");
        const diskMatchesInvocation =
          !live.originCallId ||
          !existing?.originCallId ||
          existing.originCallId === live.originCallId;
        const usageToolCalls =
          live.toolCalls ??
          (diskMatchesInvocation ? existing?.usage?.toolCalls : undefined);
        const usageTokens =
          live.tokens ??
          (diskMatchesInvocation ? existing?.usage?.tokens : undefined);
        const pendingIds = pendingByTaskId.get(live.id);
        const canReadShell =
          live.kind === "shell" &&
          (resolvedState === "running" ||
            bgState.shellOutputBuffers.has(live.id));
        tasks.set(live.id, {
          id: live.id,
          kind: live.kind,
          nativeTaskId: existing?.nativeTaskId ?? live.nativeTaskId,
          label:
            live.label ??
            existing?.label ??
            (live.kind === "subagent" ? "Subagent" : "Background command"),
          ...((live.detail ??
          (diskMatchesInvocation ? existing?.detail : undefined))
            ? {
                detail:
                  live.detail ??
                  (diskMatchesInvocation ? existing?.detail : undefined),
              }
            : {}),
          ...(diskMatchesInvocation && existing?.resultSummary
            ? { resultSummary: existing.resultSummary }
            : {}),
          ...((live.originCallId ?? existing?.originCallId)
            ? { originCallId: live.originCallId ?? existing?.originCallId }
            : {}),
          state: resolvedState,
          stateEvidence: resolvedEvidence,
          ...((live.startedAt ??
          (diskMatchesInvocation ? existing?.startedAt : undefined))
            ? {
                startedAt:
                  live.startedAt ??
                  (diskMatchesInvocation ? existing?.startedAt : undefined),
              }
            : {}),
          ...(resolvedState !== "running" &&
          (live.endedAt ??
            (diskMatchesInvocation ? existing?.endedAt : undefined))
            ? {
                endedAt:
                  live.endedAt ??
                  (diskMatchesInvocation ? existing?.endedAt : undefined),
              }
            : {}),
          ...(resolvedState !== "running" &&
          (live.durationMs ??
            (diskMatchesInvocation ? existing?.durationMs : undefined)) !==
            undefined
            ? {
                durationMs:
                  live.durationMs ??
                  (diskMatchesInvocation ? existing?.durationMs : undefined),
              }
            : {}),
          ...(resolvedState !== "running" &&
          (live.exitCode ??
            (diskMatchesInvocation ? existing?.exitCode : undefined)) !==
            undefined
            ? {
                exitCode:
                  live.exitCode ??
                  (diskMatchesInvocation ? existing?.exitCode : undefined),
              }
            : {}),
          ...(usageToolCalls !== undefined || usageTokens !== undefined
            ? {
                usage: {
                  ...(usageToolCalls !== undefined
                    ? { toolCalls: usageToolCalls }
                    : {}),
                  ...(usageTokens !== undefined ? { tokens: usageTokens } : {}),
                },
              }
            : {}),
          ...(pendingIds && pendingIds.length > 0
            ? { pendingInteractionIds: pendingIds }
            : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(live.kind === "subagent" ? { openTranscript: true } : {}),
            ...(canReadShell ? { readOutput: true } : {}),
          },
        });
      }

      // Ensure every verified active tracker entry promotes matching disk task
      // to runtime-confirmed `"running"` (or creates one if no disk entry exists yet).
      for (const [canonicalId, tracked] of verifiedActiveByCanonicalId) {
        const existing = tasks.get(canonicalId);
        const pendingIds = pendingByTaskId.get(canonicalId);
        tasks.set(canonicalId, {
          ...(existing ?? {
            id: canonicalId,
            kind: tracked.kind,
            nativeTaskId: tracked.id.replace(/^(?:shell|sub-call|sub)-/, ""),
            label:
              tracked.label ??
              (tracked.kind === "subagent" ? "Subagent" : "Background command"),
            capabilities: {
              ...PHASE1_TASK_CAPABILITIES,
              ...(tracked.kind === "subagent" ? { openTranscript: true } : {}),
              ...(tracked.kind === "shell" ? { readOutput: true } : {}),
            },
          }),
          label:
            existing?.label &&
            existing.label !== "Subagent" &&
            existing.label !== "Background command"
              ? existing.label
              : (tracked.label ?? existing?.label ?? "Background command"),
          state: "running",
          stateEvidence: "runtime",
          startedAt:
            existing?.startedAt ?? new Date(tracked.startedAt).toISOString(),
          endedAt: undefined,
          durationMs: undefined,
          exitCode: undefined,
          ...(pendingIds && pendingIds.length > 0
            ? { pendingInteractionIds: pendingIds }
            : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(tracked.kind === "subagent" ? { openTranscript: true } : {}),
            ...(tracked.kind === "shell" ? { readOutput: true } : {}),
          },
        });
      }
    }

    return Array.from(tasks.values());
  }

  private publishTaskSnapshot(
    nativeId: string,
    options?: { rotateGeneration?: boolean; emit?: boolean },
  ): SessionTaskSnapshot | undefined {
    const tasks = this.buildProjectedTasks(nativeId);
    const hadCached = this.taskProjection.getCached(nativeId) !== undefined;
    if (tasks.length === 0 && !hadCached) {
      return undefined;
    }
    const { snapshot } = this.taskProjection.publish(nativeId, {
      sessionId: makeSessionId("copilot", nativeId),
      tasks,
      rotateGeneration: options?.rotateGeneration,
      emit: options?.emit,
    });
    if (options?.emit !== false) {
      this.scheduleActivityUpdate(nativeId);
    }
    return snapshot;
  }

  private canonicalizeTrackedTaskId(tracked: {
    id: string;
    kind: SessionTaskKind;
  }): string {
    return tracked.id.startsWith("shell-")
      ? sanitizeTaskId("shell", tracked.id.slice("shell-".length))
      : tracked.id.startsWith("sub-call-")
        ? sanitizeTaskId("sub-call", tracked.id.slice("sub-call-".length))
        : tracked.id.startsWith("sub-")
          ? sanitizeTaskId("sub", tracked.id.slice("sub-".length))
          : sanitizeTaskId(tracked.kind, tracked.id);
  }

  private computeVerifiedRuntimeActivitySummary(
    nativeId: string,
  ): SessionActivitySummary | undefined {
    const bgState = this.backgroundTrackers.get(nativeId);
    if (!bgState) {
      return undefined;
    }
    let backgroundRunning = 0;
    let subagentsRunning = 0;
    for (const tracked of bgState.tracker.getActiveTasks()) {
      const canonicalId = this.canonicalizeTrackedTaskId(tracked);
      if (bgState.unverifiedReplayIds.has(canonicalId)) {
        continue;
      }
      if (tracked.kind === "subagent") {
        subagentsRunning += 1;
      } else {
        backgroundRunning += 1;
      }
    }
    if (backgroundRunning === 0 && subagentsRunning === 0) {
      return undefined;
    }
    return {
      backgroundRunning,
      subagentsRunning,
      unknown: 0,
      evidence: "runtime",
    };
  }

  private computeSessionActivitySummary(
    nativeId: string,
  ): SessionActivitySummary | undefined {
    const runtime = this.managed.hasRuntime(nativeId);
    const runtimeSummary = runtime
      ? this.computeVerifiedRuntimeActivitySummary(nativeId)
      : undefined;
    const projectedCounts = this.taskProjection.getCached(nativeId)?.counts;
    return deriveSessionActivitySummary(runtimeSummary, projectedCounts);
  }

  private clearSessionActivityEmitTimer(nativeId: string): void {
    const timer = this.activityEmitTimers.get(nativeId);
    if (timer) {
      clearTimeout(timer);
      this.activityEmitTimers.delete(nativeId);
    }
  }

  setOnTurnFinished(cb: (event: TurnFinishedEvent) => void): void {
    this.managed.setOnTurnFinished(cb);
  }

  async readTaskOutput(
    nativeId: string,
    taskId: string,
    options?: ReadTaskOutputOptions,
  ): Promise<TaskOutputResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const bgState = this.managed.hasRuntime(nativeId)
      ? this.backgroundTrackers.get(nativeId)
      : undefined;
    const liveBuf = bgState?.shellOutputBuffers.get(taskId);
    if (liveBuf) {
      return liveBuf.readTail(options?.tailBytes);
    }
    if (!this.activeTails.has(nativeId)) {
      const tail = await this.ensureTail(nativeId);
      if (tail) {
        await this.pollTailInternal(tail, false);
      }
    }
    const projected = this.buildProjectedTasks(nativeId);
    const match = projected.find((t) => t.id === taskId);
    if (!match) {
      throw new AgentControlError("task_not_found", "Task not found");
    }
    if (
      match.kind === "shell" &&
      match.state === "running" &&
      match.stateEvidence === "runtime" &&
      bgState
    ) {
      return { content: "", truncated: false, totalBytes: 0 };
    }
    throw new AgentControlError(
      "unsupported",
      "Output log is only available while Copilot background shell output is buffered in an active managed runtime",
    );
  }

  hasActiveManagedTurn(nativeId: string): boolean {
    return this.managed.hasForegroundTurn(nativeId);
  }

  private logSessionReadError(
    context: string,
    nativeId: string,
    err: unknown,
  ): void {
    const key = `${context}:${nativeId}`;
    const msg = `CopilotDriver ${context} failed for session ${nativeId}:`;
    if (!this.loggedSnapshotErrors.has(key)) {
      this.loggedSnapshotErrors.add(key);
      logger.warn(msg, err);
    } else {
      logger.debug(msg, err);
    }
  }

  private shouldHideUnreadableSession(
    nativeId: string,
    tail: CopilotSessionTail | undefined,
  ): boolean {
    return (
      tail?.lastReadError !== undefined &&
      tail.events.length === 0 &&
      !this.managed.hasRuntime(nativeId) &&
      !this.createdSessions.has(nativeId)
    );
  }

  private async safeBuildSessionSnapshot(
    nativeId: string,
    context: string,
  ): Promise<{ session?: UnifiedSession; failed: boolean }> {
    try {
      const { session, tail } =
        await this.buildSessionSnapshotWithTail(nativeId);
      const tailError = tail?.lastReadError;
      if (tailError !== undefined) {
        this.logSessionReadError(context, nativeId, tailError);
        if (this.shouldHideUnreadableSession(nativeId, tail)) {
          return { failed: true };
        }
        return { session, failed: true };
      }
      this.loggedSnapshotErrors.delete(`${context}:${nativeId}`);
      return { session, failed: false };
    } catch (err) {
      this.logSessionReadError(context, nativeId, err);
      return { failed: true };
    }
  }

  async probe(options?: ProbeOptions): Promise<AgentInfo> {
    const copilotHome = this.getCopilotHome();
    const sessionStateDir = path.join(copilotHome, "session-state");
    const crossOs = await this.isCrossOsHomeCanonical();
    const cliAvailable = await this.isCliAvailableCached(true);
    const cliVersionPromise = cliAvailable
      ? this.getCliVersionCached(Boolean(options?.refresh))
      : Promise.resolve(undefined);

    const warnings: string[] = [];
    let storageReadable = false;
    let storageMissing = false;
    let storageReadError = false;
    let sessionCount = 0;
    let sessionCountCapped = false;
    let dirs: Array<{ nativeId: string; eventsPath: string; mtimeMs: number }> =
      [];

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
        dirs = await this.discoverSessionDirs(true);
        storageReadable = true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        storageMissing = true;
      } else {
        storageReadError = true;
        warnings.push(
          `Unable to read Copilot session storage (${sessionStateDir}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    if (storageReadable) {
      const PROBE_SCAN_CAP = 50;
      let validCount = 0;
      let failedCount = 0;
      for (const dir of dirs) {
        const res = await this.safeBuildSessionSnapshot(dir.nativeId, "probe");
        if (res.failed) {
          failedCount++;
        } else if (res.session) {
          validCount++;
          if (validCount > PROBE_SCAN_CAP) {
            sessionCountCapped = true;
            break;
          }
        }
      }
      sessionCount = Math.min(validCount, PROBE_SCAN_CAP);
      if (failedCount > 0) {
        warnings.push(
          `${failedCount} Copilot ${failedCount === 1 ? "session" : "sessions"} could not be read. See the Agent Maestro log.`,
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
      ...(this.connector ? { connector: await this.connector.status() } : {}),
      installed,
      cliAvailable,
      ...(cliVersion ? { cliVersion } : {}),
      storagePath: sessionStateDir,
      storageReadable,
      ...(storageMissing ? { storageMissing: true } : {}),
      sessionCount,
      ...(sessionCountCapped ? { sessionCountCapped: true } : {}),
      capabilities: canControl
        ? {
            ...DISCOVERED_COPILOT_CAPABILITIES,
            forkSession: true,
            deleteSession: true,
          }
        : {
            ...READ_ONLY_COPILOT_CAPABILITIES,
            deleteSession: !crossOs,
          },
      warnings,
    };
  }

  async listSessions(limit = 50): Promise<UnifiedSession[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const dirs = await this.discoverSessionDirs();
    const sessions: UnifiedSession[] = [];
    const seenIds = new Set<string>();

    for (const dir of dirs) {
      if (sessions.length >= boundedLimit) {
        break;
      }
      const { session } = await this.safeBuildSessionSnapshot(
        dir.nativeId,
        "listSessions",
      );
      if (session) {
        sessions.push(session);
        seenIds.add(dir.nativeId);
      }
    }

    for (const nativeId of this.createdSessions.keys()) {
      if (seenIds.has(nativeId)) {
        continue;
      }
      const { session } = await this.safeBuildSessionSnapshot(
        nativeId,
        "listSessions",
      );
      if (session) {
        sessions.push(session);
        seenIds.add(nativeId);
      }
    }

    return sessions
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, boundedLimit);
  }

  async getSession(nativeId: string): Promise<UnifiedSession | undefined> {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    return this.buildSessionSnapshot(nativeId);
  }

  getTurnJournal(nativeId: string): TurnJournal | undefined {
    return (
      this.activeTails.get(nativeId)?.journal ??
      this.managed.getTurnJournal(nativeId)
    );
  }

  private readonly newJournal = createJournalFactory(() => this.onEventCb);

  private attachJournal(nativeId: string): TurnJournal {
    return this.managed.attachTurnJournal(nativeId, () =>
      this.newJournal(nativeId),
    );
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

  private async resolveOwnedChildTarget(
    parentNativeId: string,
    taskId: string,
  ): Promise<
    | { target: CopilotChildTarget; eventsPath: string; isLive: boolean }
    | undefined
  > {
    if (!isSafeNativeId(parentNativeId)) {
      return undefined;
    }
    const sessionDir = this.getSessionDir(parentNativeId);
    const eventsPath = path.join(sessionDir, "events.jsonl");

    const parentTail = await this.ensureTail(parentNativeId);
    if (parentTail) {
      await this.pollTail(parentTail, false);
    }

    const projected = this.buildProjectedTasks(parentNativeId);
    let match = projected.find((t) => t.kind === "subagent" && t.id === taskId);
    if (!match && taskId.startsWith("sub-call-")) {
      // Placeholder `sub-call-<toolCallId>` task IDs are reconciled onto
      // canonical `sub-<agentId>` once `subagent.started` arrives. Keep
      // previously opened placeholder URLs resolvable via `originCallId` or
      // the parent normalizer's `subagentTaskIdByCallId` map.
      match = projected.find(
        (t) =>
          t.kind === "subagent" &&
          Boolean(t.originCallId) &&
          sanitizeTaskId("sub-call", t.originCallId!) === taskId,
      );
      if (!match && parentTail?.normalizer.subagentTaskIdByCallId) {
        for (const [callId, mappedTaskId] of parentTail.normalizer
          .subagentTaskIdByCallId) {
          if (sanitizeTaskId("sub-call", callId) === taskId) {
            match = projected.find(
              (t) => t.kind === "subagent" && t.id === mappedTaskId,
            );
            if (match) {
              break;
            }
          }
        }
      }
      if (!match) {
        const bgState = this.backgroundTrackers.get(parentNativeId);
        if (bgState) {
          for (const [callId, mappedKey] of bgState.subagentKeyByToolCallId) {
            if (sanitizeTaskId("sub-call", callId) === taskId) {
              match = projected.find(
                (t) =>
                  t.kind === "subagent" &&
                  (t.id === mappedKey ||
                    sanitizeTaskId("sub", t.nativeTaskId) === mappedKey),
              );
              if (match) {
                break;
              }
            }
          }
        }
      }
    }
    if (!match) {
      return undefined;
    }

    const target: CopilotChildTarget = {};
    if (match.id.startsWith("sub-call-")) {
      target.originCallId = match.originCallId ?? match.nativeTaskId;
      // Also check if parent disk normalizer already reconciled an `agentId`.
      if (parentTail?.normalizer.diskTasks) {
        for (const disk of parentTail.normalizer.diskTasks.values()) {
          if (
            disk.kind === "subagent" &&
            disk.originCallId &&
            disk.originCallId === target.originCallId &&
            disk.id.startsWith("sub-") &&
            !disk.id.startsWith("sub-call-")
          ) {
            target.agentId = disk.nativeTaskId;
            break;
          }
        }
      }
    } else {
      target.agentId = match.nativeTaskId;
      if (match.originCallId) {
        target.originCallId = match.originCallId;
      }
    }

    const hasFile = await fsPromises
      .lstat(eventsPath)
      .then((st) => st.isFile() && !st.isSymbolicLink())
      .catch(() => false);
    const isLive =
      match.state === "running" && match.stateEvidence === "runtime";
    if (!hasFile && !isLive) {
      return undefined;
    }
    return { target, eventsPath, isLive };
  }

  private createCopilotChildTaskTail(
    key: string,
    parentNativeId: string,
    taskId: string,
    target: CopilotChildTarget,
    eventsPath: string,
  ): CopilotChildTaskTail {
    const tail: CopilotChildTaskTail = {
      key,
      parentNativeId,
      taskId,
      target: { ...target },
      eventsPath,
      tailer: new JsonlTailer(eventsPath, this.tailerOptions),
      normalizer: createCopilotNormalizerState(),
      journal: new TurnJournal((outcome) => {
        for (const listener of Array.from(tail.listeners)) {
          try {
            listener({ kind: "turn_outcome", outcome });
          } catch {
            // Ignore listener errors.
          }
        }
      }),
      events: [],
      lastMtimeMs: 0,
      lastSize: 0,
      initHolders: 0,
      listeners: new Set(),
      taskProjection: new SessionTaskProjectionStore(),
    };
    return tail;
  }

  private async pollChildTaskTail(
    tail: CopilotChildTaskTail,
    emitToListeners: boolean,
  ): Promise<void> {
    if (tail.polling) {
      await tail.polling;
      return;
    }
    const run = async () => {
      let currentStat: fs.Stats;
      try {
        currentStat = await fsPromises.lstat(tail.eventsPath);
        if (!currentStat.isFile() || currentStat.isSymbolicLink()) {
          return;
        }
      } catch {
        return;
      }
      const invalidateReplacedChildTail = () => {
        if (this.childTaskTails.get(tail.key) !== tail) {
          return;
        }
        const shouldEmitReset = emitToListeners || tail.listeners.size > 0;
        tail.tailer.reset();
        tail.fileId = { dev: currentStat.dev, ino: currentStat.ino };
        tail.lastSize = currentStat.size;
        if (currentStat.mtimeMs > 0) {
          tail.lastMtimeMs = currentStat.mtimeMs;
        }
        tail.events = [];
        tail.normalizer = createCopilotNormalizerState();
        tail.target.activeCallId = undefined;
        tail.target.completedCallIds?.clear();
        tail.journal = new TurnJournal((outcome) => {
          for (const listener of Array.from(tail.listeners)) {
            try {
              listener({ kind: "turn_outcome", outcome });
            } catch {
              // Ignore listener errors.
            }
          }
        });
        let resetSnapshot: SessionTaskSnapshot | undefined;
        if (tail.taskProjection.getCached(tail.key) !== undefined) {
          const { snapshot, changed } = tail.taskProjection.publish(tail.key, {
            sessionId: makeSessionId(
              "copilot",
              `${tail.parentNativeId}:${tail.taskId}`,
            ),
            tasks: [],
            rotateGeneration: true,
            emit: false,
          });
          if (changed) {
            resetSnapshot = snapshot;
          }
        }
        if (shouldEmitReset) {
          for (const listener of Array.from(tail.listeners)) {
            try {
              listener({ kind: "reset" });
            } catch {
              // Ignore listener errors.
            }
          }
          if (resetSnapshot) {
            for (const listener of Array.from(tail.listeners)) {
              try {
                listener({ kind: "task_state", snapshot: resetSnapshot });
              } catch {
                // Ignore listener errors.
              }
            }
          }
        }
      };
      const statReplaced =
        tail.fileId !== undefined &&
        (currentStat.dev !== tail.fileId.dev ||
          currentStat.ino !== tail.fileId.ino ||
          currentStat.size < tail.tailer.offset);
      let result;
      try {
        result = await tail.tailer.readNewLines();
      } catch (error) {
        if (error instanceof JsonlTailLimitError) {
          this.logSessionReadError("pollChildTaskTail", tail.key, error);
          if (statReplaced) {
            invalidateReplacedChildTail();
          }
        } else {
          logger.debug(
            `Failed to tail Copilot child transcript ${tail.eventsPath}:`,
            error,
          );
        }
        return;
      }
      let currentFileId =
        result.dev !== undefined && result.ino !== undefined
          ? { dev: result.dev, ino: result.ino }
          : undefined;
      const inodeReplaced =
        currentFileId !== undefined &&
        tail.fileId !== undefined &&
        (currentFileId.dev !== tail.fileId.dev ||
          currentFileId.ino !== tail.fileId.ino);
      if (inodeReplaced && !result.truncated) {
        tail.tailer.reset();
        try {
          result = await tail.tailer.readNewLines();
        } catch (error) {
          if (error instanceof JsonlTailLimitError) {
            this.logSessionReadError("pollChildTaskTail", tail.key, error);
            if (currentFileId) {
              currentStat = {
                ...currentStat,
                dev: currentFileId.dev,
                ino: currentFileId.ino,
              } as fs.Stats;
            }
            invalidateReplacedChildTail();
          } else {
            logger.debug(
              `Failed to tail Copilot child transcript ${tail.eventsPath}:`,
              error,
            );
          }
          return;
        }
        currentFileId =
          result.dev !== undefined && result.ino !== undefined
            ? { dev: result.dev, ino: result.ino }
            : currentFileId;
      }
      this.loggedSnapshotErrors.delete(`pollChildTaskTail:${tail.key}`);
      const shouldEmit = emitToListeners || tail.listeners.size > 0;
      const didReset = result.truncated || inodeReplaced;
      if (didReset) {
        tail.events = [];
        tail.normalizer = createCopilotNormalizerState();
        tail.target.activeCallId = undefined;
        tail.target.completedCallIds?.clear();
        tail.journal = new TurnJournal((outcome) => {
          for (const listener of Array.from(tail.listeners)) {
            try {
              listener({ kind: "turn_outcome", outcome });
            } catch {
              // Ignore listener errors.
            }
          }
        });
        if (shouldEmit) {
          for (const listener of Array.from(tail.listeners)) {
            try {
              listener({ kind: "reset" });
            } catch {
              // Ignore listener errors.
            }
          }
        }
      }
      if (result.mtimeMs > 0) {
        tail.lastMtimeMs = result.mtimeMs;
      }
      tail.lastSize = result.size;
      if (currentFileId) {
        tail.fileId = currentFileId;
      }
      for (const line of result.lines) {
        const produced = normalizeCopilotChildEventLine(
          line,
          tail.normalizer,
          tail.target,
          tail.journal,
        );
        for (const ev of produced) {
          tail.events.push(ev);
          if (shouldEmit) {
            for (const listener of Array.from(tail.listeners)) {
              try {
                listener({ kind: "event", event: ev });
              } catch {
                // Ignore listener errors.
              }
            }
          }
        }
      }
      tail.journal.reconcile(this.id, tail.events, tail.tailer.hasPartialLine);
      if (didReset || result.lines.length > 0) {
        const childTasks = this.buildCopilotChildProjectedTasks(tail);
        if (
          childTasks.length > 0 ||
          tail.taskProjection.getCached(tail.key) !== undefined
        ) {
          const { snapshot, changed } = tail.taskProjection.publish(tail.key, {
            sessionId: makeSessionId(
              "copilot",
              `${tail.parentNativeId}:${tail.taskId}`,
            ),
            tasks: childTasks,
            rotateGeneration: didReset,
            emit: false,
          });
          if (changed && shouldEmit) {
            for (const listener of Array.from(tail.listeners)) {
              try {
                listener({ kind: "task_state", snapshot });
              } catch {
                // Ignore listener errors.
              }
            }
          }
        }
      }
    };
    tail.polling = run().finally(() => {
      tail.polling = undefined;
    });
    await tail.polling;
  }

  async getTaskEvents(
    nativeId: string,
    taskId: string,
    afterSeq = 0,
  ): Promise<UnifiedEvent[] | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const resolved = await this.resolveOwnedChildTarget(nativeId, taskId);
    if (!resolved) {
      return undefined;
    }
    const key = `${nativeId}:${taskId}`;
    const existing = this.childTaskTails.get(key);
    if (existing) {
      if (resolved.target.agentId && !existing.target.agentId) {
        existing.target.agentId = resolved.target.agentId;
      }
      if (resolved.target.originCallId && !existing.target.originCallId) {
        existing.target.originCallId = resolved.target.originCallId;
      }
      await this.pollChildTaskTail(existing, existing.listeners.size > 0);
      return afterSeq > 0
        ? existing.events.filter((e) => e.seq > afterSeq)
        : existing.events.slice();
    }
    const tempTail = this.createCopilotChildTaskTail(
      key,
      nativeId,
      taskId,
      resolved.target,
      resolved.eventsPath,
    );
    await this.pollChildTaskTail(tempTail, false);
    return afterSeq > 0
      ? tempTail.events.filter((e) => e.seq > afterSeq)
      : tempTail.events.slice();
  }

  private buildCopilotChildProjectedTasks(
    tail: CopilotChildTaskTail,
  ): SessionTask[] {
    if (!tail.normalizer.diskTasks) {
      return [];
    }
    const tasks: SessionTask[] = [];
    for (const disk of tail.normalizer.diskTasks.values()) {
      tasks.push({
        id: disk.id,
        kind: disk.kind,
        nativeTaskId: disk.nativeTaskId,
        label: disk.label,
        ...(disk.detail ? { detail: disk.detail } : {}),
        ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
        ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
        state: disk.state === "running" ? "unknown" : disk.state,
        stateEvidence: disk.stateEvidence,
        ...(disk.startedAt ? { startedAt: disk.startedAt } : {}),
        ...(disk.endedAt ? { endedAt: disk.endedAt } : {}),
        ...(disk.durationMs !== undefined
          ? { durationMs: disk.durationMs }
          : {}),
        ...(disk.exitCode !== undefined ? { exitCode: disk.exitCode } : {}),
        ...(disk.toolCalls !== undefined || disk.tokens !== undefined
          ? {
              usage: {
                ...(disk.toolCalls !== undefined
                  ? { toolCalls: disk.toolCalls }
                  : {}),
                ...(disk.tokens !== undefined ? { tokens: disk.tokens } : {}),
              },
            }
          : {}),
        capabilities: {
          ...PHASE1_TASK_CAPABILITIES,
          ...(disk.kind === "subagent" ? { openTranscript: true } : {}),
        },
      });
    }
    return tasks;
  }

  getCachedTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): SessionTaskSnapshot | undefined {
    const key = `${nativeId}:${taskId}`;
    return this.childTaskTails.get(key)?.taskProjection.getCached(key);
  }

  async refreshTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): Promise<SessionTaskSnapshot | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const resolved = await this.resolveOwnedChildTarget(nativeId, taskId);
    if (!resolved) {
      return undefined;
    }
    const key = `${nativeId}:${taskId}`;
    const existing = this.childTaskTails.get(key);
    if (existing) {
      if (resolved.target.agentId && !existing.target.agentId) {
        existing.target.agentId = resolved.target.agentId;
      }
      if (resolved.target.originCallId && !existing.target.originCallId) {
        existing.target.originCallId = resolved.target.originCallId;
      }
      await this.pollChildTaskTail(existing, existing.listeners.size > 0);
      return existing.taskProjection.getCached(key);
    }
    const tempTail = this.createCopilotChildTaskTail(
      key,
      nativeId,
      taskId,
      resolved.target,
      resolved.eventsPath,
    );
    await this.pollChildTaskTail(tempTail, false);
    return tempTail.taskProjection.getCached(key);
  }

  getTaskTurnJournal(
    nativeId: string,
    taskId: string,
  ): TurnJournal | undefined {
    return this.childTaskTails.get(`${nativeId}:${taskId}`)?.journal;
  }

  async subscribeTaskEvents(
    nativeId: string,
    taskId: string,
    listener: (event: SessionStreamEvent) => void,
  ): Promise<(() => void) | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const resolved = await this.resolveOwnedChildTarget(nativeId, taskId);
    if (!resolved || this.disposed) {
      return undefined;
    }
    const key = `${nativeId}:${taskId}`;
    let tail = this.childTaskTails.get(key);
    let created = false;
    if (!tail) {
      tail = this.createCopilotChildTaskTail(
        key,
        nativeId,
        taskId,
        resolved.target,
        resolved.eventsPath,
      );
      this.childTaskTails.set(key, tail);
      created = true;
    } else {
      if (resolved.target.agentId && !tail.target.agentId) {
        tail.target.agentId = resolved.target.agentId;
      }
      if (resolved.target.originCallId && !tail.target.originCallId) {
        tail.target.originCallId = resolved.target.originCallId;
      }
    }
    const activeTail = tail;
    activeTail.initHolders += 1;
    try {
      if (created) {
        await this.pollChildTaskTail(activeTail, false);
      } else if (activeTail.polling) {
        await activeTail.polling;
      }
      if (this.disposed || this.childTaskTails.get(key) !== activeTail) {
        return undefined;
      }
      activeTail.listeners.add(listener);
      if (!activeTail.pollTimer) {
        activeTail.pollTimer = setInterval(() => {
          if (this.disposed || this.childTaskTails.get(key) !== activeTail) {
            return;
          }
          void this.pollChildTaskTail(activeTail, true);
        }, this.pollIntervalMs);
        activeTail.pollTimer.unref();
      }
    } finally {
      activeTail.initHolders -= 1;
      if (
        this.childTaskTails.get(key) === activeTail &&
        activeTail.listeners.size === 0 &&
        activeTail.initHolders === 0
      ) {
        if (activeTail.pollTimer) {
          clearInterval(activeTail.pollTimer);
          activeTail.pollTimer = undefined;
        }
        activeTail.taskProjection.clear();
        this.childTaskTails.delete(key);
      }
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const current = this.childTaskTails.get(key);
      if (!current) {
        return;
      }
      current.listeners.delete(listener);
      if (current.listeners.size === 0 && current.initHolders === 0) {
        if (current.pollTimer) {
          clearInterval(current.pollTimer);
          current.pollTimer = undefined;
        }
        current.taskProjection.clear();
        this.childTaskTails.delete(key);
      }
    };
  }

  private clearChildTaskTails(parentNativeId?: string): void {
    for (const [key, tail] of Array.from(this.childTaskTails.entries())) {
      if (parentNativeId && tail.parentNativeId !== parentNativeId) {
        continue;
      }
      if (tail.pollTimer) {
        clearInterval(tail.pollTimer);
        tail.pollTimer = undefined;
      }
      tail.listeners.clear();
      tail.taskProjection.clear();
      this.childTaskTails.delete(key);
    }
  }

  getPendingInteractions(nativeId: string): PendingInteraction[] {
    return this.managed.getPendingInteractions(nativeId);
  }

  hasPendingInteractions(): boolean {
    return this.managed.hasPendingInteractions();
  }

  private isPreTurnForkWorkspace(
    workspaceMeta: CopilotWorkspaceMeta,
    tail: CopilotSessionTail | undefined,
  ): boolean {
    if (!workspaceMeta.forkedFrom && !workspaceMeta.forkSafeMode) {
      return false;
    }
    if (workspaceMeta.forkBaseUserTurns === undefined) {
      return true;
    }
    // Pre-v2 forks recorded `podium_fork_base_user_turns` before subagent
    // `user.message` records were isolated; compare against the matching
    // counter so existing forks upgrade cleanly without dropping their safe mode.
    const observedTurns =
      (workspaceMeta.forkBaseUserTurnsVersion ?? 1) >=
      COPILOT_FORK_BASE_USER_TURNS_VERSION
        ? (tail?.normalizer.userTurnCount ?? 0)
        : (tail?.normalizer.legacyUserTurnCount ??
          tail?.normalizer.userTurnCount ??
          0);
    return observedTurns <= workspaceMeta.forkBaseUserTurns;
  }

  private async isCrossOsHomeCanonical(): Promise<boolean> {
    return isCrossOsStorageHome(this.getCopilotHome(), this.platform);
  }

  private async persistCopilotForkExplicitMode(
    nativeId: string,
    permissionMode: string,
  ): Promise<void> {
    const sessionDir = this.getSessionDir(nativeId);
    const yamlPath = path.join(sessionDir, "workspace.yaml");
    let lastError: unknown;
    for (
      let attempt = 0;
      attempt < WORKSPACE_YAML_CONFLICT_RETRIES;
      attempt++
    ) {
      await this.validateSessionPathsForRename(nativeId);
      let existingRaw = "";
      let existingMode = 0o600;
      let beforeSig: { ino: number; mtimeMs: number; size: number } | undefined;
      const readHandle = await fsPromises.open(
        yamlPath,
        fs.constants.O_RDONLY | O_NOFOLLOW_FLAG,
      );
      try {
        const st = await readHandle.stat();
        if (!st.isFile()) {
          throw new AgentControlError(
            "runtime_unavailable",
            "Copilot workspace.yaml is not a regular file",
          );
        }
        existingMode = st.mode & 0o777;
        beforeSig = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
        existingRaw = await readHandle.readFile("utf8");
      } finally {
        await readHandle.close().catch(() => undefined);
      }

      const nextYaml = updateCopilotWorkspaceYamlKey(
        existingRaw,
        "podium_fork_explicit_mode",
        formatYamlScalar(permissionMode),
      );
      const tmpPath = path.join(
        sessionDir,
        `.workspace.yaml.cfg.${process.pid}.${randomUUID()}.tmp`,
      );
      let tmpHandle: fsPromises.FileHandle | undefined;
      let stagingId: { dev: bigint; ino: bigint } | undefined;
      let published = false;
      try {
        tmpHandle = await fsPromises.open(
          tmpPath,
          fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_WRONLY |
            O_NOFOLLOW_FLAG,
          existingMode,
        );
        const createdStat = await tmpHandle.stat({ bigint: true });
        stagingId = { dev: createdStat.dev, ino: createdStat.ino };
        if (this.platform !== "win32") {
          await tmpHandle.chmod(existingMode);
        }
        await tmpHandle.writeFile(nextYaml, "utf8");
        await tmpHandle.sync();
        await tmpHandle.close();
        tmpHandle = undefined;

        await this.validateSessionPathsForRename(nativeId);
        const stagingStat = await fsPromises.lstat(tmpPath, { bigint: true });
        if (
          stagingStat.isSymbolicLink() ||
          !stagingStat.isFile() ||
          (stagingId.ino !== 0n &&
            stagingStat.ino !== 0n &&
            (stagingStat.dev !== stagingId.dev ||
              stagingStat.ino !== stagingId.ino))
        ) {
          throw new Error("Staging workspace.yaml changed before rename");
        }
        const postStat = await fsPromises.lstat(yamlPath);
        if (
          !postStat.isFile() ||
          postStat.isSymbolicLink() ||
          !beforeSig ||
          postStat.ino !== beforeSig.ino ||
          postStat.mtimeMs !== beforeSig.mtimeMs ||
          postStat.size !== beforeSig.size
        ) {
          await unlinkOwnedStagingFile(tmpPath, stagingId);
          stagingId = undefined;
          lastError = new Error("workspace.yaml changed concurrently");
          continue;
        }
        await fsPromises.rename(tmpPath, yamlPath);
        published = true;
        return;
      } catch (err) {
        await tmpHandle?.close().catch(() => undefined);
        if (stagingId && !published) {
          try {
            await this.validateSessionPathsForRename(nativeId);
            await unlinkOwnedStagingFile(tmpPath, stagingId);
          } catch {
            // Skip cleanup if directory identity changed.
          }
        }
        lastError = err;
      }
    }
    throw new AgentControlError(
      "runtime_unavailable",
      `Failed to persist Copilot fork permissionMode: ${lastError instanceof Error ? lastError.message : "concurrent write conflict"}`,
    );
  }

  private async copyAuxSubtreeSafely(
    canonicalSourceDir: string,
    srcDir: string,
    canonicalStageRoot: string,
    destParentDir: string,
    destParentIdentity: { canonicalDir: string; dev: bigint; ino: bigint },
    destDir: string,
    depth: number,
    budget: { bytes: number; entries: number },
  ): Promise<void> {
    if (depth > COPILOT_FORK_AUX_MAX_DEPTH) {
      throw new AgentControlError(
        "unsupported",
        "Copilot session auxiliary directory exceeds max fork depth",
      );
    }
    const srcIdentity = await assertSafeDescendantDir(
      canonicalSourceDir,
      srcDir,
      this.platform,
    );
    await reverifyDirIdentity(
      canonicalStageRoot,
      destParentDir,
      destParentIdentity,
      this.platform,
    );
    await fsPromises.mkdir(destDir, { mode: 0o700 });
    const destIdentity = await assertSafeDescendantDir(
      canonicalStageRoot,
      destDir,
      this.platform,
    );
    const entries = await fsPromises.readdir(srcDir, { withFileTypes: true });
    // Re-verify source and destination directories didn't swap before processing children.
    await reverifyDirIdentity(
      canonicalSourceDir,
      srcDir,
      srcIdentity,
      this.platform,
    );
    await reverifyDirIdentity(
      canonicalStageRoot,
      destDir,
      destIdentity,
      this.platform,
    );

    for (const entry of entries) {
      if (COPILOT_LOCK_FILE_PATTERN.test(entry.name)) {
        continue;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const srcChild = path.join(srcDir, entry.name);
      const destChild = path.join(destDir, entry.name);
      let lst: fs.BigIntStats;
      try {
        lst = await fsPromises.lstat(srcChild, { bigint: true });
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        continue;
      }
      if (lst.isDirectory()) {
        budget.entries += 1;
        if (budget.entries > COPILOT_FORK_AUX_MAX_ENTRIES) {
          throw new AgentControlError(
            "unsupported",
            "Copilot session auxiliary files exceed max fork entry limit",
          );
        }
        await this.copyAuxSubtreeSafely(
          canonicalSourceDir,
          srcChild,
          canonicalStageRoot,
          destDir,
          destIdentity,
          destChild,
          depth + 1,
          budget,
        );
        continue;
      }
      if (!lst.isFile()) {
        continue;
      }
      budget.entries += 1;
      if (budget.entries > COPILOT_FORK_AUX_MAX_ENTRIES) {
        throw new AgentControlError(
          "unsupported",
          "Copilot session auxiliary files exceed max fork entry limit",
        );
      }
      const remainingBytes = COPILOT_FORK_AUX_MAX_BYTES - budget.bytes;
      if (remainingBytes < 0 || Number(lst.size) > remainingBytes) {
        throw new AgentControlError(
          "unsupported",
          "Copilot session auxiliary files exceed 32 MiB fork limit",
        );
      }
      const opened = await openSafeRegularFile(srcChild, remainingBytes);
      let outFh: fsPromises.FileHandle | undefined;
      try {
        await reverifyDirIdentity(
          canonicalSourceDir,
          srcDir,
          srcIdentity,
          this.platform,
        );
        await reverifyDirIdentity(
          canonicalStageRoot,
          destDir,
          destIdentity,
          this.platform,
        );
        outFh = await fsPromises.open(
          destChild,
          fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_WRONLY |
            O_NOFOLLOW_FLAG,
          0o600,
        );
        if (this.platform !== "win32") {
          await outFh.chmod(0o600);
        }
        const buf = Buffer.allocUnsafe(
          Math.min(64 * 1024, Math.max(1, opened.size)),
        );
        let copied = 0;
        while (copied < opened.size) {
          const toRead = Math.min(buf.length, opened.size - copied);
          const { bytesRead } = await opened.fh.read(buf, 0, toRead, copied);
          if (bytesRead <= 0) {
            break;
          }
          let writeOff = 0;
          while (writeOff < bytesRead) {
            const { bytesWritten: written } = await outFh.write(
              buf,
              writeOff,
              bytesRead - writeOff,
            );
            if (written <= 0) {
              throw new Error(
                "Short write while copying Copilot auxiliary file",
              );
            }
            writeOff += written;
          }
          copied += bytesRead;
        }
        if (copied !== opened.size) {
          throw new AgentControlError(
            "runtime_unavailable",
            "Copilot auxiliary file was truncated while forking",
          );
        }
        await outFh.sync();
        budget.bytes += copied;
        if (budget.bytes > COPILOT_FORK_AUX_MAX_BYTES) {
          throw new AgentControlError(
            "unsupported",
            "Copilot session auxiliary files exceed 32 MiB fork limit",
          );
        }
      } finally {
        await outFh?.close().catch(() => undefined);
        await opened.fh.close().catch(() => undefined);
      }
    }
  }

  async forkSession(
    nativeId: string,
    input: DriverForkSessionInput,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const cliAvailable =
      Boolean(this.createTransportFn) || (await this.isCliAvailableCached());
    if (!cliAvailable) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    const verifiedCwd = await verifyAuthorizedDirectoryIdentity(
      input.canonicalCwd,
      input.cwdIdentity,
      { platform: this.platform },
    );
    const cwd = verifiedCwd.canonicalPath;

    const copilotHome = this.getCopilotHome();
    let canonicalCopilotHome: string;
    try {
      canonicalCopilotHome = await fsPromises.realpath(copilotHome);
    } catch {
      throw new AgentControlError(
        "unsupported",
        "Copilot home directory is not accessible",
      );
    }
    const sessionStateDir = path.join(canonicalCopilotHome, "session-state");
    const sessionStateIdentity = await assertSafeDescendantDir(
      canonicalCopilotHome,
      sessionStateDir,
      this.platform,
    );
    const caseMatch = await checkExactCaseEntry(sessionStateDir, nativeId);
    if (caseMatch !== "exact") {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const sourceDir = path.join(sessionStateDir, nativeId);
    const sourceDirIdentity = await assertSafeDescendantDir(
      sessionStateIdentity.canonicalDir,
      sourceDir,
      this.platform,
    );

    const sourceEventsPath = path.join(sourceDir, "events.jsonl");
    const openedEvents = await openSafeRegularFile(
      sourceEventsPath,
      FORK_SOURCE_MAX_BYTES,
    );
    if (openedEvents.size === 0) {
      await openedEvents.fh.close().catch(() => undefined);
      throw new AgentControlError(
        "unsupported",
        "Session has no persisted events on disk yet",
      );
    }

    // Read source workspace.yaml safely via O_NOFOLLOW + (dev, ino) check if present.
    let sourceYamlMeta: CopilotWorkspaceMeta = {};
    const sourceYamlPath = path.join(sourceDir, "workspace.yaml");
    try {
      const openedYaml = await openSafeRegularFile(sourceYamlPath, 256 * 1024);
      try {
        const rawYaml = await openedYaml.fh.readFile("utf8");
        sourceYamlMeta = parseCopilotWorkspaceYaml(rawYaml);
      } finally {
        await openedYaml.fh.close().catch(() => undefined);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        if (err instanceof AgentControlError) {
          await openedEvents.fh.close().catch(() => undefined);
          throw err;
        }
      }
    }

    const forkedNativeId = randomUUID();
    const nowIso = new Date().toISOString();
    const cachedSourceTail = this.activeTails.get(nativeId);
    const createdSource = this.createdSessions.get(nativeId);
    const stageDir = path.join(
      sessionStateDir,
      `.fork-tmp-${forkedNativeId}-${process.pid}`,
    );
    const targetDir = path.join(sessionStateDir, forkedNativeId);

    let stageDirIdentity:
      { canonicalDir: string; dev: bigint; ino: bigint } | undefined;
    let published = false;
    let streamedFirstUserText: string | undefined;
    let streamedModel: string | undefined;
    let streamedEffort: string | undefined;
    let forkedTitle = "";
    try {
      await reverifyDirIdentity(
        canonicalCopilotHome,
        sessionStateDir,
        sessionStateIdentity,
        this.platform,
      );
      await fsPromises.mkdir(stageDir, { mode: 0o700 });
      stageDirIdentity = await assertSafeDescendantDir(
        sessionStateIdentity.canonicalDir,
        stageDir,
        this.platform,
      );

      // 1. Stream-clone `events.jsonl` incrementally using UTF-8 `StringDecoder`
      //    with O(1) memory, tracking byte offsets for deterministic mid-turn
      //    busy normalization (`ftruncate` + optional `session.shutdown`).
      const destEventsPath = path.join(stageDir, "events.jsonl");
      let userTurnCount = 0;
      let eventsFh: fsPromises.FileHandle | undefined;
      try {
        eventsFh = await fsPromises.open(
          destEventsPath,
          fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_WRONLY |
            O_NOFOLLOW_FLAG,
          0o600,
        );
        if (this.platform !== "win32") {
          await eventsFh.chmod(0o600);
        }
        const chunkSize = 64 * 1024;
        const buf = Buffer.allocUnsafe(Math.min(chunkSize, openedEvents.size));
        const decoder = new StringDecoder("utf8");
        let readOffset = 0;
        let carry = "";
        let lineNumber = 0;
        let recordCount = 0;
        let bytesWritten = 0;

        let turnOpen = false;
        let lastCompletedTurnEndOffset = -1;
        let lastCompletedTurnUserTurns = 0;
        let danglingStartOffset = -1;
        let danglingStartUserTurns = 0;
        const openToolCallIds = new Set<string>();
        const openPermissionIds = new Set<string>();

        const writeBytes = async (
          payload: Buffer,
          pos?: number,
        ): Promise<void> => {
          let off = 0;
          while (off < payload.length) {
            const res = await eventsFh!.write(
              payload,
              off,
              payload.length - off,
              pos !== undefined ? pos + off : undefined,
            );
            if (res.bytesWritten <= 0) {
              throw new Error("Short write while cloning Copilot events.jsonl");
            }
            off += res.bytesWritten;
          }
        };

        const processLine = async (
          rawLine: string,
          isFinalPartial: boolean,
        ): Promise<void> => {
          const trimmed = rawLine.trim();
          if (!trimmed) {
            return;
          }
          lineNumber += 1;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            if (isFinalPartial) {
              return;
            }
            throw new AgentControlError(
              "unsupported",
              `Cannot fork Copilot session: corrupt events.jsonl record at line ${lineNumber}`,
            );
          }
          const rec = asRecord(parsed);
          if (!rec) {
            if (isFinalPartial) {
              return;
            }
            throw new AgentControlError(
              "unsupported",
              `Cannot fork Copilot session: invalid events.jsonl object at line ${lineNumber}`,
            );
          }

          const type = asString(rec.type) ?? "";
          const data = asRecord(rec.data) ?? {};
          const isSubagentRecord = isCopilotSubagentRecord(rec, data);
          const recordStartOffset = bytesWritten;
          const recordStartUserTurns = userTurnCount;

          const cloned: Record<string, unknown> = { ...rec };
          if (!isSubagentRecord) {
            if (type === "session.start") {
              const nextData: Record<string, unknown> = { ...data };
              if (nextData.sessionId === nativeId) {
                nextData.sessionId = forkedNativeId;
              }
              const ctx = asRecord(nextData.context);
              if (ctx) {
                nextData.context = { ...ctx, cwd };
              }
              cloned.data = nextData;
              const selectedModel = asString(data.selectedModel);
              if (selectedModel) {
                streamedModel = selectedModel;
              }
              const effort = asString(data.reasoningEffort);
              if (effort) {
                streamedEffort = effort;
              }
            } else if (type === "session.model_change") {
              const nextModel = asString(data.newModel);
              if (nextModel) {
                streamedModel = nextModel;
              }
              const nextEffort = asString(data.reasoningEffort);
              if (nextEffort) {
                streamedEffort = nextEffort;
              }
            } else if (type === "session.resume") {
              const selectedModel = asString(data.selectedModel);
              if (selectedModel) {
                streamedModel = selectedModel;
              }
              const nextEffort = asString(data.reasoningEffort);
              if (nextEffort) {
                streamedEffort = nextEffort;
              }
            } else if (type === "user.message") {
              if (data.source !== "memory" && data.agentMode !== "memory") {
                userTurnCount += 1;
                if (
                  !streamedFirstUserText &&
                  typeof data.content === "string"
                ) {
                  const contentTrimmed = data.content.trim();
                  if (contentTrimmed) {
                    streamedFirstUserText = contentTrimmed;
                  }
                }
              }
            }
          }

          const lineBuf = Buffer.from(`${JSON.stringify(cloned)}\n`, "utf8");
          await writeBytes(lineBuf);
          bytesWritten += lineBuf.length;
          recordCount += 1;

          if (!isSubagentRecord) {
            if (type === "assistant.turn_start") {
              turnOpen = true;
            } else if (
              type === "assistant.turn_end" ||
              type === "session.shutdown" ||
              type === "session.error"
            ) {
              turnOpen = false;
              openToolCallIds.clear();
              openPermissionIds.clear();
              lastCompletedTurnEndOffset = bytesWritten;
              lastCompletedTurnUserTurns = userTurnCount;
              danglingStartOffset = -1;
            } else if (type === "tool.execution_start") {
              const callId = asString(data.toolCallId) ?? `tool-${recordCount}`;
              openToolCallIds.add(callId);
              if (danglingStartOffset === -1) {
                danglingStartOffset = recordStartOffset;
                danglingStartUserTurns = recordStartUserTurns;
              }
            } else if (type === "tool.execution_complete") {
              const callId = asString(data.toolCallId);
              if (callId) {
                openToolCallIds.delete(callId);
              }
              if (openToolCallIds.size === 0 && openPermissionIds.size === 0) {
                danglingStartOffset = -1;
              }
            } else if (type === "permission.requested") {
              const reqId = asString(data.requestId) ?? `perm-${recordCount}`;
              openPermissionIds.add(reqId);
              if (danglingStartOffset === -1) {
                danglingStartOffset = recordStartOffset;
                danglingStartUserTurns = recordStartUserTurns;
              }
            } else if (type === "permission.completed") {
              const reqId = asString(data.requestId);
              if (reqId) {
                openPermissionIds.delete(reqId);
              }
              if (openToolCallIds.size === 0 && openPermissionIds.size === 0) {
                danglingStartOffset = -1;
              }
            }
          }
        };

        while (readOffset < openedEvents.size) {
          const toRead = Math.min(buf.length, openedEvents.size - readOffset);
          const { bytesRead } = await openedEvents.fh.read(
            buf,
            0,
            toRead,
            readOffset,
          );
          if (bytesRead <= 0) {
            break;
          }
          readOffset += bytesRead;
          carry += decoder.write(buf.subarray(0, bytesRead));
          const lines = carry.split("\n");
          carry = lines.pop() ?? "";
          for (const line of lines) {
            await processLine(line, false);
          }
        }
        if (readOffset !== openedEvents.size) {
          throw new AgentControlError(
            "runtime_unavailable",
            "Copilot events.jsonl was truncated while forking",
          );
        }
        carry += decoder.end();
        if (carry.trim().length > 0) {
          await processLine(carry, true);
        }

        if (recordCount === 0) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted events on disk yet",
          );
        }

        const needsNormalization =
          turnOpen || openToolCallIds.size > 0 || openPermissionIds.size > 0;
        let appendShutdown = false;
        if (needsNormalization) {
          if (lastCompletedTurnEndOffset >= 0) {
            await eventsFh.truncate(lastCompletedTurnEndOffset);
            bytesWritten = lastCompletedTurnEndOffset;
            userTurnCount = lastCompletedTurnUserTurns;
          } else {
            if (danglingStartOffset >= 0) {
              await eventsFh.truncate(danglingStartOffset);
              bytesWritten = danglingStartOffset;
              userTurnCount = danglingStartUserTurns;
            }
            appendShutdown = true;
          }
        }

        if (appendShutdown) {
          const shutdownRecord = {
            type: "session.shutdown",
            id: randomUUID(),
            timestamp: nowIso,
            data: { reason: "fork_snapshot" },
          };
          const shutdownBuf = Buffer.from(
            `${JSON.stringify(shutdownRecord)}\n`,
            "utf8",
          );
          await writeBytes(shutdownBuf, bytesWritten);
          bytesWritten += shutdownBuf.length;
        }
        await eventsFh.sync();
      } finally {
        await eventsFh?.close().catch(() => undefined);
        await openedEvents.fh.close().catch(() => undefined);
      }

      forkedTitle = deriveForkTitle(
        sourceYamlMeta.name ??
          streamedFirstUserText ??
          cachedSourceTail?.normalizer.firstUserText ??
          createdSource?.title,
        input.title,
      );

      await reverifyDirIdentity(
        sessionStateIdentity.canonicalDir,
        stageDir,
        stageDirIdentity,
        this.platform,
      );

      // 2. Write fresh allowlisted workspace.yaml
      const allowlistMap: Record<
        (typeof COPILOT_YAML_ALLOWLIST_KEYS)[number],
        string | undefined
      > = {
        git_root: sourceYamlMeta.gitRoot,
        repository: sourceYamlMeta.repository,
        host_type: sourceYamlMeta.hostType,
        branch: sourceYamlMeta.branch,
        client_name: sourceYamlMeta.clientName,
        last_client_name: sourceYamlMeta.lastClientName,
      };
      const yamlLines: string[] = [
        `id: ${formatYamlScalar(forkedNativeId)}`,
        `cwd: ${formatYamlScalar(cwd)}`,
      ];
      for (const key of COPILOT_YAML_ALLOWLIST_KEYS) {
        const val = allowlistMap[key];
        if (val) {
          yamlLines.push(`${key}: ${formatYamlScalar(val)}`);
        }
      }
      yamlLines.push(
        `name: ${formatYamlScalar(forkedTitle)}`,
        "user_named: true",
        "summary_count: 0",
        "fork_count: 0",
        `created_at: ${formatYamlScalar(nowIso)}`,
        `updated_at: ${formatYamlScalar(nowIso)}`,
        `forked_from: ${formatYamlScalar(makeSessionId("copilot", nativeId))}`,
        `podium_fork_safe_mode: ${formatYamlScalar("off")}`,
        `podium_fork_base_user_turns: ${userTurnCount}`,
        `podium_fork_base_user_turns_version: ${COPILOT_FORK_BASE_USER_TURNS_VERSION}`,
        `podium_fork_cwd_dev: ${formatYamlScalar(verifiedCwd.dev.toString())}`,
        `podium_fork_cwd_ino: ${formatYamlScalar(verifiedCwd.ino.toString())}`,
      );
      const destYamlPath = path.join(stageDir, "workspace.yaml");
      let yamlFh: fsPromises.FileHandle | undefined;
      try {
        yamlFh = await fsPromises.open(
          destYamlPath,
          fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_WRONLY |
            O_NOFOLLOW_FLAG,
          0o600,
        );
        if (this.platform !== "win32") {
          await yamlFh.chmod(0o600);
        }
        await yamlFh.writeFile(`${yamlLines.join("\n")}\n`, "utf8");
        await yamlFh.sync();
      } finally {
        await yamlFh?.close().catch(() => undefined);
      }

      // 3. Copy auxiliary subdirectories (`checkpoints/`, `files/`, `research/`) safely
      const budget = { bytes: 0, entries: 0 };
      for (const sub of COPILOT_AUX_SUBDIRS) {
        const srcSub = path.join(sourceDir, sub);
        let subStat: fs.Stats | undefined;
        try {
          subStat = await fsPromises.lstat(srcSub);
        } catch {
          subStat = undefined;
        }
        if (!subStat || subStat.isSymbolicLink() || !subStat.isDirectory()) {
          continue;
        }
        await this.copyAuxSubtreeSafely(
          sourceDirIdentity.canonicalDir,
          srcSub,
          stageDirIdentity.canonicalDir,
          stageDir,
          stageDirIdentity,
          path.join(stageDir, sub),
          1,
          budget,
        );
      }

      // Re-verify session-state and stageDir identities and ensure targetDir does not exist before rename.
      await reverifyDirIdentity(
        canonicalCopilotHome,
        sessionStateDir,
        sessionStateIdentity,
        this.platform,
      );
      await reverifyDirIdentity(
        sessionStateIdentity.canonicalDir,
        stageDir,
        stageDirIdentity,
        this.platform,
      );
      try {
        await fsPromises.lstat(targetDir);
        throw new AgentControlError(
          "runtime_unavailable",
          "Forked Copilot session directory already exists",
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }

      await fsPromises.rename(stageDir, targetDir);
      published = true;
    } catch (err) {
      await openedEvents.fh.close().catch(() => undefined);
      if (stageDirIdentity && !published) {
        // Only remove `stageDir` if we created it AND its identity still matches.
        try {
          await reverifyDirIdentity(
            canonicalCopilotHome,
            sessionStateDir,
            sessionStateIdentity,
            this.platform,
          );
          await reverifyDirIdentity(
            sessionStateIdentity.canonicalDir,
            stageDir,
            stageDirIdentity,
            this.platform,
          );
          await fsPromises.rm(stageDir, { recursive: true, force: true });
        } catch {
          // Refuse recursive cleanup on directory swap or identity mismatch.
        }
      }
      if (err instanceof AgentControlError) {
        throw err;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to fork Copilot session: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId("copilot", forkedNativeId),
        },
      );
    }

    this.pendingConfigOverrides.set(forkedNativeId, { permissionMode: "off" });
    // Build initial snapshot directly from streaming metadata so forking a large
    // transcript (up to 128 MiB) remains O(1) memory instead of eagerly loading
    // the entire cloned `events.jsonl` into `JsonlTailer`.
    const initialConfig = mergeConfigValues(
      {
        ...(streamedModel ? { model: streamedModel } : {}),
        ...(streamedEffort ? { effort: streamedEffort } : {}),
      },
      { permissionMode: "off" },
    );
    const snapshot: UnifiedSession = {
      id: makeSessionId(this.id, forkedNativeId),
      agentId: this.id,
      nativeId: forkedNativeId,
      title: truncateTitle(forkedTitle),
      cwd,
      source: normalizeCopilotSource(
        sourceYamlMeta.lastClientName ?? sourceYamlMeta.clientName,
      ),
      controlMode: "discovered",
      status: "idle",
      capabilities: {
        ...DISCOVERED_COPILOT_CAPABILITIES,
        forkSession: true,
      },
      ...(initialConfig ? { config: initialConfig } : {}),
      forkedFrom: makeSessionId("copilot", nativeId),
      lockState: "available",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.lastEmittedState.set(
      forkedNativeId,
      this.computeSessionFingerprint(snapshot),
    );
    this.emittedVisibleSessions.add(forkedNativeId);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: snapshot.id,
      session: snapshot,
    });
    return snapshot;
  }

  async createSession(
    input: Omit<CreateSessionInput, "agentId" | "clientRequestId">,
  ): Promise<CreateSessionResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    const text = input.text.trim();
    if (!text) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }
    const requestedEffort =
      input.config?.effort?.trim().toLowerCase() || undefined;
    if (requestedEffort && !COPILOT_VALID_EFFORT_VALUES.has(requestedEffort)) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Copilot reasoning effort "${input.config?.effort}"`,
      );
    }
    const requestedPermission =
      input.config?.permissionMode?.trim() || undefined;
    if (
      requestedPermission &&
      !COPILOT_VALID_PERMISSION_VALUES.has(requestedPermission)
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Copilot permission mode "${requestedPermission}"`,
      );
    }
    const resolvedConfig: SessionConfig = {
      ...(input.config?.model?.trim()
        ? { model: input.config.model.trim() }
        : {}),
      ...(requestedEffort ? { effort: requestedEffort } : {}),
      permissionMode: requestedPermission ?? "off",
    };

    const { nativeId } = await this.managed.createSession(
      input.cwd.trim(),
      text,
      resolvedConfig,
      input.cwdIdentity,
    );
    if (this.watching) {
      this.ensureSessionStateWatcher();
    }
    let session: UnifiedSession | undefined;
    try {
      session = await this.buildSessionSnapshot(nativeId);
    } catch (error) {
      // Prompt write already succeeded (`managed.createSession` resolved), so
      // mark failure as uncertainDispatch so `SessionHub` retains the idempotency
      // key instead of allowing a retry to run turn 1 a second time.
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? error.message
          : "Copilot session snapshot failed after turn 1 dispatch",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId(this.id, nativeId),
        },
      );
    }
    if (!session) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot session closed before snapshot could be built",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId(this.id, nativeId),
        },
      );
    }
    return { session };
  }

  private externalEligible(id: string) {
    return (
      !this.disposed &&
      !this.managed.hasRuntime(id) &&
      !this.managed.hasActiveTurn(id) &&
      !this.createdSessions.has(id) &&
      !this.stagedCreatedSessions.has(id) &&
      !this.sendAdmissions.has(id) &&
      !this.pendingConfigOverrides.has(id) &&
      !this.activeConfigUpdates.has(id) &&
      !this.configChains.has(id) &&
      !this.renameChains.has(id) &&
      !this.getPendingInteractions(id).length
    );
  }
  async externalReplyState(id: string) {
    const state = this.connector?.state(id);
    if (
      !state ||
      !this.externalEligible(id) ||
      (await this.isCrossOsHomeCanonical())
    ) {
      return;
    }
    const s = await this.getSession(id);
    const meta = await this.readWorkspaceMeta(id);
    const tail = this.activeTails.get(id);
    if (
      !tail ||
      tail.lastReadError !== undefined ||
      tail.lastMtimeMs === 0 ||
      tail.tailer.hasSkippedLines ||
      !s ||
      s.status !== "idle" ||
      !meta.cwd ||
      this.isPreTurnForkWorkspace(meta, tail) ||
      !this.externalEligible(id)
    ) {
      return;
    }
    if (
      meta.forkedFrom ||
      meta.forkSafeMode ||
      meta.forkBaseUserTurns !== undefined
    ) {
      if (
        !meta.forkCwdDev ||
        !meta.forkCwdIno ||
        meta.forkBaseUserTurns === undefined
      ) {
        return;
      }
      const expected = parseSerializedCwdIdentity(
        { canonicalPath: meta.cwd, dev: meta.forkCwdDev, ino: meta.forkCwdIno },
        meta.cwd,
      );
      if (!expected) {
        return;
      }
      await verifyAuthorizedDirectoryIdentity(s.cwd, expected, {
        platform: this.platform,
      });
    }
    if (this.connector?.state(id) === state && this.externalEligible(id)) {
      return state;
    }
  }
  async sendExternalReply(id: string, expected: string, text: string) {
    if (
      !this.connector ||
      (await this.externalReplyState(id)) !== expected ||
      !this.externalEligible(id)
    ) {
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }
    this.sendAdmissions.set(id, (this.sendAdmissions.get(id) ?? 0) + 1);
    try {
      return await this.connector.send(id, expected, text);
    } finally {
      const count = (this.sendAdmissions.get(id) ?? 1) - 1;
      if (count > 0) {
        this.sendAdmissions.set(id, count);
      } else {
        this.sendAdmissions.delete(id);
      }
    }
  }

  async sendMessage(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    // Capture all config updates ALREADY pending upon entry (before any awaits)
    // so a failing downgrade cannot vanish from the map during earlier awaits,
    // nor be masked by a subsequent queued update.
    const pendingConfigsOnEntry = Array.from(
      this.activeConfigUpdates.get(nativeId) ?? [],
    );
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    await this.assertNotCaseMismatchedMutation(nativeId);

    const session = await this.buildSessionSnapshot(nativeId);
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    // Wait for any in-flight rename or config updates on this session. If ANY
    // concurrent config update fails (e.g. disabling Allow All), abort
    // `sendMessage` rather than starting a prompt under stale permissions.
    const awaitedConfigs = new Set<Promise<unknown>>();
    const awaitConfigSet = async (list: Promise<unknown>[]) => {
      for (const p of list) {
        if (awaitedConfigs.has(p)) {
          continue;
        }
        awaitedConfigs.add(p);
        try {
          await p;
        } catch (err) {
          if (err instanceof AgentControlError) {
            throw err;
          }
          throw new AgentControlError(
            "unsupported",
            err instanceof Error
              ? `Aborted send because pending configuration update failed: ${err.message}`
              : "Aborted send because pending configuration update failed",
          );
        }
      }
    };
    await awaitConfigSet(pendingConfigsOnEntry);
    while (
      this.renameChains.has(nativeId) ||
      this.configChains.has(nativeId) ||
      (this.activeConfigUpdates.get(nativeId)?.size ?? 0) > 0
    ) {
      const pendingRename = this.renameChains.get(nativeId);
      if (pendingRename) {
        await pendingRename.catch(() => undefined);
      }
      const activeSet = Array.from(
        this.activeConfigUpdates.get(nativeId) ?? [],
      );
      if (activeSet.length > 0) {
        await awaitConfigSet(activeSet);
      } else {
        const tail = this.configChains.get(nativeId);
        if (tail) {
          await awaitConfigSet([tail]);
        }
      }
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
        if (!this.disposed) {
          this.managed.rescheduleIdleRelease(nativeId, false);
          this.emitSessionUpdateSafely("sendMessage", nativeId);
        }
      } else {
        this.sendAdmissions.set(nativeId, remaining);
      }
    }
  }

  private isPidAliveForDelete(pid: number): "alive" | "dead" | "unknown" {
    if (this.customIsPidAliveProvided) {
      try {
        return this.isPidAliveFn(pid) ? "alive" : "dead";
      } catch {
        return "unknown";
      }
    }
    return probePidLiveness(pid);
  }

  private async assertNotCaseMismatchedMutation(
    nativeId: string,
  ): Promise<void> {
    if (this.createdSessions.has(nativeId)) {
      return;
    }
    const sessionStateDir = path.join(this.getCopilotHome(), "session-state");
    const match = await checkExactCaseEntry(sessionStateDir, nativeId).catch(
      () => "missing" as const,
    );
    if (match === "case_mismatch") {
      throw new AgentControlError("session_not_found", "Session not found");
    }
  }

  /** Copilot never unlinks `.workspace-fork.lock`, so its existence alone is not a lock. */
  private async probeWorkspaceForkLock(
    lockPath: string,
    ownedPids?: ReadonlySet<number>,
    extraOwned?: ReadonlySet<number>,
  ): Promise<{
    state: "locked" | "unlocked" | "unknown";
    identity?: { dev: bigint; ino: bigint };
  }> {
    let st: fs.BigIntStats;
    try {
      st = await fsPromises.lstat(lockPath, { bigint: true });
    } catch (error) {
      return {
        state:
          (error as NodeJS.ErrnoException)?.code === "ENOENT"
            ? "unlocked"
            : "unknown",
      };
    }
    if (!st.isFile() || st.size !== 0n) {
      return { state: "unknown" };
    }
    const identity = { dev: st.dev, ino: st.ino };
    if (this.platform === "linux") {
      if (st.ino <= 0n) {
        return { state: "unknown" };
      }
      let locks: string;
      try {
        locks = await fsPromises.readFile("/proc/locks", "utf8");
      } catch {
        return { state: "unknown" };
      }
      return hasLinuxProcLockForInode(locks, st.ino)
        ? { state: "locked" }
        : { state: "unlocked", identity };
    }
    if (this.platform === "darwin") {
      try {
        const res = await this.execLockProbeFn(
          "/usr/sbin/lsof",
          ["-nP", "-Fp", "--", lockPath],
          {
            timeout: LOCK_PROBE_TIMEOUT_MS,
            maxBuffer: LOCK_PROBE_MAX_BUFFER,
          },
        );
        const stdoutTrimmed = res.stdout.trim();
        if (!stdoutTrimmed) {
          return res.stderr.trim()
            ? { state: "unknown" }
            : { state: "unlocked", identity };
        }
        const lines = stdoutTrimmed.split(/\r?\n/);
        let sawPid = false;
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) {
            continue;
          }
          if (line.startsWith("f")) {
            // Recent `lsof` versions may emit `f<fd>` alongside `p<pid>` even for `-Fp`;
            // require a preceding `p<pid>` record so an orphan descriptor fails closed.
            if (!sawPid) {
              return { state: "unknown" };
            }
            continue;
          }
          const match = /^p(\d+)$/.exec(line);
          if (!match) {
            return { state: "unknown" };
          }
          sawPid = true;
          const pid = Number(match[1]);
          if (ownedPids?.has(pid) || extraOwned?.has(pid)) {
            continue;
          }
          return { state: "locked" };
        }
        return !sawPid || res.stderr.trim()
          ? { state: "unknown" }
          : { state: "unlocked", identity };
      } catch (error) {
        const err = error as {
          code?: unknown;
          stdout?: unknown;
          stderr?: unknown;
          killed?: boolean;
          signal?: unknown;
        };
        const stdoutStr =
          typeof err.stdout === "string" ? err.stdout.trim() : "";
        const stderrStr =
          typeof err.stderr === "string" ? err.stderr.trim() : "";
        // On macOS, `lsof <file>` exits 1 with empty stdout/stderr when no process holds the file open.
        if (
          err.code === 1 &&
          !err.killed &&
          !err.signal &&
          !stdoutStr &&
          !stderrStr
        ) {
          return { state: "unlocked", identity };
        }
        return { state: "unknown" };
      }
    }
    return { state: "unlocked", identity };
  }

  private async inspectExternalLockForDelete(
    nativeId: string,
    sessionDir: string,
    probedForkLockIdentities?: Map<string, { dev: bigint; ino: bigint }>,
  ): Promise<"locked" | "unlocked" | "unknown"> {
    const ownedPids = this.managed.getOwnedPids();
    const extraOwned = this.extraOwnedPidsBySession.get(nativeId);
    if (this.connector?.owns(nativeId, ownedPids, extraOwned) === true) {
      return "locked";
    }
    let names: string[];
    try {
      names = await fsPromises.readdir(sessionDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return "unlocked";
      }
      return "unknown";
    }
    let sawUnknown = false;
    let probedForkLock = false;
    for (const name of names) {
      if (!COPILOT_LOCK_FILE_PATTERN.test(name)) {
        continue;
      }
      if (name.toLowerCase() === ".workspace-fork.lock") {
        probedForkLock = true;
        const probe = await this.probeWorkspaceForkLock(
          path.join(sessionDir, name),
          ownedPids,
          extraOwned,
        );
        if (probe.state === "locked") {
          return "locked";
        }
        if (probe.state === "unknown") {
          sawUnknown = true;
        } else if (probe.identity && probedForkLockIdentities) {
          probedForkLockIdentities.set(name, probe.identity);
        }
        continue;
      }
      const match = INUSE_LOCK_OR_HOLD_PATTERN.exec(name);
      if (!match) {
        return "locked";
      }
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        sawUnknown = true;
        continue;
      }
      if (ownedPids.has(pid) || extraOwned?.has(pid)) {
        continue;
      }
      const liveness = this.isPidAliveForDelete(pid);
      if (liveness === "alive") {
        return "locked";
      }
      if (liveness === "unknown") {
        sawUnknown = true;
      }
    }
    // Re-check `inuse.*` after a slow external fork-lock probe (e.g. macOS `lsof`)
    // so a session resumed during the probe cannot slip past `lockBefore`/`lockAfter`.
    if (probedForkLock && this.platform === "darwin") {
      let refreshedNames: string[];
      try {
        refreshedNames = await fsPromises.readdir(sessionDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return "unlocked";
        }
        return "unknown";
      }
      for (const name of refreshedNames) {
        if (
          !COPILOT_LOCK_FILE_PATTERN.test(name) ||
          name.toLowerCase() === ".workspace-fork.lock"
        ) {
          continue;
        }
        const match = INUSE_LOCK_OR_HOLD_PATTERN.exec(name);
        if (!match) {
          return "locked";
        }
        const pid = Number(match[1]);
        if (!Number.isSafeInteger(pid) || pid <= 0) {
          sawUnknown = true;
          continue;
        }
        if (ownedPids.has(pid) || extraOwned?.has(pid)) {
          continue;
        }
        const liveness = this.isPidAliveForDelete(pid);
        if (liveness === "alive") {
          return "locked";
        }
        if (liveness === "unknown") {
          sawUnknown = true;
        }
      }
    }
    return sawUnknown ? "unknown" : "unlocked";
  }

  private async removeCopilotSubtreeSafely(
    canonicalRoot: string,
    targetDir: string,
  ): Promise<void> {
    try {
      await assertSafeDescendantDir(canonicalRoot, targetDir, this.platform);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(targetDir, {
        withFileTypes: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      const childPath = path.join(targetDir, entry.name);
      let lst: fs.Stats;
      try {
        lst = await fsPromises.lstat(childPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      if (lst.isSymbolicLink()) {
        throw new AgentControlError(
          "unsupported",
          "Refusing to delete symlink inside Copilot session directory",
        );
      }
      if (lst.isDirectory()) {
        await this.removeCopilotSubtreeSafely(canonicalRoot, childPath);
      } else if (lst.isFile()) {
        await fsPromises.unlink(childPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        });
      } else {
        throw new AgentControlError(
          "unsupported",
          "Refusing to delete special file inside Copilot session directory",
        );
      }
    }
    await fsPromises.rmdir(targetDir).catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    });
  }

  private async cleanupCopilotSqliteIndexBestEffort(
    canonicalCopilotHome: string,
    nativeId: string,
  ): Promise<void> {
    const dbPath = path.join(canonicalCopilotHome, "session-store.db");
    let lst: fs.Stats;
    try {
      lst = await fsPromises.lstat(dbPath);
    } catch {
      return;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return;
    }
    try {
      const realDb = await fsPromises.realpath(dbPath);
      const rel = path.relative(canonicalCopilotHome, realDb);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        return;
      }
    } catch {
      return;
    }

    const getBuiltin = (
      process as unknown as {
        getBuiltinModule?: (id: string) => unknown;
      }
    ).getBuiltinModule;
    if (typeof getBuiltin !== "function") {
      return;
    }
    let sqlite:
      | {
          DatabaseSync?: new (location: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => {
              all: (...args: unknown[]) => Array<{ name?: unknown }>;
              run: (...args: unknown[]) => unknown;
            };
            close: () => void;
          };
        }
      | undefined;
    try {
      sqlite = getBuiltin("node:sqlite") as typeof sqlite;
    } catch {
      return;
    }
    if (typeof sqlite?.DatabaseSync !== "function") {
      return;
    }

    let db: InstanceType<NonNullable<typeof sqlite.DatabaseSync>> | undefined;
    try {
      db = new sqlite.DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 500");
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all();
      const tables = new Set<string>(
        rows
          .map((r) => (typeof r.name === "string" ? r.name : ""))
          .filter(Boolean),
      );
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const table of COPILOT_SQLITE_SESSION_ID_TABLES) {
          if (tables.has(table)) {
            db.prepare(`DELETE FROM "${table}" WHERE session_id = ?`).run(
              nativeId,
            );
          }
        }
        if (tables.has("sessions")) {
          db.prepare(`DELETE FROM "sessions" WHERE id = ?`).run(nativeId);
        }
        db.exec("COMMIT");
      } catch (txError) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw txError;
      }
    } catch (error) {
      logger.debug(
        `Best-effort Copilot session-store.db cleanup skipped for ${nativeId}:`,
        error,
      );
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  async deleteSession(
    nativeId: string,
    options?: DeleteSessionOptions,
  ): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (this.managed.hasClosingRuntime(nativeId)) {
      throw new AgentControlError(
        "session_busy",
        "Previous session process is still closing; wait a moment before delete",
      );
    }
    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.managed.hasForegroundTurn(nativeId)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot delete a session while a turn or pending request is active",
      );
    }
    if (
      this.renameChains.has(nativeId) ||
      this.configChains.has(nativeId) ||
      (this.activeConfigUpdates.get(nativeId)?.size ?? 0) > 0
    ) {
      throw new AgentControlError(
        "session_busy",
        "Another operation is currently in progress on this session",
      );
    }

    let canonicalCopilotHome: string;
    try {
      canonicalCopilotHome = await fsPromises.realpath(this.getCopilotHome());
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.createdSessions.has(nativeId)) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted events on disk yet",
          );
        }
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Copilot home directory before deletion",
      );
    }

    const sessionStateDir = path.join(canonicalCopilotHome, "session-state");
    let sessionStateIdentity: {
      canonicalDir: string;
      dev: bigint;
      ino: bigint;
    };
    try {
      sessionStateIdentity = await assertSafeDescendantDir(
        canonicalCopilotHome,
        sessionStateDir,
        this.platform,
      );
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.createdSessions.has(nativeId)) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted events on disk yet",
          );
        }
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Copilot session-state directory before deletion",
      );
    }

    let exactMatch: "exact" | "case_mismatch" | "missing";
    try {
      exactMatch = await checkExactCaseEntry(sessionStateDir, nativeId);
    } catch {
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Copilot session-state directory before deletion",
      );
    }
    if (exactMatch !== "exact") {
      if (exactMatch === "missing" && this.createdSessions.has(nativeId)) {
        throw new AgentControlError(
          "unsupported",
          "Session has no persisted events on disk yet",
        );
      }
      throw new AgentControlError("session_not_found", "Session not found");
    }

    const sessionDir = path.join(sessionStateDir, nativeId);
    let sessionDirIdentity: { canonicalDir: string; dev: bigint; ino: bigint };
    try {
      sessionDirIdentity = await assertSafeDescendantDir(
        sessionStateIdentity.canonicalDir,
        sessionDir,
        this.platform,
      );
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Copilot session directory before deletion",
      );
    }

    const eventsPath = path.join(sessionDir, "events.jsonl");
    let eventsStat: fs.Stats;
    try {
      eventsStat = await fsPromises.lstat(eventsPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.createdSessions.has(nativeId)) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted events on disk yet",
          );
        }
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Copilot session events.jsonl before deletion",
      );
    }
    if (eventsStat.isSymbolicLink() || !eventsStat.isFile()) {
      throw new AgentControlError(
        "unsupported",
        "Refusing to delete symlinked or non-regular Copilot events.jsonl",
      );
    }

    const lockBefore = await this.inspectExternalLockForDelete(
      nativeId,
      sessionDir,
    );
    if (lockBefore !== "unlocked") {
      throw new AgentControlError(
        "session_busy",
        lockBefore === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify Copilot external session locks before deletion",
      );
    }

    const hadRuntime = this.managed.hasRuntime(nativeId);
    if (hadRuntime) {
      if (this.managed.hasClosingRuntime(nativeId)) {
        throw new AgentControlError(
          "session_busy",
          "Previous session process is still closing; wait a moment before delete",
        );
      }
      if (
        (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
        this.managed.hasForegroundTurn(nativeId)
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn or pending request is active",
        );
      }
      const hasDiskEvents = eventsStat.size > 0;
      let polled = hasDiskEvents
        ? await this.pollSessionTail(nativeId, false).catch(() => false)
        : true;
      if (!polled && hasDiskEvents) {
        polled = await this.pollSessionTail(nativeId, false).catch(() => false);
      }
      if (this.managed.hasClosingRuntime(nativeId)) {
        throw new AgentControlError(
          "session_busy",
          "Previous session process is still closing; wait a moment before delete",
        );
      }
      if (
        (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
        this.managed.hasForegroundTurn(nativeId)
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn or pending request is active",
        );
      }
      const baselineUnverified =
        this.backgroundTrackers.get(nativeId)?.baselineUnverified === true ||
        this.backgroundTrackers.get(nativeId)?.postBaselineSkippedLines ===
          true;
      if (
        ((hasDiskEvents && !polled) || baselineUnverified) &&
        !options?.confirmBackgroundStop
      ) {
        throw new AgentControlError(
          "background_tasks_running",
          "Unable to verify Copilot background task state; confirm deletion to stop the managed runtime and remove the session",
        );
      }
      if (
        this.hasActiveManagedBackgroundWork(nativeId) &&
        !options?.confirmBackgroundStop
      ) {
        this.flushActivityUpdate(nativeId);
        throw new AgentControlError(
          "background_tasks_running",
          this.formatBackgroundTasksRunningMessage(nativeId),
        );
      }
    }

    const released = await this.managed.releaseIdleRuntime(nativeId, "delete", {
      silent: true,
      allowChildPending: Boolean(options?.confirmBackgroundStop),
    });
    const runtimeReleased = hadRuntime || released;
    const postOpts = runtimeReleased ? { runtimeReleased: true } : undefined;

    if (this.managed.hasClosingRuntime(nativeId)) {
      throw new AgentControlError(
        "session_busy",
        "Previous session process is still closing; wait a moment before delete",
        postOpts,
      );
    }
    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.managed.hasForegroundTurn(nativeId)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot delete a session while a turn or pending request is active",
        postOpts,
      );
    }

    const lockAfter = await this.inspectExternalLockForDelete(
      nativeId,
      sessionDir,
    );
    if (lockAfter !== "unlocked") {
      throw new AgentControlError(
        "session_busy",
        lockAfter === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify Copilot external session locks before deletion",
        postOpts,
      );
    }

    // Two-phase removal:
    // (a) Remove non-critical companion entries while preserving `events.jsonl`,
    //     `workspace.yaml`, and all `COPILOT_LOCK_FILE_PATTERN` files.
    try {
      await reverifyDirIdentity(
        sessionStateIdentity.canonicalDir,
        sessionDir,
        sessionDirIdentity,
        this.platform,
      );
      const entries = await fsPromises.readdir(sessionDir, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (
          entry.name === "events.jsonl" ||
          entry.name === "workspace.yaml" ||
          COPILOT_LOCK_FILE_PATTERN.test(entry.name)
        ) {
          continue;
        }
        const entryPath = path.join(sessionDir, entry.name);
        let lst: fs.Stats;
        try {
          lst = await fsPromises.lstat(entryPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
          throw err;
        }
        if (lst.isSymbolicLink()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to delete symlink inside Copilot session directory",
            postOpts,
          );
        }
        if (lst.isDirectory()) {
          await this.removeCopilotSubtreeSafely(
            sessionDirIdentity.canonicalDir,
            entryPath,
          );
        } else if (lst.isFile()) {
          await fsPromises.unlink(entryPath).catch((err) => {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
              throw err;
            }
          });
        } else {
          throw new AgentControlError(
            "unsupported",
            "Refusing to delete special file inside Copilot session directory",
            postOpts,
          );
        }
      }

      // (b) Re-read directory and abort with 409 if anything remains besides
      //     `events.jsonl`, `workspace.yaml`, an idle 0-byte `.workspace-fork.lock`,
      //     and confirmed-dead (ESRCH) numeric `inuse.<pid>.(lock|hold)` files.
      await reverifyDirIdentity(
        sessionStateIdentity.canonicalDir,
        sessionDir,
        sessionDirIdentity,
        this.platform,
      );
      const probedForkLockIdentities = new Map<
        string,
        { dev: bigint; ino: bigint }
      >();
      const postLock = await this.inspectExternalLockForDelete(
        nativeId,
        sessionDir,
        probedForkLockIdentities,
      );
      if (postLock !== "unlocked") {
        throw new AgentControlError(
          "session_busy",
          postLock === "locked"
            ? BUSY_LOCK_REASON
            : "Unable to verify Copilot external session locks before deletion",
          postOpts,
        );
      }
      const remaining = await fsPromises.readdir(sessionDir);
      const removableLockFiles: string[] = [];
      for (const name of remaining) {
        if (name === "events.jsonl" || name === "workspace.yaml") {
          continue;
        }
        if (name.toLowerCase() === ".workspace-fork.lock") {
          // `postLock` already probed `.workspace-fork.lock` (including slow macOS `lsof`);
          // require the exact `(dev, ino)` identity probed above so a newly created or
          // replaced lock file cannot slip past without widening the post-`readdir` window.
          const probedIdentity = probedForkLockIdentities.get(name);
          if (!probedIdentity) {
            throw new AgentControlError(
              "session_busy",
              "Session directory changed during deletion; aborting",
              postOpts,
            );
          }
          let forkStat: fs.BigIntStats;
          try {
            forkStat = await fsPromises.lstat(path.join(sessionDir, name), {
              bigint: true,
            });
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
              continue;
            }
            throw new AgentControlError(
              "session_busy",
              "Unable to verify Copilot external session locks before deletion",
              postOpts,
            );
          }
          if (
            !forkStat.isFile() ||
            forkStat.size !== 0n ||
            forkStat.dev !== probedIdentity.dev ||
            forkStat.ino !== probedIdentity.ino
          ) {
            throw new AgentControlError(
              "session_busy",
              "Session directory changed during deletion; aborting",
              postOpts,
            );
          }
          removableLockFiles.push(name);
          continue;
        }
        const match = INUSE_LOCK_OR_HOLD_PATTERN.exec(name);
        if (!match) {
          throw new AgentControlError(
            "session_busy",
            "Session directory changed during deletion; aborting",
            postOpts,
          );
        }
        const pid = Number(match[1]);
        if (
          !Number.isSafeInteger(pid) ||
          pid <= 0 ||
          this.isPidAliveForDelete(pid) !== "dead"
        ) {
          throw new AgentControlError(
            "session_busy",
            BUSY_LOCK_REASON,
            postOpts,
          );
        }
        removableLockFiles.push(name);
      }

      // (c) Unlink `events.jsonl` as the commit point.
      const finalEventsStat = await fsPromises
        .lstat(eventsPath)
        .catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            return undefined;
          }
          throw err;
        });
      if (finalEventsStat) {
        if (finalEventsStat.isSymbolicLink() || !finalEventsStat.isFile()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to delete symlinked or non-regular Copilot events.jsonl",
            postOpts,
          );
        }
        await fsPromises.unlink(eventsPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        });
      }

      // Post-commit cleanup: best-effort remove `workspace.yaml`, idle/dead
      // lock files, and non-recursive `rmdir` on the session directory.
      for (const name of ["workspace.yaml", ...removableLockFiles]) {
        const target = path.join(sessionDir, name);
        try {
          const lst = await fsPromises.lstat(target, { bigint: true });
          const isForkLock = name.toLowerCase() === ".workspace-fork.lock";
          const probedIdentity = isForkLock
            ? probedForkLockIdentities.get(name)
            : undefined;
          const identityMatches =
            !isForkLock ||
            (lst.size === 0n &&
              probedIdentity !== undefined &&
              lst.dev === probedIdentity.dev &&
              lst.ino === probedIdentity.ino);
          if (lst.isFile() && !lst.isSymbolicLink() && identityMatches) {
            await fsPromises.unlink(target);
          }
        } catch (cleanupErr) {
          if ((cleanupErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
            logger.debug(
              `Post-commit Copilot cleanup failed for ${target}:`,
              cleanupErr,
            );
          }
        }
      }
      try {
        await fsPromises.rmdir(sessionDir);
      } catch (rmdirErr) {
        if ((rmdirErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
          logger.debug(
            `Post-commit Copilot rmdir failed for ${sessionDir}:`,
            rmdirErr,
          );
        }
      }
    } catch (error) {
      if (error instanceof AgentControlError) {
        if (runtimeReleased && !error.runtimeReleased) {
          throw new AgentControlError(error.code, error.message, postOpts);
        }
        throw error;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? `Failed to delete Copilot session: ${error.message}`
          : "Failed to delete Copilot session",
        postOpts,
      );
    }

    await this.cleanupCopilotSqliteIndexBestEffort(
      canonicalCopilotHome,
      nativeId,
    );

    this.deleteGeneration.set(
      nativeId,
      (this.deleteGeneration.get(nativeId) ?? 0) + 1,
    );
    this.activeTails.delete(nativeId);
    this.pendingTails.delete(nativeId);
    this.taskProjection.delete(nativeId);
    this.clearSessionActivityEmitTimer(nativeId);
    this.lastEmittedActivityBySession.delete(nativeId);
    this.clearChildTaskTails(nativeId);
    this.viewedNativeIds.delete(nativeId);
    this.lastEmittedState.delete(nativeId);
    this.emittedVisibleSessions.delete(nativeId);
    this.createdSessions.delete(nativeId);
    this.stagedCreatedSessions.delete(nativeId);
    this.lastErrorBySession.delete(nativeId);
    this.extraOwnedPidsBySession.delete(nativeId);
    this.pendingConfigOverrides.delete(nativeId);
    this.pendingDispatchConsume.delete(nativeId);
    this.confirmedLivePermission.delete(nativeId);
    this.unconfirmedReplayConfig.delete(nativeId);
    this.idleConfigs.forget(nativeId);
    this.acpConfigBySession.delete(nativeId);
    this.clearBackgroundRuntimeTracker(nativeId);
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
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    await this.assertNotCaseMismatchedMutation(nativeId);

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
        this.managed.hasForegroundTurn(nativeId)
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot rename while a turn is running; wait for completion first",
        );
      }
      const externalLock = await this.inspectExternalLock(nativeId);
      if (externalLock.busy) {
        this.emitSessionUpdateSafely("renameSession", nativeId);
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

    const { session: updated, tail: updatedTail } =
      await this.buildSessionSnapshotWithTail(nativeId);
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (!this.shouldHideUnreadableSession(nativeId, updatedTail)) {
      const fingerprint = this.computeSessionFingerprint(updated);
      this.lastEmittedState.set(nativeId, fingerprint);
      this.emittedVisibleSessions.add(nativeId);
      this.lastEmittedActivityBySession.set(
        nativeId,
        updated.activity ? { ...updated.activity } : undefined,
      );
      const currentActivity = this.computeSessionActivitySummary(nativeId);
      if (activitySummariesEqual(updated.activity, currentActivity)) {
        this.clearSessionActivityEmitTimer(nativeId);
        const bgState = this.backgroundTrackers.get(nativeId);
        if (bgState) {
          bgState.lastEmittedActivity = updated.activity
            ? { ...updated.activity }
            : undefined;
        }
      }
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: updated.id,
        session: updated,
      });
    }
    return updated;
  }

  watchSession(nativeId: string): void {
    if (!isSafeNativeId(nativeId)) {
      return;
    }
    this.viewedNativeIds.add(nativeId);
    if (this.watching) {
      void this.ensureTail(nativeId)
        .then((tail) => {
          if (tail) {
            return this.pollTail(tail, true);
          }
        })
        .catch((err) => {
          this.logSessionReadError("watchSession", nativeId, err);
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
    this.watchingSince = Date.now();
    this.ensureSessionStateWatcher();

    void this.triggerRescan().catch((err) => {
      logger.debug("CopilotDriver rescan error:", err);
    });
    this.pollTimer = setInterval(() => {
      void this.triggerRescan().catch((err) => {
        logger.debug("CopilotDriver rescan error:", err);
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  private ensureSessionStateWatcher(): void {
    if (!this.watching || this.dirWatcher) {
      return;
    }
    const sessionStateDir = path.join(this.getCopilotHome(), "session-state");
    try {
      if (fs.existsSync(sessionStateDir)) {
        this.dirWatcher = fs.watch(sessionStateDir, () => {
          void this.triggerRescan().catch((err) => {
            logger.debug("CopilotDriver rescan error:", err);
          });
        });
        this.dirWatcher.on("error", (err) => {
          logger.debug("CopilotDriver directory watcher error:", err);
          this.dirWatcher = undefined;
        });
      }
    } catch (err) {
      logger.debug("CopilotDriver failed to watch session-state dir:", err);
    }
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
    for (const nativeId of Array.from(this.activeTails.keys())) {
      if (!this.managed.hasRuntime(nativeId)) {
        this.taskProjection.delete(nativeId);
      }
    }
    for (const timer of this.activityEmitTimers.values()) {
      clearTimeout(timer);
    }
    this.activityEmitTimers.clear();
    this.lastEmittedActivityBySession.clear();
    this.clearChildTaskTails();
    this.activeTails.clear();
    this.lastEmittedState.clear();
    this.emittedVisibleSessions.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const client of Array.from(this.probeClients)) {
      client.close();
    }
    this.probeClients.clear();
    this.configProbeInFlight = undefined;
    if (this.connector) {
      this.connector.onChange = undefined;
      this.connector.reset();
    }
    this.managed.dispose();
    this.extraOwnedPidsBySession.clear();
    this.stagedCreatedSessions.clear();
    this.createdSessions.clear();
    this.lastErrorBySession.clear();
    this.pendingTails.clear();
    this.pendingConfigOverrides.clear();
    this.pendingDispatchConsume.clear();
    this.confirmedLivePermission.clear();
    this.unconfirmedReplayConfig.clear();
    this.idleConfigs.clear();
    this.acpConfigBySession.clear();
    for (const id of Array.from(this.backgroundTrackers.keys())) {
      this.clearBackgroundRuntimeTracker(id);
    }
    this.taskProjection.clear();
    this.latestAcpCatalog = undefined;
    this.loggedSnapshotErrors.clear();
    this.stopWatching();
  }

  private applyParsedCopilotConfigState(
    nativeId: string,
    parsed: ParsedAcpSessionConfigState,
    captureDefaultCurrent: boolean,
  ): boolean {
    const hasAnyOptions =
      parsed.models.length > 0 ||
      parsed.efforts.length > 0 ||
      parsed.permissionModes.length > 0;
    const hasAnyCurrent = Boolean(
      parsed.current &&
      (parsed.current.model !== undefined ||
        parsed.current.effort !== undefined ||
        parsed.current.permissionMode !== undefined),
    );
    if (hasAnyOptions) {
      this.acpConfigBySession.set(nativeId, parsed);
      this.recordSharedCatalog(parsed, captureDefaultCurrent);
      return true;
    }
    if (hasAnyCurrent) {
      const existing = this.acpConfigBySession.get(nativeId);
      this.acpConfigBySession.set(nativeId, {
        models: existing?.models ?? this.latestAcpCatalog?.models.slice() ?? [],
        efforts:
          existing?.efforts ?? this.latestAcpCatalog?.efforts.slice() ?? [],
        permissionModes:
          existing?.permissionModes ??
          this.latestAcpCatalog?.permissionModes.slice() ??
          [],
        current: mergeConfigValues(existing?.current, parsed.current) ?? {},
        configIds: existing?.configIds ?? parsed.configIds,
      });
      return true;
    }
    return false;
  }

  private applyCopilotConfigUpdate(
    nativeId: string,
    update: Record<string, unknown>,
    emitUpdate: boolean,
  ): void {
    if (Array.isArray(update.configOptions)) {
      const parsed = parseAcpConfigOptionsList(update.configOptions, {
        permissionConfigId: "allow_all",
        markDangerousValues: COPILOT_DANGEROUS_PERMISSION_VALUES,
      });
      if (this.applyParsedCopilotConfigState(nativeId, parsed, false)) {
        if (emitUpdate) {
          this.emitSessionUpdateSafely("configUpdate", nativeId);
        }
      }
    }
  }

  private async hasDisplayableDiskSession(nativeId: string): Promise<boolean> {
    const tail = await this.ensureTail(nativeId);
    if (!tail) {
      return false;
    }
    await this.pollTail(tail, false);
    const workspaceMeta = await this.readWorkspaceMeta(nativeId);
    return (
      Boolean(workspaceMeta.name) ||
      tail.events.some(
        (e) =>
          e.type === "user_message" ||
          e.type === "assistant_text" ||
          e.type === "tool_call",
      )
    );
  }

  private async handlePostRuntimeClose(
    nativeId: string,
    terminalError?: string,
    silent = false,
    preserveFileless = false,
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (preserveFileless) {
      // Preserve fileless metadata while still re-emitting when the closing
      // guard finishes so `capabilities.configureSession` recovers from false.
      if (!this.managed.hasRuntime(nativeId)) {
        this.lastEmittedState.delete(nativeId);
        await this.emitSessionUpdate(nativeId);
      }
      return;
    }
    const hasDisk = await this.hasDisplayableDiskSession(nativeId);
    if (this.disposed || this.managed.hasRuntime(nativeId)) {
      return;
    }
    this.stagedCreatedSessions.delete(nativeId);
    if (!hasDisk) {
      const wasCreated = this.createdSessions.delete(nativeId);
      this.activeTails.delete(nativeId);
      this.lastErrorBySession.delete(nativeId);
      this.lastEmittedState.delete(nativeId);
      const wasVisible = this.emittedVisibleSessions.delete(nativeId);
      if ((wasCreated || wasVisible) && !silent) {
        this.lastEmittedActivityBySession.delete(nativeId);
        this.onSessionCb?.({
          type: "session_removed",
          sessionId: makeSessionId(this.id, nativeId),
          ...(terminalError ? { reason: terminalError } : {}),
        });
      }
      return;
    }
    if (terminalError) {
      this.lastErrorBySession.set(nativeId, terminalError);
    }
    this.lastEmittedState.delete(nativeId);
    if (!silent) {
      await this.emitSessionUpdate(nativeId);
    }
  }

  private recordSharedCatalog(
    parsed: ParsedAcpSessionConfigState,
    captureDefaultCurrent: boolean,
  ): void {
    const prev = this.latestAcpCatalog;
    this.latestAcpCatalog = {
      models:
        parsed.models.length > 0 ? parsed.models.slice() : (prev?.models ?? []),
      efforts:
        parsed.efforts.length > 0
          ? parsed.efforts.slice()
          : (prev?.efforts ?? []),
      permissionModes:
        parsed.permissionModes.length > 0
          ? parsed.permissionModes.slice()
          : (prev?.permissionModes ?? []),
      defaultCurrent: captureDefaultCurrent
        ? mergeConfigValues(parsed.current)
        : prev?.defaultCurrent,
      fetchedAt: Date.now(),
    };
  }

  private consumePendingOverrides(
    nativeId: string,
    applied: SessionConfig,
    options?: { clearStaleEffort?: boolean },
  ): void {
    const prev = this.pendingConfigOverrides.get(nativeId);
    if (!prev) {
      return;
    }
    const remaining: SessionConfig = { ...prev };
    if (applied.model !== undefined) {
      delete remaining.model;
    }
    if (applied.effort !== undefined || options?.clearStaleEffort) {
      delete remaining.effort;
    }
    if (applied.permissionMode !== undefined) {
      delete remaining.permissionMode;
    }
    if (Object.keys(remaining).length === 0) {
      this.pendingConfigOverrides.delete(nativeId);
    } else {
      this.pendingConfigOverrides.set(nativeId, remaining);
    }
  }

  private async persistPreTurnForkModeIfNeeded(
    nativeId: string,
    mode: string,
    options?: { downgradesOnly?: boolean },
  ): Promise<void> {
    const wsMeta = await this.readWorkspaceMeta(nativeId);
    if (!wsMeta.forkedFrom && !wsMeta.forkSafeMode) {
      return;
    }
    const tail = await this.requireVerifiedForkTail(nativeId);
    if (!this.isPreTurnForkWorkspace(wsMeta, tail)) {
      return;
    }
    if (wsMeta.forkExplicitMode === mode) {
      return;
    }
    if (
      options?.downgradesOnly &&
      !isCopilotPermissionDowngrade(
        mode,
        wsMeta.forkExplicitMode,
        wsMeta.forkSafeMode,
      )
    ) {
      return;
    }
    await this.persistCopilotForkExplicitMode(nativeId, mode);
  }

  private async applyCopilotAcpConfigPatch(
    nativeId: string,
    client: AcpClient,
    patch: UpdateSessionConfigInput,
    appliedOut: SessionConfig = {},
    failureState?: { failedField?: keyof SessionConfig },
  ): Promise<SessionConfig> {
    const applyOne = async (configId: string, value: string) => {
      // Apply `res.configOptions` synchronously inside `onResult` (wire receive order)
      // so a newer `session/update` notification in the same stdout chunk can never
      // be overwritten when this `await` resumes on a later microtask.
      await client.setConfigOption({
        sessionId: nativeId,
        configId,
        value,
        onResult: (res) => {
          if (Array.isArray(res.configOptions)) {
            const parsed = parseAcpConfigOptionsList(res.configOptions, {
              permissionConfigId: "allow_all",
              markDangerousValues: COPILOT_DANGEROUS_PERMISSION_VALUES,
            });
            this.applyParsedCopilotConfigState(nativeId, parsed, false);
          }
        },
      });
    };

    if (patch.model !== undefined) {
      if (failureState) {
        failureState.failedField = "model";
      }
      await applyOne("model", patch.model);
      const effectiveModel =
        this.acpConfigBySession.get(nativeId)?.current?.model;
      if (effectiveModel !== undefined && effectiveModel !== patch.model) {
        throw new AgentControlError(
          "unsupported",
          `Copilot failed to confirm model "${patch.model}" (effective: ${effectiveModel})`,
        );
      }
      appliedOut.model = patch.model;
      if (failureState) {
        failureState.failedField = undefined;
      }
    }
    if (patch.effort !== undefined) {
      if (failureState) {
        failureState.failedField = "effort";
      }
      await applyOne("reasoning_effort", patch.effort);
      const effectiveEffort =
        this.acpConfigBySession.get(nativeId)?.current?.effort;
      if (effectiveEffort !== undefined && effectiveEffort !== patch.effort) {
        throw new AgentControlError(
          "unsupported",
          `Copilot failed to confirm reasoning effort "${patch.effort}" (effective: ${effectiveEffort})`,
        );
      }
      appliedOut.effort = patch.effort;
      if (failureState) {
        failureState.failedField = undefined;
      }
    }
    if (patch.permissionMode !== undefined) {
      if (failureState) {
        failureState.failedField = "permissionMode";
      }
      await applyOne("allow_all", patch.permissionMode);
      const effectivePerm =
        this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
      if (effectivePerm !== patch.permissionMode) {
        throw new AgentControlError(
          "unsupported",
          `Copilot failed to confirm permission mode "${patch.permissionMode}" (effective: ${effectivePerm ?? "unknown"})`,
        );
      }
      appliedOut.permissionMode = patch.permissionMode;
      if (failureState) {
        failureState.failedField = undefined;
      }
    }
    return appliedOut;
  }

  private async probeCopilotCatalog(): Promise<
    CopilotSharedCatalog | undefined
  > {
    const now = Date.now();
    if (
      this.latestAcpCatalog &&
      this.latestAcpCatalog.models.length > 0 &&
      now - this.latestAcpCatalog.fetchedAt < CONFIG_CATALOG_CACHE_MS
    ) {
      return this.latestAcpCatalog;
    }
    if (now - this.configProbeFailedAt < CONFIG_CATALOG_FAILURE_BACKOFF_MS) {
      return this.latestAcpCatalog;
    }
    if (this.configProbeInFlight) {
      return this.configProbeInFlight;
    }

    const probeTask = (async (): Promise<CopilotSharedCatalog | undefined> => {
      if (this.disposed) {
        return undefined;
      }
      let tempHome: string | undefined;
      let probeClient: AcpClient | undefined;
      let createdSessionId: string | undefined;
      try {
        if (this.createTransportFn) {
          probeClient = new AcpClient({
            label: "copilot:catalog",
            transport: this.createTransportFn("__catalog__", os.tmpdir()),
            clientCapabilitiesMeta: COPILOT_ACP_META,
          });
        } else {
          // Use an isolated temporary COPILOT_HOME so `session/new` never writes
          // into the user's real `~/.copilot/session-state` or acquires session locks.
          tempHome = await fsPromises.mkdtemp(
            path.join(os.tmpdir(), "am-copilot-catalog-"),
          );
          const realConfigPath = path.join(
            this.getCopilotHome(),
            "config.json",
          );
          try {
            const st = await fsPromises.lstat(realConfigPath);
            if (st.isFile() && !st.isSymbolicLink()) {
              await fsPromises.copyFile(
                realConfigPath,
                path.join(tempHome, "config.json"),
              );
            }
          } catch {
            // Optional config.json — Copilot still serves catalog defaults without it.
          }
          const spawnSpec = buildCliSpawnSpec(this.copilotCommand, ["--acp"], {
            cwd: os.tmpdir(),
            platform: this.platform,
            setEnv: { COPILOT_HOME: tempHome },
          });
          probeClient = new AcpClient({
            label: "copilot:catalog",
            spawnSpec,
            clientCapabilitiesMeta: COPILOT_ACP_META,
            controlTimeoutMs: 15_000,
          });
        }

        this.probeClients.add(probeClient);
        await probeClient.initialize();
        if (this.disposed) {
          return undefined;
        }
        const newRes = await probeClient.newSession({
          cwd: os.tmpdir(),
          mcpServers: [],
        });
        createdSessionId = asString(newRes.sessionId);
        const parsed = parseAcpLoadConfigState(newRes, {
          permissionConfigId: "allow_all",
          markDangerousValues: COPILOT_DANGEROUS_PERMISSION_VALUES,
        });
        if (
          !this.disposed &&
          (parsed.models.length > 0 ||
            parsed.efforts.length > 0 ||
            parsed.permissionModes.length > 0)
        ) {
          this.recordSharedCatalog(parsed, true);
          if (parsed.models.length === 0) {
            this.configProbeFailedAt = Date.now();
          }
          return this.latestAcpCatalog;
        }
        this.configProbeFailedAt = Date.now();
        return this.latestAcpCatalog;
      } catch (error) {
        this.configProbeFailedAt = Date.now();
        logger.debug("Copilot isolated catalog probe failed:", error);
        return this.latestAcpCatalog;
      } finally {
        if (probeClient) {
          if (createdSessionId) {
            await probeClient
              .closeSession(createdSessionId)
              .catch(() => undefined);
          }
          this.probeClients.delete(probeClient);
          probeClient.close();
        }
        if (tempHome) {
          await fsPromises
            .rm(tempHome, { recursive: true, force: true })
            .catch(() => undefined);
        }
      }
    })().finally(() => {
      if (this.configProbeInFlight === probeTask) {
        this.configProbeInFlight = undefined;
      }
    });

    this.configProbeInFlight = probeTask;
    return probeTask;
  }

  async getConfigOptions(nativeId?: string): Promise<SessionConfigOptions> {
    const crossOs = await this.isCrossOsHomeCanonical();
    const cliAvailable =
      Boolean(this.createTransportFn) || (await this.isCliAvailableCached());
    let session: UnifiedSession | undefined;
    if (nativeId) {
      session = await this.buildSessionSnapshot(nativeId);
    }

    const sessionCatalog = nativeId
      ? this.acpConfigBySession.get(nativeId)
      : undefined;
    let sharedCatalog = this.latestAcpCatalog;

    // Discover the shared model/effort/permission catalog via an isolated
    // `session/new` probe whenever we don't yet have a fresh catalog.
    if (
      (!sessionCatalog || sessionCatalog.models.length === 0) &&
      (!sharedCatalog ||
        sharedCatalog.models.length === 0 ||
        Date.now() - sharedCatalog.fetchedAt >= CONFIG_CATALOG_CACHE_MS) &&
      !crossOs &&
      cliAvailable &&
      !this.disposed
    ) {
      sharedCatalog = (await this.probeCopilotCatalog()) ?? sharedCatalog;
    }

    // Never leak another session's `current` config into a different session:
    // session-scoped calls use only that session's live ACP state + snapshot,
    // while agent-level calls (`nativeId === undefined`) use the probe default.
    const current = nativeId
      ? applySessionSelection(sessionCatalog?.current, session?.config)
      : mergeConfigValues(sharedCatalog?.defaultCurrent);

    const rawModels =
      sessionCatalog && sessionCatalog.models.length > 0
        ? sessionCatalog.models
        : (sharedCatalog?.models ?? []);
    const models = rawModels.slice();
    if (current?.model && !models.some((m) => m.value === current.model)) {
      models.unshift({ value: current.model, label: current.model });
    }
    const selectedModelMeta = current?.model
      ? models.find((m) => m.value === current.model)
      : undefined;
    const pendingModelDiffers = Boolean(
      sessionCatalog &&
      current?.model &&
      sessionCatalog.current?.model &&
      current.model !== sessionCatalog.current.model,
    );
    const rawEfforts = pendingModelDiffers
      ? selectedModelMeta?.supportedEfforts !== undefined
        ? selectedModelMeta.supportedEfforts.map((value) => ({
            value,
            label: formatEffortLabel(value),
          }))
        : []
      : sessionCatalog && sessionCatalog.efforts.length > 0
        ? sessionCatalog.efforts
        : sharedCatalog && sharedCatalog.efforts.length > 0
          ? sharedCatalog.efforts
          : COPILOT_FALLBACK_EFFORTS;
    const efforts = rawEfforts.slice();
    if (
      !pendingModelDiffers &&
      current?.effort &&
      !efforts.some((e) => e.value === current.effort)
    ) {
      efforts.push({
        value: current.effort,
        label: formatEffortLabel(current.effort),
      });
    }
    const rawPermissions =
      sessionCatalog && sessionCatalog.permissionModes.length > 0
        ? sessionCatalog.permissionModes
        : sharedCatalog && sharedCatalog.permissionModes.length > 0
          ? sharedCatalog.permissionModes
          : COPILOT_FALLBACK_PERMISSION_MODES;
    const permissionModes = rawPermissions.slice();

    const canConfigure = session
      ? session.capabilities.configureSession
      : !crossOs && cliAvailable;

    return {
      models,
      efforts,
      permissionModes,
      ...(current ? { current } : {}),
      editable: {
        model: canConfigure && models.length > 0,
        effort: canConfigure && efforts.length > 0,
        permissionMode: canConfigure && permissionModes.length > 0,
      },
    };
  }

  async updateSessionConfig(
    nativeId: string,
    patch: UpdateSessionConfigInput,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (
      patch.permissionMode !== undefined &&
      !COPILOT_VALID_PERMISSION_VALUES.has(patch.permissionMode)
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Copilot permission mode "${patch.permissionMode}"`,
      );
    }
    let normalizedEffort: string | undefined;
    if (patch.effort !== undefined) {
      normalizedEffort = patch.effort.toLowerCase();
      if (!COPILOT_VALID_EFFORT_VALUES.has(normalizedEffort)) {
        throw new AgentControlError(
          "unsupported",
          `Unsupported Copilot reasoning effort "${patch.effort}"`,
        );
      }
    }
    const normalizedPatch: UpdateSessionConfigInput = {
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(normalizedEffort !== undefined ? { effort: normalizedEffort } : {}),
      ...(patch.permissionMode !== undefined
        ? { permissionMode: patch.permissionMode }
        : {}),
    };
    // Register into `configChains` / `activeConfigUpdates` synchronously BEFORE
    // any await so a concurrent `sendMessage` / queue auto-drain cannot slip
    // ahead of an in-flight mid-turn permission downgrade.
    const prev = this.configChains.get(nativeId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.performUpdateSessionConfig(nativeId, normalizedPatch));
    this.configChains.set(nativeId, run);
    let activeSet = this.activeConfigUpdates.get(nativeId);
    if (!activeSet) {
      activeSet = new Set();
      this.activeConfigUpdates.set(nativeId, activeSet);
    }
    activeSet.add(run);
    try {
      return await run;
    } finally {
      activeSet.delete(run);
      if (activeSet.size === 0) {
        this.activeConfigUpdates.delete(nativeId);
      }
      if (this.configChains.get(nativeId) === run) {
        this.configChains.delete(nativeId);
      }
    }
  }

  private async performUpdateSessionConfig(
    nativeId: string,
    patch: UpdateSessionConfigInput,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Copilot driver has been disposed",
      );
    }
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    await this.assertNotCaseMismatchedMutation(nativeId);
    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.managed.isTransitioning(nativeId) ||
      this.managed.getPendingInteractions(nativeId).length > 0
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is starting or waiting for input; wait for completion first",
      );
    }
    const externalLock = await this.inspectExternalLock(nativeId);
    if (externalLock.busy) {
      this.managed.retireIdleForExternalLock(nativeId);
      this.clearElevatedPendingOnExternalLock(nativeId);
      this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }

    const existingSnap = await this.buildSessionSnapshot(nativeId);
    if (!existingSnap) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.managed.isTransitioning(nativeId) ||
      this.managed.getPendingInteractions(nativeId).length > 0
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is starting or waiting for input; wait for completion first",
      );
    }

    const appliedLive: SessionConfig = {};
    const runtime = this.managed.getRuntime(nativeId);
    if (
      existingSnap.status === "waiting_approval" ||
      existingSnap.status === "waiting_question" ||
      (existingSnap.status === "running" && !runtime)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is waiting for input or running externally; wait for completion first",
      );
    }
    const isRunningTurn = Boolean(
      runtime && (runtime.turnInFlight || runtime.status === "running"),
    );
    let activeApply: { applied: true; result: void } | { applied: false } = {
      applied: false,
    };
    if (!isRunningTurn) {
      const existingPending = this.pendingConfigOverrides.get(nativeId);
      const livePatch = applySessionSelection(existingPending, patch) ?? patch;
      if (
        livePatch.permissionMode !== undefined &&
        this.managed.hasRuntime(nativeId)
      ) {
        const wsMeta = await this.readWorkspaceMeta(nativeId);
        if (wsMeta.forkedFrom || wsMeta.forkSafeMode) {
          await this.requireVerifiedForkTail(nativeId);
        }
      }
      const preRequestPerm =
        this.confirmedLivePermission.get(nativeId) ??
        this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
      const failureState: { failedField?: keyof SessionConfig } = {};
      try {
        activeApply = await this.managed.withActiveClient(
          nativeId,
          async (client) => {
            await this.applyCopilotAcpConfigPatch(
              nativeId,
              client,
              livePatch,
              appliedLive,
              failureState,
            );
          },
        );
      } catch (error) {
        const ambiguousPermTimeout =
          failureState.failedField === "permissionMode" &&
          error instanceof AcpRpcError &&
          error.timedOut === true;
        const runtimeClosed = !this.managed.hasRuntime(nativeId);
        if (ambiguousPermTimeout || runtimeClosed) {
          delete appliedLive.model;
          delete appliedLive.effort;
          delete appliedLive.permissionMode;
          if (ambiguousPermTimeout) {
            if (preRequestPerm === "off") {
              this.confirmedLivePermission.set(nativeId, "off");
            }
            await this.managed
              .releaseIdleRuntime(
                nativeId,
                "closing runtime after timed-out permission update",
                { silent: true, preserveFileless: true },
              )
              .catch(() => undefined);
          }
          if (
            runtimeClosed &&
            !ambiguousPermTimeout &&
            !(error instanceof AgentControlError) &&
            !(error instanceof AcpRpcError && typeof error.code === "number")
          ) {
            failureState.failedField = undefined;
          }
        }
        const toConsume: SessionConfig = { ...appliedLive };
        if (
          failureState.failedField &&
          patch[failureState.failedField] === undefined &&
          existingPending?.[failureState.failedField] !== undefined
        ) {
          toConsume[failureState.failedField] =
            existingPending[failureState.failedField];
        }
        if (Object.keys(toConsume).length > 0) {
          this.consumePendingOverrides(nativeId, toConsume, {
            clearStaleEffort:
              appliedLive.model !== undefined && patch.effort === undefined,
          });
          await this.pollSessionTail(nativeId, true).catch(() => undefined);
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
        }
        if (ambiguousPermTimeout && preRequestPerm === "off") {
          const revision = this.getCopilotIdleRevision(nativeId);
          this.idleConfigs.remember(nativeId, revision, {
            permissionMode: "off",
          });
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
        }
        if (error instanceof AgentControlError) {
          throw error;
        }
        throw new AgentControlError(
          "unsupported",
          error instanceof Error
            ? error.message
            : "Failed to apply Copilot configuration change",
        );
      }
    }

    if (activeApply.applied) {
      // Refresh disk tail in case `session/set_config_option` wrote a `session.model_change` event.
      await this.pollSessionTail(nativeId, true).catch(() => undefined);
      const liveRuntime = this.managed.getRuntime(nativeId);
      if (!liveRuntime) {
        const restored = applySessionSelection(
          this.pendingConfigOverrides.get(nativeId),
          appliedLive,
        );
        if (restored) {
          this.pendingConfigOverrides.set(nativeId, restored);
        }
      } else {
        const postPatchLock = await this.inspectExternalLock(nativeId);
        if (postPatchLock.busy) {
          const restored = applySessionSelection(
            this.pendingConfigOverrides.get(nativeId),
            appliedLive,
          );
          if (restored) {
            this.pendingConfigOverrides.set(nativeId, restored);
          }
          this.managed.retireIdleForExternalLock(nativeId);
          this.clearElevatedPendingOnExternalLock(nativeId);
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }
        const expectedLivePerm = appliedLive.permissionMode;
        if (expectedLivePerm !== undefined) {
          const finalPerm =
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
          if (finalPerm !== expectedLivePerm) {
            const toConsume: SessionConfig = { ...appliedLive };
            delete toConsume.permissionMode;
            if (Object.keys(toConsume).length > 0) {
              this.consumePendingOverrides(nativeId, toConsume, {
                clearStaleEffort:
                  appliedLive.model !== undefined && patch.effort === undefined,
              });
            }
            const nextPending = applySessionSelection(
              this.pendingConfigOverrides.get(nativeId),
              { permissionMode: expectedLivePerm },
            );
            if (nextPending) {
              this.pendingConfigOverrides.set(nativeId, nextPending);
            }
            this.lastEmittedState.delete(nativeId);
            this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
            throw new AgentControlError(
              "unsupported",
              `Copilot permission mode reverted to "${finalPerm ?? "unknown"}" (expected "${expectedLivePerm}")`,
            );
          }
          // Persist pre-turn fork mode as the LAST step that can fail, only
          // after live RPC confirmation, tail poll, lock recheck, and sync mode
          // verification all succeeded.
          try {
            await this.persistPreTurnForkModeIfNeeded(
              nativeId,
              expectedLivePerm,
            );
          } catch (persistErr) {
            await this.managed
              .releaseIdleRuntime(
                nativeId,
                "closing runtime after failed fork mode persistence",
                { silent: true },
              )
              .catch(() => undefined);
            throw persistErr;
          }
        }
        if (this.managed.hasRuntime(nativeId)) {
          this.consumePendingOverrides(nativeId, appliedLive, {
            clearStaleEffort:
              appliedLive.model !== undefined && patch.effort === undefined,
          });
          if (expectedLivePerm !== undefined) {
            this.confirmedLivePermission.set(nativeId, expectedLivePerm);
          }
        } else {
          // Idle child exited during `persistPreTurnForkModeIfNeeded`: restore
          // all applied fields so the replacement child replays them.
          const restored = applySessionSelection(
            this.pendingConfigOverrides.get(nativeId),
            appliedLive,
          );
          if (restored) {
            this.pendingConfigOverrides.set(nativeId, restored);
          }
        }
      }
    } else {
      // Offline branch persists pre-turn mode as the LAST fallible step before
      // recording in-memory pending overrides, so a write failure never leaves
      // UI state ahead of disk. Mid-turn edits on a running child defer disk
      // persistence until `beforePrompt` (downgrades only).
      if (!isRunningTurn && patch.permissionMode !== undefined) {
        const preOfflineLock = await this.inspectExternalLock(nativeId);
        if (preOfflineLock.busy) {
          this.managed.retireIdleForExternalLock(nativeId);
          this.clearElevatedPendingOnExternalLock(nativeId);
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }
        await this.persistPreTurnForkModeIfNeeded(
          nativeId,
          patch.permissionMode,
        );
      }
      if (patch.permissionMode !== undefined) {
        this.confirmedLivePermission.delete(nativeId);
      }
      const nextPending = applySessionSelection(
        this.pendingConfigOverrides.get(nativeId),
        {
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.permissionMode !== undefined
            ? { permissionMode: patch.permissionMode }
            : {}),
        },
      );
      if (nextPending) {
        this.pendingConfigOverrides.set(nativeId, nextPending);
      }
    }

    const { session: updated, tail: updatedTail } =
      await this.buildSessionSnapshotWithTail(nativeId);
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    this.lastEmittedState.delete(nativeId);
    if (!this.shouldHideUnreadableSession(nativeId, updatedTail)) {
      this.emittedVisibleSessions.add(nativeId);
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: updated.id,
        session: updated,
      });
    } else if (this.emittedVisibleSessions.delete(nativeId)) {
      this.lastEmittedActivityBySession.delete(nativeId);
      this.onSessionCb?.({
        type: "session_removed",
        sessionId: updated.id,
      });
    }
    return updated;
  }

  private createAcpClient(
    nativeId: string,
    cwd: string,
    callbacks: Pick<
      AcpClientOptions,
      | "onElicitation"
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
    const raw = await readSafeBoundedTextFile(yamlPath, 256 * 1024);
    if (!raw) {
      return {};
    }
    return parseCopilotWorkspaceYaml(raw);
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

    return {
      busy:
        externalAlive.length > 0 ||
        this.connector?.owns(nativeId, ownedPids, extraOwned) === true,
      externalPids: externalAlive,
    };
  }

  private async ensureTail(
    nativeId: string,
  ): Promise<CopilotSessionTail | undefined> {
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      return existing;
    }
    const pending = this.pendingTails.get(nativeId);
    if (pending) {
      return pending;
    }
    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const task = (async (): Promise<CopilotSessionTail | undefined> => {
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
      if (this.disposed || (this.deleteGeneration.get(nativeId) ?? 0) !== gen) {
        return undefined;
      }

      const already = this.activeTails.get(nativeId);
      if (already) {
        return already;
      }

      const tail: CopilotSessionTail = {
        nativeId,
        sessionDir,
        eventsPath,
        tailer: new JsonlTailer(eventsPath, this.tailerOptions),
        normalizer: createCopilotNormalizerState(),
        journal: this.attachJournal(nativeId),
        events: [],
        lineCount: 0,
        lastMtimeMs: 0,
        lastSize: 0,
        pendingEmitEvents: false,
      };
      this.activeTails.set(nativeId, tail);
      return tail;
    })().finally(() => {
      if (this.pendingTails.get(nativeId) === task) {
        this.pendingTails.delete(nativeId);
      }
    });
    this.pendingTails.set(nativeId, task);
    return task;
  }

  private async pollSessionTail(
    nativeId: string,
    emitEvents: boolean,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const tail = await this.ensureTail(nativeId);
      if (!tail) {
        return false;
      }
      // A watcher may already have sampled the file before this call.
      if (tail.polling) {
        await tail.polling;
      }
      if (this.activeTails.get(nativeId) !== tail) {
        continue;
      }
      const outcome = await this.pollTailInternal(tail, emitEvents);
      if (outcome === "verified") {
        return true;
      }
      if (outcome === "unverified" && this.activeTails.get(nativeId) === tail) {
        return false;
      }
    }
    return false;
  }

  /**
   * Ensures a fork session's `events.jsonl` tail is current and completely
   * verified (`outcome === "verified"`, no read/limit error, no skipped lines,
   * no trailing partial line, and no retired-tail contention) before evaluating
   * `isPreTurnForkWorkspace` or applying permission changes.
   */
  private async requireVerifiedForkTail(
    nativeId: string,
  ): Promise<CopilotSessionTail> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const tail = await this.ensureTail(nativeId);
      if (!tail) {
        break;
      }
      if (tail.polling) {
        await tail.polling;
      }
      if (this.activeTails.get(nativeId) !== tail) {
        continue;
      }
      const outcome = await this.pollTailInternal(tail, false);
      if (outcome === "contended" || this.activeTails.get(nativeId) !== tail) {
        continue;
      }
      if (
        outcome === "verified" &&
        tail.lastReadError === undefined &&
        !tail.tailer.hasSkippedLines
      ) {
        return tail;
      }
      break;
    }
    throw new AgentControlError(
      "runtime_unavailable",
      "Unable to verify Copilot fork transcript turn count because the transcript could not be read",
    );
  }

  private async pollTail(
    tail: CopilotSessionTail,
    emitEvents: boolean,
  ): Promise<boolean> {
    return (await this.pollTailInternal(tail, emitEvents)) === "verified";
  }

  private async pollTailInternal(
    tail: CopilotSessionTail,
    emitEvents: boolean,
  ): Promise<"verified" | "contended" | "unverified"> {
    if (emitEvents) {
      tail.pendingEmitEvents = true;
    }
    if (tail.polling) {
      await tail.polling;
      return "contended";
    }
    let verified = false;
    const run = async () => {
      const prevLineCount = tail.lineCount;
      const invalidateReplacedTail = (
        error: JsonlTailLimitError,
        replacedFile?: {
          dev: number;
          ino: number;
          size?: number;
          mtimeMs?: number;
        },
      ) => {
        if (this.activeTails.get(tail.nativeId) !== tail) {
          return;
        }
        const shouldEmitReset =
          emitEvents ||
          tail.pendingEmitEvents ||
          this.viewedNativeIds.has(tail.nativeId);
        tail.pendingEmitEvents = false;
        tail.lastReadError = error;
        // The old inode has been replaced; invalidate obsolete transcript state
        // so readers never observe history from the replaced file, and record
        // the new inode so repeated failed polls do not re-emit `reset`.
        tail.tailer.reset();
        if (replacedFile) {
          tail.fileId = { dev: replacedFile.dev, ino: replacedFile.ino };
          if (replacedFile.size !== undefined) {
            tail.lastSize = replacedFile.size;
          }
          if (replacedFile.mtimeMs !== undefined && replacedFile.mtimeMs > 0) {
            tail.lastMtimeMs = replacedFile.mtimeMs;
          }
        }
        tail.events = [];
        tail.lineCount = 0;
        tail.journal = this.attachJournal(tail.nativeId);
        tail.normalizer = createCopilotNormalizerState();
        const bgState = this.managed.hasRuntime(tail.nativeId)
          ? this.backgroundTrackers.get(tail.nativeId)
          : undefined;
        if (bgState) {
          bgState.asyncShellCalls.clear();
          bgState.pendingPartialReplayLine = false;
          bgState.pendingEmptyReplay = true;
          bgState.baselineUnverified = true;
          bgState.baselineSkippedLines = undefined;
          bgState.lastObservedLineCount = 0;
          if (replacedFile) {
            bgState.lastObservedFileId = {
              dev: replacedFile.dev,
              ino: replacedFile.ino,
            };
            if (replacedFile.size !== undefined) {
              bgState.lastObservedSize = replacedFile.size;
            }
          }
        }
        if (shouldEmitReset) {
          this.onEventCb?.(tail.nativeId, { kind: "reset" });
        }
        this.publishTaskSnapshot(tail.nativeId, {
          rotateGeneration: true,
          emit: shouldEmitReset,
        });
        this.logSessionReadError("pollTail", tail.nativeId, error);
      };

      let result;
      try {
        result = await tail.tailer.readNewLines();
      } catch (error) {
        if (error instanceof JsonlTailLimitError) {
          if (this.activeTails.get(tail.nativeId) !== tail) {
            return;
          }
          // When `events.jsonl` was atomically replaced with a larger oversized
          // file (or truncated and rewritten larger than `maxUnreadBytes`), the
          // first `readNewLines()` throws before returning `dev`/`ino`. Check
          // `lstat` so obsolete events from the replaced/rewritten file are invalidated.
          if (tail.fileId !== undefined) {
            try {
              const st = await fsPromises.lstat(tail.eventsPath);
              if (this.activeTails.get(tail.nativeId) !== tail) {
                return;
              }
              if (
                st.isFile() &&
                !st.isSymbolicLink() &&
                (st.dev !== tail.fileId.dev ||
                  st.ino !== tail.fileId.ino ||
                  st.size < tail.tailer.offset)
              ) {
                invalidateReplacedTail(error, {
                  dev: st.dev,
                  ino: st.ino,
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                });
                return;
              }
            } catch {
              // Ignore stat races; fall through to standard limit error handling.
            }
          }
          if (this.activeTails.get(tail.nativeId) !== tail) {
            return;
          }
          tail.lastReadError = error;
          tail.pendingEmitEvents = false;
          this.logSessionReadError("pollTail", tail.nativeId, error);
          return;
        }
        throw error;
      }
      // A read can outlive its watcher. A late reset must not rebind the new reader.
      if (this.activeTails.get(tail.nativeId) !== tail) {
        return;
      }
      let currentFileId =
        result.dev !== undefined && result.ino !== undefined
          ? { dev: result.dev, ino: result.ino }
          : undefined;
      let inodeReplaced =
        currentFileId !== undefined &&
        tail.fileId !== undefined &&
        (currentFileId.dev !== tail.fileId.dev ||
          currentFileId.ino !== tail.fileId.ino);
      if (inodeReplaced && !result.truncated) {
        // Atomic same-or-larger file replacement changed inode while our tailer
        // still held the old offset; restart cleanly from byte 0.
        tail.tailer.reset();
        try {
          result = await tail.tailer.readNewLines();
        } catch (error) {
          if (error instanceof JsonlTailLimitError) {
            invalidateReplacedTail(
              error,
              currentFileId
                ? {
                    dev: currentFileId.dev,
                    ino: currentFileId.ino,
                    size: result.size,
                    mtimeMs: result.mtimeMs,
                  }
                : undefined,
            );
            return;
          }
          throw error;
        }
        if (this.activeTails.get(tail.nativeId) !== tail) {
          return;
        }
        currentFileId =
          result.dev !== undefined && result.ino !== undefined
            ? { dev: result.dev, ino: result.ino }
            : currentFileId;
      }
      if (result.mtimeMs === 0 && result.size === 0) {
        // File vanished (`ENOENT`): do not clear `lastReadError` or claim a
        // verified read over stale cached transcript state.
        tail.lastMtimeMs = 0;
        tail.pendingEmitEvents = false;
        return;
      }
      tail.lastReadError = undefined;
      this.loggedSnapshotErrors.delete(`pollTail:${tail.nativeId}`);
      const shouldEmit =
        emitEvents ||
        tail.pendingEmitEvents ||
        this.viewedNativeIds.has(tail.nativeId);
      tail.pendingEmitEvents = false;
      const didReset = result.truncated || inodeReplaced;
      if (didReset) {
        tail.events = [];
        tail.lineCount = 0;
        tail.journal = this.attachJournal(tail.nativeId);
        tail.normalizer = createCopilotNormalizerState();
        if (shouldEmit) {
          this.onEventCb?.(tail.nativeId, { kind: "reset" });
        }
      }
      if (result.mtimeMs > 0) {
        tail.lastMtimeMs = result.mtimeMs;
      }
      tail.lastSize = result.size;
      if (currentFileId) {
        tail.fileId = currentFileId;
      }
      const bgState = this.managed.hasRuntime(tail.nativeId)
        ? this.backgroundTrackers.get(tail.nativeId)
        : undefined;
      const fileReplaced =
        bgState !== undefined &&
        (didReset ||
          result.size < bgState.lastObservedSize ||
          (prevLineCount === 0 &&
            bgState.lastObservedLineCount > 0 &&
            bgState.lastObservedLineCount < Number.MAX_SAFE_INTEGER &&
            result.lines.length < bgState.lastObservedLineCount) ||
          (currentFileId !== undefined &&
            bgState.lastObservedFileId !== undefined &&
            (currentFileId.dev !== bgState.lastObservedFileId.dev ||
              currentFileId.ino !== bgState.lastObservedFileId.ino)));
      if (bgState && fileReplaced) {
        bgState.asyncShellCalls.clear();
        bgState.pendingPartialReplayLine = false;
        bgState.pendingEmptyReplay = false;
        // When `events.jsonl` is truncated or replaced mid-runtime, we cannot
        // tell which lines in the rewritten file predate this runtime vs were
        // emitted by it; fail closed on unconfirmed Delete while still
        // reconciling terminal notices and newly launched records from line 1.
        bgState.baselineUnverified = true;
        bgState.baselineSkippedLines = undefined;
        bgState.lastObservedLineCount = 0;
      }
      const isRepopulatedAfterEmptyTruncate = Boolean(
        bgState?.pendingEmptyReplay && result.lines.length > 0,
      );
      if (isRepopulatedAfterEmptyTruncate && bgState) {
        bgState.pendingEmptyReplay = false;
      }
      const isBatchUnverifiedReplay =
        fileReplaced || isRepopulatedAfterEmptyTruncate;
      let bgActivityChanged = false;
      for (let lineIdx = 0; lineIdx < result.lines.length; lineIdx++) {
        const line = result.lines[lineIdx];
        tail.lineCount += 1;
        if (bgState && tail.lineCount > bgState.lastObservedLineCount) {
          bgState.lastObservedLineCount = tail.lineCount;
          const lineFromUnverifiedReplay =
            isBatchUnverifiedReplay ||
            (lineIdx === 0 && Boolean(bgState.pendingPartialReplayLine));
          if (lineIdx === 0 && bgState.pendingPartialReplayLine) {
            bgState.pendingPartialReplayLine = false;
          }
          if (
            this.observeCopilotDiskLineForBackgroundTasks(bgState, line, {
              isUnverifiedReplay: lineFromUnverifiedReplay,
            })
          ) {
            bgActivityChanged = true;
          }
        }
        const normalized = normalizeCopilotEventLine(
          line,
          tail.normalizer,
          tail.journal,
        );
        for (const ev of normalized) {
          tail.events.push(ev);
          if (shouldEmit) {
            this.onEventCb?.(tail.nativeId, { kind: "event", event: ev });
          }
        }
      }
      if (bgState && isBatchUnverifiedReplay && tail.tailer.hasPartialLine) {
        bgState.pendingPartialReplayLine = true;
      }
      if (bgState && fileReplaced && result.lines.length === 0) {
        bgState.pendingEmptyReplay = true;
      }
      verified =
        result.mtimeMs > 0 &&
        !tail.tailer.hasPartialLine &&
        tail.tailer.offset === result.size;
      if (bgState) {
        bgState.lastObservedSize = result.size;
        if (currentFileId) {
          bgState.lastObservedFileId = currentFileId;
        }
        if (
          verified &&
          bgState.baselineUnverified &&
          bgState.lastObservedLineCount === Number.MAX_SAFE_INTEGER &&
          this.managed.getRuntimeTurnSeq(tail.nativeId) === 0 &&
          !this.managed.hasForegroundTurn(tail.nativeId)
        ) {
          // Recover an initially unverified baseline ONLY before the runtime's
          // first turn dispatches (`turnSeq === 0`) without importing
          // historical pre-runtime lines. Once a turn has started without a
          // verified baseline, keep `baselineUnverified` set so Delete stays
          // fail-closed instead of classifying turn-1 tasks as historical.
          bgState.lastObservedLineCount = tail.lineCount;
          bgState.baselineSkippedLines = tail.tailer.skippedLineTotal;
          bgState.baselineUnverified = false;
        } else if (
          bgState.baselineSkippedLines !== undefined &&
          tail.tailer.skippedLineTotal > bgState.baselineSkippedLines
        ) {
          // Any oversized line skipped after the runtime's baseline may have
          // hidden a task record: fail closed on unconfirmed Delete while
          // keeping line-count tracking active for subsequent valid lines.
          // (Truncations/replacements already clear `baselineSkippedLines` via
          // `fileReplaced` above, so later skips hit the `undefined` branch.)
          bgState.postBaselineSkippedLines = true;
        } else if (
          (result.skippedLines ?? 0) > 0 &&
          bgState.baselineSkippedLines === undefined
        ) {
          bgState.postBaselineSkippedLines = true;
        }
        if (bgActivityChanged) {
          this.scheduleActivityUpdate(tail.nativeId);
        }
      }
      tail.journal.reconcile(this.id, tail.events, tail.tailer.hasPartialLine);
      if (didReset || result.lines.length > 0 || bgActivityChanged) {
        this.publishTaskSnapshot(tail.nativeId, {
          rotateGeneration: didReset,
          emit: shouldEmit || bgActivityChanged,
        });
      }
    };
    tail.polling = run().finally(() => {
      tail.polling = undefined;
    });
    await tail.polling;
    if (this.activeTails.get(tail.nativeId) !== tail) {
      return "contended";
    }
    return verified ? "verified" : "unverified";
  }

  private async buildSessionSnapshot(
    nativeId: string,
  ): Promise<UnifiedSession | undefined> {
    return (await this.buildSessionSnapshotWithTail(nativeId)).session;
  }

  private async buildSessionSnapshotWithTail(
    nativeId: string,
  ): Promise<{ session?: UnifiedSession; tail?: CopilotSessionTail }> {
    const tail = await this.ensureTail(nativeId);
    const created = this.createdSessions.get(nativeId);
    if (tail) {
      await this.pollTail(tail, false);
    } else if (!created) {
      return { session: undefined, tail: undefined };
    }

    const workspaceMeta = await this.readWorkspaceMeta(nativeId);
    const hasDisplayableContent =
      Boolean(workspaceMeta.name) ||
      Boolean(
        tail?.events.some(
          (e) =>
            e.type === "user_message" ||
            e.type === "assistant_text" ||
            e.type === "tool_call",
        ),
      );
    if (
      !hasDisplayableContent &&
      !this.managed.hasRuntime(nativeId) &&
      !created
    ) {
      return { session: undefined, tail };
    }

    const crossOs = await this.isCrossOsHomeCanonical();
    const cliAvailable =
      Boolean(this.createTransportFn) || (await this.isCliAvailableCached());
    const runtime = this.managed.getRuntime(nativeId);
    const pendingInteractions = this.managed.getPendingInteractions(nativeId);
    const foregroundPending =
      this.managed.getForegroundPendingInteractions(nativeId);
    const rawExternalLock = this.managed.isSpawning(nativeId)
      ? { busy: false }
      : await this.inspectExternalLock(nativeId);
    const externalLock =
      rawExternalLock.busy && this.managed.isSpawning(nativeId)
        ? { busy: false }
        : rawExternalLock;
    const lastError = this.lastErrorBySession.get(nativeId);

    const controlMode: SessionControlMode = runtime ? "managed" : "discovered";

    let status: SessionStatus;
    if (runtime) {
      status = foregroundPending.some((p) => p.kind === "user_input")
        ? "waiting_question"
        : foregroundPending.length > 0
          ? "waiting_approval"
          : runtime.status;
    } else if (lastError) {
      status = "error";
    } else if (externalLock.busy) {
      if (tail && tail.normalizer.pendingPermissionIds.size > 0) {
        status = "waiting_approval";
      } else if (tail?.normalizer.turnRunning) {
        status = "running";
      } else {
        status = tail?.normalizer.sawError ? "error" : "idle";
      }
    } else {
      status = tail?.normalizer.sawError ? "error" : "idle";
    }

    const questionId =
      !runtime && !foregroundPending.length
        ? tail?.normalizer.questionId
        : undefined;
    if (status === "running" && questionId) {
      status = "waiting_question";
    }
    const [firstApproval, ...additionalApprovalIds] =
      status === "waiting_approval" && !foregroundPending.length && tail
        ? Array.from(tail.normalizer.pendingPermissionIds)
            .filter((id) => id && id.length <= 512)
            .slice(0, 128)
        : [];
    const observedRequestId =
      status === "waiting_question" ? questionId : firstApproval;

    let lockState: SessionLockState | undefined;
    let lockReason: string | undefined;
    let capabilities: AgentCapabilities;

    const canForkBase = !crossOs && cliAvailable;
    const canFork = canForkBase && (tail?.lastSize ?? 0) > 0;
    const hasForegroundTurn = this.managed.hasForegroundTurn(nativeId);
    const isBusyOrActive =
      externalLock.busy ||
      status === "running" ||
      status === "waiting_approval" ||
      status === "waiting_question" ||
      hasForegroundTurn ||
      foregroundPending.length > 0;
    const canDelete = !crossOs && !isBusyOrActive;

    if (runtime) {
      if (externalLock.busy) {
        lockState = "busy";
        lockReason = BUSY_LOCK_REASON;
        capabilities = {
          ...READ_ONLY_COPILOT_CAPABILITIES,
          forkSession: canFork,
          // Keep Stop / inline approvals available if Podium's own managed child
          // is still running or awaiting approval.
          interruptTurn: hasForegroundTurn,
          approveInteraction: pendingInteractions.length > 0,
          deleteSession: false,
        };
      } else {
        lockState = "available";
        capabilities = {
          ...MANAGED_COPILOT_CAPABILITIES,
          forkSession: canFork,
          renameSession: !hasForegroundTurn,
          configureSession:
            !this.managed.isTransitioning(nativeId) &&
            (this.sendAdmissions.get(nativeId) ?? 0) === 0 &&
            pendingInteractions.length === 0 &&
            status !== "waiting_approval" &&
            status !== "waiting_question",
          deleteSession: canDelete,
        };
      }
    } else if (crossOs) {
      capabilities = { ...READ_ONLY_COPILOT_CAPABILITIES };
      lockReason = CROSS_OS_MOUNT_WARNING;
    } else if (!cliAvailable) {
      if (externalLock.busy) {
        lockState = "busy";
        lockReason = BUSY_LOCK_REASON;
      } else {
        lockReason = CLI_MISSING_REASON;
      }
      capabilities = {
        ...READ_ONLY_COPILOT_CAPABILITIES,
        deleteSession: canDelete,
      };
    } else if (externalLock.busy) {
      lockState = "busy";
      lockReason = BUSY_LOCK_REASON;
      capabilities = {
        ...READ_ONLY_COPILOT_CAPABILITIES,
        forkSession: canFork,
        deleteSession: false,
      };
    } else {
      lockState = "available";
      capabilities = {
        ...DISCOVERED_COPILOT_CAPABILITIES,
        forkSession: canFork,
        configureSession:
          !this.managed.isTransitioning(nativeId) &&
          (this.sendAdmissions.get(nativeId) ?? 0) === 0 &&
          foregroundPending.length === 0 &&
          status !== "running" &&
          status !== "waiting_approval" &&
          status !== "waiting_question",
        deleteSession: canDelete,
      };
    }

    const diskTitle = workspaceMeta.name || tail?.normalizer.firstUserText;
    const diskCwd = workspaceMeta.cwd ?? tail?.normalizer.startCwd;
    // Keep provisional metadata until `events.jsonl` tail actually exists on disk
    // (Copilot CLI writes `workspace.yaml` during `session/new` BEFORE `events.jsonl`
    // appears, so pruning without `tail` would cause an immediate 404 window).
    if (created && tail && hasDisplayableContent && diskTitle && diskCwd) {
      this.createdSessions.delete(nativeId);
    }

    const title = truncateTitle(
      diskTitle || created?.title || `Copilot session ${nativeId.slice(0, 8)}`,
    );
    const cwd = diskCwd ?? created?.cwd ?? "";
    const source = normalizeCopilotSource(
      workspaceMeta.lastClientName ?? workspaceMeta.clientName,
    );

    const createdAt =
      workspaceMeta.createdAt ??
      tail?.normalizer.startTime ??
      created?.createdAt ??
      new Date(tail?.lastMtimeMs || Date.now()).toISOString();

    const yamlUpdatedMs = workspaceMeta.updatedAt
      ? Date.parse(workspaceMeta.updatedAt)
      : NaN;
    const latestMs = Math.max(
      Number.isNaN(yamlUpdatedMs) ? 0 : yamlUpdatedMs,
      tail?.lastMtimeMs ?? 0,
    );
    const updatedAt =
      latestMs > 0 ? new Date(latestMs).toISOString() : createdAt;

    const isPreTurnFork = this.isPreTurnForkWorkspace(workspaceMeta, tail);
    const forkPermissionConfig: SessionConfig | undefined = isPreTurnFork
      ? {
          permissionMode:
            workspaceMeta.forkExplicitMode ??
            workspaceMeta.forkSafeMode ??
            "off",
        }
      : undefined;
    const diskConfig = mergeConfigValues({
      ...(tail?.normalizer.model ? { model: tail.normalizer.model } : {}),
      ...(tail?.normalizer.effort ? { effort: tail.normalizer.effort } : {}),
    });
    const acpConfig = runtime
      ? this.acpConfigBySession.get(nativeId)?.current
      : externalLock.busy || this.managed.isTransitioning(nativeId)
        ? undefined
        : this.idleConfigs.get(nativeId, this.getCopilotIdleRevision(nativeId));
    const rawPending = this.pendingConfigOverrides.get(nativeId);
    const rawSessionConfig = applySessionSelection(
      mergeConfigValues(created?.config, diskConfig),
      forkPermissionConfig,
      acpConfig,
      rawPending,
    );
    const sessionConfig =
      externalLock.busy &&
      !this.managed.hasForegroundTurn(nativeId) &&
      rawSessionConfig?.permissionMode === "on"
        ? mergeConfigValues({
            model: rawSessionConfig.model,
            effort: rawSessionConfig.effort,
          })
        : rawSessionConfig;

    const activity = this.computeSessionActivitySummary(nativeId);

    return {
      tail,
      session: {
        id: makeSessionId(this.id, nativeId),
        agentId: this.id,
        nativeId,
        title,
        cwd,
        source,
        controlMode,
        status,
        capabilities,
        ...(sessionConfig ? { config: sessionConfig } : {}),
        ...(workspaceMeta.forkedFrom
          ? { forkedFrom: workspaceMeta.forkedFrom }
          : {}),
        ...(lockState ? { lockState } : {}),
        ...(lockReason ? { lockReason } : {}),
        ...(observedRequestId ? { observedRequestId } : {}),
        ...(additionalApprovalIds.length ? { additionalApprovalIds } : {}),
        ...(lastError && status === "error" ? { lastError } : {}),
        ...(pendingInteractions.length > 0 ? { pendingInteractions } : {}),
        ...(activity ? { activity } : {}),
        createdAt,
        updatedAt,
      },
    };
  }

  private computeSessionFingerprint(session: UnifiedSession): string {
    return JSON.stringify([
      session.title,
      session.status,
      session.controlMode,
      session.lockState,
      session.capabilities.configureSession,
      session.capabilities.deleteSession,
      this.connector?.state(session.nativeId),
      session.lastError,
      session.updatedAt,
      session.config?.model,
      session.config?.effort,
      session.config?.permissionMode,
      session.observedRequestId,
      session.additionalApprovalIds,
      session.pendingInteractions?.map((p) => p.requestId),
      session.activity?.backgroundRunning ?? 0,
      session.activity?.subagentsRunning ?? 0,
      session.activity?.unknown ?? 0,
      session.activity?.evidence ?? "",
    ]);
  }

  private emitSessionUpdateSafely(context: string, nativeId: string): void {
    void this.emitSessionUpdate(nativeId).catch((err) => {
      this.logSessionReadError(context, nativeId, err);
    });
  }

  private async emitSessionUpdate(nativeId: string): Promise<void> {
    if (!this.watching || !this.onSessionCb) {
      return;
    }
    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const wasCreatedBefore = this.createdSessions.has(nativeId);
    const { session, tail } = await this.buildSessionSnapshotWithTail(nativeId);
    if ((this.deleteGeneration.get(nativeId) ?? 0) !== gen) {
      return;
    }
    // Guard against an in-flight snapshot racing with fileless close cleanup:
    // if `createdSessions` was deleted mid-read and there is still no disk tail
    // and no active runtime, discard the stale snapshot rather than resurrecting
    // or emitting a duplicate `session_removed`.
    if (
      wasCreatedBefore &&
      !this.createdSessions.has(nativeId) &&
      !this.managed.hasRuntime(nativeId) &&
      !this.activeTails.has(nativeId)
    ) {
      return;
    }
    if (!session || this.shouldHideUnreadableSession(nativeId, tail)) {
      this.lastEmittedState.delete(nativeId);
      this.lastEmittedActivityBySession.delete(nativeId);
      if (this.emittedVisibleSessions.delete(nativeId)) {
        this.onSessionCb({
          type: "session_removed",
          sessionId: makeSessionId(this.id, nativeId),
        });
      }
      return;
    }
    const fingerprint = this.computeSessionFingerprint(session);
    const previous = this.lastEmittedState.get(nativeId);
    if (previous === fingerprint) {
      return;
    }
    this.lastEmittedState.set(nativeId, fingerprint);
    this.lastEmittedActivityBySession.set(
      nativeId,
      session.activity ? { ...session.activity } : undefined,
    );
    const currentActivity = this.computeSessionActivitySummary(nativeId);
    if (activitySummariesEqual(session.activity, currentActivity)) {
      this.clearSessionActivityEmitTimer(nativeId);
      const bgState = this.backgroundTrackers.get(nativeId);
      if (bgState) {
        bgState.lastEmittedActivity = session.activity
          ? { ...session.activity }
          : undefined;
      }
    }
    // Record visibility before suppressing stale initial observed-request alerts
    // because the session is already visible in `listSessions()` and must emit
    // `session_removed` if it later transitions to hidden.
    this.emittedVisibleSessions.add(nativeId);
    // The initial list already includes this request. Only later writes are live alerts.
    if (
      !previous &&
      session.observedRequestId &&
      !session.pendingInteractions?.length &&
      (this.activeTails.get(nativeId)?.lastMtimeMs ?? Infinity) <
        this.watchingSince
    ) {
      return;
    }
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
      this.ensureSessionStateWatcher();
      const dirs = await this.discoverSessionDirs();
      const hotIds = new Set<string>(
        dirs.slice(0, MAX_HOT_TAILS).map((d) => d.nativeId),
      );
      for (const viewed of this.viewedNativeIds) {
        hotIds.add(viewed);
      }
      for (const createdId of this.createdSessions.keys()) {
        hotIds.add(createdId);
      }
      for (const nativeId of hotIds) {
        if (!this.watching) {
          break;
        }
        try {
          const tail = await this.ensureTail(nativeId);
          if (tail) {
            await this.pollTail(tail, true);
          }
          await this.emitSessionUpdate(nativeId);
          this.loggedSnapshotErrors.delete(`rescan:${nativeId}`);
        } catch (err) {
          this.logSessionReadError("rescan", nativeId, err);
        }
      }
      this.pruneInactiveTails(hotIds);
    };
    this.rescanInFlight = run().finally(() => {
      this.rescanInFlight = undefined;
    });
    return this.rescanInFlight;
  }

  /**
   * Key saved idle Manual (`"off"`) to the observed user-turn count rather than
   * file mtime so Copilot's own `session.model_change` and `session.shutdown`
   * writes never lose Manual, while an external CLI running a new turn invalidates it.
   */
  private getCopilotIdleRevision(nativeId: string): string | undefined {
    const tail = this.activeTails.get(nativeId);
    if (!tail) {
      return undefined;
    }
    return `turns:${tail.normalizer.userTurnCount ?? 0}`;
  }

  /**
   * Drops only the most permissive pending permission mode (`"on"`) when an
   * external CLI lock is observed at a write boundary, leaving `"off"` / `"auto"`
   * and queued model/effort edits intact in `pendingConfigOverrides`.
   */
  private clearElevatedPendingOnExternalLock(nativeId: string): void {
    const pending = this.pendingConfigOverrides.get(nativeId);
    if (pending?.permissionMode === "on") {
      const remaining = mergeConfigValues({
        model: pending.model,
        effort: pending.effort,
      });
      if (remaining) {
        this.pendingConfigOverrides.set(nativeId, remaining);
      } else {
        this.pendingConfigOverrides.delete(nativeId);
      }
    }
  }

  private async initBackgroundRuntimeTracker(
    nativeId: string,
    isNewSession: boolean,
  ): Promise<void> {
    this.clearBackgroundRuntimeTracker(nativeId);
    let lastObservedLineCount = 0;
    let lastObservedSize = 0;
    let lastObservedFileId: { dev: number; ino: number } | undefined;
    let baselineUnverified = false;
    let baselineSkippedLines: number | undefined = isNewSession ? 0 : undefined;
    if (!isNewSession) {
      const polled = await this.pollSessionTail(nativeId, false);
      const tail = this.activeTails.get(nativeId);
      if (polled && tail) {
        lastObservedLineCount = tail.lineCount;
        lastObservedSize = tail.lastSize;
        lastObservedFileId = tail.fileId;
        baselineSkippedLines = tail.tailer.skippedLineTotal;
      } else {
        const eventsPath = path.join(
          this.getSessionDir(nativeId),
          "events.jsonl",
        );
        try {
          const st = await fsPromises.lstat(eventsPath);
          if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
            baselineUnverified = true;
            // Suppress historical pre-runtime lines until a verified pre-turn
            // poll establishes the true line floor.
            lastObservedLineCount = Number.MAX_SAFE_INTEGER;
            lastObservedSize = st.size;
            lastObservedFileId = { dev: st.dev, ino: st.ino };
          }
        } catch {
          // File does not exist yet or cannot be stat'd.
        }
      }
    }
    this.backgroundTrackers.set(nativeId, {
      tracker: new ManagedBackgroundTaskTracker(),
      lastObservedLineCount,
      lastObservedSize,
      ...(lastObservedFileId ? { lastObservedFileId } : {}),
      baselineUnverified,
      ...(baselineSkippedLines !== undefined ? { baselineSkippedLines } : {}),
      postBaselineSkippedLines: false,
      subagentKeyByToolCallId: new Map(),
      toolCallIdByAgentId: new Map(),
      activeCallIdByAgentId: new Map(),
      completedSubagentCallIds: new Set(),
      unmatchedCompletedAgentIds: new Map(),
      seenAgentNotificationKeys: new Set(),
      activeStartMsByAgentId: new Map(),
      asyncShellCalls: new Map(),
      unverifiedReplayIds: new Set(),
      liveTaskMeta: new Map(),
      shellOutputBuffers: new Map(),
      shellTaskIdByCallId: new Map(),
    });
  }

  private clearBackgroundRuntimeTracker(nativeId: string): void {
    const state = this.backgroundTrackers.get(nativeId);
    if (!state) {
      return;
    }
    if (state.activityEmitTimer) {
      clearTimeout(state.activityEmitTimer);
      state.activityEmitTimer = undefined;
    }
    state.tracker.clear();
    state.unverifiedReplayIds.clear();
    state.liveTaskMeta.clear();
    state.shellOutputBuffers.clear();
    state.shellTaskIdByCallId.clear();
    this.backgroundTrackers.delete(nativeId);
  }

  private hasActiveManagedBackgroundWork(nativeId: string): boolean {
    if (!this.managed.hasRuntime(nativeId)) {
      return false;
    }
    return (
      this.backgroundTrackers.get(nativeId)?.tracker.hasActiveWork() === true ||
      this.managed.hasChildPendingInteractions(nativeId)
    );
  }

  private resolveCopilotPermissionContext(
    nativeId: string,
    toolCallId?: string,
  ):
    | Promise<
        { origin?: PendingInteractionOrigin; omitCancel?: boolean } | undefined
      >
    | { origin?: PendingInteractionOrigin; omitCancel?: boolean }
    | undefined {
    const bgState = this.backgroundTrackers.get(nativeId);
    const hasActiveSubagent = Boolean(
      bgState?.tracker.getActiveTasks().some((t) => t.kind === "subagent") ||
      Array.from(bgState?.liveTaskMeta.values() ?? []).some(
        (m) => m.kind === "subagent" && m.state === "running",
      ),
    );

    const lookupAgentId = (): string | undefined => {
      if (!toolCallId) {
        return undefined;
      }
      return this.activeTails
        .get(nativeId)
        ?.normalizer.subagentAgentByToolCallId?.get(toolCallId);
    };

    const buildOrigin = (matchedAgentId: string) => {
      const canonicalTaskId = sanitizeTaskId("sub", matchedAgentId);
      const label =
        bgState?.liveTaskMeta.get(canonicalTaskId)?.label ??
        this.activeTails
          .get(nativeId)
          ?.normalizer.diskTasks?.get(canonicalTaskId)?.label;
      return {
        origin: {
          taskId: canonicalTaskId,
          ...(label ? { label } : {}),
        },
        omitCancel: true,
      };
    };

    const matchedAgentId = lookupAgentId();
    if (matchedAgentId) {
      return buildOrigin(matchedAgentId);
    }

    // Fast synchronous path when no subagent is tracked and no disk subagent
    // correlation exists yet: avoids turning normal foreground permission
    // prompts into async callbacks.
    const hasKnownDiskSubagent = Boolean(
      this.activeTails.get(nativeId)?.normalizer.diskTasks &&
      Array.from(
        this.activeTails.get(nativeId)!.normalizer.diskTasks!.values(),
      ).some((t) => t.kind === "subagent"),
    );
    if (!toolCallId) {
      return hasActiveSubagent ? { origin: {}, omitCancel: true } : undefined;
    }
    if (!hasActiveSubagent && !hasKnownDiskSubagent) {
      return undefined;
    }

    return this.resolveCopilotPermissionContextAsync(
      nativeId,
      hasActiveSubagent,
      lookupAgentId,
      buildOrigin,
    );
  }

  private async resolveCopilotPermissionContextAsync(
    nativeId: string,
    hasActiveSubagent: boolean,
    lookupAgentId: () => string | undefined,
    buildOrigin: (matchedAgentId: string) => {
      origin: PendingInteractionOrigin;
      omitCancel: boolean;
    },
  ): Promise<
    { origin?: PendingInteractionOrigin; omitCancel?: boolean } | undefined
  > {
    // Perform one immediate tail poll and, when a background subagent is
    // active, retry up to `permissionCorrelationRetries` times (~150 ms) so
    // `events.jsonl`'s `tool.execution_start` / `permission.requested` line
    // can flush and correlate `toolCallId -> agentId`.
    await this.pollSessionTail(nativeId, false).catch(() => false);
    let matchedAgentId = lookupAgentId();
    const maxAttempts = hasActiveSubagent
      ? this.permissionCorrelationRetries
      : 0;
    for (let attempt = 0; attempt < maxAttempts && !matchedAgentId; attempt++) {
      if (this.disposed || !this.managed.hasRuntime(nativeId)) {
        break;
      }
      if (this.permissionCorrelationDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.permissionCorrelationDelayMs);
          t.unref();
        });
      }
      if (this.disposed || !this.managed.hasRuntime(nativeId)) {
        break;
      }
      await this.pollSessionTail(nativeId, false).catch(() => false);
      matchedAgentId = lookupAgentId();
    }

    if (matchedAgentId) {
      return buildOrigin(matchedAgentId);
    }

    if (hasActiveSubagent) {
      // Preserve non-foreground attribution with an empty `origin` object so
      // SessionHub, interaction signals, and the web UI never classify an
      // uncertain approval while a subagent is active as a foreground blocker,
      // while omitting `taskId`/`childSessionId` (no false deep-link) and
      // conservatively stripping session-wide `cancel`.
      return { origin: {}, omitCancel: true };
    }
    return undefined;
  }

  private appendCopilotShellOutput(
    nativeId: string,
    state: CopilotBackgroundRuntimeState,
    data: Record<string, unknown>,
  ): boolean {
    const text =
      asString(data.text) ??
      asString(data.output) ??
      asString(data.chunk) ??
      asString(data.delta);
    if (!text) {
      return false;
    }
    const toolCallId = asString(data.toolCallId);
    const shellId =
      typeof data.shellId === "number"
        ? String(data.shellId)
        : asString(data.shellId);
    let taskId: string | undefined;
    if (shellId) {
      const canonicalTaskId = sanitizeTaskId("shell", shellId);
      const existingMeta = state.liveTaskMeta.get(canonicalTaskId);
      const mappedToCanonicalByOtherCall =
        Boolean(toolCallId) &&
        Array.from(state.shellTaskIdByCallId.entries()).some(
          ([existingCall, mappedId]) =>
            mappedId === canonicalTaskId && existingCall !== toolCallId,
        );
      const belongsToDifferentInvocation =
        Boolean(toolCallId) &&
        (state.asyncShellCalls.has(toolCallId!) ||
          (existingMeta !== undefined &&
            (existingMeta.originCallId
              ? existingMeta.originCallId !== toolCallId
              : existingMeta.state !== "running")) ||
          mappedToCanonicalByOtherCall);
      // Buffer under the placeholder `callId` key whenever `toolCallId` is an
      // unreconciled launch or the canonical `shellId` still belongs to an
      // earlier invocation (even if `tool.execution_start` hasn't been polled
      // from disk yet), so relaunch reconciliation never deletes early output.
      if (belongsToDifferentInvocation) {
        taskId = sanitizeTaskId("shell", toolCallId!);
      } else {
        taskId = canonicalTaskId;
        if (toolCallId) {
          state.shellTaskIdByCallId.set(toolCallId, taskId);
        }
      }
    } else if (toolCallId) {
      taskId = state.shellTaskIdByCallId.get(toolCallId);
      if (!taskId) {
        for (const meta of state.liveTaskMeta.values()) {
          if (meta.kind === "shell" && meta.originCallId === toolCallId) {
            taskId = meta.id;
            state.shellTaskIdByCallId.set(toolCallId, taskId);
            break;
          }
        }
      }
      if (!taskId) {
        const diskTasks = this.activeTails.get(nativeId)?.normalizer.diskTasks;
        if (diskTasks) {
          for (const disk of diskTasks.values()) {
            if (disk.kind === "shell" && disk.originCallId === toolCallId) {
              taskId = disk.id;
              state.shellTaskIdByCallId.set(toolCallId, taskId);
              break;
            }
          }
        }
      }
      if (!taskId) {
        taskId = sanitizeTaskId("shell", toolCallId);
      }
    }
    if (!taskId) {
      return false;
    }
    let buf = state.shellOutputBuffers.get(taskId);
    const created = !buf;
    if (!buf) {
      buf = new BoundedTaskOutputBuffer();
      state.shellOutputBuffers.set(taskId, buf);
      if (state.shellOutputBuffers.size > COPILOT_MAX_SHELL_OUTPUT_BUFFERS) {
        const activeRunningShellIds = new Set<string>();
        for (const meta of state.liveTaskMeta.values()) {
          if (meta.kind === "shell" && meta.state === "running") {
            activeRunningShellIds.add(meta.id);
          }
        }
        for (const tracked of state.tracker.getActiveTasks()) {
          if (tracked.kind === "shell") {
            const rawShell = tracked.id.startsWith("shell-")
              ? tracked.id.slice("shell-".length)
              : tracked.id;
            activeRunningShellIds.add(sanitizeTaskId("shell", rawShell));
          }
        }
        for (const key of state.shellOutputBuffers.keys()) {
          if (
            state.shellOutputBuffers.size <= COPILOT_MAX_SHELL_OUTPUT_BUFFERS
          ) {
            break;
          }
          if (key === taskId || activeRunningShellIds.has(key)) {
            continue;
          }
          state.shellOutputBuffers.delete(key);
        }
        while (
          state.shellOutputBuffers.size > COPILOT_MAX_SHELL_OUTPUT_BUFFERS
        ) {
          const oldest = state.shellOutputBuffers.keys().next().value;
          if (!oldest || oldest === taskId) {
            break;
          }
          state.shellOutputBuffers.delete(oldest);
        }
      }
    }
    buf.append(text);
    state.tracker.touchActivity();
    return created;
  }

  private formatBackgroundTasksRunningMessage(nativeId: string): string {
    const summary = this.backgroundTrackers
      .get(nativeId)
      ?.tracker.toActivitySummary();
    const parts: string[] = [];
    if (summary && summary.backgroundRunning > 0) {
      parts.push(
        summary.backgroundRunning === 1
          ? "1 background command"
          : `${summary.backgroundRunning} background commands`,
      );
    }
    if (summary && summary.subagentsRunning > 0) {
      parts.push(
        summary.subagentsRunning === 1
          ? "1 subagent"
          : `${summary.subagentsRunning} subagents`,
      );
    }
    if (
      parts.length === 0 &&
      this.managed.hasChildPendingInteractions(nativeId)
    ) {
      parts.push("a subagent awaiting approval");
    }
    const detail = parts.length > 0 ? parts.join(" and ") : "background tasks";
    return `Session has ${detail} still running in the managed Copilot runtime; confirm deletion to stop the runtime and remove the session (detached shell processes may require manual cleanup)`;
  }

  private scheduleActivityUpdate(nativeId: string): void {
    if (this.disposed || !this.watching || !this.onSessionCb) {
      return;
    }
    const next = this.computeSessionActivitySummary(nativeId);
    if (
      this.lastEmittedActivityBySession.has(nativeId) &&
      activitySummariesEqual(
        this.lastEmittedActivityBySession.get(nativeId),
        next,
      )
    ) {
      return;
    }
    if (this.activityEmitTimers.has(nativeId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.activityEmitTimers.delete(nativeId);
      this.flushActivityUpdate(nativeId);
    }, ACTIVITY_UPSERT_DEBOUNCE_MS);
    timer.unref();
    this.activityEmitTimers.set(nativeId, timer);
  }

  private flushActivityUpdate(nativeId: string): void {
    this.clearSessionActivityEmitTimer(nativeId);
    const state = this.backgroundTrackers.get(nativeId);
    if (state?.activityEmitTimer) {
      clearTimeout(state.activityEmitTimer);
      state.activityEmitTimer = undefined;
    }
    if (this.disposed) {
      return;
    }
    const next = this.computeSessionActivitySummary(nativeId);
    if (
      this.lastEmittedActivityBySession.has(nativeId) &&
      activitySummariesEqual(
        this.lastEmittedActivityBySession.get(nativeId),
        next,
      )
    ) {
      return;
    }
    this.lastEmittedActivityBySession.set(
      nativeId,
      next ? { ...next } : undefined,
    );
    if (state) {
      state.lastEmittedActivity = next ? { ...next } : undefined;
    }
    if (this.watching && this.onSessionCb) {
      this.emitSessionUpdateSafely("activityUpdate", nativeId);
    }
  }

  private handleCopilotVendorNotification(
    nativeId: string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method !== "github.com/copilot/sessionEvent") {
      return;
    }
    const sessionId = asString(params.sessionId);
    if (sessionId && sessionId !== nativeId) {
      return;
    }
    const state = this.backgroundTrackers.get(nativeId);
    if (!state) {
      return;
    }
    const eventRec = asRecord(params.event);
    const eventType = asString(params.type) ?? asString(eventRec?.type);
    const data = asRecord(params.data) ?? asRecord(eventRec?.data) ?? {};
    const agentId = asString(params.agentId) ?? asString(eventRec?.agentId);
    const eventId = asString(params.id) ?? asString(eventRec?.id);
    const timestamp =
      asString(params.timestamp) ?? asString(eventRec?.timestamp);
    if (!eventType) {
      return;
    }
    let changed = false;
    if (eventType === "session.background_tasks_changed") {
      state.tracker.touchActivity();
    } else if (eventType === "tool.shell_output") {
      changed = this.appendCopilotShellOutput(nativeId, state, data);
    } else if (eventType === "subagent.started") {
      changed = this.recordCopilotSubagentStarted(
        state,
        data,
        agentId,
        timestamp,
      );
    } else if (
      eventType === "subagent.completed" ||
      eventType === "subagent.failed"
    ) {
      changed = this.recordCopilotSubagentTerminal(
        state,
        data,
        agentId,
        eventType === "subagent.failed" ? "failed" : "completed",
        timestamp,
      );
    } else if (eventType === "system.notification") {
      changed = this.recordCopilotSystemNotificationCompletion(
        state,
        data,
        eventId,
        timestamp,
      );
    }
    if (changed) {
      this.publishTaskSnapshot(nativeId);
    }
  }

  private recordCopilotSubagentStarted(
    state: CopilotBackgroundRuntimeState,
    data: Record<string, unknown>,
    agentId?: string,
    timestamp?: string,
    options?: { isUnverifiedReplay?: boolean },
  ): boolean {
    if (asString(data.executionMode)?.toLowerCase() === "foreground") {
      return false;
    }
    const toolCallId = asString(data.toolCallId);
    const resolvedAgentId = agentId ?? asString(data.agentId);
    if (!toolCallId && !resolvedAgentId) {
      return false;
    }
    const canonicalKey = resolvedAgentId
      ? `sub-${resolvedAgentId}`
      : `sub-call-${toolCallId}`;
    const callKey = toolCallId ? `sub-call-${toolCallId}` : undefined;
    const toLiveMetaId = (key: string): string =>
      key.startsWith("sub-call-")
        ? sanitizeTaskId("sub-call", key.slice("sub-call-".length))
        : key.startsWith("sub-")
          ? sanitizeTaskId("sub", key.slice("sub-".length))
          : sanitizeTaskId("sub", key);
    const retirePlaceholderMeta = (
      placeholderKey: string,
      targetCanonicalId: string | undefined,
      preserveTerminalIfNew?: { agentId: string; isNewerOwnerActive: boolean },
    ): boolean => {
      const placeholderMetaId = toLiveMetaId(placeholderKey);
      const placeholderMeta = state.liveTaskMeta.get(placeholderMetaId);
      const deleted = state.liveTaskMeta.delete(placeholderMetaId);
      state.unverifiedReplayIds.delete(placeholderMetaId);
      if (
        placeholderMeta &&
        targetCanonicalId &&
        targetCanonicalId !== placeholderMetaId &&
        !preserveTerminalIfNew?.isNewerOwnerActive
      ) {
        const targetMeta = state.liveTaskMeta.get(targetCanonicalId);
        const migratedOriginCallId = toolCallId ?? placeholderMeta.originCallId;
        const isNewerInvocation = Boolean(
          targetMeta &&
          migratedOriginCallId &&
          targetMeta.originCallId &&
          targetMeta.originCallId !== migratedOriginCallId,
        );
        if (targetMeta && !isNewerInvocation) {
          const placeholderIsTerminal = placeholderMeta.state !== "running";
          const targetIsTerminal = targetMeta.state !== "running";
          const nextState =
            targetMeta.state === "failed" || placeholderMeta.state === "failed"
              ? "failed"
              : targetIsTerminal
                ? targetMeta.state
                : placeholderIsTerminal
                  ? placeholderMeta.state
                  : targetMeta.state;
          state.liveTaskMeta.set(targetCanonicalId, {
            ...targetMeta,
            state: nextState,
            ...(migratedOriginCallId && !targetMeta.originCallId
              ? { originCallId: migratedOriginCallId }
              : {}),
            ...(targetMeta.label === undefined && placeholderMeta.label
              ? { label: placeholderMeta.label }
              : {}),
            ...(targetMeta.detail === undefined && placeholderMeta.detail
              ? { detail: placeholderMeta.detail }
              : {}),
            ...(targetMeta.startedAt === undefined && placeholderMeta.startedAt
              ? { startedAt: placeholderMeta.startedAt }
              : {}),
            ...(targetMeta.endedAt === undefined && placeholderMeta.endedAt
              ? { endedAt: placeholderMeta.endedAt }
              : {}),
            ...(targetMeta.durationMs === undefined &&
            placeholderMeta.durationMs !== undefined
              ? { durationMs: placeholderMeta.durationMs }
              : {}),
            ...(targetMeta.toolCalls === undefined &&
            placeholderMeta.toolCalls !== undefined
              ? { toolCalls: placeholderMeta.toolCalls }
              : {}),
            ...(targetMeta.tokens === undefined &&
            placeholderMeta.tokens !== undefined
              ? { tokens: placeholderMeta.tokens }
              : {}),
          });
        } else if (preserveTerminalIfNew) {
          // Vendor completion arrived before disk `subagent.started` correlated
          // `toolCallId <-> agentId` (either first run or a fast resumed rerun
          // with a new `originCallId`): replace the canonical terminal entry so
          // the newer invocation's outcome, timestamps, and usage never inherit
          // the previous run's state.
          const migratedState =
            placeholderMeta.state === "running"
              ? "completed"
              : placeholderMeta.state;
          const descDetail = truncateTaskSingleLine(
            asString(data.agentDescription),
            240,
          );
          state.liveTaskMeta.set(targetCanonicalId, {
            ...placeholderMeta,
            id: targetCanonicalId,
            nativeTaskId: preserveTerminalIfNew.agentId,
            state: migratedState,
            ...(migratedOriginCallId
              ? { originCallId: migratedOriginCallId }
              : {}),
            ...(placeholderMeta.label
              ? {}
              : summarizeCopilotSubagentLabel(data)
                ? { label: summarizeCopilotSubagentLabel(data) }
                : {}),
            ...(!placeholderMeta.detail && descDetail
              ? { detail: descDetail }
              : {}),
            ...(timestamp && !placeholderMeta.startedAt
              ? { startedAt: timestamp }
              : {}),
          });
        }
      }
      return deleted;
    };

    // 1. Invocation-scoped completion: this exact `toolCallId` already finished.
    if (toolCallId && state.completedSubagentCallIds.has(toolCallId)) {
      let cleanedOrphan = false;
      if (resolvedAgentId) {
        const canonicalMetaId = sanitizeTaskId("sub", resolvedAgentId);
        // If an agent-only terminal (e.g. `agent_idle(agentA)`) also arrived
        // before disk `subagent.started` revealed `callId <-> agentId`,
        // reconcile and drop that duplicate unmatched completion token now so
        // it cannot later consume a resumed invocation of the same `agentId`.
        const duplicateUnmatched =
          state.unmatchedCompletedAgentIds.get(resolvedAgentId) ?? 0;
        if (duplicateUnmatched > 0) {
          if (duplicateUnmatched === 1) {
            state.unmatchedCompletedAgentIds.delete(resolvedAgentId);
          } else {
            state.unmatchedCompletedAgentIds.set(
              resolvedAgentId,
              duplicateUnmatched - 1,
            );
          }
        }
        // Preserve active ownership of `sub-<agentId>` if a newer invocation is
        // currently running; only update `toolCallIdByAgentId` when no newer
        // active invocation owns `resolvedAgentId`.
        const activeOwner = state.activeCallIdByAgentId.get(resolvedAgentId);
        const isNewerOwnerActive = Boolean(
          activeOwner && activeOwner !== toolCallId,
        );
        if (!activeOwner || activeOwner === toolCallId) {
          state.toolCallIdByAgentId.set(resolvedAgentId, toolCallId);
          state.activeCallIdByAgentId.delete(resolvedAgentId);
        }
        const migrateOpts = {
          agentId: resolvedAgentId,
          isNewerOwnerActive,
        };
        if (callKey) {
          if (
            state.tracker.completeTask(callKey, { kind: "subagent" }).removed
          ) {
            cleanedOrphan = true;
          }
          if (retirePlaceholderMeta(callKey, canonicalMetaId, migrateOpts)) {
            cleanedOrphan = true;
          }
        }
        const prevKey = state.subagentKeyByToolCallId.get(toolCallId);
        if (prevKey && prevKey !== canonicalKey && prevKey !== callKey) {
          if (
            state.tracker.completeTask(prevKey, { kind: "subagent" }).removed
          ) {
            cleanedOrphan = true;
          }
          if (retirePlaceholderMeta(prevKey, canonicalMetaId, migrateOpts)) {
            cleanedOrphan = true;
          }
        }
        state.subagentKeyByToolCallId.set(toolCallId, canonicalKey);
      }
      return cleanedOrphan;
    }

    // 2. Unmatched agent-only terminal arrived earlier (e.g. vendor `agent_idle`
    //    before disk `subagent.started` revealed `agentId` <-> `toolCallId`).
    //    Consume one unmatched completion token for this `agentId` so a later
    //    re-invocation of the same resumable `agentId` with a new `toolCallId`
    //    is tracked normally!
    const unmatchedCount = resolvedAgentId
      ? (state.unmatchedCompletedAgentIds.get(resolvedAgentId) ?? 0)
      : 0;
    if (resolvedAgentId && unmatchedCount > 0) {
      const canonicalMetaId = sanitizeTaskId("sub", resolvedAgentId);
      if (unmatchedCount === 1) {
        state.unmatchedCompletedAgentIds.delete(resolvedAgentId);
      } else {
        state.unmatchedCompletedAgentIds.set(
          resolvedAgentId,
          unmatchedCount - 1,
        );
      }
      let cleanedOrphan = false;
      if (toolCallId) {
        state.completedSubagentCallIds.add(toolCallId);
        const activeOwner = state.activeCallIdByAgentId.get(resolvedAgentId);
        const isNewerOwnerActive = Boolean(
          activeOwner && activeOwner !== toolCallId,
        );
        if (!activeOwner || activeOwner === toolCallId) {
          state.toolCallIdByAgentId.set(resolvedAgentId, toolCallId);
          state.activeCallIdByAgentId.delete(resolvedAgentId);
        }
        const migrateOpts = {
          agentId: resolvedAgentId,
          isNewerOwnerActive,
        };
        if (callKey) {
          if (
            state.tracker.completeTask(callKey, { kind: "subagent" }).removed
          ) {
            cleanedOrphan = true;
          }
          if (retirePlaceholderMeta(callKey, canonicalMetaId, migrateOpts)) {
            cleanedOrphan = true;
          }
        }
        const prevKey = state.subagentKeyByToolCallId.get(toolCallId);
        if (prevKey && prevKey !== canonicalKey && prevKey !== callKey) {
          if (
            state.tracker.completeTask(prevKey, { kind: "subagent" }).removed
          ) {
            cleanedOrphan = true;
          }
          if (retirePlaceholderMeta(prevKey, canonicalMetaId, migrateOpts)) {
            cleanedOrphan = true;
          }
        }
        state.subagentKeyByToolCallId.set(toolCallId, canonicalKey);
      }
      return cleanedOrphan;
    }

    const label =
      asString(data.agentDisplayName) ??
      asString(data.agentDescription) ??
      asString(data.agentName);
    let changed = false;
    const parsedStartMs = timestamp ? Date.parse(timestamp) : Number.NaN;
    if (toolCallId && resolvedAgentId) {
      state.toolCallIdByAgentId.set(resolvedAgentId, toolCallId);
      state.activeCallIdByAgentId.set(resolvedAgentId, toolCallId);
      if (Number.isFinite(parsedStartMs)) {
        state.activeStartMsByAgentId.set(resolvedAgentId, parsedStartMs);
      } else {
        state.activeStartMsByAgentId.delete(resolvedAgentId);
      }
      const prevKey = state.subagentKeyByToolCallId.get(toolCallId);
      if (prevKey && prevKey !== canonicalKey) {
        // Reconcile the temporary vendor-notification `sub-call-<toolCallId>` key
        // onto the canonical disk `sub-<agentId>` key without double-counting.
        state.tracker.completeTask(prevKey, { kind: "subagent" });
        retirePlaceholderMeta(prevKey, undefined);
        changed = true;
      }
      state.subagentKeyByToolCallId.set(toolCallId, canonicalKey);
    } else if (resolvedAgentId) {
      if (Number.isFinite(parsedStartMs)) {
        state.activeStartMsByAgentId.set(resolvedAgentId, parsedStartMs);
      } else {
        state.activeStartMsByAgentId.delete(resolvedAgentId);
      }
    } else if (toolCallId) {
      const existingKey = state.subagentKeyByToolCallId.get(toolCallId);
      if (existingKey && existingKey !== canonicalKey) {
        const metaId = toLiveMetaId(existingKey);
        let promoted = false;
        if (options?.isUnverifiedReplay) {
          if (!state.tracker.hasTask(existingKey)) {
            state.unverifiedReplayIds.add(metaId);
          }
        } else {
          promoted = state.unverifiedReplayIds.delete(metaId);
          const prevMeta = state.liveTaskMeta.get(metaId);
          state.liveTaskMeta.set(metaId, {
            id: metaId,
            kind: "subagent",
            nativeTaskId: prevMeta?.nativeTaskId ?? toolCallId,
            label: summarizeCopilotSubagentLabel(data, prevMeta?.label),
            ...((asString(data.agentDescription) ?? prevMeta?.detail)
              ? {
                  detail: truncateTaskSingleLine(
                    asString(data.agentDescription) ?? prevMeta?.detail,
                    240,
                  ),
                }
              : {}),
            originCallId: toolCallId,
            startedAt: timestamp ?? prevMeta?.startedAt,
            state: "running",
          });
        }
        const upserted = state.tracker.upsertTask({
          id: existingKey,
          kind: "subagent",
          ...(label ? { label } : {}),
        });
        return upserted || promoted;
      }
      state.subagentKeyByToolCallId.set(toolCallId, canonicalKey);
    }
    const metaId = resolvedAgentId
      ? sanitizeTaskId("sub", resolvedAgentId)
      : sanitizeTaskId("sub-call", toolCallId!);
    if (options?.isUnverifiedReplay) {
      if (!state.tracker.hasTask(canonicalKey)) {
        state.unverifiedReplayIds.add(metaId);
      }
    } else {
      if (state.unverifiedReplayIds.delete(metaId)) {
        changed = true;
      }
      const prevMeta = state.liveTaskMeta.get(metaId);
      const isRelaunch = Boolean(
        toolCallId &&
        prevMeta?.originCallId &&
        prevMeta.originCallId !== toolCallId,
      );
      const descDetail = truncateTaskSingleLine(
        asString(data.agentDescription) ??
          (isRelaunch ? undefined : prevMeta?.detail),
        240,
      );
      state.liveTaskMeta.set(metaId, {
        id: metaId,
        kind: "subagent",
        nativeTaskId: resolvedAgentId ?? toolCallId ?? metaId,
        label: summarizeCopilotSubagentLabel(
          data,
          isRelaunch ? undefined : prevMeta?.label,
        ),
        ...(descDetail ? { detail: descDetail } : {}),
        ...((toolCallId ?? (isRelaunch ? undefined : prevMeta?.originCallId))
          ? {
              originCallId:
                toolCallId ?? (isRelaunch ? undefined : prevMeta?.originCallId),
            }
          : {}),
        startedAt: timestamp ?? (isRelaunch ? undefined : prevMeta?.startedAt),
        state: "running",
      });
    }
    if (
      state.tracker.upsertTask({
        id: canonicalKey,
        kind: "subagent",
        ...(label ? { label } : {}),
      })
    ) {
      changed = true;
    }
    return changed;
  }

  private recordCopilotSubagentTerminal(
    state: CopilotBackgroundRuntimeState,
    data: Record<string, unknown>,
    agentId?: string,
    terminalState: "completed" | "failed" = "completed",
    timestamp?: string,
  ): boolean {
    const toolCallId = asString(data.toolCallId);
    const resolvedAgentId = agentId ?? asString(data.agentId);
    const keys = new Set<string>();
    const metadataKeys = new Set<string>();
    let matchedCallId = toolCallId;

    if (toolCallId) {
      // Deduplicate repeated tracker completions for an already-completed
      // invocation (e.g. disk `subagent.completed(call1)` already ran, `call2`
      // resumed the same `agentId`, and a delayed vendor `subagent.completed(call1)`
      // arrives): never let a stale completion touch a newer invocation's
      // `sub-<agentId>`, while still allowing a richer terminal correction
      // (e.g. `subagent.failed` arriving after `agent_idle`) to update metadata
      // when `sub-<agentId>` still belongs to `toolCallId`.
      const alreadyCompleted = state.completedSubagentCallIds.has(toolCallId);
      state.completedSubagentCallIds.add(toolCallId);
      keys.add(`sub-call-${toolCallId}`);
      metadataKeys.add(`sub-call-${toolCallId}`);
      const mappedKey = state.subagentKeyByToolCallId.get(toolCallId);
      const canonicalAgentId =
        resolvedAgentId ??
        (mappedKey?.startsWith("sub-") && !mappedKey.startsWith("sub-call-")
          ? mappedKey.slice("sub-".length)
          : undefined);
      const activeOwner = canonicalAgentId
        ? state.activeCallIdByAgentId.get(canonicalAgentId)
        : undefined;
      if (canonicalAgentId) {
        // Keep `toolCallIdByAgentId` populated for the just-completed invocation
        // (unless a newer invocation currently owns `activeCallIdByAgentId`) so
        // the paired `system.notification(agent_idle, agentId)` emitted right
        // after `subagent.completed` deduplicates against this completed call
        // instead of creating a stale unmatched token.
        if (!activeOwner || activeOwner === toolCallId) {
          state.toolCallIdByAgentId.set(canonicalAgentId, toolCallId);
        }
      }
      if (canonicalAgentId && (!activeOwner || activeOwner === toolCallId)) {
        metadataKeys.add(`sub-${canonicalAgentId}`);
        if (!alreadyCompleted) {
          keys.add(`sub-${canonicalAgentId}`);
        }
      } else if (
        mappedKey &&
        mappedKey !== `sub-call-${toolCallId}` &&
        (!canonicalAgentId || !activeOwner || activeOwner === toolCallId)
      ) {
        metadataKeys.add(mappedKey);
        if (!alreadyCompleted) {
          keys.add(mappedKey);
        }
      }
      if (canonicalAgentId && activeOwner === toolCallId) {
        state.activeCallIdByAgentId.delete(canonicalAgentId);
      }
    } else if (resolvedAgentId) {
      const activeOwner = state.activeCallIdByAgentId.get(resolvedAgentId);
      const lastKnownCall = state.toolCallIdByAgentId.get(resolvedAgentId);
      if (activeOwner) {
        matchedCallId = activeOwner;
        state.completedSubagentCallIds.add(activeOwner);
        state.activeCallIdByAgentId.delete(resolvedAgentId);
        keys.add(`sub-${resolvedAgentId}`);
        keys.add(`sub-call-${activeOwner}`);
        metadataKeys.add(`sub-${resolvedAgentId}`);
        metadataKeys.add(`sub-call-${activeOwner}`);
        const mappedKey = state.subagentKeyByToolCallId.get(activeOwner);
        if (mappedKey) {
          keys.add(mappedKey);
          metadataKeys.add(mappedKey);
        }
      } else if (
        lastKnownCall &&
        state.completedSubagentCallIds.has(lastKnownCall)
      ) {
        // Already completed via `subagent.completed`/`subagent.failed` for this
        // agent's latest invocation (or its vendor/disk duplicate): treat the
        // paired agent-only `system.notification` as a duplicate no-op rather
        // than queueing a stale unmatched completion token.
        matchedCallId = lastKnownCall;
        keys.add(`sub-${resolvedAgentId}`);
        keys.add(`sub-call-${lastKnownCall}`);
        metadataKeys.add(`sub-${resolvedAgentId}`);
        metadataKeys.add(`sub-call-${lastKnownCall}`);
      } else {
        keys.add(`sub-${resolvedAgentId}`);
        metadataKeys.add(`sub-${resolvedAgentId}`);
        if (lastKnownCall) {
          matchedCallId = lastKnownCall;
          state.completedSubagentCallIds.add(lastKnownCall);
          keys.add(`sub-call-${lastKnownCall}`);
          metadataKeys.add(`sub-call-${lastKnownCall}`);
          const mappedKey = state.subagentKeyByToolCallId.get(lastKnownCall);
          if (mappedKey) {
            keys.add(mappedKey);
            metadataKeys.add(mappedKey);
          }
        }
      }
    }

    let changed = false;
    for (const key of keys) {
      if (state.tracker.completeTask(key, { kind: "subagent" }).removed) {
        changed = true;
      }
    }
    let metadataChanged = false;
    for (const key of metadataKeys) {
      const metaId = key.startsWith("sub-call-")
        ? sanitizeTaskId("sub-call", key.slice("sub-call-".length))
        : key.startsWith("sub-")
          ? sanitizeTaskId("sub", key.slice("sub-".length))
          : sanitizeTaskId("sub", key);
      state.unverifiedReplayIds.delete(metaId);
      const prevMeta = state.liveTaskMeta.get(metaId);
      if (prevMeta) {
        // Never allow a delayed terminal event for an older invocation to
        // overwrite canonical metadata that already belongs to a newer callId.
        if (
          matchedCallId &&
          prevMeta.originCallId &&
          prevMeta.originCallId !== matchedCallId
        ) {
          continue;
        }
        const nextState =
          prevMeta.state === "failed" ? "failed" : terminalState;
        const nextEndedAt = timestamp ?? prevMeta.endedAt;
        const nextDuration =
          typeof data.durationMs === "number" &&
          Number.isFinite(data.durationMs)
            ? Math.max(0, Math.round(data.durationMs))
            : prevMeta.durationMs;
        const nextToolCalls =
          typeof data.totalToolCalls === "number" &&
          Number.isFinite(data.totalToolCalls)
            ? Math.max(0, Math.floor(data.totalToolCalls))
            : prevMeta.toolCalls;
        const nextTokens =
          typeof data.totalTokens === "number" &&
          Number.isFinite(data.totalTokens)
            ? Math.max(0, Math.floor(data.totalTokens))
            : prevMeta.tokens;
        if (
          nextState !== prevMeta.state ||
          nextEndedAt !== prevMeta.endedAt ||
          nextDuration !== prevMeta.durationMs ||
          nextToolCalls !== prevMeta.toolCalls ||
          nextTokens !== prevMeta.tokens
        ) {
          metadataChanged = true;
        }
        state.liveTaskMeta.set(metaId, {
          ...prevMeta,
          state: nextState,
          endedAt: nextEndedAt,
          ...(nextDuration !== undefined ? { durationMs: nextDuration } : {}),
          ...(nextToolCalls !== undefined ? { toolCalls: nextToolCalls } : {}),
          ...(nextTokens !== undefined ? { tokens: nextTokens } : {}),
        });
      }
    }
    // If this terminal arrived with only `agentId` (no known `toolCallId` yet
    // and no active tracker entry removed), remember a single unmatched
    // completion so a delayed disk `subagent.started` for that invocation does
    // not revive it (or clean up its orphaned `sub-call-<toolCallId>`), and
    // record canonical terminal metadata so a prior `agent_idle`/`agent_failed`
    // survives placeholder retirement.
    if (resolvedAgentId && !matchedCallId && !changed) {
      state.unmatchedCompletedAgentIds.set(
        resolvedAgentId,
        (state.unmatchedCompletedAgentIds.get(resolvedAgentId) ?? 0) + 1,
      );
      const canonicalMetaId = sanitizeTaskId("sub", resolvedAgentId);
      const existingCanonical = state.liveTaskMeta.get(canonicalMetaId);
      const activeOwner = state.activeCallIdByAgentId.get(resolvedAgentId);
      if (
        !activeOwner &&
        (!existingCanonical || existingCanonical.state !== "running")
      ) {
        const nextDuration =
          typeof data.durationMs === "number" &&
          Number.isFinite(data.durationMs)
            ? Math.max(0, Math.round(data.durationMs))
            : existingCanonical?.durationMs;
        const nextToolCalls =
          typeof data.totalToolCalls === "number" &&
          Number.isFinite(data.totalToolCalls)
            ? Math.max(0, Math.floor(data.totalToolCalls))
            : existingCanonical?.toolCalls;
        const nextTokens =
          typeof data.totalTokens === "number" &&
          Number.isFinite(data.totalTokens)
            ? Math.max(0, Math.floor(data.totalTokens))
            : existingCanonical?.tokens;
        state.liveTaskMeta.set(canonicalMetaId, {
          ...(existingCanonical ?? {
            id: canonicalMetaId,
            kind: "subagent",
            nativeTaskId: resolvedAgentId,
          }),
          state:
            existingCanonical?.state === "failed" ? "failed" : terminalState,
          ...((timestamp ?? existingCanonical?.endedAt)
            ? { endedAt: timestamp ?? existingCanonical?.endedAt }
            : {}),
          ...(nextDuration !== undefined ? { durationMs: nextDuration } : {}),
          ...(nextToolCalls !== undefined ? { toolCalls: nextToolCalls } : {}),
          ...(nextTokens !== undefined ? { tokens: nextTokens } : {}),
        });
        metadataChanged = true;
      }
    }
    return changed || metadataChanged;
  }

  private recordCopilotSystemNotificationCompletion(
    state: CopilotBackgroundRuntimeState,
    data: Record<string, unknown>,
    eventId?: string,
    timestamp?: string,
  ): boolean {
    const kind = asRecord(data.kind);
    const kindType = asString(kind?.type);
    if (!kindType) {
      return false;
    }
    if (
      kindType === "shell_completed" ||
      kindType === "shell_detached_completed"
    ) {
      const rawShellId =
        typeof kind?.shellId === "number"
          ? String(kind.shellId)
          : asString(kind?.shellId);
      if (!rawShellId) {
        return false;
      }
      const canonicalId = sanitizeTaskId("shell", rawShellId);
      const prevMeta = state.liveTaskMeta.get(canonicalId);
      const startedAtMs =
        typeof kind?.startedAt === "number" && Number.isFinite(kind.startedAt)
          ? kind.startedAt
          : undefined;
      const endedMs = timestamp ? Date.parse(timestamp) : Number.NaN;
      const prevStartMs = prevMeta?.startedAt
        ? Date.parse(prevMeta.startedAt)
        : Number.NaN;
      if (
        prevMeta &&
        Number.isFinite(prevStartMs) &&
        ((startedAtMs !== undefined && startedAtMs < prevStartMs) ||
          (Number.isFinite(endedMs) && endedMs < prevStartMs))
      ) {
        return false;
      }
      state.unverifiedReplayIds.delete(canonicalId);
      const exitCode =
        typeof kind?.exitCode === "number" ? kind.exitCode : undefined;
      const shellState: "completed" | "failed" =
        exitCode === undefined || exitCode === 0 ? "completed" : "failed";
      const startedAt =
        prevMeta?.startedAt ??
        (startedAtMs !== undefined
          ? new Date(startedAtMs).toISOString()
          : undefined);
      const startMs = startedAt ? Date.parse(startedAt) : Number.NaN;
      const durationMs =
        Number.isFinite(endedMs) &&
        Number.isFinite(startMs) &&
        endedMs >= startMs
          ? endedMs - startMs
          : prevMeta?.durationMs;
      state.liveTaskMeta.set(canonicalId, {
        ...(prevMeta ?? {
          id: canonicalId,
          kind: "shell",
          nativeTaskId: rawShellId,
        }),
        label:
          prevMeta?.label ??
          truncateTaskSingleLine(asString(kind?.description), 160) ??
          `Shell ${rawShellId}`,
        state: shellState,
        ...(startedAt ? { startedAt } : {}),
        ...(timestamp ? { endedAt: timestamp } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      return state.tracker.completeTask(`shell-${rawShellId}`, {
        kind: "shell",
      }).removed;
    }
    if (
      kindType === "agent_idle" ||
      kindType === "agent_completed" ||
      kindType === "agent_failed"
    ) {
      const agentId = asString(kind?.agentId);
      if (!agentId) {
        return false;
      }
      const dedupeKeys: string[] = [];
      if (eventId) {
        dedupeKeys.push(`id:${eventId}`);
      }
      if (timestamp) {
        dedupeKeys.push(`ts:${kindType}:${agentId}:${timestamp}`);
      }
      if (dedupeKeys.some((k) => state.seenAgentNotificationKeys.has(k))) {
        return false;
      }
      for (const k of dedupeKeys) {
        state.seenAgentNotificationKeys.add(k);
      }
      // If a newer invocation for `agentId` is currently active with a known
      // start timestamp strictly after this agent-only notification's timestamp,
      // reject the stale delayed notification without completing the new run.
      const noticeMs = timestamp ? Date.parse(timestamp) : Number.NaN;
      const activeStartMs = state.activeStartMsByAgentId.get(agentId);
      if (
        Number.isFinite(noticeMs) &&
        activeStartMs !== undefined &&
        noticeMs < activeStartMs
      ) {
        return false;
      }
      return this.recordCopilotSubagentTerminal(
        state,
        {},
        agentId,
        kindType === "agent_failed" ? "failed" : "completed",
        timestamp,
      );
    }
    return false;
  }

  private observeCopilotDiskLineForBackgroundTasks(
    state: CopilotBackgroundRuntimeState,
    rawLine: string,
    options?: { isUnverifiedReplay?: boolean },
  ): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return false;
    }
    const record = asRecord(parsed);
    if (!record) {
      return false;
    }
    const type = asString(record.type);
    if (!type) {
      return false;
    }
    const data = asRecord(record.data) ?? {};
    const agentId = asString(record.agentId);
    const eventId = asString(record.id);
    const timestamp = asString(record.timestamp);

    if (type === "session.shutdown") {
      state.asyncShellCalls.clear();
      return false;
    }
    if (type === "subagent.started") {
      return this.recordCopilotSubagentStarted(
        state,
        data,
        agentId,
        timestamp,
        options,
      );
    }
    if (type === "subagent.completed" || type === "subagent.failed") {
      return this.recordCopilotSubagentTerminal(
        state,
        data,
        agentId,
        type === "subagent.failed" ? "failed" : "completed",
        timestamp,
      );
    }
    if (type === "system.notification") {
      return this.recordCopilotSystemNotificationCompletion(
        state,
        data,
        eventId,
        timestamp,
      );
    }
    if (isCopilotSubagentRecord(record, data)) {
      return false;
    }
    if (type === "tool.execution_start") {
      const callId = asString(data.toolCallId);
      const toolName = asString(data.toolName)?.toLowerCase();
      const args = asRecord(data.arguments);
      if (
        callId &&
        toolName &&
        !asString(data.mcpServerName) &&
        COPILOT_SHELL_EXEC_TOOLS.has(toolName) &&
        asString(args?.mode)?.toLowerCase() === "async"
      ) {
        const label =
          asString(args?.description) ??
          asString(args?.command) ??
          asString(args?.cmd);
        const detail = asString(args?.command) ?? asString(args?.cmd);
        state.asyncShellCalls.set(callId, {
          ...(label ? { label: truncateTitle(label) } : {}),
          ...(detail && detail !== label
            ? { detail: truncateTaskSingleLine(detail, 240) }
            : {}),
          ...(timestamp ? { startedAt: timestamp } : {}),
          ...(options?.isUnverifiedReplay ? { unverifiedReplay: true } : {}),
        });
      }
      return false;
    }
    if (type === "tool.execution_complete") {
      const callId = asString(data.toolCallId);
      if (!callId) {
        return false;
      }
      const pendingShell = state.asyncShellCalls.get(callId);
      if (!pendingShell) {
        return false;
      }
      state.asyncShellCalls.delete(callId);
      const resultRec = asRecord(data.result);
      const shellRec = asRecord(data.shellExecution);
      const rawContent =
        typeof resultRec?.content === "string" ? resultRec.content : undefined;
      let exitCode: number | undefined;
      if (typeof shellRec?.exitCode === "number") {
        exitCode = shellRec.exitCode;
      } else if (rawContent) {
        const match = SHELL_EXIT_CODE_PATTERN.exec(rawContent);
        if (match) {
          exitCode = Number(match[2]);
        }
      }
      if (data.success === false || exitCode !== undefined) {
        return false;
      }
      const shellId =
        extractCopilotShellIdFromResult(data, rawContent) ?? callId;
      const canonicalId = sanitizeTaskId("shell", shellId);
      const prevMeta = state.liveTaskMeta.get(canonicalId);
      const isNewInvocationForShellId = Boolean(
        (prevMeta &&
          (prevMeta.originCallId
            ? prevMeta.originCallId !== callId
            : prevMeta.state !== "running")) ||
        Array.from(state.shellTaskIdByCallId.entries()).some(
          ([existingCall, mappedId]) =>
            mappedId === canonicalId && existingCall !== callId,
        ),
      );
      if (isNewInvocationForShellId) {
        state.shellOutputBuffers.delete(canonicalId);
        for (const [existingCall, mappedId] of Array.from(
          state.shellTaskIdByCallId.entries(),
        )) {
          if (mappedId === canonicalId && existingCall !== callId) {
            state.shellTaskIdByCallId.delete(existingCall);
          }
        }
      }
      state.shellTaskIdByCallId.set(callId, canonicalId);
      const placeholderBufKey = sanitizeTaskId("shell", callId);
      if (placeholderBufKey !== canonicalId) {
        const placeholderBuf = state.shellOutputBuffers.get(placeholderBufKey);
        if (placeholderBuf) {
          state.shellOutputBuffers.delete(placeholderBufKey);
          const existingCanonicalBuf =
            state.shellOutputBuffers.get(canonicalId);
          if (!existingCanonicalBuf) {
            state.shellOutputBuffers.set(canonicalId, placeholderBuf);
          } else {
            existingCanonicalBuf.prependBuffer(placeholderBuf);
          }
        }
      }
      const trackerKey = `shell-${shellId}`;
      const isReplayShell = Boolean(
        options?.isUnverifiedReplay || pendingShell.unverifiedReplay,
      );
      let promoted = false;
      if (isReplayShell) {
        // Retire any stale terminal runtime metadata for a reused shell ID so
        // an unverified historical launch cannot inherit an earlier replayed
        // `shell_completed` record as if this newer invocation finished.
        state.liveTaskMeta.delete(canonicalId);
        if (!state.tracker.hasTask(trackerKey)) {
          state.unverifiedReplayIds.add(canonicalId);
        }
      } else {
        promoted = state.unverifiedReplayIds.delete(canonicalId);
        state.liveTaskMeta.set(canonicalId, {
          id: canonicalId,
          kind: "shell",
          nativeTaskId: shellId,
          ...(pendingShell.label ? { label: pendingShell.label } : {}),
          ...(pendingShell.detail ? { detail: pendingShell.detail } : {}),
          originCallId: callId,
          ...((pendingShell.startedAt ?? timestamp)
            ? { startedAt: pendingShell.startedAt ?? timestamp }
            : {}),
          state: "running",
        });
      }
      const upserted = state.tracker.upsertTask({
        id: trackerKey,
        kind: "shell",
        ...(pendingShell.label ? { label: pendingShell.label } : {}),
      });
      return upserted || promoted;
    }
    return false;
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
      this.taskProjection.delete(tail.nativeId);
      this.clearSessionActivityEmitTimer(tail.nativeId);
      this.lastEmittedActivityBySession.delete(tail.nativeId);
    }
  }
}
