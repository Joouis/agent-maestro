import { execFile, spawn } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import { PodiumSessionConfigStore } from "../../server/utils/podiumSessionConfigStore";
import {
  buildCliSpawnSpec,
  createCliVersionCache,
  isCliAvailable,
  probeCliVersion,
  terminateChildProcess,
} from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";
import {
  DEFAULT_BACKGROUND_IDLE_MAX_MS,
  ManagedBackgroundTaskTracker,
  type ManagedBackgroundTaskTrackerOptions,
  PHASE1_TASK_CAPABILITIES,
  READ_ONLY_SUBAGENT_CAPABILITIES,
  SessionTaskProjectionStore,
  activitySummariesEqual,
  deriveSessionActivitySummary,
  sanitizeTaskId,
  truncateTaskMultiline,
  truncateTaskSingleLine,
} from "../backgroundTasks";
import type { AgentDriver, ProbeOptions } from "../driver";
import { readQuestions } from "../interactionSignals";
import {
  JsonlTailLimitError,
  JsonlTailer,
  type JsonlTailerOptions,
} from "../jsonlTailer";
import { MAX_SESSION_TITLE_LENGTH, deriveForkTitle } from "../sessionSemantics";
import {
  TurnJournal,
  createJournalFactory,
  createTurnStarter,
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
  type PendingInteraction,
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
} from "../types";
import {
  AcpClient,
  type AcpClientOptions,
  AcpRpcError,
  type AcpSessionSummary,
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
import { verifyAuthorizedDirectoryIdentity } from "./cwdValidation";
import {
  DEFAULT_TASK_OUTPUT_BYTES,
  FORK_SIDECAR_MAX_BYTES,
  MAX_TASK_OUTPUT_BYTES,
  type SerializedCwdIdentity,
  assertSafeDescendantDir,
  checkExactCaseEntry,
  isCrossOsStorageHome,
  isSafeNativeId,
  parseSerializedCwdIdentity,
  readSafeBoundedTailFile,
  readSafeBoundedTextFile,
  serializeCwdIdentity,
  writeSafeAtomicTextFile,
} from "./pathSafety";

const READ_ONLY_AGY_CAPABILITIES: AgentCapabilities = {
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

const DISCOVERED_AGY_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
  renameSession: false,
  configureSession: true,
  createSession: true,
  deleteSession: true,
  queueMessage: true,
};

const MANAGED_AGY_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: true,
  interruptTurn: true,
  forkSession: false,
  renameSession: false,
  configureSession: true,
  createSession: true,
  deleteSession: true,
  queueMessage: true,
};

const AGY_BYPASS_PERMISSION_MODE = "bypassPermissions";

const AGY_BYPASS_MODE_OPTION: SessionConfigOption = {
  value: AGY_BYPASS_PERMISSION_MODE,
  label: "Bypass Permissions",
  description:
    "Auto-approve all tool permission requests (--dangerously-skip-permissions).",
  dangerous: true,
};

const AGY_FALLBACK_MODES: readonly SessionConfigOption[] = [
  {
    value: "default",
    label: "Default",
    description: "Ask before edits and commands, per your permission settings.",
  },
  {
    value: "accept-edits",
    label: "Accept edits",
    description: "Approve file edits in the workspace without asking.",
  },
  {
    value: "plan",
    label: "Plan",
    description: "Plan carefully before executing a task.",
  },
  AGY_BYPASS_MODE_OPTION,
];

const AGY_VALID_MODES = new Set([
  "default",
  "accept-edits",
  "plan",
  AGY_BYPASS_PERMISSION_MODE,
]);
const AGY_ACP_WIRE_MODES = new Set(["default", "accept-edits", "plan"]);
const AGY_VALID_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const AGY_EFFORT_SUFFIX_PATTERN =
  /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/i;

export function splitAgyModelAndEffort(rawModel: string): {
  model: string;
  effort?: string;
} {
  const trimmed = rawModel.trim();
  const match = AGY_EFFORT_SUFFIX_PATTERN.exec(trimmed);
  if (!match) {
    return { model: trimmed };
  }
  return { model: match[1], effort: match[2].toLowerCase() };
}

export function parseAgyModelsCliOutput(stdout: string): {
  models: SessionConfigOption[];
  effortsByModel: Map<string, string[]>;
} {
  const models: SessionConfigOption[] = [];
  const labelByModel = new Map<string, string>();
  const effortsByModel = new Map<string, string[]>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const [idPart, displayPart] = line.split("\t");
    const rawId = idPart?.trim();
    if (!rawId) {
      continue;
    }
    const { model, effort } = splitAgyModelAndEffort(rawId);
    const cleanedLabel = (displayPart?.trim() ?? model).replace(
      /\s*\((?:None|Minimal|Low|Medium|High|XHigh|Max)\)\s*$/i,
      "",
    );
    if (!labelByModel.has(model)) {
      labelByModel.set(model, cleanedLabel || model);
    }
    if (effort) {
      const list = effortsByModel.get(model) ?? [];
      if (!list.includes(effort)) {
        list.push(effort);
        effortsByModel.set(model, list);
      }
    }
  }

  for (const [value, label] of labelByModel) {
    const supportedEfforts = effortsByModel.get(value) ?? [];
    models.push({
      value,
      label,
      supportedEfforts,
    });
  }

  return { models, effortsByModel };
}

const MAX_HOT_TAILS = 12;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const CLI_CHECK_CACHE_MS = 30_000;
const LOCK_PROBE_CACHE_MS = 2_000;
const LOCK_PROBE_TIMEOUT_MS = 1_500;
const LOCK_PROBE_CONCURRENCY = 6;
const CONVERSATIONS_LIST_CACHE_MS = 5_000;
const CONVERSATIONS_LIST_TIMEOUT_MS = 5_000;
const ACP_LIST_CACHE_MS = 60_000;
const ACP_LIST_FAILURE_BACKOFF_MS = 60_000;
const CLI_MODELS_FAILURE_BACKOFF_MS = 30_000;
const SUMMARY_DB_FAILURE_BACKOFF_MS = 5_000;
const MAX_TITLE_LENGTH = MAX_SESSION_TITLE_LENGTH;
const AGY_FORK_MARKER_FILENAME = ".podium-fork.json";

function agyPermissionRank(mode: string | undefined): number {
  switch (mode) {
    case "plan":
      return 0;
    case "default":
      return 1;
    case "accept-edits":
      return 2;
    case "bypassPermissions":
      return 3;
    default:
      return 1;
  }
}

function isAgyPermissionDowngrade(
  nextMode: string,
  priorMode: string | undefined,
  safeMode: string | undefined,
): boolean {
  const baseline = priorMode ?? safeMode ?? "plan";
  return agyPermissionRank(nextMode) < agyPermissionRank(baseline);
}
const AGY_FORK_CLOSE_TIMEOUT_MS = 2_000;
const AGY_CLEAN_TIMEOUT_MS = 30_000;
const AGY_CLEAN_KILL_GRACE_MS = 2_000;

interface AgyForkMarker {
  forkedFrom: string;
  title: string;
  cwd: string;
  cwdIdentity?: SerializedCwdIdentity;
  safePermissionMode: string;
  explicitPermissionMode?: string;
  createdAt: string;
}

function parseAgyForkMarker(raw: string): AgyForkMarker | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const rec = asRecord(parsed);
  if (!rec) {
    return undefined;
  }
  const forkedFrom = asString(rec.forkedFrom);
  if (!forkedFrom || !/^antigravity:[A-Za-z0-9._-]+$/.test(forkedFrom)) {
    return undefined;
  }
  const safePermissionMode = asString(rec.safePermissionMode);
  if (!safePermissionMode || !AGY_ACP_WIRE_MODES.has(safePermissionMode)) {
    return undefined;
  }
  const explicitRaw = asString(rec.explicitPermissionMode);
  const explicitPermissionMode =
    explicitRaw && AGY_VALID_MODES.has(explicitRaw) ? explicitRaw : undefined;
  const title = asString(rec.title) ?? "";
  const cwd = asString(rec.cwd) ?? "";
  const rawCreatedAt = asString(rec.createdAt);
  const createdAt =
    rawCreatedAt && !Number.isNaN(Date.parse(rawCreatedAt)) ? rawCreatedAt : "";
  const parsedIdentity = parseSerializedCwdIdentity(
    rec.cwdIdentity,
    cwd || undefined,
  );
  return {
    forkedFrom,
    title,
    cwd,
    ...(parsedIdentity
      ? { cwdIdentity: serializeCwdIdentity(parsedIdentity) }
      : {}),
    safePermissionMode,
    ...(explicitPermissionMode ? { explicitPermissionMode } : {}),
    createdAt,
  };
}

const BUSY_LOCK_REASON = "Open in another Antigravity window — live watch only";
const CLI_MISSING_REASON =
  "Antigravity CLI (`agy`) not found on PATH — live watch only";
const CROSS_OS_MOUNT_WARNING =
  "Antigravity home is on a cross-OS mount — interactive control disabled (live watch only)";
const CUSTOM_HOME_WATCH_ONLY_WARNING =
  "Custom Antigravity home is outside ~/.gemini — interactive control disabled (live watch only)";

const USER_REQUEST_BLOCK_PATTERN =
  /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/i;
const ADDITIONAL_METADATA_PATTERN =
  /\r?\n?<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*$/i;
const TRANSCRIPT_TIMESTAMP_HEADER_PATTERN =
  /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?/;
const COMMAND_EXIT_CODE_PATTERN = /^Command exited with code\s+(\d+)\./m;
const ANNOTATION_TITLE_PATTERN = /^title:\s*"((?:[^"\\]|\\.)*)"/m;
const AGY_SYSTEM_MESSAGE_BLOCK_PATTERN =
  /(?:^|\r?\n)<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i;
const AGY_SYSTEM_MESSAGE_HEADER_PATTERN =
  /^\[Message\]\s+(?:timestamp=\S+\s+)?sender=(\S+)\s+(?:priority=\S+\s+)?content=([\s\S]*)$/;
const AGY_RUNNING_TASK_ID_PATTERN = /\btask id:\s*([^\s/]+)\/task-(\d+)\b/i;
const AGY_TASK_DESCRIPTION_PATTERN = /^Task Description:\s*(.+)$/m;
const AGY_SUBAGENT_CREATED_PREFIX = "Created the following subagent:";
const AGY_SENDER_TASK_PATTERN = /^([^/\s]+)\/task-(\d+)$/i;
const AGY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_TASK_LOG_NAME_PATTERN = /^task-\d+\.log$/;
const AGY_CHILD_TRANSCRIPT_PREFIX = "child-transcript:";
const AGY_STOP_ALL_TASKS_PATTERN =
  /\b(?:all\s+(?:background\s+)?tasks?\s+(?:were\s+)?(?:stopped|terminated|canceled|cancelled)|server\s+restarted[\s\S]*?(?:stopped|terminated|canceled|cancelled)\s+(?:all\s+)?(?:running\s+)?tasks?)\b/i;
const AGY_TERMINAL_GENERIC_STATUSES = new Set([
  "DONE",
  "ERROR",
  "CANCELED",
  "INVALID",
]);
const ACTIVITY_UPSERT_DEBOUNCE_MS = 500;
const MAX_CONSECUTIVE_IDLE_POLL_FAILURES = 3;

export interface AgyDriverOptions {
  /** Resolves the Antigravity CLI data dir (defaults to `~/.gemini/antigravity-cli`). */
  getAgyHome?: () => string;
  /** Override home directory used to detect default Antigravity home (for tests). */
  getHomeDir?: () => string;
  /** Override `agy` binary path/name (default `"agy"`). */
  agyCommand?: string;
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
  /** Injectable external lock check for tests (`true` = locked by external process). */
  isPresenceLocked?: (lockPath: string, nativeId: string) => Promise<boolean>;
  /** Injectable ACP `session/list` metadata loader for tests. */
  fetchAcpSessionList?: () => Promise<AcpSessionSummary[]>;
  /** Injectable ACP transport factory for unit tests. */
  createTransport?: (
    nativeId: string,
    cwd: string,
    options?: { bypassPermissions?: boolean },
  ) => AcpTransport;
  /** Override `agy conversations clean` timeout (ms) for tests. */
  deleteTimeoutMs?: number;
  /** Injectable `agy conversations clean` runner for unit tests. */
  runDeleteCommand?: (
    nativeId: string,
    timeoutMs: number,
  ) => Promise<{
    code: number | null;
    timedOut: boolean;
    stderr: string;
    waitForExit?: () => Promise<void>;
  }>;
  /** Injectable fail-closed presence lock probe for unit tests. */
  probePresenceLockForDelete?: (
    lockPath: string,
    nativeId: string,
  ) => Promise<"locked" | "unlocked" | "unknown">;
  /** Injectable `flock` availability check for tests. */
  flockAvailable?: boolean;
  /** Injectable `execFile` runner for tests (used by flock / conversations list). */
  execFileFn?: (
    command: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** Override background-task inactivity ceiling (ms) before releasing an idle runtime (default 30 min). */
  backgroundIdleMaxMs?: number;
  /** Optional clock override for deterministic background-task deferral tests. */
  now?: () => number;
  /** Optional stat probe override for task log growth checks in tests. */
  probeTaskLogActivity?: ManagedBackgroundTaskTrackerOptions["probeLogActivity"];
  /** Optional `JsonlTailer` limits (for unit tests exercising oversized transcripts). */
  tailerOptions?: JsonlTailerOptions;
  /** Optional persistent Podium metadata store mapping `sessionId` to saved session config. */
  sessionConfigStore?: PodiumSessionConfigStore;
}

interface AgyBackgroundRuntimeState {
  tracker: ManagedBackgroundTaskTracker;
  /** Only steps with `step_index > floorStepIndex` belong to this live managed runtime. */
  floorStepIndex: number;
  /** True when the initial disk baseline poll failed on an existing non-empty transcript. */
  baselineUnverified: boolean;
  /** File path + inode identity + skipped-line count observed when this runtime's baseline was established. */
  baselineSkipped?: {
    filePath: string;
    dev: number;
    ino: number;
    count: number;
  };
  /** True if an oversized line was skipped after this runtime's baseline (fail closed on unconfirmed Delete/restart without disabling future step tracking). */
  postBaselineSkippedLines: boolean;
  /** Step keys (`step_index:type:status`) already observed by this tracker (prevents duplicates on full<->compact switches without dropping out-of-order steps). */
  observedStepKeys: Set<string>;
  /** Subagent conversation IDs spawned during this runtime (used to re-track `send_message` wake-ups). */
  knownSubagentIds: Set<string>;
  /** True after a post-floor completion notice woke follow-up steps (`PLANNER_RESPONSE` with tool calls or `GENERIC`) that have not yet reached `planner_final` or `error`. */
  postNoticeFollowUpPending: boolean;
  /** Whether a post-floor background/subagent completion `SYSTEM_MESSAGE` has been seen in this idle window. */
  sawCompletionNotice: boolean;
  /** True after an interrupted turn or idle `session/cancel` until a verified disk poll reconciles killed shell tasks. */
  pendingShellCancelReconcile: boolean;
  /** Consecutive transcript refresh failures while deferring idle release. */
  consecutivePollFailures: number;
  activityEmitTimer?: NodeJS.Timeout;
  lastEmittedActivity?: SessionActivitySummary;
}

interface AgySharedCatalog {
  models: SessionConfigOption[];
  efforts: SessionConfigOption[];
  permissionModes: SessionConfigOption[];
}

interface HistoryEntryMeta {
  workspace?: string;
  display?: string;
  timestampMs: number;
}

interface ConversationSummaryMeta {
  nonTopLevel: boolean;
  nestingDepth: number;
  parentConversationId?: string;
  spawnerConversationId?: string;
  agentName?: string;
}

interface ConversationSummariesCache {
  dbPath: string;
  fingerprint: string;
  byId: Map<string, ConversationSummaryMeta>;
}

interface AgyDiskTaskState {
  id: string;
  kind: SessionTaskKind;
  nativeTaskId: string;
  label: string;
  detail?: string;
  resultSummary?: string;
  originCallId?: string;
  childSessionId?: string;
  state: SessionTaskState;
  stateEvidence: "transcript" | "inferred";
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
}

interface AgySubagentDescriptorMeta {
  role?: string;
  typeName?: string;
}

interface AgyNormalizerState {
  /** True when normalizing a child subagent transcript so initial non-explicit prompts stay visible. */
  isChildTranscript?: boolean;
  unresolved?: number;
  anonymousResults?: number;
  overlap?: "waiting" | "batch" | "unverified";
  nativeOnly?: Map<string, string | null>;
  batch?: number;
  hasPrompt?: boolean;
  finalStep?: number;
  contentStep?: number;
  seq: number;
  visibleEvents?: Set<string>;
  pendingToolCallIds: Array<{
    callId: string;
    name: string;
    nativeId?: string;
    question?: boolean;
  }>;
  /** Remembered metadata for task-launching tool calls keyed by Podium `callId`. */
  taskLaunchMetaByCallId?: Map<
    string,
    {
      toolName: string;
      label: string;
      detail?: string;
      startedAt: string;
    }
  >;
  /** Pending `send_message` wake-ups awaiting a `DONE` GENERIC result before resetting subagent outcome. */
  pendingSubagentWakeByCallId?: Map<
    string,
    { canonicalSubId: string; ts: string }
  >;
  /** Disk-projected shell, subagent, and timer tasks keyed by canonical task ID. */
  diskTasks?: Map<string, AgyDiskTaskState>;
  firstUserText?: string;
  createdAt?: string;
  model?: string;
  effort?: string;
  /** Highest numeric `step_index` observed in the transcript (used for runtime background-task floors). */
  maxStepIndex?: number;
  /** Historical subagent conversation IDs observed in the transcript (restored across runtime reloads without marking them active). */
  knownSubagentIds?: Set<string>;
  lastStepKind?:
    | "user"
    | "planner_tools"
    | "planner_final"
    | "generic_running"
    | "generic_done"
    | "error";
}

function pendingAgyQuestionId(state?: AgyNormalizerState): string | undefined {
  return state?.lastStepKind === "planner_tools"
    ? state.pendingToolCallIds.find((call) => call.question)?.callId
    : undefined;
}

interface AgyTranscript {
  filePath: string;
  stat: fs.Stats;
  kind: "full" | "compact";
}

interface AgySessionTail {
  nativeId: string;
  tailer: JsonlTailer;
  fileStat: fs.Stats;
  rejected: Partial<
    Record<AgyTranscript["kind"], { stat: fs.Stats; hadSkippedLines?: boolean }>
  >;
  normalizer: AgyNormalizerState;
  journal: TurnJournal;
  events: UnifiedEvent[];
  lastMtimeMs: number;
  lastReadError?: unknown;
  polling?: Promise<void>;
  pendingEmitEvents: boolean;
}

interface AgyChildTaskTail {
  childId: string;
  ownerParentIds: Set<string>;
  tailer: JsonlTailer;
  fileStat: fs.Stats;
  rejected: Partial<
    Record<AgyTranscript["kind"], { stat: fs.Stats; hadSkippedLines?: boolean }>
  >;
  normalizer: AgyNormalizerState;
  journal: TurnJournal;
  events: UnifiedEvent[];
  lastMtimeMs: number;
  polling?: Promise<void>;
  initHolders: number;
  listeners: Set<(event: SessionStreamEvent) => void>;
  pollTimer?: NodeJS.Timeout;
  taskProjection: SessionTaskProjectionStore;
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

/**
 * Strips `<USER_REQUEST>...</USER_REQUEST>` and trailing `<ADDITIONAL_METADATA>`
 * tags from Antigravity `USER_INPUT` records while preserving raw text if untagged.
 */
export function unwrapAgyUserRequest(raw: string): string {
  const match = USER_REQUEST_BLOCK_PATTERN.exec(raw);
  if (match) {
    return match[1].trim();
  }
  return raw.replace(ADDITIONAL_METADATA_PATTERN, "").trim();
}

/**
 * Parses `<agyHome>/annotations/<id>.pbtxt` (`title:"..."`).
 */
export function parseAgyAnnotationTitle(text: string): string | undefined {
  const match = ANNOTATION_TITLE_PATTERN.exec(text);
  if (!match) {
    return undefined;
  }
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

/**
 * Unwraps Antigravity transcript tool_calls `args` values where strings are
 * stored as JSON-encoded strings (e.g. `"\"/path/to/file\""`).
 */
function unwrapAgyToolArgs(
  rawArgs: unknown,
): Record<string, unknown> | undefined {
  const rec = asRecord(rawArgs);
  if (!rec) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
      ) {
        try {
          out[key] = JSON.parse(trimmed);
          continue;
        } catch {
          // Keep original string if not valid JSON.
        }
      }
    }
    out[key] = value;
  }
  return out;
}

export function classifyAgyToolKind(toolName: string): ToolKind {
  const lower = toolName.toLowerCase();
  if (
    lower === "run_command" ||
    lower === "command_status" ||
    lower === "send_command_input"
  ) {
    return "command";
  }
  if (
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "view_file_outline" ||
    lower === "view_code_item" ||
    lower === "list_dir"
  ) {
    return "file_read";
  }
  if (
    lower === "edit_file" ||
    lower === "write_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content"
  ) {
    return "file_edit";
  }
  if (
    lower === "grep_search" ||
    lower === "find_by_name" ||
    lower === "glob" ||
    lower === "search_codebase"
  ) {
    return "search";
  }
  if (
    lower === "search_web" ||
    lower === "read_url_content" ||
    lower === "open_browser_url"
  ) {
    return "web";
  }
  if (lower === "invoke_subagent" || lower === "run_workflow") {
    return "subagent";
  }
  if (lower.startsWith("mcp_")) {
    return "mcp";
  }
  return "other";
}

function summarizeAgyToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string | undefined {
  const lower = toolName.toLowerCase();
  if (lower === "manage_task") {
    const action = asString(args?.Action)?.toLowerCase();
    const taskId = asString(args?.TaskId);
    if (action === "list") {
      return "list";
    }
    if (action === "kill") {
      return taskId ? truncateTitle(`stop ${taskId}`) : "stop";
    }
    if (action === "send_input") {
      return taskId ? truncateTitle(`input ${taskId}`) : "input";
    }
    if (action === "status") {
      return taskId ? truncateTitle(`status ${taskId}`) : "status";
    }
    return taskId ? truncateTitle(taskId) : undefined;
  }
  if (lower === "schedule") {
    const prompt = asString(args?.Prompt);
    const cron = asString(args?.CronExpression);
    if (prompt) {
      return truncateTitle(prompt);
    }
    if (cron) {
      return truncateTitle(cron);
    }
    if (typeof args?.DurationSeconds === "number") {
      return `${args.DurationSeconds}s`;
    }
    return undefined;
  }
  if (lower === "manage_subagents") {
    const action = asString(args?.Action)?.toLowerCase();
    if (action === "list") {
      return "list";
    }
    if (action === "kill" || action === "kill_all") {
      return action === "kill_all" ? "stop all" : "stop";
    }
    return action;
  }
  if (lower === "send_message") {
    const recipient = asString(args?.Recipient);
    return recipient ? truncateTitle(recipient) : undefined;
  }
  if (lower === "define_subagent") {
    const name = asString(args?.Name);
    return name ? truncateTitle(name) : undefined;
  }
  if (!args) {
    return toolName;
  }
  const summary =
    asString(args.toolSummary) ??
    asString(args.CommandLine) ??
    asString(args.Path) ??
    asString(args.AbsolutePath) ??
    asString(args.query) ??
    asString(args.Query) ??
    asString(args.Url) ??
    asString(args.Role);
  return summary ? truncateTitle(summary) : toolName;
}

interface ParsedAgySystemNotice {
  origin: "background_task" | "subagent";
  taskId?: string;
  status: SessionTaskState;
  label?: string;
  text: string;
  exitCode?: number;
  durationMs?: number;
  stopAllShellTasks?: boolean;
}

const AGY_DURATION_LINE_PATTERN = /^Duration:\s*([^\r\n]+)/im;

function parseAgyDurationMs(rawBody: string): number | undefined {
  const match = AGY_DURATION_LINE_PATTERN.exec(rawBody);
  if (!match) {
    return undefined;
  }
  const token = match[1].trim();
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let totalMs = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(token)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val)) {
      continue;
    }
    matched = true;
    const unit = m[2].toLowerCase();
    if (unit === "ms") {
      totalMs += val;
    } else if (unit === "s") {
      totalMs += val * 1000;
    } else if (unit === "m") {
      totalMs += val * 60_000;
    } else if (unit === "h") {
      totalMs += val * 3_600_000;
    }
  }
  return matched ? Math.round(totalMs) : undefined;
}

/**
 * Extracts `conversationId` from Antigravity's `Created the following subagent: {...}`
 * output, handling nested JSON objects cleanly via balanced-brace scanning.
 */
function extractAgyCreatedSubagentId(rawContent: string): string | undefined {
  const prefixIdx = rawContent.indexOf(AGY_SUBAGENT_CREATED_PREFIX);
  if (prefixIdx < 0) {
    return undefined;
  }
  const start = rawContent.indexOf(
    "{",
    prefixIdx + AGY_SUBAGENT_CREATED_PREFIX.length,
  );
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rawContent.length; i++) {
    const ch = rawContent[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const obj = asRecord(JSON.parse(rawContent.slice(start, i + 1)));
          const childId = asString(obj?.conversationId);
          return childId && isSafeNativeId(childId) ? childId : undefined;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/**
 * Classifies Antigravity task completion notice status without letting arbitrary
 * command stdout override an explicit exit code:
 * 1. Explicit `Command exited with code N.` is authoritative (`0` -> `completed`, non-zero -> `failed`).
 * 2. Otherwise inspect only the header line(s) before command output for cancellation / failure keywords.
 */
function classifyAgyTaskNoticeStatus(cleanedBody: string): SessionTaskState {
  const exitMatch = COMMAND_EXIT_CODE_PATTERN.exec(cleanedBody);
  if (exitMatch) {
    return Number(exitMatch[1]) === 0 ? "completed" : "failed";
  }
  const headerPart =
    cleanedBody.split(/\r?\n\r?\n|Output:|Stdout:|Stderr:/i)[0] ?? cleanedBody;
  const firstLine = headerPart.split(/\r?\n/)[0] ?? headerPart;
  if (/\b(?:canceled|cancelled|killed|stopped|terminated)\b/i.test(firstLine)) {
    return "cancelled";
  }
  if (/\b(?:failed|error)\b/i.test(firstLine)) {
    return "failed";
  }
  return "completed";
}

/**
 * Parses Antigravity `SYSTEM_MESSAGE` records carrying structured `[Message]`
 * background-task completion / cancellation notices or subagent replies.
 * Returns `undefined` for ordinary system prompts and internal briefs so they
 * remain skipped.
 */
export function parseAgySystemMessageNotice(
  rawContent: string,
): ParsedAgySystemNotice | undefined {
  const blockMatch = AGY_SYSTEM_MESSAGE_BLOCK_PATTERN.exec(rawContent);
  if (!blockMatch) {
    return undefined;
  }
  const inner = blockMatch[1].trim();
  if (!inner) {
    return undefined;
  }
  const headerMatch = AGY_SYSTEM_MESSAGE_HEADER_PATTERN.exec(inner);
  if (!headerMatch) {
    if (AGY_STOP_ALL_TASKS_PATTERN.test(inner)) {
      return {
        origin: "background_task",
        status: "cancelled",
        text: inner,
        stopAllShellTasks: true,
      };
    }
    return undefined;
  }

  const sender = headerMatch[1].trim();
  const body = headerMatch[2].trim();
  const cleanedBody = body.replace(/\r?\nLog:\s*file:\/\/[^\n]+/gi, "").trim();

  const taskSenderMatch = AGY_SENDER_TASK_PATTERN.exec(sender);
  if (taskSenderMatch) {
    const taskNum = taskSenderMatch[2];
    const status = classifyAgyTaskNoticeStatus(cleanedBody);
    const exitMatch = COMMAND_EXIT_CODE_PATTERN.exec(cleanedBody);
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
    const durationMs = parseAgyDurationMs(cleanedBody);
    return {
      origin: "background_task",
      taskId: `shell-task-${taskNum}`,
      status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      text: cleanedBody || `Background task ${taskNum} ${status}`,
    };
  }

  if (sender.toLowerCase() === "system") {
    if (AGY_STOP_ALL_TASKS_PATTERN.test(cleanedBody)) {
      return {
        origin: "background_task",
        status: "cancelled",
        text: cleanedBody || "Background tasks stopped",
        stopAllShellTasks: true,
      };
    }
    const bodyTaskMatch = AGY_RUNNING_TASK_ID_PATTERN.exec(cleanedBody);
    if (bodyTaskMatch) {
      const taskNum = bodyTaskMatch[2];
      const status = classifyAgyTaskNoticeStatus(cleanedBody);
      const exitMatch = COMMAND_EXIT_CODE_PATTERN.exec(cleanedBody);
      const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
      const durationMs = parseAgyDurationMs(cleanedBody);
      return {
        origin: "background_task",
        taskId: `shell-task-${taskNum}`,
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        text: cleanedBody || `Background task ${taskNum} ${status}`,
      };
    }
    return undefined;
  }

  // Subagent reply: `sender=<childConversationId>` (UUID conversation ID, so
  // non-subagent system senders like `scheduler`, `cron`, `timer`, `user`, or
  // `parent` are not misclassified as subagents).
  if (AGY_UUID_PATTERN.test(sender)) {
    return {
      origin: "subagent",
      taskId: `sub-${sender}`,
      status: "completed",
      text: cleanedBody || `Subagent ${sender.slice(0, 8)} replied`,
    };
  }

  return undefined;
}

// Retire positional matches without discarding an outstanding native ID.
function retainAgyCallIds(state: AgyNormalizerState): void {
  for (const { nativeId, callId } of state.pendingToolCallIds) {
    if (nativeId) {
      const retained = (state.nativeOnly ??= new Map());
      retained.set(nativeId, retained.has(nativeId) ? null : callId);
    }
  }
}

function clearAgyCalls(state: AgyNormalizerState): void {
  if (state.overlap !== "unverified") {
    const remaining = Math.max(
      0,
      state.pendingToolCallIds.length - (state.anonymousResults ?? 0),
    );
    state.unresolved = (state.unresolved ?? 0) + remaining;
    state.overlap = state.unresolved ? "waiting" : undefined;
  }
  retainAgyCallIds(state);
  state.anonymousResults = 0;
  state.pendingToolCallIds = [];
}

function createAgyNormalizerState(options?: {
  isChildTranscript?: boolean;
}): AgyNormalizerState {
  return {
    ...(options?.isChildTranscript ? { isChildTranscript: true } : {}),
    seq: 0,
    pendingToolCallIds: [],
  };
}

/**
 * Normalizes a single line from an Antigravity transcript into zero or
 * more `UnifiedEvent` records.
 */
export function normalizeAgyTranscriptLine(
  rawLine: string,
  state: AgyNormalizerState,
): UnifiedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return [];
  }
  const entry = asRecord(parsed);
  if (!entry) {
    return [];
  }
  const type = asString(entry.type);
  if (!type) {
    return [];
  }
  const source = asString(entry.source);
  const status = asString(entry.status);
  const ts = asString(entry.created_at) ?? new Date().toISOString();
  const stepIndex =
    typeof entry.step_index === "number" ? entry.step_index : state.seq + 1;
  if (
    typeof entry.step_index === "number" &&
    Number.isSafeInteger(entry.step_index)
  ) {
    state.maxStepIndex = Math.max(state.maxStepIndex ?? -1, entry.step_index);
  }

  if (!state.createdAt) {
    state.createdAt = ts;
  }

  type UnifiedEventInput = UnifiedEvent extends infer E
    ? E extends UnifiedEvent
      ? Omit<E, "seq">
      : never
    : never;

  const out: UnifiedEvent[] = [];
  const push = (ev: UnifiedEventInput) => {
    // A planner step can include thinking, a reply and several tool calls.
    // Text may differ across logs, but switching must preserve each event.
    const id = ev.type === "tool_call" ? ev.callId : stepIndex;
    (state.visibleEvents ??= new Set()).add(`${ev.type}:${id}`);
    state.seq += 1;
    out.push({ ...ev, seq: state.seq } as UnifiedEvent);
  };

  switch (type) {
    case "USER_INPUT": {
      if (source && source !== "USER_EXPLICIT" && !state.isChildTranscript) {
        break;
      }
      const rawContent = typeof entry.content === "string" ? entry.content : "";
      const text = unwrapAgyUserRequest(rawContent);
      if (!text) {
        break;
      }
      if (!state.firstUserText) {
        state.firstUserText = text;
      }
      clearAgyCalls(state);
      state.hasPrompt = true;
      state.contentStep = undefined;
      state.finalStep = undefined;
      state.lastStepKind = "user";
      push({
        ts,
        type: "user_message",
        id: `agy-user-${stepIndex}`,
        text,
      });
      break;
    }

    case "PLANNER_RESPONSE": {
      state.finalStep = undefined;
      const rawModel = asString(entry.model);
      if (rawModel) {
        const split = splitAgyModelAndEffort(rawModel);
        state.model = split.model;
        state.effort = split.effort;
      }
      const rawThinking =
        typeof entry.thinking === "string" ? entry.thinking.trim() : "";
      const rawContent =
        typeof entry.content === "string" ? entry.content.trim() : "";
      const rawTools = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      if (state.overlap === "unverified" || state.overlap === "batch") {
        retainAgyCallIds(state);
        // A missing result makes later positional matches unprovable on this client.
        if (state.overlap === "batch") {
          state.overlap =
            state.unresolved ||
            state.pendingToolCallIds.length > (state.anonymousResults ?? 0)
              ? "unverified"
              : undefined;
        }
        state.pendingToolCallIds = [];
        state.unresolved = undefined;
        state.anonymousResults = 0;
      }
      if (rawTools.length) {
        state.batch = stepIndex;
        if (state.overlap === "waiting") {
          state.overlap = "batch";
        }
      }

      if (rawThinking) {
        push({
          ts,
          type: "assistant_thinking",
          id: `agy-thinking-${stepIndex}`,
          text: rawThinking,
        });
      }

      if (rawContent) {
        state.contentStep = Number.isSafeInteger(entry.step_index)
          ? stepIndex
          : undefined;
        // Tag `commentary` when tool calls accompany this message; leave
        // `phase` omitted otherwise so TranscriptItem promotes pre-tool prose
        // into the Work Log and keeps trailing replies as `assistant_final`.
        const phase: AssistantMessagePhase | undefined =
          rawTools.length > 0 ? "commentary" : undefined;
        push({
          ts,
          type: "assistant_text",
          id: `agy-assistant-${stepIndex}`,
          text: rawContent,
          ...(phase ? { phase } : {}),
        });
      }

      if (rawTools.length > 0) {
        state.lastStepKind = "planner_tools";
        for (let idx = 0; idx < rawTools.length; idx++) {
          const tc = asRecord(rawTools[idx]);
          const toolName = asString(tc?.name) ?? "tool";
          const args = unwrapAgyToolArgs(tc?.args);
          const callId = `agy-step-${stepIndex}-${idx}`;
          const kind = classifyAgyToolKind(toolName);
          const summary = summarizeAgyToolCall(toolName, args);
          const lowerToolName = toolName.toLowerCase();
          if (
            lowerToolName === "run_command" ||
            lowerToolName === "invoke_subagent" ||
            lowerToolName === "schedule"
          ) {
            let launchLabel: string | undefined;
            let launchDetail: string | undefined;
            if (lowerToolName === "run_command") {
              launchLabel =
                truncateTaskSingleLine(
                  asString(args?.toolSummary) ?? asString(args?.CommandLine),
                  160,
                ) ?? "Background command";
              launchDetail = truncateTaskSingleLine(
                asString(args?.CommandLine),
                240,
              );
            } else if (lowerToolName === "invoke_subagent") {
              launchLabel =
                truncateTaskSingleLine(
                  asString(args?.Role) ?? asString(args?.TypeName),
                  160,
                ) ?? "Subagent";
              launchDetail = truncateTaskSingleLine(
                asString(args?.Prompt),
                240,
              );
            } else {
              launchLabel =
                truncateTaskSingleLine(
                  asString(args?.Prompt) ??
                    asString(args?.CronExpression) ??
                    (typeof args?.DurationSeconds === "number"
                      ? `Timer (${args.DurationSeconds}s)`
                      : undefined),
                  160,
                ) ?? "Scheduled task";
              launchDetail = truncateTaskSingleLine(
                asString(args?.CronExpression) ??
                  (typeof args?.DurationSeconds === "number"
                    ? `Duration: ${args.DurationSeconds}s`
                    : undefined),
                240,
              );
            }
            (state.taskLaunchMetaByCallId ??= new Map()).set(callId, {
              toolName: lowerToolName,
              label: launchLabel,
              ...(launchDetail && launchDetail !== launchLabel
                ? { detail: launchDetail }
                : {}),
              startedAt: ts,
            });
          } else if (lowerToolName === "send_message") {
            const recipient = asString(args?.Recipient);
            if (recipient) {
              const canonicalSubId = sanitizeTaskId("sub", recipient);
              (state.pendingSubagentWakeByCallId ??= new Map()).set(callId, {
                canonicalSubId,
                ts,
              });
            }
          }
          push({
            ts,
            type: "tool_call",
            callId,
            name: toolName,
            kind,
            ...(summary ? { summary } : {}),
            ...(args !== undefined ? { input: args } : {}),
            status: "running",
          });
          state.pendingToolCallIds.push({
            callId,
            name: toolName,
            nativeId: asString(tc?.id),
            ...(readQuestions("antigravity", toolName, args)
              ? { question: true }
              : {}),
          });
        }
      } else if (rawContent) {
        state.lastStepKind = "planner_final";
        if (status === "DONE" && Number.isSafeInteger(entry.step_index)) {
          state.finalStep = stepIndex;
        }
        push({
          ts,
          type: "turn_status",
          status: "idle",
        });
      }
      break;
    }

    case "GENERIC": {
      if (source && source !== "MODEL") {
        break;
      }
      // Positional matches are unsafe after cancellation until every candidate
      // has drained. A native match remains valid even across an overlap.
      const nativeId = asString(entry.tool_call_id);
      const index = nativeId
        ? state.pendingToolCallIds.findIndex((c) => c.nativeId === nativeId)
        : 0;
      const retained = nativeId ? state.nativeOnly?.get(nativeId) : undefined;
      const uncertain = !nativeId && !!state.overlap;
      let matched: string | undefined;
      if (nativeId && retained !== undefined) {
        if (index < 0 && retained !== null) {
          matched = retained;
          state.nativeOnly?.delete(nativeId);
        }
      } else if (!uncertain && index >= 0) {
        matched = state.pendingToolCallIds.splice(index, 1)[0]?.callId;
      }
      if (
        (uncertain || (matched && matched === retained)) &&
        state.overlap !== "unverified"
      ) {
        if (state.unresolved) {
          state.unresolved--;
          if (!state.unresolved && state.overlap === "waiting") {
            state.overlap = undefined;
          }
        } else if (uncertain) {
          // Anonymous results do not establish which native IDs are still pending.
          state.anonymousResults = (state.anonymousResults ?? 0) + 1;
        }
      }
      const callId =
        matched ??
        (state.overlap === "unverified"
          ? "agy-batch-" + state.batch + "-result-" + stepIndex
          : "agy-result-" + stepIndex);
      const rawContent = typeof entry.content === "string" ? entry.content : "";
      const launchMeta = state.taskLaunchMetaByCallId?.get(callId);
      const pendingWake = state.pendingSubagentWakeByCallId?.get(callId);
      let taskRef: ToolTaskRef | undefined;
      if (status === "RUNNING") {
        const taskMatch = AGY_RUNNING_TASK_ID_PATTERN.exec(rawContent);
        if (taskMatch) {
          const taskNum = taskMatch[2];
          const isSchedule = launchMeta?.toolName === "schedule";
          const canonicalId = isSchedule
            ? sanitizeTaskId("timer", `task-${taskNum}`)
            : sanitizeTaskId("shell-task", taskNum);
          const descMatch = AGY_TASK_DESCRIPTION_PATTERN.exec(rawContent);
          const descLabel = truncateTaskSingleLine(descMatch?.[1], 160);
          const diskTasks = (state.diskTasks ??= new Map());
          const existing = diskTasks.get(canonicalId);
          const isRelaunch =
            Boolean(existing?.originCallId) &&
            existing!.originCallId !== callId;
          const label =
            launchMeta?.label &&
            launchMeta.label !== "Background command" &&
            launchMeta.label !== "Scheduled task"
              ? launchMeta.label
              : (descLabel ??
                existing?.label ??
                (isSchedule ? `Scheduled task ${taskNum}` : `Task ${taskNum}`));
          const detail =
            launchMeta?.detail ??
            (!isRelaunch ? existing?.detail : undefined) ??
            descLabel;
          diskTasks.set(canonicalId, {
            ...(existing && !isRelaunch
              ? existing
              : {
                  id: canonicalId,
                  kind: isSchedule ? "timer" : "shell",
                  nativeTaskId: `task-${taskNum}`,
                  label,
                  state: "unknown",
                  stateEvidence: "transcript",
                  startedAt: launchMeta?.startedAt ?? ts,
                }),
            label,
            ...(detail && detail !== label ? { detail } : {}),
            originCallId: callId,
          });
          taskRef = {
            taskId: canonicalId,
            kind: isSchedule ? "timer" : "shell",
          };
        }
      } else if (status && AGY_TERMINAL_GENERIC_STATUSES.has(status)) {
        const diskTasks = (state.diskTasks ??= new Map());
        const stepShellId = sanitizeTaskId("shell-task", String(stepIndex));
        const stepTimerId = sanitizeTaskId("timer", `task-${stepIndex}`);
        const existingRunning =
          diskTasks.get(stepShellId) ?? diskTasks.get(stepTimerId);
        if (existingRunning && existingRunning.state === "unknown") {
          const cleanedBody = rawContent
            .replace(TRANSCRIPT_TIMESTAMP_HEADER_PATTERN, "")
            .trim();
          const termExit = COMMAND_EXIT_CODE_PATTERN.exec(cleanedBody);
          const termExitCode = termExit ? Number(termExit[1]) : undefined;
          existingRunning.state =
            status === "CANCELED"
              ? "cancelled"
              : status === "ERROR" ||
                  status === "INVALID" ||
                  (termExitCode !== undefined && termExitCode !== 0)
                ? "failed"
                : "completed";
          existingRunning.stateEvidence = "transcript";
          existingRunning.endedAt = ts;
          if (termExitCode !== undefined) {
            existingRunning.exitCode = termExitCode;
          }
          taskRef = { taskId: existingRunning.id, kind: existingRunning.kind };
        }
        if (status === "DONE") {
          const createdChildId = extractAgyCreatedSubagentId(rawContent);
          if (createdChildId) {
            (state.knownSubagentIds ??= new Set()).add(createdChildId);
            const canonicalSubId = sanitizeTaskId("sub", createdChildId);
            const existingSub = diskTasks.get(canonicalSubId);
            const subLabel =
              launchMeta?.label ??
              existingSub?.label ??
              `Subagent ${createdChildId.slice(0, 8)}`;
            const subDetail = launchMeta?.detail ?? existingSub?.detail;
            const childSessionId = makeSessionId("antigravity", createdChildId);
            diskTasks.set(canonicalSubId, {
              ...(existingSub ?? {
                id: canonicalSubId,
                kind: "subagent",
                nativeTaskId: createdChildId,
                label: subLabel,
                state: "unknown",
                stateEvidence: "transcript",
                startedAt: launchMeta?.startedAt ?? ts,
              }),
              label: subLabel,
              ...(subDetail ? { detail: subDetail } : {}),
              originCallId: callId,
              childSessionId,
            });
            taskRef = {
              taskId: canonicalSubId,
              kind: "subagent",
              openTranscript: true,
              childSessionId,
            };
          } else if (launchMeta?.toolName === "schedule") {
            const scheduleMatch = AGY_RUNNING_TASK_ID_PATTERN.exec(rawContent);
            const timerRaw = scheduleMatch
              ? `task-${scheduleMatch[2]}`
              : `step-${stepIndex}`;
            const canonicalTimerId = sanitizeTaskId("timer", timerRaw);
            const existingTimer = diskTasks.get(canonicalTimerId);
            const isRelaunch =
              Boolean(existingTimer?.originCallId) &&
              existingTimer!.originCallId !== callId;
            diskTasks.set(canonicalTimerId, {
              ...(existingTimer && !isRelaunch
                ? existingTimer
                : {
                    id: canonicalTimerId,
                    kind: "timer",
                    nativeTaskId: timerRaw,
                    label: launchMeta.label,
                    ...(launchMeta.detail ? { detail: launchMeta.detail } : {}),
                    state: "unknown",
                    stateEvidence: "transcript",
                    startedAt: launchMeta.startedAt,
                  }),
              originCallId: callId,
            });
            taskRef = { taskId: canonicalTimerId, kind: "timer" };
          } else if (pendingWake) {
            const existingSub = diskTasks.get(pendingWake.canonicalSubId);
            if (existingSub) {
              existingSub.state = "unknown";
              existingSub.stateEvidence = "transcript";
              existingSub.startedAt = pendingWake.ts;
              existingSub.endedAt = undefined;
              existingSub.durationMs = undefined;
              existingSub.resultSummary = undefined;
            }
          }
        }
        state.taskLaunchMetaByCallId?.delete(callId);
        state.pendingSubagentWakeByCallId?.delete(callId);
      }
      const cleaned = rawContent
        .replace(TRANSCRIPT_TIMESTAMP_HEADER_PATTERN, "")
        .trim();

      let exitCode: number | undefined;
      const exitMatch = COMMAND_EXIT_CODE_PATTERN.exec(cleaned);
      if (exitMatch) {
        exitCode = Number(exitMatch[1]);
      }

      const isError =
        status === "ERROR" ||
        status === "CANCELED" ||
        status === "INVALID" ||
        (exitCode !== undefined && exitCode !== 0);

      state.lastStepKind = state.pendingToolCallIds.some(
        (call) => call.question,
      )
        ? "planner_tools"
        : status === "RUNNING"
          ? "generic_running"
          : "generic_done";

      push({
        ts,
        type: "tool_result",
        callId,
        output: cleaned,
        isError,
        ...(status === "RUNNING"
          ? { backgrounded: true }
          : ["DONE", "CANCELED", "ERROR", "INVALID"].includes(status ?? "")
            ? { backgrounded: false }
            : {}),
        ...(taskRef ? { task: taskRef } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      break;
    }

    case "ERROR_MESSAGE": {
      const owned = state.hasPrompt && !state.overlap;
      clearAgyCalls(state);
      state.lastStepKind = "error";
      const errText =
        asString(entry.error) ??
        (typeof entry.content === "string" ? entry.content.trim() : undefined);
      push({
        ts,
        type: "turn_status",
        status: "error",
        ...(owned ? { completion: { outcome: "failed" as const } } : {}),
        ...(errText ? { error: errText } : {}),
      });
      break;
    }

    case "SYSTEM_MESSAGE": {
      const rawContent = typeof entry.content === "string" ? entry.content : "";
      const notice = parseAgySystemMessageNotice(rawContent);
      if (!notice) {
        if (state.isChildTranscript && !state.hasPrompt) {
          const brief = unwrapAgyUserRequest(rawContent);
          if (brief) {
            state.firstUserText = brief;
            clearAgyCalls(state);
            state.hasPrompt = true;
            state.lastStepKind = "user";
            push({
              ts,
              type: "user_message",
              id: `agy-user-${stepIndex}`,
              text: brief,
            });
          }
        }
        break;
      }
      const diskTasks = (state.diskTasks ??= new Map());
      let resolvedNoticeTaskId = notice.taskId;
      if (notice.stopAllShellTasks) {
        for (const task of diskTasks.values()) {
          if (task.kind === "shell" && task.state === "unknown") {
            task.state = "cancelled";
            task.stateEvidence = "transcript";
            task.endedAt = ts;
          }
        }
      } else if (notice.taskId) {
        const isSubagent = notice.origin === "subagent";
        const rawNative = isSubagent
          ? notice.taskId.replace(/^sub-/, "")
          : notice.taskId.replace(/^shell-/, "");
        const timerCanonicalId = !isSubagent
          ? sanitizeTaskId("timer", rawNative)
          : undefined;
        const matchedTimer = timerCanonicalId
          ? diskTasks.get(timerCanonicalId)
          : undefined;
        const canonicalId = isSubagent
          ? sanitizeTaskId("sub", rawNative)
          : matchedTimer
            ? matchedTimer.id
            : sanitizeTaskId("shell", rawNative);
        resolvedNoticeTaskId = canonicalId;
        const existing = matchedTimer ?? diskTasks.get(canonicalId);
        // Only record a UUID `SYSTEM_MESSAGE` sender as an owned subagent task
        // when this transcript has confirmed spawning it (via
        // `"Created the following subagent"` / `knownSubagentIds`), so a
        // parent-to-child follow-up `<SYSTEM_MESSAGE>[Message] sender=<parentId>`
        // inside a child transcript cannot expose the parent as a nested child.
        if (!isSubagent || existing || state.knownSubagentIds?.has(rawNative)) {
          const startMs = existing?.startedAt
            ? Date.parse(existing.startedAt)
            : Number.NaN;
          const endMs = Date.parse(ts);
          const inferredDuration =
            notice.durationMs ??
            (Number.isFinite(startMs) &&
            Number.isFinite(endMs) &&
            endMs >= startMs
              ? endMs - startMs
              : existing?.durationMs);
          const summary = isSubagent
            ? truncateTaskMultiline(notice.text, 2_000)
            : existing?.resultSummary;
          diskTasks.set(canonicalId, {
            ...(existing ?? {
              id: canonicalId,
              kind: isSubagent ? "subagent" : "shell",
              nativeTaskId: rawNative,
              label:
                notice.label ??
                (isSubagent
                  ? `Subagent ${rawNative.slice(0, 8)}`
                  : `Task ${rawNative.replace(/^task-/, "")}`),
              ...(isSubagent
                ? { childSessionId: makeSessionId("antigravity", rawNative) }
                : {}),
            }),
            state: notice.status,
            stateEvidence: "transcript",
            endedAt: ts,
            ...(inferredDuration !== undefined
              ? { durationMs: inferredDuration }
              : {}),
            ...(notice.exitCode !== undefined
              ? { exitCode: notice.exitCode }
              : {}),
            ...(summary ? { resultSummary: summary } : {}),
          });
        }
      }
      // Passive `agent_notice` (`opensTurn` omitted): deliberately do NOT
      // mutate `hasPrompt`, `lastStepKind`, `contentStep`, or `finalStep`.
      push({
        ts,
        type: "agent_notice",
        id: `agy-notice-${stepIndex}`,
        origin: notice.origin,
        ...(resolvedNoticeTaskId ? { taskId: resolvedNoticeTaskId } : {}),
        status: notice.status,
        ...(notice.label ? { label: notice.label } : {}),
        text: notice.text,
      });
      break;
    }

    case "CHECKPOINT":
    default:
      // Skip internal compaction/unknown records.
      break;
  }

  return out;
}

/**
 * Checks whether an `agyHome` path can be driven by `agy acp --stdio` (either
 * the default `~/.gemini/antigravity-cli` or a valid two-segment relative path
 * directly under `os.homedir()` matching `--gemini-dir` + `--app-data-dir`).
 */
export function resolveAgyHomeCliFlags(
  agyHome: string,
  homeDir: string = os.homedir(),
): { supported: boolean; extraArgs: string[]; isDefault: boolean } {
  const resolved = path.resolve(agyHome);
  const defaultHome = path.resolve(
    path.join(homeDir, ".gemini", "antigravity-cli"),
  );
  if (resolved === defaultHome) {
    return { supported: true, extraArgs: [], isDefault: true };
  }
  const rel = path.relative(path.resolve(homeDir), resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { supported: false, extraArgs: [], isDefault: false };
  }
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.length === 2) {
    return {
      supported: true,
      extraArgs: ["--gemini-dir", parts[0], "--app-data-dir", parts[1]],
      isDefault: false,
    };
  }
  return { supported: false, extraArgs: [], isDefault: false };
}

function runExecFile(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const rawCode = (err as { code?: unknown }).code;
        resolve({
          code: typeof rawCode === "number" ? rawCode : -1,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

function parseAgyConversationsListActiveIds(stdout: string): {
  active: Set<string>;
  complete: boolean;
} {
  const active = new Set<string>();
  const nonEmptyLines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) {
    // Empty stdout from `agy conversations list` is not a confirmed empty listing.
    return { active, complete: false };
  }
  let parsedRows = 0;
  let declaredCount: number | undefined;
  let explicitEmpty = false;
  let complete = true;
  for (const line of nonEmptyLines) {
    // Format: `<uuid>  <size>  <YYYY-MM-DD HH:MM>  <status>  <title>`
    const match =
      /^([A-Za-z0-9._-]{8,})\s+\S+(?:\s+\S+)?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(\S+)/.exec(
        line,
      );
    if (match) {
      const status = match[2].toLowerCase();
      if (status === "active") {
        parsedRows += 1;
        active.add(match[1]);
      } else if (status === "idle") {
        parsedRows += 1;
      } else {
        complete = false;
      }
      continue;
    }
    if (/^no conversations(?:\s+found)?\.?$/i.test(line)) {
      explicitEmpty = true;
      continue;
    }
    const savedMatch = /^saved conversations:\s*(\d+)\b/i.exec(line);
    if (savedMatch) {
      const nextCount = Number.parseInt(savedMatch[1], 10);
      if (declaredCount !== undefined && declaredCount !== nextCount) {
        complete = false;
      }
      declaredCount = nextCount;
      continue;
    }
    if (
      /^id\s+size\s+modified\s+status\b/i.test(line) ||
      /^[-=─\s]{3,}$/.test(line)
    ) {
      continue;
    }
    // Any unrecognized non-empty line marks the listing incomplete (delete fails closed
    // while ordinary mutations still retain any active IDs we did parse).
    complete = false;
  }
  if (explicitEmpty && (parsedRows > 0 || (declaredCount ?? 0) > 0)) {
    complete = false;
  } else if (declaredCount !== undefined) {
    if (parsedRows !== declaredCount) {
      complete = false;
    }
  } else if (parsedRows === 0 && !explicitEmpty) {
    // Header-only or separator-only output without an explicit zero-conversation confirmation.
    complete = false;
  }
  return { active, complete };
}

/**
 * Antigravity CLI (`agy`) driver for Podium:
 * - Passive live watch via the full or compact transcript in `<agyHome>/brain/<id>/.system_generated/logs/`
 * - Plain-text metadata (`annotations/<id>.pbtxt`, `history.jsonl`, optional cached ACP `session/list`)
 * - Non-blocking presence lock detection (`presence/<id>.lock` via `flock -n` or `agy conversations list`)
 * - Managed control (prompts, inline ACP approvals, cancel) via `agy acp --stdio`
 */
export class AgyDriver implements AgentDriver {
  readonly id = "antigravity" as const;

  private readonly getAgyHome: () => string;
  private readonly getHomeDir: () => string;
  private readonly agyCommand: string;
  private readonly pollIntervalMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly checkCliAvailableFn: () => Promise<boolean>;
  private readonly getCliVersionCached: (
    force?: boolean,
  ) => Promise<string | undefined>;
  private readonly isPresenceLockedOverride?: (
    lockPath: string,
    nativeId: string,
  ) => Promise<boolean>;
  private readonly probePresenceLockForDeleteOverride?: (
    lockPath: string,
    nativeId: string,
  ) => Promise<"locked" | "unlocked" | "unknown">;
  private readonly runDeleteCommandOverride?: (
    nativeId: string,
    timeoutMs: number,
  ) => Promise<{
    code: number | null;
    timedOut: boolean;
    stderr: string;
    waitForExit?: () => Promise<void>;
  }>;
  private readonly execFileFn: (
    command: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  private readonly deleteTimeoutMs: number;
  private readonly backgroundIdleMaxMs: number;
  private readonly now: () => number;
  private readonly probeTaskLogActivityOverride?: ManagedBackgroundTaskTrackerOptions["probeLogActivity"];
  private readonly tailerOptions?: JsonlTailerOptions;
  private readonly sessionConfigStore?: PodiumSessionConfigStore;
  private readonly loggedSnapshotErrors = new Set<string>();
  /** Latest non-ENOENT transcript inspection error per session (e.g., EACCES on logs dir or file before readNewLines). */
  private readonly transcriptInspectErrors = new Map<string, unknown>();
  private readonly deleteGeneration = new Map<string, number>();
  private readonly closingDeleteHelpers = new Map<string, Set<Promise<void>>>();
  private readonly fetchAcpSessionListOverride?: () => Promise<
    AcpSessionSummary[]
  >;
  private readonly createTransportFn?: (
    nativeId: string,
    cwd: string,
    options?: { bypassPermissions?: boolean },
  ) => AcpTransport;
  private readonly managed: AcpManagedSessionController;

  private readonly activeTails = new Map<string, AgySessionTail>();
  private readonly viewedNativeIds = new Set<string>();
  private readonly lastEmittedState = new Map<string, string>();
  private readonly lockProbeCache = new Map<
    string,
    { locked: boolean; checkedAt: number }
  >();
  /** Per-session config overrides queued for `session/set_config_option` upon load or applied on live runtimes. */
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
  private readonly idleConfigs = new IdleSessionConfigs();
  private readonly configChains = new Map<string, Promise<unknown>>();
  private readonly activeConfigUpdates = new Map<
    string,
    Set<Promise<unknown>>
  >();
  private readonly sendAdmissions = new Map<string, number>();
  /** Live ACP configOptions observed per session. */
  private readonly acpConfigBySession = new Map<
    string,
    ParsedAcpSessionConfigState
  >();
  /**
   * Sessions whose live/desired ACP child runs with `--dangerously-skip-permissions`.
   * Kept in memory per session (never persisted globally across new chats or forks).
   */
  private readonly sessionBypassEnabled = new Set<string>();
  /** Whether the currently open ACP child process for `nativeId` was spawned with `--dangerously-skip-permissions`. */
  private readonly runtimeBypassFlag = new Map<string, boolean>();
  private readonly pendingTails = new Map<
    string,
    Promise<AgySessionTail | undefined>
  >();
  /** Fileless/newly-created sessions tracked until a transcript lands. */
  private readonly createdSessions = new Map<
    string,
    { cwd: string; title: string; createdAt: string; config?: SessionConfig }
  >();
  /** Provisional metadata staged during `afterCreate` and promoted ONLY once `startPrompt` succeeds. */
  private readonly stagedCreatedSessions = new Map<
    string,
    {
      cwd: string;
      title: string;
      createdAt: string;
      config?: SessionConfig;
      explicitConfig?: SessionConfig;
    }
  >();
  /** Bounded cache of created session cwds to avoid unnecessary `session/list` spawns. */
  private readonly createdCwdBySession = new Map<string, string>();
  /** Ephemeral ACP clients used for `session/fork`, closed & cleared in `dispose()`. */
  private readonly forkClients = new Set<AcpClient>();
  /** Driver-owned terminal runtime error messages surviving ACP runtime close. */
  private readonly lastErrorBySession = new Map<string, string>();
  /** Shared option lists discovered from ACP (never leaks per-session `current` into other sessions). */
  private latestAcpCatalog?: AgySharedCatalog;
  /** Per-managed-runtime background task tracker (active ONLY while an ACP child is open). */
  private readonly backgroundTrackers = new Map<
    string,
    AgyBackgroundRuntimeState
  >();
  private readonly taskProjection = new SessionTaskProjectionStore();
  /** Per-session coalesced `session_upsert` timers and last emitted activity summaries (covers both managed runtime and disk-only `unknown` transitions). */
  private readonly activityEmitTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastEmittedActivityBySession = new Map<
    string,
    SessionActivitySummary | undefined
  >();
  /** Cached descriptor role/typeName read from `.system_generated/subagents/<childId>.json` (never trusts `state`). */
  private readonly subagentDescriptorCache = new Map<
    string,
    Map<string, AgySubagentDescriptorMeta>
  >();
  /** Subagent conversation IDs positively observed via spawn records in parent/child transcripts. */
  private readonly observedTranscriptSubagentIds = new Set<string>();
  /** Isolated on-demand child subagent transcript tails keyed by `childId` (never in `activeTails`, disposed on last unsubscribe). */
  private readonly childTaskTails = new Map<string, AgyChildTaskTail>();
  /**
   * Shell tasks killed by managed `session/cancel` (`interruptTurn` / idle cancel)
   * when Antigravity does not append a terminal `SYSTEM_MESSAGE`.
   * Maps `nativeId` -> `Map<canonicalShellTaskId, { cancelledAt, originCallId, startedAt }>`
   * so projected disk tasks report `cancelled` (`runtime` evidence) only for the
   * matching shell invocation instead of leaking onto a reused task ID.
   */
  private readonly cancelledShellTasksBySession = new Map<
    string,
    Map<
      string,
      { cancelledAt: string; originCallId?: string; startedAt?: string }
    >
  >();
  private cliModelsCache?: {
    fetchedAt: number;
    models: SessionConfigOption[];
  };
  private cliModelsFailedAt = 0;
  private cliModelsInFlight?: Promise<SessionConfigOption[]>;
  private disposed = false;

  private cliAvailableCache?: { value: boolean; checkedAt: number };
  private flockAvailableCache?: boolean;
  private historyCache?: {
    mtimeMs: number;
    size: number;
    byId: Map<string, HistoryEntryMeta>;
  };
  private summaryDbCache?: ConversationSummariesCache;
  private summaryDbFailed?: { dbPath: string; failedAt: number };
  private acpListCache?: {
    fetchedAt: number;
    byId: Map<string, AcpSessionSummary>;
  };
  private acpListFailedAt = 0;
  private acpListInFlight?: Promise<Map<string, AcpSessionSummary>>;
  private activeIdsFallbackCache?: {
    fetchedAt: number;
    activeIds: Set<string>;
  };
  private activeIdsFallbackInFlight?: Promise<Set<string>>;

  private watching = false;
  private watchingSince = 0;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
  private dirWatcher?: fs.FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private rescanInFlight?: Promise<void>;

  constructor(options: AgyDriverOptions = {}) {
    this.getHomeDir = options.getHomeDir ?? os.homedir;
    this.getAgyHome =
      options.getAgyHome ??
      (() => path.join(this.getHomeDir(), ".gemini", "antigravity-cli"));
    this.agyCommand = options.agyCommand ?? "agy";
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.platform = options.platform ?? process.platform;
    this.checkCliAvailableFn =
      options.checkCliAvailable ??
      (() => isCliAvailable(this.agyCommand, this.platform));
    // Skip spawning `--version` when unit tests stub `checkCliAvailable` without `getCliVersion`.
    const rawVersionProbe =
      options.getCliVersion ??
      (options.checkCliAvailable
        ? async () => undefined
        : () => probeCliVersion(this.agyCommand, { platform: this.platform }));
    this.getCliVersionCached = createCliVersionCache(rawVersionProbe);
    this.isPresenceLockedOverride = options.isPresenceLocked;
    this.probePresenceLockForDeleteOverride =
      options.probePresenceLockForDelete;
    this.runDeleteCommandOverride = options.runDeleteCommand;
    this.execFileFn = options.execFileFn ?? runExecFile;
    this.deleteTimeoutMs = options.deleteTimeoutMs ?? AGY_CLEAN_TIMEOUT_MS;
    this.backgroundIdleMaxMs =
      options.backgroundIdleMaxMs ?? DEFAULT_BACKGROUND_IDLE_MAX_MS;
    this.now = options.now ?? (() => Date.now());
    this.probeTaskLogActivityOverride = options.probeTaskLogActivity;
    this.tailerOptions = options.tailerOptions;
    this.sessionConfigStore = options.sessionConfigStore;
    if (options.flockAvailable !== undefined) {
      this.flockAvailableCache = options.flockAvailable;
    }
    this.fetchAcpSessionListOverride = options.fetchAcpSessionList;
    this.createTransportFn = options.createTransport;

    this.managed = new AcpManagedSessionController({
      agentId: "antigravity",
      displayName: "Antigravity",
      busyLockReason: BUSY_LOCK_REASON,
      idleTimeoutMs: options.idleTimeoutMs,
      platform: this.platform,
      createClient: (nativeId, cwd, callbacks, preSpawnContext) => {
        const preCtx = asRecord(preSpawnContext);
        const bypassPermissions = preCtx?.bypassPermissions === true;
        return this.createAcpClient(nativeId, cwd, callbacks, {
          bypassPermissions,
        });
      },
      createClientForNew: (cwd, callbacks, requestedConfig) =>
        this.createAcpClient("__new__", cwd, callbacks, {
          bypassPermissions:
            requestedConfig?.permissionMode === AGY_BYPASS_PERMISSION_MODE,
        }),
      assertNotExternallyLocked: async (nativeId) => {
        const locked = await this.checkPresenceLocked(nativeId, true);
        if (locked) {
          this.clearElevatedPendingOnExternalLock(nativeId);
          this.emitSessionUpdateSafely("externalLock", nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }
      },
      beforeSpawn: async (nativeId, launchCwd) => {
        const hasDisk = await this.hasDiskTranscript(nativeId);
        const forkMarker = await this.readForkMarker(nativeId);
        let forkEffectiveBaseline: string | undefined;
        let verifiedCwd: string | undefined;
        if (!hasDisk && forkMarker) {
          const parsedIdentity = parseSerializedCwdIdentity(
            forkMarker.cwdIdentity,
            forkMarker.cwd || undefined,
          );
          if (!parsedIdentity) {
            throw new AgentControlError(
              "workspace_forbidden",
              "Antigravity fork marker is missing a valid authorized workspace identity",
            );
          }
          const verified = await verifyAuthorizedDirectoryIdentity(
            launchCwd,
            parsedIdentity,
            { platform: this.platform },
          );
          verifiedCwd = verified.canonicalPath;
          forkEffectiveBaseline =
            forkMarker.explicitPermissionMode ?? forkMarker.safePermissionMode;
        }
        const idlePerm = this.idleConfigs.get(
          nativeId,
          this.getPersistedTailRevision(nativeId),
        )?.permissionMode;
        const pendingPerm =
          this.pendingConfigOverrides.get(nativeId)?.permissionMode;
        const savedConfig = await this.getSavedSessionConfig(nativeId);
        const savedForkDowngrade =
          !hasDisk &&
          forkMarker &&
          savedConfig?.permissionMode !== undefined &&
          isAgyPermissionDowngrade(
            savedConfig.permissionMode,
            forkMarker.explicitPermissionMode,
            forkMarker.safePermissionMode,
          )
            ? savedConfig.permissionMode
            : undefined;
        const effectiveForkBaseline =
          savedForkDowngrade ?? forkEffectiveBaseline;
        const desiredPermission =
          !hasDisk && forkMarker
            ? (pendingPerm ?? idlePerm ?? effectiveForkBaseline)
            : (pendingPerm ?? idlePerm ?? savedConfig?.permissionMode);
        const bypassPermissions =
          desiredPermission === AGY_BYPASS_PERMISSION_MODE ||
          (desiredPermission === undefined &&
            this.sessionBypassEnabled.has(nativeId));
        return {
          hasDisk,
          forkMarker,
          forkEffectiveBaseline: effectiveForkBaseline,
          savedConfig,
          requiresVerifiedCwd: !hasDisk && Boolean(forkMarker),
          verifiedCwd,
          bypassPermissions,
        };
      },
      afterLoad: async (nativeId, info) => {
        for (const update of info.preReplyUpdates) {
          this.applyAgyConfigUpdate(nativeId, update, false);
        }

        const parsed = parseAcpLoadConfigState(info.loadResult, {
          permissionConfigId: "mode",
        });
        this.applyParsedAgyConfigState(nativeId, parsed);

        for (const update of info.postReplyUpdates) {
          this.applyAgyConfigUpdate(nativeId, update, false);
        }

        const preCtx = asRecord(info.preSpawnContext);
        const hasDisk = preCtx?.hasDisk === true;
        const forkMarker = preCtx?.forkMarker as AgyForkMarker | undefined;
        const forkEffectiveBaseline =
          typeof preCtx?.forkEffectiveBaseline === "string"
            ? preCtx.forkEffectiveBaseline
            : (forkMarker?.explicitPermissionMode ??
              forkMarker?.safePermissionMode);
        const bypassSpawned = preCtx?.bypassPermissions === true;
        this.runtimeBypassFlag.set(nativeId, bypassSpawned);
        if (bypassSpawned) {
          this.sessionBypassEnabled.add(nativeId);
        } else {
          this.sessionBypassEnabled.delete(nativeId);
        }

        // Verify external ownership BEFORE replaying config or writing fork
        // downgrade markers so an external TUI that took ownership during
        // `session/load` never mutates fork metadata or drops queued selections.
        if (await this.checkPresenceLocked(nativeId, true)) {
          this.clearElevatedPendingOnExternalLock(nativeId);
          this.emitSessionUpdateSafely("afterLoad", nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }

        const queued = this.pendingConfigOverrides.get(nativeId);
        const restored = this.idleConfigs.get(
          nativeId,
          this.getPersistedTailRevision(nativeId),
        );
        const savedConfig = preCtx?.savedConfig as SessionConfig | undefined;
        // Apply saved effort only when (a) the loaded ACP child advertises it
        // for the active model and (b) the saved effort belongs to the loaded
        // model (so external switches to a different or non-effort model like
        // `gemini-4-flash` never replay a stale effort, while an explicit
        // pre-turn effort change on the same model still replays across
        // restarts even when an earlier transcript turn recorded a different
        // effort suffix). Suppress saved `permissionMode` on pre-turn forks
        // (`!hasDisk && forkMarker`) so `.podium-fork.json` remains consistent
        // across `beforeSpawn`, `afterLoad`, and `buildSessionSnapshot`.
        const loadedState = this.acpConfigBySession.get(nativeId);
        const loadedEfforts = loadedState?.efforts ?? [];
        const loadedModel =
          loadedState?.current?.model ??
          this.activeTails.get(nativeId)?.normalizer.model;
        const savedEffortMatchesModel =
          savedConfig?.effort !== undefined &&
          loadedEfforts.some((e) => e.value === savedConfig.effort) &&
          (!savedConfig.model ||
            !loadedModel ||
            savedConfig.model === loadedModel);
        const savedForkDowngrade =
          !hasDisk &&
          forkMarker &&
          savedConfig?.permissionMode !== undefined &&
          isAgyPermissionDowngrade(
            savedConfig.permissionMode,
            forkMarker.explicitPermissionMode,
            forkMarker.safePermissionMode,
          )
            ? savedConfig.permissionMode
            : undefined;
        const effectiveSaved: SessionConfig | undefined = savedConfig
          ? {
              ...(savedConfig.effort && savedEffortMatchesModel
                ? { effort: savedConfig.effort }
                : {}),
              ...(!(!hasDisk && forkMarker) && savedConfig.permissionMode
                ? { permissionMode: savedConfig.permissionMode }
                : savedForkDowngrade
                  ? { permissionMode: savedForkDowngrade }
                  : {}),
            }
          : undefined;
        const pending = applySessionSelection(effectiveSaved, restored, queued);
        const requiredPermissionMode =
          !hasDisk && forkMarker
            ? (pending?.permissionMode ?? forkEffectiveBaseline)
            : pending?.permissionMode;

        // `bypassPermissions` is enforced via `--dangerously-skip-permissions`
        // (not an ACP `mode` wire value).
        const wirePermissionMode =
          requiredPermissionMode !== undefined &&
          AGY_ACP_WIRE_MODES.has(requiredPermissionMode)
            ? requiredPermissionMode
            : undefined;

        const patchToApply: UpdateSessionConfigInput = {
          ...(pending?.model !== undefined ? { model: pending.model } : {}),
          ...(pending?.effort !== undefined ? { effort: pending.effort } : {}),
          ...(wirePermissionMode !== undefined
            ? { permissionMode: wirePermissionMode }
            : {}),
        };

        const applied: SessionConfig = {};
        if (
          patchToApply.model !== undefined ||
          patchToApply.effort !== undefined ||
          patchToApply.permissionMode !== undefined
        ) {
          const failureState: { failedField?: keyof SessionConfig } = {};
          try {
            await this.applyAgyAcpConfigPatch(
              nativeId,
              info.client,
              patchToApply,
              applied,
              failureState,
            );
            if (restored) {
              const current = this.acpConfigBySession.get(nativeId)?.current;
              if (applied.model && current?.model !== applied.model) {
                failureState.failedField = "model";
                throw new AgentControlError(
                  "unsupported",
                  "Antigravity could not restore the selected model and effort. Check the settings before sending again.",
                );
              }
              if (applied.effort && current?.effort !== applied.effort) {
                failureState.failedField = "effort";
                throw new AgentControlError(
                  "unsupported",
                  "Antigravity could not restore the selected model and effort. Check the settings before sending again.",
                );
              }
            }
          } catch (error) {
            logger.warn(
              `[antigravity] Failed to replay queued session config on load for ${nativeId}:`,
              error,
            );
            this.acpConfigBySession.delete(nativeId);
            this.runtimeBypassFlag.delete(nativeId);
            // A rejected load must not leave a launch flag behind the restored Plan label.
            this.sessionBypassEnabled.delete(nativeId);
            // The failed child is discarded, so keep already-applied and
            // unattempted fields (especially restrictive permission downgrades
            // such as `"plan"`) pending for retry, dropping only the failing
            // field plus any dangerous `bypassPermissions` launch-flag upgrade.
            const savedToDrop: Partial<Record<keyof SessionConfig, boolean>> =
              {};
            if (
              failureState.failedField &&
              (effectiveSaved?.[failureState.failedField] !== undefined ||
                (queued?.[failureState.failedField] !== undefined &&
                  savedConfig?.[failureState.failedField] ===
                    queued[failureState.failedField]))
            ) {
              // Drop a saved field that the CLI rejected on load (except a
              // restrictive saved `plan` restored across reload without a newer
              // queued override) so the user isn't stuck on an invalid config.
              const keepSavedPlan =
                failureState.failedField === "permissionMode" &&
                effectiveSaved?.permissionMode === "plan" &&
                queued?.permissionMode === undefined;
              if (!keepSavedPlan) {
                savedToDrop[failureState.failedField] = true;
                if (failureState.failedField === "effort") {
                  savedToDrop.model = true;
                }
              }
            }
            if (
              queued?.permissionMode === AGY_BYPASS_PERMISSION_MODE ||
              (failureState.failedField !== undefined &&
                effectiveSaved?.permissionMode === AGY_BYPASS_PERMISSION_MODE)
            ) {
              savedToDrop.permissionMode = true;
            }
            const restorePlanBaseline =
              savedToDrop.permissionMode === true &&
              restored?.permissionMode === "plan";
            if (restorePlanBaseline) {
              delete savedToDrop.permissionMode;
            }
            if (Object.keys(savedToDrop).length > 0) {
              void this.clearSavedSessionConfig(nativeId, savedToDrop);
            }
            if (restorePlanBaseline) {
              void this.saveSessionConfig(nativeId, {
                permissionMode: "plan",
              });
            }
            if (
              queued &&
              this.pendingConfigOverrides.get(nativeId) === queued
            ) {
              const toDrop: SessionConfig = {};
              if (
                failureState.failedField &&
                queued[failureState.failedField] !== undefined
              ) {
                toDrop[failureState.failedField] =
                  queued[failureState.failedField];
              }
              if (queued.permissionMode === AGY_BYPASS_PERMISSION_MODE) {
                toDrop.permissionMode = AGY_BYPASS_PERMISSION_MODE;
              }
              if (Object.keys(toDrop).length > 0) {
                this.consumePendingOverrides(nativeId, toDrop);
              }
            }
            this.lastEmittedState.delete(nativeId);
            this.emitSessionUpdateSafely("afterLoad", nativeId);
            if (error instanceof AgentControlError) {
              throw error;
            }
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Failed to apply queued Antigravity configuration: ${error.message}`
                : "Failed to apply queued Antigravity configuration",
            );
          }
        }

        const clearRejectedAfterLoadPermission = () => {
          const keepSavedPlan =
            effectiveSaved?.permissionMode === "plan" &&
            queued?.permissionMode === undefined;
          if (!keepSavedPlan) {
            void this.clearSavedSessionConfig(nativeId, {
              permissionMode: true,
            });
          }
        };

        if (requiredPermissionMode === AGY_BYPASS_PERMISSION_MODE) {
          if (!bypassSpawned) {
            this.sessionBypassEnabled.delete(nativeId);
            clearRejectedAfterLoadPermission();
            throw new AgentControlError(
              "unsupported",
              "Antigravity runtime was not started with --dangerously-skip-permissions",
            );
          }
        } else if (wirePermissionMode !== undefined) {
          let effectivePerm =
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
          if (effectivePerm !== wirePermissionMode) {
            try {
              await this.applyAgyAcpConfigPatch(nativeId, info.client, {
                permissionMode: wirePermissionMode,
              });
            } catch (error) {
              clearRejectedAfterLoadPermission();
              throw new AgentControlError(
                "unsupported",
                error instanceof Error
                  ? `Antigravity rejected permission mode "${wirePermissionMode}": ${error.message}`
                  : `Antigravity rejected permission mode "${wirePermissionMode}"`,
              );
            }
            effectivePerm =
              this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
            if (effectivePerm !== wirePermissionMode) {
              clearRejectedAfterLoadPermission();
              throw new AgentControlError(
                "unsupported",
                `Antigravity failed to confirm permission mode "${wirePermissionMode}" (effective: ${effectivePerm ?? "unknown"})`,
              );
            }
          }
          // At send time, persist ONLY strict permission downgrades to
          // `.podium-fork.json` (never send-time upgrades, so a failed/aborted
          // send safely falls back to the narrower disk baseline).
          if (!hasDisk && forkMarker) {
            if (await this.checkPresenceLocked(nativeId, true)) {
              this.clearElevatedPendingOnExternalLock(nativeId);
              this.emitSessionUpdateSafely("afterLoad", nativeId);
              throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
            }
            await this.persistPreTurnForkModeIfNeeded(
              nativeId,
              wirePermissionMode,
              { downgradesOnly: true },
            );
          }
        }

        // Re-verify effective permission mode synchronously after any
        // post-RPC awaits so a trailing `session/update` revert aborts before
        // `pendingConfigOverrides` is consumed.
        if (requiredPermissionMode !== undefined) {
          if (
            requiredPermissionMode !== AGY_BYPASS_PERMISSION_MODE &&
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode !==
              requiredPermissionMode
          ) {
            const postAwaitPerm =
              this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
            if (requiredPermissionMode !== "plan") {
              clearRejectedAfterLoadPermission();
            }
            throw new AgentControlError(
              "unsupported",
              `Antigravity permission mode reverted to "${postAwaitPerm ?? "unknown"}" before prompt dispatch (expected "${requiredPermissionMode}")`,
            );
          }
          this.confirmedLivePermission.set(nativeId, requiredPermissionMode);
        }
        // Consume fields already applied during `afterLoad` so `beforePrompt`
        // does not repeat acknowledged RPCs on the same child, while retaining
        // them in `unconfirmedReplayConfig` (and `confirmedLivePermission`)
        // until `onPromptDispatched` so a pre-dispatch close restores them.
        if (queued && this.pendingConfigOverrides.get(nativeId) === queued) {
          const toConsume: SessionConfig = { ...applied };
          if (requiredPermissionMode === AGY_BYPASS_PERMISSION_MODE) {
            toConsume.permissionMode = AGY_BYPASS_PERMISSION_MODE;
          }
          if (Object.keys(toConsume).length > 0) {
            this.unconfirmedReplayConfig.set(nativeId, { ...toConsume });
            this.consumePendingOverrides(nativeId, toConsume, {
              clearStaleEffort:
                applied.model !== undefined && queued.effort === undefined,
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
          this.applyAgyConfigUpdate(nativeId, update, false);
        }

        const parsed = parseAcpLoadConfigState(info.newResult, {
          permissionConfigId: "mode",
        });
        this.applyParsedAgyConfigState(nativeId, parsed);

        for (const update of info.postReplyUpdates) {
          this.applyAgyConfigUpdate(nativeId, update, false);
        }

        const targetPermission =
          info.requestedConfig?.permissionMode ?? "default";
        const wantsBypass = targetPermission === AGY_BYPASS_PERMISSION_MODE;
        this.runtimeBypassFlag.set(nativeId, wantsBypass);
        if (wantsBypass) {
          this.sessionBypassEnabled.add(nativeId);
        } else {
          this.sessionBypassEnabled.delete(nativeId);
        }
        // Apply model first so `this.acpConfigBySession` reflects the selected
        // model's supported `thought_level` options before deciding effort.
        const currentAfterInit = this.acpConfigBySession.get(nativeId)?.current;
        if (
          info.requestedConfig?.model &&
          currentAfterInit?.model !== info.requestedConfig.model
        ) {
          try {
            await this.applyAgyAcpConfigPatch(nativeId, info.client, {
              model: info.requestedConfig.model,
            });
          } catch (error) {
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Failed to apply Antigravity model configuration: ${error.message}`
                : "Failed to apply Antigravity model configuration",
            );
          }
        }

        // Only apply thought_level when explicitly requested AND advertised as
        // supported by the active model's current configOptions.
        const stateAfterModel = this.acpConfigBySession.get(nativeId);
        const currentAfterModel = stateAfterModel?.current;
        const availableEfforts = stateAfterModel?.efforts ?? [];
        const remainingPatch: UpdateSessionConfigInput = {};
        if (
          info.requestedConfig?.effort &&
          currentAfterModel?.effort !== info.requestedConfig.effort &&
          availableEfforts.some((e) => e.value === info.requestedConfig?.effort)
        ) {
          remainingPatch.effort = info.requestedConfig.effort;
        }
        if (
          !wantsBypass &&
          currentAfterModel?.permissionMode !== targetPermission
        ) {
          remainingPatch.permissionMode = targetPermission;
        }

        if (
          remainingPatch.effort !== undefined ||
          remainingPatch.permissionMode !== undefined
        ) {
          try {
            await this.applyAgyAcpConfigPatch(
              nativeId,
              info.client,
              remainingPatch,
            );
          } catch (error) {
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Failed to apply Antigravity session configuration: ${error.message}`
                : "Failed to apply Antigravity session configuration",
            );
          }
        }

        // Verify effective permission mode immediately before `startPrompt`
        // dispatch (fail closed if missing/undefined OR reverted by a trailing
        // notification during config setup). Bypass mode is enforced via CLI flag.
        if (!wantsBypass) {
          let effectivePerm =
            this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
          if (effectivePerm !== targetPermission) {
            try {
              await this.applyAgyAcpConfigPatch(nativeId, info.client, {
                permissionMode: targetPermission,
              });
            } catch (error) {
              throw new AgentControlError(
                "unsupported",
                error instanceof Error
                  ? `Antigravity rejected permission mode "${targetPermission}": ${error.message}`
                  : `Antigravity rejected permission mode "${targetPermission}"`,
              );
            }
            effectivePerm =
              this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
            if (effectivePerm !== targetPermission) {
              throw new AgentControlError(
                "unsupported",
                `Antigravity failed to confirm permission mode "${targetPermission}" (effective: ${effectivePerm ?? "unknown"})`,
              );
            }
          }
        }

        const effectiveConfig = mergeConfigValues(
          {
            ...(info.requestedConfig?.model
              ? { model: info.requestedConfig.model }
              : {}),
            ...(remainingPatch.effort ? { effort: remainingPatch.effort } : {}),
            permissionMode: targetPermission,
          },
          mergeConfigValues(
            this.acpConfigBySession.get(nativeId)?.current,
            wantsBypass
              ? { permissionMode: AGY_BYPASS_PERMISSION_MODE }
              : undefined,
          ),
        );
        const explicitRequestedEffort =
          info.requestedConfig?.effort &&
          availableEfforts.some((e) => e.value === info.requestedConfig?.effort)
            ? info.requestedConfig.effort
            : undefined;
        const explicitConfig: SessionConfig | undefined = mergeConfigValues({
          ...(explicitRequestedEffort
            ? {
                effort: explicitRequestedEffort,
                ...(effectiveConfig?.model
                  ? { model: effectiveConfig.model }
                  : {}),
              }
            : {}),
          ...(targetPermission !== "default"
            ? { permissionMode: targetPermission }
            : {}),
        });
        this.lastErrorBySession.delete(nativeId);
        this.stagedCreatedSessions.set(nativeId, {
          cwd: info.cwd,
          title:
            truncateTitle(info.text) ||
            `Antigravity session ${nativeId.slice(0, 8)}`,
          createdAt: new Date().toISOString(),
          ...(effectiveConfig ? { config: effectiveConfig } : {}),
          ...(explicitConfig ? { explicitConfig } : {}),
        });
        await this.initBackgroundRuntimeTracker(nativeId, true);
      },
      onCreateCommitted: (nativeId) => {
        const staged = this.stagedCreatedSessions.get(nativeId);
        if (staged) {
          this.stagedCreatedSessions.delete(nativeId);
          this.createdSessions.set(nativeId, staged);
          this.recordCreatedCwd(nativeId, staged.cwd);
          if (staged.explicitConfig) {
            void this.saveSessionConfig(nativeId, staged.explicitConfig);
          }
        }
      },
      onConfigUpdate: (nativeId, update) => {
        this.applyAgyConfigUpdate(nativeId, update, true);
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
          this.getPersistedTailRevision(nativeId),
        )?.permissionMode;
        const hasDisk = await this.hasDiskTranscript(nativeId);
        const forkMarker = !hasDisk
          ? await this.readForkMarker(nativeId)
          : undefined;
        const forkRequiredPerm = forkMarker
          ? (forkMarker.explicitPermissionMode ?? forkMarker.safePermissionMode)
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
            const wirePermissionMode =
              pending.permissionMode !== undefined &&
              AGY_ACP_WIRE_MODES.has(pending.permissionMode)
                ? pending.permissionMode
                : undefined;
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
              wirePermissionMode !== undefined &&
              wirePermissionMode !== confirmedPerm &&
              liveCurrent?.permissionMode !== wirePermissionMode
            ) {
              diffPatch.permissionMode = wirePermissionMode;
            }
            if (
              diffPatch.model !== undefined ||
              diffPatch.effort !== undefined ||
              diffPatch.permissionMode !== undefined
            ) {
              await this.applyAgyAcpConfigPatch(
                nativeId,
                client,
                diffPatch,
                applied,
                failureState,
              );
            }
            if (pending.permissionMode === AGY_BYPASS_PERMISSION_MODE) {
              if (this.runtimeBypassFlag.get(nativeId) !== true) {
                failureState.failedField = "permissionMode";
                throw new AgentControlError(
                  "unsupported",
                  "Antigravity runtime was not started with --dangerously-skip-permissions",
                );
              }
              this.sessionBypassEnabled.add(nativeId);
              applied.permissionMode = AGY_BYPASS_PERMISSION_MODE;
            } else if (wirePermissionMode !== undefined) {
              const effectivePerm =
                this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
              if (effectivePerm !== wirePermissionMode) {
                skipConsumePerm = true;
                this.confirmedLivePermission.delete(nativeId);
                throw new AgentControlError(
                  "unsupported",
                  `Antigravity failed to confirm permission mode "${wirePermissionMode}" (effective: ${effectivePerm ?? "unknown"})`,
                );
              }
              // At send time, persist ONLY strict permission downgrades on
              // pre-turn forks (never upgrades, avoiding rollback complexity).
              if (forkMarker) {
                try {
                  await this.persistPreTurnForkModeIfNeeded(
                    nativeId,
                    wirePermissionMode,
                    { downgradesOnly: true },
                  );
                } catch (persistErr) {
                  preserveAllPending = true;
                  client.close();
                  throw persistErr;
                }
              }
              this.sessionBypassEnabled.delete(nativeId);
            }
          }

          // End `beforePrompt` with one external-lock probe, followed by one
          // synchronous check that the effective permission mode still matches.
          if (await this.checkPresenceLocked(nativeId, true)) {
            preserveAllPending = true;
            abortedForExternalLock = true;
            this.clearElevatedPendingOnExternalLock(nativeId);
            throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
          }

          if (expectedPerm === AGY_BYPASS_PERMISSION_MODE) {
            if (this.runtimeBypassFlag.get(nativeId) !== true) {
              skipConsumePerm = true;
              this.confirmedLivePermission.delete(nativeId);
              throw new AgentControlError(
                "unsupported",
                "Antigravity runtime lost --dangerously-skip-permissions before prompt dispatch",
              );
            }
          } else if (expectedPerm !== undefined) {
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
                `Antigravity permission mode reverted to "${finalPerm ?? "unknown"}" before prompt dispatch (expected "${expectedPerm}")`,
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
            `[antigravity] Failed to apply deferred session config before prompt for ${nativeId}:`,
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
              if (preRequestPerm === "plan") {
                // Preserve the last confirmed Plan mode across replacement
                // `session/load` in case the server defaults broader (e.g.
                // `"default"`), since `client.close()` bypasses `prepareIdleRelease`.
                this.confirmedLivePermission.set(nativeId, "plan");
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
            preRequestPerm === "plan" &&
            this.pendingConfigOverrides.get(nativeId)?.permissionMode ===
              undefined
          ) {
            const restored = applySessionSelection(
              this.pendingConfigOverrides.get(nativeId),
              { permissionMode: "plan" },
            );
            if (restored) {
              this.pendingConfigOverrides.set(nativeId, restored);
            }
          }
          if (!abortedForExternalLock) {
            if (ambiguousPermTimeout && preRequestPerm === "plan") {
              void this.saveSessionConfig(nativeId, { permissionMode: "plan" });
            } else if (failureState.failedField === "permissionMode") {
              if (preRequestPerm === "plan") {
                void this.saveSessionConfig(nativeId, {
                  permissionMode: "plan",
                });
              } else {
                void this.clearSavedSessionConfig(nativeId, {
                  permissionMode: true,
                });
              }
            } else if (failureState.failedField === "effort") {
              void this.clearSavedSessionConfig(nativeId, {
                effort: true,
                model: true,
              });
            }
            if (
              !runtimeClosed &&
              applied.model !== undefined &&
              pending?.effort === undefined
            ) {
              void this.clearSavedSessionConfig(nativeId, {
                effort: true,
                model: true,
              });
            }
          }
          if (!abortedForExternalLock) {
            const remainingPerm =
              this.pendingConfigOverrides.get(nativeId)?.permissionMode;
            if (remainingPerm !== undefined) {
              if (remainingPerm === AGY_BYPASS_PERMISSION_MODE) {
                this.sessionBypassEnabled.add(nativeId);
              } else {
                this.sessionBypassEnabled.delete(nativeId);
              }
            } else if (this.runtimeBypassFlag.get(nativeId) === true) {
              this.sessionBypassEnabled.add(nativeId);
            } else {
              this.sessionBypassEnabled.delete(nativeId);
            }
          }
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("beforePrompt", nativeId);
          if (error instanceof AgentControlError) {
            throw error;
          }
          throw new AgentControlError(
            "unsupported",
            error instanceof Error
              ? `Failed to apply deferred Antigravity configuration: ${error.message}`
              : "Failed to apply deferred Antigravity configuration",
          );
        }
      },
      onTurnStart: (nativeId) => {
        this.lastErrorBySession.delete(nativeId);
        this.lockProbeCache.delete(nativeId);
        const bgState = this.backgroundTrackers.get(nativeId);
        if (bgState) {
          bgState.sawCompletionNotice = false;
          bgState.postNoticeFollowUpPending = false;
          // Any shell launched in this new turn belongs to the new turn, not
          // an earlier cancelled turn.
          bgState.pendingShellCancelReconcile = false;
        }
      },
      onTurnEnded: (nativeId) => {
        this.lockProbeCache.delete(nativeId);
        const bgState = this.backgroundTrackers.get(nativeId);
        if (bgState) {
          bgState.sawCompletionNotice = false;
          bgState.postNoticeFollowUpPending = false;
        }
      },
      onAfterTurnPoll: (nativeId, outcome, pollVerified) => {
        const bgState = this.backgroundTrackers.get(nativeId);
        if (!bgState) {
          return;
        }
        // Notices polled during or at the end of a foreground turn belong to
        // that foreground turn, not to a post-idle autonomous follow-up.
        bgState.sawCompletionNotice = false;
        bgState.postNoticeFollowUpPending = false;
        if (bgState.baselineUnverified) {
          // Keep the inactivity ceiling anchored to the latest foreground turn
          // completion rather than initial `session/load` time.
          bgState.tracker.touchActivity();
        }
        // Phase 0a Exp 5 showed `session/cancel` kills Antigravity normal and
        // daemon `run_command` shell tasks without necessarily appending a
        // `SYSTEM_MESSAGE` notice. Reconcile tracked shell tasks AFTER the
        // post-turn disk poll; if that poll was unverified, retain
        // `pendingShellCancelReconcile` until the next verified idle poll so a
        // late-polled `RUNNING` record cannot revive a killed shell task.
        if (outcome === "interrupted") {
          const res = this.reconcileKilledAgyShells(nativeId, bgState);
          if (res.changed) {
            this.publishTaskSnapshot(nativeId);
          }
          bgState.pendingShellCancelReconcile = !pollVerified;
        }
      },
      onIdleCancel: (nativeId) => {
        const bgState = this.backgroundTrackers.get(nativeId);
        if (!bgState) {
          return;
        }
        const res = this.reconcileKilledAgyShells(nativeId, bgState);
        if (res.changed) {
          this.publishTaskSnapshot(nativeId);
        }
        bgState.pendingShellCancelReconcile = true;
        void this.pollSessionTail(nativeId, true).catch(() => undefined);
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
      isSendAdmitted: (nativeId) =>
        (this.sendAdmissions.get(nativeId) ?? 0) > 0,
      resolvePermissionContext: (nativeId, req) =>
        this.resolveAgyPermissionContext(nativeId, req),
      onInteractionChanged: (nativeId) => {
        if (
          this.taskProjection.getCached(nativeId) !== undefined ||
          this.managed.hasChildPendingInteractions(nativeId)
        ) {
          this.publishTaskSnapshot(nativeId);
        }
      },
      // Watcher-independent idle-release evaluation:
      // 1. External owner always wins (never hold a second writer on the session).
      // 2. Actively poll the transcript even after `stopWatching()`.
      // 3. Keep runtime alive while a viewer is reading an `ask_question` prompt
      //    or runtime-tracked background tasks/subagents remain active (up to the
      //    hard 30-minute inactivity ceiling counting task log growth).
      evaluateIdleRelease: (nativeId) => this.evaluateIdleRelease(nativeId),
      prepareIdleRelease: (nativeId) => {
        const revision = this.getPersistedTailRevision(nativeId);
        return () => {
          const current = this.acpConfigBySession.get(nativeId)?.current;
          const savedIdlePerm = this.idleConfigs.get(
            nativeId,
            revision,
          )?.permissionMode;
          const outstandingPerm =
            this.pendingConfigOverrides.get(nativeId)?.permissionMode ??
            this.confirmedLivePermission.get(nativeId) ??
            (savedIdlePerm === "plan" ? "plan" : undefined);
          const effective =
            outstandingPerm === "plan"
              ? mergeConfigValues(current, { permissionMode: "plan" })
              : current;
          this.idleConfigs.remember(nativeId, revision, effective);
        };
      },
      onPromptError: async (nativeId, errorMessage) => {
        const hasDisk =
          (await this.hasDiskTranscript(nativeId)) ||
          (await this.hasForkMarkerWithDb(nativeId));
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
        this.acpConfigBySession.delete(nativeId);
        this.runtimeBypassFlag.delete(nativeId);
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
            if (restored?.permissionMode !== undefined) {
              if (restored.permissionMode === AGY_BYPASS_PERMISSION_MODE) {
                this.sessionBypassEnabled.add(nativeId);
              } else {
                this.sessionBypassEnabled.delete(nativeId);
              }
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
    await this.enrichAgySubagentDescriptorsBestEffort(nativeId);
    return this.publishTaskSnapshot(nativeId, { emit: true });
  }

  private async enrichAgySubagentDescriptorsBestEffort(
    nativeId: string,
  ): Promise<void> {
    const tail = this.activeTails.get(nativeId);
    const childIds = new Set<string>();
    if (tail?.normalizer.diskTasks) {
      for (const task of tail.normalizer.diskTasks.values()) {
        if (task.kind === "subagent" && isSafeNativeId(task.nativeTaskId)) {
          childIds.add(task.nativeTaskId);
        }
      }
    }
    if (childIds.size === 0) {
      return;
    }
    const cached =
      this.subagentDescriptorCache.get(nativeId) ??
      new Map<string, AgySubagentDescriptorMeta>();
    const missing = Array.from(childIds).filter((id) => !cached.has(id));
    if (missing.length === 0) {
      return;
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = await fsPromises.realpath(this.getAgyHome());
    } catch {
      return;
    }
    const subagentsDir = path.join(
      canonicalRoot,
      "brain",
      nativeId,
      ".system_generated",
      "subagents",
    );
    try {
      await assertSafeDescendantDir(canonicalRoot, subagentsDir, this.platform);
    } catch {
      return;
    }
    let anyLoaded = false;
    for (const childId of missing) {
      try {
        const raw = await readSafeBoundedTextFile(
          path.join(subagentsDir, `${childId}.json`),
          32 * 1024,
        );
        if (!raw) {
          continue;
        }
        const parsed = asRecord(JSON.parse(raw));
        // Strictly read descriptive `subagentDescriptor.role` / `typeName` ONLY.
        // Never trust `parsed.state` (e.g. stale `SUBAGENT_STATE_ALIVE`) as liveness.
        const desc = asRecord(parsed?.subagentDescriptor);
        const role = asString(desc?.role);
        const typeName = asString(desc?.typeName);
        cached.set(childId, {
          ...(role ? { role } : {}),
          ...(typeName ? { typeName } : {}),
        });
        anyLoaded = true;
      } catch {
        // Best-effort metadata only; ignore missing/unreadable descriptor files.
      }
    }
    if (anyLoaded) {
      this.subagentDescriptorCache.set(nativeId, cached);
    }
  }

  private doesCancelledShellMatchDisk(
    entry: { cancelledAt: string; originCallId?: string; startedAt?: string },
    disk: { originCallId?: string; startedAt?: string },
    requireAnchor = false,
  ): boolean {
    if (
      entry.originCallId &&
      disk.originCallId &&
      entry.originCallId !== disk.originCallId
    ) {
      return false;
    }
    if (
      entry.startedAt &&
      disk.startedAt &&
      entry.startedAt !== disk.startedAt
    ) {
      return false;
    }
    if (requireAnchor) {
      return Boolean(
        (entry.originCallId && disk.originCallId) ||
        (entry.startedAt && disk.startedAt),
      );
    }
    return true;
  }

  private buildProjectedTasks(nativeId: string): SessionTask[] {
    const tasks = new Map<string, SessionTask>();
    const tail = this.activeTails.get(nativeId);
    const descriptors = this.subagentDescriptorCache.get(nativeId);
    const cancelledShells = this.cancelledShellTasksBySession.get(nativeId);
    if (tail?.normalizer.diskTasks) {
      for (const disk of tail.normalizer.diskTasks.values()) {
        let label = disk.label;
        if (disk.kind === "subagent") {
          const desc = descriptors?.get(disk.nativeTaskId);
          if (
            desc?.role &&
            (label === "Subagent" || label.startsWith("Subagent "))
          ) {
            label = desc.role;
          } else if (
            desc?.typeName &&
            (label === "Subagent" || label.startsWith("Subagent "))
          ) {
            label = desc.typeName;
          }
        }
        const normalizedState =
          disk.state === "running" ? "unknown" : disk.state;
        const cancelledEntry =
          disk.kind === "shell" && normalizedState === "unknown"
            ? cancelledShells?.get(disk.id)
            : undefined;
        const cancelMatchesInvocation = Boolean(
          cancelledEntry &&
          this.doesCancelledShellMatchDisk(cancelledEntry, disk),
        );
        const cancelledAt = cancelMatchesInvocation
          ? cancelledEntry?.cancelledAt
          : undefined;
        const canOpenChild =
          disk.kind === "subagent" &&
          Boolean(
            tail.normalizer.knownSubagentIds?.has(disk.nativeTaskId) ||
            descriptors?.has(disk.nativeTaskId),
          );
        const canReadLog =
          (disk.kind === "shell" || disk.kind === "timer") &&
          /^task-\d+$/.test(disk.nativeTaskId);
        tasks.set(disk.id, {
          id: disk.id,
          kind: disk.kind,
          nativeTaskId: disk.nativeTaskId,
          label,
          ...(disk.detail ? { detail: disk.detail } : {}),
          ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
          ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
          ...(canOpenChild && disk.childSessionId
            ? { childSessionId: disk.childSessionId }
            : {}),
          state: cancelledAt ? "cancelled" : normalizedState,
          stateEvidence: cancelledAt ? "runtime" : disk.stateEvidence,
          ...(disk.startedAt ? { startedAt: disk.startedAt } : {}),
          ...(disk.endedAt
            ? { endedAt: disk.endedAt }
            : cancelledAt
              ? { endedAt: cancelledAt }
              : {}),
          ...(disk.durationMs !== undefined
            ? { durationMs: disk.durationMs }
            : {}),
          ...(disk.exitCode !== undefined ? { exitCode: disk.exitCode } : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(canOpenChild ? { openTranscript: true } : {}),
            ...(canReadLog ? { readOutput: true } : {}),
          },
        });
      }
    }

    const bgState = this.managed.hasRuntime(nativeId)
      ? this.backgroundTrackers.get(nativeId)
      : undefined;
    if (bgState) {
      for (const tracked of bgState.tracker.getActiveTasks()) {
        const rawTaskNum = tracked.id.startsWith("shell-task-")
          ? tracked.id.slice("shell-task-".length)
          : undefined;
        const timerCanonicalId = rawTaskNum
          ? sanitizeTaskId("timer", `task-${rawTaskNum}`)
          : undefined;
        const matchedTimer = timerCanonicalId
          ? tasks.get(timerCanonicalId)
          : undefined;
        const canonicalId = matchedTimer
          ? matchedTimer.id
          : rawTaskNum !== undefined
            ? sanitizeTaskId("shell-task", rawTaskNum)
            : tracked.id.startsWith("sub-")
              ? sanitizeTaskId("sub", tracked.id.slice("sub-".length))
              : sanitizeTaskId(tracked.kind, tracked.id);
        const existing = matchedTimer ?? tasks.get(canonicalId);
        const nativeRaw = tracked.id.replace(/^(?:shell-|sub-)/, "");
        const desc =
          tracked.kind === "subagent" ? descriptors?.get(nativeRaw) : undefined;
        const fallbackLabel =
          tracked.label ??
          desc?.role ??
          desc?.typeName ??
          (tracked.kind === "subagent"
            ? `Subagent ${nativeRaw.slice(0, 8)}`
            : "Background command");
        const canReadTrackedLog =
          (existing?.kind === "shell" ||
            existing?.kind === "timer" ||
            tracked.kind === "shell" ||
            tracked.kind === "timer") &&
          /^task-\d+$/.test(existing?.nativeTaskId ?? nativeRaw);
        tasks.set(canonicalId, {
          ...(existing ?? {
            id: canonicalId,
            kind: tracked.kind,
            nativeTaskId: nativeRaw,
            label: fallbackLabel,
            ...(tracked.kind === "subagent" && isSafeNativeId(nativeRaw)
              ? { childSessionId: makeSessionId("antigravity", nativeRaw) }
              : {}),
            capabilities: {
              ...PHASE1_TASK_CAPABILITIES,
              ...(tracked.kind === "subagent" ? { openTranscript: true } : {}),
              ...(canReadTrackedLog ? { readOutput: true } : {}),
            },
          }),
          label:
            existing?.label &&
            existing.label !== "Subagent" &&
            !existing.label.startsWith("Subagent ") &&
            existing.label !== "Background command"
              ? existing.label
              : fallbackLabel,
          state: "running",
          stateEvidence: "runtime",
          startedAt:
            existing?.startedAt ?? new Date(tracked.startedAt).toISOString(),
          endedAt: undefined,
          durationMs: undefined,
          exitCode: undefined,
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(tracked.kind === "subagent" ? { openTranscript: true } : {}),
            ...(canReadTrackedLog ? { readOutput: true } : {}),
          },
        });
      }
    }

    const pendingByTaskId = new Map<string, string[]>();
    for (const p of this.managed.getPendingInteractions(nativeId)) {
      const originTaskId = p.origin?.taskId;
      if (!originTaskId) {
        continue;
      }
      const list = pendingByTaskId.get(originTaskId) ?? [];
      list.push(p.requestId);
      pendingByTaskId.set(originTaskId, list);
    }
    if (pendingByTaskId.size > 0) {
      for (const [taskId, requestIds] of pendingByTaskId) {
        const existing = tasks.get(taskId);
        if (existing) {
          tasks.set(taskId, {
            ...existing,
            pendingInteractionIds: requestIds,
          });
        }
      }
    }

    return Array.from(tasks.values());
  }

  private resolveAgyPermissionContext(
    nativeId: string,
    req: { toolCall?: { toolCallId?: string } },
  ):
    | Promise<
        | {
            origin?: PendingInteraction["origin"];
            omitCancel?: boolean;
          }
        | undefined
      >
    | {
        origin?: PendingInteraction["origin"];
        omitCancel?: boolean;
      }
    | undefined {
    const rawToolCallId = asString(req.toolCall?.toolCallId);
    if (!rawToolCallId) {
      return undefined;
    }
    const colonIdx = rawToolCallId.indexOf(":");
    if (colonIdx <= 0) {
      return undefined;
    }
    const childId = rawToolCallId.slice(0, colonIdx);
    if (!isSafeNativeId(childId) || childId === nativeId) {
      return undefined;
    }
    const tail = this.activeTails.get(nativeId);
    const descriptors = this.subagentDescriptorCache.get(nativeId);
    const bgState = this.backgroundTrackers.get(nativeId);
    let label =
      descriptors?.get(childId)?.role ?? descriptors?.get(childId)?.typeName;
    if (!label && tail?.normalizer.diskTasks) {
      const taskId = sanitizeTaskId("sub", childId);
      const diskTask = tail.normalizer.diskTasks.get(taskId);
      if (
        diskTask?.label &&
        diskTask.label !== "Subagent" &&
        !diskTask.label.startsWith("Subagent ")
      ) {
        label = diskTask.label;
      }
    }
    if (!label && bgState) {
      const tracked = bgState.tracker
        .getActiveTasks()
        .find((t) => t.id === `sub-${childId}`);
      if (tracked?.label) {
        label = tracked.label;
      }
    }
    if (label) {
      return {
        origin: {
          taskId: sanitizeTaskId("sub", childId),
          childSessionId: makeSessionId("antigravity", childId),
          label,
        },
        omitCancel: true,
      };
    }
    return this.resolveAgyPermissionDescriptorAsync(nativeId, childId);
  }

  private async resolveAgyPermissionDescriptorAsync(
    nativeId: string,
    childId: string,
  ): Promise<{
    origin: PendingInteraction["origin"];
    omitCancel: boolean;
  }> {
    let label: string | undefined;
    try {
      const canonicalRoot = await fsPromises.realpath(this.getAgyHome());
      const subagentsDir = path.join(
        canonicalRoot,
        "brain",
        nativeId,
        ".system_generated",
        "subagents",
      );
      await assertSafeDescendantDir(canonicalRoot, subagentsDir, this.platform);
      const raw = await readSafeBoundedTextFile(
        path.join(subagentsDir, `${childId}.json`),
        32 * 1024,
      );
      if (raw) {
        const parsed = asRecord(JSON.parse(raw));
        const desc = asRecord(parsed?.subagentDescriptor);
        const role = asString(desc?.role);
        const typeName = asString(desc?.typeName);
        if (role || typeName) {
          const cached =
            this.subagentDescriptorCache.get(nativeId) ??
            new Map<string, AgySubagentDescriptorMeta>();
          cached.set(childId, {
            ...(role ? { role } : {}),
            ...(typeName ? { typeName } : {}),
          });
          this.subagentDescriptorCache.set(nativeId, cached);
          label = role ?? typeName;
        }
      }
    } catch {
      // Best-effort descriptor lookup only.
    }
    return {
      origin: {
        taskId: sanitizeTaskId("sub", childId),
        childSessionId: makeSessionId("antigravity", childId),
        ...(label ? { label } : {}),
      },
      omitCancel: true,
    };
  }

  async hasTaskOutputOwner(nativeId: string): Promise<boolean> {
    if (this.disposed || !isSafeNativeId(nativeId)) {
      return false;
    }
    if (this.childTaskTails.has(nativeId)) {
      return true;
    }
    if (!(await this.isIsolatedSubagentConversation(nativeId))) {
      return false;
    }
    return Boolean(await this.resolveTranscript(nativeId));
  }

  async readTaskOutput(
    nativeId: string,
    taskId: string,
    options?: ReadTaskOutputOptions,
  ): Promise<TaskOutputResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Antigravity driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const tailBytes = Math.min(
      Math.max(1, Math.trunc(options?.tailBytes ?? DEFAULT_TASK_OUTPUT_BYTES)),
      MAX_TASK_OUTPUT_BYTES,
    );
    let projectedTasks: SessionTask[];
    const existingChildTail = this.childTaskTails.get(nativeId);
    if (existingChildTail) {
      await this.pollChildTaskTail(
        existingChildTail,
        existingChildTail.listeners.size > 0,
      );
      projectedTasks = this.buildChildProjectedTasks(existingChildTail);
    } else if (
      !this.activeTails.has(nativeId) &&
      (await this.isIsolatedSubagentConversation(nativeId))
    ) {
      const transcript = await this.resolveTranscript(nativeId);
      if (!transcript) {
        throw new AgentControlError("task_not_found", "Task not found");
      }
      const tempTail = this.createAgyChildTaskTail(
        nativeId,
        transcript.filePath,
        transcript.stat,
      );
      await this.pollChildTaskTail(tempTail, false);
      projectedTasks = this.buildChildProjectedTasks(tempTail);
    } else {
      const tail = await this.ensureTail(nativeId);
      if (tail) {
        await this.pollTail(tail, false);
      }
      await this.enrichAgySubagentDescriptorsBestEffort(nativeId);
      projectedTasks = this.buildProjectedTasks(nativeId);
    }
    const task = projectedTasks.find((t) => t.id === taskId);
    if (!task) {
      throw new AgentControlError("task_not_found", "Task not found");
    }
    if (
      (task.kind !== "shell" && task.kind !== "timer") ||
      !/^task-\d+$/.test(task.nativeTaskId)
    ) {
      throw new AgentControlError(
        "unsupported",
        "Task log preview is not supported for this Antigravity task",
      );
    }
    const logFilename = `${task.nativeTaskId}.log`;
    if (!AGY_TASK_LOG_NAME_PATTERN.test(logFilename)) {
      throw new AgentControlError(
        "unsupported",
        "Task log preview is not supported for this Antigravity task",
      );
    }
    const agyHome = this.getAgyHome();
    let canonicalRoot: string;
    try {
      canonicalRoot = await fsPromises.realpath(agyHome);
    } catch {
      throw new AgentControlError(
        "task_not_found",
        "Antigravity home directory is unavailable",
      );
    }
    return readSafeBoundedTailFile(
      canonicalRoot,
      ["brain", nativeId, ".system_generated", "tasks", logFilename],
      tailBytes,
      { platform: this.platform },
    );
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
      sessionId: makeSessionId("antigravity", nativeId),
      tasks,
      rotateGeneration: options?.rotateGeneration,
      emit: options?.emit,
    });
    if (options?.emit !== false) {
      this.scheduleActivityUpdate(nativeId);
    }
    return snapshot;
  }

  private computeSessionActivitySummary(
    nativeId: string,
  ): SessionActivitySummary | undefined {
    const runtime = this.managed.hasRuntime(nativeId);
    const runtimeSummary = runtime
      ? this.backgroundTrackers.get(nativeId)?.tracker.toActivitySummary()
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

  hasActiveManagedTurn(nativeId: string): boolean {
    return this.managed.hasForegroundTurn(nativeId);
  }

  hasPendingQuestion(nativeId: string): boolean {
    return Boolean(
      this.managed.hasRuntime(nativeId) &&
      pendingAgyQuestionId(this.activeTails.get(nativeId)?.normalizer),
    );
  }

  private logSessionReadError(
    context: string,
    nativeId: string,
    err: unknown,
  ): void {
    const key = `${context}:${nativeId}`;
    const msg = `AgyDriver ${context} failed for session ${nativeId}:`;
    if (!this.loggedSnapshotErrors.has(key)) {
      this.loggedSnapshotErrors.add(key);
      logger.warn(msg, err);
    } else {
      logger.debug(msg, err);
    }
  }

  private async safeBuildSessionSnapshot(
    nativeId: string,
    context: string,
    summaryIndex?: Map<string, ConversationSummaryMeta>,
    descriptorChildIds?: Set<string>,
  ): Promise<{ session?: UnifiedSession; failed: boolean }> {
    try {
      const session = await this.buildSessionSnapshot(
        nativeId,
        false,
        summaryIndex,
        descriptorChildIds,
      );
      const tailError =
        this.activeTails.get(nativeId)?.lastReadError ??
        this.transcriptInspectErrors.get(nativeId);
      if (tailError !== undefined) {
        this.logSessionReadError(context, nativeId, tailError);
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
    const agyHome = this.getAgyHome();
    const brainDir = path.join(agyHome, "brain");
    const crossOs = await this.isCrossOsHomeCanonical();
    const cliAvailable = await this.isCliAvailableCached(true);
    const cliVersionPromise = cliAvailable
      ? this.getCliVersionCached(Boolean(options?.refresh))
      : Promise.resolve(undefined);
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());

    const warnings: string[] = [];
    let storageReadable = false;
    let storageMissing = false;
    let storageReadError = false;
    let sessionCount = 0;
    let sessionCountCapped = false;
    let dirs: Array<{ nativeId: string; mtimeMs: number }> = [];

    try {
      const st = await fsPromises.stat(brainDir);
      if (!st.isDirectory()) {
        storageReadError = true;
        warnings.push(
          `Antigravity storage path is not a directory (${brainDir})`,
        );
      } else {
        await fsPromises.access(
          brainDir,
          fs.constants.R_OK | fs.constants.X_OK,
        );
        dirs = await this.discoverBrainSessions(true);
        storageReadable = true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        storageMissing = true;
      } else {
        storageReadError = true;
        warnings.push(
          `Unable to read Antigravity storage (${brainDir}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    if (storageReadable) {
      const PROBE_SCAN_CAP = 50;
      const [summaryIndex, descriptorChildIds] = await Promise.all([
        this.readConversationSummaries(),
        this.collectAllSubagentDescriptorIds(),
      ]);
      let validCount = 0;
      let failedCount = 0;
      for (const dir of dirs) {
        const res = await this.safeBuildSessionSnapshot(
          dir.nativeId,
          "probe",
          summaryIndex,
          descriptorChildIds,
        );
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
          `${failedCount} Antigravity ${failedCount === 1 ? "session" : "sessions"} could not be read. See the Agent Maestro log.`,
        );
      }
    }

    const installed = cliAvailable || storageReadable || storageReadError;
    if (crossOs && installed) {
      warnings.push(CROSS_OS_MOUNT_WARNING);
    } else if (!cliAvailable && (storageReadable || storageReadError)) {
      warnings.push(CLI_MISSING_REASON);
    } else if (!homeFlags.supported && !this.createTransportFn && installed) {
      warnings.push(CUSTOM_HOME_WATCH_ONLY_WARNING);
    }

    const canControl =
      cliAvailable &&
      !crossOs &&
      (homeFlags.supported || Boolean(this.createTransportFn));
    const cliVersion = await cliVersionPromise;

    return {
      id: this.id,
      displayName: "Antigravity",
      installed,
      cliAvailable,
      ...(cliVersion ? { cliVersion } : {}),
      storagePath: brainDir,
      storageReadable,
      ...(storageMissing ? { storageMissing: true } : {}),
      sessionCount,
      ...(sessionCountCapped ? { sessionCountCapped: true } : {}),
      capabilities: canControl
        ? {
            ...DISCOVERED_AGY_CAPABILITIES,
            forkSession: true,
            deleteSession: homeFlags.isDefault,
          }
        : { ...READ_ONLY_AGY_CAPABILITIES },
      warnings,
    };
  }

  async listSessions(limit = 50): Promise<UnifiedSession[]> {
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const discovered = await this.discoverBrainSessions();
    // Over-fetch slightly so filtering out internal subagent conversations
    // (which have no explicit user prompt) still fills `limit` main sessions.
    const scanCap = Math.min(discovered.length, boundedLimit * 2 + 20);
    const candidates = discovered.slice(0, scanCap);

    // Pre-probe presence locks with bounded concurrency.
    await this.probePresenceLocksBatch(
      candidates.map((c) => c.nativeId),
      false,
    );

    const [historyMap, summaryIndex, descriptorChildIds] = await Promise.all([
      this.readHistoryIndex(),
      this.readConversationSummaries(),
      this.collectAllSubagentDescriptorIds(),
    ]);
    const missingCwd = candidates.some(
      (c) =>
        !historyMap.get(c.nativeId)?.workspace &&
        !this.createdCwdBySession.has(c.nativeId),
    );
    if (missingCwd) {
      await this.getAcpListMetadata(false);
    }

    const sessions: UnifiedSession[] = [];
    const seenIds = new Set<string>();
    for (const item of candidates) {
      if (sessions.length >= boundedLimit) {
        break;
      }
      const { session } = await this.safeBuildSessionSnapshot(
        item.nativeId,
        "listSessions",
        summaryIndex,
        descriptorChildIds,
      );
      if (session) {
        sessions.push(session);
        seenIds.add(item.nativeId);
      }
    }

    for (const nativeId of this.createdSessions.keys()) {
      if (seenIds.has(nativeId)) {
        continue;
      }
      const { session } = await this.safeBuildSessionSnapshot(
        nativeId,
        "listSessions",
        summaryIndex,
        descriptorChildIds,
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

  /**
   * Lazy, zero-transcript-parse listing of confirmed nested subagents belonging
   * to `parentNativeIds` (`GET /sessions?includeSubagents=1`). Uses only
   * `conversation_summaries.db`, parent `.system_generated/subagents/<childId>.json`
   * descriptors (ignoring stale `state`), and child transcript stat mtimes.
   */
  async listSubagentSessions(
    parentNativeIds: ReadonlySet<string>,
    limit: number,
  ): Promise<UnifiedSession[]> {
    const boundedLimit = Math.max(0, Math.min(limit, 50));
    if (this.disposed || boundedLimit === 0 || parentNativeIds.size === 0) {
      return [];
    }
    const [summaryIndex, historyMap] = await Promise.all([
      this.readConversationSummaries(),
      this.readHistoryIndex(),
    ]);

    const candidates = new Map<
      string,
      {
        parentNativeId: string;
        summaryMeta?: ConversationSummaryMeta;
        descriptor?: AgySubagentDescriptorMeta;
        runtimeRunning?: boolean;
        runtimeStartedAt?: string;
      }
    >();

    for (const [childId, meta] of summaryIndex) {
      if (!isSafeNativeId(childId) || !this.isConfirmedNestedSubagent(meta)) {
        continue;
      }
      const parentId =
        (meta.parentConversationId &&
        parentNativeIds.has(meta.parentConversationId)
          ? meta.parentConversationId
          : undefined) ??
        (meta.spawnerConversationId &&
        parentNativeIds.has(meta.spawnerConversationId)
          ? meta.spawnerConversationId
          : undefined);
      if (!parentId) {
        continue;
      }
      candidates.set(childId, { parentNativeId: parentId, summaryMeta: meta });
    }

    let canonicalRoot: string | undefined;
    try {
      canonicalRoot = await fsPromises.realpath(this.getAgyHome());
    } catch {
      canonicalRoot = undefined;
    }

    for (const parentId of parentNativeIds) {
      if (!isSafeNativeId(parentId)) {
        continue;
      }
      const cachedDesc = this.subagentDescriptorCache.get(parentId);
      const liveRuntime = this.managed.hasRuntime(parentId)
        ? this.backgroundTrackers.get(parentId)
        : undefined;
      if (liveRuntime) {
        for (const tracked of liveRuntime.tracker.getActiveTasks()) {
          if (tracked.kind !== "subagent") {
            continue;
          }
          const childId = tracked.id.replace(/^sub-/, "");
          if (!isSafeNativeId(childId)) {
            continue;
          }
          const existing = candidates.get(childId);
          candidates.set(childId, {
            parentNativeId: parentId,
            summaryMeta: existing?.summaryMeta ?? summaryIndex.get(childId),
            descriptor: existing?.descriptor ?? cachedDesc?.get(childId),
            runtimeRunning: true,
            runtimeStartedAt: new Date(tracked.startedAt).toISOString(),
          });
        }
      }

      if (!canonicalRoot) {
        continue;
      }
      const subagentsDir = path.join(
        canonicalRoot,
        "brain",
        parentId,
        ".system_generated",
        "subagents",
      );
      try {
        const { canonicalDir } = await assertSafeDescendantDir(
          canonicalRoot,
          subagentsDir,
          this.platform,
        );
        const entries = await fsPromises.readdir(canonicalDir, {
          withFileTypes: true,
        });
        for (const entry of entries) {
          if (!entry.name.endsWith(".json") || entry.isSymbolicLink()) {
            continue;
          }
          const childId = entry.name.slice(0, -".json".length);
          if (!isSafeNativeId(childId)) {
            continue;
          }
          let desc = cachedDesc?.get(childId);
          if (!desc) {
            try {
              const raw = await readSafeBoundedTextFile(
                path.join(canonicalDir, entry.name),
                32 * 1024,
              );
              if (raw) {
                const parsed = asRecord(JSON.parse(raw));
                const rawDesc = asRecord(parsed?.subagentDescriptor);
                const role = asString(rawDesc?.role);
                const typeName = asString(rawDesc?.typeName);
                desc = {
                  ...(role ? { role } : {}),
                  ...(typeName ? { typeName } : {}),
                };
              }
            } catch {
              // Best-effort descriptor only.
            }
          }
          const existing = candidates.get(childId);
          candidates.set(childId, {
            parentNativeId: parentId,
            summaryMeta: existing?.summaryMeta ?? summaryIndex.get(childId),
            descriptor: desc ?? existing?.descriptor,
            runtimeRunning: existing?.runtimeRunning,
            runtimeStartedAt: existing?.runtimeStartedAt,
          });
        }
      } catch {
        // Parent has no subagents directory.
      }
    }

    const sessions: UnifiedSession[] = [];
    for (const [childId, info] of candidates) {
      const mtimeMs = await this.latestTranscriptMtimeMs(childId);
      if (mtimeMs === undefined && !info.runtimeRunning) {
        continue;
      }
      const parentHistory = historyMap.get(info.parentNativeId);
      const cwd =
        parentHistory?.workspace ??
        this.createdCwdBySession.get(info.parentNativeId) ??
        "";
      const label = truncateTaskSingleLine(
        info.descriptor?.role ??
          info.summaryMeta?.agentName ??
          info.descriptor?.typeName ??
          `Subagent ${childId.slice(0, 8)}`,
        160,
      )!;
      const depth =
        info.summaryMeta?.nestingDepth && info.summaryMeta.nestingDepth > 0
          ? info.summaryMeta.nestingDepth
          : 1;
      const updatedIso = new Date(
        mtimeMs ??
          (info.runtimeStartedAt
            ? Date.parse(info.runtimeStartedAt)
            : this.now()),
      ).toISOString();
      sessions.push({
        id: makeSessionId(this.id, childId),
        agentId: this.id,
        nativeId: childId,
        title: label,
        cwd,
        source: "subagent",
        controlMode: "discovered",
        status: info.runtimeRunning ? "running" : "idle",
        capabilities: { ...READ_ONLY_SUBAGENT_CAPABILITIES },
        lineage: {
          parentSessionId: makeSessionId(this.id, info.parentNativeId),
          relation: "subagent",
          taskId: sanitizeTaskId("sub", childId),
          label,
          depth,
        },
        createdAt: info.runtimeStartedAt ?? updatedIso,
        updatedAt: updatedIso,
      });
    }

    return sessions
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, boundedLimit);
  }

  private async resolveOwnedChildConversationId(
    parentNativeId: string,
    taskId: string,
  ): Promise<string | undefined> {
    if (!isSafeNativeId(parentNativeId)) {
      return undefined;
    }
    const bgState = this.managed.hasRuntime(parentNativeId)
      ? this.backgroundTrackers.get(parentNativeId)
      : undefined;
    if (bgState) {
      for (const tracked of bgState.tracker.getActiveTasks()) {
        if (tracked.kind !== "subagent") {
          continue;
        }
        const rawChild = tracked.id.replace(/^sub-/, "");
        if (
          isSafeNativeId(rawChild) &&
          sanitizeTaskId("sub", rawChild) === taskId
        ) {
          return rawChild;
        }
      }
    }

    const parentTail = this.activeTails.get(parentNativeId);
    if (parentTail?.normalizer.knownSubagentIds) {
      for (const childId of parentTail.normalizer.knownSubagentIds) {
        if (
          isSafeNativeId(childId) &&
          sanitizeTaskId("sub", childId) === taskId
        ) {
          return childId;
        }
      }
    }

    const parentChildTail = this.childTaskTails.get(parentNativeId);
    if (parentChildTail?.normalizer.knownSubagentIds) {
      for (const childId of parentChildTail.normalizer.knownSubagentIds) {
        if (
          isSafeNativeId(childId) &&
          sanitizeTaskId("sub", childId) === taskId
        ) {
          return childId;
        }
      }
    }

    const summaryIndex = await this.readConversationSummaries();
    for (const [childId, meta] of summaryIndex) {
      if (
        isSafeNativeId(childId) &&
        this.isConfirmedNestedSubagent(meta) &&
        (meta.parentConversationId === parentNativeId ||
          meta.spawnerConversationId === parentNativeId) &&
        sanitizeTaskId("sub", childId) === taskId
      ) {
        return childId;
      }
    }

    const historicalIds = await this.readHistoricalSubagentIds(parentNativeId);
    for (const childId of historicalIds) {
      if (
        isSafeNativeId(childId) &&
        sanitizeTaskId("sub", childId) === taskId
      ) {
        return childId;
      }
    }

    // Last resort: inspect the parent transcript if it has not been tailed yet
    // so newly spawned subagents without DB rows or descriptor files still
    // resolve. Confirmed nested subagents must stay isolated outside
    // `activeTails`, so read them through a temporary child tail instead.
    if (!parentTail && !parentChildTail) {
      const parentIsSubagent = await this.isIsolatedSubagentConversation(
        parentNativeId,
        summaryIndex,
      );
      if (parentIsSubagent) {
        const transcript = await this.resolveTranscript(parentNativeId);
        if (transcript) {
          const tempParentTail = this.createAgyChildTaskTail(
            parentNativeId,
            transcript.filePath,
            transcript.stat,
          );
          await this.pollChildTaskTail(tempParentTail, false);
          this.recordNormalizerSubagentIds(tempParentTail.normalizer);
          for (const childId of tempParentTail.normalizer.knownSubagentIds ??
            []) {
            if (
              isSafeNativeId(childId) &&
              sanitizeTaskId("sub", childId) === taskId
            ) {
              return childId;
            }
          }
        }
      } else {
        const hydrated = await this.ensureTail(parentNativeId);
        if (hydrated) {
          await this.pollTail(hydrated, false);
          this.recordNormalizerSubagentIds(hydrated.normalizer);
          for (const childId of hydrated.normalizer.knownSubagentIds ?? []) {
            if (
              isSafeNativeId(childId) &&
              sanitizeTaskId("sub", childId) === taskId
            ) {
              return childId;
            }
          }
        }
      }
    }
    return undefined;
  }

  private createAgyChildTaskTail(
    childId: string,
    filePath: string,
    fileStat: fs.Stats,
    ownerParentId?: string,
  ): AgyChildTaskTail {
    const tail: AgyChildTaskTail = {
      childId,
      ownerParentIds: ownerParentId ? new Set([ownerParentId]) : new Set(),
      tailer: new JsonlTailer(filePath, this.tailerOptions),
      fileStat,
      rejected: {},
      normalizer: createAgyNormalizerState({ isChildTranscript: true }),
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
      initHolders: 0,
      listeners: new Set(),
      taskProjection: new SessionTaskProjectionStore(),
    };
    return tail;
  }

  private async readChildTranscriptSnapshot(
    childId: string,
    afterSeq = 0,
  ): Promise<UnifiedEvent[] | undefined> {
    const existing = this.childTaskTails.get(childId);
    if (existing) {
      await this.pollChildTaskTail(existing, existing.listeners.size > 0);
      return afterSeq > 0
        ? existing.events.filter((e) => e.seq > afterSeq)
        : existing.events.slice();
    }
    const transcript = await this.resolveTranscript(childId);
    if (!transcript) {
      return undefined;
    }
    const tempTail = this.createAgyChildTaskTail(
      childId,
      transcript.filePath,
      transcript.stat,
    );
    await this.pollChildTaskTail(tempTail, false);
    return afterSeq > 0
      ? tempTail.events.filter((e) => e.seq > afterSeq)
      : tempTail.events.slice();
  }

  private buildChildProjectedTasks(tail: AgyChildTaskTail): SessionTask[] {
    const out: SessionTask[] = [];
    for (const disk of tail.normalizer.diskTasks?.values() ?? []) {
      const canOpenChild =
        disk.kind === "subagent" &&
        Boolean(tail.normalizer.knownSubagentIds?.has(disk.nativeTaskId));
      const canReadLog =
        (disk.kind === "shell" || disk.kind === "timer") &&
        /^task-\d+$/.test(disk.nativeTaskId);
      out.push({
        id: disk.id,
        kind: disk.kind,
        nativeTaskId: disk.nativeTaskId,
        label: disk.label,
        ...(disk.detail ? { detail: disk.detail } : {}),
        ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
        ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
        ...(canOpenChild && disk.childSessionId
          ? { childSessionId: disk.childSessionId }
          : {}),
        state: disk.state === "running" ? "unknown" : disk.state,
        stateEvidence: disk.stateEvidence,
        ...(disk.startedAt ? { startedAt: disk.startedAt } : {}),
        ...(disk.endedAt ? { endedAt: disk.endedAt } : {}),
        ...(disk.durationMs !== undefined
          ? { durationMs: disk.durationMs }
          : {}),
        ...(disk.exitCode !== undefined ? { exitCode: disk.exitCode } : {}),
        capabilities: {
          ...PHASE1_TASK_CAPABILITIES,
          ...(canOpenChild ? { openTranscript: true } : {}),
          ...(canReadLog ? { readOutput: true } : {}),
        },
      });
    }
    return out;
  }

  private async pollChildTaskTail(
    tail: AgyChildTaskTail,
    emitToListeners: boolean,
  ): Promise<void> {
    if (tail.polling) {
      await tail.polling;
      return;
    }
    const run = async () => {
      const transcript = await this.resolveTranscript(
        tail.childId,
        tail.tailer,
      );
      if (!transcript) {
        return;
      }
      const pseudoTail: AgySessionTail = {
        nativeId: tail.childId,
        tailer: tail.tailer,
        fileStat: tail.fileStat,
        rejected: tail.rejected,
        normalizer: tail.normalizer,
        journal: tail.journal,
        events: tail.events,
        lastMtimeMs: tail.lastMtimeMs,
        pendingEmitEvents: false,
      };
      const primaryChildRead = await this.readTranscriptUpdate(
        pseudoTail,
        transcript,
        {
          isChildTranscript: true,
        },
      );
      let update =
        primaryChildRead && !primaryChildRead.rejected
          ? primaryChildRead
          : undefined;
      if (transcript.kind === "full" && (!update || update.incomplete)) {
        const compact = await this.inspectTranscript(
          tail.childId,
          "compact",
          tail.tailer,
        );
        if (
          compact === null ||
          (compact &&
            (compact.stat.size || compact.filePath === tail.tailer.filePath))
        ) {
          if (update?.incomplete) {
            const hadSkips = update.reader.hasSkippedLines;
            update.reader.reset();
            if (update.stable) {
              tail.rejected.full = {
                stat: transcript.stat,
                hadSkippedLines: hadSkips,
              };
            }
          }
          const compactChildRead = compact
            ? await this.readTranscriptUpdate(pseudoTail, compact, {
                isChildTranscript: true,
              })
            : undefined;
          update =
            compactChildRead && !compactChildRead.rejected
              ? compactChildRead
              : undefined;
        } else if (
          !update &&
          tail.events.length &&
          tail.tailer.filePath === transcript.filePath
        ) {
          delete tail.rejected.full;
        }
      }
      if (!update) {
        return;
      }
      const shouldEmit = emitToListeners || tail.listeners.size > 0;
      tail.tailer = update.reader;
      tail.fileStat = update.fileStat;
      tail.normalizer = update.normalizer;
      tail.lastMtimeMs = update.mtimeMs;
      this.recordNormalizerSubagentIds(tail.normalizer);
      if (update.reset && tail.events.length > 0) {
        tail.rejected = {};
        tail.events = [];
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
      for (const ev of update.events) {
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
      tail.journal.reconcile(
        this.id,
        tail.events,
        tail.tailer.hasPartialLine,
        tail.normalizer.finalStep,
        tail.normalizer.contentStep,
      );
      if (update.reset || update.lines.length > 0) {
        const childTasks = this.buildChildProjectedTasks(tail);
        if (
          childTasks.length > 0 ||
          tail.taskProjection.getCached(tail.childId) !== undefined
        ) {
          const { snapshot, changed } = tail.taskProjection.publish(
            tail.childId,
            {
              sessionId: makeSessionId(this.id, tail.childId),
              tasks: childTasks,
              rotateGeneration: Boolean(update.reset),
              emit: false,
            },
          );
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
    const childId = await this.resolveOwnedChildConversationId(
      nativeId,
      taskId,
    );
    if (!childId) {
      return undefined;
    }
    const events = await this.readChildTranscriptSnapshot(childId, afterSeq);
    if (events !== undefined) {
      return events;
    }
    // A freshly launched live subagent may exist before its first transcript bytes flush.
    const bgState = this.managed.hasRuntime(nativeId)
      ? this.backgroundTrackers.get(nativeId)
      : undefined;
    if (
      bgState?.tracker
        .getActiveTasks()
        .some((t) => t.kind === "subagent" && t.id === `sub-${childId}`)
    ) {
      return [];
    }
    return undefined;
  }

  getCachedTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): SessionTaskSnapshot | undefined {
    for (const [childId, tail] of this.childTaskTails) {
      if (
        sanitizeTaskId("sub", childId) === taskId &&
        tail.ownerParentIds.has(nativeId)
      ) {
        const cached = tail.taskProjection.getCached(childId);
        if (cached) {
          return cached;
        }
      }
    }
    return undefined;
  }

  getTaskTurnJournal(
    nativeId: string,
    taskId: string,
  ): TurnJournal | undefined {
    for (const [childId, tail] of this.childTaskTails) {
      if (
        sanitizeTaskId("sub", childId) === taskId &&
        tail.ownerParentIds.has(nativeId)
      ) {
        return tail.journal;
      }
    }
    return undefined;
  }

  async refreshTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): Promise<SessionTaskSnapshot | undefined> {
    const childId = await this.resolveOwnedChildConversationId(
      nativeId,
      taskId,
    );
    if (!childId) {
      return undefined;
    }
    const existing = this.childTaskTails.get(childId);
    if (existing) {
      await this.pollChildTaskTail(existing, true);
      return existing.taskProjection.getCached(childId);
    }
    const transcript = await this.resolveTranscript(childId);
    if (!transcript) {
      return undefined;
    }
    const tempTail = this.createAgyChildTaskTail(
      childId,
      transcript.filePath,
      transcript.stat,
    );
    await this.pollChildTaskTail(tempTail, false);
    return tempTail.taskProjection.getCached(childId);
  }

  async subscribeTaskEvents(
    nativeId: string,
    taskId: string,
    listener: (event: SessionStreamEvent) => void,
  ): Promise<(() => void) | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const childId = await this.resolveOwnedChildConversationId(
      nativeId,
      taskId,
    );
    if (!childId || this.disposed) {
      return undefined;
    }
    let tail = this.childTaskTails.get(childId);
    let created = false;
    if (!tail) {
      const transcript = await this.resolveTranscript(childId);
      if (this.disposed) {
        return undefined;
      }
      tail = this.childTaskTails.get(childId);
      if (!tail) {
        const fallbackPath = path.join(
          this.getAgyHome(),
          "brain",
          childId,
          ".system_generated",
          "logs",
          "transcript_full.jsonl",
        );
        tail = this.createAgyChildTaskTail(
          childId,
          transcript?.filePath ?? fallbackPath,
          transcript?.stat ??
            ({
              dev: 0,
              ino: 0,
              size: 0,
              mtimeMs: 0,
              ctimeMs: 0,
            } as unknown as fs.Stats),
          nativeId,
        );
        this.childTaskTails.set(childId, tail);
        created = true;
      }
    }

    const activeTail = tail;
    activeTail.ownerParentIds.add(nativeId);
    activeTail.initHolders += 1;
    try {
      if (created) {
        await this.pollChildTaskTail(activeTail, false);
      } else if (activeTail.polling) {
        await activeTail.polling;
      }
      if (this.disposed || this.childTaskTails.get(childId) !== activeTail) {
        return undefined;
      }
      activeTail.listeners.add(listener);
      if (!activeTail.pollTimer) {
        activeTail.pollTimer = setInterval(() => {
          if (
            this.disposed ||
            this.childTaskTails.get(childId) !== activeTail
          ) {
            return;
          }
          void this.pollChildTaskTail(activeTail, true);
        }, this.pollIntervalMs);
        activeTail.pollTimer.unref();
      }
    } finally {
      activeTail.initHolders -= 1;
      if (
        this.childTaskTails.get(childId) === activeTail &&
        activeTail.listeners.size === 0 &&
        activeTail.initHolders === 0
      ) {
        if (activeTail.pollTimer) {
          clearInterval(activeTail.pollTimer);
          activeTail.pollTimer = undefined;
        }
        activeTail.taskProjection.clear();
        this.childTaskTails.delete(childId);
      }
    }

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const current = this.childTaskTails.get(childId);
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
        this.childTaskTails.delete(childId);
      }
    };
  }

  private evictChildTaskTailsForDeletedSession(nativeId: string): void {
    for (const [childId, tail] of Array.from(this.childTaskTails.entries())) {
      tail.ownerParentIds.delete(nativeId);
      if (childId === nativeId || tail.ownerParentIds.size === 0) {
        if (tail.pollTimer) {
          clearInterval(tail.pollTimer);
          tail.pollTimer = undefined;
        }
        tail.listeners.clear();
        tail.taskProjection.clear();
        this.childTaskTails.delete(childId);
      }
    }
  }

  private clearChildTaskTails(): void {
    for (const tail of this.childTaskTails.values()) {
      if (tail.pollTimer) {
        clearInterval(tail.pollTimer);
        tail.pollTimer = undefined;
      }
      tail.listeners.clear();
      tail.taskProjection.clear();
    }
    this.childTaskTails.clear();
  }

  async getSession(nativeId: string): Promise<UnifiedSession | undefined> {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    return this.buildSessionSnapshot(nativeId, true);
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

  getPendingInteractions(nativeId: string): PendingInteraction[] {
    return this.managed.getPendingInteractions(nativeId);
  }

  hasPendingInteractions(): boolean {
    return this.managed.hasPendingInteractions();
  }

  async hydrateSessionCwd(nativeId: string): Promise<string | undefined> {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    const hist = await this.readHistoryIndex();
    const fromHist = hist.get(nativeId)?.workspace;
    if (fromHist) {
      return fromHist;
    }
    const createdCwd =
      this.createdSessions.get(nativeId)?.cwd ??
      this.createdCwdBySession.get(nativeId);
    if (createdCwd) {
      return createdCwd;
    }
    const marker = await this.readForkMarker(nativeId);
    if (marker?.cwd) {
      return marker.cwd;
    }
    const acpMap = await this.getAcpListMetadata(true);
    return acpMap.get(nativeId)?.cwd;
  }

  private getForkMarkerPath(nativeId: string): string {
    return path.join(
      this.getAgyHome(),
      "brain",
      nativeId,
      AGY_FORK_MARKER_FILENAME,
    );
  }

  private getConversationDbPath(nativeId: string): string {
    return path.join(this.getAgyHome(), "conversations", `${nativeId}.db`);
  }

  private async hasNonEmptyConversationDb(nativeId: string): Promise<boolean> {
    try {
      const st = await fsPromises.lstat(this.getConversationDbPath(nativeId));
      return st.isFile() && !st.isSymbolicLink() && st.size > 0;
    } catch {
      return false;
    }
  }

  private getPersistedTailRevision(nativeId: string): number | undefined {
    const tail = this.activeTails.get(nativeId);
    if (!tail) {
      return undefined;
    }
    if (tail.fileStat.size === 0 && tail.events.length === 0) {
      return undefined;
    }
    return tail.lastMtimeMs || undefined;
  }

  private async readForkMarker(
    nativeId: string,
  ): Promise<AgyForkMarker | undefined> {
    if (!isSafeNativeId(nativeId)) {
      return undefined;
    }
    const raw = await readSafeBoundedTextFile(
      this.getForkMarkerPath(nativeId),
      FORK_SIDECAR_MAX_BYTES,
    );
    if (!raw) {
      return undefined;
    }
    return parseAgyForkMarker(raw);
  }

  private async writeForkMarker(
    nativeId: string,
    marker: AgyForkMarker,
    exclusive: boolean,
  ): Promise<void> {
    const canonicalAgyHome = await fsPromises.realpath(this.getAgyHome());
    const brainRoot = path.join(canonicalAgyHome, "brain");
    const brainRootIdentity = await assertSafeDescendantDir(
      canonicalAgyHome,
      brainRoot,
      this.platform,
    );
    const sessionBrainDir = path.join(brainRoot, nativeId);
    const sessionBrainIdentity = await assertSafeDescendantDir(
      brainRootIdentity.canonicalDir,
      sessionBrainDir,
      this.platform,
    );
    const targetPath = path.join(sessionBrainDir, AGY_FORK_MARKER_FILENAME);
    await writeSafeAtomicTextFile(targetPath, `${JSON.stringify(marker)}\n`, {
      canonicalRoot: brainRootIdentity.canonicalDir,
      expectedParent: sessionBrainIdentity,
      exclusive,
      platform: this.platform,
    });
  }

  private async hasForkMarkerWithDb(nativeId: string): Promise<boolean> {
    const [marker, hasDb] = await Promise.all([
      this.readForkMarker(nativeId),
      this.hasNonEmptyConversationDb(nativeId),
    ]);
    return Boolean(marker) && hasDb;
  }

  private async isCrossOsHomeCanonical(): Promise<boolean> {
    return isCrossOsStorageHome(this.getAgyHome(), this.platform);
  }

  async forkSession(
    nativeId: string,
    input: DriverForkSessionInput,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Antigravity driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const agyHome = this.getAgyHome();
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    if (!this.createTransportFn && !homeFlags.supported) {
      throw new AgentControlError(
        "unsupported",
        CUSTOM_HOME_WATCH_ONLY_WARNING,
      );
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    await this.assertNotCaseMismatchedMutation(nativeId);

    const verifiedCwd = await verifyAuthorizedDirectoryIdentity(
      input.canonicalCwd,
      input.cwdIdentity,
      { platform: this.platform },
    );
    const cwd = verifiedCwd.canonicalPath;

    const hasHistory =
      (await this.hasDiskTranscript(nativeId)) ||
      (await this.hasNonEmptyConversationDb(nativeId));
    if (!hasHistory) {
      throw new AgentControlError(
        "unsupported",
        "Session has no persisted history on disk yet",
      );
    }

    const sourceSnapshot = await this.buildSessionSnapshot(nativeId, false);
    const forkedTitle = deriveForkTitle(sourceSnapshot?.title, input.title);

    const client = this.createAcpClient(`__fork__:${randomUUID()}`, cwd, {});
    this.forkClients.add(client);

    let forkedNativeId: string | undefined;
    let forkDispatched = false;
    let helperExited = false;
    let closeTimedOut = false;
    try {
      const initRes = await client.initialize();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Antigravity driver has been disposed",
        );
      }
      const sessionCaps = asRecord(
        initRes.agentCapabilities?.sessionCapabilities,
      );
      if (
        !sessionCaps ||
        sessionCaps.fork === undefined ||
        sessionCaps.fork === false
      ) {
        throw new AgentControlError(
          "unsupported",
          "Installed Antigravity CLI does not advertise sessionCapabilities.fork",
        );
      }

      forkDispatched = true;
      let forkRes: Record<string, unknown>;
      try {
        forkRes = await client.forkSession({
          sessionId: nativeId,
          cwd,
          mcpServers: [],
        });
      } catch (error) {
        if (error instanceof AcpRpcError && error.code === -32601) {
          throw new AgentControlError(
            "unsupported",
            "Installed Antigravity CLI does not support session/fork",
          );
        }
        const msg =
          error instanceof Error
            ? error.message
            : "Antigravity session/fork failed";
        throw new AgentControlError("runtime_unavailable", msg, {
          uncertainDispatch: true,
        });
      }

      const rawForkId = asString(forkRes.sessionId);
      if (this.disposed) {
        const validForkId =
          rawForkId && isSafeNativeId(rawForkId) && rawForkId !== nativeId
            ? rawForkId
            : undefined;
        throw new AgentControlError(
          "runtime_unavailable",
          "Antigravity driver has been disposed",
          {
            uncertainDispatch: true,
            ...(validForkId
              ? { sessionId: makeSessionId("antigravity", validForkId) }
              : {}),
          },
        );
      }
      if (!rawForkId || !isSafeNativeId(rawForkId) || rawForkId === nativeId) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Antigravity session/fork returned an invalid session identifier",
        );
      }
      forkedNativeId = rawForkId;

      // Persist fork marker FIRST (before any best-effort config setter or close)
      // so the forked conversation is cleanly tracked across restarts even on errors.
      const marker: AgyForkMarker = {
        forkedFrom: makeSessionId("antigravity", nativeId),
        title: forkedTitle,
        cwd,
        cwdIdentity: serializeCwdIdentity(verifiedCwd),
        safePermissionMode: "default",
        createdAt: new Date().toISOString(),
      };
      try {
        await this.writeForkMarker(forkedNativeId, marker, true);
      } catch (err) {
        throw new AgentControlError(
          "runtime_unavailable",
          `Failed to persist Antigravity fork marker: ${err instanceof Error ? err.message : String(err)}`,
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("antigravity", forkedNativeId),
          },
        );
      }

      // Best-effort immediate safe mode on the ephemeral fork helper; `afterLoad`
      // enforces fail-closed before any prompt regardless.
      const forkConfig = parseAcpLoadConfigState(forkRes, {
        permissionConfigId: "mode",
      });
      if (forkConfig.current?.permissionMode !== "default") {
        try {
          await client.setConfigOption({
            sessionId: forkedNativeId,
            configId: "mode",
            value: "default",
          });
        } catch (err) {
          logger.debug(
            `[antigravity] Best-effort mode=default after session/fork failed for ${forkedNativeId}:`,
            err,
          );
        }
      }

      const exited = await client.closeAndWait(AGY_FORK_CLOSE_TIMEOUT_MS);
      if (exited) {
        helperExited = true;
        this.forkClients.delete(client);
      } else {
        closeTimedOut = true;
        throw new AgentControlError(
          "runtime_unavailable",
          "Antigravity fork helper did not exit cleanly",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("antigravity", forkedNativeId),
          },
        );
      }
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Antigravity driver has been disposed",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("antigravity", forkedNativeId),
          },
        );
      }

      this.pendingConfigOverrides.set(forkedNativeId, {
        permissionMode: "default",
      });
      this.recordCreatedCwd(forkedNativeId, cwd);
      this.acpListCache = undefined;

      const snapshot = await this.buildSessionSnapshot(forkedNativeId, false);
      if (!snapshot) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Unable to load forked Antigravity session snapshot",
          {
            uncertainDispatch: true,
            sessionId: makeSessionId("antigravity", forkedNativeId),
          },
        );
      }
      this.lastEmittedState.delete(forkedNativeId);
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: snapshot.id,
        session: snapshot,
      });
      return snapshot;
    } catch (error) {
      if (!helperExited && this.forkClients.has(client)) {
        // Keep tracked in `forkClients` only when `closeAndWait` timed out on a
        // lingering child so `dispose()` can still reap it; otherwise close now.
        if (!closeTimedOut) {
          this.forkClients.delete(client);
          client.close();
        }
      }
      if (error instanceof AgentControlError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to fork Antigravity session: ${msg}`,
        forkDispatched && forkedNativeId
          ? {
              uncertainDispatch: true,
              sessionId: makeSessionId("antigravity", forkedNativeId),
            }
          : undefined,
      );
    }
  }

  async createSession(
    input: Omit<CreateSessionInput, "agentId" | "clientRequestId">,
  ): Promise<CreateSessionResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Antigravity driver has been disposed",
      );
    }
    const agyHome = this.getAgyHome();
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    if (!this.createTransportFn && !homeFlags.supported) {
      throw new AgentControlError(
        "unsupported",
        CUSTOM_HOME_WATCH_ONLY_WARNING,
      );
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

    let normalizedModel = input.config?.model?.trim() || undefined;
    let normalizedEffort =
      input.config?.effort?.trim().toLowerCase() || undefined;
    if (normalizedModel) {
      const split = splitAgyModelAndEffort(normalizedModel);
      normalizedModel = split.model;
      if (!normalizedEffort && split.effort) {
        normalizedEffort = split.effort;
      }
    }
    if (normalizedEffort && !AGY_VALID_EFFORTS.has(normalizedEffort)) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Antigravity reasoning effort "${input.config?.effort}"`,
      );
    }
    const targetPermission = input.config?.permissionMode?.trim() || "default";
    if (!AGY_VALID_MODES.has(targetPermission)) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Antigravity permission mode "${targetPermission}"`,
      );
    }

    const resolvedConfig: SessionConfig = {
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedEffort ? { effort: normalizedEffort } : {}),
      permissionMode: targetPermission,
    };

    const { nativeId } = await this.managed.createSession(
      input.cwd.trim(),
      text,
      resolvedConfig,
      input.cwdIdentity,
    );
    if (this.watching) {
      this.ensureBrainWatcher();
    }
    let session: UnifiedSession | undefined;
    try {
      session = await this.buildSessionSnapshot(nativeId, false);
    } catch (error) {
      // Prompt write already succeeded (`managed.createSession` resolved), so
      // mark failure as uncertainDispatch so `SessionHub` retains the idempotency
      // key instead of allowing a retry to run turn 1 a second time.
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? error.message
          : "Antigravity session snapshot failed after turn 1 dispatch",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId(this.id, nativeId),
        },
      );
    }
    if (!session) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Antigravity session closed before snapshot could be built",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId(this.id, nativeId),
        },
      );
    }
    return { session };
  }

  async sendMessage(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    const pendingConfigsOnEntry = Array.from(
      this.activeConfigUpdates.get(nativeId) ?? [],
    );
    const agyHome = this.getAgyHome();
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    if (!this.createTransportFn && !homeFlags.supported) {
      throw new AgentControlError(
        "unsupported",
        CUSTOM_HOME_WATCH_ONLY_WARNING,
      );
    }
    if (!this.createTransportFn && !(await this.isCliAvailableCached())) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    await this.assertNotCaseMismatchedMutation(nativeId);

    let session = await this.buildSessionSnapshot(nativeId, true);
    if (!session) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    // If cwd was still missing from disk metadata, perform one fresh ACP
    // `session/list` hydration before giving up with 503.
    if (!session.cwd) {
      await this.getAcpListMetadata(true);
      session = await this.buildSessionSnapshot(nativeId, true);
      if (!session) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
    }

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
      this.configChains.has(nativeId) ||
      (this.activeConfigUpdates.get(nativeId)?.size ?? 0) > 0
    ) {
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
      // If a mid-turn config edit toggled `bypassPermissions` relative to the
      // open idle child's `--dangerously-skip-permissions` flag, restart the
      // idle child now so `managed.sendMessage` spawns with the updated CLI flag
      // and `afterLoad` replays any deferred model/effort/mode changes.
      const pendingBeforeTurn = this.pendingConfigOverrides.get(nativeId);
      if (
        pendingBeforeTurn?.permissionMode !== undefined &&
        this.managed.hasRuntime(nativeId) &&
        !this.managed.hasActiveTurn(nativeId)
      ) {
        const currentRuntimeBypass =
          this.runtimeBypassFlag.get(nativeId) === true;
        const wantsBypass =
          pendingBeforeTurn.permissionMode === AGY_BYPASS_PERMISSION_MODE;
        if (wantsBypass !== currentRuntimeBypass) {
          await this.assertNoManagedBackgroundWorkForRestart(nativeId);
          const prevAcpCurrent = this.acpConfigBySession.get(nativeId)?.current;
          const carryBase: SessionConfig = {
            ...(prevAcpCurrent?.model ? { model: prevAcpCurrent.model } : {}),
            ...(prevAcpCurrent?.effort
              ? { effort: prevAcpCurrent.effort }
              : {}),
          };
          const carried = applySessionSelection(carryBase, pendingBeforeTurn);
          if (carried) {
            this.pendingConfigOverrides.set(nativeId, carried);
          }
          await this.managed.releaseIdleRuntime(
            nativeId,
            "switching Antigravity permission mode",
            { silent: true, preserveFileless: true },
          );
        }
      }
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

  private retainClosingDeleteHelper(
    nativeId: string,
    waitPromise: Promise<void>,
  ): void {
    let set = this.closingDeleteHelpers.get(nativeId);
    if (!set) {
      set = new Set();
      this.closingDeleteHelpers.set(nativeId, set);
    }
    set.add(waitPromise);
    void waitPromise
      .catch(() => undefined)
      .finally(() => {
        const current = this.closingDeleteHelpers.get(nativeId);
        if (!current) {
          return;
        }
        current.delete(waitPromise);
        if (current.size === 0) {
          this.closingDeleteHelpers.delete(nativeId);
        }
      });
  }

  private async inspectAgyExactCasePresence(
    nativeId: string,
    options?: { strict?: boolean },
  ): Promise<{
    hasExact: boolean;
    hasCaseMismatch: boolean;
  }> {
    const agyHome = this.getAgyHome();
    const brainDir = path.join(agyHome, "brain");
    const convDir = path.join(agyHome, "conversations");
    let hasExact = false;
    let hasCaseMismatch = false;

    try {
      const brainMatch = await checkExactCaseEntry(brainDir, nativeId);
      if (brainMatch === "exact") {
        hasExact = true;
      } else if (brainMatch === "case_mismatch") {
        hasCaseMismatch = true;
      }
    } catch (error) {
      if (
        options?.strict &&
        (error as NodeJS.ErrnoException)?.code !== "ENOENT"
      ) {
        throw new AgentControlError(
          "session_busy",
          "Unable to inspect Antigravity brain directory before deletion",
        );
      }
    }

    try {
      const names = await fsPromises.readdir(convDir);
      const exactPrefix = `${nativeId}.`;
      const lowerPrefix = exactPrefix.toLowerCase();
      for (const name of names) {
        if (name.startsWith(exactPrefix)) {
          hasExact = true;
        } else if (name.toLowerCase().startsWith(lowerPrefix)) {
          hasCaseMismatch = true;
        }
      }
    } catch (error) {
      if (
        options?.strict &&
        (error as NodeJS.ErrnoException)?.code !== "ENOENT"
      ) {
        throw new AgentControlError(
          "session_busy",
          "Unable to inspect Antigravity conversations directory before deletion",
        );
      }
    }

    return { hasExact, hasCaseMismatch };
  }

  private async assertNotCaseMismatchedMutation(
    nativeId: string,
  ): Promise<void> {
    if (this.createdSessions.has(nativeId)) {
      return;
    }
    const { hasExact, hasCaseMismatch } =
      await this.inspectAgyExactCasePresence(nativeId);
    if (!hasExact && hasCaseMismatch) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
  }

  private async checkPresenceLockedForDelete(
    nativeId: string,
  ): Promise<"locked" | "unlocked" | "unknown"> {
    const lockPath = path.join(
      this.getAgyHome(),
      "presence",
      `${nativeId}.lock`,
    );

    if (this.probePresenceLockForDeleteOverride) {
      try {
        return await this.probePresenceLockForDeleteOverride(
          lockPath,
          nativeId,
        );
      } catch {
        return "unknown";
      }
    }

    if (this.isPresenceLockedOverride) {
      try {
        return (await this.isPresenceLockedOverride(lockPath, nativeId))
          ? "locked"
          : "unlocked";
      } catch {
        return "unknown";
      }
    }

    let lockExists = false;
    try {
      const st = await fsPromises.lstat(lockPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return "unknown";
      }
      lockExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        lockExists = false;
      } else {
        return "unknown";
      }
    }

    if (!lockExists) {
      return "unlocked";
    }

    if (this.platform !== "win32") {
      if (this.flockAvailableCache === undefined) {
        this.flockAvailableCache = await isCliAvailable(
          "flock",
          this.platform,
        ).catch(() => false);
      }
      if (this.flockAvailableCache) {
        const res = await this.execFileFn(
          "flock",
          ["-n", lockPath, "true"],
          LOCK_PROBE_TIMEOUT_MS,
        );
        if (res.code === 0) {
          return "unlocked";
        }
        if (res.code === 1) {
          return "locked";
        }
        return "unknown";
      }
    }

    const homeFlags = resolveAgyHomeCliFlags(
      this.getAgyHome(),
      this.getHomeDir(),
    );
    if (homeFlags.isDefault && (await this.isCliAvailableCached())) {
      const res = await this.execFileFn(
        this.agyCommand,
        ["conversations", "list", "--limit", "0"],
        CONVERSATIONS_LIST_TIMEOUT_MS,
      );
      if (res.code !== 0) {
        return "unknown";
      }
      const parsed = parseAgyConversationsListActiveIds(res.stdout);
      if (parsed.active.has(nativeId)) {
        return "locked";
      }
      if (!parsed.complete) {
        return "unknown";
      }
      return "unlocked";
    }

    return "unknown";
  }

  private runAgyCleanCommand(
    nativeId: string,
    timeoutMs: number,
  ): Promise<{
    code: number | null;
    timedOut: boolean;
    stderr: string;
    waitForExit?: () => Promise<void>;
  }> {
    if (this.runDeleteCommandOverride) {
      return this.runDeleteCommandOverride(nativeId, timeoutMs);
    }
    return new Promise((resolve) => {
      const spawnSpec = buildCliSpawnSpec(
        this.agyCommand,
        ["conversations", "clean", "--yes", nativeId],
        { cwd: os.homedir(), platform: this.platform },
      );
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(spawnSpec.windowsVerbatimArguments
          ? { windowsVerbatimArguments: true }
          : {}),
      });

      let stderr = "";
      let exited = false;
      let settled = false;
      let exitResolve: (() => void) | undefined;
      const exitPromise = new Promise<void>((res) => {
        exitResolve = res;
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (stderr.length < 16_384) {
          stderr += String(chunk);
        }
      });

      const finishExit = (code: number | null) => {
        if (!exited) {
          exited = true;
          exitResolve?.();
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ code, timedOut: false, stderr });
        }
      };

      child.once("error", (err) => {
        stderr = stderr || err.message;
        finishExit(-1);
      });
      child.once("close", (code) => {
        finishExit(code);
      });

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        terminateChildProcess(child, {
          platform: this.platform,
          usesWindowsCmdWrapper: spawnSpec.usesWindowsCmdWrapper,
        });
        const waitGrace = Promise.race([
          exitPromise.then(() => true),
          new Promise<boolean>((r) => {
            const g = setTimeout(() => r(false), AGY_CLEAN_KILL_GRACE_MS);
            g.unref();
          }),
        ]);
        void waitGrace.then((didExit) => {
          resolve({
            code: null,
            timedOut: true,
            stderr,
            ...(didExit ? {} : { waitForExit: () => exitPromise }),
          });
        });
      }, timeoutMs);
      timer.unref();
    });
  }

  private async removeSafeDescendantTree(
    canonicalRoot: string,
    targetDir: string,
  ): Promise<void> {
    try {
      await fsPromises.lstat(targetDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    await assertSafeDescendantDir(canonicalRoot, targetDir, this.platform);
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(targetDir, { withFileTypes: true });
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
          "Refusing to delete symlink inside Antigravity session directory",
        );
      }
      if (lst.isDirectory()) {
        await this.removeSafeDescendantTree(canonicalRoot, childPath);
      } else if (lst.isFile()) {
        try {
          await fsPromises.unlink(childPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw error;
          }
        }
      } else {
        throw new AgentControlError(
          "unsupported",
          "Refusing to delete special file inside Antigravity session directory",
        );
      }
    }
    try {
      await fsPromises.rmdir(targetDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }
  }

  private async hasAgyConversationFiles(
    canonicalAgyHome: string,
    nativeId: string,
  ): Promise<"present" | "absent" | "inconclusive"> {
    const convDir = path.join(canonicalAgyHome, "conversations");
    const exactPrefix = `${nativeId}.`;
    try {
      const convEntries = await fsPromises.readdir(convDir);
      return convEntries.some((name) => name.startsWith(exactPrefix))
        ? "present"
        : "absent";
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT"
        ? "absent"
        : "inconclusive";
    }
  }

  private async removeOrphanBrainOnlySession(
    canonicalAgyHome: string,
    nativeId: string,
  ): Promise<boolean> {
    if (
      (await this.hasAgyConversationFiles(canonicalAgyHome, nativeId)) !==
      "absent"
    ) {
      return false;
    }
    const brainDir = path.join(canonicalAgyHome, "brain", nativeId);
    let brainStat: fs.Stats;
    try {
      brainStat = await fsPromises.lstat(brainDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw error;
    }
    if (brainStat.isSymbolicLink() || !brainStat.isDirectory()) {
      return false;
    }
    await this.removeSafeDescendantTree(canonicalAgyHome, brainDir);

    // Best-effort cleanup of optional orphan annotation file when regular & safe.
    const annotationsDir = path.join(canonicalAgyHome, "annotations");
    const annotationFile = path.join(annotationsDir, `${nativeId}.pbtxt`);
    try {
      await assertSafeDescendantDir(
        canonicalAgyHome,
        annotationsDir,
        this.platform,
      );
      const st = await fsPromises.lstat(annotationFile);
      if (st.isFile() && !st.isSymbolicLink()) {
        await fsPromises.unlink(annotationFile);
      }
    } catch {
      // Ignore absent or inaccessible optional annotation file.
    }
    return true;
  }

  private async reconcileAgyDeleteArtifacts(
    canonicalAgyHome: string,
    nativeId: string,
    options?: { allowCleanup?: boolean },
  ): Promise<"absent" | "present" | "inconclusive"> {
    // 1. First verify `conversations/<id>.*` is completely absent via error-propagating readdir.
    //    `ENOENT` on `conversations/` itself confirms absence (brain-only sessions).
    const convPresence = await this.hasAgyConversationFiles(
      canonicalAgyHome,
      nativeId,
    );
    if (convPresence !== "absent") {
      // Preserve `brain/<id>/.podium-fork.json` untouched while conversation files survive!
      return convPresence;
    }

    // 2. Only after `conversations/<id>.*` is confirmed absent — and only when
    //    the caller has verified a fresh `unlocked` presence-lock result — clean up
    //    a leftover `brain/<id>/` directory if it contains ONLY Podium's `.podium-fork.json`.
    const brainDir = path.join(canonicalAgyHome, "brain");
    const sessionBrainDir = path.join(brainDir, nativeId);
    let brainStat: fs.Stats | undefined;
    try {
      brainStat = await fsPromises.lstat(sessionBrainDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return "absent";
      }
      return "inconclusive";
    }

    if (brainStat.isSymbolicLink()) {
      return "inconclusive";
    }
    if (brainStat.isDirectory() && options?.allowCleanup === true) {
      try {
        await assertSafeDescendantDir(
          canonicalAgyHome,
          sessionBrainDir,
          this.platform,
        );
        const entries = await fsPromises.readdir(sessionBrainDir);
        if (entries.length === 1 && entries[0] === AGY_FORK_MARKER_FILENAME) {
          const markerPath = path.join(
            sessionBrainDir,
            AGY_FORK_MARKER_FILENAME,
          );
          const markerStat = await fsPromises.lstat(markerPath);
          if (markerStat.isFile() && !markerStat.isSymbolicLink()) {
            await fsPromises.unlink(markerPath);
            await fsPromises.rmdir(sessionBrainDir);
          }
        }
      } catch {
        // Fall through to authoritative absence verification below.
      }
    }

    // 3. Verify `brain/<id>` is absent.
    try {
      await fsPromises.lstat(sessionBrainDir);
      return "present";
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return "absent";
      }
      return "inconclusive";
    }
  }

  private finalizeDeletedAgySession(nativeId: string): void {
    this.deleteGeneration.set(
      nativeId,
      (this.deleteGeneration.get(nativeId) ?? 0) + 1,
    );
    this.activeTails.delete(nativeId);
    this.transcriptInspectErrors.delete(nativeId);
    this.pendingTails.delete(nativeId);
    this.taskProjection.delete(nativeId);
    this.clearSessionActivityEmitTimer(nativeId);
    this.lastEmittedActivityBySession.delete(nativeId);
    this.subagentDescriptorCache.delete(nativeId);
    this.observedTranscriptSubagentIds.delete(nativeId);
    this.cancelledShellTasksBySession.delete(nativeId);
    this.viewedNativeIds.delete(nativeId);
    this.lastEmittedState.delete(nativeId);
    this.lockProbeCache.delete(nativeId);
    this.createdSessions.delete(nativeId);
    this.stagedCreatedSessions.delete(nativeId);
    this.createdCwdBySession.delete(nativeId);
    this.sessionBypassEnabled.delete(nativeId);
    this.runtimeBypassFlag.delete(nativeId);
    this.pendingConfigOverrides.delete(nativeId);
    this.pendingDispatchConsume.delete(nativeId);
    this.confirmedLivePermission.delete(nativeId);
    this.unconfirmedReplayConfig.delete(nativeId);
    this.acpConfigBySession.delete(nativeId);
    this.lastErrorBySession.delete(nativeId);
    this.idleConfigs.forget(nativeId);
    void this.clearSavedSessionConfig(nativeId);
    this.clearBackgroundRuntimeTracker(nativeId);
    this.evictChildTaskTailsForDeletedSession(nativeId);
    this.acpListCache = undefined;
  }

  async deleteSession(
    nativeId: string,
    options?: DeleteSessionOptions,
  ): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Antigravity driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isIsolatedSubagentConversation(nativeId)) {
      throw new AgentControlError(
        "unsupported",
        "Subagent sessions are read-only",
      );
    }
    const agyHome = this.getAgyHome();
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    if (!homeFlags.isDefault) {
      throw new AgentControlError(
        "unsupported",
        "Antigravity session deletion is only supported for the default Antigravity home directory",
      );
    }
    if (
      !this.runDeleteCommandOverride &&
      !(await this.isCliAvailableCached())
    ) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    if ((this.closingDeleteHelpers.get(nativeId)?.size ?? 0) > 0) {
      throw new AgentControlError(
        "session_busy",
        "Previous Antigravity delete helper is still shutting down; try again shortly",
      );
    }
    if (this.managed.hasClosingRuntime(nativeId)) {
      throw new AgentControlError(
        "session_busy",
        "Previous session process is still closing; wait a moment before delete",
      );
    }
    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.managed.hasForegroundTurn(nativeId) ||
      this.managed.getPendingInteractions(nativeId).some((p) => !p.origin)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot delete a session while a turn or pending request is active",
      );
    }
    if (
      this.configChains.has(nativeId) ||
      (this.activeConfigUpdates.get(nativeId)?.size ?? 0) > 0
    ) {
      throw new AgentControlError(
        "session_busy",
        "Another operation is currently in progress on this session",
      );
    }

    let canonicalAgyHome: string;
    try {
      canonicalAgyHome = await fsPromises.realpath(agyHome);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.createdSessions.has(nativeId)) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted history on disk yet",
          );
        }
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Antigravity home directory before deletion",
      );
    }

    const { hasExact, hasCaseMismatch } =
      await this.inspectAgyExactCasePresence(nativeId, { strict: true });
    if (!hasExact) {
      if (!hasCaseMismatch && this.createdSessions.has(nativeId)) {
        throw new AgentControlError(
          "unsupported",
          "Session has no persisted history on disk yet",
        );
      }
      throw new AgentControlError("session_not_found", "Session not found");
    }

    const lockBefore = await this.checkPresenceLockedForDelete(nativeId);
    if (lockBefore !== "unlocked") {
      if (lockBefore === "locked") {
        this.managed.retireIdleForExternalLock(nativeId);
        this.clearElevatedPendingOnExternalLock(nativeId);
        this.emitSessionUpdateSafely("deleteSession", nativeId);
      }
      throw new AgentControlError(
        "session_busy",
        lockBefore === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify Antigravity session lock before deletion",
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
        this.managed.hasForegroundTurn(nativeId) ||
        this.managed.getPendingInteractions(nativeId).some((p) => !p.origin)
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn or pending request is active",
        );
      }
      const transcriptState = await this.inspectDiskTranscriptState(nativeId);
      const hasDisk = transcriptState !== "absent";
      let polled =
        transcriptState === "present"
          ? await this.pollSessionTail(nativeId, false).catch(() => false)
          : transcriptState === "absent";
      if (!polled && transcriptState === "present") {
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
        this.managed.hasForegroundTurn(nativeId) ||
        this.managed.getPendingInteractions(nativeId).some((p) => !p.origin)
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
        ((hasDisk && !polled) || baselineUnverified) &&
        !options?.confirmBackgroundStop
      ) {
        throw new AgentControlError(
          "background_tasks_running",
          "Unable to verify Antigravity background task state; confirm deletion to stop the managed runtime and remove the session",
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
      this.managed.hasForegroundTurn(nativeId) ||
      this.managed.getPendingInteractions(nativeId).some((p) => !p.origin)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot delete a session while a turn or pending request is active",
        postOpts,
      );
    }

    const lockAfter = await this.checkPresenceLockedForDelete(nativeId);
    if (lockAfter !== "unlocked") {
      if (lockAfter === "locked") {
        this.clearElevatedPendingOnExternalLock(nativeId);
        this.emitSessionUpdateSafely("deleteSession", nativeId);
      }
      throw new AgentControlError(
        "session_busy",
        lockAfter === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify Antigravity session lock before deletion",
        postOpts,
      );
    }

    const cleanRes = await this.runAgyCleanCommand(
      nativeId,
      this.deleteTimeoutMs,
    );

    if (cleanRes.timedOut) {
      if (cleanRes.waitForExit) {
        this.retainClosingDeleteHelper(nativeId, cleanRes.waitForExit());
        throw new AgentControlError(
          "endpoint_outcome_unknown",
          "Antigravity delete timed out and the helper process is still running. Refresh to check whether the session was deleted.",
          postOpts,
        );
      }
      const timeoutLock = await this.checkPresenceLockedForDelete(nativeId);
      if (timeoutLock === "locked") {
        this.clearElevatedPendingOnExternalLock(nativeId);
        this.emitSessionUpdateSafely("deleteSession", nativeId);
      }
      if (timeoutLock === "unlocked") {
        const outcome = await this.reconcileAgyDeleteArtifacts(
          canonicalAgyHome,
          nativeId,
          { allowCleanup: true },
        );
        if (outcome === "absent") {
          this.finalizeDeletedAgySession(nativeId);
          return;
        }
      }
      throw new AgentControlError(
        "endpoint_outcome_unknown",
        "Antigravity delete timed out before confirmation. Refresh to check whether the session was deleted.",
        postOpts,
      );
    }

    const postCleanLock = await this.checkPresenceLockedForDelete(nativeId);
    if (postCleanLock !== "unlocked") {
      if (postCleanLock === "locked") {
        this.clearElevatedPendingOnExternalLock(nativeId);
        this.emitSessionUpdateSafely("deleteSession", nativeId);
      }
      throw new AgentControlError(
        "session_busy",
        postCleanLock === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify Antigravity session lock after delete attempt",
        postOpts,
      );
    }

    const convPresence = await this.hasAgyConversationFiles(
      canonicalAgyHome,
      nativeId,
    );
    if (cleanRes.code === 0 && convPresence === "absent") {
      // `agy conversations clean` removes `conversations/<id>.db`, `annotations/<id>.pbtxt`,
      // and `presence/<id>.lock`, but intentionally leaves `brain/<id>/` (transcripts,
      // scratch, artifacts, `.podium-fork.json`) on disk. Once `agy` succeeds, the
      // session is still unlocked, and `conversations/<id>.*` is confirmed absent,
      // safely remove `brain/<id>/` so the session is actually gone from Podium and disk.
      try {
        await this.removeOrphanBrainOnlySession(canonicalAgyHome, nativeId);
      } catch (err) {
        if (err instanceof AgentControlError) {
          throw new AgentControlError(err.code, err.message, postOpts);
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw new AgentControlError(
          "runtime_unavailable",
          `Antigravity conversation deleted, but removing session files under brain/ failed: ${detail}`,
          postOpts,
        );
      }
    }

    const outcome = await this.reconcileAgyDeleteArtifacts(
      canonicalAgyHome,
      nativeId,
      { allowCleanup: cleanRes.code === 0 },
    );
    if (cleanRes.code === 0 && outcome === "absent") {
      this.finalizeDeletedAgySession(nativeId);
      return;
    }

    const detail = cleanRes.stderr.trim();
    if (cleanRes.code !== 0) {
      if (/not found|does not exist/i.test(detail)) {
        if (outcome === "absent") {
          this.finalizeDeletedAgySession(nativeId);
          throw new AgentControlError(
            "session_not_found",
            "Session not found",
            postOpts,
          );
        }
        // Historical brain-only Antigravity sessions have no `conversations/<id>.*`
        // entry, so `agy conversations clean` reports "not found" while leaving
        // `brain/<id>/` intact. Once unlocked and confirmed absent from
        // `conversations/`, safely remove the orphaned `brain/<id>/` directory.
        if (outcome === "present") {
          const orphanLock = await this.checkPresenceLockedForDelete(nativeId);
          if (orphanLock !== "unlocked") {
            if (orphanLock === "locked") {
              this.clearElevatedPendingOnExternalLock(nativeId);
              this.emitSessionUpdateSafely("deleteSession", nativeId);
            }
            throw new AgentControlError(
              "session_busy",
              orphanLock === "locked"
                ? BUSY_LOCK_REASON
                : "Unable to verify Antigravity session lock after delete attempt",
              postOpts,
            );
          }
          let removed = false;
          try {
            removed = await this.removeOrphanBrainOnlySession(
              canonicalAgyHome,
              nativeId,
            );
          } catch (err) {
            if (err instanceof AgentControlError) {
              throw new AgentControlError(err.code, err.message, postOpts);
            }
            const errDetail = err instanceof Error ? err.message : String(err);
            throw new AgentControlError(
              "runtime_unavailable",
              `Failed to remove orphaned Antigravity session files under brain/: ${errDetail}`,
              postOpts,
            );
          }
          if (removed) {
            const afterOrphanCleanup = await this.reconcileAgyDeleteArtifacts(
              canonicalAgyHome,
              nativeId,
            );
            if (afterOrphanCleanup === "absent") {
              this.finalizeDeletedAgySession(nativeId);
              return;
            }
          }
        }
      }
      throw new AgentControlError(
        "runtime_unavailable",
        detail
          ? `Antigravity delete failed: ${detail}`
          : `Antigravity delete exited with code ${String(cleanRes.code)}`,
        postOpts,
      );
    }

    // Exit 0, unlocked, yet session artifacts remain on disk -> surface explicit reason.
    throw new AgentControlError(
      "runtime_unavailable",
      convPresence === "present"
        ? "Antigravity delete exited 0, but conversation files still remain on disk"
        : "Antigravity delete completed, but session files under brain/ could not be fully removed",
      postOpts,
    );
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
    this.ensureBrainWatcher();

    void this.triggerRescan().catch((err) => {
      logger.debug("AgyDriver rescan error:", err);
    });
    this.pollTimer = setInterval(() => {
      void this.triggerRescan().catch((err) => {
        logger.debug("AgyDriver rescan error:", err);
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  private ensureBrainWatcher(): void {
    if (!this.watching || this.dirWatcher) {
      return;
    }
    const brainDir = path.join(this.getAgyHome(), "brain");
    try {
      if (fs.existsSync(brainDir)) {
        this.dirWatcher = fs.watch(brainDir, () => {
          void this.triggerRescan().catch((err) => {
            logger.debug("AgyDriver rescan error:", err);
          });
        });
        this.dirWatcher.on("error", (err) => {
          logger.debug("AgyDriver directory watcher error:", err);
          this.dirWatcher = undefined;
        });
      }
    } catch (err) {
      logger.debug("AgyDriver failed to watch brain dir:", err);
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
        this.subagentDescriptorCache.delete(nativeId);
        this.cancelledShellTasksBySession.delete(nativeId);
      }
    }
    for (const timer of this.activityEmitTimers.values()) {
      clearTimeout(timer);
    }
    this.activityEmitTimers.clear();
    this.lastEmittedActivityBySession.clear();
    this.activeTails.clear();
    this.clearChildTaskTails();
    this.lastEmittedState.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const client of Array.from(this.forkClients)) {
      client.close();
    }
    this.forkClients.clear();
    this.managed.dispose();
    this.pendingConfigOverrides.clear();
    this.pendingDispatchConsume.clear();
    this.confirmedLivePermission.clear();
    this.unconfirmedReplayConfig.clear();
    this.idleConfigs.clear();
    this.acpConfigBySession.clear();
    this.sessionBypassEnabled.clear();
    this.runtimeBypassFlag.clear();
    this.stagedCreatedSessions.clear();
    this.createdSessions.clear();
    this.createdCwdBySession.clear();
    this.lastErrorBySession.clear();
    this.pendingTails.clear();
    for (const id of Array.from(this.backgroundTrackers.keys())) {
      this.clearBackgroundRuntimeTracker(id);
    }
    this.taskProjection.clear();
    this.subagentDescriptorCache.clear();
    this.cancelledShellTasksBySession.clear();
    this.latestAcpCatalog = undefined;
    this.cliModelsCache = undefined;
    this.cliModelsInFlight = undefined;
    this.summaryDbCache = undefined;
    this.summaryDbFailed = undefined;
    this.loggedSnapshotErrors.clear();
    this.transcriptInspectErrors.clear();
    this.stopWatching();
  }

  async waitForIdlePersistence(): Promise<void> {
    while (this.activeConfigUpdates.size > 0) {
      const pending: Promise<unknown>[] = [];
      for (const updates of this.activeConfigUpdates.values()) {
        pending.push(...updates);
      }
      if (pending.length === 0) {
        break;
      }
      await Promise.allSettled(pending);
    }
    await this.sessionConfigStore?.waitForIdle();
  }

  private async getSavedSessionConfig(
    nativeId: string,
  ): Promise<SessionConfig | undefined> {
    if (!this.sessionConfigStore || !isSafeNativeId(nativeId)) {
      return undefined;
    }
    const raw = await this.sessionConfigStore.get(
      makeSessionId(this.id, nativeId),
    );
    if (!raw) {
      return undefined;
    }
    const sanitized: SessionConfig = {
      ...(raw.model ? { model: raw.model } : {}),
      ...(raw.effort && AGY_VALID_EFFORTS.has(raw.effort)
        ? { effort: raw.effort }
        : {}),
      ...(raw.permissionMode && AGY_VALID_MODES.has(raw.permissionMode)
        ? { permissionMode: raw.permissionMode }
        : {}),
    };
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  private async saveSessionConfig(
    nativeId: string,
    patch: SessionConfig,
    options?: { clearEffort?: boolean },
  ): Promise<void> {
    if (!this.sessionConfigStore || !isSafeNativeId(nativeId)) {
      return;
    }
    const sanitized: SessionConfig = {
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.effort && AGY_VALID_EFFORTS.has(patch.effort)
        ? { effort: patch.effort }
        : {}),
      ...(patch.permissionMode && AGY_VALID_MODES.has(patch.permissionMode)
        ? { permissionMode: patch.permissionMode }
        : {}),
    };
    if (Object.keys(sanitized).length === 0 && !options?.clearEffort) {
      return;
    }
    await this.sessionConfigStore.set(
      makeSessionId(this.id, nativeId),
      sanitized,
      options,
    );
  }

  private async clearSavedSessionConfig(
    nativeId: string,
    fields?: Partial<Record<keyof SessionConfig, boolean>>,
    options?: { onlyIfPermissionMode?: string },
  ): Promise<void> {
    if (!this.sessionConfigStore || !isSafeNativeId(nativeId)) {
      return;
    }
    await this.sessionConfigStore.clear(
      makeSessionId(this.id, nativeId),
      fields,
      options,
    );
  }

  private recordCreatedCwd(nativeId: string, cwd: string): void {
    if (this.createdCwdBySession.has(nativeId)) {
      this.createdCwdBySession.delete(nativeId);
    }
    this.createdCwdBySession.set(nativeId, cwd);
    while (this.createdCwdBySession.size > 100) {
      const oldestKey = this.createdCwdBySession.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.createdCwdBySession.delete(oldestKey);
    }
  }

  private applyParsedAgyConfigState(
    nativeId: string,
    parsed: ParsedAcpSessionConfigState,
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
      this.recordSharedCatalog(parsed);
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

  private applyAgyConfigUpdate(
    nativeId: string,
    update: Record<string, unknown>,
    emitUpdate: boolean,
  ): void {
    if (Array.isArray(update.configOptions)) {
      const parsed = parseAcpConfigOptionsList(update.configOptions, {
        permissionConfigId: "mode",
      });
      if (this.applyParsedAgyConfigState(nativeId, parsed)) {
        if (emitUpdate) {
          this.emitSessionUpdateSafely("configUpdate", nativeId);
        }
      }
      return;
    }
    const currentModeId = asString(update.currentModeId);
    if (currentModeId) {
      const existing = this.acpConfigBySession.get(nativeId);
      const nextState: ParsedAcpSessionConfigState = existing
        ? {
            ...existing,
            current: {
              ...existing.current,
              permissionMode: currentModeId,
            },
          }
        : {
            models: this.latestAcpCatalog?.models.slice() ?? [],
            efforts: this.latestAcpCatalog?.efforts.slice() ?? [],
            permissionModes:
              this.latestAcpCatalog?.permissionModes.slice() ?? [],
            current: { permissionMode: currentModeId },
            configIds: { permissionMode: "mode" },
          };
      this.acpConfigBySession.set(nativeId, nextState);
      if (emitUpdate) {
        this.emitSessionUpdateSafely("configUpdate", nativeId);
      }
    }
  }

  private async inspectDiskTranscriptState(
    nativeId: string,
  ): Promise<"present" | "absent" | "unreadable"> {
    const [full, compact] = await Promise.all([
      this.inspectTranscript(nativeId, "full"),
      this.inspectTranscript(nativeId, "compact"),
    ]);
    if ((full && full.stat.size > 0) || (compact && compact.stat.size > 0)) {
      return "present";
    }
    if (full === null || compact === null) {
      return "unreadable";
    }
    return "absent";
  }

  private async hasDiskTranscript(nativeId: string): Promise<boolean> {
    return Boolean((await this.resolveTranscript(nativeId))?.stat.size);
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
    const hasDisk =
      (await this.hasDiskTranscript(nativeId)) ||
      (await this.hasForkMarkerWithDb(nativeId));
    if (this.disposed || this.managed.hasRuntime(nativeId)) {
      return;
    }
    this.stagedCreatedSessions.delete(nativeId);
    if (!hasDisk) {
      const wasCreated = this.createdSessions.delete(nativeId);
      this.createdCwdBySession.delete(nativeId);
      this.sessionBypassEnabled.delete(nativeId);
      if (wasCreated) {
        void this.clearSavedSessionConfig(nativeId);
      }
      this.activeTails.delete(nativeId);
      this.transcriptInspectErrors.delete(nativeId);
      this.lastErrorBySession.delete(nativeId);
      this.lastEmittedState.delete(nativeId);
      if (wasCreated && !silent) {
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
    if (this.lastEmittedState.has(nativeId)) {
      // Force the post-close update to emit while retaining awareness that the
      // session was previously emitted so a late subagent reclassification can
      // still retract it with `session_removed`.
      this.lastEmittedState.set(nativeId, "");
    }
    if (!silent) {
      await this.emitSessionUpdate(nativeId);
    }
  }

  private recordSharedCatalog(parsed: ParsedAcpSessionConfigState): void {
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
    if (await this.hasDiskTranscript(nativeId)) {
      return;
    }
    const existing = await this.readForkMarker(nativeId);
    if (!existing || existing.explicitPermissionMode === mode) {
      return;
    }
    if (
      options?.downgradesOnly &&
      !isAgyPermissionDowngrade(
        mode,
        existing.explicitPermissionMode,
        existing.safePermissionMode,
      )
    ) {
      return;
    }
    try {
      await this.writeForkMarker(
        nativeId,
        {
          ...existing,
          explicitPermissionMode: mode,
        },
        false,
      );
    } catch (err) {
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to persist Antigravity fork permissionMode: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async fetchAgyCliModels(): Promise<SessionConfigOption[]> {
    const now = Date.now();
    if (
      this.cliModelsCache &&
      now - this.cliModelsCache.fetchedAt < ACP_LIST_CACHE_MS
    ) {
      return this.cliModelsCache.models;
    }
    if (now - this.cliModelsFailedAt < CLI_MODELS_FAILURE_BACKOFF_MS) {
      return this.cliModelsCache?.models ?? [];
    }
    if (this.cliModelsInFlight) {
      return this.cliModelsInFlight;
    }

    const task = (async (): Promise<SessionConfigOption[]> => {
      if (this.createTransportFn || this.disposed) {
        return [];
      }
      const homeFlags = resolveAgyHomeCliFlags(
        this.getAgyHome(),
        this.getHomeDir(),
      );
      if (!homeFlags.supported) {
        return [];
      }
      const spec = buildCliSpawnSpec(
        this.agyCommand,
        ["models", ...homeFlags.extraArgs],
        {
          cwd: os.tmpdir(),
          platform: this.platform,
        },
      );
      return new Promise<SessionConfigOption[]>((resolve) => {
        let settled = false;
        let stdout = "";
        let killTimer: NodeJS.Timeout | undefined;
        const finish = (models: SessionConfigOption[]) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          resolve(models);
        };
        const child = spawn(spec.command, spec.args, {
          cwd: spec.cwd,
          env: spec.env,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
          ...(spec.windowsVerbatimArguments
            ? { windowsVerbatimArguments: true }
            : {}),
        });
        const timer = setTimeout(() => {
          killTimer = terminateChildProcess(child, {
            platform: this.platform,
            usesWindowsCmdWrapper: spec.usesWindowsCmdWrapper,
            graceMs: 0,
          });
          this.cliModelsFailedAt = Date.now();
          logger.debug("`agy models` timed out");
          finish(this.cliModelsCache?.models ?? []);
        }, CONVERSATIONS_LIST_TIMEOUT_MS);
        timer.unref();
        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdout.length < 2 * 1024 * 1024) {
            stdout += chunk.toString("utf8");
          }
        });
        child.on("error", (err) => {
          this.cliModelsFailedAt = Date.now();
          logger.debug("`agy models` failed:", err);
          finish(this.cliModelsCache?.models ?? []);
        });
        child.on("close", (code) => {
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          if (code !== 0) {
            this.cliModelsFailedAt = Date.now();
            logger.debug(`\`agy models\` exited with code ${code}`);
            finish(this.cliModelsCache?.models ?? []);
            return;
          }
          const parsed = parseAgyModelsCliOutput(stdout);
          if (!this.disposed) {
            this.cliModelsCache = {
              fetchedAt: Date.now(),
              models: parsed.models,
            };
          }
          finish(parsed.models);
        });
      });
    })().finally(() => {
      if (this.cliModelsInFlight === task) {
        this.cliModelsInFlight = undefined;
      }
    });

    this.cliModelsInFlight = task;
    return task;
  }

  private async applyAgyAcpConfigPatch(
    nativeId: string,
    client: AcpClient,
    patch: UpdateSessionConfigInput,
    appliedOut: SessionConfig = {},
    failureState?: { failedField?: keyof SessionConfig },
  ): Promise<SessionConfig> {
    const applyOne = async (configId: string, value: string) => {
      // Apply `res.configOptions` synchronously inside `onResult` (wire receive order)
      // so a trailing `session/update` notification in the same stdout chunk is never
      // overwritten after `await` resumes.
      await client.setConfigOption({
        sessionId: nativeId,
        configId,
        value,
        onResult: (res) => {
          if (Array.isArray(res.configOptions)) {
            const parsed = parseAcpConfigOptionsList(res.configOptions, {
              permissionConfigId: "mode",
            });
            this.applyParsedAgyConfigState(nativeId, parsed);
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
          `Antigravity failed to confirm model "${patch.model}" (effective: ${effectiveModel})`,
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
      await applyOne("thought_level", patch.effort);
      const effectiveEffort =
        this.acpConfigBySession.get(nativeId)?.current?.effort;
      if (effectiveEffort !== undefined && effectiveEffort !== patch.effort) {
        throw new AgentControlError(
          "unsupported",
          `Antigravity failed to confirm reasoning effort "${patch.effort}" (effective: ${effectiveEffort})`,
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
      await applyOne("mode", patch.permissionMode);
      const effectivePerm =
        this.acpConfigBySession.get(nativeId)?.current?.permissionMode;
      if (effectivePerm !== patch.permissionMode) {
        throw new AgentControlError(
          "unsupported",
          `Antigravity failed to confirm permission mode "${patch.permissionMode}" (effective: ${effectivePerm ?? "unknown"})`,
        );
      }
      appliedOut.permissionMode = patch.permissionMode;
      if (failureState) {
        failureState.failedField = undefined;
      }
    }
    return appliedOut;
  }

  async getConfigOptions(nativeId?: string): Promise<SessionConfigOptions> {
    const agyHome = this.getAgyHome();
    const crossOs = await this.isCrossOsHomeCanonical();
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    const cliAvailable =
      Boolean(this.createTransportFn) || (await this.isCliAvailableCached());
    let session: UnifiedSession | undefined;
    if (nativeId) {
      session = await this.buildSessionSnapshot(nativeId, true);
    }

    const sessionCatalog = nativeId
      ? this.acpConfigBySession.get(nativeId)
      : undefined;
    const sharedCatalog = this.latestAcpCatalog;

    let models: SessionConfigOption[] = [];
    if (sessionCatalog && sessionCatalog.models.length > 0) {
      models = sessionCatalog.models.slice();
    } else if (sharedCatalog && sharedCatalog.models.length > 0) {
      models = sharedCatalog.models.slice();
    } else if (
      cliAvailable &&
      !crossOs &&
      (homeFlags.supported || this.createTransportFn)
    ) {
      models = (await this.fetchAgyCliModels()).slice();
    }

    // If ACP provided base models without per-model `supportedEfforts`, enrich from `agy models`.
    if (
      models.length > 0 &&
      models.every((m) => m.supportedEfforts === undefined) &&
      cliAvailable &&
      !crossOs &&
      homeFlags.supported &&
      !this.createTransportFn
    ) {
      const cliModels = await this.fetchAgyCliModels();
      if (cliModels.length > 0) {
        const byVal = new Map(cliModels.map((m) => [m.value, m]));
        models = models.map((m) => {
          const extra = byVal.get(m.value);
          return extra?.supportedEfforts !== undefined
            ? { ...m, supportedEfforts: extra.supportedEfforts }
            : m;
        });
      }
    }

    // Never leak another session's `current` config into a different session
    // or into agent-level discovery (`nativeId === undefined`).
    const current = nativeId
      ? applySessionSelection(sessionCatalog?.current, session?.config)
      : undefined;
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
    let efforts: SessionConfigOption[];
    if (sessionCatalog && !pendingModelDiffers) {
      // Live ACP `session/load` or `config_option_update` is authoritative for
      // whether `thought_level` exists for the loaded model.
      efforts = sessionCatalog.efforts.slice();
    } else if (selectedModelMeta?.supportedEfforts !== undefined) {
      efforts = selectedModelMeta.supportedEfforts.map((value) => ({
        value,
        label: formatEffortLabel(value),
      }));
    } else if (sharedCatalog && sharedCatalog.efforts.length > 0) {
      efforts = sharedCatalog.efforts.slice();
    } else if (sessionCatalog && sessionCatalog.efforts.length > 0) {
      efforts = sessionCatalog.efforts.slice();
    } else if (selectedModelMeta) {
      // Model came from an ACP catalog that advertised no `thought_level` option.
      efforts = [];
    } else if (
      models.length > 0 &&
      models.every(
        (m) =>
          m.supportedEfforts !== undefined && m.supportedEfforts.length === 0,
      )
    ) {
      // Agent-level catalog contains only models known to have no effort variants.
      efforts = [];
    } else if (
      models.length > 0 &&
      sharedCatalog &&
      sharedCatalog.efforts.length === 0
    ) {
      // Agent-level catalog came from ACP without any `thought_level` option.
      efforts = [];
    } else {
      efforts = [
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "XHigh" },
      ];
    }
    if (
      current?.effort &&
      efforts.length > 0 &&
      selectedModelMeta?.supportedEfforts === undefined &&
      !efforts.some((e) => e.value === current.effort)
    ) {
      efforts.push({
        value: current.effort,
        label: formatEffortLabel(current.effort),
      });
    }

    const basePermissionModes = (
      sessionCatalog && sessionCatalog.permissionModes.length > 0
        ? sessionCatalog.permissionModes
        : sharedCatalog && sharedCatalog.permissionModes.length > 0
          ? sharedCatalog.permissionModes
          : AGY_FALLBACK_MODES
    ).slice();
    const permissionModes = basePermissionModes.some(
      (opt) => opt.value === AGY_BYPASS_PERMISSION_MODE,
    )
      ? basePermissionModes
      : [...basePermissionModes, AGY_BYPASS_MODE_OPTION];

    const canConfigure = session
      ? session.capabilities.configureSession
      : !crossOs &&
        cliAvailable &&
        (homeFlags.supported || Boolean(this.createTransportFn));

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
        "Antigravity driver has been disposed",
      );
    }
    if (!isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (
      patch.permissionMode !== undefined &&
      !AGY_VALID_MODES.has(patch.permissionMode)
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Antigravity mode "${patch.permissionMode}"`,
      );
    }
    if (
      patch.effort !== undefined &&
      !AGY_VALID_EFFORTS.has(patch.effort.toLowerCase())
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Antigravity reasoning effort "${patch.effort}"`,
      );
    }
    // Register into `configChains` / `activeConfigUpdates` synchronously BEFORE
    // any await so a concurrent `sendMessage` / queue auto-drain cannot slip
    // ahead of an in-flight mid-turn permission downgrade.
    const prev = this.configChains.get(nativeId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.performUpdateSessionConfig(nativeId, patch));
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
        "Antigravity driver has been disposed",
      );
    }
    const agyHome = this.getAgyHome();
    if (await this.isCrossOsHomeCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    if (!homeFlags.supported && !this.createTransportFn) {
      throw new AgentControlError(
        "unsupported",
        CUSTOM_HOME_WATCH_ONLY_WARNING,
      );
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
    const runtimeBeforeCheck = this.managed.getRuntime(nativeId);
    const isRunningTurnBeforeCheck = Boolean(
      runtimeBeforeCheck &&
      (runtimeBeforeCheck.turnInFlight ||
        runtimeBeforeCheck.status === "running"),
    );
    // `agy acp --stdio` acquires `presence/<id>.lock` while running our own turn,
    // matching `buildSessionSnapshot`: only probe external presence locks when idle.
    if (
      !isRunningTurnBeforeCheck &&
      (await this.checkPresenceLocked(nativeId, true))
    ) {
      this.managed.retireIdleForExternalLock(nativeId);
      this.clearElevatedPendingOnExternalLock(nativeId);
      this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }

    const existingSnap = await this.buildSessionSnapshot(nativeId, false);
    if (!existingSnap) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    const normalizedModel = patch.model
      ? splitAgyModelAndEffort(patch.model).model
      : undefined;
    const normalizedPatch: UpdateSessionConfigInput = {
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(patch.effort ? { effort: patch.effort.toLowerCase() } : {}),
      ...(patch.permissionMode ? { permissionMode: patch.permissionMode } : {}),
    };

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
    const runtimeOpen = Boolean(runtime);
    const isRunningTurn = Boolean(
      runtime && (runtime.turnInFlight || runtime.status === "running"),
    );
    const currentRuntimeBypass = this.runtimeBypassFlag.get(nativeId) === true;
    const effectiveSelection =
      applySessionSelection(
        this.pendingConfigOverrides.get(nativeId),
        normalizedPatch,
      ) ?? normalizedPatch;
    const permChange = normalizedPatch.permissionMode;
    const effectivePerm = effectiveSelection.permissionMode;
    const needsRuntimeRestartForBypass =
      runtimeOpen &&
      !isRunningTurn &&
      effectivePerm !== undefined &&
      (effectivePerm === AGY_BYPASS_PERMISSION_MODE) !== currentRuntimeBypass;

    if (isRunningTurn) {
      // Defer mid-turn edits until the next turn starts (including queued
      // auto-drain) so the active turn runs unmodified. Pre-turn fork marker
      // persistence is also deferred until `beforePrompt` / `afterLoad`.
      if (permChange !== undefined) {
        this.confirmedLivePermission.delete(nativeId);
        if (permChange === AGY_BYPASS_PERMISSION_MODE) {
          this.sessionBypassEnabled.add(nativeId);
        } else {
          this.sessionBypassEnabled.delete(nativeId);
        }
      }
      this.pendingConfigOverrides.set(nativeId, effectiveSelection);
    } else if (needsRuntimeRestartForBypass) {
      // `--dangerously-skip-permissions` is a process-level CLI flag on `agy acp`,
      // so toggling into or out of `bypassPermissions` requires closing the idle
      // ACP child. Refuse with `409 session_busy` while managed background work
      // is active (or cannot be verified) rather than silently killing tasks.
      await this.assertNoManagedBackgroundWorkForRestart(nativeId);
      // Close the idle ACP child BEFORE persisting any fork marker (so a
      // rejected/timed-out release never leaves a broader mode written to
      // `.podium-fork.json`).
      const prevAcpCurrent = this.acpConfigBySession.get(nativeId)?.current;
      await this.managed.releaseIdleRuntime(
        nativeId,
        "switching Antigravity permission mode",
        { silent: true, preserveFileless: true },
      );
      this.confirmedLivePermission.delete(nativeId);
      if (await this.checkPresenceLocked(nativeId, true)) {
        this.clearElevatedPendingOnExternalLock(nativeId);
        this.lastEmittedState.delete(nativeId);
        this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }
      if (permChange !== undefined) {
        await this.persistPreTurnForkModeIfNeeded(nativeId, permChange);
      }
      if (effectivePerm === AGY_BYPASS_PERMISSION_MODE) {
        this.sessionBypassEnabled.add(nativeId);
      } else {
        this.sessionBypassEnabled.delete(nativeId);
      }
      const carryBase: SessionConfig = {
        ...(prevAcpCurrent?.model ? { model: prevAcpCurrent.model } : {}),
        ...(prevAcpCurrent?.effort ? { effort: prevAcpCurrent.effort } : {}),
      };
      const nextPending = applySessionSelection(carryBase, effectiveSelection);
      if (nextPending) {
        this.pendingConfigOverrides.set(nativeId, nextPending);
      }
    } else {
      const existingPending = this.pendingConfigOverrides.get(nativeId);
      const preRequestCurrent = this.acpConfigBySession.get(nativeId)?.current;
      const preRequestPerm =
        this.confirmedLivePermission.get(nativeId) ??
        preRequestCurrent?.permissionMode;
      const livePatch: UpdateSessionConfigInput = {
        ...(effectiveSelection.model !== undefined
          ? { model: effectiveSelection.model }
          : {}),
        ...(effectiveSelection.effort !== undefined
          ? { effort: effectiveSelection.effort }
          : {}),
        ...(effectiveSelection.permissionMode !== undefined &&
        effectiveSelection.permissionMode !== AGY_BYPASS_PERMISSION_MODE
          ? { permissionMode: effectiveSelection.permissionMode }
          : {}),
      };
      const failureState: { failedField?: keyof SessionConfig } = {};
      let activeApply: { applied: true; result: void } | { applied: false };
      try {
        activeApply = await this.managed.withActiveClient(
          nativeId,
          async (client) => {
            if (
              livePatch.model !== undefined ||
              livePatch.effort !== undefined ||
              livePatch.permissionMode !== undefined
            ) {
              await this.applyAgyAcpConfigPatch(
                nativeId,
                client,
                livePatch,
                appliedLive,
                failureState,
              );
            }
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
            if (preRequestPerm === "plan") {
              this.confirmedLivePermission.set(nativeId, "plan");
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
          normalizedPatch[failureState.failedField] === undefined &&
          existingPending?.[failureState.failedField] !== undefined
        ) {
          toConsume[failureState.failedField] =
            existingPending[failureState.failedField];
        }
        if (Object.keys(toConsume).length > 0) {
          this.consumePendingOverrides(nativeId, toConsume, {
            clearStaleEffort:
              appliedLive.model !== undefined &&
              normalizedPatch.effort === undefined,
          });
          if (this.managed.hasRuntime(nativeId)) {
            const partialClearEffort =
              appliedLive.model !== undefined &&
              normalizedPatch.effort === undefined;
            const partialSave: SessionConfig = {
              ...(appliedLive.effort
                ? {
                    effort: appliedLive.effort,
                    ...(this.acpConfigBySession.get(nativeId)?.current?.model
                      ? {
                          model:
                            this.acpConfigBySession.get(nativeId)?.current
                              ?.model,
                        }
                      : {}),
                  }
                : {}),
              ...(appliedLive.permissionMode
                ? { permissionMode: appliedLive.permissionMode }
                : {}),
            };
            if (Object.keys(partialSave).length > 0 || partialClearEffort) {
              void this.saveSessionConfig(nativeId, partialSave, {
                clearEffort: partialClearEffort,
              });
            }
          }
          if (
            failureState.failedField &&
            normalizedPatch[failureState.failedField] === undefined &&
            existingPending?.[failureState.failedField] !== undefined
          ) {
            if (failureState.failedField === "permissionMode") {
              if (preRequestPerm === "plan") {
                void this.saveSessionConfig(nativeId, {
                  permissionMode: "plan",
                });
              } else {
                void this.clearSavedSessionConfig(nativeId, {
                  permissionMode: true,
                });
              }
            } else if (failureState.failedField === "effort") {
              void this.clearSavedSessionConfig(nativeId, {
                effort: true,
                model: true,
              });
            }
          }
          this.lastEmittedState.delete(nativeId);
          this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
        }
        if (ambiguousPermTimeout && preRequestPerm === "plan") {
          const revision = this.getPersistedTailRevision(nativeId);
          const restoredIdle = mergeConfigValues(
            this.idleConfigs.get(nativeId, revision) ?? preRequestCurrent,
            { permissionMode: "plan" },
          );
          this.idleConfigs.remember(nativeId, revision, restoredIdle);
          void this.saveSessionConfig(nativeId, { permissionMode: "plan" });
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
            : "Failed to apply Antigravity configuration change",
        );
      }

      if (activeApply.applied) {
        if (effectivePerm === AGY_BYPASS_PERMISSION_MODE) {
          this.sessionBypassEnabled.add(nativeId);
          appliedLive.permissionMode = AGY_BYPASS_PERMISSION_MODE;
        } else if (appliedLive.permissionMode !== undefined) {
          this.sessionBypassEnabled.delete(nativeId);
        }
        const liveRuntime = this.managed.getRuntime(nativeId);
        if (!liveRuntime) {
          const restored = applySessionSelection(
            this.pendingConfigOverrides.get(nativeId),
            appliedLive,
          );
          if (restored) {
            this.pendingConfigOverrides.set(nativeId, restored);
          }
          if (appliedLive.permissionMode !== undefined) {
            if (appliedLive.permissionMode === AGY_BYPASS_PERMISSION_MODE) {
              this.sessionBypassEnabled.add(nativeId);
            } else {
              this.sessionBypassEnabled.delete(nativeId);
            }
          }
        } else {
          if (await this.checkPresenceLocked(nativeId, true)) {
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
            const reverted =
              expectedLivePerm === AGY_BYPASS_PERMISSION_MODE
                ? this.runtimeBypassFlag.get(nativeId) !== true
                : this.acpConfigBySession.get(nativeId)?.current
                    ?.permissionMode !== expectedLivePerm;
            if (reverted) {
              const finalPerm =
                expectedLivePerm === AGY_BYPASS_PERMISSION_MODE
                  ? (this.acpConfigBySession.get(nativeId)?.current
                      ?.permissionMode ?? "default")
                  : this.acpConfigBySession.get(nativeId)?.current
                      ?.permissionMode;
              const toConsume: SessionConfig = { ...appliedLive };
              delete toConsume.permissionMode;
              if (Object.keys(toConsume).length > 0) {
                this.consumePendingOverrides(nativeId, toConsume, {
                  clearStaleEffort:
                    appliedLive.model !== undefined &&
                    normalizedPatch.effort === undefined,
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
                `Antigravity permission mode reverted to "${finalPerm ?? "unknown"}" (expected "${expectedLivePerm}")`,
              );
            }
            // Persist pre-turn fork mode as the LAST step that can fail, only
            // after live RPC confirmation, lock recheck, and sync mode verification.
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
                  { silent: true, preserveFileless: true },
                )
                .catch(() => undefined);
              throw persistErr;
            }
          }
          if (this.managed.hasRuntime(nativeId)) {
            this.consumePendingOverrides(nativeId, appliedLive, {
              clearStaleEffort:
                appliedLive.model !== undefined &&
                normalizedPatch.effort === undefined,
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
            if (appliedLive.permissionMode !== undefined) {
              if (appliedLive.permissionMode === AGY_BYPASS_PERMISSION_MODE) {
                this.sessionBypassEnabled.add(nativeId);
              } else {
                this.sessionBypassEnabled.delete(nativeId);
              }
            }
          }
        }
      } else {
        // Offline branch: persist pre-turn mode as the LAST fallible step
        // before recording in-memory pending overrides.
        if (permChange !== undefined) {
          if (await this.checkPresenceLocked(nativeId, true)) {
            this.managed.retireIdleForExternalLock(nativeId);
            this.clearElevatedPendingOnExternalLock(nativeId);
            this.lastEmittedState.delete(nativeId);
            this.emitSessionUpdateSafely("updateSessionConfig", nativeId);
            throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
          }
          await this.persistPreTurnForkModeIfNeeded(nativeId, permChange);
          this.confirmedLivePermission.delete(nativeId);
          if (permChange === AGY_BYPASS_PERMISSION_MODE) {
            this.sessionBypassEnabled.add(nativeId);
          } else {
            this.sessionBypassEnabled.delete(nativeId);
          }
        }
        this.pendingConfigOverrides.set(nativeId, effectiveSelection);
      }
    }

    const effectiveModelForEffort =
      effectiveSelection.model ??
      this.acpConfigBySession.get(nativeId)?.current?.model ??
      existingSnap.config?.model;
    const isPreTurnFork =
      !(await this.hasDiskTranscript(nativeId)) &&
      Boolean(await this.readForkMarker(nativeId));
    const skipPreTurnForkMidTurnUpgrade =
      isRunningTurn &&
      isPreTurnFork &&
      normalizedPatch.permissionMode === AGY_BYPASS_PERMISSION_MODE;
    const savePatch: SessionConfig = {
      ...(normalizedPatch.effort
        ? {
            effort: normalizedPatch.effort,
            ...(effectiveModelForEffort
              ? { model: effectiveModelForEffort }
              : {}),
          }
        : {}),
      ...(normalizedPatch.permissionMode && !skipPreTurnForkMidTurnUpgrade
        ? { permissionMode: normalizedPatch.permissionMode }
        : {}),
    };
    const clearEffortOnModelChange =
      normalizedPatch.model !== undefined &&
      normalizedPatch.effort === undefined;
    await this.saveSessionConfig(nativeId, savePatch, {
      clearEffort: clearEffortOnModelChange,
    });

    const updated = await this.buildSessionSnapshot(nativeId, false);
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    this.lastEmittedState.delete(nativeId);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: updated.id,
      session: updated,
    });
    return updated;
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
    options?: { bypassPermissions?: boolean },
  ): AcpClient {
    const bypassPermissions = Boolean(options?.bypassPermissions);
    if (this.createTransportFn) {
      return new AcpClient({
        label: "antigravity",
        transport: this.createTransportFn(nativeId, cwd, { bypassPermissions }),
        ...callbacks,
      });
    }
    const homeFlags = resolveAgyHomeCliFlags(
      this.getAgyHome(),
      this.getHomeDir(),
    );
    const args = [
      "acp",
      "--stdio",
      ...(bypassPermissions ? ["--dangerously-skip-permissions"] : []),
      ...homeFlags.extraArgs,
    ];
    const spawnSpec = buildCliSpawnSpec(this.agyCommand, args, {
      cwd,
      platform: this.platform,
    });
    return new AcpClient({
      label: "antigravity",
      spawnSpec,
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

  // Undefined means absent or ineligible. Null means the filesystem could not
  // establish whether a fallback was available, so a rewrite must wait.
  private async inspectTranscript(
    nativeId: string,
    kind: AgyTranscript["kind"],
    active?: JsonlTailer,
    onError?: (error: unknown) => void,
  ): Promise<AgyTranscript | undefined | null> {
    const filePath = path.join(
      this.getAgyHome(),
      "brain",
      nativeId,
      ".system_generated",
      "logs",
      kind === "full" ? "transcript_full.jsonl" : "transcript.jsonl",
    );
    try {
      const stat = await fsPromises.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return undefined;
      }
      await fsPromises.access(filePath, fs.constants.R_OK);
      return { filePath, stat, kind };
    } catch (error) {
      // A recreated file may reuse both the inode and the old byte length.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        onError?.(error);
        return null;
      }
      if (active?.filePath === filePath) {
        active.reset();
      }
      return undefined;
    }
  }

  private async resolveTranscript(
    nativeId: string,
    active?: JsonlTailer,
  ): Promise<AgyTranscript | undefined> {
    let inspectError: unknown;
    const captureError = (err: unknown) => {
      if (inspectError === undefined) {
        inspectError = err;
      }
    };
    // The compact log can replace the middle of a reply with <truncated N bytes>.
    const full = await this.inspectTranscript(
      nativeId,
      "full",
      active,
      captureError,
    );
    if (full && (full.stat.size || active?.filePath === full.filePath)) {
      this.transcriptInspectErrors.delete(nativeId);
      return full;
    }
    // Keep an empty file watchable without treating it as persisted history.
    const compact = await this.inspectTranscript(
      nativeId,
      "compact",
      active,
      captureError,
    );
    const resolved = compact ?? full ?? undefined;
    if (resolved) {
      this.transcriptInspectErrors.delete(nativeId);
      return resolved;
    }
    if (inspectError !== undefined) {
      this.transcriptInspectErrors.set(nativeId, inspectError);
    } else {
      this.transcriptInspectErrors.delete(nativeId);
    }
    return undefined;
  }

  private async latestTranscriptMtimeMs(
    nativeId: string,
  ): Promise<number | undefined> {
    // The compact log can advance first, even while full supplies the text.
    const [full, compact] = await Promise.all([
      this.inspectTranscript(nativeId, "full"),
      this.inspectTranscript(nativeId, "compact"),
    ]);
    if (!full?.stat.size && !compact?.stat.size) {
      return undefined;
    }
    return Math.max(
      full?.stat.size ? full.stat.mtimeMs : 0,
      compact?.stat.size ? compact.stat.mtimeMs : 0,
    );
  }

  private async discoverBrainSessions(
    throwOnError = false,
  ): Promise<
    Array<{ nativeId: string; mtimeMs: number; inspectError?: unknown }>
  > {
    const agyHome = this.getAgyHome();
    const brainDir = path.join(agyHome, "brain");
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(brainDir, { withFileTypes: true });
    } catch (err) {
      if (throwOnError) {
        throw err;
      }
      return [];
    }

    // If `conversations/` exists with `.db` files, filter out ephemeral
    // subagent brain folders that have neither a conversation DB nor a presence
    // lock nor a history entry.
    const knownMainIds = await this.collectMainConversationIds(agyHome);

    const found: Array<{
      nativeId: string;
      mtimeMs: number;
      inspectError?: unknown;
    }> = [];

    for (const entry of entries) {
      if (entry.name.startsWith(".") || !isSafeNativeId(entry.name)) {
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      if (knownMainIds && !knownMainIds.has(entry.name)) {
        continue;
      }
      let inspectError: unknown;
      const captureError = (err: unknown) => {
        if (inspectError === undefined) {
          inspectError = err;
        }
      };
      const [full, compact] = await Promise.all([
        this.inspectTranscript(entry.name, "full", undefined, captureError),
        this.inspectTranscript(entry.name, "compact", undefined, captureError),
      ]);
      const transcriptMtimeMs =
        full?.stat.size || compact?.stat.size
          ? Math.max(
              full?.stat.size ? full.stat.mtimeMs : 0,
              compact?.stat.size ? compact.stat.mtimeMs : 0,
            )
          : undefined;
      if (transcriptMtimeMs !== undefined) {
        found.push({ nativeId: entry.name, mtimeMs: transcriptMtimeMs });
      } else if (inspectError !== undefined) {
        // Surface brain sessions whose transcript inspection failed (e.g.
        // EACCES on logs dir or transcript file) so probe()/Doctor reports them
        // instead of silently dropping the session.
        found.push({ nativeId: entry.name, mtimeMs: 0, inspectError });
      } else if (await this.hasForkMarkerWithDb(entry.name)) {
        // Only marked Podium forks qualify before the first transcript arrives.
        let mtimeMs = Date.now();
        try {
          const [markerStat, dbStat] = await Promise.all([
            fsPromises.lstat(this.getForkMarkerPath(entry.name)),
            fsPromises.lstat(this.getConversationDbPath(entry.name)),
          ]);
          mtimeMs = Math.max(markerStat.mtimeMs, dbStat.mtimeMs);
        } catch {
          // Use current timestamp fallback.
        }
        found.push({ nativeId: entry.name, mtimeMs });
      }
    }

    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found;
  }

  private async collectMainConversationIds(
    agyHome: string,
  ): Promise<Set<string> | undefined> {
    const convDir = path.join(agyHome, "conversations");
    let names: string[];
    try {
      names = await fsPromises.readdir(convDir);
    } catch {
      return undefined;
    }
    const ids = new Set<string>();
    for (const name of names) {
      if (name.endsWith(".db")) {
        ids.add(name.slice(0, -3));
      }
    }
    if (ids.size === 0) {
      return undefined;
    }
    try {
      for (const lockName of await fsPromises.readdir(
        path.join(agyHome, "presence"),
      )) {
        if (lockName.endsWith(".lock")) {
          ids.add(lockName.slice(0, -5));
        }
      }
    } catch {
      // Optional presence dir.
    }
    const history = await this.readHistoryIndex();
    for (const id of history.keys()) {
      ids.add(id);
    }
    for (const id of this.createdSessions.keys()) {
      ids.add(id);
    }
    for (const id of this.createdCwdBySession.keys()) {
      ids.add(id);
    }
    return ids;
  }

  private async readHistoryIndex(): Promise<Map<string, HistoryEntryMeta>> {
    const historyPath = path.join(this.getAgyHome(), "history.jsonl");
    let st: fs.Stats;
    try {
      st = await fsPromises.lstat(historyPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return new Map();
      }
    } catch {
      return new Map();
    }

    if (
      this.historyCache &&
      this.historyCache.mtimeMs === st.mtimeMs &&
      this.historyCache.size === st.size
    ) {
      return this.historyCache.byId;
    }

    const byId = new Map<string, HistoryEntryMeta>();
    try {
      const content = await fsPromises.readFile(historyPath, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        if (!rawLine.trim()) {
          continue;
        }
        try {
          const rec = asRecord(JSON.parse(rawLine));
          const id = asString(rec?.conversationId);
          if (!id) {
            continue;
          }
          const workspace = asString(rec?.workspace);
          const display = asString(rec?.display);
          const ts = typeof rec?.timestamp === "number" ? rec.timestamp : 0;
          const prev = byId.get(id);
          byId.set(id, {
            workspace: workspace ?? prev?.workspace,
            display: display ?? prev?.display,
            timestampMs: Math.max(prev?.timestampMs ?? 0, ts),
          });
        } catch {
          // Ignore malformed history line.
        }
      }
    } catch {
      return new Map();
    }

    this.historyCache = { mtimeMs: st.mtimeMs, size: st.size, byId };
    return byId;
  }

  private async readConversationSummaries(): Promise<
    Map<string, ConversationSummaryMeta>
  > {
    const agyHome = this.getAgyHome();
    const dbPath = path.join(agyHome, "conversation_summaries.db");
    // Include `-wal` in the cache fingerprint because `agy` keeps the summary
    // DB in WAL mode and writes new frames to `-wal` (including in-place
    // overwrites after checkpoints, which still update `-wal` mtime/ctime).
    // Reject symlinked or non-regular `-wal` / `-shm` sidecars before SQLite
    // opens them, but keep `-shm` out of the fingerprint because SQLite's own
    // read-only open rebuilds `-shm` and bumps its timestamps on every idle open.
    // Normalize absent and empty (`size === 0`) `-wal` files to the same token
    // so SQLite's first read-only open creating a 0-byte `-wal` still hits cache
    // without post-read fingerprint re-sampling (which could mask concurrent writes).
    const statSidecar = async (
      sidecarPath: string,
      normalizeEmpty: boolean,
    ): Promise<string | "unsafe"> => {
      try {
        const st = await fsPromises.lstat(sidecarPath);
        if (!st.isFile() || st.isSymbolicLink()) {
          return "unsafe";
        }
        if (normalizeEmpty && st.size === 0) {
          return "0:0:0:0";
        }
        return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return "0:0:0:0";
        }
        return "unsafe";
      }
    };
    const computeFingerprint = async (): Promise<string | "unsafe"> => {
      let curDbStat: fs.Stats;
      try {
        curDbStat = await fsPromises.lstat(dbPath);
        if (!curDbStat.isFile() || curDbStat.isSymbolicLink()) {
          return "unsafe";
        }
      } catch {
        return "unsafe";
      }
      const [walFp, shmFp] = await Promise.all([
        statSidecar(`${dbPath}-wal`, true),
        statSidecar(`${dbPath}-shm`, false),
      ]);
      if (walFp === "unsafe" || shmFp === "unsafe") {
        return "unsafe";
      }
      return `${dbPath}|${curDbStat.dev}:${curDbStat.ino}:${curDbStat.mtimeMs}:${curDbStat.ctimeMs}:${curDbStat.size}|${walFp}`;
    };

    const fingerprint = await computeFingerprint();
    if (fingerprint === "unsafe") {
      this.summaryDbCache = undefined;
      this.summaryDbFailed = undefined;
      return new Map();
    }
    if (this.summaryDbCache?.fingerprint === fingerprint) {
      return this.summaryDbCache.byId;
    }

    const sameDbCached =
      this.summaryDbCache?.dbPath === dbPath
        ? this.summaryDbCache.byId
        : new Map<string, ConversationSummaryMeta>();
    if (
      this.summaryDbFailed?.dbPath === dbPath &&
      Date.now() - this.summaryDbFailed.failedAt < SUMMARY_DB_FAILURE_BACKOFF_MS
    ) {
      return sameDbCached;
    }

    const getBuiltin = (
      process as unknown as {
        getBuiltinModule?: (id: string) => unknown;
      }
    ).getBuiltinModule;
    if (typeof getBuiltin !== "function") {
      return new Map();
    }
    let sqlite:
      | {
          DatabaseSync?: new (
            location: string,
            options?: { readOnly?: boolean; timeout?: number },
          ) => {
            prepare: (sql: string) => {
              all: () => Array<Record<string, unknown>>;
            };
            close: () => void;
          };
        }
      | undefined;
    try {
      sqlite = getBuiltin("node:sqlite") as typeof sqlite;
    } catch {
      return new Map();
    }
    if (typeof sqlite?.DatabaseSync !== "function") {
      return new Map();
    }

    const byId = new Map<string, ConversationSummaryMeta>();
    let db: InstanceType<NonNullable<typeof sqlite.DatabaseSync>> | undefined;
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
      const cols = new Set(
        db
          .prepare("PRAGMA table_info(conversation_summaries)")
          .all()
          .map((row) => asString(row.name) ?? "")
          .filter(Boolean),
      );
      if (!cols.has("conversation_id") || !cols.has("non_top_level")) {
        this.summaryDbFailed = undefined;
        this.summaryDbCache = { dbPath, fingerprint, byId };
        return byId;
      }
      const depthCol = cols.has("nesting_depth") ? "nesting_depth" : "0";
      const parentCol = cols.has("parent_conversation_id")
        ? "parent_conversation_id"
        : "''";
      const spawnerCol = cols.has("spawner_conversation_id")
        ? "spawner_conversation_id"
        : "''";
      const agentNameCol = cols.has("agent_name") ? "agent_name" : "''";
      const rows = db
        .prepare(
          `SELECT conversation_id, non_top_level, ${depthCol} AS nesting_depth, ${parentCol} AS parent_conversation_id, ${spawnerCol} AS spawner_conversation_id, ${agentNameCol} AS agent_name FROM conversation_summaries`,
        )
        .all();
      for (const row of rows) {
        const id = asString(row.conversation_id);
        if (!id) {
          continue;
        }
        const nonTopLevel = Number(row.non_top_level) === 1;
        const depthNum = Number(row.nesting_depth);
        const nestingDepth =
          Number.isFinite(depthNum) && depthNum > 0 ? Math.floor(depthNum) : 0;
        const parentId = asString(row.parent_conversation_id)?.trim();
        const spawnerId = asString(row.spawner_conversation_id)?.trim();
        const agentName = asString(row.agent_name)?.trim();
        byId.set(id, {
          nonTopLevel,
          nestingDepth,
          ...(parentId ? { parentConversationId: parentId } : {}),
          ...(spawnerId ? { spawnerConversationId: spawnerId } : {}),
          ...(agentName ? { agentName } : {}),
        });
      }
    } catch (error) {
      this.summaryDbFailed = { dbPath, failedAt: Date.now() };
      logger.debug(
        "AgyDriver failed to read conversation_summaries.db:",
        error,
      );
      return sameDbCached;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }

    this.summaryDbFailed = undefined;
    this.summaryDbCache = { dbPath, fingerprint, byId };
    return byId;
  }

  private async readAnnotationTitle(
    nativeId: string,
  ): Promise<string | undefined> {
    const annPath = path.join(
      this.getAgyHome(),
      "annotations",
      `${nativeId}.pbtxt`,
    );
    try {
      const st = await fsPromises.lstat(annPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return undefined;
      }
      const raw = await fsPromises.readFile(annPath, "utf8");
      return parseAgyAnnotationTitle(raw);
    } catch {
      return undefined;
    }
  }

  private async getAcpListMetadata(
    force: boolean,
  ): Promise<Map<string, AcpSessionSummary>> {
    const now = Date.now();
    if (
      !force &&
      this.acpListCache &&
      now - this.acpListCache.fetchedAt < ACP_LIST_CACHE_MS
    ) {
      return this.acpListCache.byId;
    }
    if (!force && now - this.acpListFailedAt < ACP_LIST_FAILURE_BACKOFF_MS) {
      return this.acpListCache?.byId ?? new Map();
    }
    if (this.acpListInFlight) {
      return this.acpListInFlight;
    }

    // Never spawn `agy acp --stdio` for discovery metadata when `agyHome` is
    // overridden to any non-default directory (unless a test injected a loader).
    const homeFlags = resolveAgyHomeCliFlags(
      this.getAgyHome(),
      this.getHomeDir(),
    );
    if (!this.fetchAcpSessionListOverride && !homeFlags.isDefault) {
      return this.acpListCache?.byId ?? new Map();
    }
    if (
      !this.fetchAcpSessionListOverride &&
      !(await this.isCliAvailableCached())
    ) {
      return this.acpListCache?.byId ?? new Map();
    }

    const run = async (): Promise<Map<string, AcpSessionSummary>> => {
      try {
        const list = this.fetchAcpSessionListOverride
          ? await this.fetchAcpSessionListOverride()
          : await this.fetchAcpSessionListViaCli(homeFlags.extraArgs);
        const byId = new Map<string, AcpSessionSummary>();
        for (const item of list) {
          byId.set(item.sessionId, item);
        }
        this.acpListCache = { fetchedAt: Date.now(), byId };
        return byId;
      } catch (err) {
        this.acpListFailedAt = Date.now();
        logger.debug("AgyDriver ACP session/list metadata lookup failed:", err);
        return this.acpListCache?.byId ?? new Map();
      }
    };

    this.acpListInFlight = run().finally(() => {
      this.acpListInFlight = undefined;
    });
    return this.acpListInFlight;
  }

  private async fetchAcpSessionListViaCli(
    extraArgs: string[],
  ): Promise<AcpSessionSummary[]> {
    const spawnSpec = buildCliSpawnSpec(
      this.agyCommand,
      ["acp", "--stdio", ...extraArgs],
      { cwd: os.homedir(), platform: this.platform },
    );
    const client = new AcpClient({
      label: "antigravity:list",
      spawnSpec,
      controlTimeoutMs: 10_000,
    });
    try {
      await client.initialize();
      return await client.listSessions(10_000);
    } finally {
      client.close();
    }
  }

  private async probePresenceLocksBatch(
    nativeIds: string[],
    fresh: boolean,
  ): Promise<void> {
    let cursor = 0;
    const worker = async () => {
      while (cursor < nativeIds.length) {
        const nativeId = nativeIds[cursor++];
        await this.checkPresenceLocked(nativeId, fresh);
      }
    };
    const count = Math.min(LOCK_PROBE_CONCURRENCY, nativeIds.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  }

  private async checkPresenceLocked(
    nativeId: string,
    fresh: boolean,
  ): Promise<boolean> {
    const now = Date.now();
    if (!fresh) {
      const cached = this.lockProbeCache.get(nativeId);
      if (cached && now - cached.checkedAt < LOCK_PROBE_CACHE_MS) {
        return cached.locked;
      }
    }

    const lockPath = path.join(
      this.getAgyHome(),
      "presence",
      `${nativeId}.lock`,
    );

    if (this.isPresenceLockedOverride) {
      const locked = await this.isPresenceLockedOverride(
        lockPath,
        nativeId,
      ).catch(() => false);
      this.lockProbeCache.set(nativeId, { locked, checkedAt: Date.now() });
      return locked;
    }

    let lockExists = false;
    try {
      const st = await fsPromises.lstat(lockPath);
      lockExists = st.isFile() && !st.isSymbolicLink();
    } catch {
      lockExists = false;
    }

    if (!lockExists) {
      this.lockProbeCache.set(nativeId, {
        locked: false,
        checkedAt: Date.now(),
      });
      return false;
    }

    // Prefer non-blocking `flock -n <lockPath> true` on POSIX when available.
    if (this.platform !== "win32") {
      if (this.flockAvailableCache === undefined) {
        this.flockAvailableCache = await isCliAvailable(
          "flock",
          this.platform,
        ).catch(() => false);
      }
      if (this.flockAvailableCache) {
        const res = await this.execFileFn(
          "flock",
          ["-n", lockPath, "true"],
          LOCK_PROBE_TIMEOUT_MS,
        );
        const locked = res.code === 1;
        this.lockProbeCache.set(nativeId, { locked, checkedAt: Date.now() });
        return locked;
      }
    }

    // Fallback when `flock` binary is unavailable (e.g. macOS without GNU flock / Windows):
    // query `agy conversations list --limit 0` (throttled & single-flight) if default home.
    const homeFlags = resolveAgyHomeCliFlags(
      this.getAgyHome(),
      this.getHomeDir(),
    );
    if (homeFlags.isDefault && (await this.isCliAvailableCached())) {
      const activeIds = await this.getActiveIdsViaConversationsList(fresh);
      const locked = activeIds.has(nativeId);
      this.lockProbeCache.set(nativeId, { locked, checkedAt: Date.now() });
      return locked;
    }

    this.lockProbeCache.set(nativeId, { locked: false, checkedAt: Date.now() });
    return false;
  }

  private async getActiveIdsViaConversationsList(
    fresh: boolean,
  ): Promise<Set<string>> {
    const now = Date.now();
    if (
      !fresh &&
      this.activeIdsFallbackCache &&
      now - this.activeIdsFallbackCache.fetchedAt < CONVERSATIONS_LIST_CACHE_MS
    ) {
      return this.activeIdsFallbackCache.activeIds;
    }
    if (this.activeIdsFallbackInFlight) {
      return this.activeIdsFallbackInFlight;
    }
    const run = async (): Promise<Set<string>> => {
      const res = await this.execFileFn(
        this.agyCommand,
        ["conversations", "list", "--limit", "0"],
        CONVERSATIONS_LIST_TIMEOUT_MS,
      );
      const activeIds =
        res.code === 0
          ? parseAgyConversationsListActiveIds(res.stdout).active
          : new Set<string>();
      this.activeIdsFallbackCache = { fetchedAt: Date.now(), activeIds };
      return activeIds;
    };
    this.activeIdsFallbackInFlight = run().finally(() => {
      this.activeIdsFallbackInFlight = undefined;
    });
    return this.activeIdsFallbackInFlight;
  }

  private async ensureTail(
    nativeId: string,
  ): Promise<AgySessionTail | undefined> {
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      return existing;
    }
    const pending = this.pendingTails.get(nativeId);
    if (pending) {
      return pending;
    }
    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const task = (async (): Promise<AgySessionTail | undefined> => {
      const transcript = await this.resolveTranscript(nativeId);
      if (
        !transcript ||
        this.disposed ||
        (this.deleteGeneration.get(nativeId) ?? 0) !== gen
      ) {
        return undefined;
      }

      const already = this.activeTails.get(nativeId);
      if (already) {
        return already;
      }

      const tail: AgySessionTail = {
        nativeId,
        tailer: new JsonlTailer(transcript.filePath, this.tailerOptions),
        fileStat: transcript.stat,
        rejected: {},
        normalizer: createAgyNormalizerState(),
        journal: this.attachJournal(nativeId),
        events: [],
        lastMtimeMs: 0,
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
      // An overlapping watcher may have sampled the file before the final append.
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

  // `{ rejected: true }` marks a known incomplete copy. An unavailable read
  // (`undefined`) can still display the fallback, but cannot establish a send cursor.
  private async readTranscriptUpdate(
    tail: AgySessionTail,
    transcript: AgyTranscript,
    options?: { isChildTranscript?: boolean },
  ) {
    const switched = transcript.filePath !== tail.tailer.filePath;
    if (
      !switched &&
      (transcript.stat.dev !== tail.fileStat.dev ||
        transcript.stat.ino !== tail.fileStat.ino ||
        transcript.stat.size < tail.tailer.offset)
    ) {
      tail.tailer.reset();
    }
    const initialFull = transcript.kind === "full" && !tail.events.length;
    const restarting = tail.tailer.offset === 0 && tail.events.length > 0;
    // Recheck eligibility every poll, but don't repeatedly parse an unchanged
    // replacement that is still missing steps from the current transcript.
    const rejected = tail.rejected[transcript.kind];
    if (
      (switched || initialFull || (restarting && transcript.stat.size > 0)) &&
      rejected?.stat.dev === transcript.stat.dev &&
      rejected.stat.ino === transcript.stat.ino &&
      rejected.stat.size === transcript.stat.size &&
      rejected.stat.mtimeMs === transcript.stat.mtimeMs &&
      rejected.stat.ctimeMs === transcript.stat.ctimeMs
    ) {
      return {
        rejected: true as const,
        hadSkippedLines: Boolean(rejected.hadSkippedLines),
      };
    }
    const reader =
      switched || initialFull
        ? new JsonlTailer(transcript.filePath, this.tailerOptions)
        : tail.tailer;
    const start = reader.offset;
    let result;
    try {
      result = await reader.readNewLines();
      if (reader.offset !== start || result.truncated) {
        // A rename between selection and opening can make this a suffix of
        // another log. Discard it before feeding any events to the normalizer.
        const current = await fsPromises.lstat(transcript.filePath);
        if (
          !current.isFile() ||
          current.dev !== transcript.stat.dev ||
          current.ino !== transcript.stat.ino ||
          current.size < reader.offset
        ) {
          reader.reset();
          return;
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (reader.offset !== start || code === "ENOENT") {
        reader.reset();
      }
      if (error instanceof JsonlTailLimitError) {
        tail.lastReadError = error;
        this.logSessionReadError("readTranscript", tail.nativeId, error);
      } else {
        // Record persistent I/O failures (e.g. EACCES, EIO) so Doctor/probe()
        // surfaces unreadable sessions; ignore transient ENOENT from atomic swaps.
        if (code !== "ENOENT") {
          tail.lastReadError = error;
        }
        logger.debug("AgyDriver failed to read transcript", error);
      }
      return;
    }
    if (!result.mtimeMs && !result.size) {
      reader.reset();
      return;
    }
    // Normalize a replacement separately. A newline can end a malformed or
    // internal record, and a full log being populated can trail the live log.
    const reset = switched || restarting || result.truncated;
    const normalizer =
      reset || initialFull
        ? createAgyNormalizerState({
            isChildTranscript:
              options?.isChildTranscript ?? tail.normalizer.isChildTranscript,
          })
        : tail.normalizer;
    const events = result.lines.flatMap((line) =>
      normalizeAgyTranscriptLine(line, normalizer),
    );
    const incomplete =
      reset &&
      (!events.length ||
        Array.from(tail.normalizer.visibleEvents ?? []).some(
          (id) => !normalizer.visibleEvents?.has(id),
        ));
    const stable =
      result.size === transcript.stat.size &&
      result.mtimeMs === transcript.stat.mtimeMs;
    if ((switched && incomplete) || (initialFull && !events.length)) {
      if (stable) {
        tail.rejected[transcript.kind] = {
          stat: transcript.stat,
          hadSkippedLines: reader.hasSkippedLines,
        };
        return {
          rejected: true as const,
          hadSkippedLines: reader.hasSkippedLines,
        };
      }
      return;
    }
    return {
      rejected: false as const,
      reader,
      fileStat: transcript.stat,
      normalizer,
      lines: result.lines,
      skippedLines: result.skippedLines ?? 0,
      events,
      reset,
      incomplete,
      stable,
      mtimeMs: result.mtimeMs,
    };
  }

  private async pollTail(
    tail: AgySessionTail,
    emitEvents: boolean,
  ): Promise<boolean> {
    return (await this.pollTailInternal(tail, emitEvents)) === "verified";
  }

  private async pollTailInternal(
    tail: AgySessionTail,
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
      const transcript = await this.resolveTranscript(
        tail.nativeId,
        tail.tailer,
      );
      if (!transcript) {
        const inspectErr = this.transcriptInspectErrors.get(tail.nativeId);
        tail.lastReadError = inspectErr;
        tail.pendingEmitEvents = false;
        return;
      }
      const primaryRead = await this.readTranscriptUpdate(tail, transcript);
      let update =
        primaryRead && !primaryRead.rejected ? primaryRead : undefined;
      const primarySkippedLoss =
        primaryRead?.rejected === true && primaryRead.hadSkippedLines;
      const sourceChecked =
        (primaryRead?.rejected === true && !primaryRead.hadSkippedLines) ||
        update?.stable === true;
      let fullRejectedWithSkips = primarySkippedLoss;
      if (transcript.kind === "full" && (!update || update.incomplete)) {
        const compact = await this.inspectTranscript(
          tail.nativeId,
          "compact",
          tail.tailer,
        );
        if (
          compact === null ||
          (compact &&
            (compact.stat.size || compact.filePath === tail.tailer.filePath))
        ) {
          // A read can observe a shrink after selection. If neither copy has
          // caught up, keep the displayed history and retry from byte zero.
          if (update?.incomplete) {
            const hadSkips = update.reader.hasSkippedLines;
            if (hadSkips) {
              fullRejectedWithSkips = true;
            }
            update.reader.reset();
            if (update.stable) {
              tail.rejected.full = {
                stat: transcript.stat,
                hadSkippedLines: hadSkips,
              };
            }
          }
          const compactRead = compact
            ? await this.readTranscriptUpdate(tail, compact)
            : undefined;
          update =
            compactRead && !compactRead.rejected ? compactRead : undefined;
        } else if (
          !update &&
          tail.events.length &&
          tail.tailer.filePath === transcript.filePath
        ) {
          // A previously lagging compact copy is gone. Reconsider a shorter
          // full-only history as an authoritative truncation on the next poll.
          delete tail.rejected.full;
        }
      }
      const shouldEmit =
        emitEvents ||
        tail.pendingEmitEvents ||
        this.viewedNativeIds.has(tail.nativeId);
      tail.pendingEmitEvents = false;
      if (this.activeTails.get(tail.nativeId) !== tail) {
        return;
      }
      if (!update) {
        // A full transcript rejected after skipping oversized lines with no
        // usable compact fallback must still fail closed on Delete/restart and
        // idle release so untracked background work is not terminated early.
        if (fullRejectedWithSkips) {
          const bgState = this.backgroundTrackers.get(tail.nativeId);
          if (bgState) {
            bgState.postBaselineSkippedLines = true;
          }
        }
        return;
      }
      tail.lastReadError = undefined;
      tail.tailer = update.reader;
      tail.fileStat = update.fileStat;
      tail.normalizer = update.normalizer;
      tail.lastMtimeMs = update.mtimeMs;
      this.recordNormalizerSubagentIds(tail.normalizer);
      if (update.reset) {
        const cancelled = this.cancelledShellTasksBySession.get(tail.nativeId);
        if (cancelled) {
          const nextDiskTasks = update.normalizer.diskTasks;
          for (const [taskId, entry] of cancelled) {
            const disk = nextDiskTasks?.get(taskId);
            const stillMatches = Boolean(
              disk &&
              disk.kind === "shell" &&
              (disk.state === "running" || disk.state === "unknown") &&
              this.doesCancelledShellMatchDisk(entry, disk, true),
            );
            if (!stillMatches) {
              cancelled.delete(taskId);
            }
          }
          if (cancelled.size === 0) {
            this.cancelledShellTasksBySession.delete(tail.nativeId);
          }
        }
      }
      if (update.reset && tail.events.length) {
        tail.rejected = {};
        tail.events = [];
        tail.journal = this.attachJournal(tail.nativeId);
        if (shouldEmit) {
          this.onEventCb?.(tail.nativeId, { kind: "reset" });
        }
      }
      let bgChanged = false;
      if (update.lines.length > 0 && this.managed.hasRuntime(tail.nativeId)) {
        const bgState = this.backgroundTrackers.get(tail.nativeId);
        if (bgState) {
          if (bgState.baselineUnverified) {
            bgState.tracker.touchActivity();
          }
          const { changed, becameEmpty, followUpSettled } =
            this.observeAgyDiskLinesForBackgroundTasks(
              tail.nativeId,
              bgState,
              update.lines,
            );
          if (changed) {
            bgChanged = true;
            this.scheduleActivityUpdate(tail.nativeId);
          }
          if (becameEmpty || followUpSettled) {
            // Restart the full 60s idle timer AND refresh the captured idle
            // revision (the managed background completion wrote to our own
            // transcript, so keeping the pre-completion mtime would discard
            // saved Plan mode in `idleConfigs` on reload).
            this.managed.rescheduleIdleRelease(tail.nativeId, true);
          }
        }
      }
      for (const ev of update.events) {
        tail.events.push(ev);
        if (shouldEmit) {
          this.onEventCb?.(tail.nativeId, { kind: "event", event: ev });
        }
      }
      verified =
        sourceChecked &&
        !fullRejectedWithSkips &&
        update.stable &&
        !update.incomplete &&
        !update.reader.hasPartialLine &&
        update.reader.offset === update.fileStat.size;
      const bgState = this.backgroundTrackers.get(tail.nativeId);
      let recoveredBaseline = false;
      if (verified && bgState) {
        if (tail.normalizer.knownSubagentIds) {
          for (const childId of tail.normalizer.knownSubagentIds) {
            bgState.knownSubagentIds.add(childId);
          }
        }
        if (
          bgState.baselineUnverified &&
          this.managed.getRuntimeTurnSeq(tail.nativeId) === 0 &&
          !this.managed.hasForegroundTurn(tail.nativeId)
        ) {
          // Recover an initially unverified baseline ONLY before the
          // runtime's first turn dispatches (`turnSeq === 0`). Once a turn
          // has started without a verified baseline, keep `baselineUnverified`
          // set so Delete/restart/idle-release stay fail-closed instead of
          // swallowing tasks launched by that turn.
          bgState.floorStepIndex = tail.normalizer.maxStepIndex ?? -1;
          bgState.baselineSkipped = {
            filePath: update.reader.filePath,
            dev: update.fileStat.dev,
            ino: update.fileStat.ino,
            count: update.reader.skippedLineTotal,
          };
          bgState.baselineUnverified = false;
          bgState.postBaselineSkippedLines = false;
          recoveredBaseline = true;
        }
      }
      if (bgState && !recoveredBaseline) {
        if (fullRejectedWithSkips) {
          bgState.postBaselineSkippedLines = true;
        } else if (bgState.baselineSkipped) {
          const sameFile =
            bgState.baselineSkipped.filePath === update.reader.filePath &&
            bgState.baselineSkipped.dev === update.fileStat.dev &&
            bgState.baselineSkipped.ino === update.fileStat.ino;
          if (!sameFile || update.reset) {
            if (update.reader.hasSkippedLines) {
              bgState.postBaselineSkippedLines = true;
            }
            // Rebase the skip baseline after a clean replacement/reset so a
            // subsequent oversized line is detected instead of masked by an
            // older higher baseline count.
            bgState.baselineSkipped = {
              filePath: update.reader.filePath,
              dev: update.fileStat.dev,
              ino: update.fileStat.ino,
              count: update.reader.skippedLineTotal,
            };
          } else if (
            update.reader.skippedLineTotal > bgState.baselineSkipped.count
          ) {
            bgState.postBaselineSkippedLines = true;
          }
        } else if (update.skippedLines > 0) {
          bgState.postBaselineSkippedLines = true;
        }
      }
      if (verified && bgState) {
        if (
          bgState.pendingShellCancelReconcile &&
          !this.managed.hasForegroundTurn(tail.nativeId)
        ) {
          // Finalize shell-task reconciliation after an interrupted turn or
          // idle `session/cancel` whose initial post-cancel poll was unverified.
          bgState.pendingShellCancelReconcile = false;
          const res = this.reconcileKilledAgyShells(tail.nativeId, bgState);
          if (res.changed) {
            bgChanged = true;
            this.scheduleActivityUpdate(tail.nativeId);
          }
        }
      }
      tail.journal.reconcile(
        this.id,
        tail.events,
        tail.tailer.hasPartialLine,
        tail.normalizer.finalStep,
        tail.normalizer.contentStep,
      );
      if (update.reset || update.lines.length > 0 || bgChanged) {
        this.publishTaskSnapshot(tail.nativeId, {
          rotateGeneration: Boolean(update.reset),
          emit: shouldEmit || bgChanged,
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

  private isConfirmedNestedSubagent(
    summaryMeta: ConversationSummaryMeta | undefined,
  ): boolean {
    return (
      Boolean(summaryMeta) &&
      (summaryMeta!.nestingDepth > 0 ||
        Boolean(summaryMeta!.parentConversationId))
    );
  }

  private recordObservedTranscriptSubagentId(childId: string): void {
    if (!isSafeNativeId(childId)) {
      return;
    }
    if (this.observedTranscriptSubagentIds.has(childId)) {
      this.observedTranscriptSubagentIds.delete(childId);
    }
    this.observedTranscriptSubagentIds.add(childId);
    while (this.observedTranscriptSubagentIds.size > 4096) {
      const oldest = this.observedTranscriptSubagentIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.observedTranscriptSubagentIds.delete(oldest);
    }
  }

  private recordNormalizerSubagentIds(normalizer: AgyNormalizerState): void {
    // Only record confirmed spawn IDs (`Created the following subagent`), never
    // `diskTasks` entries inferred from `SYSTEM_MESSAGE` senders — a child's
    // transcript may contain `sender=<parentId>` follow-up messages.
    if (normalizer.knownSubagentIds) {
      for (const childId of normalizer.knownSubagentIds) {
        this.recordObservedTranscriptSubagentId(childId);
      }
    }
  }

  private async collectAllSubagentDescriptorIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    let canonicalRoot: string;
    try {
      canonicalRoot = await fsPromises.realpath(this.getAgyHome());
    } catch {
      return ids;
    }
    const brainRoot = path.join(canonicalRoot, "brain");
    let brainEntries: fs.Dirent[];
    try {
      const { canonicalDir } = await assertSafeDescendantDir(
        canonicalRoot,
        brainRoot,
        this.platform,
      );
      brainEntries = await fsPromises.readdir(canonicalDir, {
        withFileTypes: true,
      });
    } catch {
      return ids;
    }
    for (const entry of brainEntries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        !isSafeNativeId(entry.name)
      ) {
        continue;
      }
      const subagentsDir = path.join(
        brainRoot,
        entry.name,
        ".system_generated",
        "subagents",
      );
      try {
        const { canonicalDir } = await assertSafeDescendantDir(
          canonicalRoot,
          subagentsDir,
          this.platform,
        );
        const files = await fsPromises.readdir(canonicalDir, {
          withFileTypes: true,
        });
        for (const file of files) {
          if (!file.name.endsWith(".json") || file.isSymbolicLink()) {
            continue;
          }
          const childId = file.name.slice(0, -".json".length);
          if (childId === entry.name || !isSafeNativeId(childId)) {
            continue;
          }
          if (file.isFile()) {
            ids.add(childId);
            continue;
          }
          try {
            const st = await fsPromises.lstat(
              path.join(canonicalDir, file.name),
            );
            if (st.isFile() && !st.isSymbolicLink()) {
              ids.add(childId);
            }
          } catch {
            // Ignore unreadable descriptor.
          }
        }
      } catch {
        // Parent has no subagents directory.
      }
    }
    return ids;
  }

  private hasInMemorySubagentEvidence(nativeId: string): boolean {
    if (!isSafeNativeId(nativeId)) {
      return false;
    }
    if (this.observedTranscriptSubagentIds.has(nativeId)) {
      return true;
    }
    const targetTaskId = `sub-${nativeId}`;
    for (const [parentId, bgState] of this.backgroundTrackers) {
      if (!this.managed.hasRuntime(parentId)) {
        continue;
      }
      if (
        bgState.knownSubagentIds.has(nativeId) ||
        bgState.tracker
          .getActiveTasks()
          .some((t) => t.kind === "subagent" && t.id === targetTaskId)
      ) {
        return true;
      }
    }
    for (const cached of this.subagentDescriptorCache.values()) {
      if (cached.has(nativeId)) {
        return true;
      }
    }
    for (const tail of this.activeTails.values()) {
      if (
        tail.nativeId !== nativeId &&
        tail.normalizer.knownSubagentIds?.has(nativeId)
      ) {
        return true;
      }
    }
    for (const childTail of this.childTaskTails.values()) {
      if (
        childTail.childId !== nativeId &&
        childTail.normalizer.knownSubagentIds?.has(nativeId)
      ) {
        return true;
      }
    }
    return false;
  }

  private async hasSubagentDescriptorOrRuntimeEvidence(
    nativeId: string,
    preloadedDescriptorChildIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    if (!isSafeNativeId(nativeId)) {
      return false;
    }
    if (this.hasInMemorySubagentEvidence(nativeId)) {
      return true;
    }
    if (preloadedDescriptorChildIds !== undefined) {
      return preloadedDescriptorChildIds.has(nativeId);
    }
    const descriptorIds = await this.collectAllSubagentDescriptorIds();
    return descriptorIds.has(nativeId);
  }

  private async isIsolatedSubagentConversation(
    nativeId: string,
    preloadedSummaryIndex?: Map<string, ConversationSummaryMeta>,
    preloadedForkState?: { hasForkDb: boolean },
    preloadedDescriptorChildIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    const isPodiumCreated =
      this.createdSessions.has(nativeId) ||
      this.createdCwdBySession.has(nativeId);
    if (isPodiumCreated || this.managed.hasRuntime(nativeId)) {
      return false;
    }
    const summaryIndex = preloadedSummaryIndex
      ? preloadedSummaryIndex
      : await this.readConversationSummaries();
    const summaryMeta = summaryIndex.get(nativeId);
    const hasSubagentEvidence =
      this.isConfirmedNestedSubagent(summaryMeta) ||
      (await this.hasSubagentDescriptorOrRuntimeEvidence(
        nativeId,
        preloadedDescriptorChildIds,
      ));
    if (!hasSubagentEvidence) {
      return false;
    }
    if (preloadedForkState !== undefined) {
      return !preloadedForkState.hasForkDb;
    }
    const forkMarker = await this.readForkMarker(nativeId);
    const hasForkDb = forkMarker
      ? await this.hasNonEmptyConversationDb(nativeId)
      : false;
    return !hasForkDb;
  }

  private async buildSessionSnapshot(
    nativeId: string,
    freshLockCheck: boolean,
    preloadedSummaryIndex?: Map<string, ConversationSummaryMeta>,
    preloadedDescriptorChildIds?: ReadonlySet<string>,
  ): Promise<UnifiedSession | undefined> {
    const created = this.createdSessions.get(nativeId);
    const isPodiumCreated =
      Boolean(created) || this.createdCwdBySession.has(nativeId);
    const [forkMarker, summaryIndex] = await Promise.all([
      this.readForkMarker(nativeId),
      preloadedSummaryIndex
        ? Promise.resolve(preloadedSummaryIndex)
        : this.readConversationSummaries(),
    ]);
    const hasForkDb = forkMarker
      ? await this.hasNonEmptyConversationDb(nativeId)
      : false;
    const summaryMeta = summaryIndex.get(nativeId);

    // Filter out internal subagent conversations before opening or polling a
    // transcript tail so confirmed nested subagents incur no transcript I/O.
    // Podium-owned created/forked/managed sessions are never hidden.
    const isSubagentSession = await this.isIsolatedSubagentConversation(
      nativeId,
      summaryIndex,
      { hasForkDb },
      preloadedDescriptorChildIds,
    );
    if (isSubagentSession) {
      return undefined;
    }

    const tail = await this.ensureTail(nativeId);
    if (tail) {
      await this.pollTail(tail, false);
    } else if (!created && !hasForkDb) {
      return undefined;
    }

    const [annotationTitle, historyIndex] = await Promise.all([
      this.readAnnotationTitle(nativeId),
      this.readHistoryIndex(),
    ]);
    const histMeta = historyIndex.get(nativeId);
    const acpMeta = this.acpListCache?.byId.get(nativeId);

    const isUserSession =
      Boolean(tail?.normalizer.firstUserText) ||
      Boolean(annotationTitle) ||
      Boolean(histMeta) ||
      Boolean(acpMeta) ||
      Boolean(created) ||
      hasForkDb ||
      this.managed.hasRuntime(nativeId);
    if (!isUserSession) {
      return undefined;
    }

    // Antigravity CLI (verified on v1.6.6) marks headless `-p` / print-mode
    // invocations in `conversation_summaries.db` with `non_top_level = 1` and
    // `nesting_depth = 0` (no parent conversation). Surface them as `exec` so
    // Podium's Automated runs filter handles them consistently with Codex Exec
    // and Claude SDK. Keep provenance stable even while a managed Podium
    // follow-up runtime is active, and keep Podium-created (`createdCwdBySession`)
    // and forked sessions classified as `cli` even after `createdSessions`
    // finishes hydrating.
    const source =
      summaryMeta?.nonTopLevel && !isPodiumCreated && !hasForkDb
        ? "exec"
        : "cli";

    const agyHome = this.getAgyHome();
    const crossOs = await this.isCrossOsHomeCanonical();
    const homeFlags = resolveAgyHomeCliFlags(agyHome, this.getHomeDir());
    const cliAvailable =
      Boolean(this.createTransportFn) || (await this.isCliAvailableCached());
    const runtime = this.managed.getRuntime(nativeId);
    const pendingInteractions = this.managed.getPendingInteractions(nativeId);
    const foregroundPending =
      this.managed.getForegroundPendingInteractions(nativeId);
    const hasForegroundTurn = this.managed.hasForegroundTurn(nativeId);
    const lastError = this.lastErrorBySession.get(nativeId);
    // `agy acp --stdio` acquires `presence/<id>.lock` while running our own
    // turn (and releases it when idle). Never classify a running/transitioning
    // session as externally locked, and always confirm a cached positive probe
    // with a fresh check so our own just-finished turn's cached lock never
    // marks the session busy.
    let externallyLocked = false;
    if (!hasForegroundTurn) {
      let locked = await this.checkPresenceLocked(nativeId, freshLockCheck);
      if (locked && !freshLockCheck) {
        locked = await this.checkPresenceLocked(nativeId, true);
      }
      externallyLocked = locked && !this.managed.hasForegroundTurn(nativeId);
    }

    const controlMode: SessionControlMode = runtime ? "managed" : "discovered";

    let status: SessionStatus;
    if (runtime) {
      status =
        foregroundPending.length > 0 ? "waiting_approval" : runtime.status;
    } else if (lastError) {
      status = "error";
    } else if (externallyLocked) {
      const k = tail?.normalizer.lastStepKind;
      if (k === "user" || k === "planner_tools" || k === "generic_running") {
        status = "running";
      } else if (k === "error") {
        status = "error";
      } else {
        status = "idle";
      }
    } else {
      status = tail?.normalizer.lastStepKind === "error" ? "error" : "idle";
    }

    const observedRequestId =
      status === "running" ? pendingAgyQuestionId(tail?.normalizer) : undefined;
    if (observedRequestId) {
      status = "waiting_question";
    }
    let lockState: SessionLockState | undefined;
    let lockReason: string | undefined;
    let capabilities: AgentCapabilities;

    const canForkBase =
      !crossOs &&
      cliAvailable &&
      (homeFlags.supported || Boolean(this.createTransportFn));
    const transcriptMtimeMs =
      tail && (await this.latestTranscriptMtimeMs(nativeId));
    const hasPersistedHistory =
      transcriptMtimeMs !== undefined ||
      (await this.hasNonEmptyConversationDb(nativeId));
    const canFork = canForkBase && hasPersistedHistory;
    const isBusyOrActive =
      externallyLocked ||
      status === "running" ||
      status === "waiting_approval" ||
      status === "waiting_question" ||
      hasForegroundTurn ||
      foregroundPending.length > 0;
    const canDelete =
      !crossOs && cliAvailable && homeFlags.isDefault && !isBusyOrActive;

    if (runtime) {
      if (externallyLocked) {
        lockState = "busy";
        lockReason = BUSY_LOCK_REASON;
        capabilities = {
          ...READ_ONLY_AGY_CAPABILITIES,
          forkSession: canFork,
          interruptTurn: hasForegroundTurn,
          approveInteraction: pendingInteractions.length > 0,
          deleteSession: false,
        };
      } else {
        lockState = "available";
        capabilities = {
          ...MANAGED_AGY_CAPABILITIES,
          forkSession: canFork,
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
      capabilities = { ...READ_ONLY_AGY_CAPABILITIES };
      lockReason = CROSS_OS_MOUNT_WARNING;
    } else if (!cliAvailable) {
      capabilities = { ...READ_ONLY_AGY_CAPABILITIES };
      lockReason = CLI_MISSING_REASON;
    } else if (!homeFlags.supported && !this.createTransportFn) {
      capabilities = { ...READ_ONLY_AGY_CAPABILITIES };
      lockReason = CUSTOM_HOME_WATCH_ONLY_WARNING;
    } else if (externallyLocked) {
      lockState = "busy";
      lockReason = BUSY_LOCK_REASON;
      capabilities = {
        ...READ_ONLY_AGY_CAPABILITIES,
        forkSession: canFork,
        deleteSession: false,
      };
    } else {
      lockState = "available";
      capabilities = {
        ...DISCOVERED_AGY_CAPABILITIES,
        forkSession: canFork,
        configureSession:
          !this.managed.isTransitioning(nativeId) &&
          (this.sendAdmissions.get(nativeId) ?? 0) === 0 &&
          pendingInteractions.length === 0 &&
          status !== "running" &&
          status !== "waiting_approval" &&
          status !== "waiting_question",
        deleteSession: canDelete,
      };
    }

    const diskTitle =
      annotationTitle ||
      acpMeta?.title ||
      histMeta?.display ||
      tail?.normalizer.firstUserText ||
      forkMarker?.title;
    const diskCwd = histMeta?.workspace ?? acpMeta?.cwd ?? forkMarker?.cwd;
    if (created && tail && diskTitle && diskCwd) {
      this.createdSessions.delete(nativeId);
    }

    const title = truncateTitle(
      diskTitle ||
        created?.title ||
        `Antigravity session ${nativeId.slice(0, 8)}`,
    );
    const cwd =
      diskCwd ?? created?.cwd ?? this.createdCwdBySession.get(nativeId) ?? "";

    const createdAt =
      tail?.normalizer.createdAt ||
      created?.createdAt ||
      forkMarker?.createdAt ||
      new Date(tail?.lastMtimeMs || Date.now()).toISOString();

    const acpUpdatedMs = acpMeta?.updatedAt
      ? Date.parse(acpMeta.updatedAt)
      : NaN;
    const forkCreatedMs = forkMarker?.createdAt
      ? Date.parse(forkMarker.createdAt)
      : NaN;
    const latestMs = Math.max(
      transcriptMtimeMs ?? tail?.lastMtimeMs ?? 0,
      histMeta?.timestampMs ?? 0,
      Number.isNaN(acpUpdatedMs) ? 0 : acpUpdatedMs,
      Number.isNaN(forkCreatedMs) ? 0 : forkCreatedMs,
    );
    const updatedAt =
      latestMs > 0 ? new Date(latestMs).toISOString() : createdAt;

    const hasPersistedTail = Boolean(
      tail && (tail.fileStat.size > 0 || tail.events.length > 0),
    );
    const savedConfig = !externallyLocked
      ? await this.getSavedSessionConfig(nativeId)
      : undefined;
    const isPreTurnForkSnap = !hasPersistedTail && Boolean(forkMarker);
    const savedForkDowngrade =
      isPreTurnForkSnap &&
      forkMarker &&
      savedConfig?.permissionMode !== undefined &&
      isAgyPermissionDowngrade(
        savedConfig.permissionMode,
        forkMarker.explicitPermissionMode,
        forkMarker.safePermissionMode,
      )
        ? savedConfig.permissionMode
        : undefined;
    const forkPermissionConfig: SessionConfig | undefined =
      isPreTurnForkSnap && forkMarker
        ? {
            permissionMode:
              savedForkDowngrade ??
              forkMarker.explicitPermissionMode ??
              forkMarker.safePermissionMode,
          }
        : undefined;
    const diskConfig = mergeConfigValues({
      ...(tail?.normalizer.model ? { model: tail.normalizer.model } : {}),
      ...(tail?.normalizer.effort ? { effort: tail.normalizer.effort } : {}),
    });
    const savedEffortApplicable =
      savedConfig?.effort !== undefined &&
      // Never attach saved effort to a different (e.g. non-effort) transcript model,
      // while allowing an explicit pre-turn effort selection on the same model
      // to survive restart even when an earlier transcript turn recorded a
      // different effort suffix (e.g. `gemini-4-neon-high` -> `xhigh`).
      (!diskConfig?.model ||
        (savedConfig.model !== undefined &&
          savedConfig.model === diskConfig.model));
    const savedConfigBase: SessionConfig | undefined = savedConfig
      ? {
          ...(savedEffortApplicable ? { effort: savedConfig.effort } : {}),
          ...(!isPreTurnForkSnap && savedConfig.permissionMode
            ? { permissionMode: savedConfig.permissionMode }
            : {}),
        }
      : undefined;
    const acpConfig = runtime
      ? mergeConfigValues(
          this.acpConfigBySession.get(nativeId)?.current,
          this.runtimeBypassFlag.get(nativeId) === true
            ? { permissionMode: AGY_BYPASS_PERMISSION_MODE }
            : undefined,
        )
      : !externallyLocked && this.sessionBypassEnabled.has(nativeId)
        ? { permissionMode: AGY_BYPASS_PERMISSION_MODE }
        : undefined;
    const rawQueued = this.pendingConfigOverrides.get(nativeId);
    const restored =
      externallyLocked || this.managed.isTransitioning(nativeId)
        ? undefined
        : this.idleConfigs.get(
            nativeId,
            this.getPersistedTailRevision(nativeId),
          );
    const rawSessionConfig = applySessionSelection(
      mergeConfigValues(
        mergeConfigValues(created?.config, diskConfig),
        savedConfigBase,
      ),
      forkPermissionConfig,
      acpConfig,
      restored,
      rawQueued,
    );
    const sessionConfig =
      externallyLocked &&
      !this.managed.hasForegroundTurn(nativeId) &&
      rawSessionConfig?.permissionMode === AGY_BYPASS_PERMISSION_MODE
        ? mergeConfigValues({
            model: rawSessionConfig.model,
            effort: rawSessionConfig.effort,
          })
        : rawSessionConfig;

    const activity = this.computeSessionActivitySummary(nativeId);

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
      ...(sessionConfig ? { config: sessionConfig } : {}),
      ...(forkMarker?.forkedFrom ? { forkedFrom: forkMarker.forkedFrom } : {}),
      ...(lockState ? { lockState } : {}),
      ...(lockReason ? { lockReason } : {}),
      ...(observedRequestId ? { observedRequestId } : {}),
      ...(lastError && status === "error" ? { lastError } : {}),
      ...(pendingInteractions.length > 0 ? { pendingInteractions } : {}),
      ...(activity ? { activity } : {}),
      createdAt,
      updatedAt,
    };
  }

  private emitSessionUpdateSafely(context: string, nativeId: string): void {
    void this.emitSessionUpdate(nativeId).catch((err) => {
      this.logSessionReadError(context, nativeId, err);
    });
  }

  private async emitSessionUpdate(
    nativeId: string,
    preloadedSummaryIndex?: Map<string, ConversationSummaryMeta>,
    preloadedDescriptorChildIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (!this.watching || !this.onSessionCb) {
      return;
    }
    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const wasCreatedBefore = this.createdSessions.has(nativeId);
    const summaryIndex =
      preloadedSummaryIndex ?? (await this.readConversationSummaries());
    const exemptFromIsolation =
      wasCreatedBefore ||
      this.createdCwdBySession.has(nativeId) ||
      this.managed.hasRuntime(nativeId);
    const descriptorChildIds =
      preloadedDescriptorChildIds ??
      (exemptFromIsolation
        ? undefined
        : await this.collectAllSubagentDescriptorIds());
    const session = await this.buildSessionSnapshot(
      nativeId,
      false,
      summaryIndex,
      descriptorChildIds,
    );
    if ((this.deleteGeneration.get(nativeId) ?? 0) !== gen) {
      return;
    }
    if (!session) {
      // If a previously emitted session is later confirmed as a nested
      // internal subagent (via DB, descriptor, runtime, or spawn transcript),
      // retract it from live viewers rather than leaving a stale sidebar entry.
      if (
        await this.isIsolatedSubagentConversation(
          nativeId,
          summaryIndex,
          undefined,
          descriptorChildIds,
        )
      ) {
        this.activeTails.delete(nativeId);
        this.transcriptInspectErrors.delete(nativeId);
        if (this.lastEmittedState.has(nativeId)) {
          this.lastEmittedState.delete(nativeId);
          this.onSessionCb({
            type: "session_removed",
            sessionId: makeSessionId(this.id, nativeId),
          });
        }
      }
      return;
    }
    // Guard against an in-flight snapshot racing with fileless close cleanup:
    // if `createdSessions` was deleted mid-read and there is still no disk tail
    // and no active runtime, discard the stale snapshot rather than resurrecting.
    if (
      wasCreatedBefore &&
      !this.createdSessions.has(nativeId) &&
      !this.managed.hasRuntime(nativeId) &&
      !this.activeTails.has(nativeId)
    ) {
      return;
    }
    const fingerprint = JSON.stringify([
      session.title,
      session.source,
      session.status,
      session.controlMode,
      session.lockState,
      session.capabilities.configureSession,
      session.capabilities.deleteSession,
      session.lastError,
      session.updatedAt,
      session.config?.model,
      session.config?.effort,
      session.config?.permissionMode,
      session.observedRequestId,
      session.pendingInteractions?.map((p) => p.requestId),
      this.hasPendingQuestion(nativeId),
      session.activity?.backgroundRunning ?? 0,
      session.activity?.subagentsRunning ?? 0,
      session.activity?.unknown ?? 0,
      session.activity?.evidence ?? "",
    ]);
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
      this.ensureBrainWatcher();
      const dirs = await this.discoverBrainSessions();
      const hotIds = new Set<string>(
        dirs.slice(0, MAX_HOT_TAILS).map((d) => d.nativeId),
      );
      for (const viewed of this.viewedNativeIds) {
        hotIds.add(viewed);
      }
      for (const createdId of this.createdSessions.keys()) {
        hotIds.add(createdId);
      }
      const probeIds = Array.from(hotIds).filter(
        (id) => !this.managed.hasForegroundTurn(id),
      );
      await this.probePresenceLocksBatch(probeIds, false);
      const [summaryIndex, descriptorChildIds] = await Promise.all([
        this.readConversationSummaries(),
        this.collectAllSubagentDescriptorIds(),
      ]);
      for (const nativeId of hotIds) {
        if (!this.watching) {
          break;
        }
        try {
          // Skip transcript tailing and live event emission for confirmed nested
          // subagents (unless Podium owns the session via create/fork/runtime);
          // `emitSessionUpdate` still runs to clean up any prior tail and emit a
          // one-time `session_removed` retraction if previously visible.
          const skipTail = await this.isIsolatedSubagentConversation(
            nativeId,
            summaryIndex,
            undefined,
            descriptorChildIds,
          );
          if (!skipTail) {
            const tail = await this.ensureTail(nativeId);
            if (tail) {
              await this.pollTail(tail, true);
            }
          }
          await this.emitSessionUpdate(
            nativeId,
            summaryIndex,
            descriptorChildIds,
          );
          this.loggedSnapshotErrors.delete(`rescan:${nativeId}`);
        } catch (err) {
          this.logSessionReadError("rescan", nativeId, err);
        }
      }
      // Also retract previously emitted sessions that aged past `MAX_HOT_TAILS`
      // before DB, descriptor, runtime, or transcript evidence confirmed them.
      for (const emittedId of Array.from(this.lastEmittedState.keys())) {
        if (!this.watching) {
          break;
        }
        if (hotIds.has(emittedId)) {
          continue;
        }
        try {
          if (
            !(await this.isIsolatedSubagentConversation(
              emittedId,
              summaryIndex,
              undefined,
              descriptorChildIds,
            ))
          ) {
            continue;
          }
          await this.emitSessionUpdate(
            emittedId,
            summaryIndex,
            descriptorChildIds,
          );
          this.loggedSnapshotErrors.delete(`rescan:${emittedId}`);
        } catch (err) {
          this.logSessionReadError("rescan", emittedId, err);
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
   * Drops only the most permissive pending permission mode (`bypassPermissions`)
   * plus `sessionBypassEnabled` when an external TUI lock is observed at a write
   * boundary, leaving `"plan"`, `"default"`, `"accept-edits"`, and queued
   * model/effort edits intact in `pendingConfigOverrides`.
   */
  private clearElevatedPendingOnExternalLock(nativeId: string): void {
    this.sessionBypassEnabled.delete(nativeId);
    void this.clearSavedSessionConfig(
      nativeId,
      { permissionMode: true },
      { onlyIfPermissionMode: AGY_BYPASS_PERMISSION_MODE },
    );
    const pending = this.pendingConfigOverrides.get(nativeId);
    if (pending?.permissionMode === AGY_BYPASS_PERMISSION_MODE) {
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

  private async probeAgyTaskLogActivity(
    nativeId: string,
    logPath: string,
  ): Promise<{ size: number; mtimeMs: number } | undefined> {
    if (this.probeTaskLogActivityOverride) {
      return this.probeTaskLogActivityOverride(logPath);
    }
    let canonicalAgyHome: string;
    try {
      canonicalAgyHome = await fsPromises.realpath(this.getAgyHome());
    } catch {
      return undefined;
    }

    if (logPath.startsWith(AGY_CHILD_TRANSCRIPT_PREFIX)) {
      const childId = logPath.slice(AGY_CHILD_TRANSCRIPT_PREFIX.length);
      if (!isSafeNativeId(childId)) {
        return undefined;
      }
      const logsDir = path.join(
        canonicalAgyHome,
        "brain",
        childId,
        ".system_generated",
        "logs",
      );
      try {
        const { canonicalDir } = await assertSafeDescendantDir(
          canonicalAgyHome,
          logsDir,
          this.platform,
        );
        let found = false;
        let totalSize = 0;
        let maxMtimeMs = 0;
        for (const fileName of ["transcript_full.jsonl", "transcript.jsonl"]) {
          const candidatePath = path.join(canonicalDir, fileName);
          try {
            const st = await fsPromises.lstat(candidatePath);
            if (st.isFile() && !st.isSymbolicLink()) {
              found = true;
              totalSize += st.size;
              if (st.mtimeMs > maxMtimeMs) {
                maxMtimeMs = st.mtimeMs;
              }
            }
          } catch {
            // Try sibling transcript file.
          }
        }
        return found ? { size: totalSize, mtimeMs: maxMtimeMs } : undefined;
      } catch {
        return undefined;
      }
    }

    const baseName = path.basename(logPath);
    if (!AGY_TASK_LOG_NAME_PATTERN.test(baseName)) {
      return undefined;
    }
    const tasksDir = path.join(
      canonicalAgyHome,
      "brain",
      nativeId,
      ".system_generated",
      "tasks",
    );
    try {
      const { canonicalDir } = await assertSafeDescendantDir(
        canonicalAgyHome,
        tasksDir,
        this.platform,
      );
      const candidatePath = path.join(canonicalDir, baseName);
      const st = await fsPromises.lstat(candidatePath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return undefined;
      }
      return { size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      return undefined;
    }
  }

  private async readHistoricalSubagentIds(
    nativeId: string,
  ): Promise<Set<string>> {
    const known = new Set<string>();
    const tailIds = this.activeTails.get(nativeId)?.normalizer.knownSubagentIds;
    if (tailIds) {
      for (const childId of tailIds) {
        known.add(childId);
      }
    }
    const subagentsDir = path.join(
      this.getAgyHome(),
      "brain",
      nativeId,
      ".system_generated",
      "subagents",
    );
    try {
      const entries = await fsPromises.readdir(subagentsDir, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        if (!entry.name.endsWith(".json") || entry.isSymbolicLink()) {
          continue;
        }
        const childId = entry.name.slice(0, -".json".length);
        if (AGY_UUID_PATTERN.test(childId)) {
          known.add(childId);
        }
      }
    } catch {
      // No subagents directory or unreadable; rely on transcript-derived IDs.
    }
    return known;
  }

  private async initBackgroundRuntimeTracker(
    nativeId: string,
    isNewSession: boolean,
  ): Promise<void> {
    this.clearBackgroundRuntimeTracker(nativeId);
    let floorStepIndex = -1;
    let baselineUnverified = false;
    let baselineSkipped:
      { filePath: string; dev: number; ino: number; count: number } | undefined;
    if (!isNewSession) {
      const transcriptState = await this.inspectDiskTranscriptState(nativeId);
      const polled =
        transcriptState === "present"
          ? await this.pollSessionTail(nativeId, false).catch(() => false)
          : false;
      const tail = this.activeTails.get(nativeId);
      if (polled && tail) {
        floorStepIndex = tail.normalizer.maxStepIndex ?? -1;
        baselineSkipped = {
          filePath: tail.tailer.filePath,
          dev: tail.fileStat.dev,
          ino: tail.fileStat.ino,
          count: tail.tailer.skippedLineTotal,
        };
      } else if (transcriptState !== "absent") {
        // Keep floor at infinity so historical lines cannot be imported as live
        // on a subsequent read, while failing closed on unconfirmed Delete and
        // bypass-restart until a fresh runtime establishes a verified baseline.
        floorStepIndex = Number.MAX_SAFE_INTEGER;
        baselineUnverified = true;
      }
    }
    const knownSubagentIds = isNewSession
      ? new Set<string>()
      : await this.readHistoricalSubagentIds(nativeId);
    this.backgroundTrackers.set(nativeId, {
      tracker: new ManagedBackgroundTaskTracker({
        maxInactivityMs: this.backgroundIdleMaxMs,
        now: this.now,
        probeLogActivity: (logPath) =>
          this.probeAgyTaskLogActivity(nativeId, logPath),
      }),
      floorStepIndex,
      baselineUnverified,
      ...(baselineSkipped ? { baselineSkipped } : {}),
      postBaselineSkippedLines: false,
      observedStepKeys: new Set(),
      knownSubagentIds,
      postNoticeFollowUpPending: false,
      sawCompletionNotice: false,
      pendingShellCancelReconcile: false,
      consecutivePollFailures: 0,
    });
  }

  private async assertNoManagedBackgroundWorkForRestart(
    nativeId: string,
  ): Promise<void> {
    const transcriptState = await this.inspectDiskTranscriptState(nativeId);
    const hasDisk = transcriptState !== "absent";
    let polled =
      transcriptState === "present"
        ? await this.pollSessionTail(nativeId, false).catch(() => false)
        : transcriptState === "absent";
    if (!polled && transcriptState === "present") {
      polled = await this.pollSessionTail(nativeId, false).catch(() => false);
    }
    const baselineUnverified =
      this.backgroundTrackers.get(nativeId)?.baselineUnverified === true ||
      this.backgroundTrackers.get(nativeId)?.postBaselineSkippedLines === true;
    if (
      this.hasActiveManagedBackgroundWork(nativeId) ||
      (hasDisk && !polled) ||
      baselineUnverified
    ) {
      this.flushActivityUpdate(nativeId);
      throw new AgentControlError(
        "session_busy",
        "Cannot switch Antigravity permission mode while managed background tasks or subagents are active; wait for completion first",
      );
    }
  }

  private reconcileKilledAgyShells(
    nativeId: string,
    bgState: AgyBackgroundRuntimeState,
  ): { changed: boolean; becameEmpty: boolean } {
    const activeShells = bgState.tracker
      .getActiveTasks()
      .filter((t) => t.kind === "shell");
    const res = bgState.tracker.reconcileTasks([], new Set(["shell"]));
    if (activeShells.length > 0) {
      let cancelled = this.cancelledShellTasksBySession.get(nativeId);
      if (!cancelled) {
        cancelled = new Map<
          string,
          { cancelledAt: string; originCallId?: string; startedAt?: string }
        >();
        this.cancelledShellTasksBySession.set(nativeId, cancelled);
      }
      const diskTasks = this.activeTails.get(nativeId)?.normalizer.diskTasks;
      const cancelledAt = new Date(this.now()).toISOString();
      for (const task of activeShells) {
        const rawTaskNum = task.id.startsWith("shell-task-")
          ? task.id.slice("shell-task-".length)
          : undefined;
        const canonicalId =
          rawTaskNum !== undefined
            ? sanitizeTaskId("shell-task", rawTaskNum)
            : sanitizeTaskId("shell", task.id);
        const disk = diskTasks?.get(canonicalId);
        cancelled.set(canonicalId, {
          cancelledAt,
          ...(disk?.originCallId ? { originCallId: disk.originCallId } : {}),
          ...(disk?.startedAt ? { startedAt: disk.startedAt } : {}),
        });
      }
    }
    return res;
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
    this.backgroundTrackers.delete(nativeId);
  }

  private isActivePostNoticeFollowUp(
    state: AgyBackgroundRuntimeState | undefined,
  ): boolean {
    return (
      state?.postNoticeFollowUpPending === true &&
      this.now() - state.tracker.lastActivityAt < this.backgroundIdleMaxMs
    );
  }

  private hasActiveManagedBackgroundWork(nativeId: string): boolean {
    if (!this.managed.hasRuntime(nativeId)) {
      return false;
    }
    if (this.managed.hasChildPendingInteractions(nativeId)) {
      return true;
    }
    const state = this.backgroundTrackers.get(nativeId);
    if (!state) {
      return false;
    }
    return (
      state.tracker.hasActiveWork() || this.isActivePostNoticeFollowUp(state)
    );
  }

  private formatBackgroundTasksRunningMessage(nativeId: string): string {
    const state = this.backgroundTrackers.get(nativeId);
    const summary = state?.tracker.toActivitySummary();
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
    if (parts.length === 0 && this.isActivePostNoticeFollowUp(state)) {
      parts.push("an active background follow-up");
    }
    const detail = parts.length > 0 ? parts.join(" and ") : "background tasks";
    return `Session has ${detail} still running in the managed Antigravity runtime; confirm deletion to stop them and remove the session`;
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

  private observeAgyDiskLinesForBackgroundTasks(
    nativeId: string,
    state: AgyBackgroundRuntimeState,
    rawLines: string[],
  ): { changed: boolean; becameEmpty: boolean; followUpSettled: boolean } {
    let changed = false;
    let becameEmpty = false;
    let followUpSettled = false;
    let sawNewStep = false;
    // Use `hasForegroundTurn` (not `hasActiveTurn`) so an idle-time subagent
    // permission request does not suppress post-notice follow-up tracking.
    const isIdleFromForeground = !this.managed.hasForegroundTurn(nativeId);
    for (const rawLine of rawLines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        continue;
      }
      const entry = asRecord(parsed);
      if (!entry) {
        continue;
      }
      const rawStep = entry.step_index;
      if (typeof rawStep !== "number" || !Number.isSafeInteger(rawStep)) {
        continue;
      }
      if (rawStep <= state.floorStepIndex) {
        continue;
      }
      const type = asString(entry.type);
      const status = asString(entry.status);
      const stepKey = `${rawStep}:${type ?? ""}:${status ?? ""}`;
      if (state.observedStepKeys.has(stepKey)) {
        continue;
      }
      state.observedStepKeys.add(stepKey);
      sawNewStep = true;
      const rawContent = typeof entry.content === "string" ? entry.content : "";

      if (type === "PLANNER_RESPONSE") {
        const rawTools = Array.isArray(entry.tool_calls)
          ? entry.tool_calls
          : [];
        for (const rawTool of rawTools) {
          const tc = asRecord(rawTool);
          if (asString(tc?.name) !== "send_message") {
            continue;
          }
          const args = unwrapAgyToolArgs(tc?.args);
          const recipient = asString(args?.Recipient);
          if (recipient && state.knownSubagentIds.has(recipient)) {
            if (
              state.tracker.upsertTask({
                id: `sub-${recipient}`,
                kind: "subagent",
                logPath: `${AGY_CHILD_TRANSCRIPT_PREFIX}${recipient}`,
              })
            ) {
              changed = true;
            }
          }
        }
        if (isIdleFromForeground && state.sawCompletionNotice) {
          if (rawTools.length > 0) {
            state.postNoticeFollowUpPending = true;
          } else if (rawContent.trim().length > 0 && status === "DONE") {
            followUpSettled = true;
            state.postNoticeFollowUpPending = false;
            state.sawCompletionNotice = false;
          }
        }
      } else if (type === "GENERIC" && status === "RUNNING") {
        if (isIdleFromForeground && state.sawCompletionNotice) {
          state.postNoticeFollowUpPending = true;
        }
        const taskMatch = AGY_RUNNING_TASK_ID_PATTERN.exec(rawContent);
        if (taskMatch) {
          const taskNum = taskMatch[2];
          const descMatch = AGY_TASK_DESCRIPTION_PATTERN.exec(rawContent);
          const label = descMatch?.[1]?.trim();
          const logPath = path.join(
            this.getAgyHome(),
            "brain",
            nativeId,
            ".system_generated",
            "tasks",
            `task-${taskNum}.log`,
          );
          if (
            state.tracker.upsertTask({
              id: `shell-task-${taskNum}`,
              kind: "shell",
              ...(label ? { label: truncateTitle(label) } : {}),
              logPath,
            })
          ) {
            this.cancelledShellTasksBySession
              .get(nativeId)
              ?.delete(sanitizeTaskId("shell-task", taskNum));
            changed = true;
          }
        }
      } else if (
        type === "GENERIC" &&
        status &&
        AGY_TERMINAL_GENERIC_STATUSES.has(status)
      ) {
        // If a running `run_command` step transitions directly to a terminal
        // status (e.g. crash/cancel without a separate `SYSTEM_MESSAGE`), clear
        // `shell-task-<step_index>` proactively.
        const shellDone = state.tracker.completeTask(`shell-task-${rawStep}`, {
          kind: "shell",
        });
        if (shellDone.removed) {
          changed = true;
        }
        if (shellDone.becameEmpty) {
          becameEmpty = true;
        }
        if (status === "DONE") {
          const childId = extractAgyCreatedSubagentId(rawContent);
          if (childId) {
            state.knownSubagentIds.add(childId);
            if (
              state.tracker.upsertTask({
                id: `sub-${childId}`,
                kind: "subagent",
                logPath: `${AGY_CHILD_TRANSCRIPT_PREFIX}${childId}`,
              })
            ) {
              changed = true;
            }
          }
        }
      } else if (type === "ERROR_MESSAGE") {
        if (
          isIdleFromForeground &&
          (state.postNoticeFollowUpPending || state.sawCompletionNotice)
        ) {
          followUpSettled = true;
        }
        state.postNoticeFollowUpPending = false;
        state.sawCompletionNotice = false;
      } else if (type === "SYSTEM_MESSAGE") {
        const notice = parseAgySystemMessageNotice(rawContent);
        if (!notice) {
          continue;
        }
        if (isIdleFromForeground) {
          state.sawCompletionNotice = true;
        }
        if (notice.stopAllShellTasks) {
          const res = state.tracker.reconcileTasks([], new Set(["shell"]));
          if (res.changed) {
            changed = true;
          }
          if (res.becameEmpty) {
            becameEmpty = true;
          }
        } else if (notice.taskId) {
          const res = state.tracker.completeTask(notice.taskId, {
            kind: notice.origin === "subagent" ? "subagent" : "shell",
          });
          if (res.removed) {
            changed = true;
          }
          if (res.becameEmpty) {
            becameEmpty = true;
          }
        }
      }
    }
    if (
      sawNewStep &&
      (state.tracker.hasActiveWork() || state.postNoticeFollowUpPending)
    ) {
      state.tracker.touchActivity();
    }
    return { changed, becameEmpty, followUpSettled };
  }

  private async evaluateIdleRelease(
    nativeId: string,
  ): Promise<"release" | "defer" | "external_lock"> {
    // External ownership always wins: never keep a second writer open.
    // Re-check active turn / send admission after awaiting because `agy acp`
    // acquires `presence/<id>.lock` during our own turn; do NOT mutate
    // `backgroundTrackers` or `pendingConfigOverrides` here because the
    // controller validates idle state after `await` and performs cleanup in
    // `onRuntimeClosed`.
    if (await this.checkPresenceLocked(nativeId, true)) {
      if (
        this.managed.hasActiveTurn(nativeId) ||
        (this.sendAdmissions.get(nativeId) ?? 0) > 0
      ) {
        return "defer";
      }
      return "external_lock";
    }

    const bgState = this.backgroundTrackers.get(nativeId);
    const transcriptState = await this.inspectDiskTranscriptState(nativeId);
    let pollExhausted = false;
    if (transcriptState !== "absent") {
      let polled =
        transcriptState === "present"
          ? await this.pollSessionTail(nativeId, false).catch(() => false)
          : false;
      if (!polled && transcriptState === "present") {
        polled = await this.pollSessionTail(nativeId, false).catch(() => false);
      }
      if (!polled) {
        if (bgState) {
          bgState.consecutivePollFailures += 1;
          if (
            bgState.consecutivePollFailures < MAX_CONSECUTIVE_IDLE_POLL_FAILURES
          ) {
            return "defer";
          }
          // Bounded poll failures exhausted: allow release (unless a viewed
          // `ask_question` or tracked background work below still needs the runtime).
          pollExhausted = true;
        }
      } else if (bgState) {
        bgState.consecutivePollFailures = 0;
      }
    }

    // Closing the idle ACP process cancels ask_question while the user is reading it.
    // Keep this guard independent of transcript poll failures.
    if (
      this.viewedNativeIds.has(nativeId) &&
      this.hasPendingQuestion(nativeId)
    ) {
      return "defer";
    }

    if (
      bgState &&
      (bgState.tracker.hasActiveWork() ||
        bgState.postNoticeFollowUpPending ||
        bgState.baselineUnverified ||
        bgState.postBaselineSkippedLines)
    ) {
      const exceeded = bgState.tracker.hasActiveWork()
        ? await bgState.tracker.isInactivityCeilingExceeded()
        : this.now() - bgState.tracker.lastActivityAt >=
          this.backgroundIdleMaxMs;
      if (!exceeded) {
        return "defer";
      }
    }

    if (pollExhausted) {
      return "release";
    }

    return "release";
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
      this.subagentDescriptorCache.delete(tail.nativeId);
      this.cancelledShellTasksBySession.delete(tail.nativeId);
    }
  }
}
