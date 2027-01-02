import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";
import { StringDecoder } from "string_decoder";

import { createCliVersionCache, probeCliVersion } from "../../utils/cliSpawn";
import { logger } from "../../utils/logger";
import {
  DEFAULT_BACKGROUND_IDLE_MAX_MS,
  ManagedBackgroundTaskTracker,
  type ManagedBackgroundTaskTrackerOptions,
  PHASE1_TASK_CAPABILITIES,
  SessionTaskProjectionStore,
  activitySummariesEqual,
  deriveSessionActivitySummary,
  isNotificationExcludedSession,
  isTurnOpener,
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
import {
  TurnJournal,
  createJournalFactory,
  createTurnStarter,
} from "../turnJournal";
import {
  type AgentCapabilities,
  AgentControlError,
  type AgentInfo,
  type ApprovalAction,
  type AssistantMessagePhase,
  type AuthorizedCwdIdentity,
  type CreateSessionInput,
  type CreateSessionResult,
  type DeleteSessionOptions,
  type DriverForkSessionInput,
  type InteractionKind,
  type InteractionOption,
  type InteractionOutcome,
  type InteractionQuestion,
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
  type SessionTaskUsage,
  type StopTaskInput,
  type StopTaskResult,
  type TaskOutputResult,
  type ToolKind,
  type ToolTaskRef,
  type TurnFinishOutcome,
  type TurnFinishedEvent,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  makeSessionId,
  normalizeSessionTitle,
} from "../types";
import {
  IdleSessionConfigs,
  applySessionSelection,
  formatEffortLabel,
  mergeConfigValues,
  stripModelPricingText,
} from "./acpConfigOptions";
import { defaultIsPidAlive, isCrossOsClaudeMount } from "./claudeHookConfig";
import {
  type ClaudeControlRequestMessage,
  type ClaudePermissionSuggestion,
  ClaudePromptWriteError,
  type ClaudeResultMessage,
  ClaudeStreamClient,
  type ClaudeStreamClientOptions,
  ClaudeStreamError,
  isClaudeCliAvailable,
} from "./claudeStreamClient";
import {
  isSameDirectory,
  isWithinRoot,
  resolveExistingAnchor,
  resolveLocalRealpath,
  verifyAuthorizedDirectoryIdentity,
} from "./cwdValidation";
import {
  FORK_SOURCE_MAX_BYTES,
  O_NOFOLLOW_FLAG,
  O_NONBLOCK_FLAG,
  SAFE_NATIVE_ID_PATTERN,
  type SerializedCwdIdentity,
  assertSafeDescendantDir,
  checkExactCaseEntry,
  deriveForkTitle,
  isCrossOsStorageHome,
  mapDescendantToCanonicalRoot,
  openSafeRegularFile,
  parseSerializedCwdIdentity,
  probePidLiveness,
  readSafeBoundedTailFile,
  reverifyDirIdentity,
  serializeCwdIdentity,
  unlinkOwnedStagingFile,
} from "./pathSafety";

export { defaultIsPidAlive, isCrossOsClaudeMount, SAFE_NATIVE_ID_PATTERN };

const READ_ONLY_CLAUDE_CAPABILITIES: AgentCapabilities = {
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

const DISCOVERED_CLAUDE_CAPABILITIES: AgentCapabilities = {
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

const MANAGED_CLAUDE_CAPABILITIES: AgentCapabilities = {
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

const ATTACHED_CLAUDE_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: false,
  steerTurn: false,
  approveInteraction: true,
  interruptTurn: false,
  forkSession: false,
  renameSession: false,
  configureSession: false,
  createSession: false,
  deleteSession: false,
  queueMessage: false,
};

const CLAUDE_DELETE_CLOSE_TIMEOUT_MS = 5_000;
const CLAUDE_ACTIVITY_COALESCE_MS = 500;
const CLAUDE_IDLE_TAIL_MAX_ERRORS = 3;
const CLAUDE_TASK_NOTIFICATION_TAG_PATTERN = /^<task-notification\b/i;

const CLAUDE_CONFIG_CATALOG_TTL_MS = 60_000;

const CLAUDE_PERMISSION_MODES: readonly SessionConfigOption[] = [
  {
    value: "default",
    label: "Default",
    description: "Ask before file edits and shell commands.",
  },
  {
    value: "acceptEdits",
    label: "Accept Edits",
    description: "Auto-approve workspace file edits; ask before commands.",
  },
  {
    value: "plan",
    label: "Plan",
    description: "Plan-only mode; explore and plan before editing.",
  },
  {
    value: "auto",
    label: "Auto",
    description: "Use Claude auto-mode safety classifier for approvals.",
  },
  {
    value: "dontAsk",
    label: "Don't Ask",
    description: "Only run pre-approved tools; deny unapproved actions.",
  },
  {
    value: "bypassPermissions",
    label: "Bypass Permissions",
    description: "Skip all permission prompts automatically.",
    dangerous: true,
  },
];

const CLAUDE_VALID_PERMISSION_MODES = new Set(
  CLAUDE_PERMISSION_MODES.map((m) => m.value),
);

const CLAUDE_DEFAULT_EFFORTS: readonly SessionConfigOption[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" },
];

const CLAUDE_VALID_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function isBypassPermissionFlagRejectedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    /(?:--allow-dangerously-skip-permissions|--dangerously-skip-permissions|bypassPermissions).*(?:root|sudo|sandbox|cannot be used|not allowed|unknown option|unrecognized)/i.test(
      msg,
    ) ||
    /(?:unknown option|unrecognized option|cannot be used with root|root\/sudo privileges).*(?:dangerously-skip-permissions|bypassPermissions)/i.test(
      msg,
    )
  );
}

function parseClaudeInitModels(
  raw: Record<string, unknown>,
): SessionConfigOption[] {
  const rawModels = Array.isArray(raw.models) ? raw.models : [];
  const out: SessionConfigOption[] = [];
  const seen = new Set<string>();
  for (const item of rawModels) {
    const rec = asRecord(item);
    if (!rec) {
      continue;
    }
    const rawValue = asString(rec.value);
    const resolvedModel = asString(rec.resolvedModel);
    // Always prefer the concrete `resolvedModel` ID (including for `"default"`)
    // so dropdown values align cleanly with persisted JSONL `message.model`
    // records and `set_model` responses without creating duplicate options.
    const value = resolvedModel ?? rawValue;
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    const displayName = asString(rec.displayName) ?? value;
    const label =
      rawValue === "default" && resolvedModel
        ? `Default (${resolvedModel})`
        : displayName;
    const description = stripModelPricingText(asString(rec.description));
    const hasExplicitEfforts =
      Array.isArray(rec.supportedEffortLevels) || rec.supportsEffort === false;
    const rawEfforts = Array.isArray(rec.supportedEffortLevels)
      ? rec.supportedEffortLevels.filter(
          (e): e is string => typeof e === "string" && e.length > 0,
        )
      : [];
    out.push({
      value,
      label,
      ...(description ? { description } : {}),
      ...(hasExplicitEfforts ? { supportedEfforts: rawEfforts } : {}),
    });
  }
  return out;
}

function extractClaudeRecordConfig(
  rec: Record<string, unknown>,
): SessionConfig {
  const config: SessionConfig = {};
  const type = asString(rec.type);
  if (type !== "user" && type !== "assistant") {
    return config;
  }
  const pm = asString(rec.permissionMode);
  if (pm) {
    config.permissionMode = pm;
  }
  const effort = asString(rec.effort);
  if (effort) {
    config.effort = effort;
  }
  const msg = asRecord(rec.message);
  const rawModel = asString(msg?.model) ?? asString(rec.requestedModel);
  if (rawModel && rawModel !== "<synthetic>") {
    config.model = rawModel;
  }
  return config;
}

const RUNNING_RECENCY_MS = 2 * 60 * 1000;
const WATCH_DEBOUNCE_MS = 150;
const FALLBACK_POLL_MS = 2_000;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_MANAGED_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_HOOK_HOLD_TIMEOUT_MS = 290_000;
const HOOK_FOLLOWUP_POLL_DELAY_MS = 200;
const MAX_PENDING_HOOK_INTERACTIONS = 32;
const MAX_WATCHED_PROJECT_DIRS = 16;
const MAX_TITLE_LENGTH = MAX_SESSION_TITLE_LENGTH;
const HEAD_SCAN_CHUNK_BYTES = 64 * 1024;
const HEAD_SCAN_MAX_BYTES = 512 * 1024;
const TAIL_SCAN_BYTES = 64 * 1024;
const REVERSE_TITLE_SCAN_CHUNK_BYTES = 256 * 1024;
const REVERSE_TITLE_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const OWNED_SPAWN_WINDOW_MS = 2_000;
const OWNED_SPAWN_UPPER_WINDOW_MS = 10_000;

const BUSY_LOCK_REASON = "Open in another Claude Code window — live watch only";
const ATTACHED_LOCK_REASON =
  "External Claude session — approve prompts above, or close it to send messages";
const CLI_MISSING_REASON = "Claude CLI not found on PATH — live watch only";
const CROSS_OS_MOUNT_WARNING =
  "Claude home is on a cross-OS mount — interactive control disabled (live watch only)";

const JSONL_FILE_PATTERN = /\.jsonl$/i;
const LOCAL_COMMAND_TAG_PATTERN =
  /^<(?:local-command-[a-z-]+|command-(?:name|message|args))\b/i;
const INTERRUPTED_USER_MARKER_PATTERN =
  /^\[Request interrupted by user(?:\s+for tool use)?\]$/i;

export interface ClaudeSessionPidRecord {
  pid: number;
  sessionId: string;
  cwd?: string;
  startedAt?: number;
  status?: string;
  entrypoint?: string;
  pidDomain?: string;
}

export interface ClaudeExternalPermissionHookPayload {
  session_id: string;
  transcript_path?: string;
  cwd?: string;
  prompt_id?: string;
  permission_mode?: string;
  hook_event_name: "PermissionRequest";
  tool_name: string;
  tool_input?: Record<string, unknown>;
  permission_suggestions?: unknown[];
  /** True when `X-Agent-Maestro-Managed: 1` was sent by an AM-spawned child. */
  isManagedByAgentMaestro?: boolean;
}

export interface ClaudeDriverOptions {
  /** Override `<claudeHome>` directory resolution (defaults to CLAUDE_CONFIG_DIR or ~/.claude). */
  getClaudeHome?: () => string;
  /** Override current time for deterministic tests. */
  now?: () => number;
  /** Override platform for deterministic cross-OS tests. */
  platform?: NodeJS.Platform;
  /** Override watch debounce interval (default 150ms). */
  watchDebounceMs?: number;
  /** Override fallback poll interval (default 2000ms). */
  fallbackPollMs?: number;
  /** Override managed child idle timeout before releasing (default 60_000ms). */
  managedIdleTimeoutMs?: number;
  /** Override server-side external hook hold timeout (default 290_000ms). */
  hookHoldTimeoutMs?: number;
  /** Override follow-up tail poll delay after hook admission (default 200ms). */
  hookFollowUpPollDelayMs?: number;
  /** Override maximum concurrent admitted + in-flight hooks (default 32). */
  maxPendingHookInteractions?: number;
  /** Callback returning whether Away Mode is effectively active (`preference && globalClients > 0`). */
  isAwayModeActive?: () => boolean;
  /** Callback returning the current monotonic hook secret generation. */
  getHookSecretGeneration?: () => number;
  /** Callback notifying SessionHub when pending interactions settle so idle watchers can wind down. */
  onPendingInteractionsChanged?: () => void;
  /** Override `claude` executable path/name (default "claude"). */
  claudeCommand?: string;
  /** Override CLI availability probe (for unit tests). */
  checkCliAvailable?: () => Promise<boolean>;
  /** Override CLI version probe (for unit tests). */
  getCliVersion?: () => Promise<string | undefined>;
  /** Override OS PID liveness probe (for unit tests). */
  isPidAlive?: (pid: number) => boolean;
  /** Override ClaudeStreamClient factory (for unit tests). */
  createStreamClient?: (
    options: ClaudeStreamClientOptions,
  ) => ClaudeStreamClient;
  /**
   * Checks whether `canonicalCwd` is inside an actively trusted local (`file://`)
   * VS Code workspace folder (wired from `vscode.workspace.isTrusted` in ProxyServer).
   */
  isTrustedWorkspacePath?: (canonicalCwd: string) => Promise<boolean>;
  /** Override `os.homedir()` for deterministic profile/trust tests. */
  getHomedir?: () => string;
  /** Override `/tmp` root directory for deterministic Linux task log tests. */
  getTmpDir?: () => string;
  /** Override `process.getuid()` for deterministic Linux task log ownership tests. */
  getUid?: () => number | undefined;
  /** Override background-task inactivity ceiling (default 30 min; for unit tests). */
  backgroundIdleMaxMs?: number;
  /** Override task log file stat probe (for unit tests). */
  probeTaskLogActivity?: ManagedBackgroundTaskTrackerOptions["probeLogActivity"];
  /** Optional `JsonlTailer` limits (for unit tests exercising oversized transcripts). */
  tailerOptions?: JsonlTailerOptions;
}

interface IndexedFile {
  lastMessageId?: string;
  filePath: string;
  nativeId: string;
  mtimeMs: number;
  size: number;
  lastTurnSignal?: "running" | "idle";
  hasExplicitSource: boolean;
  observedQuestionFingerprint?: string;
  resolvedQuestions?: Map<string, string>;
  forkedFrom?: string;
  forkSafeMode?: string;
  forkExplicitMode?: string;
  forkCwdIdentity?: AuthorizedCwdIdentity;
  hasPostForkTurn: boolean;
  diskUnknownCount?: number;
  session: UnifiedSession;
}

interface CachedProjectDir {
  dirMtimeMs: number;
  files: Array<{ filePath: string; nativeId: string; mtimeMs: number }>;
}

interface ActiveTailState {
  filePath: string;
  nativeId: string;
  tailer: JsonlTailer;
  normalizer: ClaudeTranscriptNormalizer;
  journal: TurnJournal;
  events: UnifiedEvent[];
  session: UnifiedSession;
  lastTurnSignal?: "running" | "idle";
  lastMtimeMs: number;
  lastSize: number;
  /** True after at least one `readNewLines()` succeeded (guards against overwriting indexed metadata with an empty placeholder). */
  initialized: boolean;
  reading: Promise<boolean> | null;
  pendingRead: boolean;
  pendingEmit: boolean;
}

interface ClaudeLiveTaskMeta {
  id: string;
  nativeTaskId: string;
  kind: SessionTaskKind;
  /** Raw `task_type` reported by Claude Code (`local_bash`, `local_agent`, etc.). */
  nativeTaskType?: string;
  /** Snapshot `revision` at which this live invocation was launched/relaunched (used to reject stale Stop clicks targeting a reused task ID from an earlier invocation). */
  launchedAtRevision?: number;
  label?: string;
  detail?: string;
  resultSummary?: string;
  originCallId?: string;
  state: SessionTaskState;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  exitCode?: number;
  usage?: SessionTaskUsage;
}

interface ClaudeSubagentMetaInfo {
  agentType?: string;
  description?: string;
  model?: string;
}

interface ClaudeRuntimeState {
  journal?: TurnJournal;
  nativeId: string;
  client: ClaudeStreamClient;
  connSeq: number;
  spawnedAtMs: number;
  cwd: string;
  status: SessionStatus;
  interruptRequested: boolean;
  /** True while `sendMessage` is flushing deferred config overrides before writing the prompt. */
  dispatching?: boolean;
  /** True only while `sendMessage` is actively writing a human prompt frame (never set during config flushing so autonomous wake-ups during config RPCs are still tracked). */
  sendingHumanTurn?: boolean;
  /** UUID of the active human turn dispatched by Agent Maestro (used to ignore unrelated background results). */
  activeUserMessageUuid?: string;
  /** True after a human turn or background task notification has completed on this runtime, distinguishing autonomous wake-up `system/init` from initial human-turn `system/init`. */
  hadPriorTurnOrTaskEvent?: boolean;
  idleTimer?: NodeJS.Timeout;
  /** Monotonic generation incremented whenever `idleTimer` is cleared or rescheduled so superseded async release callbacks abort cleanly. */
  idleScheduleSeq: number;
  idleReleaseInFlight?: boolean;
  idleMessageId?: string;
  backgroundTasks: ManagedBackgroundTaskTracker;
  /** Live metadata collected from Claude stream-json task frames keyed by canonical `SessionTask.id`. */
  liveTaskMeta: Map<string, ClaudeLiveTaskMeta>;
  /** Launch `tool_use_id`s already superseded by a newer invocation of the same task ID. */
  supersededTaskCallIds: Set<string>;
  /** Launch `tool_use_id`s that already received a live terminal notification (handles completion-before-launch). */
  completedTaskCallIds: Set<string>;
  /**
   * High-water byte offset in the session JSONL transcript already consumed by
   * this runtime (0 for newly created sessions, initial file size for resumed
   * sessions). Survives `stopWatching()` tail reconstruction so pre-runtime
   * lines are ignored while Turn 1 and post-disconnect appends are reconciled.
   */
  diskReadFloorOffset: number;
  /** Monotonic turn epoch on this runtime (incremented when a new human or autonomous turn starts) so authoritative `background_tasks_changed` snapshots only supersede disk `turn_duration` within the same turn epoch. */
  turnEpoch: number;
  /** Turn epoch of the most recent authoritative `system/background_tasks_changed` snapshot. */
  authoritativeBgSnapshotTurnEpoch?: number;
  /**
   * Producer timestamp (ms) of the most recent authoritative live
   * `system/background_tasks_changed` frame (`written_at` / `timestamp`), when
   * supplied by the CLI.
   */
  authoritativeBgSnapshotTimestampMs?: number;
  /**
   * Producer timestamp (ms) of the latest observed turn boundary (producer
   * `written_at`/`timestamp` on autonomous `system/init` / `assistant` frames,
   * or `sendMessage` dispatch time). Autonomous stdout frames never stamp
   * receipt-time `this.now()` here so buffered stdout arriving after a
   * current-turn disk write cannot discard valid counts.
   */
  liveBgEvidenceWatermarkMs?: number;
  /**
   * Highest disk `turn_duration` timestamp (ms) already observed past
   * `diskReadFloorOffset`, used as a floor when an unstamped
   * `system/background_tasks_changed` snapshot arrives so a delayed prior-turn
   * `turn_duration` (with an older or equal timestamp) cannot restore cleared
   * counts while a newer turn's `turn_duration` is still honored.
   */
  lastObservedDiskTurnDurationMs?: number;
  /**
   * Highest `diskTurnOpenersObserved` count reached at the time of the most
   * recent authoritative `system/background_tasks_changed` snapshot that did
   * NOT carry a producer timestamp (`written_at`/`timestamp`), or `undefined`
   * when none is active (cleared whenever a producer-timestamped snapshot
   * supersedes it).
   */
  diskTurnOpenersAtLastUnstampedBgSnapshot?: number;
  /** Total disk turn openers observed past `diskReadFloorOffset` during this runtime lifetime. */
  diskTurnOpenersObserved: number;
  /** Turn epoch of the most recent unstamped `system/background_tasks_changed` snapshot. */
  unstampedBgSnapshotTurnEpoch?: number;
  /**
   * Disk `turn_duration` timestamp (ms) floor captured when an unstamped
   * `system/background_tasks_changed` arrived (if at least one `turn_duration`
   * had already been read from disk).
   */
  unstampedBgSnapshotDiskTimestampFloorMs?: number;
  /** Consecutive idle-release transcript refresh failures (bounded retry before releasing an unverified runtime). */
  idleTailErrorCount?: number;
  /** Latched to `true` if this Claude CLI version rejects `stop_task` as unsupported. */
  stopTaskUnsupported?: boolean;
  activityEmitTimer?: NodeJS.Timeout;
  lastEmittedActivity?: SessionActivitySummary;
}

interface ClaudeChildTaskTail {
  key: string;
  parentNativeId: string;
  agentId: string;
  taskId: string;
  filePath?: string;
  fileId?: { dev: bigint | number; ino: bigint | number };
  tailer?: JsonlTailer;
  normalizer: ClaudeTranscriptNormalizer;
  journal: TurnJournal;
  events: UnifiedEvent[];
  lastMtimeMs: number;
  lastSize: number;
  polling?: Promise<void>;
  initHolders: number;
  listeners: Set<(event: SessionStreamEvent) => void>;
  pollTimer?: NodeJS.Timeout;
  taskProjection: SessionTaskProjectionStore;
}

interface PendingManagedInteractionEntry {
  source: "managed";
  pending: PendingInteraction;
  nativeId: string;
  client: ClaudeStreamClient;
  controlRequestId: string;
  toolName: string;
  originalInput: Record<string, unknown>;
  sessionSuggestions: ClaudePermissionSuggestion[];
  questionTextById?: Map<string, string>;
}

interface PendingHookInteractionEntry {
  source: "hook";
  pending: PendingInteraction;
  nativeId: string;
  authSecretGeneration: number;
  toolName: string;
  /** Retained only for `AskUserQuestion` (needed for `updatedInput`). */
  originalInput?: Record<string, unknown>;
  inputFingerprint: string;
  sessionSuggestions: ClaudePermissionSuggestion[];
  questionTextById?: Map<string, string>;
  matchedCallId?: string;
  matchedTurnId?: string;
  preExistingResultCallIds: Set<string>;
  /** Number of identical-key sibling hooks settled via Podium while this hook remained pending. */
  settledSiblingCount: number;
  baselineSeq: number;
  settle: (
    decision: Record<string, unknown> | null,
    outcome: InteractionOutcome,
  ) => void;
  deadlineTimer: NodeJS.Timeout;
  followUpPollTimer?: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

type PendingClaudeInteractionEntry =
  PendingManagedInteractionEntry | PendingHookInteractionEntry;

interface InflightHookAdmission {
  nativeId: string;
  authSecretGeneration: number;
  toolName: string;
  inputFingerprint: string;
  settledSiblingCount: number;
  cancelled: boolean;
  cancel: () => void;
  deadlineTimer: NodeJS.Timeout;
  cleanupAbort?: () => void;
  resolveOuter: (response: Record<string, unknown> | null) => void;
}

interface LockInfo {
  state: SessionLockState;
  reason?: string;
}

interface ExternalOwnerInfo {
  pid: number;
  status?: string;
  entrypoint?: string;
  crossOs: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function truncateTitle(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_TITLE_LENGTH) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_TITLE_LENGTH - 1)}…`;
}

function basenameFromPath(filePath: string): string {
  const cleaned = filePath.replace(/[/\\]+$/, "");
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

function trimSummary(text: string, max = 72): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= max) {
    return compact;
  }
  return `${compact.slice(0, max - 1)}…`;
}

function normalizeSource(entrypoint: unknown): string {
  const raw = asString(entrypoint)?.trim().toLowerCase();
  if (!raw) {
    return "cli";
  }
  if (raw.includes("desktop")) {
    return "desktop";
  }
  if (raw.includes("vscode") || raw.includes("ide")) {
    return "vscode";
  }
  if (raw === "sdk-cli" || raw === "sdk") {
    return "sdk";
  }
  return raw;
}

function extractUserText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (!rec) {
      continue;
    }
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function extractToolResultOutput(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const rec = asRecord(item);
      if (rec?.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      } else if (typeof item === "string") {
        parts.push(item);
      }
    }
    return parts.join("\n");
  }
  if (content !== undefined && content !== null) {
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return "";
}

const CLAUDE_TASK_COMPANION_TOOLS = new Set([
  "taskstop",
  "taskoutput",
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
  "monitor",
  "croncreate",
  "crondelete",
  "cronlist",
]);

function classifyClaudeTool(
  name: string,
  input: unknown,
): { kind: ToolKind; summary?: string } {
  const rec = asRecord(input);
  const lower = name.toLowerCase();

  if (lower === "bash" || lower === "powershell") {
    const cmd = asString(rec?.command);
    const desc = asString(rec?.description);
    return {
      kind: "command",
      summary: desc ? trimSummary(desc) : cmd ? trimSummary(cmd) : undefined,
    };
  }

  if (lower === "read") {
    const filePath = asString(rec?.file_path) ?? asString(rec?.path);
    return {
      kind: "file_read",
      summary: filePath ? `Read ${basenameFromPath(filePath)}` : undefined,
    };
  }

  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "write" ||
    lower === "notebookedit"
  ) {
    const filePath =
      asString(rec?.file_path) ??
      asString(rec?.notebook_path) ??
      asString(rec?.path);
    const verb = lower === "write" ? "Write" : "Edit";
    return {
      kind: "file_edit",
      summary: filePath ? `${verb} ${basenameFromPath(filePath)}` : undefined,
    };
  }

  if (lower === "grep" || lower === "glob" || lower === "toolsearch") {
    const pattern =
      asString(rec?.pattern) ?? asString(rec?.query) ?? asString(rec?.path);
    return {
      kind: "search",
      summary: pattern ? `Search ${trimSummary(pattern, 50)}` : undefined,
    };
  }

  if (lower === "websearch" || lower === "webfetch") {
    const q = asString(rec?.query) ?? asString(rec?.url);
    return {
      kind: "web",
      summary: q ? trimSummary(q, 60) : undefined,
    };
  }

  if (lower === "agent" || lower === "task" || lower === "skill") {
    const label =
      asString(rec?.description) ?? asString(rec?.skill) ?? asString(rec?.name);
    return {
      kind: "subagent",
      summary: label ? trimSummary(label, 60) : undefined,
    };
  }

  if (CLAUDE_TASK_COMPANION_TOOLS.has(lower)) {
    const detail =
      asString(rec?.description) ??
      asString(rec?.subject) ??
      asString(rec?.prompt) ??
      asString(rec?.cron) ??
      asString(rec?.task_id) ??
      asString(rec?.taskId);
    return {
      kind: "other",
      ...(detail ? { summary: trimSummary(detail, 60) } : {}),
    };
  }

  if (lower.startsWith("mcp__")) {
    return {
      kind: "mcp",
      summary: trimSummary(name.slice("mcp__".length).replace(/__/g, "."), 60),
    };
  }

  return { kind: "other" };
}

function isClaudeTaskNotificationRecord(
  rec: Record<string, unknown>,
  text?: string,
): boolean {
  const originKind = asString(asRecord(rec.origin)?.kind)?.toLowerCase();
  if (
    originKind === "task-notification" ||
    originKind === "task_notification"
  ) {
    return true;
  }
  const turnOrigin = asString(rec.turnOrigin)?.toLowerCase();
  if (
    turnOrigin === "task_notification" ||
    turnOrigin === "task-notification"
  ) {
    return true;
  }
  if (text && CLAUDE_TASK_NOTIFICATION_TAG_PATTERN.test(text.trim())) {
    return true;
  }
  return false;
}

function extractXmlTagText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i").exec(xml);
  const value = match?.[1]?.trim();
  return value || undefined;
}

function normalizeClaudeTaskNoticeStatus(
  raw: string | undefined,
): SessionTaskState | undefined {
  switch (raw?.trim().toLowerCase()) {
    case "completed":
    case "done":
    case "success":
      return "completed";
    case "stopped":
    case "killed":
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "failed":
    case "error":
      return "failed";
    case "running":
    case "in_progress":
      return "running";
    default:
      return undefined;
  }
}

function extractClaudeExitCodeFromSummary(summary: string): number | undefined {
  const match = /\bexit\s+code\s+(-?\d+)\b/i.exec(summary);
  if (!match?.[1]) {
    return undefined;
  }
  const code = Number.parseInt(match[1], 10);
  return Number.isInteger(code) ? code : undefined;
}

function claudeCanonicalTaskId(kind: SessionTaskKind, rawId: string): string {
  const prefix =
    kind === "subagent" ? "sub" : kind === "timer" ? "timer" : "shell";
  return sanitizeTaskId(prefix, rawId);
}

function parseClaudeTaskNotification(text: string): {
  taskId?: string;
  toolUseId?: string;
  status?: SessionTaskState;
  summary: string;
  resultSummary?: string;
  exitCode?: number;
  origin: "background_task" | "subagent";
} {
  const taskId = extractXmlTagText(text, "task-id");
  const toolUseId = extractXmlTagText(text, "tool-use-id");
  const status = normalizeClaudeTaskNoticeStatus(
    extractXmlTagText(text, "status"),
  );
  const rawSummary = extractXmlTagText(text, "summary");
  const rawResult = extractXmlTagText(text, "result");
  const fallback = text
    .replace(/<\/?task-notification[^>]*>/gi, "")
    .replace(/<[^>]+>[^<]*<\/[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const summary = rawSummary || fallback || "Background task update";
  const exitCode = extractClaudeExitCodeFromSummary(summary);
  let isSubagent: boolean;
  if (taskId !== undefined && /^a[0-9a-z]+$/i.test(taskId)) {
    isSubagent = true;
  } else if (taskId !== undefined && /^b[0-9a-z]+$/i.test(taskId)) {
    isSubagent = false;
  } else {
    isSubagent = /\bsubagent\b|\bagent\b/i.test(summary);
  }
  const resultSummary = truncateTaskMultiline(
    rawResult || (isSubagent ? rawSummary : undefined),
    2000,
  );
  return {
    ...(taskId ? { taskId } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(status ? { status } : {}),
    summary,
    ...(resultSummary ? { resultSummary } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    origin: isSubagent ? "subagent" : "background_task",
  };
}

function getClaudeToolUseResultRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return asRecord(rec.toolUseResult) ?? asRecord(rec.tool_use_result);
}

function isClaudeToolUseResultBackgrounded(
  toolUseResult: Record<string, unknown> | undefined,
): boolean {
  if (!toolUseResult) {
    return false;
  }
  if (
    toolUseResult.isAsync === true ||
    toolUseResult.is_async === true ||
    toolUseResult.backgrounded === true ||
    Boolean(
      (
        asString(toolUseResult.backgroundTaskId) ??
        asString(toolUseResult.background_task_id)
      )?.trim(),
    )
  ) {
    return true;
  }
  const status = asString(toolUseResult.status)?.toLowerCase();
  return status === "async_launched" || status === "forked";
}

function extractClaudeToolUseResultTaskEvidence(
  toolUseResult: Record<string, unknown> | undefined,
): {
  shellTaskId?: string;
  timerId?: string;
  shellLogPath?: string;
  agentId?: string;
  agentLabel?: string;
} {
  if (!toolUseResult) {
    return {};
  }
  const shellTaskId = (
    asString(toolUseResult.backgroundTaskId) ??
    asString(toolUseResult.background_task_id)
  )?.trim();
  const timerId = asString(toolUseResult.id)?.trim();
  const shellLogPath = (
    asString(toolUseResult.backgroundOutputPath) ??
    asString(toolUseResult.background_output_path) ??
    asString(toolUseResult.outputFile) ??
    asString(toolUseResult.output_file)
  )?.trim();
  const agentId = (
    asString(toolUseResult.agentId) ?? asString(toolUseResult.agent_id)
  )?.trim();
  const agentLabel = asString(toolUseResult.description)?.trim();
  return {
    ...(shellTaskId ? { shellTaskId } : {}),
    ...(timerId ? { timerId } : {}),
    ...(shellLogPath ? { shellLogPath } : {}),
    ...(agentId ? { agentId } : {}),
    ...(agentLabel ? { agentLabel } : {}),
  };
}

interface ClaudeRuntimeDiskEvidence {
  shellLogPaths: Array<{ taskId: string; logPath: string }>;
  pendingBackgroundAgentCount?: number;
  pendingBackgroundAgentTimestampMs?: number;
  /** Snapshot of `runtime.diskTurnOpenersObserved` at the point the latest `turn_duration` line was observed. */
  pendingBackgroundAgentDiskOpenerCount?: number;
}

function parseClaudeProducerTimestampMs(
  rec: Record<string, unknown>,
): number | undefined {
  const raw = asString(rec.written_at) ?? asString(rec.timestamp);
  if (!raw) {
    return undefined;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseClaudeEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function parseClaudeNonNegativeDurationMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function extractClaudeDiskLineEvidence(
  line: string,
  out: ClaudeRuntimeDiskEvidence,
): void {
  const trimmed = line.trim();
  if (
    !trimmed ||
    (!trimmed.includes("backgroundOutputPath") &&
      !trimmed.includes("background_output_path") &&
      !trimmed.includes("outputFile") &&
      !trimmed.includes("output_file") &&
      !trimmed.includes("pendingBackgroundAgentCount"))
  ) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const rec = asRecord(parsed);
  if (!rec || rec.isSidechain === true) {
    return;
  }
  const type = asString(rec.type);
  if (type === "system" && asString(rec.subtype) === "turn_duration") {
    const pending = rec.pendingBackgroundAgentCount;
    if (typeof pending === "number" && Number.isFinite(pending)) {
      out.pendingBackgroundAgentCount = Math.max(0, Math.floor(pending));
      const tsStr = asString(rec.timestamp);
      const tsMs = tsStr ? Date.parse(tsStr) : Number.NaN;
      if (Number.isFinite(tsMs)) {
        out.pendingBackgroundAgentTimestampMs = tsMs;
      }
    }
    return;
  }
  if (type === "user") {
    const evidence = extractClaudeToolUseResultTaskEvidence(
      getClaudeToolUseResultRecord(rec),
    );
    if (evidence.shellTaskId && evidence.shellLogPath) {
      out.shellLogPaths.push({
        taskId: evidence.shellTaskId,
        logPath: evidence.shellLogPath,
      });
    }
  }
}

function isClaudeTerminalTaskStatus(status: string | undefined): boolean {
  switch (status?.trim().toLowerCase()) {
    case "completed":
    case "killed":
    case "stopped":
    case "failed":
    case "cancelled":
    case "canceled":
      return true;
    default:
      return false;
  }
}

function inferClaudeTaskKindFromFrame(
  taskId: string,
  message: Record<string, unknown>,
): "shell" | "subagent" | undefined {
  const taskType = (
    asString(message.task_type) ?? asString(asRecord(message.patch)?.task_type)
  )
    ?.trim()
    .toLowerCase();
  if (taskType === "local_agent" || taskType === "subagent") {
    return "subagent";
  }
  if (taskType === "local_bash" || taskType === "shell") {
    return "shell";
  }
  if (/^a[0-9a-z]+$/i.test(taskId)) {
    return "subagent";
  }
  if (/^b[0-9a-z]+$/i.test(taskId)) {
    return "shell";
  }
  return undefined;
}

async function defaultProbeClaudeTaskLog(
  logPath: string,
): Promise<{ size: number; mtimeMs: number } | undefined> {
  try {
    const st = await fsPromises.lstat(logPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return undefined;
    }
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  }
}

function isInterruptedUserText(text: string): boolean {
  return INTERRUPTED_USER_MARKER_PATTERN.test(text.trim());
}

function isLocalCommandBoilerplate(text: string): boolean {
  return LOCAL_COMMAND_TAG_PATTERN.test(text.trim());
}

export function isForeignPidDomain(
  pidDomain: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!pidDomain) {
    return false;
  }
  const sep = pidDomain.indexOf(":");
  if (sep <= 0) {
    return false;
  }
  const prefix = pidDomain.slice(0, sep).toLowerCase();
  if (platform === "linux") {
    return prefix !== "linux";
  }
  if (platform === "darwin") {
    return prefix !== "darwin" && prefix !== "macos";
  }
  if (platform === "win32") {
    return prefix !== "win32" && prefix !== "windows";
  }
  return prefix !== platform;
}

export function inferDiscoveredClaudeStatus(
  owner: ExternalOwnerInfo | undefined,
  lastTurnSignal: "running" | "idle" | undefined,
  mtimeMs: number,
  nowMs: number,
): SessionStatus {
  if (!owner) {
    return "idle";
  }
  if (!owner.crossOs) {
    if (owner.status === "busy") {
      return "running";
    }
    if (owner.status === "idle") {
      return "idle";
    }
  }
  if (lastTurnSignal === "idle") {
    return "idle";
  }
  return nowMs - mtimeMs < RUNNING_RECENCY_MS ? "running" : "idle";
}

function classifyApprovalKind(toolName: string): InteractionKind {
  const lower = toolName.toLowerCase();
  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "write" ||
    lower === "notebookedit"
  ) {
    return "file_change_approval";
  }
  return "command_approval";
}

function extractApprovalDetails(
  toolName: string,
  input: Record<string, unknown>,
  description: string | undefined,
): {
  title: string;
  command?: string;
  detail?: string;
  reason?: string;
} {
  const lower = toolName.toLowerCase();
  if (lower === "bash" || lower === "powershell") {
    const command = asString(input.command);
    const reason = description ?? asString(input.description);
    return {
      title: "Approve command execution",
      ...(command ? { command } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "write" ||
    lower === "notebookedit"
  ) {
    const filePath =
      asString(input.file_path) ??
      asString(input.notebook_path) ??
      asString(input.path);
    return {
      title: `Approve ${toolName}`,
      ...(filePath ? { detail: filePath } : {}),
      ...(description ? { reason: description } : {}),
    };
  }

  let preview: string | undefined;
  if (Object.keys(input).length > 0) {
    try {
      const serialized = JSON.stringify(input, null, 2);
      preview =
        serialized.length > 500 ? `${serialized.slice(0, 500)}\n…` : serialized;
    } catch {
      // Ignore non-serializable input.
    }
  }

  return {
    title: `Approve tool: ${toolName}`,
    ...(preview ? { detail: preview } : {}),
    reason: description ?? `Claude wants to run ${toolName}`,
  };
}

function filterSessionScopedSuggestions(
  raw: unknown,
): ClaudePermissionSuggestion[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: ClaudePermissionSuggestion[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.type !== "string") {
      continue;
    }
    if (rec.destination === "session") {
      out.push(rec as ClaudePermissionSuggestion);
    }
  }
  return out;
}

function formatSessionSuggestionRules(
  suggestions: ClaudePermissionSuggestion[],
): string[] {
  if (suggestions.length === 0) {
    return [];
  }
  const parts: string[] = [];
  for (const s of suggestions) {
    if (s.type === "setMode" && typeof s.mode === "string") {
      parts.push(`setMode ${s.mode}`);
      continue;
    }
    if (
      (s.type === "addRules" ||
        s.type === "replaceRules" ||
        s.type === "removeRules") &&
      Array.isArray(s.rules)
    ) {
      const behavior = asString(s.behavior);
      const prefix =
        s.type === "removeRules"
          ? behavior
            ? `remove ${behavior}`
            : "remove"
          : s.type === "replaceRules"
            ? behavior
              ? `replace with ${behavior}`
              : "replace"
            : (behavior ?? "allow");
      const formattedRules: string[] = [];
      for (const r of s.rules) {
        const rec = asRecord(r);
        const toolName = asString(rec?.toolName);
        const ruleContent = asString(rec?.ruleContent);
        if (toolName) {
          formattedRules.push(
            ruleContent
              ? `${prefix} ${toolName}(${ruleContent})`
              : `${prefix} ${toolName}`,
          );
        } else {
          try {
            formattedRules.push(`${prefix} ${JSON.stringify(r)}`);
          } catch {
            formattedRules.push(`${prefix} rule`);
          }
        }
      }
      if (formattedRules.length > 0) {
        parts.push(...formattedRules);
      } else {
        parts.push(
          behavior ? `${s.type}(${behavior}, empty)` : `${s.type}(empty)`,
        );
      }
      continue;
    }
    if (
      (s.type === "addDirectories" || s.type === "removeDirectories") &&
      Array.isArray(s.directories)
    ) {
      const dirs = s.directories.filter(
        (d): d is string => typeof d === "string" && d.length > 0,
      );
      if (dirs.length > 0) {
        const verb =
          s.type === "removeDirectories" ? "remove dir" : "allow dir";
        parts.push(`${verb} ${dirs.join(", ")}`);
        continue;
      }
    }
    try {
      const detail = Object.fromEntries(
        Object.entries(s).filter(([k]) => k !== "type" && k !== "destination"),
      );
      parts.push(
        Object.keys(detail).length > 0
          ? `${s.type} ${JSON.stringify(detail)}`
          : s.type,
      );
    } catch {
      parts.push(s.type);
    }
  }
  return parts;
}

function summarizeSessionSuggestions(
  suggestions: ClaudePermissionSuggestion[],
): { summary?: string; rules?: string[] } {
  const parts = formatSessionSuggestionRules(suggestions);
  if (parts.length === 0) {
    return {};
  }
  const joined = parts.join(" · ");
  const summary = joined.length > 140 ? `${joined.slice(0, 139)}…` : joined;
  return { summary, rules: parts };
}

function canonicalizeValue(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, seen));
  }
  const rec = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(rec).sort()) {
    const v = rec[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v, seen);
    }
  }
  return sorted;
}

function fingerprintToolInput(input: unknown): string {
  try {
    const canonical = JSON.stringify(canonicalizeValue(input ?? {}));
    return createHash("sha256").update(canonical).digest("hex");
  } catch {
    return createHash("sha256").update(String(input)).digest("hex");
  }
}

function parseAskUserQuestions(raw: unknown): {
  questions: InteractionQuestion[];
  questionTextById: Map<string, string>;
} {
  const questions: InteractionQuestion[] = [];
  const questionTextById = new Map<string, string>();
  if (!Array.isArray(raw)) {
    return { questions, questionTextById };
  }

  for (let i = 0; i < raw.length; i++) {
    const rec = asRecord(raw[i]);
    if (!rec) {
      continue;
    }
    const id = String(i);
    const questionText = asString(rec.question) ?? "";
    const header = asString(rec.header) ?? "Question";
    const multiSelect = Boolean(rec.multiSelect);
    const options: InteractionOption[] = [];

    if (Array.isArray(rec.options)) {
      for (let j = 0; j < rec.options.length; j++) {
        const opt = asRecord(rec.options[j]);
        if (!opt) {
          continue;
        }
        const label = asString(opt.label) ?? `Option ${j + 1}`;
        const description = asString(opt.description);
        options.push({
          id: label,
          label,
          ...(description ? { description } : {}),
        });
      }
    }

    questionTextById.set(id, questionText);
    questions.push({
      id,
      header,
      question: questionText,
      options,
      multiSelect,
      allowCustomAnswer: true,
    });
  }

  return { questions, questionTextById };
}

function claudeQuestionCall(
  content: unknown,
): { callId: string; inputFingerprint: string } | undefined {
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    if (
      block?.type === "tool_use" &&
      readQuestions("claude", block.name, block.input)
    ) {
      const callId = asString(block.id);
      if (callId) {
        return {
          callId,
          inputFingerprint: fingerprintToolInput(block.input),
        };
      }
    }
  }
  return;
}

function isQualifyingClaudeTurnRecord(rec: Record<string, unknown>): boolean {
  if (rec.isSidechain === true) {
    return false;
  }
  if (rec.type === "assistant") {
    return true;
  }
  if (
    rec.type === "user" &&
    rec.isMeta !== true &&
    rec.isCompactSummary !== true
  ) {
    const text = extractUserText(asRecord(rec.message)?.content).trim();
    if (isClaudeTaskNotificationRecord(rec, text)) {
      return false;
    }
    return true;
  }
  return false;
}

export interface ClaudeDiskTaskProjection {
  id: string;
  kind: SessionTaskKind;
  nativeTaskId: string;
  label: string;
  detail?: string;
  resultSummary?: string;
  originCallId?: string;
  state: SessionTaskState;
  startedAt?: string;
  endedAt?: string;
  /** Original producer timestamp (ms) directly from the terminal JSONL record, undefined when the record was unstamped and `endedAt` used a fallback timestamp. */
  endedAtProducerMs?: number;
  durationMs?: number;
  exitCode?: number;
}

/**
 * Stateful line-by-line normalizer for a Claude Code session JSONL file.
 */
export class ClaudeTranscriptNormalizer {
  lastMessageId?: string;
  private nextSeq = 1;
  private nativeId: string;
  private title = "";
  private customTitle = "";
  private forkedFrom?: string;
  private forkSafeMode?: string;
  private forkExplicitMode?: string;
  private forkCwdIdentity?: AuthorizedCwdIdentity;
  private hasPostForkTurnFlag = false;
  private config: SessionConfig = {};
  private cwd = "";
  private source = "cli";
  private gotSource = false;
  private createdAt: string;
  private updatedAt: string;
  private lastTurnSignal?: "running" | "idle";
  private currentTurnId?: string;
  private readonly acceptSidechain: boolean;
  private readonly questionIds = new Set<string>();
  private readonly questionFingerprints = new Map<string, string>();
  private readonly resolvedQuestionsInTurn = new Map<string, string>();
  private readonly emittedToolCalls = new Set<string>();
  private readonly pendingToolCallInfo = new Map<
    string,
    {
      name: string;
      lowerName: string;
      label?: string;
      detail?: string;
      ts: string;
    }
  >();
  private readonly diskTasks = new Map<string, ClaudeDiskTaskProjection>();
  private readonly supersededTaskCallIds = new Set<string>();
  private readonly completedTaskCallIds = new Set<string>();

  constructor(
    fallbackId: string,
    createdAtIso: string,
    options?: { acceptSidechain?: boolean },
  ) {
    this.nativeId = fallbackId;
    this.createdAt = createdAtIso;
    this.updatedAt = createdAtIso;
    this.acceptSidechain = Boolean(options?.acceptSidechain);
  }

  getProjectedDiskTasks(): ClaudeDiskTaskProjection[] {
    return Array.from(this.diskTasks.values());
  }

  private applyDiskTaskNotification(
    parsed: ReturnType<typeof parseClaudeTaskNotification>,
    ts: string,
    producerTimestampMs?: number,
  ):
    | { canonicalTaskId: string; origin: "background_task" | "subagent" }
    | undefined {
    const rawId = parsed.taskId;
    if (!rawId) {
      return undefined;
    }
    const callInfo = parsed.toolUseId
      ? this.pendingToolCallInfo.get(parsed.toolUseId)
      : undefined;
    // Resolve existing known launch identity BEFORE falling back to prefix/summary
    // heuristics so a CronCreate timer mentioning "agent" or a non-`a*` subagent
    // ID never splits into a duplicate task.
    const existingKnown =
      this.diskTasks.get(claudeCanonicalTaskId("timer", rawId)) ??
      this.diskTasks.get(claudeCanonicalTaskId("subagent", rawId)) ??
      this.diskTasks.get(claudeCanonicalTaskId("shell", rawId));
    const kindFromCall: SessionTaskKind | undefined = callInfo
      ? callInfo.lowerName.startsWith("cron")
        ? "timer"
        : callInfo.lowerName === "agent" ||
            callInfo.lowerName === "task" ||
            callInfo.lowerName === "skill"
          ? "subagent"
          : "shell"
      : undefined;
    const kind: SessionTaskKind =
      existingKnown?.kind ??
      kindFromCall ??
      (parsed.origin === "subagent" ? "subagent" : "shell");
    const taskId = existingKnown?.id ?? claudeCanonicalTaskId(kind, rawId);
    const existing = existingKnown ?? this.diskTasks.get(taskId);
    const resolvedNotice: {
      canonicalTaskId: string;
      origin: "background_task" | "subagent";
    } = {
      canonicalTaskId: taskId,
      origin: kind === "subagent" ? "subagent" : "background_task",
    };
    const existingIsTerminal = Boolean(
      existing &&
      (existing.state === "completed" ||
        existing.state === "failed" ||
        existing.state === "cancelled"),
    );
    const isStaleInvocation = Boolean(
      parsed.toolUseId &&
      (this.supersededTaskCallIds.has(parsed.toolUseId) ||
        (existing?.originCallId &&
          existing.originCallId !== parsed.toolUseId &&
          !existingIsTerminal)),
    );
    if (isStaleInvocation) {
      return resolvedNotice;
    }
    const isNewerCompletion = Boolean(
      parsed.toolUseId &&
      existing?.originCallId &&
      existing.originCallId !== parsed.toolUseId &&
      existingIsTerminal,
    );
    if (isNewerCompletion && existing?.originCallId) {
      this.supersededTaskCallIds.add(existing.originCallId);
    }
    const startedAt = isNewerCompletion
      ? callInfo?.ts
      : (existing?.startedAt ?? callInfo?.ts);
    let durationMs = isNewerCompletion ? undefined : existing?.durationMs;
    if (startedAt && ts) {
      const delta = Date.parse(ts) - Date.parse(startedAt);
      if (Number.isFinite(delta) && delta >= 0) {
        durationMs = Math.round(delta);
      }
    }
    const incomingIsTerminal =
      parsed.status === "completed" ||
      parsed.status === "failed" ||
      parsed.status === "cancelled";
    const nextState: SessionTaskState = incomingIsTerminal
      ? (parsed.status as "completed" | "failed" | "cancelled")
      : isNewerCompletion
        ? "unknown"
        : (existing?.state ?? "unknown");
    const isTerminal =
      nextState === "completed" ||
      nextState === "failed" ||
      nextState === "cancelled";
    if (isTerminal && parsed.toolUseId) {
      this.completedTaskCallIds.add(parsed.toolUseId);
    }
    const nextEndedAt = incomingIsTerminal
      ? ts
      : isNewerCompletion
        ? undefined
        : existing?.endedAt;
    const nextEndedAtProducerMs = incomingIsTerminal
      ? producerTimestampMs
      : isNewerCompletion
        ? undefined
        : existing?.endedAtProducerMs;
    const nextDurationMs = incomingIsTerminal
      ? durationMs
      : isNewerCompletion
        ? undefined
        : existing?.durationMs;
    const nextDetail = isNewerCompletion
      ? callInfo?.detail
      : (existing?.detail ?? callInfo?.detail);
    const nextResultSummary = isNewerCompletion
      ? parsed.resultSummary
      : (parsed.resultSummary ?? existing?.resultSummary);
    const nextOriginCallId = isNewerCompletion
      ? parsed.toolUseId
      : (existing?.originCallId ?? parsed.toolUseId);
    const nextExitCode = isNewerCompletion
      ? parsed.exitCode
      : (parsed.exitCode ?? existing?.exitCode);
    this.diskTasks.set(taskId, {
      id: taskId,
      kind: existing?.kind ?? kind,
      nativeTaskId: rawId,
      label:
        (isNewerCompletion ? undefined : existing?.label) ||
        callInfo?.label ||
        truncateTaskSingleLine(parsed.summary, 160) ||
        existing?.label ||
        (kind === "subagent"
          ? "Subagent"
          : kind === "timer"
            ? "Scheduled task"
            : "Background command"),
      ...(nextDetail ? { detail: nextDetail } : {}),
      ...(nextResultSummary ? { resultSummary: nextResultSummary } : {}),
      ...(nextOriginCallId ? { originCallId: nextOriginCallId } : {}),
      state: nextState,
      ...(startedAt ? { startedAt } : {}),
      ...(isTerminal && nextEndedAt ? { endedAt: nextEndedAt } : {}),
      ...(isTerminal && nextEndedAtProducerMs !== undefined
        ? { endedAtProducerMs: nextEndedAtProducerMs }
        : {}),
      ...(isTerminal && nextDurationMs !== undefined
        ? { durationMs: nextDurationMs }
        : {}),
      ...(nextExitCode !== undefined ? { exitCode: nextExitCode } : {}),
    });
    return resolvedNotice;
  }

  get turnSignal(): "running" | "idle" | undefined {
    return this.lastTurnSignal;
  }

  get hasExplicitSource(): boolean {
    return this.gotSource;
  }

  get questionTracking(): {
    observedQuestionFingerprint?: string;
    resolvedQuestions: Map<string, string>;
  } {
    const latestId = this.questionIds.size
      ? Array.from(this.questionIds).at(-1)
      : undefined;
    const observedQuestionFingerprint = latestId
      ? this.questionFingerprints.get(latestId)
      : undefined;
    return {
      ...(observedQuestionFingerprint ? { observedQuestionFingerprint } : {}),
      resolvedQuestions: new Map(this.resolvedQuestionsInTurn),
    };
  }

  private resetTurnQuestionTracking(): void {
    this.questionIds.clear();
    this.questionFingerprints.clear();
    this.resolvedQuestionsInTurn.clear();
  }

  feedLine(line: string): UnifiedEvent[] {
    const trimmed = line.trim();
    if (!trimmed) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
    const rec = asRecord(parsed);
    if (!rec) {
      return [];
    }

    const sid = asString(rec.sessionId);
    if (sid) {
      this.nativeId = sid;
    }
    const cwd = asString(rec.cwd);
    if (cwd && !this.cwd) {
      this.cwd = cwd;
    }
    if (!this.gotSource) {
      const entrypoint = asString(rec.entrypoint)?.trim();
      if (entrypoint) {
        this.source = normalizeSource(entrypoint);
        this.gotSource = true;
      }
    }

    const rawRecordTs = asString(rec.timestamp);
    const parsedRecordTsMs = rawRecordTs ? Date.parse(rawRecordTs) : Number.NaN;
    const producerTimestampMs = Number.isFinite(parsedRecordTsMs)
      ? parsedRecordTsMs
      : undefined;
    const ts = rawRecordTs ?? this.updatedAt;
    if (rawRecordTs) {
      if (this.createdAt === this.updatedAt && this.nextSeq === 1) {
        this.createdAt = ts;
      }
      this.updatedAt = ts;
    }

    if (rec.isSidechain === true && !this.acceptSidechain) {
      return [];
    }

    const extractedConfig = extractClaudeRecordConfig(rec);
    if (extractedConfig.model) {
      this.config.model = extractedConfig.model;
    }
    if (extractedConfig.effort) {
      this.config.effort = extractedConfig.effort;
    }
    if (extractedConfig.permissionMode) {
      this.config.permissionMode = extractedConfig.permissionMode;
    }

    const type = asString(rec.type);
    if (type === "custom-title") {
      const ct = asString(rec.customTitle)?.trim();
      if (ct) {
        this.customTitle = truncateTitle(ct);
      }
      const ff = asString(rec.forkedFrom);
      if (ff && /^claude:[A-Za-z0-9._-]+$/.test(ff)) {
        this.forkedFrom = ff;
      }
      const sm = asString(rec.podiumForkSafeMode);
      if (sm && CLAUDE_VALID_PERMISSION_MODES.has(sm)) {
        this.forkSafeMode = sm;
        this.hasPostForkTurnFlag = false;
      }
      const cid = parseSerializedCwdIdentity(
        rec.podiumForkCwdIdentity,
        this.cwd || undefined,
      );
      if (cid) {
        this.forkCwdIdentity = cid;
      }
      return [];
    }

    if (type === "podium-fork-config") {
      const em = asString(rec.podiumForkExplicitMode);
      if (em && CLAUDE_VALID_PERMISSION_MODES.has(em)) {
        this.forkExplicitMode = em;
      }
      return [];
    }

    if (type === "system") {
      const subtype = asString(rec.subtype);
      if (subtype === "turn_duration") {
        this.resetTurnQuestionTracking();
        this.lastTurnSignal = "idle";
        return [
          {
            seq: this.nextSeq++,
            ts,
            ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
            type: "turn_status",
            status: "idle",
          },
        ];
      }
      return [];
    }

    if (type === "attachment") {
      return this.handleAttachmentRecord(rec, ts, producerTimestampMs);
    }

    if (isQualifyingClaudeTurnRecord(rec)) {
      this.lastMessageId = asString(rec.uuid);
      if (this.forkSafeMode) {
        this.hasPostForkTurnFlag = true;
      }
    }
    if (type === "user") {
      return this.handleUserRecord(rec, ts, producerTimestampMs);
    }

    if (type === "assistant") {
      const question = claudeQuestionCall(asRecord(rec.message)?.content);
      if (question) {
        this.questionIds.add(question.callId);
        this.questionFingerprints.set(
          question.callId,
          question.inputFingerprint,
        );
      }
      return this.handleAssistantRecord(rec, ts);
    }

    return [];
  }

  get forkMetadata(): {
    forkedFrom?: string;
    forkSafeMode?: string;
    forkExplicitMode?: string;
    forkCwdIdentity?: AuthorizedCwdIdentity;
    hasPostForkTurn: boolean;
  } {
    return {
      ...(this.forkedFrom ? { forkedFrom: this.forkedFrom } : {}),
      ...(this.forkSafeMode ? { forkSafeMode: this.forkSafeMode } : {}),
      ...(this.forkExplicitMode
        ? { forkExplicitMode: this.forkExplicitMode }
        : {}),
      ...(this.forkCwdIdentity
        ? { forkCwdIdentity: this.forkCwdIdentity }
        : {}),
      hasPostForkTurn: this.hasPostForkTurnFlag,
    };
  }

  buildSession(
    mtimeMs: number,
    nowMs: number,
    externalOwner?: ExternalOwnerInfo,
  ): UnifiedSession {
    const updatedIso =
      mtimeMs > 0 ? new Date(mtimeMs).toISOString() : this.updatedAt;
    const status = inferDiscoveredClaudeStatus(
      externalOwner,
      this.lastTurnSignal,
      mtimeMs,
      nowMs,
    );
    const effectiveForkMode =
      this.forkSafeMode && !this.hasPostForkTurnFlag
        ? (this.forkExplicitMode ?? this.forkSafeMode)
        : undefined;
    const sessionConfig = mergeConfigValues(
      this.config,
      effectiveForkMode ? { permissionMode: effectiveForkMode } : undefined,
    );
    return {
      id: makeSessionId("claude", this.nativeId),
      agentId: "claude",
      nativeId: this.nativeId,
      title: this.customTitle || this.title || "Untitled Claude Session",
      ...(this.questionIds.size
        ? { observedRequestId: Array.from(this.questionIds).at(-1) }
        : {}),
      cwd: this.cwd,
      source: this.source,
      controlMode: "discovered",
      status,
      capabilities: { ...READ_ONLY_CLAUDE_CAPABILITIES },
      ...(sessionConfig ? { config: sessionConfig } : {}),
      ...(this.forkedFrom ? { forkedFrom: this.forkedFrom } : {}),
      createdAt: this.createdAt,
      updatedAt: updatedIso,
    };
  }

  private handleAttachmentRecord(
    rec: Record<string, unknown>,
    ts: string,
    producerTimestampMs?: number,
  ): UnifiedEvent[] {
    const attachment = asRecord(rec.attachment);
    if (!attachment) {
      return [];
    }
    const commandMode = (
      asString(attachment.commandMode) ??
      asString(attachment.type) ??
      asString(rec.commandMode)
    )?.toLowerCase();
    const rawText = (
      asString(attachment.content) ||
      asString(attachment.prompt) ||
      asString(attachment.text) ||
      asString(attachment.message) ||
      extractUserText(attachment.content) ||
      extractUserText(attachment.prompt)
    ).trim();
    const isTaskAttachment =
      commandMode === "task-notification" ||
      commandMode === "task_notification" ||
      (rawText.length > 0 &&
        CLAUDE_TASK_NOTIFICATION_TAG_PATTERN.test(rawText));
    if (!isTaskAttachment || !rawText) {
      return [];
    }
    const parsed = parseClaudeTaskNotification(rawText);
    const resolvedNotice = this.applyDiskTaskNotification(
      parsed,
      ts,
      producerTimestampMs,
    );
    const noticeId = asString(rec.uuid) ?? `notice_${this.nextSeq}`;
    const noticeTaskId = resolvedNotice?.canonicalTaskId ?? parsed.taskId;
    // Mid-turn attachment notices are always passive: preserve `currentTurnId`,
    // `lastTurnSignal`, and outstanding `questionIds`.
    return [
      {
        seq: this.nextSeq++,
        ts,
        ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
        type: "agent_notice",
        id: noticeId,
        origin: resolvedNotice?.origin ?? parsed.origin,
        ...(noticeTaskId ? { taskId: noticeTaskId } : {}),
        ...(parsed.status ? { status: parsed.status } : {}),
        text: parsed.summary,
      },
    ];
  }

  private handleUserRecord(
    rec: Record<string, unknown>,
    ts: string,
    producerTimestampMs?: number,
  ): UnifiedEvent[] {
    if (rec.isMeta === true || rec.isCompactSummary === true) {
      return [];
    }
    const message = asRecord(rec.message);
    if (!message) {
      return [];
    }

    const content = message.content;
    const out: UnifiedEvent[] = [];

    if (Array.isArray(content)) {
      let hasToolResult = false;
      for (const block of content) {
        const b = asRecord(block);
        if (b?.type !== "tool_result") {
          continue;
        }
        hasToolResult = true;
        const callId = asString(b.tool_use_id);
        if (!callId) {
          continue;
        }
        const output = extractToolResultOutput(b.content);
        const isQuestion = this.questionIds.delete(callId);
        if (isQuestion) {
          const fp = this.questionFingerprints.get(callId);
          if (fp) {
            this.resolvedQuestionsInTurn.set(callId, fp);
          }
          this.questionFingerprints.delete(callId);
        }
        // The human-readable result varies across Claude versions. The answer map is stable.
        const toolUseResultRec =
          content.length === 1 ? getClaudeToolUseResultRecord(rec) : undefined;
        const result = isQuestion ? toolUseResultRec : undefined;
        const backgrounded =
          isClaudeToolUseResultBackgrounded(toolUseResultRec);
        const callInfo = this.pendingToolCallInfo.get(callId);
        this.pendingToolCallInfo.delete(callId);
        let taskRef: ToolTaskRef | undefined;
        if (toolUseResultRec) {
          const evidence =
            extractClaudeToolUseResultTaskEvidence(toolUseResultRec);
          const isCronCreate = callInfo?.lowerName === "croncreate";
          const rawShellOrTimerId =
            evidence.shellTaskId ??
            (isCronCreate ? evidence.timerId : undefined);
          if (rawShellOrTimerId) {
            const isTimer = Boolean(callInfo?.lowerName.startsWith("cron"));
            const kind: SessionTaskKind = isTimer ? "timer" : "shell";
            const taskId = claudeCanonicalTaskId(kind, rawShellOrTimerId);
            taskRef = { taskId, kind };
            const existing = this.diskTasks.get(taskId);
            if (this.supersededTaskCallIds.has(callId)) {
              // Ignore a delayed launch record for an already-superseded invocation.
            } else {
              const isRelaunch = Boolean(
                existing?.originCallId && existing.originCallId !== callId,
              );
              if (isRelaunch && existing?.originCallId) {
                this.supersededTaskCallIds.add(existing.originCallId);
              }
              const alreadyCompletedSameCall = Boolean(
                !isRelaunch &&
                existing?.originCallId === callId &&
                this.completedTaskCallIds.has(callId),
              );
              const launchStartedAt = callInfo?.ts ?? ts;
              let nextDurationMs = !isRelaunch
                ? existing?.durationMs
                : undefined;
              if (
                alreadyCompletedSameCall &&
                nextDurationMs === undefined &&
                existing?.endedAt
              ) {
                const delta =
                  Date.parse(existing.endedAt) - Date.parse(launchStartedAt);
                if (Number.isFinite(delta) && delta >= 0) {
                  nextDurationMs = Math.round(delta);
                }
              }
              this.diskTasks.set(taskId, {
                id: taskId,
                kind,
                nativeTaskId: rawShellOrTimerId,
                label:
                  (isRelaunch || alreadyCompletedSameCall
                    ? callInfo?.label
                    : existing?.label) ||
                  callInfo?.label ||
                  existing?.label ||
                  (isTimer ? "Scheduled task" : "Background command"),
                ...((
                  isRelaunch
                    ? callInfo?.detail
                    : existing?.detail || callInfo?.detail
                )
                  ? {
                      detail: isRelaunch
                        ? callInfo?.detail
                        : (existing?.detail ?? callInfo?.detail),
                    }
                  : {}),
                ...(!isRelaunch && existing?.resultSummary
                  ? { resultSummary: existing.resultSummary }
                  : {}),
                originCallId: callId,
                state: isRelaunch ? "unknown" : (existing?.state ?? "unknown"),
                startedAt: isRelaunch
                  ? launchStartedAt
                  : (existing?.startedAt ?? launchStartedAt),
                ...(!isRelaunch && existing?.endedAt
                  ? { endedAt: existing.endedAt }
                  : {}),
                ...(!isRelaunch && existing?.endedAtProducerMs !== undefined
                  ? { endedAtProducerMs: existing.endedAtProducerMs }
                  : {}),
                ...(nextDurationMs !== undefined
                  ? { durationMs: nextDurationMs }
                  : {}),
                ...(!isRelaunch && existing?.exitCode !== undefined
                  ? { exitCode: existing.exitCode }
                  : {}),
              });
            }
          } else if (evidence.agentId && backgrounded) {
            const taskId = claudeCanonicalTaskId("subagent", evidence.agentId);
            taskRef = { taskId, kind: "subagent", openTranscript: true };
            const existing = this.diskTasks.get(taskId);
            if (this.supersededTaskCallIds.has(callId)) {
              // Ignore a delayed launch record for an already-superseded invocation.
            } else {
              const isRelaunch = Boolean(
                existing?.originCallId && existing.originCallId !== callId,
              );
              if (isRelaunch && existing?.originCallId) {
                this.supersededTaskCallIds.add(existing.originCallId);
              }
              const alreadyCompletedSameCall = Boolean(
                !isRelaunch &&
                existing?.originCallId === callId &&
                this.completedTaskCallIds.has(callId),
              );
              const resolvedModel = asString(
                toolUseResultRec.resolvedModel,
              )?.trim();
              const promptText = truncateTaskSingleLine(
                asString(toolUseResultRec.prompt),
                240,
              );
              const nextDetail = isRelaunch
                ? (resolvedModel ?? callInfo?.detail ?? promptText)
                : (existing?.detail ??
                  resolvedModel ??
                  callInfo?.detail ??
                  promptText);
              const launchStartedAt = callInfo?.ts ?? ts;
              let nextDurationMs = !isRelaunch
                ? existing?.durationMs
                : undefined;
              if (
                alreadyCompletedSameCall &&
                nextDurationMs === undefined &&
                existing?.endedAt
              ) {
                const delta =
                  Date.parse(existing.endedAt) - Date.parse(launchStartedAt);
                if (Number.isFinite(delta) && delta >= 0) {
                  nextDurationMs = Math.round(delta);
                }
              }
              this.diskTasks.set(taskId, {
                id: taskId,
                kind: "subagent",
                nativeTaskId: evidence.agentId,
                label:
                  (isRelaunch || alreadyCompletedSameCall
                    ? evidence.agentLabel || callInfo?.label
                    : existing?.label) ||
                  evidence.agentLabel ||
                  callInfo?.label ||
                  existing?.label ||
                  "Subagent",
                ...(nextDetail ? { detail: nextDetail } : {}),
                ...(!isRelaunch && existing?.resultSummary
                  ? { resultSummary: existing.resultSummary }
                  : {}),
                originCallId: callId,
                state: isRelaunch ? "unknown" : (existing?.state ?? "unknown"),
                startedAt: isRelaunch
                  ? launchStartedAt
                  : (existing?.startedAt ?? launchStartedAt),
                ...(!isRelaunch && existing?.endedAt
                  ? { endedAt: existing.endedAt }
                  : {}),
                ...(!isRelaunch && existing?.endedAtProducerMs !== undefined
                  ? { endedAtProducerMs: existing.endedAtProducerMs }
                  : {}),
                ...(nextDurationMs !== undefined
                  ? { durationMs: nextDurationMs }
                  : {}),
              });
            }
          }
        }
        const answers = asRecord(result?.answers);
        const permission =
          !isQuestion && content.length === 1
            ? asRecord(rec.permissionDecision)
            : undefined;
        const decision =
          permission?.decision === "accept"
            ? "accepted"
            : permission?.decision === "reject"
              ? "declined"
              : permission?.decision === "cancelled"
                ? "cancelled"
                : undefined;
        const byUser =
          permission?.source === "user_temporary" ||
          permission?.source === "user_permanent" ||
          permission?.source === "user_abort";
        const isError = b.is_error === true;
        out.push({
          seq: this.nextSeq++,
          ts,
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          type: "tool_result",
          callId,
          output,
          ...(answers &&
          Object.values(answers).every((a) => typeof a === "string") &&
          !Object.keys(asRecord(result?.annotations) ?? {}).length
            ? { questionAnswers: answers as Record<string, string> }
            : {}),
          ...(decision && byUser ? { approval: { decision } } : {}),
          ...(backgrounded ? { backgrounded: true } : {}),
          ...(taskRef ? { task: taskRef } : {}),
          ...(isError ? { isError: true } : {}),
        });
      }
      if (hasToolResult) {
        this.lastTurnSignal = "running";
        return out;
      }
    }

    const text = extractUserText(content).trim();
    if (!text || isLocalCommandBoilerplate(text)) {
      return [];
    }
    if (isClaudeTaskNotificationRecord(rec, text)) {
      const parsed = parseClaudeTaskNotification(text);
      const resolvedNotice = this.applyDiskTaskNotification(
        parsed,
        ts,
        producerTimestampMs,
      );
      const noticeId = asString(rec.uuid) ?? `notice_${this.nextSeq}`;
      const noticeTaskId = resolvedNotice?.canonicalTaskId ?? parsed.taskId;
      const opensTurn = this.lastTurnSignal !== "running";
      if (opensTurn) {
        this.resetTurnQuestionTracking();
        this.currentTurnId = noticeId;
        this.lastTurnSignal = "running";
      }
      const noticeTurnId = opensTurn ? noticeId : this.currentTurnId;
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(noticeTurnId ? { turnId: noticeTurnId } : {}),
          type: "agent_notice",
          id: noticeId,
          origin: resolvedNotice?.origin ?? parsed.origin,
          ...(noticeTaskId ? { taskId: noticeTaskId } : {}),
          ...(parsed.status ? { status: parsed.status } : {}),
          text: parsed.summary,
          ...(opensTurn ? { opensTurn: true } : {}),
        },
      ];
    }
    this.resetTurnQuestionTracking();
    if (isInterruptedUserText(text)) {
      this.lastTurnSignal = "idle";
      return [
        {
          seq: this.nextSeq++,
          ts,
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          type: "turn_status",
          status: "idle",
          ...(this.currentTurnId
            ? { completion: { outcome: "interrupted" as const } }
            : {}),
        },
      ];
    }

    const turnId = asString(rec.uuid) ?? `turn_${this.nextSeq}`;
    this.currentTurnId = turnId;
    this.lastTurnSignal = "running";
    if (!this.title) {
      this.title = truncateTitle(text);
    }
    return [
      {
        seq: this.nextSeq++,
        ts,
        turnId,
        type: "user_message",
        id: turnId,
        text,
      },
    ];
  }

  private handleAssistantRecord(
    rec: Record<string, unknown>,
    ts: string,
  ): UnifiedEvent[] {
    const message = asRecord(rec.message);
    if (!message || !Array.isArray(message.content)) {
      return [];
    }
    const stopReason = asString(message.stop_reason);
    const uuid = asString(rec.uuid) ?? `asst_${this.nextSeq}`;
    const out: UnifiedEvent[] = [];
    let sawToolUse = false;

    for (let i = 0; i < message.content.length; i++) {
      const block = asRecord(message.content[i]);
      if (!block) {
        continue;
      }
      const bType = asString(block.type);
      if (bType === "thinking") {
        const thinking = asString(block.thinking)?.trim();
        if (!thinking) {
          continue;
        }
        this.lastTurnSignal = "running";
        out.push({
          seq: this.nextSeq++,
          ts,
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          type: "assistant_thinking",
          id: `${uuid}_t${i}`,
          text: thinking,
        });
      } else if (bType === "tool_use") {
        sawToolUse = true;
        const callId = asString(block.id) ?? `${uuid}_u${i}`;
        if (this.emittedToolCalls.has(callId)) {
          continue;
        }
        this.emittedToolCalls.add(callId);
        this.lastTurnSignal = "running";
        const name = asString(block.name) ?? "tool";
        const classified = classifyClaudeTool(name, block.input);
        const lowerName = name.toLowerCase();
        const inputRec = asRecord(block.input);
        if (
          lowerName === "bash" ||
          lowerName === "powershell" ||
          lowerName === "agent" ||
          lowerName === "task" ||
          lowerName === "skill" ||
          lowerName === "monitor" ||
          lowerName.startsWith("cron")
        ) {
          const callLabel = truncateTaskSingleLine(
            asString(inputRec?.description)?.trim() ||
              asString(inputRec?.subagent_type)?.trim() ||
              asString(inputRec?.command)?.trim() ||
              classified.summary,
            160,
          );
          const callDetail = truncateTaskSingleLine(
            asString(inputRec?.command)?.trim() ||
              asString(inputRec?.subagent_type)?.trim() ||
              asString(inputRec?.prompt)?.trim(),
            240,
          );
          this.pendingToolCallInfo.set(callId, {
            name,
            lowerName,
            ...(callLabel ? { label: callLabel } : {}),
            ...(callDetail && callDetail !== callLabel
              ? { detail: callDetail }
              : {}),
            ts,
          });
        }
        out.push({
          seq: this.nextSeq++,
          ts,
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          type: "tool_call",
          callId,
          name,
          kind: classified.kind,
          ...(classified.summary ? { summary: classified.summary } : {}),
          ...(block.input !== undefined ? { input: block.input } : {}),
          status: "running",
        });
      } else if (bType === "text") {
        const text = asString(block.text);
        if (!text || !text.trim()) {
          continue;
        }
        let phase: AssistantMessagePhase | undefined;
        if (stopReason === "end_turn") {
          phase = "final";
          this.lastTurnSignal = "idle";
        } else if (stopReason === "tool_use") {
          phase = "commentary";
          this.lastTurnSignal = "running";
        }
        out.push({
          seq: this.nextSeq++,
          ts,
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          type: "assistant_text",
          id: `${uuid}_x${i}`,
          text,
          ...(phase ? { phase } : {}),
        });
      }
    }

    // Claude sidechain subagent files omit `system/turn_duration` records;
    // emit a terminal idle `turn_status` on terminal stop reasons without tool
    // calls, and always emit a failed outcome on `max_tokens` even if the
    // response was truncated mid-`tool_use`.
    if (
      this.acceptSidechain &&
      (stopReason === "max_tokens" ||
        (!sawToolUse &&
          (stopReason === "end_turn" || stopReason === "stop_sequence")))
    ) {
      this.lastTurnSignal = "idle";
      out.push({
        seq: this.nextSeq++,
        ts,
        ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
        type: "turn_status",
        status: "idle",
        completion: {
          outcome: stopReason === "max_tokens" ? "failed" : "completed",
        },
      });
    }

    return out;
  }
}

interface ScannedClaudeMetadata {
  lastMessageId?: string;
  observedRequestId?: string;
  observedQuestionFingerprint?: string;
  resolvedQuestions?: Map<string, string>;
  nativeId: string;
  title: string;
  cwd: string;
  source: string;
  hasExplicitSource: boolean;
  createdAt: string;
  lastTurnSignal?: "running" | "idle";
  config?: SessionConfig;
  forkedFrom?: string;
  forkSafeMode?: string;
  forkExplicitMode?: string;
  forkCwdIdentity?: AuthorizedCwdIdentity;
  hasPostForkTurn: boolean;
  diskUnknownCount?: number;
}

function nativeIdFromFilename(filePath: string): string {
  const base = path.basename(filePath);
  return base.replace(JSONL_FILE_PATTERN, "");
}

/**
 * Fast bounded metadata scan for sidebar discovery:
 * - Head scan: reads 64 KB chunks up to 512 KB until `cwd`, `source`, `createdAt`,
 *   and first displayable user prompt title are collected.
 * - Tail scan: reads the last 64 KB (discarding the leading partial line when
 *   `size > 64 KB`) for `custom-title` and last turn-completion signal.
 */
async function scanClaudeSessionMetadata(
  filePath: string,
  stat: fs.Stats,
): Promise<ScannedClaudeMetadata> {
  const fallbackIso = new Date(stat.birthtimeMs || stat.mtimeMs).toISOString();
  const meta: ScannedClaudeMetadata = {
    nativeId: nativeIdFromFilename(filePath),
    title: "",
    cwd: "",
    source: "cli",
    hasExplicitSource: false,
    createdAt: fallbackIso,
    lastTurnSignal: undefined,
    hasPostForkTurn: false,
  };
  let headConfig: SessionConfig | undefined;
  let customTitle = "";
  let tailCustomTitle = "";
  let headForkedFrom: string | undefined;
  let headForkSafeMode: string | undefined;
  let headForkExplicitMode: string | undefined;
  let headForkCwdIdentity: AuthorizedCwdIdentity | undefined;
  let headHasPostForkTurn = false;
  let tailFoundForkSafeMode = false;
  let sawPostForkTurnInTail = false;
  let gotCreatedAt = false;
  let gotSource = false;

  const handle = await fsPromises.open(filePath, "r");
  try {
    // 1. Streaming head scan in 64 KB chunks up to 512 KB.
    let offset = 0;
    let carry = "";
    const headDecoder = new StringDecoder("utf8");
    const maxHead = Math.min(stat.size, HEAD_SCAN_MAX_BYTES);

    while (offset < maxHead) {
      const toRead = Math.min(HEAD_SCAN_CHUNK_BYTES, maxHead - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) {
        break;
      }
      offset += bytesRead;
      carry += headDecoder.write(buf.subarray(0, bytesRead));
      if (offset >= stat.size) {
        carry += headDecoder.end();
      }
      const lines = carry.split("\n");
      carry = offset < stat.size ? (lines.pop() ?? "") : "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const rec = asRecord(parsed);
        if (!rec) {
          continue;
        }

        const sid = asString(rec.sessionId);
        if (sid) {
          meta.nativeId = sid;
        }
        const cwd = asString(rec.cwd);
        if (cwd && !meta.cwd) {
          meta.cwd = cwd;
        }
        if (!gotSource) {
          const entrypoint = asString(rec.entrypoint)?.trim();
          if (entrypoint) {
            meta.source = normalizeSource(entrypoint);
            meta.hasExplicitSource = true;
            gotSource = true;
          }
        }
        const ts = asString(rec.timestamp);
        if (!gotCreatedAt && ts) {
          meta.createdAt = ts;
          gotCreatedAt = true;
        }
        if (rec.isSidechain !== true) {
          const recConfig = extractClaudeRecordConfig(rec);
          if (recConfig.model || recConfig.effort || recConfig.permissionMode) {
            headConfig = mergeConfigValues(headConfig, recConfig);
          }
        }
        if (rec.type === "custom-title") {
          const ct = asString(rec.customTitle)?.trim();
          if (ct) {
            customTitle = truncateTitle(ct);
          }
          const ff = asString(rec.forkedFrom);
          if (ff && /^claude:[A-Za-z0-9._-]+$/.test(ff)) {
            headForkedFrom = ff;
          }
          const sm = asString(rec.podiumForkSafeMode);
          if (sm && CLAUDE_VALID_PERMISSION_MODES.has(sm)) {
            headForkSafeMode = sm;
            headHasPostForkTurn = false;
          }
          const cid = parseSerializedCwdIdentity(
            rec.podiumForkCwdIdentity,
            meta.cwd || undefined,
          );
          if (cid) {
            headForkCwdIdentity = cid;
          }
        }
        if (rec.type === "podium-fork-config") {
          const em = asString(rec.podiumForkExplicitMode);
          if (em && CLAUDE_VALID_PERMISSION_MODES.has(em)) {
            headForkExplicitMode = em;
          }
        }
        if (headForkSafeMode && isQualifyingClaudeTurnRecord(rec)) {
          headHasPostForkTurn = true;
        }
        if (
          !meta.title &&
          rec.type === "user" &&
          rec.isMeta !== true &&
          rec.isCompactSummary !== true &&
          rec.isSidechain !== true
        ) {
          const msg = asRecord(rec.message);
          const content = msg?.content;
          const isToolResultOnly =
            Array.isArray(content) &&
            content.some((b) => asRecord(b)?.type === "tool_result");
          if (!isToolResultOnly) {
            const text = extractUserText(content).trim();
            if (
              text &&
              !isLocalCommandBoilerplate(text) &&
              !isInterruptedUserText(text) &&
              !isClaudeTaskNotificationRecord(rec, text)
            ) {
              meta.title = truncateTitle(text);
            }
          }
        }
      }

      if (meta.cwd && meta.title && gotCreatedAt && gotSource) {
        break;
      }
    }

    // 2. Tail scan of the last 64 KB for latest custom-title and turn completion signal.
    const tailLen = Math.min(stat.size, TAIL_SCAN_BYTES);
    let tailLeadingBytes: Buffer = Buffer.alloc(0);
    if (tailLen > 0) {
      const tailOffset = stat.size - tailLen;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const { bytesRead } = await handle.read(tailBuf, 0, tailLen, tailOffset);
      const tailSlice = tailBuf.subarray(0, bytesRead);
      let scanStart = 0;
      if (tailOffset > 0) {
        // Keep the leading partial line as raw bytes so Step 3's reverse scan
        // can reassemble a record straddling `stat.size - TAIL_SCAN_BYTES`
        // without splitting UTF-8 multibyte sequences.
        const firstNewline = tailSlice.indexOf(0x0a);
        if (firstNewline >= 0) {
          tailLeadingBytes = Buffer.from(tailSlice.subarray(0, firstNewline));
          scanStart = firstNewline + 1;
        } else {
          tailLeadingBytes = Buffer.from(tailSlice);
          scanStart = bytesRead;
        }
      }
      const rawTail = tailSlice.subarray(scanStart).toString("utf8");
      const tailLines = rawTail.split("\n");
      const resolved = new Set<string>();
      let lookForQuestion = rawTail.includes('"AskUserQuestion"');

      for (let i = tailLines.length - 1; i >= 0; i--) {
        const trimmed = tailLines[i].trim();
        if (!trimmed) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const rec = asRecord(parsed);
        if (!rec || rec.isSidechain === true) {
          continue;
        }
        if (!meta.lastMessageId && isQualifyingClaudeTurnRecord(rec)) {
          meta.lastMessageId = asString(rec.uuid);
        }
        const recConfig = extractClaudeRecordConfig(rec);
        if (recConfig.model || recConfig.effort || recConfig.permissionMode) {
          meta.config = mergeConfigValues(recConfig, meta.config);
        }
        if (rec.type === "podium-fork-config" && !meta.forkExplicitMode) {
          const em = asString(rec.podiumForkExplicitMode);
          if (em && CLAUDE_VALID_PERMISSION_MODES.has(em)) {
            meta.forkExplicitMode = em;
          }
        }
        if (rec.type === "custom-title") {
          const ct = asString(rec.customTitle)?.trim();
          if (ct && !tailCustomTitle) {
            tailCustomTitle = truncateTitle(ct);
          }
          const ff = asString(rec.forkedFrom);
          if (ff && /^claude:[A-Za-z0-9._-]+$/.test(ff) && !meta.forkedFrom) {
            meta.forkedFrom = ff;
          }
          const sm = asString(rec.podiumForkSafeMode);
          if (
            sm &&
            CLAUDE_VALID_PERMISSION_MODES.has(sm) &&
            !tailFoundForkSafeMode
          ) {
            tailFoundForkSafeMode = true;
            meta.forkSafeMode = sm;
            meta.hasPostForkTurn = sawPostForkTurnInTail;
          }
          const cid = parseSerializedCwdIdentity(
            rec.podiumForkCwdIdentity,
            meta.cwd || undefined,
          );
          if (cid && !meta.forkCwdIdentity) {
            meta.forkCwdIdentity = cid;
          }
        }
        if (!tailFoundForkSafeMode && isQualifyingClaudeTurnRecord(rec)) {
          sawPostForkTurnInTail = true;
        }
        // The latest tool may be unrelated. Walk back only within the current turn.
        if (lookForQuestion) {
          const message = asRecord(rec.message);
          const content = message?.content;
          if (
            (rec.type === "system" && rec.subtype === "turn_duration") ||
            (rec.type === "assistant" && message?.stop_reason === "end_turn")
          ) {
            lookForQuestion = false;
          } else if (
            rec.type === "user" &&
            !rec.isMeta &&
            !rec.isCompactSummary
          ) {
            if (Array.isArray(content)) {
              for (const block of content) {
                if (
                  block?.type === "tool_result" &&
                  typeof block.tool_use_id === "string"
                ) {
                  resolved.add(block.tool_use_id);
                }
              }
            }
            const userText = extractUserText(content).trim();
            if (userText && !isClaudeTaskNotificationRecord(rec, userText)) {
              lookForQuestion = false;
            }
          } else if (rec.type === "assistant") {
            const question = claudeQuestionCall(content);
            if (question) {
              if (resolved.has(question.callId)) {
                (meta.resolvedQuestions ??= new Map()).set(
                  question.callId,
                  question.inputFingerprint,
                );
              } else if (!meta.observedRequestId) {
                meta.observedRequestId = question.callId;
                meta.observedQuestionFingerprint = question.inputFingerprint;
              }
            }
          }
        }
        if (meta.lastTurnSignal === undefined) {
          if (rec.type === "system" && rec.subtype === "turn_duration") {
            meta.lastTurnSignal = "idle";
          } else if (rec.type === "assistant") {
            const stopReason = asString(asRecord(rec.message)?.stop_reason);
            if (stopReason === "end_turn") {
              meta.lastTurnSignal = "idle";
            } else if (stopReason === "tool_use") {
              meta.lastTurnSignal = "running";
            }
          } else if (
            rec.type === "user" &&
            rec.isMeta !== true &&
            rec.isCompactSummary !== true
          ) {
            const text = extractUserText(asRecord(rec.message)?.content).trim();
            if (isInterruptedUserText(text)) {
              meta.lastTurnSignal = "idle";
            } else {
              meta.lastTurnSignal = "running";
            }
          }
        }
        if (
          !lookForQuestion &&
          tailCustomTitle &&
          meta.forkedFrom &&
          tailFoundForkSafeMode &&
          meta.lastTurnSignal !== undefined &&
          meta.config?.model &&
          meta.config?.effort &&
          meta.config?.permissionMode
        ) {
          break;
        }
      }

      // Lightweight bounded-tail scan for unresolved background tasks so cold
      // `listSessions`/`getSession` can report disk `unknown` counts before an
      // active tail is opened.
      if (
        rawTail.includes("toolUseResult") ||
        rawTail.includes("tool_use_result") ||
        rawTail.includes("<task-notification>") ||
        rawTail.includes("task-notification") ||
        rawTail.includes("task_notification")
      ) {
        // Mirrors `ClaudeTranscriptNormalizer` task-ID state:
        // - `state: "unknown"` tracks unresolved launches
        // - `state: "terminal"` remembers completed IDs (with optional `callId`)
        //   so a delayed `toolUseResult` after an untagged terminal notification
        //   does not resurrect a completed task, while a distinct `callId` still
        //   reopens as a genuine relaunch (and marks the old `callId` superseded).
        const coldTasks = new Map<
          string,
          { state: "unknown" | "terminal"; callId: string | undefined }
        >();
        const supersededCallIds = new Set<string>();
        const completedCallIds = new Set<string>();
        const toolCallNames = new Map<string, string>();
        const recordColdLaunch = (
          rawId: string,
          callId: string | undefined,
        ) => {
          if (
            callId &&
            (supersededCallIds.has(callId) || completedCallIds.has(callId))
          ) {
            return;
          }
          const existing = coldTasks.get(rawId);
          const isRelaunch = Boolean(
            callId && existing?.callId && existing.callId !== callId,
          );
          if (isRelaunch && existing?.callId) {
            supersededCallIds.add(existing.callId);
          }
          coldTasks.set(rawId, {
            state: isRelaunch ? "unknown" : (existing?.state ?? "unknown"),
            callId: callId ?? (isRelaunch ? undefined : existing?.callId),
          });
        };
        const recordColdNotice = (
          rawId: string | undefined,
          noticeCallId: string | undefined,
          incomingIsTerminal: boolean,
        ) => {
          if (!rawId) {
            return;
          }
          const existing = coldTasks.get(rawId);
          const existingIsTerminal = existing?.state === "terminal";
          if (
            noticeCallId &&
            (supersededCallIds.has(noticeCallId) ||
              (existing?.callId &&
                existing.callId !== noticeCallId &&
                !existingIsTerminal))
          ) {
            return;
          }
          const isNewerCompletion = Boolean(
            noticeCallId &&
            existing?.callId &&
            existing.callId !== noticeCallId &&
            existingIsTerminal,
          );
          if (isNewerCompletion && existing?.callId) {
            supersededCallIds.add(existing.callId);
          }
          const nextState: "unknown" | "terminal" = incomingIsTerminal
            ? "terminal"
            : isNewerCompletion
              ? "unknown"
              : (existing?.state ?? "unknown");
          if (nextState === "terminal" && noticeCallId) {
            completedCallIds.add(noticeCallId);
          }
          coldTasks.set(rawId, {
            state: nextState,
            callId: isNewerCompletion
              ? noticeCallId
              : (existing?.callId ?? noticeCallId),
          });
        };
        for (const rawLine of tailLines) {
          const trimmed = rawLine.trim();
          if (
            !trimmed ||
            (!trimmed.includes("toolUseResult") &&
              !trimmed.includes("tool_use_result") &&
              !trimmed.includes("<task-notification>") &&
              !trimmed.includes("task-notification") &&
              !trimmed.includes("task_notification") &&
              !trimmed.includes('"tool_use"'))
          ) {
            continue;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            continue;
          }
          const rec = asRecord(parsed);
          if (!rec || rec.isSidechain === true) {
            continue;
          }
          if (rec.type === "assistant") {
            const content = asRecord(rec.message)?.content;
            if (Array.isArray(content)) {
              for (const block of content) {
                const b = asRecord(block);
                if (b?.type !== "tool_use") {
                  continue;
                }
                const callId = asString(b.id);
                const toolName = asString(b.name);
                if (callId && toolName) {
                  toolCallNames.set(callId, toolName.toLowerCase());
                }
              }
            }
            continue;
          }
          if (rec.type === "attachment") {
            const attachment = asRecord(rec.attachment);
            if (!attachment) {
              continue;
            }
            const commandMode = (
              asString(attachment.commandMode) ??
              asString(attachment.type) ??
              asString(rec.commandMode)
            )?.toLowerCase();
            const rawText = (
              asString(attachment.content) ||
              asString(attachment.prompt) ||
              asString(attachment.text) ||
              asString(attachment.message) ||
              extractUserText(attachment.content) ||
              extractUserText(attachment.prompt)
            ).trim();
            const isTaskAttachment =
              commandMode === "task-notification" ||
              commandMode === "task_notification" ||
              (rawText.length > 0 &&
                CLAUDE_TASK_NOTIFICATION_TAG_PATTERN.test(rawText));
            if (isTaskAttachment && rawText) {
              const parsedNotice = parseClaudeTaskNotification(rawText);
              const isTerminal =
                parsedNotice.status === "completed" ||
                parsedNotice.status === "failed" ||
                parsedNotice.status === "cancelled";
              recordColdNotice(
                parsedNotice.taskId,
                parsedNotice.toolUseId,
                isTerminal,
              );
            }
            continue;
          }
          if (
            rec.type !== "user" ||
            rec.isMeta === true ||
            rec.isCompactSummary === true
          ) {
            continue;
          }
          const msg = asRecord(rec.message);
          const content = msg?.content;
          if (Array.isArray(content) && content.length === 1) {
            const toolUseResultRec = getClaudeToolUseResultRecord(rec);
            if (toolUseResultRec) {
              const backgrounded =
                isClaudeToolUseResultBackgrounded(toolUseResultRec);
              const evidence =
                extractClaudeToolUseResultTaskEvidence(toolUseResultRec);
              const resultBlock = asRecord(content[0]);
              const callId =
                resultBlock?.type === "tool_result"
                  ? asString(resultBlock.tool_use_id)
                  : undefined;
              const isCronCreate =
                callId !== undefined &&
                toolCallNames.get(callId) === "croncreate";
              const rawShellOrTimerId =
                evidence.shellTaskId ??
                (isCronCreate ? evidence.timerId : undefined);
              if (rawShellOrTimerId) {
                recordColdLaunch(rawShellOrTimerId, callId);
              } else if (evidence.agentId && backgrounded) {
                recordColdLaunch(evidence.agentId, callId);
              }
            }
          }
          const text = extractUserText(content).trim();
          if (text && isClaudeTaskNotificationRecord(rec, text)) {
            const parsedNotice = parseClaudeTaskNotification(text);
            const isTerminal =
              parsedNotice.status === "completed" ||
              parsedNotice.status === "failed" ||
              parsedNotice.status === "cancelled";
            recordColdNotice(
              parsedNotice.taskId,
              parsedNotice.toolUseId,
              isTerminal,
            );
          }
        }
        let diskUnknownCount = 0;
        for (const entry of coldTasks.values()) {
          if (entry.state === "unknown") {
            diskUnknownCount += 1;
          }
        }
        if (diskUnknownCount > 0) {
          meta.diskUnknownCount = diskUnknownCount;
        }
      }
    }

    // 3. If the session exceeds the tail window and custom-title or fork metadata
    // was not found in the tail, scan backwards in 256 KiB chunks (up to 4 MiB).
    let sawPostForkTurnBeforeMarker = sawPostForkTurnInTail;
    const needsReverseScan = () =>
      !tailCustomTitle ||
      !meta.forkedFrom ||
      !tailFoundForkSafeMode ||
      !meta.lastMessageId;
    if (needsReverseScan() && stat.size > TAIL_SCAN_BYTES) {
      const scanFloor = Math.max(0, stat.size - REVERSE_TITLE_SCAN_MAX_BYTES);
      let chunkEnd = stat.size - TAIL_SCAN_BYTES;
      let trailingCarryBuf: Buffer = tailLeadingBytes;
      const markerBuf = Buffer.from('"custom-title"', "utf8");
      const forkCfgMarkerBuf = Buffer.from('"podium-fork-config"', "utf8");
      const userMarkerBuf = Buffer.from('"type":"user"', "utf8");
      const assistantMarkerBuf = Buffer.from('"type":"assistant"', "utf8");
      const userSpacedMarkerBuf = Buffer.from('"type": "user"', "utf8");
      const assistantSpacedMarkerBuf = Buffer.from(
        '"type": "assistant"',
        "utf8",
      );
      while (chunkEnd > scanFloor && needsReverseScan()) {
        const chunkStart = Math.max(
          scanFloor,
          chunkEnd - REVERSE_TITLE_SCAN_CHUNK_BYTES,
        );
        const chunkLen = chunkEnd - chunkStart;
        const chunkBuf = Buffer.allocUnsafe(chunkLen);
        const { bytesRead } = await handle.read(
          chunkBuf,
          0,
          chunkLen,
          chunkStart,
        );
        if (bytesRead <= 0) {
          break;
        }
        const combined =
          trailingCarryBuf.length > 0
            ? Buffer.concat([chunkBuf.subarray(0, bytesRead), trailingCarryBuf])
            : chunkBuf.subarray(0, bytesRead);

        let completeStart = 0;
        if (chunkStart > 0) {
          const firstNl = combined.indexOf(0x0a);
          if (firstNl >= 0) {
            trailingCarryBuf = Buffer.from(combined.subarray(0, firstNl));
            completeStart = firstNl + 1;
          } else {
            trailingCarryBuf = Buffer.from(combined);
            completeStart = combined.length;
          }
        } else {
          trailingCarryBuf = Buffer.alloc(0);
        }

        const completeBuf = combined.subarray(completeStart);
        const hasTitleOrForkCfg =
          completeBuf.length > 0 &&
          (completeBuf.includes(markerBuf) ||
            completeBuf.includes(forkCfgMarkerBuf));
        const mayHaveTurnRecord =
          (!meta.lastMessageId ||
            (!tailFoundForkSafeMode && !sawPostForkTurnBeforeMarker)) &&
          completeBuf.length > 0 &&
          (completeBuf.includes(userMarkerBuf) ||
            completeBuf.includes(assistantMarkerBuf) ||
            completeBuf.includes(userSpacedMarkerBuf) ||
            completeBuf.includes(assistantSpacedMarkerBuf));
        if (hasTitleOrForkCfg || mayHaveTurnRecord) {
          const lines = completeBuf.toString("utf8").split("\n");
          for (let i = lines.length - 1; i >= 0; i--) {
            const trimmed = lines[i].trim();
            if (!trimmed) {
              continue;
            }
            try {
              const rec = asRecord(JSON.parse(trimmed));
              if (!rec || rec.isSidechain === true) {
                continue;
              }
              if (rec.type === "podium-fork-config" && !meta.forkExplicitMode) {
                const em = asString(rec.podiumForkExplicitMode);
                if (em && CLAUDE_VALID_PERMISSION_MODES.has(em)) {
                  meta.forkExplicitMode = em;
                }
              } else if (rec.type === "custom-title") {
                const ct = asString(rec.customTitle)?.trim();
                if (ct && !tailCustomTitle) {
                  tailCustomTitle = truncateTitle(ct);
                }
                const ff = asString(rec.forkedFrom);
                if (
                  ff &&
                  /^claude:[A-Za-z0-9._-]+$/.test(ff) &&
                  !meta.forkedFrom
                ) {
                  meta.forkedFrom = ff;
                }
                const sm = asString(rec.podiumForkSafeMode);
                if (
                  sm &&
                  CLAUDE_VALID_PERMISSION_MODES.has(sm) &&
                  !tailFoundForkSafeMode
                ) {
                  tailFoundForkSafeMode = true;
                  meta.forkSafeMode = sm;
                  meta.hasPostForkTurn = sawPostForkTurnBeforeMarker;
                }
                const cid = parseSerializedCwdIdentity(
                  rec.podiumForkCwdIdentity,
                  meta.cwd || undefined,
                );
                if (cid && !meta.forkCwdIdentity) {
                  meta.forkCwdIdentity = cid;
                }
              } else if (isQualifyingClaudeTurnRecord(rec)) {
                meta.lastMessageId ??= asString(rec.uuid);
                if (!tailFoundForkSafeMode) {
                  sawPostForkTurnBeforeMarker = true;
                }
              }
              if (!needsReverseScan()) {
                break;
              }
            } catch {
              // Ignore malformed JSONL line.
            }
          }
        }
        chunkEnd = chunkStart;
      }
    }

    // Reconcile head-only discoveries (only when tail/reverse scan did not find them).
    if (!meta.forkedFrom && headForkedFrom) {
      meta.forkedFrom = headForkedFrom;
    }
    if (!meta.forkExplicitMode && headForkExplicitMode) {
      meta.forkExplicitMode = headForkExplicitMode;
    }
    if (!meta.forkCwdIdentity && headForkCwdIdentity) {
      meta.forkCwdIdentity = headForkCwdIdentity;
    }
    if (!tailFoundForkSafeMode && headForkSafeMode) {
      meta.forkSafeMode = headForkSafeMode;
      // Keep the pre-turn guard active unless a qualifying post-marker turn was
      // positively identified in parsed records (never infer from file size alone).
      meta.hasPostForkTurn = headHasPostForkTurn || sawPostForkTurnBeforeMarker;
    }
  } finally {
    await handle.close();
  }

  if (headConfig) {
    meta.config = mergeConfigValues(headConfig, meta.config);
  }
  if (meta.forkSafeMode && !meta.hasPostForkTurn) {
    const effectiveForkMode = meta.forkExplicitMode ?? meta.forkSafeMode;
    meta.config = mergeConfigValues(meta.config, {
      permissionMode: effectiveForkMode,
    });
  }
  if (tailCustomTitle || customTitle) {
    meta.title = tailCustomTitle || customTitle;
  }
  return meta;
}

export class ClaudeDriver implements AgentDriver {
  readonly id = "claude" as const;

  private readonly getClaudeHome: () => string;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly watchDebounceMs: number;
  private readonly fallbackPollMs: number;
  private readonly managedIdleTimeoutMs: number;
  private readonly hookHoldTimeoutMs: number;
  private readonly hookFollowUpPollDelayMs: number;
  private readonly maxPendingHookInteractions: number;
  private readonly isAwayModeActiveFn: () => boolean;
  private readonly getHookSecretGenerationFn: () => number;
  private onPendingInteractionsChangedFn?: () => void;
  private onTurnFinishedFn?: (event: TurnFinishedEvent) => void;
  private readonly claudeCommand: string;
  private readonly checkCliAvailableFn: () => Promise<boolean>;
  private readonly getCliVersionCached: (
    force?: boolean,
  ) => Promise<string | undefined>;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly createClientFn: (
    options: ClaudeStreamClientOptions,
  ) => ClaudeStreamClient;
  private readonly isTrustedWorkspacePathFn?: (
    canonicalCwd: string,
  ) => Promise<boolean>;
  private readonly getHomedirFn: () => string;
  private readonly getTmpDirFn: () => string;
  private readonly getUidFn: () => number | undefined;
  private readonly backgroundIdleMaxMs: number;
  private readonly probeTaskLogActivityFn?: ManagedBackgroundTaskTrackerOptions["probeLogActivity"];

  private readonly projectDirCache = new Map<string, CachedProjectDir>();
  private readonly metaCache = new Map<string, IndexedFile>();
  private readonly idToPath = new Map<string, string>();
  private readonly activeTails = new Map<string, ActiveTailState>();
  private readonly pendingActiveTails = new Map<
    string,
    { promise: Promise<ActiveTailState | undefined>; emitInitial: boolean }
  >();
  private readonly viewedNativeIds = new Set<string>();
  private readonly transientSessions = new Map<string, UnifiedSession>();
  /** Managed newly-created sessions tracked separately from hook-attached `transientSessions`. */
  private readonly createdSessions = new Map<string, UnifiedSession>();

  private readonly runtimes = new Map<string, ClaudeRuntimeState>();
  private readonly pendingRuntimes = new Map<
    string,
    Promise<ClaudeRuntimeState>
  >();
  private readonly spawningRuntimes = new Set<string>();
  private readonly connectingClients = new Set<ClaudeStreamClient>();
  private nextConnSeq = 1;
  private readonly pendingInteractions = new Map<
    string,
    PendingClaudeInteractionEntry
  >();
  private readonly inflightHookAdmissions = new Map<
    string,
    Set<InflightHookAdmission>
  >();
  private readonly lastEmittedState = new Map<
    string,
    {
      title: string;
      source: string;
      status: SessionStatus;
      lockState?: SessionLockState;
      controlMode: SessionControlMode;
      pendingCount: number;
      configKey: string;
      activityKey: string;
    }
  >();
  /** Programmatic sources (`sdk`/`exec`) learned from live owner-registry records for sessions whose transcripts lack an explicit `entrypoint`, retained after the owner process exits. */
  private readonly ownerSourceBySession = new Map<string, string>();
  /** Timestamp (ms) when a Podium-held external hook settled via an explicit Podium decision, keeping recency alive if the transcript was idle >2m during the wait. */
  private readonly hookSettledAtBySession = new Map<string, number>();
  /** Suppressed transcript `AskUserQuestion` call IDs already answered via an external Podium hook, cleared once JSONL resolves or recency expires. */
  private readonly answeredHookQuestionBySession = new Map<
    string,
    {
      callId?: string;
      inputFingerprint: string;
      baselineResolvedIds: Set<string>;
      settledAt: number;
    }
  >();
  private readonly crashedSessions = new Map<string, string>();
  private readonly configChains = new Map<string, Promise<unknown>>();
  private readonly activeConfigUpdates = new Map<
    string,
    Set<Promise<unknown>>
  >();
  private readonly renameChains = new Map<string, Promise<unknown>>();
  private readonly sendAdmissions = new Map<string, number>();
  /** Per-session config overrides applied immediately on live runtimes or passed on next spawn. */
  private readonly pendingConfigOverrides = new Map<string, SessionConfig>();
  /** Config fields flushed on a live idle runtime before `sendUserMessageConfirmed`, retained until prompt write succeeds so a pre-dispatch close or write failure restores them for retry. */
  private readonly unconfirmedFlushConfig = new Map<string, SessionConfig>();
  private readonly idleConfigs = new IdleSessionConfigs();
  /** Live config captured from `initialize` / control responses for active runtimes. */
  private readonly runtimeConfigSnapshots = new Map<string, SessionConfig>();
  /** Cached model catalog probed from Claude `initialize`. */
  private configCatalogCache?: {
    models: SessionConfigOption[];
    defaultPermissionMode?: string;
    fetchedAt: number;
  };
  private configCatalogInFlight?: Promise<{
    models: SessionConfigOption[];
    defaultPermissionMode?: string;
  }>;
  /** Tracks whether the local Claude CLI rejected `--allow-dangerously-skip-permissions` (e.g. root outside sandbox). */
  private allowBypassFlagUnsupported = false;
  private readonly customIsPidAliveProvided: boolean;
  /** Per-session monotonic generation bumped on confirmed delete to discard stale async snapshots. */
  private readonly deleteGeneration = new Map<string, number>();
  /** Global monotonic delete epoch and per-session last-deleted epoch for exact uncached-read invalidation. */
  private deleteEpoch = 0;
  private readonly lastDeletedEpoch = new Map<string, number>();
  /** Managed clients currently closing for delete, retained until observed OS child exit. */
  private readonly closingClientsBySession = new Map<
    string,
    Set<ClaudeStreamClient>
  >();
  /** Clients silently closed during delete so `handleClientClosed` skips upserts. */
  private readonly silentClosingClients = new WeakSet<ClaudeStreamClient>();
  private cliAvailable: boolean | undefined;
  private canonicalCrossOsCache?: { home: string; crossOs: boolean };
  private disposed = false;

  private watching = false;
  private fallbackPolling = false;
  private onSessionCb?: (delta: SessionDelta) => void;
  private onEventCb?: (nativeId: string, event: SessionStreamEvent) => void;
  private readonly taskProjection = new SessionTaskProjectionStore();
  /** Per-session coalesced `session_upsert` timers and last emitted activity summaries (covers both managed runtime and disk-only `unknown` transitions). */
  private readonly activityEmitTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastEmittedActivityBySession = new Map<
    string,
    SessionActivitySummary | undefined
  >();
  /** Best-effort cached metadata from `<proj>/<sid>/subagents/agent-<id>.meta.json` (never used for liveness). */
  private readonly subagentMetaCache = new Map<
    string,
    Map<string, ClaudeSubagentMetaInfo>
  >();
  /** Isolated on-demand child subagent transcript tails (`<proj>/<sid>/subagents/agent-<agentId>.jsonl`), strictly outside `metaCache`, `idToPath`, `projectDirCache`, and `activeTails`. */
  private readonly childTaskTails = new Map<string, ClaudeChildTaskTail>();
  private readonly tailerOptions?: JsonlTailerOptions;
  private readonly loggedTailErrors = new Set<string>();
  private readonly dirWatchers = new Map<string, fs.FSWatcher>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private fallbackPollTimer?: NodeJS.Timeout;

  constructor(options: ClaudeDriverOptions = {}) {
    this.getClaudeHome =
      options.getClaudeHome ??
      (() =>
        process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
    this.now = options.now ?? Date.now;
    this.platform = options.platform ?? process.platform;
    this.watchDebounceMs = options.watchDebounceMs ?? WATCH_DEBOUNCE_MS;
    this.fallbackPollMs = options.fallbackPollMs ?? FALLBACK_POLL_MS;
    this.managedIdleTimeoutMs =
      options.managedIdleTimeoutMs ?? DEFAULT_MANAGED_IDLE_TIMEOUT_MS;
    this.hookHoldTimeoutMs =
      options.hookHoldTimeoutMs ?? DEFAULT_HOOK_HOLD_TIMEOUT_MS;
    this.hookFollowUpPollDelayMs =
      options.hookFollowUpPollDelayMs ?? HOOK_FOLLOWUP_POLL_DELAY_MS;
    this.maxPendingHookInteractions =
      options.maxPendingHookInteractions ?? MAX_PENDING_HOOK_INTERACTIONS;
    this.isAwayModeActiveFn = options.isAwayModeActive ?? (() => false);
    this.getHookSecretGenerationFn =
      options.getHookSecretGeneration ?? (() => 0);
    this.onPendingInteractionsChangedFn = options.onPendingInteractionsChanged;
    this.claudeCommand = options.claudeCommand ?? "claude";
    this.checkCliAvailableFn =
      options.checkCliAvailable ??
      (() => isClaudeCliAvailable(this.claudeCommand, this.platform));
    // Skip spawning `--version` when unit tests stub `checkCliAvailable` without `getCliVersion`.
    const rawVersionProbe =
      options.getCliVersion ??
      (options.checkCliAvailable
        ? async () => undefined
        : () =>
            probeCliVersion(this.claudeCommand, { platform: this.platform }));
    this.getCliVersionCached = createCliVersionCache(rawVersionProbe);
    this.isPidAliveFn = options.isPidAlive ?? defaultIsPidAlive;
    this.customIsPidAliveProvided = Boolean(options.isPidAlive);
    this.createClientFn =
      options.createStreamClient ?? ((opts) => new ClaudeStreamClient(opts));
    this.isTrustedWorkspacePathFn = options.isTrustedWorkspacePath;
    this.getHomedirFn = options.getHomedir ?? os.homedir;
    this.getTmpDirFn = options.getTmpDir ?? (() => "/tmp");
    this.getUidFn = options.getUid ?? (() => process.getuid?.());
    this.backgroundIdleMaxMs =
      options.backgroundIdleMaxMs ?? DEFAULT_BACKGROUND_IDLE_MAX_MS;
    this.probeTaskLogActivityFn =
      options.probeTaskLogActivity ??
      (this.platform === "linux" ? defaultProbeClaudeTaskLog : undefined);
    this.tailerOptions = options.tailerOptions;
  }

  private createManagedBackgroundTracker(): ManagedBackgroundTaskTracker {
    return new ManagedBackgroundTaskTracker({
      maxInactivityMs: this.backgroundIdleMaxMs,
      now: this.now,
      probeLogActivity: this.probeTaskLogActivityFn,
    });
  }

  private clearActivityEmitTimer(runtime: ClaudeRuntimeState): void {
    if (runtime.activityEmitTimer) {
      clearTimeout(runtime.activityEmitTimer);
      runtime.activityEmitTimer = undefined;
    }
    this.clearSessionActivityEmitTimer(runtime.nativeId);
  }

  private clearSessionActivityEmitTimer(nativeId: string): void {
    const timer = this.activityEmitTimers.get(nativeId);
    if (timer) {
      clearTimeout(timer);
      this.activityEmitTimers.delete(nativeId);
    }
  }

  private computeSessionActivitySummary(
    nativeId: string,
  ): SessionActivitySummary | undefined {
    const runtimeSummary = this.runtimes
      .get(nativeId)
      ?.backgroundTasks.toActivitySummary();
    const projectedCounts = this.taskProjection.getCached(nativeId)?.counts;
    const filePath = this.idToPath.get(nativeId);
    const fallbackDiskUnknown = filePath
      ? this.metaCache.get(filePath)?.diskUnknownCount
      : undefined;
    return deriveSessionActivitySummary(
      runtimeSummary,
      projectedCounts,
      fallbackDiskUnknown,
    );
  }

  private scheduleActivitySessionEmitForThread(
    nativeId: string,
    options?: { immediate?: boolean },
  ): void {
    if (this.disposed || !this.onSessionCb) {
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
    const emitNow = () => {
      this.activityEmitTimers.delete(nativeId);
      if (this.disposed || !this.onSessionCb) {
        return;
      }
      const current = this.computeSessionActivitySummary(nativeId);
      if (
        this.lastEmittedActivityBySession.has(nativeId) &&
        activitySummariesEqual(
          this.lastEmittedActivityBySession.get(nativeId),
          current,
        )
      ) {
        return;
      }
      this.lastEmittedActivityBySession.set(
        nativeId,
        current ? { ...current } : undefined,
      );
      const liveRuntime = this.runtimes.get(nativeId);
      if (liveRuntime) {
        liveRuntime.lastEmittedActivity = current;
      }
      void this.emitSessionUpdateForThread(nativeId);
    };
    if (options?.immediate) {
      this.clearSessionActivityEmitTimer(nativeId);
      emitNow();
      return;
    }
    if (this.activityEmitTimers.has(nativeId)) {
      return;
    }
    const timer = setTimeout(emitNow, CLAUDE_ACTIVITY_COALESCE_MS);
    timer.unref();
    this.activityEmitTimers.set(nativeId, timer);
  }

  private scheduleActivitySessionEmit(
    runtime: ClaudeRuntimeState,
    options?: { immediate?: boolean },
  ): void {
    if (this.disposed || this.runtimes.get(runtime.nativeId) !== runtime) {
      return;
    }
    this.scheduleActivitySessionEmitForThread(runtime.nativeId, options);
  }

  private formatActivityKey(activity?: SessionActivitySummary): string {
    if (!activity) {
      return "";
    }
    return `${activity.backgroundRunning}\0${activity.subagentsRunning}\0${activity.unknown}\0${activity.evidence}`;
  }

  private recordEmittedState(nativeId: string, session: UnifiedSession): void {
    this.lastEmittedState.set(nativeId, {
      title: session.title,
      source: session.source,
      status: session.status,
      lockState: session.lockState,
      controlMode: session.controlMode,
      pendingCount: session.pendingInteractions?.length ?? 0,
      configKey: this.formatConfigKey(session.config),
      activityKey: this.formatActivityKey(session.activity),
    });
    this.lastEmittedActivityBySession.set(
      nativeId,
      session.activity ? { ...session.activity } : undefined,
    );
    const current = this.computeSessionActivitySummary(nativeId);
    if (activitySummariesEqual(session.activity, current)) {
      this.clearSessionActivityEmitTimer(nativeId);
    }
    const runtime = this.runtimes.get(nativeId);
    if (runtime) {
      runtime.lastEmittedActivity = session.activity;
      if (activitySummariesEqual(session.activity, current)) {
        this.clearActivityEmitTimer(runtime);
      }
    }
  }

  private hasEmittedStateChanged(
    nativeId: string,
    session: UnifiedSession,
  ): boolean {
    const prev = this.lastEmittedState.get(nativeId);
    if (!prev) {
      return true;
    }
    return (
      prev.title !== session.title ||
      prev.source !== session.source ||
      prev.status !== session.status ||
      prev.lockState !== session.lockState ||
      prev.controlMode !== session.controlMode ||
      prev.pendingCount !== (session.pendingInteractions?.length ?? 0) ||
      prev.configKey !== this.formatConfigKey(session.config) ||
      prev.activityKey !== this.formatActivityKey(session.activity)
    );
  }

  private handleStreamActivity(
    client: ClaudeStreamClient,
    nativeId: string,
    type: string,
    message: Record<string, unknown>,
  ): void {
    const runtime = this.runtimes.get(nativeId);
    if (runtime && runtime.client === client) {
      runtime.backgroundTasks.touchActivity();

      if (type === "system") {
        const subtype = asString(message.subtype);
        if (subtype === "background_tasks_changed") {
          const rawTasks = Array.isArray(message.tasks) ? message.tasks : [];
          const bgProducerTs = parseClaudeProducerTimestampMs(message);
          const activeDiskTasks =
            this.activeTails
              .get(nativeId)
              ?.normalizer.getProjectedDiskTasks() ?? [];
          const knownTimerRawIds = new Set(
            activeDiskTasks
              .filter((t) => t.kind === "timer")
              .map((t) => t.nativeTaskId),
          );
          const entries: Array<{
            id: string;
            kind: "shell" | "subagent";
            label?: string;
            startedAtMs?: number;
          }> = [];
          const activeCanonicalIds = new Set<string>();
          for (const raw of rawTasks) {
            const rec = asRecord(raw);
            const rawTaskId = asString(rec?.task_id)?.trim();
            if (!rawTaskId) {
              continue;
            }
            const taskType = asString(rec?.task_type)?.toLowerCase();
            const existingTimerMeta = runtime.liveTaskMeta.get(
              claudeCanonicalTaskId("timer", rawTaskId),
            );
            const kind: SessionTaskKind =
              taskType === "local_agent"
                ? "subagent"
                : taskType === "cron" ||
                    taskType === "timer" ||
                    Boolean(existingTimerMeta) ||
                    knownTimerRawIds.has(rawTaskId)
                  ? "timer"
                  : "shell";
            const cid = claudeCanonicalTaskId(kind, rawTaskId);
            const prev = runtime.liveTaskMeta.get(cid);
            const desc = asString(rec?.description)?.trim();
            const subType = asString(rec?.subagent_type)?.trim();
            const explicitStartMs = parseClaudeEpochMs(rec?.start_time);
            const startMs = explicitStartMs ?? bgProducerTs;
            const prevEndedMs = prev?.endedAt
              ? Date.parse(prev.endedAt)
              : Number.NaN;
            // Distinguish a genuine relaunch of a finished task ID from a late
            // buffered `background_tasks_changed` snapshot that predates completion:
            // - If `start_time` is present and <= `prev.endedAt`, it belongs to
            //   the already-finished run — skip reviving both tracker and metadata.
            // - Only mark `prev.originCallId` superseded when `start_time` is
            //   strictly after `prev.endedAt` (or `prev.endedAt` is unknown with
            //   an explicit `start_time`); when unstamped, reset display metadata
            //   without blocking the run's own delayed `task_notification`.
            const isStalePriorList = Boolean(
              prev &&
              prev.state !== "running" &&
              explicitStartMs !== undefined &&
              Number.isFinite(prevEndedMs) &&
              explicitStartMs <= prevEndedMs,
            );
            if (isStalePriorList) {
              continue;
            }
            entries.push({
              id: rawTaskId,
              kind: taskType === "local_agent" ? "subagent" : "shell",
              ...(desc ? { label: trimSummary(desc, 80) } : {}),
              ...(startMs !== undefined ? { startedAtMs: startMs } : {}),
            });
            activeCanonicalIds.add(cid);
            const isRelaunch = Boolean(prev && prev.state !== "running");
            const prevRev =
              this.taskProjection.getCached(nativeId)?.revision ?? 0;
            const nextLaunchRevision =
              !prev || isRelaunch
                ? prevRev + 1
                : (prev.launchedAtRevision ?? prevRev);
            const hasConfirmedNewerStart = Boolean(
              isRelaunch &&
              explicitStartMs !== undefined &&
              (!Number.isFinite(prevEndedMs) || explicitStartMs > prevEndedMs),
            );
            if (hasConfirmedNewerStart && prev?.originCallId) {
              runtime.supersededTaskCallIds.add(prev.originCallId);
            }
            runtime.liveTaskMeta.set(cid, {
              ...(isRelaunch
                ? {
                    id: cid,
                    nativeTaskId: rawTaskId,
                    kind,
                    state: "running" as const,
                  }
                : (prev ?? {
                    id: cid,
                    nativeTaskId: rawTaskId,
                    kind,
                    state: "running" as const,
                  })),
              kind,
              launchedAtRevision: nextLaunchRevision,
              ...(taskType
                ? { nativeTaskType: taskType }
                : isRelaunch
                  ? { nativeTaskType: undefined }
                  : {}),
              ...(desc ? { label: desc } : {}),
              ...((isRelaunch || !prev?.detail) && subType
                ? { detail: subType }
                : {}),
              state: "running",
              startedAt:
                (!isRelaunch ? prev?.startedAt : undefined) ??
                (startMs !== undefined
                  ? new Date(startMs).toISOString()
                  : new Date(this.now()).toISOString()),
              endedAt: undefined,
              ...(isRelaunch
                ? {
                    durationMs: undefined,
                    exitCode: undefined,
                    resultSummary: undefined,
                    usage: undefined,
                  }
                : {}),
            });
          }
          runtime.authoritativeBgSnapshotTurnEpoch = runtime.turnEpoch;
          if (bgProducerTs !== undefined) {
            runtime.authoritativeBgSnapshotTimestampMs = Math.max(
              runtime.authoritativeBgSnapshotTimestampMs ?? 0,
              bgProducerTs,
            );
            runtime.unstampedBgSnapshotTurnEpoch = undefined;
            runtime.diskTurnOpenersAtLastUnstampedBgSnapshot = undefined;
            runtime.unstampedBgSnapshotDiskTimestampFloorMs = undefined;
          } else {
            runtime.unstampedBgSnapshotTurnEpoch = runtime.turnEpoch;
            runtime.diskTurnOpenersAtLastUnstampedBgSnapshot =
              runtime.diskTurnOpenersObserved;
            runtime.unstampedBgSnapshotDiskTimestampFloorMs =
              runtime.lastObservedDiskTurnDurationMs;
          }
          const reconciled = runtime.backgroundTasks.reconcileTasks(entries);
          const countUpdate =
            runtime.backgroundTasks.setPendingBackgroundAgentCount(0);
          for (const [cid, meta] of runtime.liveTaskMeta) {
            if (meta.state === "running" && !activeCanonicalIds.has(cid)) {
              const hasDiskRecord = activeDiskTasks.some((t) => t.id === cid);
              if (hasDiskRecord) {
                meta.state = "unknown";
              } else {
                // Authoritative `background_tasks_changed` dropped a live-only
                // task with no corresponding disk launch record (e.g. completed
                // before any disk write); remove it rather than leaving a phantom
                // `unknown` task in `SessionTaskSnapshot` and `activity`.
                runtime.liveTaskMeta.delete(cid);
              }
            }
          }
          const changed = reconciled.changed || countUpdate.changed;
          const becameEmpty = reconciled.becameEmpty || countUpdate.becameEmpty;
          if (entries.length > 0 || becameEmpty) {
            runtime.hadPriorTurnOrTaskEvent = true;
          }
          if (
            becameEmpty &&
            runtime.status !== "running" &&
            !runtime.dispatching &&
            this.getPendingInteractions(nativeId).length === 0
          ) {
            this.scheduleIdleRelease(runtime, false);
          }
          if (changed) {
            this.scheduleActivitySessionEmit(runtime);
          }
          this.publishTaskSnapshot(nativeId);
        } else if (subtype === "task_started") {
          const id = asString(message.task_id)?.trim();
          if (id) {
            if (message.is_backgrounded === false) {
              runtime.backgroundTasks.markForegroundTask(id);
            } else {
              const taskType = asString(message.task_type)?.toLowerCase();
              const hasTimerDisk = Boolean(
                this.activeTails
                  .get(nativeId)
                  ?.normalizer.getProjectedDiskTasks()
                  .some((t) => t.kind === "timer" && t.nativeTaskId === id),
              );
              const existingTimer = runtime.liveTaskMeta.get(
                claudeCanonicalTaskId("timer", id),
              );
              const kind: SessionTaskKind =
                taskType === "local_agent"
                  ? "subagent"
                  : taskType === "cron" ||
                      taskType === "timer" ||
                      hasTimerDisk ||
                      Boolean(existingTimer)
                    ? "timer"
                    : "shell";
              const label = asString(message.description)?.trim();
              const subType = asString(message.subagent_type)?.trim();
              const toolUseId = asString(message.tool_use_id)?.trim();
              const outputFile =
                kind === "shell"
                  ? asString(message.output_file)?.trim()
                  : undefined;
              const startedAtMs =
                parseClaudeEpochMs(message.start_time) ??
                parseClaudeProducerTimestampMs(message);
              runtime.hadPriorTurnOrTaskEvent = true;
              const cid = claudeCanonicalTaskId(kind, id);
              const prev = runtime.liveTaskMeta.get(cid);
              if (toolUseId && runtime.supersededTaskCallIds.has(toolUseId)) {
                return;
              }
              if (toolUseId && runtime.completedTaskCallIds.has(toolUseId)) {
                if (prev && prev.originCallId === toolUseId) {
                  runtime.liveTaskMeta.set(cid, {
                    ...prev,
                    ...(label ? { label } : {}),
                    ...(subType && !prev.detail ? { detail: subType } : {}),
                    ...(!prev.startedAt && startedAtMs !== undefined
                      ? { startedAt: new Date(startedAtMs).toISOString() }
                      : {}),
                  });
                  this.publishTaskSnapshot(nativeId);
                }
                return;
              }
              if (
                toolUseId &&
                prev &&
                prev.state !== "running" &&
                prev.originCallId === toolUseId
              ) {
                runtime.liveTaskMeta.set(cid, {
                  ...prev,
                  ...(label ? { label } : {}),
                  ...(subType && !prev.detail ? { detail: subType } : {}),
                  ...(!prev.startedAt && startedAtMs !== undefined
                    ? { startedAt: new Date(startedAtMs).toISOString() }
                    : {}),
                });
                this.publishTaskSnapshot(nativeId);
                return;
              }
              const isRelaunch = Boolean(
                (toolUseId &&
                  prev?.originCallId &&
                  prev.originCallId !== toolUseId) ||
                (prev && prev.state !== "running"),
              );
              const prevRev =
                this.taskProjection.getCached(nativeId)?.revision ?? 0;
              const nextLaunchRevision =
                !prev || isRelaunch
                  ? prevRev + 1
                  : (prev.launchedAtRevision ?? prevRev);
              if (
                isRelaunch &&
                prev?.originCallId &&
                prev.originCallId !== toolUseId
              ) {
                runtime.supersededTaskCallIds.add(prev.originCallId);
              }
              const changed = runtime.backgroundTasks.upsertTask({
                id,
                kind,
                ...(label ? { label: trimSummary(label, 80) } : {}),
                ...(outputFile ? { logPath: outputFile } : {}),
                ...(startedAtMs !== undefined ? { startedAtMs } : {}),
              });
              runtime.liveTaskMeta.set(cid, {
                ...(isRelaunch
                  ? {
                      id: cid,
                      nativeTaskId: id,
                      kind,
                      state: "running" as const,
                    }
                  : (prev ?? {
                      id: cid,
                      nativeTaskId: id,
                      kind,
                      state: "running" as const,
                    })),
                kind,
                launchedAtRevision: nextLaunchRevision,
                ...(taskType
                  ? { nativeTaskType: taskType }
                  : isRelaunch
                    ? { nativeTaskType: undefined }
                    : {}),
                ...(label ? { label } : {}),
                ...(subType && (isRelaunch || !prev?.detail)
                  ? { detail: subType }
                  : {}),
                ...(toolUseId ? { originCallId: toolUseId } : {}),
                state: "running",
                startedAt:
                  (!isRelaunch ? prev?.startedAt : undefined) ??
                  (startedAtMs !== undefined
                    ? new Date(startedAtMs).toISOString()
                    : new Date(this.now()).toISOString()),
                endedAt: undefined,
                durationMs: undefined,
                exitCode: undefined,
                ...(isRelaunch
                  ? { resultSummary: undefined, usage: undefined }
                  : {}),
              });
              if (changed) {
                this.scheduleActivitySessionEmit(runtime);
              }
              this.publishTaskSnapshot(nativeId);
            }
          }
        } else if (subtype === "task_progress") {
          const id = asString(message.task_id)?.trim();
          if (id && message.is_backgrounded !== false) {
            const desc = asString(message.description)?.trim();
            const lastTool = asString(message.last_tool_name)?.trim();
            const rawUsage = asRecord(message.usage);
            const toolCalls = parseClaudeNonNegativeDurationMs(
              rawUsage?.tool_uses,
            );
            const tokens = parseClaudeNonNegativeDurationMs(
              rawUsage?.total_tokens,
            );
            const durationMs = parseClaudeNonNegativeDurationMs(
              rawUsage?.duration_ms,
            );
            // Only update already-tracked background tasks so foreground-only
            // subagents (`is_backgrounded: false` on `task_started`, omitted on
            // `task_progress`) and already-completed tasks are never created or revived.
            const { updated, changed } =
              runtime.backgroundTasks.updateTrackedTask(id, {
                ...(desc ? { label: trimSummary(desc, 80) } : {}),
              });
            if (updated) {
              runtime.hadPriorTurnOrTaskEvent = true;
              const inferredKind = inferClaudeTaskKindFromFrame(id, message);
              const existingMeta =
                runtime.liveTaskMeta.get(claudeCanonicalTaskId("timer", id)) ??
                (inferredKind
                  ? runtime.liveTaskMeta.get(
                      claudeCanonicalTaskId(inferredKind, id),
                    )
                  : undefined) ??
                runtime.liveTaskMeta.get(claudeCanonicalTaskId("shell", id)) ??
                runtime.liveTaskMeta.get(claudeCanonicalTaskId("subagent", id));
              if (existingMeta) {
                const summary = asString(message.summary)?.trim();
                const snippet =
                  summary ||
                  (desc && desc !== existingMeta.label
                    ? desc
                    : lastTool
                      ? `Using ${lastTool}`
                      : existingMeta.detail);
                if (snippet) {
                  existingMeta.detail = snippet;
                }
                if (toolCalls !== undefined || tokens !== undefined) {
                  existingMeta.usage = {
                    ...(existingMeta.usage ?? {}),
                    ...(toolCalls !== undefined ? { toolCalls } : {}),
                    ...(tokens !== undefined ? { tokens } : {}),
                  };
                }
                if (durationMs !== undefined) {
                  existingMeta.durationMs = durationMs;
                }
              }
              this.publishTaskSnapshot(nativeId);
            }
            if (changed) {
              this.scheduleActivitySessionEmit(runtime);
            }
          }
        } else if (subtype === "task_updated") {
          const id = asString(message.task_id)?.trim();
          const patch = asRecord(message.patch);
          const patchStatus = asString(patch?.status);
          if (id && isClaudeTerminalTaskStatus(patchStatus)) {
            runtime.hadPriorTurnOrTaskEvent = true;
            const kind = inferClaudeTaskKindFromFrame(id, message);
            const completedAtMs =
              parseClaudeEpochMs(patch?.end_time) ??
              parseClaudeProducerTimestampMs(message);
            const startedAtMs = parseClaudeEpochMs(patch?.start_time);
            const { removed, becameEmpty } =
              runtime.backgroundTasks.completeTask(
                id,
                kind || completedAtMs !== undefined || startedAtMs !== undefined
                  ? {
                      ...(kind ? { kind } : {}),
                      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
                      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
                    }
                  : undefined,
              );
            const normalizedStatus =
              normalizeClaudeTaskNoticeStatus(patchStatus) ?? "completed";
            const hasTimerDisk = Boolean(
              this.activeTails
                .get(nativeId)
                ?.normalizer.getProjectedDiskTasks()
                .some((t) => t.kind === "timer" && t.nativeTaskId === id),
            );
            const existingMeta =
              runtime.liveTaskMeta.get(claudeCanonicalTaskId("timer", id)) ??
              (kind
                ? runtime.liveTaskMeta.get(claudeCanonicalTaskId(kind, id))
                : undefined) ??
              runtime.liveTaskMeta.get(claudeCanonicalTaskId("shell", id)) ??
              runtime.liveTaskMeta.get(claudeCanonicalTaskId("subagent", id));
            const resolvedKind: SessionTaskKind =
              existingMeta?.kind ??
              (hasTimerDisk ? "timer" : (kind ?? "shell"));
            const cid =
              existingMeta?.id ?? claudeCanonicalTaskId(resolvedKind, id);
            const prev = existingMeta;
            if (prev || removed) {
              runtime.liveTaskMeta.set(cid, {
                ...(prev ?? {
                  id: cid,
                  nativeTaskId: id,
                  kind: resolvedKind,
                  state: normalizedStatus,
                }),
                state: normalizedStatus,
                ...(startedAtMs !== undefined && !prev?.startedAt
                  ? { startedAt: new Date(startedAtMs).toISOString() }
                  : {}),
                endedAt:
                  completedAtMs !== undefined
                    ? new Date(completedAtMs).toISOString()
                    : new Date(this.now()).toISOString(),
              });
            }
            if (
              becameEmpty &&
              runtime.status !== "running" &&
              !runtime.dispatching &&
              this.getPendingInteractions(nativeId).length === 0
            ) {
              this.scheduleIdleRelease(runtime, false);
            }
            if (removed) {
              this.scheduleActivitySessionEmit(runtime);
            }
            this.publishTaskSnapshot(nativeId);
          }
        } else if (subtype === "task_notification") {
          const id = asString(message.task_id)?.trim();
          runtime.hadPriorTurnOrTaskEvent = true;
          if (id) {
            const kind = inferClaudeTaskKindFromFrame(id, message);
            const toolUseId = asString(message.tool_use_id)?.trim();
            const hasTimerDisk = Boolean(
              this.activeTails
                .get(nativeId)
                ?.normalizer.getProjectedDiskTasks()
                .some((t) => t.kind === "timer" && t.nativeTaskId === id),
            );
            const existingMeta =
              runtime.liveTaskMeta.get(claudeCanonicalTaskId("timer", id)) ??
              (kind
                ? runtime.liveTaskMeta.get(claudeCanonicalTaskId(kind, id))
                : undefined) ??
              runtime.liveTaskMeta.get(claudeCanonicalTaskId("shell", id)) ??
              runtime.liveTaskMeta.get(claudeCanonicalTaskId("subagent", id));
            const existingIsActive = Boolean(
              existingMeta &&
              (existingMeta.state === "running" ||
                existingMeta.state === "unknown"),
            );
            const isStaleInvocation = Boolean(
              toolUseId &&
              (runtime.supersededTaskCallIds.has(toolUseId) ||
                (existingIsActive &&
                  existingMeta?.originCallId &&
                  existingMeta.originCallId !== toolUseId)),
            );
            if (isStaleInvocation) {
              return;
            }
            const isNewerCompletion = Boolean(
              toolUseId &&
              existingMeta?.originCallId &&
              existingMeta.originCallId !== toolUseId &&
              !existingIsActive,
            );
            if (isNewerCompletion && existingMeta?.originCallId) {
              runtime.supersededTaskCallIds.add(existingMeta.originCallId);
            }
            if (toolUseId) {
              runtime.completedTaskCallIds.add(toolUseId);
            }
            const completedAtMs =
              parseClaudeEpochMs(message.end_time) ??
              parseClaudeProducerTimestampMs(message);
            const usage = asRecord(message.usage);
            const durationMs =
              parseClaudeNonNegativeDurationMs(message.duration_ms) ??
              parseClaudeNonNegativeDurationMs(usage?.duration_ms);
            const toolCalls = parseClaudeNonNegativeDurationMs(
              usage?.tool_uses,
            );
            const tokens = parseClaudeNonNegativeDurationMs(
              usage?.total_tokens,
            );
            const startedAtMs =
              parseClaudeEpochMs(message.start_time) ??
              (completedAtMs !== undefined && durationMs !== undefined
                ? completedAtMs - durationMs
                : undefined);
            const isKnownForeground =
              runtime.backgroundTasks.isForegroundTask(id) ||
              message.is_backgrounded === false;
            const { removed, becameEmpty } =
              runtime.backgroundTasks.completeTask(
                id,
                kind || completedAtMs !== undefined || startedAtMs !== undefined
                  ? {
                      ...(kind ? { kind } : {}),
                      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
                      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
                    }
                  : undefined,
              );
            const resolvedKind: SessionTaskKind =
              existingMeta?.kind ??
              (hasTimerDisk ? "timer" : (kind ?? "shell"));
            const cid =
              existingMeta?.id ?? claudeCanonicalTaskId(resolvedKind, id);
            const prev = existingMeta;
            const status =
              normalizeClaudeTaskNoticeStatus(asString(message.status)) ??
              (!isNewerCompletion ? prev?.state : undefined) ??
              "completed";
            const summaryText = asString(message.summary)?.trim();
            const exitCode = summaryText
              ? extractClaudeExitCodeFromSummary(summaryText)
              : undefined;
            const resultSummary =
              resolvedKind === "subagent" && summaryText
                ? truncateTaskMultiline(summaryText, 2000)
                : !isNewerCompletion
                  ? prev?.resultSummary
                  : undefined;
            // Skip foreground-only `task_notification` frames (e.g. a foreground
            // `Agent` marked `is_backgrounded: false` at `task_started`) so they
            // never leak into the session background task snapshot.
            if (!isKnownForeground || prev || removed) {
              const baseMeta: ClaudeLiveTaskMeta =
                isNewerCompletion || !prev
                  ? {
                      id: cid,
                      nativeTaskId: id,
                      kind: resolvedKind,
                      state: status,
                    }
                  : prev;
              const nextLabel =
                (!isNewerCompletion ? prev?.label : undefined) ??
                (summaryText
                  ? truncateTaskSingleLine(summaryText, 160)
                  : undefined) ??
                prev?.label;
              runtime.liveTaskMeta.set(cid, {
                ...baseMeta,
                ...(nextLabel ? { label: nextLabel } : {}),
                ...(toolUseId ? { originCallId: toolUseId } : {}),
                ...(resultSummary ? { resultSummary } : {}),
                state: status,
                ...(startedAtMs !== undefined &&
                (isNewerCompletion || !prev?.startedAt)
                  ? { startedAt: new Date(startedAtMs).toISOString() }
                  : {}),
                endedAt:
                  completedAtMs !== undefined
                    ? new Date(completedAtMs).toISOString()
                    : new Date(this.now()).toISOString(),
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
                ...(toolCalls !== undefined || tokens !== undefined
                  ? {
                      usage: {
                        ...(!isNewerCompletion && prev?.usage
                          ? prev.usage
                          : {}),
                        ...(toolCalls !== undefined ? { toolCalls } : {}),
                        ...(tokens !== undefined ? { tokens } : {}),
                      },
                    }
                  : {}),
              });
            }
            if (
              becameEmpty &&
              runtime.status !== "running" &&
              !runtime.dispatching &&
              this.getPendingInteractions(nativeId).length === 0
            ) {
              this.scheduleIdleRelease(runtime, false);
            }
            if (removed) {
              this.scheduleActivitySessionEmit(runtime);
            }
            this.publishTaskSnapshot(nativeId);
          }
        } else if (
          subtype === "init" &&
          runtime.hadPriorTurnOrTaskEvent &&
          runtime.status !== "running" &&
          !runtime.activeUserMessageUuid &&
          !runtime.sendingHumanTurn
        ) {
          // Autonomous follow-up turn woken by a background task completion on an idle managed child.
          runtime.turnEpoch += 1;
          const initProducerTs = parseClaudeProducerTimestampMs(message);
          if (initProducerTs !== undefined) {
            runtime.liveBgEvidenceWatermarkMs = Math.max(
              runtime.liveBgEvidenceWatermarkMs ?? 0,
              initProducerTs,
            );
          }
          runtime.backgroundTasks.setAutonomousTurnActive(true);
          runtime.status = "running";
          runtime.interruptRequested = false;
          this.clearIdleTimer(runtime);
          void this.emitSessionUpdateForThread(nativeId);
        }
      } else if (type === "user") {
        const toolUseResult = getClaudeToolUseResultRecord(message);
        if (toolUseResult) {
          const rawContent = asRecord(message.message)?.content;
          let toolUseId: string | undefined;
          if (Array.isArray(rawContent) && rawContent.length === 1) {
            const firstBlock = asRecord(rawContent[0]);
            if (firstBlock?.type === "tool_result") {
              toolUseId = asString(firstBlock.tool_use_id)?.trim();
            }
          }
          const evidence =
            extractClaudeToolUseResultTaskEvidence(toolUseResult);
          if (evidence.shellTaskId) {
            runtime.hadPriorTurnOrTaskEvent = true;
            const hasTimerDisk = Boolean(
              this.activeTails
                .get(nativeId)
                ?.normalizer.getProjectedDiskTasks()
                .some(
                  (t) =>
                    t.kind === "timer" &&
                    t.nativeTaskId === evidence.shellTaskId,
                ),
            );
            const existingTimerMeta = runtime.liveTaskMeta.get(
              claudeCanonicalTaskId("timer", evidence.shellTaskId),
            );
            const kind: SessionTaskKind =
              hasTimerDisk || Boolean(existingTimerMeta) ? "timer" : "shell";
            const cid = claudeCanonicalTaskId(kind, evidence.shellTaskId);
            const prev = runtime.liveTaskMeta.get(cid);
            if (toolUseId && runtime.supersededTaskCallIds.has(toolUseId)) {
              return;
            }
            if (toolUseId && runtime.completedTaskCallIds.has(toolUseId)) {
              return;
            }
            if (
              toolUseId &&
              prev &&
              prev.state !== "running" &&
              prev.originCallId === toolUseId
            ) {
              return;
            }
            const isRelaunch = Boolean(
              (toolUseId &&
                prev?.originCallId &&
                prev.originCallId !== toolUseId) ||
              (prev && prev.state !== "running"),
            );
            const prevRev =
              this.taskProjection.getCached(nativeId)?.revision ?? 0;
            const nextLaunchRevision =
              !prev || isRelaunch
                ? prevRev + 1
                : (prev.launchedAtRevision ?? prevRev);
            if (
              isRelaunch &&
              prev?.originCallId &&
              prev.originCallId !== toolUseId
            ) {
              runtime.supersededTaskCallIds.add(prev.originCallId);
            }
            const changed = runtime.backgroundTasks.upsertTask({
              id: evidence.shellTaskId,
              kind,
              ...(evidence.shellLogPath
                ? { logPath: evidence.shellLogPath }
                : {}),
            });
            runtime.liveTaskMeta.set(cid, {
              ...(isRelaunch
                ? {
                    id: cid,
                    nativeTaskId: evidence.shellTaskId,
                    kind,
                    state: "running" as const,
                  }
                : (prev ?? {
                    id: cid,
                    nativeTaskId: evidence.shellTaskId,
                    kind,
                    state: "running" as const,
                  })),
              kind,
              launchedAtRevision: nextLaunchRevision,
              ...(kind === "shell" && (isRelaunch || !prev?.nativeTaskType)
                ? { nativeTaskType: "local_bash" }
                : {}),
              ...(toolUseId ? { originCallId: toolUseId } : {}),
              state: "running",
              startedAt:
                (!isRelaunch ? prev?.startedAt : undefined) ??
                new Date(this.now()).toISOString(),
              endedAt: undefined,
              durationMs: undefined,
              exitCode: undefined,
              ...(isRelaunch
                ? { resultSummary: undefined, usage: undefined }
                : {}),
            });
            if (changed) {
              this.scheduleActivitySessionEmit(runtime);
            }
            this.publishTaskSnapshot(nativeId);
          } else if (
            isClaudeToolUseResultBackgrounded(toolUseResult) &&
            evidence.agentId
          ) {
            runtime.hadPriorTurnOrTaskEvent = true;
            const startedAtMs = parseClaudeProducerTimestampMs(message);
            const cid = claudeCanonicalTaskId("subagent", evidence.agentId);
            const prev = runtime.liveTaskMeta.get(cid);
            const resolvedModel = asString(toolUseResult.resolvedModel)?.trim();
            if (toolUseId && runtime.supersededTaskCallIds.has(toolUseId)) {
              return;
            }
            if (toolUseId && runtime.completedTaskCallIds.has(toolUseId)) {
              if (prev && prev.originCallId === toolUseId) {
                runtime.liveTaskMeta.set(cid, {
                  ...prev,
                  ...(evidence.agentLabel
                    ? { label: evidence.agentLabel }
                    : {}),
                  ...(resolvedModel && !prev.detail
                    ? { detail: resolvedModel }
                    : {}),
                  ...(!prev.startedAt && startedAtMs !== undefined
                    ? { startedAt: new Date(startedAtMs).toISOString() }
                    : {}),
                });
                this.publishTaskSnapshot(nativeId);
              }
              return;
            }
            const isRelaunch = Boolean(
              toolUseId &&
              prev?.originCallId &&
              prev.originCallId !== toolUseId,
            );
            if (isRelaunch && prev?.originCallId) {
              runtime.supersededTaskCallIds.add(prev.originCallId);
            }
            const changed = runtime.backgroundTasks.upsertTask({
              id: evidence.agentId,
              kind: "subagent",
              ...(evidence.agentLabel
                ? { label: trimSummary(evidence.agentLabel, 80) }
                : {}),
              ...(startedAtMs !== undefined ? { startedAtMs } : {}),
            });
            runtime.liveTaskMeta.set(cid, {
              ...(isRelaunch
                ? {
                    id: cid,
                    nativeTaskId: evidence.agentId,
                    kind: "subagent" as const,
                    state: "running" as const,
                  }
                : (prev ?? {
                    id: cid,
                    nativeTaskId: evidence.agentId,
                    kind: "subagent" as const,
                    state: "running" as const,
                  })),
              ...(evidence.agentLabel ? { label: evidence.agentLabel } : {}),
              ...(resolvedModel && (isRelaunch || !prev?.detail)
                ? { detail: resolvedModel }
                : {}),
              ...(toolUseId ? { originCallId: toolUseId } : {}),
              state: "running",
              startedAt:
                (!isRelaunch ? prev?.startedAt : undefined) ??
                (startedAtMs !== undefined
                  ? new Date(startedAtMs).toISOString()
                  : new Date(this.now()).toISOString()),
              endedAt: undefined,
              durationMs: undefined,
              exitCode: undefined,
              ...(isRelaunch
                ? { resultSummary: undefined, usage: undefined }
                : {}),
            });
            if (changed) {
              this.scheduleActivitySessionEmit(runtime);
            }
            this.publishTaskSnapshot(nativeId);
          }
        }
      } else if (type === "assistant" && !message.parent_tool_use_id) {
        if (
          runtime.status !== "running" &&
          !runtime.activeUserMessageUuid &&
          !runtime.sendingHumanTurn
        ) {
          runtime.turnEpoch += 1;
          const assistantProducerTs = parseClaudeProducerTimestampMs(message);
          if (assistantProducerTs !== undefined) {
            runtime.liveBgEvidenceWatermarkMs = Math.max(
              runtime.liveBgEvidenceWatermarkMs ?? 0,
              assistantProducerTs,
            );
          }
          runtime.backgroundTasks.setAutonomousTurnActive(true);
          runtime.status = "running";
          runtime.interruptRequested = false;
          this.clearIdleTimer(runtime);
          void this.emitSessionUpdateForThread(nativeId);
        }
        if (!runtime.backgroundTasks.isAutonomousTurnActive) {
          runtime.journal?.message(asString(message.uuid));
        }
      }
    }
    void this.triggerImmediateTailPoll(nativeId);
  }

  /** Wires a late-bound SessionHub notification callback after hub construction. */
  setOnPendingInteractionsChanged(callback: () => void): void {
    this.onPendingInteractionsChangedFn = callback;
  }

  setOnTurnFinished(callback: (event: TurnFinishedEvent) => void): void {
    this.onTurnFinishedFn = callback;
  }

  setOnTaskStateChanged(
    callback:
      ((nativeId: string, snapshot: SessionTaskSnapshot) => void) | undefined,
  ): void {
    this.taskProjection.setOnChanged(callback);
  }

  getCachedTaskSnapshot(nativeId: string): SessionTaskSnapshot | undefined {
    const projected = this.publishTaskSnapshot(nativeId, { emit: false });
    return projected ?? this.taskProjection.getCached(nativeId);
  }

  async refreshTaskSnapshot(
    nativeId: string,
  ): Promise<SessionTaskSnapshot | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const active = await this.ensureActiveTail(nativeId);
    if (active) {
      await this.pollActiveTail(active, this.viewedNativeIds.has(nativeId));
    }
    await this.enrichSubagentMetaFromDisk(nativeId);
    return this.publishTaskSnapshot(nativeId, { emit: true });
  }

  /**
   * Best-effort enrichment of Claude subagent labels/models from
   * `<proj>/<sid>/subagents/agent-<agentId>.meta.json`. Strictly ignores
   * `meta.finished` (never trusted as liveness or completion proof).
   */
  private async enrichSubagentMetaFromDisk(nativeId: string): Promise<void> {
    if (!this.isSafeNativeId(nativeId)) {
      return;
    }
    const filePath =
      this.activeTails.get(nativeId)?.filePath ?? this.idToPath.get(nativeId);
    if (!filePath) {
      return;
    }
    const activeTasks =
      this.activeTails.get(nativeId)?.normalizer.getProjectedDiskTasks() ?? [];
    const runtimeTasks = Array.from(
      this.runtimes.get(nativeId)?.liveTaskMeta.values() ?? [],
    );
    const agentIds = new Set<string>();
    for (const t of activeTasks) {
      if (t.kind === "subagent") {
        agentIds.add(t.nativeTaskId);
      }
    }
    for (const t of runtimeTasks) {
      if (t.kind === "subagent") {
        agentIds.add(t.nativeTaskId);
      }
    }
    if (agentIds.size === 0) {
      return;
    }
    let sessionMap = this.subagentMetaCache.get(nativeId);
    if (!sessionMap) {
      sessionMap = new Map();
      this.subagentMetaCache.set(nativeId, sessionMap);
    }
    const missing = Array.from(agentIds).filter(
      (id) => !sessionMap.has(id) && this.isSafeNativeId(id),
    );
    if (missing.length === 0) {
      return;
    }
    const configuredProjectsRoot = this.getProjectsRoot();
    let canonicalProjectsRoot: string;
    try {
      canonicalProjectsRoot = await fsPromises.realpath(configuredProjectsRoot);
    } catch {
      return;
    }
    const mappedFilePath = mapDescendantToCanonicalRoot(
      configuredProjectsRoot,
      canonicalProjectsRoot,
      filePath,
      this.platform,
    );
    const subagentsDir = path.join(
      path.dirname(mappedFilePath),
      nativeId,
      "subagents",
    );
    let verifiedDir: { canonicalDir: string; dev: bigint; ino: bigint };
    try {
      verifiedDir = await assertSafeDescendantDir(
        canonicalProjectsRoot,
        subagentsDir,
        this.platform,
      );
    } catch {
      return;
    }
    for (const agentId of missing) {
      const metaPath = path.join(
        verifiedDir.canonicalDir,
        `agent-${agentId}.meta.json`,
      );
      try {
        const opened = await openSafeRegularFile(metaPath, 32 * 1024);
        let raw: string;
        try {
          raw = await opened.fh.readFile({ encoding: "utf8" });
        } finally {
          await opened.fh.close();
        }
        const parsed = asRecord(JSON.parse(raw));
        if (!parsed) {
          continue;
        }
        const agentType = asString(parsed.agentType)?.trim();
        const description = asString(parsed.description)?.trim();
        const model = asString(parsed.model)?.trim();
        sessionMap.set(agentId, {
          ...(agentType ? { agentType } : {}),
          ...(description ? { description } : {}),
          ...(model ? { model } : {}),
        });
      } catch {
        // Optional best-effort metadata; ignore missing/unreadable/symlinked files.
      }
    }
  }

  private evaluateLiveVsDiskTaskMatch(
    runtime: ClaudeRuntimeState,
    live: ClaudeLiveTaskMeta,
    existing: {
      originCallId?: string;
      state: SessionTaskState;
      endedAt?: string;
      endedAtProducerMs?: number;
    },
  ): {
    isDifferentInvocation: boolean;
    existingIsTerminal: boolean;
    diskSupersedesLiveRunning: boolean;
    verifiedCompletedAtMs?: number;
  } {
    const existingIsTerminal =
      existing.state === "completed" ||
      existing.state === "failed" ||
      existing.state === "cancelled";
    const existingEndedMs = existing.endedAt
      ? Date.parse(existing.endedAt)
      : Number.NaN;
    const verifiedCompletedAtMs = existing.endedAtProducerMs;
    const liveStartedMs = live.startedAt
      ? Date.parse(live.startedAt)
      : Number.NaN;
    const hasBothOriginCallIds = Boolean(
      live.originCallId && existing.originCallId,
    );
    const isSupersededDiskCall = Boolean(
      existing.originCallId &&
      runtime.supersededTaskCallIds.has(existing.originCallId),
    );
    const isDifferentInvocation =
      isSupersededDiskCall ||
      (hasBothOriginCallIds
        ? live.originCallId !== existing.originCallId
        : Number.isFinite(existingEndedMs) &&
          Number.isFinite(liveStartedMs) &&
          liveStartedMs > existingEndedMs);
    const hasVerifiedProvenance =
      !isDifferentInvocation &&
      (hasBothOriginCallIds
        ? live.originCallId === existing.originCallId
        : verifiedCompletedAtMs !== undefined &&
          (!Number.isFinite(liveStartedMs) ||
            verifiedCompletedAtMs >= liveStartedMs));
    const diskSupersedesLiveRunning = Boolean(
      live.state === "running" && existingIsTerminal && hasVerifiedProvenance,
    );
    return {
      isDifferentInvocation,
      existingIsTerminal,
      diskSupersedesLiveRunning,
      verifiedCompletedAtMs,
    };
  }

  private canReadClaudeShellLog(nativeTaskId: string): boolean {
    return (
      this.platform === "linux" &&
      !this.isCrossOsMountCached() &&
      /^b[0-9a-z]+$/i.test(nativeTaskId)
    );
  }

  private collectProjectedTasks(nativeId: string): {
    tasks: SessionTask[];
    extraRunningSubagents: number;
  } {
    const byId = new Map<string, SessionTask>();
    const diskById = new Map<string, ClaudeDiskTaskProjection>();
    const metaByAgent = this.subagentMetaCache.get(nativeId);
    const activeTail = this.activeTails.get(nativeId);
    const pendingByTaskId = new Map<string, string[]>();
    for (const entry of this.pendingInteractions.values()) {
      const originTaskId = entry.pending.origin?.taskId;
      if (entry.nativeId === nativeId && originTaskId) {
        const list = pendingByTaskId.get(originTaskId) ?? [];
        list.push(entry.pending.requestId);
        pendingByTaskId.set(originTaskId, list);
      }
    }
    if (activeTail) {
      for (const disk of activeTail.normalizer.getProjectedDiskTasks()) {
        diskById.set(disk.id, disk);
        const meta =
          disk.kind === "subagent"
            ? metaByAgent?.get(disk.nativeTaskId)
            : undefined;
        const label =
          disk.label !== "Subagent"
            ? disk.label
            : (meta?.description ?? meta?.agentType ?? disk.label);
        const detail =
          disk.detail ??
          (meta?.model && meta?.agentType
            ? `${meta.agentType} · ${meta.model}`
            : meta?.model || meta?.agentType);
        const pendingIds = pendingByTaskId.get(disk.id);
        byId.set(disk.id, {
          id: disk.id,
          kind: disk.kind,
          nativeTaskId: disk.nativeTaskId,
          label,
          ...(detail ? { detail } : {}),
          ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
          ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
          state: disk.state,
          stateEvidence: "transcript",
          ...(disk.startedAt ? { startedAt: disk.startedAt } : {}),
          ...(disk.endedAt ? { endedAt: disk.endedAt } : {}),
          ...(disk.durationMs !== undefined
            ? { durationMs: disk.durationMs }
            : {}),
          ...(disk.exitCode !== undefined ? { exitCode: disk.exitCode } : {}),
          ...(pendingIds && pendingIds.length > 0
            ? { pendingInteractionIds: pendingIds }
            : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(disk.kind === "subagent" ? { openTranscript: true } : {}),
            ...(disk.kind === "shell" &&
            this.canReadClaudeShellLog(disk.nativeTaskId)
              ? { readOutput: true }
              : {}),
          },
        });
      }
    }

    const runtime = this.runtimes.get(nativeId);
    let extraRunningSubagents = 0;
    if (runtime) {
      for (const live of runtime.liveTaskMeta.values()) {
        const existing = byId.get(live.id);
        const existingDisk = diskById.get(live.id);
        const meta =
          live.kind === "subagent"
            ? metaByAgent?.get(live.nativeTaskId)
            : undefined;
        const isLiveRunning = live.state === "running";
        const match = existing
          ? this.evaluateLiveVsDiskTaskMatch(runtime, live, {
              originCallId: existing.originCallId,
              state: existing.state,
              endedAt: existing.endedAt,
              endedAtProducerMs: existingDisk?.endedAtProducerMs,
            })
          : {
              isDifferentInvocation: false,
              existingIsTerminal: false,
              diskSupersedesLiveRunning: false,
              verifiedCompletedAtMs: undefined,
            };
        const { isDifferentInvocation, diskSupersedesLiveRunning } = match;
        const effectiveLiveRunning =
          isLiveRunning && !diskSupersedesLiveRunning;
        const allowDiskFallback =
          !effectiveLiveRunning && !isDifferentInvocation;
        const label =
          live.label ??
          existing?.label ??
          meta?.description ??
          meta?.agentType ??
          (live.kind === "subagent"
            ? "Subagent"
            : live.kind === "timer"
              ? "Scheduled task"
              : "Background command");
        const detail =
          live.detail ??
          (!isDifferentInvocation ? existing?.detail : undefined) ??
          (meta?.model && meta?.agentType
            ? `${meta.agentType} · ${meta.model}`
            : meta?.model || meta?.agentType);
        const resultSummary = allowDiskFallback
          ? (live.resultSummary ?? existing?.resultSummary)
          : live.resultSummary;
        const resolvedState: SessionTaskState = effectiveLiveRunning
          ? "running"
          : diskSupersedesLiveRunning
            ? existing!.state
            : live.state !== "unknown"
              ? live.state
              : ((!isDifferentInvocation ? existing?.state : undefined) ??
                "unknown");
        const stateEvidence = effectiveLiveRunning
          ? "runtime"
          : !isDifferentInvocation && existing?.stateEvidence === "transcript"
            ? "transcript"
            : "runtime";
        const resolvedOriginCallId =
          live.originCallId ??
          (!isDifferentInvocation ? existing?.originCallId : undefined);
        const resolvedKind = existing?.kind ?? live.kind;
        const pendingIds = pendingByTaskId.get(live.id);
        const canStopLiveShell = Boolean(
          runtime.client.isOpen &&
          !runtime.stopTaskUnsupported &&
          resolvedKind === "shell" &&
          live.nativeTaskType === "local_bash" &&
          resolvedState === "running" &&
          stateEvidence === "runtime" &&
          runtime.backgroundTasks.hasTask(live.nativeTaskId),
        );
        byId.set(live.id, {
          id: live.id,
          kind: resolvedKind,
          nativeTaskId: live.nativeTaskId,
          label,
          ...(detail ? { detail } : {}),
          ...(resultSummary ? { resultSummary } : {}),
          ...(resolvedOriginCallId
            ? { originCallId: resolvedOriginCallId }
            : {}),
          state: resolvedState,
          stateEvidence,
          ...(live.startedAt || (!isDifferentInvocation && existing?.startedAt)
            ? {
                startedAt:
                  live.startedAt ??
                  (!isDifferentInvocation ? existing?.startedAt : undefined),
              }
            : {}),
          ...(!effectiveLiveRunning &&
          (live.endedAt || (allowDiskFallback && existing?.endedAt))
            ? {
                endedAt:
                  live.endedAt ??
                  (allowDiskFallback ? existing?.endedAt : undefined),
              }
            : {}),
          ...(live.durationMs !== undefined
            ? { durationMs: live.durationMs }
            : allowDiskFallback && existing?.durationMs !== undefined
              ? { durationMs: existing.durationMs }
              : {}),
          ...(live.exitCode !== undefined
            ? { exitCode: live.exitCode }
            : allowDiskFallback && existing?.exitCode !== undefined
              ? { exitCode: existing.exitCode }
              : {}),
          ...(live.usage ? { usage: live.usage } : {}),
          ...(pendingIds && pendingIds.length > 0
            ? { pendingInteractionIds: pendingIds }
            : {}),
          capabilities: {
            ...PHASE1_TASK_CAPABILITIES,
            ...(resolvedKind === "subagent" ? { openTranscript: true } : {}),
            ...(resolvedKind === "shell" &&
            this.canReadClaudeShellLog(live.nativeTaskId)
              ? { readOutput: true }
              : {}),
            ...(canStopLiveShell ? { stop: true } : {}),
          },
        });
      }

      const trackerSummary = runtime.backgroundTasks.toActivitySummary();
      if (trackerSummary && trackerSummary.subagentsRunning > 0) {
        let projectedRunningSubagents = 0;
        for (const t of byId.values()) {
          if (
            t.kind === "subagent" &&
            t.state === "running" &&
            t.stateEvidence === "runtime"
          ) {
            projectedRunningSubagents += 1;
          }
        }
        extraRunningSubagents = Math.max(
          0,
          trackerSummary.subagentsRunning - projectedRunningSubagents,
        );
      }
    }

    return {
      tasks: Array.from(byId.values()),
      extraRunningSubagents,
    };
  }

  private publishTaskSnapshot(
    nativeId: string,
    options?: { emit?: boolean; rotateGeneration?: boolean },
  ): SessionTaskSnapshot | undefined {
    const activeTail = this.activeTails.get(nativeId);
    const runtime = this.runtimes.get(nativeId);
    const hadCached = Boolean(this.taskProjection.getCached(nativeId));
    if (!activeTail && !runtime && !hadCached) {
      return undefined;
    }
    const { tasks, extraRunningSubagents } =
      this.collectProjectedTasks(nativeId);
    if (tasks.length === 0 && extraRunningSubagents === 0 && !hadCached) {
      return undefined;
    }
    const { snapshot } = this.taskProjection.publish(nativeId, {
      sessionId: makeSessionId("claude", nativeId),
      tasks,
      extraRunningSubagents,
      emit: options?.emit ?? true,
      rotateGeneration: options?.rotateGeneration,
    });
    if (options?.rotateGeneration && runtime) {
      // Rebase surviving live launch revisions to the rotated generation's
      // initial revision (1) so Stop requests using the new generation/revision
      // are never rejected against a stale higher revision from before rotation.
      for (const meta of runtime.liveTaskMeta.values()) {
        if (meta.launchedAtRevision !== undefined) {
          meta.launchedAtRevision = snapshot.revision;
        }
      }
    }
    if (options?.emit !== false) {
      this.scheduleActivitySessionEmitForThread(nativeId);
    }
    return snapshot;
  }

  async readTaskOutput(
    nativeId: string,
    taskId: string,
    options?: ReadTaskOutputOptions,
  ): Promise<TaskOutputResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }
    if (!this.isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (this.platform !== "linux" || (await this.isCrossOsMountCanonical())) {
      throw new AgentControlError(
        "unsupported",
        "Claude Code background shell log viewing is only supported on local Linux hosts",
      );
    }
    let activeTail = this.activeTails.get(nativeId);
    if (!activeTail) {
      activeTail = await this.ensureActiveTail(nativeId, {
        emitInitial: false,
      });
    }
    const { tasks } = this.collectProjectedTasks(nativeId);
    const match = tasks.find((t) => t.id === taskId);
    if (!match) {
      throw new AgentControlError("task_not_found", "Task not found");
    }
    if (match.kind !== "shell" || !/^b[0-9a-z]+$/i.test(match.nativeTaskId)) {
      throw new AgentControlError(
        "unsupported",
        "Output log viewing is only supported for Claude Code background bash tasks",
      );
    }
    const uid = this.getUidFn();
    if (uid === undefined) {
      throw new AgentControlError(
        "unsupported",
        "Unable to determine local user UID for Claude Code task logs",
      );
    }
    const parentFilePath =
      activeTail?.filePath ?? (await this.resolveFilePath(nativeId));
    if (!parentFilePath) {
      throw new AgentControlError("task_not_found", "Task log file not found");
    }
    const configuredProjectsRoot = this.getProjectsRoot();
    let canonicalProjectsRoot: string;
    try {
      canonicalProjectsRoot = await fsPromises.realpath(configuredProjectsRoot);
    } catch {
      throw new AgentControlError("task_not_found", "Task log file not found");
    }
    const mappedParentPath = mapDescendantToCanonicalRoot(
      configuredProjectsRoot,
      canonicalProjectsRoot,
      parentFilePath,
      this.platform,
    );
    const projectDir = path.dirname(mappedParentPath);
    await assertSafeDescendantDir(
      canonicalProjectsRoot,
      projectDir,
      this.platform,
    );
    const encodedProjectDir = path.basename(projectDir);
    if (
      !encodedProjectDir ||
      encodedProjectDir === "." ||
      encodedProjectDir === ".." ||
      encodedProjectDir.includes("/") ||
      encodedProjectDir.includes("\\") ||
      encodedProjectDir.includes("\0") ||
      path.dirname(projectDir) !== canonicalProjectsRoot
    ) {
      throw new AgentControlError(
        "unsupported",
        "Invalid Claude Code project storage directory",
      );
    }
    const claudeTmpRoot = path.posix.join(this.getTmpDirFn(), `claude-${uid}`);
    return readSafeBoundedTailFile(
      claudeTmpRoot,
      [encodedProjectDir, nativeId, "tasks", `${match.nativeTaskId}.output`],
      options?.tailBytes,
      {
        platform: this.platform,
        requireNonGroupWorldWritable: true,
        getuid: this.getUidFn,
      },
    );
  }

  async stopTask(
    nativeId: string,
    taskId: string,
    input: StopTaskInput,
  ): Promise<StopTaskResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }
    const runtime = this.runtimes.get(nativeId);
    if (!runtime) {
      throw new AgentControlError(
        "unsupported",
        "Stopping background tasks requires a Podium-managed Claude Code runtime",
      );
    }
    if (!runtime.client.isOpen) {
      throw new AgentControlError(
        "task_conflict",
        "Managed Claude Code runtime is no longer open; refresh and try again",
      );
    }
    if (runtime.stopTaskUnsupported) {
      throw new AgentControlError(
        "unsupported",
        "This Claude Code version does not support stopping background tasks",
      );
    }
    const cached = this.taskProjection.getCached(nativeId);
    if (!cached || cached.generation !== input.generation) {
      throw new AgentControlError(
        "task_conflict",
        "Task state has changed; refresh and try again",
      );
    }
    const target = cached.tasks.find((t) => t.id === taskId);
    if (!target) {
      throw new AgentControlError("task_not_found", "Task not found");
    }
    if (target.kind !== "shell") {
      throw new AgentControlError(
        "unsupported",
        "Stopping Claude Code tasks is only supported for running background shells",
      );
    }
    const liveMeta = runtime.liveTaskMeta.get(taskId);
    if (liveMeta && liveMeta.nativeTaskType !== "local_bash") {
      throw new AgentControlError(
        "unsupported",
        "Stopping Claude Code tasks is only verified for local_bash background shells",
      );
    }
    if (
      !liveMeta ||
      liveMeta.state !== "running" ||
      !runtime.backgroundTasks.hasTask(target.nativeTaskId) ||
      (liveMeta.launchedAtRevision !== undefined &&
        input.revision < liveMeta.launchedAtRevision)
    ) {
      throw new AgentControlError(
        "task_conflict",
        "Background task is no longer running",
      );
    }

    try {
      await runtime.client.stopTask(target.nativeTaskId);
    } catch (error) {
      if (error instanceof ClaudeStreamError && error.code === "rpc_error") {
        // Classify unsupported-method responses BEFORE task-not-found checks so
        // messages like "RPC error -32601: Method not found" degrade Stop cleanly.
        if (
          /(?:unknown|unsupported|invalid)\s+(?:control\s+)?(?:subtype|method|request|command)|stop_task.*(?:unsupported|not supported|unknown)|method not found|-32601|\bunsupported\b|\bnot supported\b/i.test(
            error.message,
          )
        ) {
          runtime.stopTaskUnsupported = true;
          this.publishTaskSnapshot(nativeId);
          throw new AgentControlError(
            "unsupported",
            "This Claude Code version does not support stopping background tasks",
          );
        }
        if (
          /(?:unknown|no such|missing)\s+task|task\b.*\bnot found|\bnot running\b|already\s+(?:stopped|completed|finished|exited)/i.test(
            error.message,
          )
        ) {
          throw new AgentControlError(
            "task_conflict",
            "Background task is no longer running",
          );
        }
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to stop Claude background task: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { stopped: true, action: "stopped" };
  }

  hasActiveManagedTurn(nativeId: string): boolean {
    if (
      this.spawningRuntimes.has(nativeId) ||
      this.pendingRuntimes.has(nativeId) ||
      (this.sendAdmissions.get(nativeId) ?? 0) > 0
    ) {
      return true;
    }
    const runtime = this.runtimes.get(nativeId);
    if (!runtime) {
      return false;
    }
    return (
      runtime.status === "running" ||
      this.getForegroundPendingInteractions(nativeId).length > 0
    );
  }

  hasPendingInteractions(): boolean {
    for (const entry of this.pendingInteractions.values()) {
      if (entry.source === "hook") {
        return true;
      }
    }
    return this.getTotalInflightHookAdmissions() > 0;
  }

  private getTotalInflightHookAdmissions(): number {
    let count = 0;
    for (const set of this.inflightHookAdmissions.values()) {
      count += set.size;
    }
    return count;
  }

  private getActiveHookCount(): number {
    let count = 0;
    for (const entry of this.pendingInteractions.values()) {
      if (entry.source === "hook") {
        count++;
      }
    }
    return count;
  }

  private hasPendingHookInteraction(nativeId: string): boolean {
    for (const entry of this.pendingInteractions.values()) {
      if (entry.source === "hook" && entry.nativeId === nativeId) {
        return true;
      }
    }
    return false;
  }

  private hasActiveOrInflightHook(nativeId: string): boolean {
    if (this.hasPendingHookInteraction(nativeId)) {
      return true;
    }
    const inflight = this.inflightHookAdmissions.get(nativeId);
    return Boolean(inflight && inflight.size > 0);
  }

  private getHookPendingNativeIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.pendingInteractions.values()) {
      if (entry.source === "hook") {
        ids.add(entry.nativeId);
      }
    }
    return ids;
  }

  /**
   * Cancels in-flight hook admissions and expires pending hook interactions
   * (optionally filtered to those authenticated under an older secret generation).
   */
  releasePendingHookInteractions(
    options: {
      outcome?: InteractionOutcome;
      olderThanGeneration?: number;
    } = {},
  ): void {
    const outcome = options.outcome ?? "expired";
    const cutoffGen = options.olderThanGeneration;

    for (const set of Array.from(this.inflightHookAdmissions.values())) {
      for (const admission of Array.from(set)) {
        if (
          cutoffGen === undefined ||
          admission.authSecretGeneration < cutoffGen
        ) {
          admission.cancel();
        }
      }
    }

    for (const entry of Array.from(this.pendingInteractions.values())) {
      if (entry.source !== "hook") {
        continue;
      }
      if (cutoffGen === undefined || entry.authSecretGeneration < cutoffGen) {
        entry.settle(null, outcome);
      }
    }
  }

  private getProjectsRoot(): string {
    return path.join(this.getClaudeHome(), "projects");
  }

  private getSessionsRegistryRoot(): string {
    return path.join(this.getClaudeHome(), "sessions");
  }

  private isCrossOsMount(): boolean {
    return isCrossOsClaudeMount(this.getClaudeHome(), this.platform);
  }

  private async ensureCliAvailable(): Promise<boolean> {
    if (this.cliAvailable === undefined) {
      this.cliAvailable = await this.checkCliAvailableFn();
    }
    return this.cliAvailable;
  }

  /**
   * Scans `<claudeHome>/sessions/*.json` for live external Claude processes
   * not owned by Agent Maestro. Returns a map keyed by `sessionId`.
   */
  private async scanExternalSessionOwners(): Promise<
    Map<string, ExternalOwnerInfo>
  > {
    const owners = new Map<string, ExternalOwnerInfo>();
    const regDir = this.getSessionsRegistryRoot();
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(regDir, { withFileTypes: true });
    } catch {
      return owners;
    }

    const ownedPids = new Set<number>();
    const fallbackSpawnWindowBySession = new Map<string, number>();
    for (const runtime of this.runtimes.values()) {
      for (const pid of runtime.client.getOwnedPids()) {
        ownedPids.add(pid);
      }
      // Only fall back to spawn-time matching when `initialize` did not report
      // the real child PID (e.g. a Windows `.cmd` wrapper where `child.pid` is
      // `cmd.exe` and the real PID is missing). When `hasReportedPid` is true,
      // any other live PID for the same session is a genuine external writer.
      if (!runtime.client.hasReportedPid) {
        fallbackSpawnWindowBySession.set(runtime.nativeId, runtime.spawnedAtMs);
      }
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      let parsed: unknown;
      try {
        const raw = await fsPromises.readFile(
          path.join(regDir, entry.name),
          "utf8",
        );
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      const rec = asRecord(parsed);
      const pid = asNumber(rec?.pid);
      const sessionId = asString(rec?.sessionId);
      if (!pid || !sessionId) {
        continue;
      }

      if (ownedPids.has(pid)) {
        continue;
      }

      // Fallback ownership match only when `initialize` omitted the real PID.
      // Bounded on BOTH sides to the spawn window (`[spawnedAt - 2s, spawnedAt + 10s]`)
      // so an external Claude process opened later during the 60s idle window is
      // never misclassified as AM's own child.
      const startedAt = asNumber(rec?.startedAt);
      const amSpawnedAt = fallbackSpawnWindowBySession.get(sessionId);
      if (
        amSpawnedAt !== undefined &&
        startedAt !== undefined &&
        startedAt >= amSpawnedAt - OWNED_SPAWN_WINDOW_MS &&
        startedAt <= amSpawnedAt + OWNED_SPAWN_UPPER_WINDOW_MS
      ) {
        continue;
      }

      const pidDomain = asString(rec?.pidDomain);
      const crossOs = isForeignPidDomain(pidDomain, this.platform);
      if (!crossOs && !this.isPidAliveFn(pid)) {
        continue;
      }

      const status = asString(rec?.status);
      const entrypoint = asString(rec?.entrypoint)?.trim() || undefined;
      if (entrypoint) {
        const normalizedOwnerSource = normalizeSource(entrypoint);
        if (isNotificationExcludedSession({ source: normalizedOwnerSource })) {
          this.ownerSourceBySession.set(sessionId, normalizedOwnerSource);
        }
      }
      const existing = owners.get(sessionId);
      if (!existing || status === "busy") {
        owners.set(sessionId, { pid, status, entrypoint, crossOs });
      } else if (!existing.entrypoint && entrypoint) {
        existing.entrypoint = entrypoint;
      }
    }

    return owners;
  }

  // Claude appends accounting records on shutdown without starting a new turn.
  private lastMessageId(nativeId: string): string | undefined {
    const filePath = this.idToPath.get(nativeId);
    return filePath ? this.metaCache.get(filePath)?.lastMessageId : undefined;
  }

  private hasFilenameHeaderMismatch(nativeId: string): boolean {
    const filePath = this.idToPath.get(nativeId);
    if (filePath && nativeIdFromFilename(filePath) !== nativeId) {
      return true;
    }
    const active = this.activeTails.get(nativeId);
    if (active && nativeIdFromFilename(active.filePath) !== nativeId) {
      return true;
    }
    for (const [fp, entry] of this.metaCache.entries()) {
      if (
        entry.nativeId === nativeId &&
        nativeIdFromFilename(fp) !== nativeId
      ) {
        return true;
      }
    }
    return false;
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

  private async scanExternalSessionOwnersForDelete(
    nativeId: string,
  ): Promise<"locked" | "unlocked" | "unknown"> {
    const regDir = this.getSessionsRegistryRoot();
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(regDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return "unlocked";
      }
      return "unknown";
    }

    const ownedPids = new Set<number>();
    const fallbackSpawnWindowBySession = new Map<string, number>();
    for (const runtime of this.runtimes.values()) {
      for (const pid of runtime.client.getOwnedPids()) {
        ownedPids.add(pid);
      }
      if (!runtime.client.hasReportedPid) {
        fallbackSpawnWindowBySession.set(runtime.nativeId, runtime.spawnedAtMs);
      }
    }

    let sawUnknown = false;
    for (const entry of entries) {
      if (!entry.name.endsWith(".json")) {
        continue;
      }
      if (entry.isSymbolicLink() || !entry.isFile()) {
        sawUnknown = true;
        continue;
      }
      const pidMatch = /^(\d+)\.json$/.exec(entry.name);
      const filenamePid = pidMatch ? Number(pidMatch[1]) : undefined;

      let parsed: unknown;
      try {
        const raw = await fsPromises.readFile(
          path.join(regDir, entry.name),
          "utf8",
        );
        parsed = JSON.parse(raw);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
        if (filenamePid !== undefined && Number.isSafeInteger(filenamePid)) {
          if (ownedPids.has(filenamePid)) {
            continue;
          }
          const liveness = this.isPidAliveForDelete(filenamePid);
          if (liveness === "dead") {
            continue;
          }
        }
        sawUnknown = true;
        continue;
      }

      const rec = asRecord(parsed);
      const pid = asNumber(rec?.pid) ?? filenamePid;
      const sessionId = asString(rec?.sessionId);
      if (!pid || !sessionId) {
        if (filenamePid !== undefined && Number.isSafeInteger(filenamePid)) {
          if (ownedPids.has(filenamePid)) {
            continue;
          }
          if (this.isPidAliveForDelete(filenamePid) === "dead") {
            continue;
          }
        }
        sawUnknown = true;
        continue;
      }

      if (sessionId !== nativeId) {
        continue;
      }
      if (ownedPids.has(pid)) {
        continue;
      }

      const startedAt = asNumber(rec?.startedAt);
      const amSpawnedAt = fallbackSpawnWindowBySession.get(sessionId);
      if (
        amSpawnedAt !== undefined &&
        startedAt !== undefined &&
        startedAt >= amSpawnedAt - OWNED_SPAWN_WINDOW_MS &&
        startedAt <= amSpawnedAt + OWNED_SPAWN_UPPER_WINDOW_MS
      ) {
        continue;
      }

      const pidDomain = asString(rec?.pidDomain);
      const crossOs = isForeignPidDomain(pidDomain, this.platform);
      if (crossOs) {
        return "locked";
      }
      const liveness = this.isPidAliveForDelete(pid);
      if (liveness === "alive") {
        return "locked";
      }
      if (liveness === "unknown") {
        sawUnknown = true;
      }
    }

    return sawUnknown ? "unknown" : "unlocked";
  }

  private async hasCaseOnlyTranscriptVariant(
    nativeId: string,
  ): Promise<boolean> {
    if (!this.isSafeNativeId(nativeId)) {
      return false;
    }
    const targetName = `${nativeId}.jsonl`;
    const projectDirs = await this.listProjectDirs();
    let sawCaseMismatch = false;
    for (const { dirPath } of projectDirs) {
      const match = await checkExactCaseEntry(dirPath, targetName).catch(
        () => "missing" as const,
      );
      if (match === "exact") {
        return false;
      }
      if (match === "case_mismatch") {
        sawCaseMismatch = true;
      }
    }
    return sawCaseMismatch;
  }

  private async assertNotCaseMismatchedMutation(
    nativeId: string,
  ): Promise<void> {
    // Preserve fileless newly-created sessions and filename-divergent indexed sessions.
    if (this.createdSessions.has(nativeId)) {
      return;
    }
    const known = this.idToPath.get(nativeId);
    if (known && nativeIdFromFilename(known) !== nativeId) {
      return;
    }
    if (await this.hasCaseOnlyTranscriptVariant(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
  }

  private getSessionTranscriptMeta(nativeId: string): {
    hasExplicitSource: boolean;
    observedQuestionFingerprint?: string;
    resolvedQuestions?: Map<string, string>;
  } {
    const active = this.activeTails.get(nativeId);
    if (active?.initialized) {
      const tracking = active.normalizer.questionTracking;
      return {
        hasExplicitSource: active.normalizer.hasExplicitSource,
        observedQuestionFingerprint: tracking.observedQuestionFingerprint,
        resolvedQuestions: tracking.resolvedQuestions,
      };
    }
    const filePath = this.idToPath.get(nativeId);
    const cached = filePath ? this.metaCache.get(filePath) : undefined;
    if (cached) {
      return {
        hasExplicitSource: cached.hasExplicitSource,
        observedQuestionFingerprint: cached.observedQuestionFingerprint,
        resolvedQuestions: cached.resolvedQuestions,
      };
    }
    return { hasExplicitSource: false };
  }

  private releaseExcludedHookEntries(nativeId: string): boolean {
    const hookEntries = this.getPendingEntriesForSession(nativeId).filter(
      (entry): entry is PendingHookInteractionEntry => entry.source === "hook",
    );
    if (hookEntries.length === 0) {
      return false;
    }
    for (const entry of hookEntries) {
      entry.settle(null, "expired");
    }
    this.hookSettledAtBySession.delete(nativeId);
    this.answeredHookQuestionBySession.delete(nativeId);
    return true;
  }

  private isExcludedByOwnerRegistry(
    nativeId: string,
    owner?: ExternalOwnerInfo,
  ): boolean {
    if (owner?.entrypoint) {
      const normalized = normalizeSource(owner.entrypoint);
      if (isNotificationExcludedSession({ source: normalized })) {
        this.ownerSourceBySession.set(nativeId, normalized);
        return true;
      }
      return false;
    }
    if (this.getSessionTranscriptMeta(nativeId).hasExplicitSource) {
      return false;
    }
    return this.ownerSourceBySession.has(nativeId);
  }

  private decorateSession(
    base: UnifiedSession,
    lastTurnSignal: "running" | "idle" | undefined,
    mtimeMs: number,
    externalOwner?: ExternalOwnerInfo,
  ): UnifiedSession {
    const runtime = this.runtimes.get(base.nativeId);
    const pending = this.getPendingInteractions(base.nativeId);
    const foregroundPending = pending.filter((p) => !p.origin);
    const hasHookPending =
      !runtime && this.hasPendingHookInteraction(base.nativeId);
    const isExternallyLocked = Boolean(externalOwner) || hasHookPending;
    const lock: LockInfo | undefined = isExternallyLocked
      ? {
          state: "busy",
          reason: hasHookPending ? ATTACHED_LOCK_REASON : BUSY_LOCK_REASON,
        }
      : undefined;
    const crossOsMount = this.isCrossOsMountCached();

    const controlMode: SessionControlMode = runtime
      ? "managed"
      : hasHookPending
        ? "attached"
        : "discovered";
    let hookSettledAt = this.hookSettledAtBySession.get(base.nativeId);
    if (
      hookSettledAt !== undefined &&
      (lastTurnSignal === "idle" ||
        mtimeMs >= hookSettledAt ||
        this.now() - hookSettledAt >= RUNNING_RECENCY_MS)
    ) {
      this.hookSettledAtBySession.delete(base.nativeId);
      hookSettledAt = undefined;
    }
    const effectiveMtimeMs =
      hookSettledAt !== undefined ? Math.max(mtimeMs, hookSettledAt) : mtimeMs;
    let status: SessionStatus = runtime
      ? runtime.status
      : this.crashedSessions.has(base.nativeId)
        ? "error"
        : inferDiscoveredClaudeStatus(
            externalOwner,
            lastTurnSignal,
            effectiveMtimeMs,
            this.now(),
          );

    const transcriptMeta = this.getSessionTranscriptMeta(base.nativeId);
    let answeredQuestion = this.answeredHookQuestionBySession.get(
      base.nativeId,
    );
    if (answeredQuestion) {
      if (
        lastTurnSignal === "idle" ||
        this.now() - answeredQuestion.settledAt >= RUNNING_RECENCY_MS
      ) {
        this.answeredHookQuestionBySession.delete(base.nativeId);
        answeredQuestion = undefined;
      } else if (answeredQuestion.callId) {
        if (
          !base.observedRequestId ||
          base.observedRequestId !== answeredQuestion.callId
        ) {
          this.answeredHookQuestionBySession.delete(base.nativeId);
          answeredQuestion = undefined;
        }
      } else {
        // Retire an unbound answered-hook suppression as soon as a new
        // `AskUserQuestion` `tool_result` with a matching input fingerprint
        // appears in the current turn (covers `tool_use` + `tool_result`
        // flushing together before any intermediate poll).
        let sawNewResolvedMatch = false;
        if (transcriptMeta.resolvedQuestions) {
          for (const [resolvedId, fp] of transcriptMeta.resolvedQuestions) {
            if (
              fp === answeredQuestion.inputFingerprint &&
              !answeredQuestion.baselineResolvedIds.has(resolvedId)
            ) {
              sawNewResolvedMatch = true;
              break;
            }
          }
        }
        if (sawNewResolvedMatch) {
          this.answeredHookQuestionBySession.delete(base.nativeId);
          answeredQuestion = undefined;
        } else if (base.observedRequestId) {
          if (
            transcriptMeta.observedQuestionFingerprint ===
            answeredQuestion.inputFingerprint
          ) {
            // Bind to the matching late-flushed `AskUserQuestion` call ID so
            // subsequent passive writes stay suppressed until that call
            // resolves, while a later second question surfaces immediately.
            answeredQuestion.callId = base.observedRequestId;
          } else {
            // A distinct unanswered question appeared without our answered call
            // remaining unresolved — retire the stale suppression record.
            this.answeredHookQuestionBySession.delete(base.nativeId);
            answeredQuestion = undefined;
          }
        }
      }
    }
    const suppressObservedQuestion =
      answeredQuestion !== undefined &&
      (!answeredQuestion.callId ||
        answeredQuestion.callId === base.observedRequestId);

    const observedRequestId =
      !runtime &&
      !foregroundPending.length &&
      status === "running" &&
      !suppressObservedQuestion
        ? base.observedRequestId
        : undefined;
    if (
      observedRequestId ||
      foregroundPending.some((p) => p.kind === "user_input")
    ) {
      status = "waiting_question";
    } else if (foregroundPending.length > 0) {
      status = "waiting_approval";
    }

    const canForkBase = this.cliAvailable !== false && !crossOsMount;
    const canFork =
      canForkBase && this.hasPersistedHistoryForFork(base.nativeId);
    const isBusyOrActive =
      hasHookPending ||
      lock?.state === "busy" ||
      status === "running" ||
      status === "waiting_approval" ||
      status === "waiting_question" ||
      (runtime !== undefined && runtime.status === "running") ||
      foregroundPending.length > 0;
    const canDelete =
      !crossOsMount &&
      !isBusyOrActive &&
      !this.hasFilenameHeaderMismatch(base.nativeId);

    let capabilities: AgentCapabilities;
    if (hasHookPending) {
      capabilities = {
        ...ATTACHED_CLAUDE_CAPABILITIES,
        forkSession: canFork,
        deleteSession: false,
      };
    } else if (this.cliAvailable === false || crossOsMount) {
      capabilities = {
        ...READ_ONLY_CLAUDE_CAPABILITIES,
        deleteSession: canDelete,
      };
    } else if (runtime) {
      if (lock?.state === "busy") {
        // Keep Stop / inline approvals available if Podium's own managed child
        // is still running or awaiting approval even when an external owner appears.
        capabilities = {
          ...READ_ONLY_CLAUDE_CAPABILITIES,
          forkSession: canFork,
          interruptTurn:
            runtime.status === "running" || foregroundPending.length > 0,
          approveInteraction: pending.length > 0,
          deleteSession: false,
        };
      } else {
        const isConfigTransitioning =
          Boolean(runtime.dispatching) ||
          (this.sendAdmissions.get(base.nativeId) ?? 0) > 0 ||
          this.spawningRuntimes.has(base.nativeId) ||
          this.pendingRuntimes.has(base.nativeId);
        capabilities = {
          ...MANAGED_CLAUDE_CAPABILITIES,
          forkSession: canFork,
          renameSession:
            runtime.status !== "running" &&
            !runtime.dispatching &&
            foregroundPending.length === 0,
          configureSession:
            !isConfigTransitioning &&
            foregroundPending.length === 0 &&
            status !== "waiting_approval" &&
            status !== "waiting_question",
          deleteSession: canDelete && !runtime.dispatching,
        };
      }
    } else if (lock?.state === "busy") {
      capabilities = {
        ...READ_ONLY_CLAUDE_CAPABILITIES,
        forkSession: canFork,
        deleteSession: false,
      };
    } else {
      const isConfigTransitioning =
        (this.sendAdmissions.get(base.nativeId) ?? 0) > 0 ||
        this.spawningRuntimes.has(base.nativeId) ||
        this.pendingRuntimes.has(base.nativeId);
      capabilities = {
        ...DISCOVERED_CLAUDE_CAPABILITIES,
        forkSession: canFork,
        configureSession:
          !isConfigTransitioning &&
          foregroundPending.length === 0 &&
          status !== "running" &&
          status !== "waiting_approval" &&
          status !== "waiting_question",
        deleteSession: canDelete,
      };
    }

    // Strip any transient decorated fields from `base` so cleared locks/interactions
    // never linger via object spread.
    const {
      lockState: _prevLockState,
      lockReason: _prevLockReason,
      lastError: _prevLastError,
      pendingInteractions: _prevPending,
      observedRequestId: _prevObserved,
      activity: _prevActivity,
      ...cleanBase
    } = base;

    const created = this.createdSessions.get(base.nativeId);
    const fallbackTitle =
      cleanBase.title && cleanBase.title !== "Untitled Claude Session"
        ? cleanBase.title
        : (created?.title ?? cleanBase.title);
    const effectiveCwd = cleanBase.cwd || created?.cwd || "";
    const crashError = this.crashedSessions.get(base.nativeId);

    const queued = this.pendingConfigOverrides.get(base.nativeId);
    const restored = isExternallyLocked
      ? undefined
      : this.idleConfigs.get(base.nativeId, this.lastMessageId(base.nativeId));
    const mergedConfig = applySessionSelection(
      mergeConfigValues(created?.config, cleanBase.config),
      runtime ? this.runtimeConfigSnapshots.get(base.nativeId) : undefined,
      restored,
      queued,
    );
    const activity = this.computeSessionActivitySummary(base.nativeId);
    const liveOwnerSource =
      externalOwner?.entrypoint &&
      isNotificationExcludedSession({
        source: normalizeSource(externalOwner.entrypoint),
      })
        ? normalizeSource(externalOwner.entrypoint)
        : undefined;
    if (liveOwnerSource) {
      this.ownerSourceBySession.set(base.nativeId, liveOwnerSource);
    }
    const ownerSource =
      liveOwnerSource ?? this.ownerSourceBySession.get(base.nativeId);
    const effectiveSource =
      !transcriptMeta.hasExplicitSource &&
      cleanBase.source === "cli" &&
      ownerSource
        ? ownerSource
        : cleanBase.source;

    return {
      ...cleanBase,
      source: effectiveSource,
      ...(observedRequestId ? { observedRequestId } : {}),
      title: fallbackTitle || "Untitled Claude Session",
      cwd: effectiveCwd,
      controlMode,
      status,
      capabilities,
      ...(mergedConfig ? { config: mergedConfig } : {}),
      ...(lock
        ? {
            lockState: lock.state,
            ...(lock.reason ? { lockReason: lock.reason } : {}),
          }
        : {}),
      ...(crashError && status === "error" ? { lastError: crashError } : {}),
      ...(pending.length > 0 ? { pendingInteractions: pending } : {}),
      ...(activity ? { activity } : {}),
    };
  }

  private async emitSessionUpdateForThread(nativeId: string): Promise<void> {
    if (!this.onSessionCb) {
      return;
    }
    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    const active = this.activeTails.get(nativeId);
    let base = active?.initialized ? active.session : undefined;
    let lastTurnSignal = active?.initialized
      ? active.lastTurnSignal
      : undefined;
    let mtimeMs = active?.initialized ? active.lastMtimeMs : 0;

    if (!base) {
      const filePath = this.idToPath.get(nativeId);
      if (filePath) {
        const cached = this.metaCache.get(filePath);
        if (cached) {
          base = cached.session;
          lastTurnSignal = cached.lastTurnSignal;
          mtimeMs = cached.mtimeMs;
        }
      }
    }
    let fromCreatedOnly = false;
    if (!base) {
      const created = this.createdSessions.get(nativeId);
      if (created) {
        base = created;
        fromCreatedOnly = true;
        mtimeMs = Date.parse(created.updatedAt) || this.now();
      }
    }
    if (!base) {
      const transient = this.transientSessions.get(nativeId);
      if (transient) {
        base = transient;
        mtimeMs = Date.parse(transient.updatedAt) || this.now();
      }
    }
    if (!base) {
      const fresh = await this.getSession(nativeId);
      if (!fresh || (this.deleteGeneration.get(nativeId) ?? 0) !== gen) {
        return;
      }
      this.recordEmittedState(nativeId, fresh);
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: fresh.id,
        session: fresh,
      });
      return;
    }

    const owners = await this.scanExternalSessionOwners();
    if ((this.deleteGeneration.get(nativeId) ?? 0) !== gen) {
      return;
    }
    // Guard against stale snapshot resurrection if a fileless created session
    // was torn down and removed while `scanExternalSessionOwners()` awaited.
    if (
      fromCreatedOnly &&
      !this.createdSessions.has(nativeId) &&
      !this.runtimes.has(nativeId) &&
      !this.activeTails.has(nativeId) &&
      !this.idToPath.has(nativeId)
    ) {
      return;
    }
    const decorated = this.decorateSession(
      base,
      lastTurnSignal,
      mtimeMs,
      owners.get(nativeId),
    );
    this.recordEmittedState(nativeId, decorated);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: decorated.id,
      session: decorated,
    });
  }

  async probe(options?: ProbeOptions): Promise<AgentInfo> {
    const projectsRoot = this.getProjectsRoot();
    const warnings: string[] = [];

    this.cliAvailable = await this.checkCliAvailableFn();
    const cliVersionPromise = this.cliAvailable
      ? this.getCliVersionCached(Boolean(options?.refresh))
      : Promise.resolve(undefined);

    const crossOsMount = await this.isCrossOsMountCanonical();

    let storageReadable = false;
    let storageMissing = false;
    let storageReadError = false;
    let sessionCount = 0;
    let sessionCountCapped = false;
    try {
      const st = await fsPromises.stat(projectsRoot);
      if (!st.isDirectory()) {
        storageReadError = true;
        warnings.push(
          `Claude projects path is not a directory at ${projectsRoot}`,
        );
      } else {
        // Require both read and traverse (search) permission on POSIX so a
        // mode-0400 directory is not misreported as healthy with 0 sessions.
        await fsPromises.access(
          projectsRoot,
          fs.constants.R_OK | fs.constants.X_OK,
        );
        await fsPromises.readdir(projectsRoot);
        storageReadable = true;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        storageMissing = true;
      } else {
        storageReadError = true;
        const reason = code
          ? `${code}`
          : err instanceof Error
            ? err.message
            : String(err);
        warnings.push(
          `Claude projects directory not readable at ${projectsRoot} (${reason})`,
        );
      }
    }

    if (storageReadable) {
      try {
        const counted = await this.countRecentSessions(DEFAULT_LIST_LIMIT);
        sessionCount = counted.count;
        sessionCountCapped = counted.capped;
      } catch (err) {
        logger.debug("ClaudeDriver probe session count failed:", err);
      }
    }

    const installed = this.cliAvailable || storageReadable || storageReadError;
    if (crossOsMount && installed) {
      warnings.push(CROSS_OS_MOUNT_WARNING);
    } else if (!this.cliAvailable && (storageReadable || storageReadError)) {
      warnings.push(CLI_MISSING_REASON);
    }

    const canControl = this.cliAvailable && !crossOsMount;
    const cliVersion = await cliVersionPromise;
    return {
      id: "claude",
      displayName: "Claude Code",
      installed,
      cliAvailable: this.cliAvailable,
      ...(cliVersion ? { cliVersion } : {}),
      storagePath: projectsRoot,
      storageReadable,
      ...(storageMissing ? { storageMissing: true } : {}),
      sessionCount,
      ...(sessionCountCapped ? { sessionCountCapped: true } : {}),
      capabilities: canControl
        ? {
            ...DISCOVERED_CLAUDE_CAPABILITIES,
            forkSession: true,
            deleteSession: true,
          }
        : {
            ...READ_ONLY_CLAUDE_CAPABILITIES,
            deleteSession: !crossOsMount,
          },
      warnings,
    };
  }

  async listSessions(limit = DEFAULT_LIST_LIMIT): Promise<UnifiedSession[]> {
    await Promise.all([
      this.ensureCliAvailable(),
      this.isCrossOsMountCanonical(),
    ]);
    const boundedLimit = Math.max(1, Math.min(limit, 500));
    const [candidates, owners] = await Promise.all([
      this.collectRecentSessionFiles(boundedLimit, { refreshAllMtimes: true }),
      this.scanExternalSessionOwners(),
    ]);

    const results: UnifiedSession[] = [];
    const seenNativeIds = new Set<string>();
    for (const filePath of candidates) {
      const indexed = await this.indexFileMetadata(filePath);
      if (!indexed) {
        continue;
      }
      seenNativeIds.add(indexed.nativeId);
      const active = this.activeTails.get(indexed.nativeId);
      const useActive = Boolean(active?.initialized);
      const base = useActive ? active!.session : indexed.session;
      const turnSignal = useActive
        ? active!.lastTurnSignal
        : indexed.lastTurnSignal;
      const mtimeMs = useActive ? active!.lastMtimeMs : indexed.mtimeMs;
      results.push(
        this.decorateSession(
          base,
          turnSignal,
          mtimeMs,
          owners.get(indexed.nativeId),
        ),
      );
    }

    for (const [nativeId, created] of this.createdSessions.entries()) {
      if (seenNativeIds.has(nativeId)) {
        const diskIdx = this.idToPath.get(nativeId);
        const diskSess = diskIdx
          ? this.metaCache.get(diskIdx)?.session
          : undefined;
        if (diskSess) {
          this.maybePruneCreatedSession(nativeId, diskSess);
        }
        continue;
      }
      seenNativeIds.add(nativeId);
      const mtimeMs = Date.parse(created.updatedAt) || this.now();
      results.push(
        this.decorateSession(created, undefined, mtimeMs, owners.get(nativeId)),
      );
    }

    for (const [nativeId, transient] of this.transientSessions.entries()) {
      if (seenNativeIds.has(nativeId)) {
        this.transientSessions.delete(nativeId);
        continue;
      }
      const mtimeMs = Date.parse(transient.updatedAt) || this.now();
      results.push(
        this.decorateSession(
          transient,
          undefined,
          mtimeMs,
          owners.get(nativeId),
        ),
      );
    }

    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return results.slice(0, boundedLimit);
  }

  async getSession(nativeId: string): Promise<UnifiedSession | undefined> {
    await Promise.all([
      this.ensureCliAvailable(),
      this.isCrossOsMountCanonical(),
    ]);
    const owners = await this.scanExternalSessionOwners();

    const active = this.activeTails.get(nativeId);
    if (active) {
      await this.pollActiveTail(active, this.viewedNativeIds.has(nativeId));
      if (active.initialized) {
        return this.decorateSession(
          active.session,
          active.lastTurnSignal,
          active.lastMtimeMs,
          owners.get(nativeId),
        );
      }
    }

    const filePath = await this.resolveFilePath(nativeId);
    if (filePath) {
      const indexed = await this.indexFileMetadata(filePath);
      if (indexed) {
        this.transientSessions.delete(nativeId);
        return this.decorateSession(
          indexed.session,
          indexed.lastTurnSignal,
          indexed.mtimeMs,
          owners.get(nativeId),
        );
      }
    }

    const created = this.createdSessions.get(nativeId);
    if (created) {
      const mtimeMs = Date.parse(created.updatedAt) || this.now();
      return this.decorateSession(
        created,
        undefined,
        mtimeMs,
        owners.get(nativeId),
      );
    }

    const transient = this.transientSessions.get(nativeId);
    if (!transient) {
      return undefined;
    }
    const mtimeMs = Date.parse(transient.updatedAt) || this.now();
    return this.decorateSession(
      transient,
      undefined,
      mtimeMs,
      owners.get(nativeId),
    );
  }

  getTurnJournal(nativeId: string): TurnJournal | undefined {
    return (
      this.activeTails.get(nativeId)?.journal ??
      this.runtimes.get(nativeId)?.journal
    );
  }

  private readonly newJournal = createJournalFactory(() => this.onEventCb);

  private attachJournal(nativeId: string): TurnJournal {
    return TurnJournal.attach(this.runtimes.get(nativeId), () =>
      this.newJournal(nativeId),
    );
  }

  private readonly beginTurn = createTurnStarter(
    this.activeTails,
    (nativeId) => this.getTurnJournal(nativeId),
    this.newJournal,
  );

  async getEvents(nativeId: string, afterSeq = 0): Promise<UnifiedEvent[]> {
    const existed = this.activeTails.has(nativeId);
    const active = await this.ensureActiveTail(nativeId);
    if (!active) {
      return [];
    }
    await this.pollActiveTail(
      active,
      existed && this.viewedNativeIds.has(nativeId),
    );
    if (afterSeq <= 0) {
      return active.events.slice();
    }
    return active.events.filter((ev) => ev.seq > afterSeq);
  }

  private async resolveSafeChildTranscriptPath(
    parentNativeId: string,
    agentId: string,
  ): Promise<string | undefined> {
    if (!this.isSafeNativeId(parentNativeId) || !this.isSafeNativeId(agentId)) {
      return undefined;
    }
    const parentPath =
      this.activeTails.get(parentNativeId)?.filePath ??
      (await this.resolveFilePath(parentNativeId));
    if (!parentPath) {
      return undefined;
    }
    const configuredProjectsRoot = this.getProjectsRoot();
    let canonicalProjectsRoot: string;
    try {
      canonicalProjectsRoot = await fsPromises.realpath(configuredProjectsRoot);
    } catch {
      return undefined;
    }
    const mappedParentPath = mapDescendantToCanonicalRoot(
      configuredProjectsRoot,
      canonicalProjectsRoot,
      parentPath,
      this.platform,
    );
    const subagentsDir = path.join(
      path.dirname(mappedParentPath),
      parentNativeId,
      "subagents",
    );
    let verifiedDir: { canonicalDir: string; dev: bigint; ino: bigint };
    try {
      verifiedDir = await assertSafeDescendantDir(
        canonicalProjectsRoot,
        subagentsDir,
        this.platform,
      );
    } catch {
      return undefined;
    }
    const targetName = `agent-${agentId}.jsonl`;
    const exact = await checkExactCaseEntry(
      verifiedDir.canonicalDir,
      targetName,
    ).catch(() => "missing" as const);
    if (exact !== "exact") {
      return undefined;
    }
    const candidate = path.join(verifiedDir.canonicalDir, targetName);
    try {
      const lst = await fsPromises.lstat(candidate);
      if (!lst.isFile() || lst.isSymbolicLink()) {
        return undefined;
      }
      await fsPromises.access(candidate, fs.constants.R_OK);
      return candidate;
    } catch {
      return undefined;
    }
  }

  private async resolveOwnedChildAgent(
    parentNativeId: string,
    taskId: string,
  ): Promise<
    { agentId: string; filePath?: string; isLive: boolean } | undefined
  > {
    if (!this.isSafeNativeId(parentNativeId)) {
      return undefined;
    }
    let agentId: string | undefined;
    let isLive = false;
    const runtime = this.runtimes.get(parentNativeId);
    if (runtime) {
      for (const live of runtime.liveTaskMeta.values()) {
        if (
          live.kind === "subagent" &&
          live.id === taskId &&
          this.isSafeNativeId(live.nativeTaskId)
        ) {
          agentId = live.nativeTaskId;
          isLive = live.state === "running";
          break;
        }
      }
    }
    if (!agentId) {
      const activeTail =
        this.activeTails.get(parentNativeId) ??
        (await this.ensureActiveTail(parentNativeId));
      if (activeTail) {
        await this.pollActiveTail(
          activeTail,
          this.viewedNativeIds.has(parentNativeId),
        );
        for (const disk of activeTail.normalizer.getProjectedDiskTasks()) {
          if (
            disk.kind === "subagent" &&
            disk.id === taskId &&
            this.isSafeNativeId(disk.nativeTaskId)
          ) {
            agentId = disk.nativeTaskId;
            break;
          }
        }
      }
    }
    if (!agentId && taskId.startsWith("sub-")) {
      const candidate = taskId.slice("sub-".length);
      if (this.isSafeNativeId(candidate)) {
        const directFile = await this.resolveSafeChildTranscriptPath(
          parentNativeId,
          candidate,
        );
        if (directFile) {
          return { agentId: candidate, filePath: directFile, isLive: false };
        }
      }
    }
    if (!agentId) {
      return undefined;
    }
    const filePath = await this.resolveSafeChildTranscriptPath(
      parentNativeId,
      agentId,
    );
    if (!filePath && !isLive) {
      return undefined;
    }
    return { agentId, ...(filePath ? { filePath } : {}), isLive };
  }

  private buildClaudeChildProjectedTasks(
    tail: ClaudeChildTaskTail,
  ): SessionTask[] {
    const out: SessionTask[] = [];
    for (const disk of tail.normalizer.getProjectedDiskTasks()) {
      out.push({
        id: disk.id,
        kind: disk.kind,
        nativeTaskId: disk.nativeTaskId,
        label: disk.label,
        ...(disk.detail ? { detail: disk.detail } : {}),
        ...(disk.resultSummary ? { resultSummary: disk.resultSummary } : {}),
        ...(disk.originCallId ? { originCallId: disk.originCallId } : {}),
        state: disk.state,
        stateEvidence: "transcript",
        ...(disk.startedAt ? { startedAt: disk.startedAt } : {}),
        ...(disk.endedAt ? { endedAt: disk.endedAt } : {}),
        ...(disk.durationMs !== undefined
          ? { durationMs: disk.durationMs }
          : {}),
        ...(disk.exitCode !== undefined ? { exitCode: disk.exitCode } : {}),
        capabilities: {
          ...PHASE1_TASK_CAPABILITIES,
          ...(disk.kind === "subagent" ? { openTranscript: true } : {}),
        },
      });
    }
    return out;
  }

  private createClaudeChildTaskTail(
    key: string,
    parentNativeId: string,
    agentId: string,
    taskId: string,
    filePath?: string,
  ): ClaudeChildTaskTail {
    const tail: ClaudeChildTaskTail = {
      key,
      parentNativeId,
      agentId,
      taskId,
      ...(filePath
        ? {
            filePath,
            tailer: new JsonlTailer(filePath, this.tailerOptions),
          }
        : {}),
      normalizer: new ClaudeTranscriptNormalizer(
        agentId,
        new Date(this.now()).toISOString(),
        { acceptSidechain: true },
      ),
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
    tail: ClaudeChildTaskTail,
    emitToListeners: boolean,
  ): Promise<void> {
    if (tail.polling) {
      await tail.polling;
      return;
    }
    const run = async () => {
      const resolvedPath = await this.resolveSafeChildTranscriptPath(
        tail.parentNativeId,
        tail.agentId,
      );
      if (!resolvedPath) {
        return;
      }
      const shouldEmit = emitToListeners || tail.listeners.size > 0;
      const resetChildTailState = (emitReset: boolean) => {
        tail.normalizer = new ClaudeTranscriptNormalizer(
          tail.agentId,
          new Date(this.now()).toISOString(),
          { acceptSidechain: true },
        );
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
        if (emitReset && shouldEmit) {
          for (const listener of Array.from(tail.listeners)) {
            try {
              listener({ kind: "reset" });
            } catch {
              // Ignore listener errors.
            }
          }
        }
      };
      let switchedPath = false;
      if (!tail.tailer || tail.filePath !== resolvedPath) {
        const hadEvents = tail.events.length > 0;
        tail.filePath = resolvedPath;
        tail.fileId = undefined;
        tail.tailer = new JsonlTailer(resolvedPath, this.tailerOptions);
        tail.lastMtimeMs = 0;
        tail.lastSize = 0;
        switchedPath = hadEvents;
        resetChildTailState(hadEvents);
      }
      const safeOpenFile = async (filePath: string) => {
        const opened = await openSafeRegularFile(
          filePath,
          Number.MAX_SAFE_INTEGER,
        );
        return {
          fh: opened.fh,
          size: opened.size,
          mtimeMs: opened.mtimeMs,
          dev: opened.dev,
          ino: opened.ino,
        };
      };
      let result;
      try {
        result = await tail.tailer.readNewLines({
          openFile: safeOpenFile,
          expectedFileId: tail.fileId,
        });
      } catch (error) {
        if (error instanceof JsonlTailLimitError) {
          const warnKey = `child:${resolvedPath}`;
          if (!this.loggedTailErrors.has(warnKey)) {
            this.loggedTailErrors.add(warnKey);
            logger.warn(
              `ClaudeDriver skipped oversized child transcript ${resolvedPath}:`,
              error,
            );
          } else {
            logger.debug(
              `Failed to tail Claude child transcript ${resolvedPath}:`,
              error,
            );
          }
        } else {
          logger.debug(
            `Failed to tail Claude child transcript ${resolvedPath}:`,
            error,
          );
        }
        return;
      }
      this.loggedTailErrors.delete(`child:${resolvedPath}`);
      const currentFileId =
        result.devBigInt !== undefined && result.inoBigInt !== undefined
          ? { dev: result.devBigInt, ino: result.inoBigInt }
          : result.dev !== undefined && result.ino !== undefined
            ? { dev: result.dev, ino: result.ino }
            : undefined;
      const didReset = result.truncated;
      if (didReset) {
        resetChildTailState(!switchedPath);
      }
      for (const line of result.lines) {
        const produced = tail.normalizer.feedLine(line);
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
      tail.lastMtimeMs = result.mtimeMs || tail.lastMtimeMs;
      tail.lastSize = result.size;
      if (currentFileId) {
        tail.fileId = currentFileId;
      }
      tail.journal.reconcile(this.id, tail.events, tail.tailer.hasPartialLine);
      if (didReset || switchedPath || result.lines.length > 0) {
        const childTasks = this.buildClaudeChildProjectedTasks(tail);
        if (
          childTasks.length > 0 ||
          tail.taskProjection.getCached(tail.key) !== undefined
        ) {
          const { snapshot, changed } = tail.taskProjection.publish(tail.key, {
            sessionId: makeSessionId(
              "claude",
              `${tail.parentNativeId}:${tail.agentId}`,
            ),
            tasks: childTasks,
            rotateGeneration: didReset || switchedPath,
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
    const resolved = await this.resolveOwnedChildAgent(nativeId, taskId);
    if (!resolved) {
      return undefined;
    }
    const key = `${nativeId}:${resolved.agentId}`;
    const existing = this.childTaskTails.get(key);
    if (existing) {
      await this.pollChildTaskTail(existing, existing.listeners.size > 0);
      return afterSeq > 0
        ? existing.events.filter((ev) => ev.seq > afterSeq)
        : existing.events.slice();
    }
    if (!resolved.filePath) {
      return resolved.isLive ? [] : undefined;
    }
    const tempTail = this.createClaudeChildTaskTail(
      key,
      nativeId,
      resolved.agentId,
      taskId,
      resolved.filePath,
    );
    await this.pollChildTaskTail(tempTail, false);
    return afterSeq > 0
      ? tempTail.events.filter((ev) => ev.seq > afterSeq)
      : tempTail.events.slice();
  }

  getCachedTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): SessionTaskSnapshot | undefined {
    for (const tail of this.childTaskTails.values()) {
      if (tail.parentNativeId === nativeId && tail.taskId === taskId) {
        const cached = tail.taskProjection.getCached(tail.key);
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
    for (const tail of this.childTaskTails.values()) {
      if (tail.parentNativeId === nativeId && tail.taskId === taskId) {
        return tail.journal;
      }
    }
    return undefined;
  }

  async refreshTaskChildSnapshot(
    nativeId: string,
    taskId: string,
  ): Promise<SessionTaskSnapshot | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const resolved = await this.resolveOwnedChildAgent(nativeId, taskId);
    if (!resolved) {
      return undefined;
    }
    const key = `${nativeId}:${resolved.agentId}`;
    const existing = this.childTaskTails.get(key);
    if (existing) {
      await this.pollChildTaskTail(existing, true);
      return existing.taskProjection.getCached(key);
    }
    if (!resolved.filePath) {
      return undefined;
    }
    const tempTail = this.createClaudeChildTaskTail(
      key,
      nativeId,
      resolved.agentId,
      taskId,
      resolved.filePath,
    );
    await this.pollChildTaskTail(tempTail, false);
    return tempTail.taskProjection.getCached(key);
  }

  async subscribeTaskEvents(
    nativeId: string,
    taskId: string,
    listener: (event: SessionStreamEvent) => void,
  ): Promise<(() => void) | undefined> {
    if (this.disposed) {
      return undefined;
    }
    const resolved = await this.resolveOwnedChildAgent(nativeId, taskId);
    if (!resolved || this.disposed) {
      return undefined;
    }
    const key = `${nativeId}:${resolved.agentId}`;
    let tail = this.childTaskTails.get(key);
    let created = false;
    if (!tail) {
      tail = this.createClaudeChildTaskTail(
        key,
        nativeId,
        resolved.agentId,
        taskId,
        resolved.filePath,
      );
      this.childTaskTails.set(key, tail);
      created = true;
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
        }, this.fallbackPollMs);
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
    const out: PendingInteraction[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId) {
        out.push(entry.pending);
      }
    }
    return out;
  }

  private getForegroundPendingInteractions(
    nativeId: string,
  ): PendingInteraction[] {
    const out: PendingInteraction[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId && !entry.pending.origin) {
        out.push(entry.pending);
      }
    }
    return out;
  }

  private hasChildPendingInteractions(nativeId: string): boolean {
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId && entry.pending.origin) {
        return true;
      }
    }
    return false;
  }

  /**
   * Single source of truth for Claude profile resolution across trust lookup
   * and child process spawn env:
   * - Custom profile (`claudeHome !== ~/.claude`): read `<claudeHome>/.claude.json`
   *   and pass `CLAUDE_CONFIG_DIR = claudeHome`.
   * - Default profile (`claudeHome === ~/.claude`): read `~/.claude.json` and pass
   *   `childConfigDir = null` so `buildClaudeSpawnSpec` explicitly strips any
   *   inherited host `CLAUDE_CONFIG_DIR`.
   */
  private async resolveClaudeProfile(): Promise<{
    trustFilePath: string;
    childConfigDir: string | null;
  }> {
    const pathApi = this.platform === "win32" ? path.win32 : path.posix;
    const homeDir = pathApi.resolve(this.getHomedirFn());
    const defaultClaudeHome = pathApi.resolve(pathApi.join(homeDir, ".claude"));
    // Always resolve `effectiveClaudeHome` to an absolute path once so both
    // trust lookup (extension host) and child `CLAUDE_CONFIG_DIR` (spawned
    // with `cwd = projectDir`) refer to the exact same profile directory.
    const effectiveClaudeHome = pathApi.resolve(this.getClaudeHome());

    // Never lowercase non-drive segments on Windows because case-sensitive
    // NTFS directories can contain distinct `.Claude` vs `.claude` profiles.
    const sameExactPath = (a: string, b: string): boolean => {
      if (this.platform !== "win32") {
        return a === b;
      }
      const normDrive = (p: string): string =>
        /^[A-Za-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
      return normDrive(a) === normDrive(b);
    };

    let isDefaultProfile = false;
    if (sameExactPath(effectiveClaudeHome, defaultClaudeHome)) {
      isDefaultProfile = true;
    } else {
      const [effectiveAnchor, defaultAnchor] = await Promise.all([
        resolveExistingAnchor(effectiveClaudeHome, {
          platform: this.platform,
          homedir: this.getHomedirFn,
        }),
        resolveExistingAnchor(defaultClaudeHome, {
          platform: this.platform,
          homedir: this.getHomedirFn,
        }),
      ]);
      if (effectiveAnchor && defaultAnchor) {
        if (
          effectiveAnchor.remainingSegments.length === 0 &&
          defaultAnchor.remainingSegments.length === 0
        ) {
          isDefaultProfile = await isSameDirectory(
            effectiveAnchor.anchorReal,
            defaultAnchor.anchorReal,
            { platform: this.platform },
          );
        } else if (
          effectiveAnchor.remainingSegments.length ===
            defaultAnchor.remainingSegments.length &&
          (await isSameDirectory(
            effectiveAnchor.anchorReal,
            defaultAnchor.anchorReal,
            { platform: this.platform },
          ))
        ) {
          isDefaultProfile = effectiveAnchor.remainingSegments.every(
            (seg, idx) => seg === (defaultAnchor.remainingSegments[idx] ?? ""),
          );
        }
      }
    }

    if (isDefaultProfile) {
      return {
        trustFilePath: pathApi.join(homeDir, ".claude.json"),
        childConfigDir: null,
      };
    }
    return {
      trustFilePath: pathApi.join(effectiveClaudeHome, ".claude.json"),
      childConfigDir: effectiveClaudeHome,
    };
  }

  private async isClaudeProjectTrustedInFile(
    trustFilePath: string,
    canonicalCwd: string,
  ): Promise<boolean> {
    let raw: string;
    try {
      raw = await fsPromises.readFile(trustFilePath, "utf8");
    } catch {
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    const projects = asRecord(asRecord(parsed)?.projects);
    if (!projects) {
      return false;
    }
    for (const [projectPath, rawEntry] of Object.entries(projects)) {
      const entry = asRecord(rawEntry);
      if (entry?.hasTrustDialogAccepted !== true) {
        continue;
      }
      try {
        const canonicalProject = await resolveLocalRealpath(projectPath, {
          platform: this.platform,
          homedir: this.getHomedirFn,
        });
        if (
          await isWithinRoot(canonicalProject, canonicalCwd, {
            platform: this.platform,
          })
        ) {
          return true;
        }
      } catch {
        // Ignore stale or invalid project path entries in .claude.json.
      }
    }
    return false;
  }

  private maybePruneCreatedSession(
    nativeId: string,
    diskSession: UnifiedSession,
  ): void {
    if (!this.createdSessions.has(nativeId)) {
      return;
    }
    const hasTitle =
      Boolean(diskSession.title) &&
      diskSession.title !== "Untitled Claude Session";
    const hasCwd = Boolean(diskSession.cwd);
    if (hasTitle && hasCwd && this.idToPath.has(nativeId)) {
      this.createdSessions.delete(nativeId);
    }
  }

  private hasPersistedHistoryForFork(nativeId: string): boolean {
    const active = this.activeTails.get(nativeId);
    if (active && active.lastSize > 0) {
      return true;
    }
    const filePath = this.idToPath.get(nativeId);
    if (!filePath) {
      return false;
    }
    const cached = this.metaCache.get(filePath);
    if (cached) {
      return cached.size > 0;
    }
    return true;
  }

  private async isCrossOsMountCanonical(): Promise<boolean> {
    const home = this.getClaudeHome();
    const crossOs = await isCrossOsStorageHome(home, this.platform);
    this.canonicalCrossOsCache = { home, crossOs };
    return crossOs;
  }

  private isCrossOsMountCached(): boolean {
    const home = this.getClaudeHome();
    if (this.canonicalCrossOsCache?.home === home) {
      return this.canonicalCrossOsCache.crossOs;
    }
    return this.isCrossOsMount();
  }

  private async appendJsonlRecordSafely(
    filePath: string,
    recordLine: string,
  ): Promise<void> {
    if (!(await this.isRegularFileWithinProjectsRoot(filePath))) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    let prefix = "";
    let expectedIno: number;
    let expectedDev: number;
    let readHandle: fsPromises.FileHandle;
    try {
      readHandle = await fsPromises.open(
        filePath,
        fs.constants.O_RDONLY | O_NOFOLLOW_FLAG,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOENT") {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw error;
    }
    try {
      const rStat = await readHandle.stat();
      if (!rStat.isFile()) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      expectedIno = rStat.ino;
      expectedDev = rStat.dev;
      if (rStat.size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        const { bytesRead } = await readHandle.read(
          lastByte,
          0,
          1,
          rStat.size - 1,
        );
        if (bytesRead === 1 && lastByte[0] !== 0x0a) {
          prefix = "\n";
        }
      }
    } finally {
      await readHandle.close();
    }

    if (!(await this.isRegularFileWithinProjectsRoot(filePath))) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    let appendHandle: fsPromises.FileHandle;
    try {
      appendHandle = await fsPromises.open(
        filePath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | O_NOFOLLOW_FLAG,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOENT") {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw error;
    }
    try {
      const wStat = await appendHandle.stat();
      if (
        !wStat.isFile() ||
        wStat.ino !== expectedIno ||
        wStat.dev !== expectedDev
      ) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      const payload = Buffer.from(`${prefix}${recordLine}`, "utf8");
      let offset = 0;
      while (offset < payload.length) {
        const { bytesWritten } = await appendHandle.write(
          payload,
          offset,
          payload.length - offset,
        );
        if (bytesWritten <= 0) {
          throw new Error("Short write while appending JSONL record");
        }
        offset += bytesWritten;
      }
    } finally {
      await appendHandle.close();
    }
  }

  async forkSession(
    nativeId: string,
    input: DriverForkSessionInput,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }
    if (!this.isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsMountCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    await this.assertNotCaseMismatchedMutation(nativeId);

    const verifiedCwd = await verifyAuthorizedDirectoryIdentity(
      input.canonicalCwd,
      input.cwdIdentity,
      {
        platform: this.platform,
        homedir: this.getHomedirFn,
      },
    );
    const cwd = verifiedCwd.canonicalPath;

    // Enforce Claude workspace trust identically to createSession.
    const profile = await this.resolveClaudeProfile();
    const trustedByClaudeConfig = await this.isClaudeProjectTrustedInFile(
      profile.trustFilePath,
      cwd,
    );
    const trustedByVsCode = trustedByClaudeConfig
      ? true
      : Boolean(await this.isTrustedWorkspacePathFn?.(cwd));
    if (!trustedByClaudeConfig && !trustedByVsCode) {
      throw new AgentControlError(
        "workspace_forbidden",
        "Claude Code requires a trusted workspace before forking a session. Open and trust this folder in VS Code or run 'claude' once in that directory.",
      );
    }

    const sourcePath = await this.resolveFilePath(nativeId);
    if (!sourcePath) {
      throw new AgentControlError(
        "unsupported",
        "Session has no persisted transcript on disk yet",
      );
    }

    const configuredProjectsRoot = this.getProjectsRoot();
    let canonicalProjectsRoot: string;
    try {
      canonicalProjectsRoot = await fsPromises.realpath(configuredProjectsRoot);
    } catch {
      throw new AgentControlError(
        "unsupported",
        "Claude projects directory is not accessible",
      );
    }
    const mappedSourcePath = mapDescendantToCanonicalRoot(
      configuredProjectsRoot,
      canonicalProjectsRoot,
      sourcePath,
      this.platform,
    );
    const projectDir = path.dirname(mappedSourcePath);
    const projectDirIdentity = await assertSafeDescendantDir(
      canonicalProjectsRoot,
      projectDir,
      this.platform,
    );

    const indexedSource = await this.indexFileMetadata(sourcePath);
    const sourceTitle = indexedSource?.session.title;

    const opened = await openSafeRegularFile(
      mappedSourcePath,
      FORK_SOURCE_MAX_BYTES,
    );
    if (opened.size === 0) {
      await opened.fh.close().catch(() => undefined);
      throw new AgentControlError(
        "unsupported",
        "Session has no persisted transcript on disk yet",
      );
    }

    const forkedNativeId = randomUUID();
    const forkedTitle = deriveForkTitle(sourceTitle, input.title);
    const serializedIdentity: SerializedCwdIdentity =
      serializeCwdIdentity(verifiedCwd);

    const tmpPath = path.join(
      projectDir,
      `.fork-${forkedNativeId}.${process.pid}.tmp`,
    );
    const targetPath = path.join(projectDir, `${forkedNativeId}.jsonl`);

    // True streaming clone with UTF-8 `StringDecoder` and O(1) memory:
    // write rewritten records incrementally into `tmpPath`, track byte offsets of
    // any trailing unresolved `tool_use` turn, and `ftruncate` only if the
    // transcript *ends* with an unresolved `tool_use` turn.
    let writeHandle: fsPromises.FileHandle | undefined;
    let stagingId: { dev: bigint; ino: bigint } | undefined;
    let published = false;
    try {
      await reverifyDirIdentity(
        canonicalProjectsRoot,
        projectDir,
        projectDirIdentity,
        this.platform,
      );
      writeHandle = await fsPromises.open(
        tmpPath,
        fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          fs.constants.O_WRONLY |
          O_NOFOLLOW_FLAG,
        0o600,
      );
      const createdStat = await writeHandle.stat({ bigint: true });
      stagingId = { dev: createdStat.dev, ino: createdStat.ino };
      if (this.platform !== "win32") {
        await writeHandle.chmod(0o600);
      }

      const chunkSize = 64 * 1024;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, opened.size));
      const decoder = new StringDecoder("utf8");
      let readOffset = 0;
      let carry = "";
      let lineNumber = 0;
      let bytesWritten = 0;
      let safeMessageCount = 0;
      let trailingPendingToolUses: Set<string> | undefined;
      let trailingCutoffOffset: number | undefined;
      let safeMessageCountAtCutoff = 0;

      const writeLine = async (line: string): Promise<number> => {
        const payload = Buffer.from(line, "utf8");
        let off = 0;
        while (off < payload.length) {
          const res = await writeHandle!.write(
            payload,
            off,
            payload.length - off,
          );
          if (res.bytesWritten <= 0) {
            throw new Error("Short write while cloning Claude session");
          }
          off += res.bytesWritten;
        }
        bytesWritten += payload.length;
        return payload.length;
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
            `Cannot fork Claude session: corrupt JSONL record at line ${lineNumber}`,
          );
        }
        const rec = asRecord(parsed);
        if (!rec) {
          if (isFinalPartial) {
            return;
          }
          throw new AgentControlError(
            "unsupported",
            `Cannot fork Claude session: invalid JSONL object at line ${lineNumber}`,
          );
        }
        const type = asString(rec.type) ?? "";
        if (
          type === "custom-title" ||
          type === "agent-name" ||
          type === "podium-fork-config"
        ) {
          return;
        }

        const recordStartOffset = bytesWritten;
        const toolUseIds: string[] = [];
        const toolResultIds: string[] = [];
        let hasUserText = false;
        if (rec.isSidechain !== true) {
          const msg = asRecord(rec.message);
          const content = msg?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              const b = asRecord(block);
              if (!b) {
                continue;
              }
              if (type === "assistant" && b.type === "tool_use") {
                const id = asString(b.id);
                if (id) {
                  toolUseIds.push(id);
                }
              } else if (type === "user" && b.type === "tool_result") {
                const id = asString(b.tool_use_id);
                if (id) {
                  toolResultIds.push(id);
                }
              } else if (type === "user" && b.type === "text") {
                if (asString(b.text)?.trim()) {
                  hasUserText = true;
                }
              }
            }
          } else if (type === "user" && typeof content === "string") {
            if (content.trim().length > 0) {
              hasUserText = true;
            }
          }

          if (type === "assistant" && toolUseIds.length > 0) {
            if (!trailingPendingToolUses) {
              trailingPendingToolUses = new Set<string>();
              trailingCutoffOffset = recordStartOffset;
              safeMessageCountAtCutoff = safeMessageCount;
            }
            for (const id of toolUseIds) {
              trailingPendingToolUses.add(id);
            }
          } else if (type === "user" && toolResultIds.length > 0) {
            if (trailingPendingToolUses) {
              for (const id of toolResultIds) {
                trailingPendingToolUses.delete(id);
              }
              if (trailingPendingToolUses.size === 0) {
                trailingPendingToolUses = undefined;
                trailingCutoffOffset = undefined;
              }
            }
          } else if (
            type === "user" &&
            hasUserText &&
            rec.isMeta !== true &&
            rec.isCompactSummary !== true &&
            !isClaudeTaskNotificationRecord(
              rec,
              extractUserText(content).trim(),
            )
          ) {
            // A subsequent qualifying user turn supersedes any earlier interrupted
            // tool_use; never clear on same-turn assistant text lines or passive task notices.
            trailingPendingToolUses = undefined;
            trailingCutoffOffset = undefined;
          }
        }

        const cloned: Record<string, unknown> = { ...rec };
        if (typeof cloned.sessionId === "string") {
          cloned.sessionId = forkedNativeId;
        }
        if (typeof cloned.cwd === "string") {
          cloned.cwd = cwd;
        }
        if (typeof cloned.permissionMode === "string") {
          cloned.permissionMode = "default";
        }
        await writeLine(`${JSON.stringify(cloned)}\n`);

        if (
          (type === "user" || type === "assistant") &&
          rec.isSidechain !== true
        ) {
          safeMessageCount += 1;
        }
      };

      while (readOffset < opened.size) {
        const toRead = Math.min(buf.length, opened.size - readOffset);
        const { bytesRead } = await opened.fh.read(buf, 0, toRead, readOffset);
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
      carry += decoder.end();
      if (carry.trim().length > 0) {
        // Incomplete trailing line (no newline at snapshot boundary): parse if valid JSON, drop silently if partial.
        await processLine(carry, true);
      }

      if (
        trailingPendingToolUses &&
        trailingPendingToolUses.size > 0 &&
        trailingCutoffOffset !== undefined
      ) {
        await writeHandle.truncate(trailingCutoffOffset);
        bytesWritten = trailingCutoffOffset;
        safeMessageCount = safeMessageCountAtCutoff;
      }

      if (safeMessageCount <= 0) {
        throw new AgentControlError(
          "unsupported",
          "Session has no complete resumable conversation history to fork",
        );
      }

      const customTitleRecord = {
        type: "custom-title",
        customTitle: forkedTitle,
        sessionId: forkedNativeId,
        forkedFrom: makeSessionId("claude", nativeId),
        podiumForkSafeMode: "default",
        podiumForkCwdIdentity: serializedIdentity,
      };
      const tailPayload = Buffer.from(
        `${JSON.stringify(customTitleRecord)}\n`,
        "utf8",
      );
      let tailOff = 0;
      while (tailOff < tailPayload.length) {
        const res = await writeHandle.write(
          tailPayload,
          tailOff,
          tailPayload.length - tailOff,
          bytesWritten + tailOff,
        );
        if (res.bytesWritten <= 0) {
          throw new Error("Short write while appending fork metadata");
        }
        tailOff += res.bytesWritten;
      }

      await writeHandle.sync();
      await writeHandle.close();
      writeHandle = undefined;

      await reverifyDirIdentity(
        canonicalProjectsRoot,
        projectDir,
        projectDirIdentity,
        this.platform,
      );
      const preRenameStat = await fsPromises.lstat(tmpPath, { bigint: true });
      if (
        preRenameStat.isSymbolicLink() ||
        !preRenameStat.isFile() ||
        (stagingId.ino !== 0n &&
          preRenameStat.ino !== 0n &&
          (preRenameStat.dev !== stagingId.dev ||
            preRenameStat.ino !== stagingId.ino))
      ) {
        throw new AgentControlError(
          "runtime_unavailable",
          "Forked Claude staging file changed unexpectedly before publication",
        );
      }
      await fsPromises.rename(tmpPath, targetPath);
      published = true;
    } catch (err) {
      await writeHandle?.close().catch(() => undefined);
      if (stagingId && !published) {
        try {
          await reverifyDirIdentity(
            canonicalProjectsRoot,
            projectDir,
            projectDirIdentity,
            this.platform,
          );
          await unlinkOwnedStagingFile(tmpPath, stagingId);
        } catch {
          // Never unlink if parent directory or staging inode changed.
        }
      }
      if (err instanceof AgentControlError) {
        throw err;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to write forked Claude session: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      await opened.fh.close().catch(() => undefined);
    }

    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId("claude", forkedNativeId),
        },
      );
    }

    this.projectDirCache.delete(projectDir);
    if (this.watching) {
      this.ensureDirWatched(projectDir);
    }
    this.pendingConfigOverrides.set(forkedNativeId, {
      permissionMode: "default",
    });

    let indexedFork: IndexedFile | undefined;
    try {
      indexedFork = await this.indexFileMetadata(targetPath);
    } catch (err) {
      throw new AgentControlError(
        "runtime_unavailable",
        `Unable to index forked Claude session: ${err instanceof Error ? err.message : String(err)}`,
        {
          uncertainDispatch: true,
          sessionId: makeSessionId("claude", forkedNativeId),
        },
      );
    }
    if (!indexedFork) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Unable to index forked Claude session",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId("claude", forkedNativeId),
        },
      );
    }
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
        {
          uncertainDispatch: true,
          sessionId: makeSessionId("claude", forkedNativeId),
        },
      );
    }
    const decorated = this.decorateSession(
      indexedFork.session,
      indexedFork.lastTurnSignal,
      indexedFork.mtimeMs,
      undefined,
    );
    this.recordEmittedState(forkedNativeId, decorated);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: decorated.id,
      session: decorated,
    });
    return decorated;
  }

  async createSession(
    input: Omit<CreateSessionInput, "agentId" | "clientRequestId">,
  ): Promise<CreateSessionResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }
    if (await this.isCrossOsMountCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    const text = input.text.trim();
    if (!text) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }
    const rawCwd = input.cwd.trim();
    let authorizedIdentity: AuthorizedCwdIdentity;
    try {
      authorizedIdentity = await verifyAuthorizedDirectoryIdentity(
        rawCwd,
        input.cwdIdentity,
        {
          platform: this.platform,
          homedir: this.getHomedirFn,
        },
      );
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      throw new AgentControlError(
        "invalid_cwd",
        "Working directory does not exist",
      );
    }
    const cwd = authorizedIdentity.canonicalPath;

    const requestedModel = input.config?.model?.trim() || undefined;
    const requestedEffort =
      input.config?.effort?.trim().toLowerCase() || undefined;
    if (requestedEffort && !CLAUDE_VALID_EFFORTS.has(requestedEffort)) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Claude Code reasoning effort "${input.config?.effort}"`,
      );
    }
    const targetPermissionMode =
      input.config?.permissionMode?.trim() || "default";
    if (!CLAUDE_VALID_PERMISSION_MODES.has(targetPermissionMode)) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Claude Code permission mode "${targetPermissionMode}"`,
      );
    }

    // Resolve Claude profile once for BOTH trust verification AND child spawn env.
    const profile = await this.resolveClaudeProfile();
    const trustedByClaudeConfig = await this.isClaudeProjectTrustedInFile(
      profile.trustFilePath,
      cwd,
    );
    const trustedByVsCode = trustedByClaudeConfig
      ? true
      : Boolean(await this.isTrustedWorkspacePathFn?.(cwd));
    if (!trustedByClaudeConfig && !trustedByVsCode) {
      throw new AgentControlError(
        "workspace_forbidden",
        "Claude Code requires a trusted workspace before starting a new headless session. Open and trust this folder in VS Code or run 'claude' once in that directory.",
      );
    }

    const nativeId = randomUUID();
    const connSeq = this.nextConnSeq++;
    const spawnedAtMs = this.now();
    const wantsBypassMode = targetPermissionMode === "bypassPermissions";

    const spawnAndConnect = async (
      allowBypassFlag: boolean,
    ): Promise<{
      client: ClaudeStreamClient;
      initRaw: Record<string, unknown>;
    }> => {
      // Re-verify canonical directory identity against the authorized `(dev, ino)`
      // right before EVERY child spawn (including the retry without bypass flag).
      let spawnCwd: string;
      try {
        const verified = await verifyAuthorizedDirectoryIdentity(
          cwd,
          authorizedIdentity,
          {
            platform: this.platform,
            homedir: this.getHomedirFn,
          },
        );
        spawnCwd = verified.canonicalPath;
      } catch (error) {
        if (error instanceof AgentControlError) {
          throw error;
        }
        throw new AgentControlError(
          "invalid_cwd",
          "Working directory does not exist",
        );
      }

      const c = this.createClientFn({
        sessionId: nativeId,
        mode: "create",
        cwd: spawnCwd,
        claudeHome: profile.childConfigDir,
        claudeCommand: this.claudeCommand,
        allowDangerouslySkipPermissions: allowBypassFlag,
        ...(requestedModel ? { initialModel: requestedModel } : {}),
        ...(requestedEffort ? { initialEffort: requestedEffort } : {}),
        initialPermissionMode: targetPermissionMode,
        onControlRequest: (req) =>
          this.handleControlRequest(c, connSeq, nativeId, req),
        onControlCancel: (controlReqId) =>
          this.handleControlCancel(c, connSeq, nativeId, controlReqId),
        onResult: (res) => this.handleResult(c, nativeId, res),
        onStreamActivity: (type, message) =>
          this.handleStreamActivity(c, nativeId, type, message),
        onSessionIdMismatch: (reportedId) => {
          const msg = `Claude Code reported mismatched session ID "${reportedId}" (expected "${nativeId}")`;
          this.crashedSessions.set(nativeId, msg);
        },
        onClose: (reason) => this.handleClientClosed(c, reason),
      });
      this.connectingClients.add(c);
      try {
        const initRes = await c.connect();
        return { client: c, initRaw: initRes.raw };
      } catch (error) {
        this.retainClosingClient(nativeId, c);
        c.close();
        throw error;
      } finally {
        this.connectingClients.delete(c);
      }
    };

    this.spawningRuntimes.add(nativeId);
    let client: ClaudeStreamClient | undefined;
    let initRaw: Record<string, unknown> = {};
    let effectivePermissionMode: string | undefined;
    try {
      const tryBypassFlag = !this.allowBypassFlagUnsupported || wantsBypassMode;
      try {
        const connected = await spawnAndConnect(tryBypassFlag);
        client = connected.client;
        initRaw = connected.initRaw;
      } catch (error) {
        if (
          tryBypassFlag &&
          !this.disposed &&
          isBypassPermissionFlagRejectedError(error)
        ) {
          if (wantsBypassMode) {
            this.allowBypassFlagUnsupported = true;
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Claude Code rejected bypassPermissions mode: ${error.message}`
                : "Claude Code rejected bypassPermissions mode in this environment",
            );
          }
          const retryConnected = await spawnAndConnect(false);
          this.allowBypassFlagUnsupported = true;
          client = retryConnected.client;
          initRaw = retryConnected.initRaw;
        } else {
          throw error;
        }
      }

      this.captureClaudeInitCatalog(initRaw, false);

      if (this.disposed || !client.isOpen) {
        this.retainClosingClient(nativeId, client);
        client.close();
        throw new AgentControlError(
          "runtime_unavailable",
          this.disposed
            ? "Claude driver has been disposed"
            : "Claude Code process closed before message could be sent",
        );
      }

      // Always reconcile targetPermissionMode (including default "default")
      // against initialize.current_permission_mode so local settings.json
      // defaults such as bypassPermissions cannot slip through.
      effectivePermissionMode = asString(initRaw.current_permission_mode);
      if (effectivePermissionMode !== targetPermissionMode) {
        this.connectingClients.add(client);
        try {
          const appliedMode =
            await client.setPermissionMode(targetPermissionMode);
          const resolvedMode = appliedMode ?? targetPermissionMode;
          if (resolvedMode !== targetPermissionMode) {
            throw new Error(
              `Claude Code remained in "${resolvedMode}" instead of "${targetPermissionMode}"`,
            );
          }
          effectivePermissionMode = resolvedMode;
        } catch (error) {
          this.retainClosingClient(nativeId, client);
          client.close();
          if (this.disposed) {
            throw new AgentControlError(
              "runtime_unavailable",
              "Claude driver has been disposed",
            );
          }
          throw new AgentControlError(
            "unsupported",
            error instanceof Error
              ? `Claude Code rejected permission mode "${targetPermissionMode}": ${error.message}`
              : `Claude Code rejected permission mode "${targetPermissionMode}"`,
          );
        } finally {
          this.connectingClients.delete(client);
        }
      }

      if (this.disposed || !client.isOpen) {
        this.retainClosingClient(nativeId, client);
        client.close();
        throw new AgentControlError(
          "runtime_unavailable",
          "Claude Code closed before turn 1 could start",
        );
      }

      const initialConfig = mergeConfigValues({
        ...(requestedModel ? { model: requestedModel } : {}),
        ...(requestedEffort ? { effort: requestedEffort } : {}),
        permissionMode: effectivePermissionMode ?? targetPermissionMode,
      });
      if (initialConfig) {
        this.runtimeConfigSnapshots.set(nativeId, initialConfig);
      }

      const nowIso = new Date(this.now()).toISOString();
      const initialSession: UnifiedSession = {
        id: makeSessionId("claude", nativeId),
        agentId: "claude",
        nativeId,
        title: truncateTitle(text) || "Untitled Claude Session",
        cwd,
        source: "podium",
        controlMode: "managed",
        status: "running",
        capabilities: {
          ...MANAGED_CLAUDE_CAPABILITIES,
          renameSession: false,
        },
        ...(initialConfig ? { config: initialConfig } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const runtime: ClaudeRuntimeState = {
        nativeId,
        cwd,
        client,
        connSeq,
        spawnedAtMs,
        status: "running",
        interruptRequested: false,
        idleScheduleSeq: 0,
        backgroundTasks: this.createManagedBackgroundTracker(),
        liveTaskMeta: new Map(),
        supersededTaskCallIds: new Set(),
        completedTaskCallIds: new Set(),
        diskReadFloorOffset: 0,
        turnEpoch: 1,
        diskTurnOpenersObserved: 0,
      };

      this.crashedSessions.delete(nativeId);
      this.runtimes.set(nativeId, runtime);
      this.createdSessions.set(nativeId, initialSession);

      try {
        runtime.journal = this.beginTurn(nativeId, text, true);
        runtime.activeUserMessageUuid = client.sendUserMessage(text);
      } catch (error) {
        this.runtimes.delete(nativeId);
        this.createdSessions.delete(nativeId);
        this.runtimeConfigSnapshots.delete(nativeId);
        this.retainClosingClient(nativeId, client);
        client.close();
        throw new AgentControlError(
          "runtime_unavailable",
          error instanceof Error
            ? `Failed to send initial prompt to Claude Code: ${error.message}`
            : "Failed to send initial prompt to Claude Code",
        );
      }

      if (this.watching) {
        void this.refreshProjectDirWatchers();
      }

      const session = this.decorateSession(
        initialSession,
        undefined,
        spawnedAtMs,
      );
      this.recordEmittedState(nativeId, session);
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: session.id,
        session,
      });
      return { session };
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? error.message
          : "Failed to start Claude Code session",
      );
    } finally {
      this.spawningRuntimes.delete(nativeId);
    }
  }

  async sendMessage(
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }

    const text = input.text.trim();
    if (!text) {
      throw new AgentControlError(
        "unsupported",
        "Message text cannot be empty",
      );
    }

    const mode = input.mode ?? "auto";
    if (mode === "steer") {
      throw new AgentControlError(
        "unsupported",
        "Claude Code does not support mid-turn steering",
      );
    }

    // Capture in-flight config updates synchronously BEFORE any await so a
    // concurrent permission downgrade that rejects during the home check
    // cannot be missed.
    const pendingConfigsOnEntry = Array.from(
      this.activeConfigUpdates.get(nativeId) ?? [],
    );

    if (await this.isCrossOsMountCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }

    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }

    if (!this.isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    await this.assertNotCaseMismatchedMutation(nativeId);

    // Wait for any in-flight native rename or config updates to finish. If ANY
    // concurrent config update fails (e.g. turning off bypassPermissions), abort
    // `sendMessage` rather than sending the prompt under stale permissions.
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
      if (this.hasActiveOrInflightHook(nativeId)) {
        void this.emitSessionUpdateForThread(nativeId);
        throw new AgentControlError("session_busy", ATTACHED_LOCK_REASON);
      }

      const runtime = await this.ensureSessionRuntime(nativeId);
      if (
        runtime.status === "running" ||
        runtime.dispatching ||
        this.getForegroundPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "A turn is already running; wait for completion or interrupt first",
        );
      }

      const refreshed = await this.triggerImmediateTailPoll(nativeId).catch(
        () => false,
      );
      // Re-check for external writers even when reusing a live idle managed child:
      // if a user opened `claude --resume <id>` during the 60s idle window, tear
      // down AM's idle child and reject with 409 session_busy instead of writing
      // concurrently to the same JSONL transcript.
      const owners = await this.scanExternalSessionOwners();
      const currentRuntime = this.runtimes.get(nativeId);
      if (currentRuntime !== runtime || !currentRuntime.client.isOpen) {
        if (owners.has(nativeId)) {
          void this.emitSessionUpdateForThread(nativeId);
          throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
        }
        throw new AgentControlError(
          "runtime_unavailable",
          "Claude Code process closed before message could be sent",
        );
      }
      if (
        currentRuntime.status === "running" ||
        currentRuntime.dispatching ||
        this.getForegroundPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "A turn is already running; wait for completion or interrupt first",
        );
      }
      if (owners.has(nativeId)) {
        this.clearIdleTimer(currentRuntime);
        this.clearActivityEmitTimer(currentRuntime);
        currentRuntime.backgroundTasks.clear();
        currentRuntime.liveTaskMeta.clear();
        currentRuntime.lastEmittedActivity = undefined;
        this.runtimes.delete(nativeId);
        this.publishTaskSnapshot(nativeId);
        this.runtimeConfigSnapshots.delete(nativeId);
        this.unconfirmedFlushConfig.delete(nativeId);
        this.retainClosingClient(nativeId, currentRuntime.client);
        currentRuntime.client.close();
        void this.emitSessionUpdateForThread(nativeId);
        throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
      }

      this.crashedSessions.delete(nativeId);
      this.clearIdleTimer(runtime);
      const pendingBeforeTurn = this.pendingConfigOverrides.get(nativeId);
      let flushedPreDispatch: SessionConfig | undefined;
      const restoreUnconfirmedFlush = (): void => {
        const toRestore =
          this.unconfirmedFlushConfig.get(nativeId) ?? flushedPreDispatch;
        this.unconfirmedFlushConfig.delete(nativeId);
        flushedPreDispatch = undefined;
        if (!toRestore || Object.keys(toRestore).length === 0) {
          return;
        }
        const restored = applySessionSelection(
          toRestore,
          this.pendingConfigOverrides.get(nativeId),
        );
        if (restored) {
          this.pendingConfigOverrides.set(nativeId, restored);
        }
      };
      if (pendingBeforeTurn) {
        runtime.dispatching = true;
        try {
          const appliedFlush = await this.applyLiveConfigPatch(
            nativeId,
            runtime,
            pendingBeforeTurn,
            {
              filePath: await this.resolveFilePath(nativeId),
              clearFailedFields: true,
              rescheduleIdle: false,
            },
          );
          if (Object.keys(appliedFlush).length > 0) {
            flushedPreDispatch = { ...appliedFlush };
            this.unconfirmedFlushConfig.set(nativeId, { ...appliedFlush });
          }
          // Re-check external owners after awaited config RPCs while still
          // holding `runtime.dispatching` so a terminal that ran
          // `claude --resume <id>` during the flush cannot collide with prompt dispatch.
          const postFlushOwners = await this.scanExternalSessionOwners();
          const postFlushRuntime = this.runtimes.get(nativeId);
          if (
            this.disposed ||
            postFlushRuntime !== runtime ||
            !postFlushRuntime.client.isOpen
          ) {
            restoreUnconfirmedFlush();
            if (postFlushOwners.has(nativeId)) {
              void this.emitSessionUpdateForThread(nativeId);
              throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
            }
            void this.emitSessionUpdateForThread(nativeId);
            throw new AgentControlError(
              "runtime_unavailable",
              "Claude Code process closed before message could be sent",
            );
          }
          if (postFlushOwners.has(nativeId)) {
            restoreUnconfirmedFlush();
            this.clearIdleTimer(postFlushRuntime);
            this.clearActivityEmitTimer(postFlushRuntime);
            postFlushRuntime.backgroundTasks.clear();
            postFlushRuntime.liveTaskMeta.clear();
            postFlushRuntime.lastEmittedActivity = undefined;
            this.runtimes.delete(nativeId);
            this.publishTaskSnapshot(nativeId);
            this.runtimeConfigSnapshots.delete(nativeId);
            this.retainClosingClient(nativeId, postFlushRuntime.client);
            postFlushRuntime.client.close();
            void this.emitSessionUpdateForThread(nativeId);
            throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
          }
        } catch (error) {
          runtime.dispatching = false;
          const postErrorRuntime = this.runtimes.get(nativeId);
          if (postErrorRuntime !== runtime || !postErrorRuntime.client.isOpen) {
            restoreUnconfirmedFlush();
          } else if (
            postErrorRuntime.status !== "running" &&
            this.getPendingInteractions(nativeId).length === 0
          ) {
            this.scheduleIdleRelease(postErrorRuntime, false);
          }
          throw error;
        }
        runtime.dispatching = false;
        const refreshedRuntime = this.runtimes.get(nativeId);
        if (
          this.disposed ||
          refreshedRuntime !== runtime ||
          !refreshedRuntime.client.isOpen
        ) {
          restoreUnconfirmedFlush();
          void this.emitSessionUpdateForThread(nativeId);
          throw new AgentControlError(
            "runtime_unavailable",
            "Claude Code process closed before message could be sent",
          );
        }
        if (
          refreshedRuntime.status === "running" ||
          this.getForegroundPendingInteractions(nativeId).length > 0
        ) {
          throw new AgentControlError(
            "turn_in_progress",
            "A turn is already running; wait for completion or interrupt first",
          );
        }
      }
      const turnUuid = randomUUID();
      runtime.journal = this.beginTurn(nativeId, text, refreshed);
      runtime.turnEpoch += 1;
      runtime.liveBgEvidenceWatermarkMs = Math.max(
        runtime.liveBgEvidenceWatermarkMs ?? 0,
        this.now(),
      );
      runtime.interruptRequested = false;
      runtime.sendingHumanTurn = true;
      runtime.status = "running";
      runtime.activeUserMessageUuid = turnUuid;
      try {
        await runtime.client.sendUserMessageConfirmed(text, turnUuid);
        this.unconfirmedFlushConfig.delete(nativeId);
        this.idleConfigs.forget(nativeId);
      } catch (error) {
        if (runtime.activeUserMessageUuid === turnUuid) {
          runtime.activeUserMessageUuid = undefined;
          runtime.status = "idle";
        }
        const uncertain = error instanceof ClaudePromptWriteError;
        if (
          this.runtimes.get(nativeId) !== runtime ||
          !runtime.client.isOpen ||
          uncertain
        ) {
          restoreUnconfirmedFlush();
          if (this.runtimes.get(nativeId) === runtime) {
            this.clearIdleTimer(runtime);
            this.clearActivityEmitTimer(runtime);
            runtime.backgroundTasks.clear();
            runtime.liveTaskMeta.clear();
            runtime.lastEmittedActivity = undefined;
            this.runtimes.delete(nativeId);
            this.publishTaskSnapshot(nativeId);
            this.runtimeConfigSnapshots.delete(nativeId);
            this.retainClosingClient(nativeId, runtime.client);
            runtime.client.close();
          }
          void this.emitSessionUpdateForThread(nativeId);
        } else {
          // Prompt write failed before closing the still-open child; restore
          // flushed overrides if the child subsequently closes before retry.
          restoreUnconfirmedFlush();
          this.scheduleIdleRelease(runtime);
        }
        throw new AgentControlError(
          "runtime_unavailable",
          error instanceof Error ? error.message : String(error),
          uncertain ? { uncertainDispatch: true } : undefined,
        );
      } finally {
        runtime.sendingHumanTurn = false;
      }

      void this.emitSessionUpdateForThread(nativeId);
      return { action: "started" };
    } finally {
      const remaining = (this.sendAdmissions.get(nativeId) ?? 1) - 1;
      if (remaining <= 0) {
        this.sendAdmissions.delete(nativeId);
        if (!this.disposed) {
          void this.emitSessionUpdateForThread(nativeId);
        }
      } else {
        this.sendAdmissions.set(nativeId, remaining);
      }
    }
  }

  async interruptTurn(nativeId: string): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }

    const runtime = this.runtimes.get(nativeId);
    if (!runtime || !runtime.client.isOpen) {
      throw new AgentControlError(
        "turn_not_running",
        "No active Claude turn controlled by Agent Maestro",
      );
    }

    const pending = this.getPendingEntriesForSession(nativeId).filter(
      (entry): entry is PendingManagedInteractionEntry =>
        entry.source === "managed" && !entry.pending.origin,
    );
    if (runtime.status !== "running" && pending.length === 0) {
      throw new AgentControlError("turn_not_running", "Turn is not running");
    }

    const expectedUuid = runtime.activeUserMessageUuid;
    runtime.interruptRequested = true;

    const finishCancelledInQueue = (receipt: {
      cancelled?: string[];
    }): boolean => {
      if (
        !expectedUuid ||
        !receipt.cancelled?.includes(expectedUuid) ||
        this.runtimes.get(nativeId) !== runtime ||
        runtime.status !== "running" ||
        runtime.activeUserMessageUuid !== expectedUuid
      ) {
        return false;
      }
      runtime.journal?.finish("interrupted");
      runtime.interruptRequested = false;
      runtime.activeUserMessageUuid = undefined;
      runtime.status = "idle";
      const tailPromise = this.triggerImmediateTailPoll(nativeId).then(() => {
        if (
          this.runtimes.get(nativeId) === runtime &&
          runtime.status !== "running" &&
          !runtime.idleTimer &&
          this.getPendingInteractions(nativeId).length === 0
        ) {
          this.scheduleIdleRelease(runtime);
        }
      });
      const emitPromise = this.emitSessionUpdateForThread(nativeId);
      void Promise.allSettled([tailPromise, emitPromise]).then(() => {
        this.onTurnFinishedFn?.({ nativeId, outcome: "interrupted" });
      });
      return true;
    };

    // Unified Stop during waiting_approval / waiting_question: deny all pending
    // `can_use_tool` requests with `interrupt: true`, then send a best-effort
    // `interrupt` with `cancel_queued: true` so any message queued inside
    // Claude's own process while a background task was running is cancelled too.
    if (pending.length > 0) {
      for (const entry of pending) {
        this.pendingInteractions.delete(entry.pending.requestId);
        try {
          entry.client.respondControlSuccess(entry.controlRequestId, {
            behavior: "deny",
            message: "Cancelled via Agent Maestro Podium",
            interrupt: true,
          });
        } catch (error) {
          logger.debug(
            `Failed to send cancel deny for ${entry.pending.requestId}:`,
            error,
          );
        }
        this.emitInteractionResolved(
          nativeId,
          entry.pending.requestId,
          "cancelled",
        );
      }
      void this.emitSessionUpdateForThread(nativeId);
      try {
        const receipt = await runtime.client.sendInterrupt({
          cancelQueued: true,
        });
        finishCancelledInQueue(receipt);
      } catch (error) {
        logger.debug(
          `Best-effort follow-up interrupt after approval cancel failed for ${nativeId}:`,
          error,
        );
      }
      return;
    }

    try {
      const receipt = await runtime.client.sendInterrupt({
        cancelQueued: true,
      });
      finishCancelledInQueue(receipt);
    } catch (error) {
      runtime.interruptRequested = false;
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async respondInteraction(
    nativeId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void> {
    const entry = this.pendingInteractions.get(requestId);
    if (!entry || entry.nativeId !== nativeId) {
      throw new AgentControlError(
        "interaction_not_found",
        "Pending interaction not found or already resolved",
      );
    }

    if (entry.source === "hook") {
      this.respondHookInteraction(entry, reply);
      return;
    }

    if (!entry.client.isOpen) {
      this.pendingInteractions.delete(requestId);
      this.emitInteractionResolved(nativeId, requestId, "expired");
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude Code process is no longer connected",
      );
    }

    let wireResponse: Record<string, unknown>;
    let outcome: InteractionOutcome;
    let markInterrupted = false;

    if (
      entry.pending.origin &&
      (reply.kind === "cancel" ||
        (reply.kind === "approval" && reply.decision === "cancel"))
    ) {
      throw new AgentControlError(
        "unsupported",
        "Session-wide cancel is not available for background subagent interactions",
      );
    }

    if (reply.kind === "cancel") {
      wireResponse = {
        behavior: "deny",
        message: "Cancelled via Agent Maestro Podium",
        interrupt: true,
      };
      outcome = "cancelled";
      markInterrupted = true;
    } else if (entry.pending.kind === "user_input") {
      if (reply.kind !== "user_input") {
        throw new AgentControlError(
          "unsupported",
          "Expected user_input or cancel reply for question request",
        );
      }
      const answers = this.buildValidatedQuestionAnswers(
        entry.pending.questions ?? [],
        entry.questionTextById,
        reply.answers,
        false,
      );
      wireResponse = {
        behavior: "allow",
        updatedInput: {
          ...entry.originalInput,
          answers,
        },
      };
      outcome = "answered";
    } else {
      if (reply.kind !== "approval") {
        throw new AgentControlError(
          "unsupported",
          "Expected approval or cancel reply for approval request",
        );
      }
      if (reply.decision === "accept") {
        wireResponse = {
          behavior: "allow",
          updatedInput: entry.originalInput,
        };
        outcome = "accepted";
      } else if (reply.decision === "accept_session") {
        if (entry.sessionSuggestions.length === 0) {
          throw new AgentControlError(
            "unsupported",
            "Session-scoped approval is not available for this tool request",
          );
        }
        wireResponse = {
          behavior: "allow",
          updatedInput: entry.originalInput,
          updatedPermissions: entry.sessionSuggestions,
        };
        outcome = "accepted";
      } else if (reply.decision === "decline") {
        wireResponse = {
          behavior: "deny",
          message: "Declined via Agent Maestro Podium",
          interrupt: false,
        };
        outcome = "declined";
      } else {
        wireResponse = {
          behavior: "deny",
          message: "Cancelled via Agent Maestro Podium",
          interrupt: true,
        };
        outcome = "cancelled";
        markInterrupted = true;
      }
    }

    try {
      entry.client.respondControlSuccess(entry.controlRequestId, wireResponse);
    } catch (error) {
      this.pendingInteractions.delete(requestId);
      this.emitInteractionResolved(nativeId, requestId, "expired");
      if (entry.pending.origin) {
        this.publishTaskSnapshot(nativeId);
      }
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error ? error.message : String(error),
      );
    }

    this.pendingInteractions.delete(requestId);
    const runtime = this.runtimes.get(nativeId);
    if (runtime) {
      if (markInterrupted) {
        runtime.interruptRequested = true;
      }
      if (
        runtime.status !== "running" &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        this.scheduleIdleRelease(runtime);
      }
    }
    this.emitInteractionResolved(nativeId, requestId, outcome);
    if (entry.pending.origin) {
      this.publishTaskSnapshot(nativeId);
    }
    void this.emitSessionUpdateForThread(nativeId);
  }

  async renameSession(
    nativeId: string,
    title: string,
  ): Promise<UnifiedSession> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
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
    if (await this.isCrossOsMountCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    if (!this.isSafeNativeId(nativeId)) {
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

  private formatConfigKey(config?: SessionConfig): string {
    return `${config?.model ?? ""}\0${config?.effort ?? ""}\0${config?.permissionMode ?? ""}`;
  }

  private assertSafeForMutation(
    nativeId: string,
    action: string,
    options?: { allowRunningTurn?: boolean },
  ): void {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }
    if (this.hasActiveOrInflightHook(nativeId)) {
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError("session_busy", ATTACHED_LOCK_REASON);
    }
    const runtime = this.runtimes.get(nativeId);
    const hasPending =
      this.getForegroundPendingInteractions(nativeId).length > 0;
    if (
      hasPending ||
      runtime?.dispatching ||
      (!options?.allowRunningTurn && runtime && runtime.status === "running")
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        `Cannot ${action} while a turn is running; wait for completion first`,
      );
    }
    if (
      (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
      this.spawningRuntimes.has(nativeId) ||
      this.pendingRuntimes.has(nativeId)
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        `Cannot ${action} while Claude Code is starting a turn`,
      );
    }
  }

  private assertSafeForRename(nativeId: string): void {
    this.assertSafeForMutation(nativeId, "rename");
  }

  private async performRenameSession(
    nativeId: string,
    title: string,
  ): Promise<UnifiedSession> {
    this.assertSafeForRename(nativeId);

    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    this.assertSafeForRename(nativeId);

    const owners = await this.scanExternalSessionOwners();
    if (owners.has(nativeId)) {
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }

    if (!(await this.isRegularFileWithinProjectsRoot(filePath))) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    // Re-check runtime/hook state after all async awaits before opening/appending.
    this.assertSafeForRename(nativeId);

    // Preserve fork lineage when renaming a forked session so reverse scanning
    // always discovers `forkedFrom` even on large post-rename files.
    const existingIndexed = await this.indexFileMetadata(filePath);
    const record = `${JSON.stringify({
      type: "custom-title",
      customTitle: title,
      sessionId: nativeId,
      ...(existingIndexed?.forkedFrom
        ? { forkedFrom: existingIndexed.forkedFrom }
        : {}),
    })}\n`;

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;

    // Inspect the last byte via a read-only handle first, then open with O_APPEND
    // so kernel-atomic append never overwrites bytes appended concurrently.
    let prefix = "";
    let expectedIno: number;
    let expectedDev: number;
    let readHandle: fsPromises.FileHandle;
    try {
      readHandle = await fsPromises.open(
        filePath,
        fs.constants.O_RDONLY | noFollow,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOENT") {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw error;
    }
    try {
      const rStat = await readHandle.stat();
      if (!rStat.isFile()) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      expectedIno = rStat.ino;
      expectedDev = rStat.dev;
      if (rStat.size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        const { bytesRead } = await readHandle.read(
          lastByte,
          0,
          1,
          rStat.size - 1,
        );
        if (bytesRead === 1 && lastByte[0] !== 0x0a) {
          prefix = "\n";
        }
      }
    } finally {
      await readHandle.close();
    }

    // Verify parent directories did not swap to symlinks and check file identity
    // on the append handle before writing.
    if (!(await this.isRegularFileWithinProjectsRoot(filePath))) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    this.assertSafeForRename(nativeId);

    let appendHandle: fsPromises.FileHandle;
    try {
      appendHandle = await fsPromises.open(
        filePath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | noFollow,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOENT") {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw error;
    }
    try {
      const wStat = await appendHandle.stat();
      if (
        !wStat.isFile() ||
        wStat.ino !== expectedIno ||
        wStat.dev !== expectedDev
      ) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      const payload = Buffer.from(`${prefix}${record}`, "utf8");
      let offset = 0;
      while (offset < payload.length) {
        const { bytesWritten } = await appendHandle.write(
          payload,
          offset,
          payload.length - offset,
        );
        if (bytesWritten <= 0) {
          throw new Error("Short write while appending custom-title record");
        }
        offset += bytesWritten;
      }
    } finally {
      await appendHandle.close();
    }

    this.metaCache.delete(filePath);
    const active = this.activeTails.get(nativeId);
    if (active) {
      await this.pollActiveTail(active, false);
    }
    const updated = await this.getSession(nativeId);
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (this.hasEmittedStateChanged(nativeId, updated)) {
      this.recordEmittedState(nativeId, updated);
      this.onSessionCb?.({
        type: "session_upsert",
        sessionId: updated.id,
        session: updated,
      });
    }
    return updated;
  }

  private buildValidatedQuestionAnswers(
    questions: InteractionQuestion[],
    questionTextById: Map<string, string> | undefined,
    rawAnswers: Record<string, string[]>,
    strictRequired: boolean,
  ): Record<string, string> {
    const questionById = new Map<string, InteractionQuestion>();
    for (const q of questions) {
      questionById.set(q.id, q);
    }

    const answers: Record<string, string> = {};
    for (const [qId, values] of Object.entries(rawAnswers)) {
      const questionText = questionTextById?.get(qId);
      if (questionText === undefined) {
        throw new AgentControlError(
          "unsupported",
          `Unknown question id "${qId}" in user_input reply`,
        );
      }
      const cleaned = values.map((v) => v.trim()).filter((v) => v.length > 0);
      const q = questionById.get(qId);
      if (strictRequired) {
        if (cleaned.length === 0) {
          throw new AgentControlError(
            "unsupported",
            `Question "${q?.header || qId}" requires at least one answer`,
          );
        }
        if (q && !q.multiSelect && cleaned.length > 1) {
          throw new AgentControlError(
            "unsupported",
            `Question "${q.header || qId}" accepts only a single selection`,
          );
        }
      }
      answers[questionText] = (strictRequired ? cleaned : values).join(", ");
    }

    if (strictRequired) {
      for (const q of questions) {
        if (!(q.id in rawAnswers)) {
          throw new AgentControlError(
            "unsupported",
            `Missing answer for question "${q.header || q.id}"`,
          );
        }
      }
    }

    return answers;
  }

  private respondHookInteraction(
    entry: PendingHookInteractionEntry,
    reply: InteractionReply,
  ): void {
    let decision: Record<string, unknown>;
    let outcome: InteractionOutcome;

    if (reply.kind === "cancel") {
      decision = {
        behavior: "deny",
        message: "Cancelled via Agent Maestro Podium",
        interrupt: true,
      };
      outcome = "cancelled";
    } else if (entry.pending.kind === "user_input") {
      if (reply.kind !== "user_input") {
        throw new AgentControlError(
          "unsupported",
          "Expected user_input or cancel reply for question request",
        );
      }
      const answers = this.buildValidatedQuestionAnswers(
        entry.pending.questions ?? [],
        entry.questionTextById,
        reply.answers,
        true,
      );
      decision = {
        behavior: "allow",
        updatedInput: {
          ...(entry.originalInput ?? {}),
          answers,
        },
      };
      outcome = "answered";
    } else {
      if (reply.kind !== "approval") {
        throw new AgentControlError(
          "unsupported",
          "Expected approval or cancel reply for approval request",
        );
      }
      if (reply.decision === "accept") {
        decision = {
          behavior: "allow",
        };
        outcome = "accepted";
      } else if (reply.decision === "accept_session") {
        if (entry.sessionSuggestions.length === 0) {
          throw new AgentControlError(
            "unsupported",
            "Session-scoped approval is not available for this tool request",
          );
        }
        decision = {
          behavior: "allow",
          updatedPermissions: entry.sessionSuggestions,
        };
        outcome = "accepted";
      } else if (reply.decision === "decline") {
        decision = {
          behavior: "deny",
          message: "Declined via Agent Maestro Podium",
          interrupt: false,
        };
        outcome = "declined";
      } else {
        decision = {
          behavior: "deny",
          message: "Cancelled via Agent Maestro Podium",
          interrupt: true,
        };
        outcome = "cancelled";
      }
    }

    entry.settle(
      {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision,
        },
      },
      outcome,
    );
  }

  /**
   * Handles an external Claude Code `PermissionRequest` HTTP hook invocation.
   * Returns `null` when passing through (`200 {}`) so Claude falls back to
   * local prompting, or a `hookSpecificOutput` JSON decision object.
   */
  handleExternalPermissionHook(
    payload: ClaudeExternalPermissionHookPayload,
    authSecretGeneration: number,
    abortSignal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const sessionId = payload.session_id;
    if (!this.isSafeNativeId(sessionId)) {
      return Promise.resolve(null);
    }

    // 1. Synchronous fast-path pass-through guards.
    if (
      this.disposed ||
      abortSignal.aborted ||
      authSecretGeneration !== this.getHookSecretGenerationFn() ||
      payload.isManagedByAgentMaestro ||
      !this.isAwayModeActiveFn() ||
      this.runtimes.has(sessionId) ||
      this.spawningRuntimes.has(sessionId) ||
      payload.tool_name === "ExitPlanMode" ||
      this.getActiveHookCount() + this.getTotalInflightHookAdmissions() >=
        this.maxPendingHookInteractions
    ) {
      return Promise.resolve(null);
    }

    const rawInput = asRecord(payload.tool_input) ?? {};
    let parsedAskUser:
      | {
          questions: InteractionQuestion[];
          questionTextById: Map<string, string>;
        }
      | undefined;
    if (payload.tool_name === "AskUserQuestion") {
      parsedAskUser = parseAskUserQuestions(rawInput.questions);
      if (parsedAskUser.questions.length === 0) {
        return Promise.resolve(null);
      }
    }

    const inputFingerprint = fingerprintToolInput(rawInput);

    // 2. Register cancellable admission BEFORE the first await so revocation,
    // Away Mode OFF, dispose, abort, 290s deadline, and competing sendMessage
    // checks all observe and can cancel it immediately during discovery.
    const deadlineAtMs = this.now() + this.hookHoldTimeoutMs;
    return new Promise<Record<string, unknown> | null>((resolveOuter) => {
      let outerResolved = false;
      const finishOuter = (value: Record<string, unknown> | null) => {
        if (outerResolved) {
          return;
        }
        outerResolved = true;
        resolveOuter(value);
      };

      let admissionSet = this.inflightHookAdmissions.get(sessionId);
      if (!admissionSet) {
        admissionSet = new Set();
        this.inflightHookAdmissions.set(sessionId, admissionSet);
      }

      const removeAdmission = () => {
        const current = this.inflightHookAdmissions.get(sessionId);
        if (current) {
          current.delete(admission);
          if (current.size === 0) {
            this.inflightHookAdmissions.delete(sessionId);
          }
        }
      };

      const onAbortBeforePromote = () => {
        admission.cancel();
      };

      const deadlineTimer = setTimeout(() => {
        admission.cancel();
      }, this.hookHoldTimeoutMs);
      deadlineTimer.unref();

      const admission: InflightHookAdmission = {
        nativeId: sessionId,
        authSecretGeneration,
        toolName: payload.tool_name,
        inputFingerprint,
        settledSiblingCount: 0,
        cancelled: false,
        deadlineTimer,
        resolveOuter: finishOuter,
        cleanupAbort: () => {
          abortSignal.removeEventListener("abort", onAbortBeforePromote);
        },
        cancel: () => {
          if (admission.cancelled) {
            return;
          }
          admission.cancelled = true;
          clearTimeout(admission.deadlineTimer);
          admission.cleanupAbort?.();
          admission.cleanupAbort = undefined;
          removeAdmission();
          finishOuter(null);
          this.onPendingInteractionsChangedFn?.();
        },
      };

      abortSignal.addEventListener("abort", onAbortBeforePromote, {
        once: true,
      });
      admissionSet.add(admission);

      // 3. Async discovery & fresh baseline capture.
      void this.admitHookAfterDiscovery(
        payload,
        rawInput,
        inputFingerprint,
        parsedAskUser,
        admission,
        deadlineAtMs,
        abortSignal,
        removeAdmission,
        finishOuter,
      );
    });
  }

  private async admitHookAfterDiscovery(
    payload: ClaudeExternalPermissionHookPayload,
    rawInput: Record<string, unknown>,
    inputFingerprint: string,
    parsedAskUser:
      | {
          questions: InteractionQuestion[];
          questionTextById: Map<string, string>;
        }
      | undefined,
    admission: InflightHookAdmission,
    deadlineAtMs: number,
    abortSignal: AbortSignal,
    removeAdmission: () => void,
    finishOuter: (value: Record<string, unknown> | null) => void,
  ): Promise<void> {
    const sessionId = payload.session_id;
    let openedNewTail = false;

    const releaseUnusedTailIfNeeded = () => {
      if (
        openedNewTail &&
        !this.viewedNativeIds.has(sessionId) &&
        !this.hasActiveOrInflightHook(sessionId) &&
        !this.runtimes.has(sessionId)
      ) {
        this.activeTails.delete(sessionId);
      }
    };

    try {
      if (await this.hasCaseOnlyTranscriptVariant(sessionId)) {
        removeAdmission();
        admission.cancelled = true;
        clearTimeout(admission.deadlineTimer);
        admission.cleanupAbort?.();
        admission.cleanupAbort = undefined;
        finishOuter(null);
        this.onPendingInteractionsChangedFn?.();
        return;
      }

      let filePath = await this.resolveFilePath(sessionId);
      if (!filePath && !admission.cancelled) {
        this.projectDirCache.clear();
        if (
          payload.transcript_path &&
          path.basename(payload.transcript_path) === `${sessionId}.jsonl` &&
          (await this.isRegularFileWithinProjectsRoot(
            payload.transcript_path,
          )) &&
          (await checkExactCaseEntry(
            path.dirname(payload.transcript_path),
            `${sessionId}.jsonl`,
          ).catch(() => "missing" as const)) === "exact"
        ) {
          this.idToPath.set(sessionId, payload.transcript_path);
          filePath = payload.transcript_path;
        } else {
          filePath = await this.resolveFilePath(sessionId);
        }
      }

      if (admission.cancelled) {
        return;
      }

      let baselineSeq = 0;
      const preExistingResultCallIds = new Set<string>();
      let excludedByDiscovery = false;

      if (filePath) {
        const existed = this.activeTails.has(sessionId);
        const active = await this.ensureActiveTail(sessionId);
        let readOk = false;
        if (active) {
          openedNewTail = !existed;
          // Bring the tail current BEFORE capturing baseline so unread
          // prior-turn `turn_duration` / `tool_result` entries (or concurrent
          // pendingActiveTails reads) cannot mis-dismiss this prompt.
          readOk = await this.pollActiveTail(
            active,
            this.viewedNativeIds.has(sessionId),
          );
          if (readOk && isNotificationExcludedSession(active.session)) {
            excludedByDiscovery = true;
          }
          baselineSeq = active.events.at(-1)?.seq ?? 0;
          for (const ev of active.events) {
            if (ev.type === "tool_result") {
              preExistingResultCallIds.add(ev.callId);
            }
          }
        }
        if (!excludedByDiscovery) {
          const cachedMeta = this.metaCache.get(filePath)?.session;
          if (isNotificationExcludedSession(cachedMeta)) {
            excludedByDiscovery = true;
          } else if (!readOk && !admission.cancelled) {
            // Bounded head/tail metadata scan recovers `entrypoint` / `isSidechain`
            // even when full tailing fails (e.g. `JsonlTailLimitError`) after an
            // earlier unclassified cache entry grew past the tail limit.
            const indexed = await this.indexFileMetadata(filePath);
            if (isNotificationExcludedSession(indexed?.session)) {
              excludedByDiscovery = true;
            }
          }
        }
      }
      if (!excludedByDiscovery && !admission.cancelled) {
        const owners = await this.scanExternalSessionOwners();
        if (this.isExcludedByOwnerRegistry(sessionId, owners.get(sessionId))) {
          excludedByDiscovery = true;
        }
      }

      // 4. Post-await TOCTOU re-check before promoting into pendingInteractions.
      // Also pass through programmatic (`sdk`/`sdk-cli`/`exec`) and confirmed
      // subagent sessions whose alerts Podium intentionally filters out so
      // Away Mode never stalls a non-interactive caller waiting on an approval.
      removeAdmission();
      const remainingMs = deadlineAtMs - this.now();
      if (
        admission.cancelled ||
        this.disposed ||
        abortSignal.aborted ||
        remainingMs <= 0 ||
        admission.authSecretGeneration !== this.getHookSecretGenerationFn() ||
        !this.isAwayModeActiveFn() ||
        this.runtimes.has(sessionId) ||
        this.spawningRuntimes.has(sessionId) ||
        excludedByDiscovery
      ) {
        admission.cancelled = true;
        clearTimeout(admission.deadlineTimer);
        admission.cleanupAbort?.();
        admission.cleanupAbort = undefined;
        releaseUnusedTailIfNeeded();
        finishOuter(null);
        this.onPendingInteractionsChangedFn?.();
        return;
      }

      // Synthesize a transient session if the JSONL file has not flushed yet.
      if (!filePath && !this.activeTails.has(sessionId)) {
        const nowIso = new Date(this.now()).toISOString();
        if (!this.transientSessions.has(sessionId)) {
          this.transientSessions.set(sessionId, {
            id: makeSessionId("claude", sessionId),
            agentId: "claude",
            nativeId: sessionId,
            title: "Active Claude Session",
            cwd: payload.cwd ?? "",
            source: "cli",
            controlMode: "attached",
            status:
              payload.tool_name === "AskUserQuestion"
                ? "waiting_question"
                : "waiting_approval",
            capabilities: { ...ATTACHED_CLAUDE_CAPABILITIES },
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
      }

      // 5. Promote admission into `pendingInteractions`.
      const requestId = `${sessionId}:hook:${randomUUID()}`;
      const fullSessionId = makeSessionId("claude", sessionId);
      const ts = new Date(this.now()).toISOString();

      let pending: PendingInteraction;
      let sessionSuggestions: ClaudePermissionSuggestion[] = [];
      let originalInput: Record<string, unknown> | undefined;
      let questionTextById: Map<string, string> | undefined;

      if (payload.tool_name === "AskUserQuestion" && parsedAskUser) {
        originalInput = rawInput;
        questionTextById = parsedAskUser.questionTextById;
        pending = {
          requestId,
          sessionId: fullSessionId,
          ts,
          kind: "user_input",
          title: parsedAskUser.questions[0]?.header || "Input requested",
          actions: ["cancel"],
          questions: parsedAskUser.questions,
        };
      } else {
        sessionSuggestions = filterSessionScopedSuggestions(
          payload.permission_suggestions,
        );
        const { summary: sessionScopeSummary, rules: sessionScopeRules } =
          summarizeSessionSuggestions(sessionSuggestions);
        const actions: ApprovalAction[] =
          sessionSuggestions.length > 0
            ? ["accept", "accept_session", "decline", "cancel"]
            : ["accept", "decline", "cancel"];
        const kind = classifyApprovalKind(payload.tool_name);
        const details = extractApprovalDetails(
          payload.tool_name,
          rawInput,
          undefined,
        );
        pending = {
          requestId,
          sessionId: fullSessionId,
          ts,
          kind,
          title: details.title,
          ...(details.command ? { command: details.command } : {}),
          ...(details.detail ? { detail: details.detail } : {}),
          ...(details.reason ? { reason: details.reason } : {}),
          ...(sessionScopeSummary ? { sessionScopeSummary } : {}),
          ...(sessionScopeRules ? { sessionScopeRules } : {}),
          ...(payload.cwd ? { cwd: payload.cwd } : {}),
          actions,
        };
      }

      // Transfer deadline timer & abort listener from admission to entry.
      admission.cleanupAbort?.();
      admission.cleanupAbort = undefined;
      clearTimeout(admission.deadlineTimer);

      let settled = false;
      const onAbortAfterPromote = () => {
        entry.settle(null, "expired");
      };

      const entry: PendingHookInteractionEntry = {
        source: "hook",
        pending,
        nativeId: sessionId,
        authSecretGeneration: admission.authSecretGeneration,
        toolName: payload.tool_name,
        ...(originalInput ? { originalInput } : {}),
        inputFingerprint,
        sessionSuggestions,
        ...(questionTextById ? { questionTextById } : {}),
        preExistingResultCallIds,
        settledSiblingCount: admission.settledSiblingCount,
        baselineSeq,
        deadlineTimer: setTimeout(() => {
          entry.settle(null, "expired");
        }, remainingMs),
        cleanupAbort: () => {
          abortSignal.removeEventListener("abort", onAbortAfterPromote);
        },
        settle: (decision, outcome) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(entry.deadlineTimer);
          if (entry.followUpPollTimer) {
            clearTimeout(entry.followUpPollTimer);
            entry.followUpPollTimer = undefined;
          }
          entry.cleanupAbort?.();
          entry.cleanupAbort = undefined;
          this.pendingInteractions.delete(requestId);
          // If this hook was settled explicitly via Podium (not resolved_elsewhere)
          // while sibling pending hooks with the same `(toolName, inputFingerprint)`
          // remain open, increment their `settledSiblingCount` instead of guessing
          // a specific `callId` — this works regardless of which sibling (1st or
          // 2nd) was approved first or whether all identical `tool_use` blocks had
          // already flushed to JSONL.
          if (outcome !== "resolved_elsewhere") {
            for (const sibling of this.pendingInteractions.values()) {
              if (
                sibling.source === "hook" &&
                sibling.nativeId === sessionId &&
                sibling.toolName === entry.toolName &&
                sibling.inputFingerprint === entry.inputFingerprint
              ) {
                sibling.settledSiblingCount += 1;
                sibling.matchedCallId = undefined;
                sibling.matchedTurnId = undefined;
              }
            }
            const inflight = this.inflightHookAdmissions.get(sessionId);
            if (inflight) {
              for (const waiting of inflight) {
                if (
                  !waiting.cancelled &&
                  waiting.toolName === entry.toolName &&
                  waiting.inputFingerprint === entry.inputFingerprint
                ) {
                  waiting.settledSiblingCount += 1;
                }
              }
            }
          }
          this.emitInteractionResolved(sessionId, requestId, outcome);
          if (decision !== null) {
            // Keep transcript recency alive briefly after an explicit Podium
            // decision so a prompt answered >2m after the last JSONL write does
            // not briefly flash `idle` while the approved tool starts running.
            const settledNow = this.now();
            this.hookSettledAtBySession.set(sessionId, settledNow);
            if (entry.toolName === "AskUserQuestion") {
              const transcriptMeta = this.getSessionTranscriptMeta(sessionId);
              this.answeredHookQuestionBySession.set(sessionId, {
                callId: entry.matchedCallId,
                inputFingerprint: entry.inputFingerprint,
                baselineResolvedIds: new Set(
                  transcriptMeta.resolvedQuestions?.keys() ?? [],
                ),
                settledAt: settledNow,
              });
            } else {
              this.answeredHookQuestionBySession.delete(sessionId);
            }
          } else {
            this.hookSettledAtBySession.delete(sessionId);
            if (entry.toolName === "AskUserQuestion") {
              this.answeredHookQuestionBySession.delete(sessionId);
            }
          }
          finishOuter(decision);

          // If this was the final pending hook on the session, clean up
          // hook-only tails and fileless transient rows cleanly.
          if (!this.hasActiveOrInflightHook(sessionId)) {
            const hasTransient = this.transientSessions.has(sessionId);
            const hasFile =
              this.activeTails.has(sessionId) || this.idToPath.has(sessionId);
            if (hasTransient && !hasFile) {
              this.transientSessions.delete(sessionId);
              this.hookSettledAtBySession.delete(sessionId);
              this.answeredHookQuestionBySession.delete(sessionId);
              this.lastEmittedState.delete(sessionId);
              this.onSessionCb?.({
                type: "session_removed",
                sessionId: fullSessionId,
              });
            } else {
              void this.emitSessionUpdateForThread(sessionId);
            }
            if (
              !this.viewedNativeIds.has(sessionId) &&
              !this.runtimes.has(sessionId)
            ) {
              this.activeTails.delete(sessionId);
            }
          } else {
            void this.emitSessionUpdateForThread(sessionId);
          }

          this.onPendingInteractionsChangedFn?.();
        },
      };
      entry.deadlineTimer.unref();
      abortSignal.addEventListener("abort", onAbortAfterPromote, {
        once: true,
      });

      this.pendingInteractions.set(requestId, entry);
      this.onEventCb?.(sessionId, {
        kind: "interaction_request",
        interaction: pending,
      });
      void this.emitSessionUpdateForThread(sessionId);

      if (this.watching) {
        const knownPath = this.idToPath.get(sessionId);
        if (knownPath) {
          this.ensureDirWatched(path.dirname(knownPath));
        } else {
          void this.refreshProjectDirWatchers();
        }
      }

      // Schedule a brief follow-up poll so Claude's asynchronously flushed
      // `tool_use` (~100ms after PermissionRequest) appears above the card
      // and binds `matchedCallId` promptly.
      if (this.hookFollowUpPollDelayMs > 0) {
        entry.followUpPollTimer = setTimeout(() => {
          entry.followUpPollTimer = undefined;
          if (settled || this.disposed) {
            return;
          }
          void this.pollHookSessionNow(sessionId);
        }, this.hookFollowUpPollDelayMs);
        entry.followUpPollTimer.unref();
      }
    } catch (error) {
      logger.debug(
        `Error during Claude external hook admission for ${sessionId}:`,
        error,
      );
      removeAdmission();
      admission.cancelled = true;
      clearTimeout(admission.deadlineTimer);
      admission.cleanupAbort?.();
      admission.cleanupAbort = undefined;
      releaseUnusedTailIfNeeded();
      finishOuter(null);
      this.onPendingInteractionsChangedFn?.();
    }
  }

  private async pollHookSessionNow(nativeId: string): Promise<void> {
    if (this.disposed || !this.hasPendingHookInteraction(nativeId)) {
      return;
    }
    const owners = await this.scanExternalSessionOwners();
    if (
      !this.disposed &&
      this.isExcludedByOwnerRegistry(nativeId, owners.get(nativeId))
    ) {
      this.releaseExcludedHookEntries(nativeId);
      return;
    }
    if (this.disposed || !this.hasPendingHookInteraction(nativeId)) {
      return;
    }
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      await this.pollActiveTail(existing, this.viewedNativeIds.has(nativeId));
      return;
    }
    this.projectDirCache.clear();
    const attached = await this.ensureActiveTail(nativeId, {
      emitInitial: this.viewedNativeIds.has(nativeId),
    });
    if (attached && this.watching) {
      this.ensureDirWatched(path.dirname(attached.filePath));
    }
  }

  watchSession(nativeId: string): void {
    this.viewedNativeIds.add(nativeId);
    void this.ensureActiveTail(nativeId, { emitInitial: true }).then(
      (active) => {
        if (active && this.watching) {
          this.ensureDirWatched(path.dirname(active.filePath));
        }
      },
    );
  }

  unwatchSession(nativeId: string): void {
    this.viewedNativeIds.delete(nativeId);
  }

  startWatching(
    onSession: (delta: SessionDelta) => void,
    onEvent: (nativeId: string, event: SessionStreamEvent) => void,
  ): void {
    this.onSessionCb = onSession;
    this.onEventCb = onEvent;
    if (this.watching) {
      return;
    }
    void this.isCrossOsMountCanonical().catch(() => undefined);
    this.watching = true;
    void this.refreshProjectDirWatchers();

    this.fallbackPollTimer = setInterval(() => {
      void this.runFallbackPoll();
    }, this.fallbackPollMs);
    this.fallbackPollTimer.unref();
  }

  private retainClosingClient(
    nativeId: string,
    client: ClaudeStreamClient,
  ): void {
    let set = this.closingClientsBySession.get(nativeId);
    if (!set) {
      set = new Set();
      this.closingClientsBySession.set(nativeId, set);
    }
    set.add(client);
    void client
      .waitForExit()
      .catch(() => undefined)
      .finally(() => {
        const current = this.closingClientsBySession.get(nativeId);
        if (!current) {
          return;
        }
        current.delete(client);
        if (current.size === 0) {
          this.closingClientsBySession.delete(nativeId);
          if (!this.disposed) {
            void this.emitSessionUpdateForThread(nativeId);
          }
        }
      });
  }

  private async ensureSafeDirectoryChain(
    canonicalRoot: string,
    segments: string[],
  ): Promise<{ canonicalDir: string; dev: bigint; ino: bigint }> {
    let current = canonicalRoot;
    for (const seg of segments) {
      current = path.join(current, seg);
      let exists = false;
      try {
        const st = await fsPromises.lstat(current);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to traverse symlinked or non-directory Claude state path",
          );
        }
        exists = true;
      } catch (error) {
        if (error instanceof AgentControlError) {
          throw error;
        }
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw error;
        }
      }
      if (!exists) {
        try {
          await fsPromises.mkdir(current, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
            throw error;
          }
          const st = await fsPromises.lstat(current);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new AgentControlError(
              "unsupported",
              "Refusing to traverse symlinked or non-directory Claude state path",
            );
          }
        }
      }
    }
    return assertSafeDescendantDir(canonicalRoot, current, this.platform);
  }

  private async writeTombstoneFile(
    dirPath: string,
    key: string,
  ): Promise<void> {
    const hash = createHash("sha256")
      .update(key.toLowerCase(), "utf8")
      .digest("hex");
    const targetPath = path.join(dirPath, hash);
    const flags =
      fs.constants.O_CREAT |
      fs.constants.O_WRONLY |
      O_NOFOLLOW_FLAG |
      O_NONBLOCK_FLAG;
    let fh: fsPromises.FileHandle | undefined;
    try {
      fh = await fsPromises.open(targetPath, flags, 0o600);
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new AgentControlError(
          "unsupported",
          "Claude deletion tombstone path is not a regular file",
        );
      }
      const now = new Date();
      await fh.utimes(now, now).catch(() => undefined);
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO") {
        throw new AgentControlError(
          "unsupported",
          code === "ENXIO"
            ? "Refusing to write Claude deletion tombstone to special file"
            : "Refusing to write Claude deletion tombstone to symlink or directory",
        );
      }
      throw error;
    } finally {
      await fh?.close().catch(() => undefined);
    }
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
          "Refusing to delete symlink inside Claude session companion directory",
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
          "Refusing to delete special file inside Claude session companion directory",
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

  private async inspectClaudeHeaderSessionIdStrict(
    filePath: string,
  ): Promise<
    | { kind: "missing" }
    | { kind: "empty" }
    | { kind: "present"; headerSessionId?: string }
  > {
    let lst: fs.Stats;
    try {
      lst = await fsPromises.lstat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { kind: "missing" };
      }
      throw error;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new AgentControlError(
        "unsupported",
        "Claude transcript path is not a regular file",
      );
    }
    if (lst.size === 0) {
      return { kind: "empty" };
    }
    const meta = await scanClaudeSessionMetadata(filePath, lst);
    const filenameId = nativeIdFromFilename(filePath);
    // `scanClaudeSessionMetadata` initializes `meta.nativeId` to the filename
    // and overwrites it whenever any parsed line carries a string `sessionId`.
    // Re-read the first bounded chunk for explicit header `sessionId` presence
    // so an alternate filename with no `sessionId` record is distinguished cleanly.
    let explicitSid: string | undefined;
    const fh = await fsPromises.open(
      filePath,
      fs.constants.O_RDONLY | O_NOFOLLOW_FLAG,
    );
    try {
      const maxHead = Math.min(lst.size, HEAD_SCAN_MAX_BYTES);
      let offset = 0;
      let carry = "";
      const decoder = new StringDecoder("utf8");
      while (offset < maxHead) {
        const toRead = Math.min(HEAD_SCAN_CHUNK_BYTES, maxHead - offset);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) {
          break;
        }
        offset += bytesRead;
        carry += decoder.write(buf.subarray(0, bytesRead));
        if (offset >= lst.size) {
          carry += decoder.end();
        }
        const lines = carry.split("\n");
        carry = offset < lst.size ? (lines.pop() ?? "") : "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          try {
            const rec = asRecord(JSON.parse(trimmed));
            const sid = asString(rec?.sessionId);
            if (sid) {
              explicitSid = sid;
              break;
            }
          } catch {
            // Skip malformed JSON line.
          }
        }
        if (explicitSid) {
          break;
        }
      }
    } finally {
      await fh.close().catch(() => undefined);
    }
    return {
      kind: "present",
      headerSessionId:
        explicitSid ??
        (meta.nativeId !== filenameId ? meta.nativeId : undefined),
    };
  }

  private evictAliasPath(nativeId: string, aliasPath: string): void {
    this.metaCache.delete(aliasPath);
    if (this.idToPath.get(nativeId) === aliasPath) {
      this.idToPath.delete(nativeId);
    }
    const active = this.activeTails.get(nativeId);
    if (active && active.filePath === aliasPath) {
      this.activeTails.delete(nativeId);
    }
  }

  async deleteSession(
    nativeId: string,
    options?: DeleteSessionOptions,
  ): Promise<void> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }
    if (!this.isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (await this.isCrossOsMountCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    if ((this.closingClientsBySession.get(nativeId)?.size ?? 0) > 0) {
      throw new AgentControlError(
        "session_busy",
        "Claude Code process is still shutting down; try again shortly",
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

    this.assertSafeForMutation(nativeId, "delete");

    let canonicalHome: string;
    try {
      canonicalHome = await fsPromises.realpath(this.getClaudeHome());
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.createdSessions.has(nativeId)) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted transcript on disk yet",
          );
        }
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to inspect Claude home directory before deletion",
      );
    }

    const canonicalProjectsRoot = path.join(canonicalHome, "projects");
    let projectEntries: fs.Dirent[];
    try {
      await assertSafeDescendantDir(
        canonicalHome,
        canonicalProjectsRoot,
        this.platform,
      );
      projectEntries = await fsPromises.readdir(canonicalProjectsRoot, {
        withFileTypes: true,
      });
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (this.createdSessions.has(nativeId)) {
          throw new AgentControlError(
            "unsupported",
            "Session has no persisted transcript on disk yet",
          );
        }
        throw new AgentControlError("session_not_found", "Session not found");
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to scan Claude projects directory before deletion",
      );
    }

    const targetFilename = `${nativeId}.jsonl`;
    interface CandidateMatch {
      projectDirName: string;
      projectDirPath: string;
      filePath: string;
      canonicalFilePath: string;
    }
    const matches: CandidateMatch[] = [];
    const scannedProjectDirs: Array<{ name: string; dirPath: string }> = [];

    for (const entry of projectEntries) {
      const dirPath = path.join(canonicalProjectsRoot, entry.name);
      let dirLstat: fs.Stats;
      try {
        dirLstat = await fsPromises.lstat(dirPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
        throw new AgentControlError(
          "session_busy",
          "Unable to inspect Claude project directory before deletion",
        );
      }
      if (dirLstat.isSymbolicLink()) {
        throw new AgentControlError(
          "unsupported",
          "Refusing to traverse symlinked Claude project directory",
        );
      }
      if (!dirLstat.isDirectory()) {
        continue;
      }
      scannedProjectDirs.push({ name: entry.name, dirPath });
      let dirFiles: fs.Dirent[];
      try {
        dirFiles = await fsPromises.readdir(dirPath, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
        throw new AgentControlError(
          "session_busy",
          "Unable to scan Claude project directory before deletion",
        );
      }
      for (const fileEntry of dirFiles) {
        if (fileEntry.name !== targetFilename) {
          continue;
        }
        const candidatePath = path.join(dirPath, fileEntry.name);
        let fileLstat: fs.Stats;
        try {
          fileLstat = await fsPromises.lstat(candidatePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
          throw new AgentControlError(
            "session_busy",
            "Unable to inspect Claude transcript before deletion",
          );
        }
        if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to delete symlinked or non-regular Claude transcript",
          );
        }
        let canonicalFilePath: string;
        try {
          canonicalFilePath = await fsPromises.realpath(candidatePath);
        } catch {
          throw new AgentControlError(
            "session_busy",
            "Unable to resolve Claude transcript path before deletion",
          );
        }
        matches.push({
          projectDirName: entry.name,
          projectDirPath: dirPath,
          filePath: candidatePath,
          canonicalFilePath,
        });
      }
    }

    if (matches.length === 0) {
      if (this.createdSessions.has(nativeId)) {
        throw new AgentControlError(
          "unsupported",
          "Session has no persisted transcript on disk yet",
        );
      }
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (matches.length > 1) {
      throw new AgentControlError(
        "session_busy",
        "Multiple Claude transcripts matched this session ID across project directories; refusing to delete ambiguously",
      );
    }

    const match = matches[0];
    let candidateInspect: Awaited<
      ReturnType<ClaudeDriver["inspectClaudeHeaderSessionIdStrict"]>
    >;
    try {
      candidateInspect = await this.inspectClaudeHeaderSessionIdStrict(
        match.filePath,
      );
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      throw new AgentControlError(
        "session_busy",
        "Unable to read Claude transcript header before deletion",
      );
    }
    if (candidateInspect.kind === "missing") {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (
      candidateInspect.kind === "present" &&
      candidateInspect.headerSessionId &&
      candidateInspect.headerSessionId !== nativeId
    ) {
      throw new AgentControlError(
        "unsupported",
        "Claude transcript filename does not match its internal sessionId header",
      );
    }

    // Revalidate all distinct-realpath entries across `idToPath`, `activeTails`,
    // and `metaCache` with an error-propagating check (never calling `indexFileMetadata`).
    const indexedPaths = new Set<string>();
    const knownIdPath = this.idToPath.get(nativeId);
    if (knownIdPath) {
      indexedPaths.add(knownIdPath);
    }
    const activeTail = this.activeTails.get(nativeId);
    if (activeTail) {
      indexedPaths.add(activeTail.filePath);
    }
    for (const [fp, entry] of this.metaCache.entries()) {
      if (entry.nativeId === nativeId) {
        indexedPaths.add(fp);
      }
    }

    for (const aliasPath of indexedPaths) {
      let aliasReal: string | undefined;
      try {
        aliasReal = await fsPromises.realpath(aliasPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.evictAliasPath(nativeId, aliasPath);
          continue;
        }
        throw new AgentControlError(
          "session_busy",
          "Unable to revalidate indexed Claude transcript path before deletion",
        );
      }
      if (aliasReal === match.canonicalFilePath) {
        continue;
      }
      let aliasInspect: Awaited<
        ReturnType<ClaudeDriver["inspectClaudeHeaderSessionIdStrict"]>
      >;
      try {
        aliasInspect = await this.inspectClaudeHeaderSessionIdStrict(aliasPath);
      } catch (error) {
        if (error instanceof AgentControlError) {
          throw error;
        }
        throw new AgentControlError(
          "session_busy",
          "Unable to revalidate conflicting Claude transcript before deletion",
        );
      }
      if (aliasInspect.kind === "missing" || aliasInspect.kind === "empty") {
        this.evictAliasPath(nativeId, aliasPath);
        continue;
      }
      const claimedId =
        aliasInspect.headerSessionId ?? nativeIdFromFilename(aliasPath);
      if (claimedId !== nativeId) {
        this.evictAliasPath(nativeId, aliasPath);
        continue;
      }
      throw new AgentControlError(
        "unsupported",
        "Another live Claude transcript file claims this sessionId; refusing ambiguous deletion",
      );
    }

    const ownerBefore = await this.scanExternalSessionOwnersForDelete(nativeId);
    if (ownerBefore !== "unlocked") {
      throw new AgentControlError(
        "session_busy",
        ownerBefore === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify whether Claude Code is open in another terminal",
      );
    }

    let runtimeReleased = false;
    if ((this.closingClientsBySession.get(nativeId)?.size ?? 0) > 0) {
      throw new AgentControlError(
        "session_busy",
        "Claude Code process is still shutting down; try again shortly",
      );
    }
    const runtime = this.runtimes.get(nativeId);
    if (runtime) {
      if (
        runtime.status === "running" ||
        runtime.dispatching ||
        (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
        this.getForegroundPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn or pending request is active",
        );
      }
      // Refresh the managed transcript BEFORE checking background work so
      // post-`stopWatching()` `turn_duration.pendingBackgroundAgentCount`
      // appends are discovered before an unconfirmed Delete can tear down
      // the runtime, then re-verify runtime identity and foreground state.
      let tailRefreshed = await this.triggerImmediateTailPoll(nativeId).catch(
        () => false,
      );
      if (!tailRefreshed && this.runtimes.get(nativeId) === runtime) {
        // Retry once in case `stopWatching()` invalidated an in-flight tail.
        tailRefreshed = await this.triggerImmediateTailPoll(nativeId).catch(
          () => false,
        );
      }
      const refreshedRuntime = this.runtimes.get(nativeId);
      if (refreshedRuntime !== runtime) {
        throw new AgentControlError(
          "session_busy",
          "Claude session state changed during deletion; retry shortly",
        );
      }
      if (
        refreshedRuntime.status === "running" ||
        refreshedRuntime.dispatching ||
        (this.sendAdmissions.get(nativeId) ?? 0) > 0 ||
        this.getForegroundPendingInteractions(nativeId).length > 0
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "Cannot delete a session while a turn or pending request is active",
        );
      }
      if (
        !tailRefreshed &&
        !options?.confirmBackgroundStop &&
        (await this.resolveFilePath(nativeId)) !== undefined
      ) {
        throw new AgentControlError(
          "session_busy",
          "Unable to verify whether Claude background tasks are running before deletion; retry shortly",
        );
      }
      if (
        (runtime.backgroundTasks.hasActiveWork() ||
          this.hasChildPendingInteractions(nativeId)) &&
        !options?.confirmBackgroundStop
      ) {
        this.scheduleActivitySessionEmit(runtime, { immediate: true });
        throw new AgentControlError(
          "background_tasks_running",
          "This Claude Code session has active background commands or subagents. Confirm deletion to stop them and delete the session.",
        );
      }
      runtimeReleased = true;
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      for (const [reqId, entry] of Array.from(this.pendingInteractions)) {
        if (
          entry.nativeId === nativeId &&
          entry.source === "managed" &&
          entry.client === runtime.client
        ) {
          this.pendingInteractions.delete(reqId);
          this.emitInteractionResolved(nativeId, reqId, "expired");
        }
      }
      runtime.backgroundTasks.clear();
      runtime.liveTaskMeta.clear();
      runtime.lastEmittedActivity = undefined;
      this.runtimes.delete(nativeId);
      this.publishTaskSnapshot(nativeId);
      this.runtimeConfigSnapshots.delete(nativeId);
      this.silentClosingClients.add(runtime.client);
      const exited = await runtime.client
        .closeAndWait(CLAUDE_DELETE_CLOSE_TIMEOUT_MS)
        .catch(() => false);
      if (!exited) {
        this.retainClosingClient(nativeId, runtime.client);
        throw new AgentControlError(
          "session_busy",
          "Managed Claude Code process did not exit in time for deletion",
          { runtimeReleased: true },
        );
      }
    }

    const postOpts = runtimeReleased ? { runtimeReleased: true } : undefined;
    if ((this.closingClientsBySession.get(nativeId)?.size ?? 0) > 0) {
      throw new AgentControlError(
        "session_busy",
        "Claude Code process is still shutting down; try again shortly",
        postOpts,
      );
    }
    try {
      this.assertSafeForMutation(nativeId, "delete");
    } catch (error) {
      if (error instanceof AgentControlError && runtimeReleased) {
        throw new AgentControlError(error.code, error.message, postOpts);
      }
      throw error;
    }

    const ownerAfter = await this.scanExternalSessionOwnersForDelete(nativeId);
    if (ownerAfter !== "unlocked") {
      throw new AgentControlError(
        "session_busy",
        ownerAfter === "locked"
          ? BUSY_LOCK_REASON
          : "Unable to verify whether Claude Code is open in another terminal",
        postOpts,
      );
    }
    if ((this.closingClientsBySession.get(nativeId)?.size ?? 0) > 0) {
      throw new AgentControlError(
        "session_busy",
        "Claude Code process is still shutting down; try again shortly",
        postOpts,
      );
    }

    try {
      // 1. Create `<claudeHome>/state/deleted-transcripts/` safely and write
      //    SHA-256 hex tombstones matching `@anthropic-ai/claude-agent-sdk@0.3.358`.
      const tombstoneDirInfo = await this.ensureSafeDirectoryChain(
        canonicalHome,
        ["state", "deleted-transcripts"],
      );
      const tombstoneKeys = new Set<string>([
        `${match.projectDirName}/${targetFilename}`,
        targetFilename,
      ]);
      const realParentName = path.basename(
        path.dirname(match.canonicalFilePath),
      );
      if (realParentName && realParentName !== match.projectDirName) {
        tombstoneKeys.add(`${realParentName}/${targetFilename}`);
      }
      for (const key of tombstoneKeys) {
        await this.writeTombstoneFile(tombstoneDirInfo.canonicalDir, key);
      }

      // 2. Delete `<projectDir>/<id>.jsonl.superseded-rc-*` files (tolerating absence).
      const supersededRcPrefix = `${targetFilename}.superseded-rc-`;
      const projectFilesAfter = await fsPromises.readdir(match.projectDirPath, {
        withFileTypes: true,
      });
      for (const entry of projectFilesAfter) {
        if (!entry.name.startsWith(supersededRcPrefix)) {
          continue;
        }
        const supPath = path.join(match.projectDirPath, entry.name);
        const lst = await fsPromises.lstat(supPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            return undefined;
          }
          throw err;
        });
        if (!lst) {
          continue;
        }
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to delete symlinked or non-regular Claude superseded file",
            postOpts,
          );
        }
        await fsPromises.unlink(supPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        });
      }

      // 3. Symlink-safely remove optional `<projectDir>/<id>/`,
      //    `<claudeHome>/session-env/<id>/`, and eligible numeric
      //    `^<id>\.superseded-\d+$` directories BEFORE unlinking `<id>.jsonl`.
      await this.removeSafeDescendantTree(
        canonicalHome,
        path.join(match.projectDirPath, nativeId),
      );

      const sessionEnvRoot = path.join(canonicalHome, "session-env");
      let sessionEnvExists = false;
      try {
        const st = await fsPromises.lstat(sessionEnvRoot);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new AgentControlError(
            "unsupported",
            "Refusing to traverse symlinked Claude session-env directory",
            postOpts,
          );
        }
        sessionEnvExists = true;
      } catch (error) {
        if (error instanceof AgentControlError) {
          throw error;
        }
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw error;
        }
      }
      if (sessionEnvExists) {
        await this.removeSafeDescendantTree(
          canonicalHome,
          path.join(sessionEnvRoot, nativeId),
        );
      }

      // Check whether any other `<id>.*jsonl` transcript exists across project dirs
      // before removing numeric `^<id>\.superseded-\d+$` directories.
      const escapedId = nativeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const siblingJsonlRe = new RegExp(`^${escapedId}\\..*jsonl$`);
      const supersededDirRe = new RegExp(`^${escapedId}\\.superseded-\\d+$`);
      let hasOtherSiblingJsonl = false;
      for (const { dirPath } of scannedProjectDirs) {
        let files: fs.Dirent[];
        try {
          files = await fsPromises.readdir(dirPath, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
          // Fail safe: preserve superseded companion directories if any project dir cannot be scanned.
          hasOtherSiblingJsonl = true;
          break;
        }
        for (const f of files) {
          if (
            f.name !== targetFilename &&
            !f.name.startsWith(supersededRcPrefix) &&
            siblingJsonlRe.test(f.name)
          ) {
            hasOtherSiblingJsonl = true;
            break;
          }
        }
        if (hasOtherSiblingJsonl) {
          break;
        }
      }
      if (!hasOtherSiblingJsonl) {
        const postProjectEntries = await fsPromises
          .readdir(match.projectDirPath, { withFileTypes: true })
          .catch(() => [] as fs.Dirent[]);
        for (const entry of postProjectEntries) {
          if (supersededDirRe.test(entry.name)) {
            await this.removeSafeDescendantTree(
              canonicalHome,
              path.join(match.projectDirPath, entry.name),
            );
          }
        }
      }

      // 4. Unlink `<projectDir>/<id>.jsonl` last as the commit point.
      await assertSafeDescendantDir(
        canonicalHome,
        match.projectDirPath,
        this.platform,
      );
      const finalLstat = await fsPromises.lstat(match.filePath);
      if (finalLstat.isSymbolicLink() || !finalLstat.isFile()) {
        throw new AgentControlError(
          "unsupported",
          "Refusing to delete symlinked or non-regular Claude transcript",
          postOpts,
        );
      }
      await fsPromises.unlink(match.filePath);
    } catch (error) {
      if (error instanceof AgentControlError) {
        if (runtimeReleased && !error.runtimeReleased) {
          throw new AgentControlError(error.code, error.message, postOpts);
        }
        throw error;
      }
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new AgentControlError(
          "session_not_found",
          "Session not found",
          postOpts,
        );
      }
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? `Failed to delete Claude session: ${error.message}`
          : "Failed to delete Claude session",
        postOpts,
      );
    }

    // 5. Bump per-session generation and clear all alias entries (configured-root + realpath).
    this.deleteEpoch += 1;
    this.lastDeletedEpoch.set(nativeId, this.deleteEpoch);
    this.deleteGeneration.set(
      nativeId,
      (this.deleteGeneration.get(nativeId) ?? 0) + 1,
    );
    this.projectDirCache.clear();
    this.activeTails.delete(nativeId);
    this.pendingActiveTails.delete(nativeId);
    this.taskProjection.delete(nativeId);
    this.clearSessionActivityEmitTimer(nativeId);
    this.lastEmittedActivityBySession.delete(nativeId);
    this.subagentMetaCache.delete(nativeId);
    this.clearChildTaskTails(nativeId);
    this.viewedNativeIds.delete(nativeId);
    this.createdSessions.delete(nativeId);
    this.transientSessions.delete(nativeId);
    this.hookSettledAtBySession.delete(nativeId);
    this.answeredHookQuestionBySession.delete(nativeId);
    this.ownerSourceBySession.delete(nativeId);
    this.lastEmittedState.delete(nativeId);
    this.crashedSessions.delete(nativeId);
    this.pendingConfigOverrides.delete(nativeId);
    this.unconfirmedFlushConfig.delete(nativeId);
    this.runtimeConfigSnapshots.delete(nativeId);
    this.idleConfigs.forget(nativeId);

    const mapped = this.idToPath.get(nativeId);
    if (mapped) {
      this.metaCache.delete(mapped);
      this.idToPath.delete(nativeId);
    }
    const configuredCandidate = path.join(
      this.getProjectsRoot(),
      match.projectDirName,
      targetFilename,
    );
    this.metaCache.delete(configuredCandidate);
    this.metaCache.delete(match.filePath);
    this.metaCache.delete(match.canonicalFilePath);
    for (const [fp, entry] of Array.from(this.metaCache.entries())) {
      if (entry.nativeId === nativeId) {
        this.metaCache.delete(fp);
      }
    }
  }

  /**
   * Stops file watchers only; active managed runtimes and pending interactions
   * remain alive across browser disconnects.
   */
  stopWatching(): void {
    this.watching = false;
    this.onSessionCb = undefined;
    this.onEventCb = undefined;

    for (const watcher of this.dirWatchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.dirWatchers.clear();

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();

    if (this.fallbackPollTimer) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = undefined;
    }

    // Preserve tails pinned by active/in-flight hooks during disconnect grace.
    // Managed runtime tails are rebuilt lazily on demand, and `pollActiveTail`
    // ignores initial byte-0 history replays when updating the background-task
    // inactivity clock so browser disconnects never reset the 30-min ceiling.
    for (const nativeId of Array.from(this.activeTails.keys())) {
      if (!this.hasActiveOrInflightHook(nativeId)) {
        this.activeTails.delete(nativeId);
        if (!this.runtimes.has(nativeId)) {
          this.taskProjection.delete(nativeId);
          this.subagentMetaCache.delete(nativeId);
        }
      }
    }
    for (const nativeId of Array.from(this.pendingActiveTails.keys())) {
      if (!this.hasActiveOrInflightHook(nativeId)) {
        this.pendingActiveTails.delete(nativeId);
      }
    }
    for (const timer of this.activityEmitTimers.values()) {
      clearTimeout(timer);
    }
    this.activityEmitTimers.clear();
    this.lastEmittedActivityBySession.clear();
    this.clearChildTaskTails();
    this.viewedNativeIds.clear();
    this.lastEmittedState.clear();
  }

  /** Closes all managed Claude children and drains held hooks on server shutdown. */
  dispose(): void {
    this.disposed = true;

    // Cancel all in-flight hook admissions and settle all pending hook entries
    // BEFORE `stopWatching()` clears `onEventCb`, so open HTTP requests receive
    // `200 {}` immediately and SSE clients receive `expired`.
    for (const set of Array.from(this.inflightHookAdmissions.values())) {
      for (const admission of Array.from(set)) {
        admission.cancel();
      }
    }
    this.inflightHookAdmissions.clear();

    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      if (entry.source === "hook") {
        entry.settle(null, "expired");
      } else {
        this.pendingInteractions.delete(reqId);
        this.emitInteractionResolved(entry.nativeId, reqId, "expired");
      }
    }

    this.stopWatching();

    // Close any clients still mid-initialize so stalled spawns are terminated immediately.
    for (const client of Array.from(this.connectingClients)) {
      client.close();
    }
    this.connectingClients.clear();
    this.loggedTailErrors.clear();

    for (const clients of this.closingClientsBySession.values()) {
      for (const client of clients) {
        client.close();
      }
    }
    for (const runtime of Array.from(this.runtimes.values())) {
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      runtime.backgroundTasks.clear();
      runtime.liveTaskMeta.clear();
      runtime.client.close();
    }
    this.taskProjection.clear();
    this.subagentMetaCache.clear();
    this.runtimes.clear();
    this.pendingRuntimes.clear();
    this.spawningRuntimes.clear();
    this.pendingInteractions.clear();
    this.transientSessions.clear();
    this.hookSettledAtBySession.clear();
    this.answeredHookQuestionBySession.clear();
    this.ownerSourceBySession.clear();
    this.createdSessions.clear();
    this.activeTails.clear();
    this.pendingActiveTails.clear();
    this.lastEmittedState.clear();
    this.crashedSessions.clear();
    this.pendingConfigOverrides.clear();
    this.unconfirmedFlushConfig.clear();
    this.idleConfigs.clear();
    this.runtimeConfigSnapshots.clear();
    this.configCatalogCache = undefined;
    this.configCatalogInFlight = undefined;
  }

  private captureClaudeInitCatalog(
    raw: Record<string, unknown>,
    captureDefaultMode: boolean,
  ): void {
    const models = parseClaudeInitModels(raw);
    const defaultPermissionMode = captureDefaultMode
      ? asString(raw.current_permission_mode)
      : undefined;
    if (models.length > 0 || defaultPermissionMode) {
      this.configCatalogCache = {
        models:
          models.length > 0 ? models : (this.configCatalogCache?.models ?? []),
        defaultPermissionMode:
          defaultPermissionMode ??
          this.configCatalogCache?.defaultPermissionMode,
        fetchedAt: this.now(),
      };
    }
  }

  private async fetchClaudeConfigCatalog(): Promise<{
    models: SessionConfigOption[];
    defaultPermissionMode?: string;
  }> {
    if (
      this.configCatalogCache &&
      this.now() - this.configCatalogCache.fetchedAt <
        CLAUDE_CONFIG_CATALOG_TTL_MS
    ) {
      return {
        models: this.configCatalogCache.models,
        defaultPermissionMode: this.configCatalogCache.defaultPermissionMode,
      };
    }
    if (this.configCatalogInFlight) {
      return this.configCatalogInFlight;
    }

    const task = (async () => {
      const [available, crossOs] = await Promise.all([
        this.ensureCliAvailable(),
        this.isCrossOsMountCanonical(),
      ]);
      if (!available || crossOs || this.disposed) {
        return { models: [] as SessionConfigOption[] };
      }

      const profile = await this.resolveClaudeProfile();
      const client = this.createClientFn({
        sessionId: "podium-config-probe",
        cwd: os.tmpdir(),
        claudeHome: profile.childConfigDir,
        claudeCommand: this.claudeCommand,
        noSessionPersistence: true,
      });
      this.connectingClients.add(client);
      try {
        const initRes = await client.connect();
        if (this.disposed) {
          return { models: [] as SessionConfigOption[] };
        }
        this.captureClaudeInitCatalog(initRes.raw, true);
        return {
          models: this.configCatalogCache?.models ?? [],
          defaultPermissionMode: this.configCatalogCache?.defaultPermissionMode,
        };
      } catch (error) {
        logger.debug("Claude config catalog probe failed:", error);
        return { models: [] as SessionConfigOption[] };
      } finally {
        this.connectingClients.delete(client);
        client.close();
      }
    })().finally(() => {
      if (this.configCatalogInFlight === task) {
        this.configCatalogInFlight = undefined;
      }
    });

    this.configCatalogInFlight = task;
    return task;
  }

  async getConfigOptions(nativeId?: string): Promise<SessionConfigOptions> {
    const [available, crossOs] = await Promise.all([
      this.ensureCliAvailable(),
      this.isCrossOsMountCanonical(),
    ]);
    let session: UnifiedSession | undefined;
    if (nativeId) {
      session = await this.getSession(nativeId);
    }

    const catalog =
      available && !crossOs
        ? await this.fetchClaudeConfigCatalog()
        : {
            models: [] as SessionConfigOption[],
            defaultPermissionMode: undefined,
          };

    const current = nativeId
      ? mergeConfigValues(session?.config)
      : mergeConfigValues(
          catalog.defaultPermissionMode
            ? { permissionMode: catalog.defaultPermissionMode }
            : undefined,
        );

    const models = catalog.models.slice();
    if (current?.model && !models.some((m) => m.value === current.model)) {
      models.unshift({ value: current.model, label: current.model });
    }

    const selectedModelMeta = current?.model
      ? models.find((m) => m.value === current.model)
      : undefined;
    const hasExplicitSupportedEfforts =
      selectedModelMeta?.supportedEfforts !== undefined;
    const efforts: SessionConfigOption[] = hasExplicitSupportedEfforts
      ? selectedModelMeta.supportedEfforts!.map((value) => ({
          value,
          label: formatEffortLabel(value),
        }))
      : CLAUDE_DEFAULT_EFFORTS.slice();
    if (
      current?.effort &&
      (!hasExplicitSupportedEfforts || efforts.length > 0) &&
      !efforts.some((e) => e.value === current.effort)
    ) {
      efforts.push({
        value: current.effort,
        label: formatEffortLabel(current.effort),
      });
    }

    const canConfigure = session
      ? session.capabilities.configureSession
      : available && !crossOs;

    const permissionModes = this.allowBypassFlagUnsupported
      ? CLAUDE_PERMISSION_MODES.filter((m) => m.value !== "bypassPermissions")
      : CLAUDE_PERMISSION_MODES.slice();

    return {
      models,
      efforts,
      permissionModes,
      ...(current ? { current } : {}),
      editable: {
        model: canConfigure,
        effort: canConfigure && efforts.length > 0,
        permissionMode: canConfigure,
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
        "Claude driver has been disposed",
      );
    }
    if (!this.isSafeNativeId(nativeId)) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    if (
      patch.permissionMode !== undefined &&
      !CLAUDE_VALID_PERMISSION_MODES.has(patch.permissionMode)
    ) {
      throw new AgentControlError(
        "unsupported",
        `Unsupported Claude permission mode "${patch.permissionMode}"`,
      );
    }
    if (
      patch.permissionMode === "bypassPermissions" &&
      this.allowBypassFlagUnsupported
    ) {
      throw new AgentControlError(
        "unsupported",
        "Claude Code bypassPermissions mode is unavailable in this environment",
      );
    }
    let normalizedEffort: string | undefined;
    if (patch.effort !== undefined) {
      normalizedEffort = patch.effort.toLowerCase();
      const catalogEfforts = new Set<string>(CLAUDE_VALID_EFFORTS);
      for (const m of this.configCatalogCache?.models ?? []) {
        for (const eff of m.supportedEfforts ?? []) {
          catalogEfforts.add(eff.toLowerCase());
        }
      }
      if (!catalogEfforts.has(normalizedEffort)) {
        throw new AgentControlError(
          "unsupported",
          `Unsupported Claude effort level "${patch.effort}"`,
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

  private async persistPreTurnForkModeIfNeeded(
    nativeId: string,
    filePath: string | undefined,
    mode: string,
  ): Promise<void> {
    if (!filePath) {
      return;
    }
    const indexedBefore = await this.indexFileMetadata(filePath);
    if (!indexedBefore?.forkSafeMode || indexedBefore.hasPostForkTurn) {
      return;
    }
    const configRecord = `${JSON.stringify({
      type: "podium-fork-config",
      sessionId: nativeId,
      podiumForkExplicitMode: mode,
    })}\n`;
    try {
      await this.appendJsonlRecordSafely(filePath, configRecord);
    } catch (err) {
      if (err instanceof AgentControlError) {
        throw err;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to persist Claude fork permissionMode: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.metaCache.delete(filePath);
    const activeForCfg = this.activeTails.get(nativeId);
    if (activeForCfg) {
      await this.pollActiveTail(activeForCfg, false);
    }
  }

  private async applyLiveConfigPatch(
    nativeId: string,
    runtime: ClaudeRuntimeState,
    patch: UpdateSessionConfigInput,
    options: {
      filePath?: string;
      clearFailedFields?: boolean;
      rescheduleIdle: boolean;
    },
  ): Promise<SessionConfig> {
    const applied: SessionConfig = {};
    const preRequestPermissionMode =
      this.runtimeConfigSnapshots.get(nativeId)?.permissionMode;
    let failedField: keyof SessionConfig | undefined;
    let ambiguousPermissionTimeout = false;
    let preservedPermissionPending = false;
    this.clearIdleTimer(runtime);
    const recordApplied = () => {
      if (applied.model || applied.effort || applied.permissionMode) {
        const nextRuntimeConfig = applySessionSelection(
          this.runtimeConfigSnapshots.get(nativeId),
          applied,
        );
        if (nextRuntimeConfig) {
          this.runtimeConfigSnapshots.set(nativeId, nextRuntimeConfig);
        }
        // Retain live-applied overrides until a prompt is actually dispatched
        // (or the runtime gracefully releases via `scheduleIdleRelease`, which
        // hands them off to `idleConfigs`). That way, if a partial flush
        // confirms `permissionMode: "plan"` and a later field rejects while the
        // child stays open, an unexpected child exit before retry still
        // restores the accepted selection instead of silently reverting to
        // broader permissions.
        const nextUnconfirmed = applySessionSelection(
          this.unconfirmedFlushConfig.get(nativeId),
          applied,
        );
        if (nextUnconfirmed) {
          this.unconfirmedFlushConfig.set(nativeId, nextUnconfirmed);
        }
      }
      const existingPending = this.pendingConfigOverrides.get(nativeId);
      if (existingPending) {
        const dropStaleEffort =
          applied.model !== undefined && patch.effort === undefined;
        const remaining: SessionConfig = {
          ...(existingPending.model &&
          applied.model === undefined &&
          !(options.clearFailedFields && failedField === "model")
            ? { model: existingPending.model }
            : {}),
          ...(existingPending.effort &&
          !dropStaleEffort &&
          applied.effort === undefined &&
          !(options.clearFailedFields && failedField === "effort")
            ? { effort: existingPending.effort }
            : {}),
          ...(existingPending.permissionMode &&
          applied.permissionMode === undefined &&
          !(options.clearFailedFields && failedField === "permissionMode")
            ? { permissionMode: existingPending.permissionMode }
            : {}),
        };
        if (Object.keys(remaining).length > 0) {
          this.pendingConfigOverrides.set(nativeId, remaining);
        } else {
          this.pendingConfigOverrides.delete(nativeId);
        }
      }
    };

    try {
      if (patch.model !== undefined) {
        failedField = "model";
        const resolved = await runtime.client.setModel(patch.model);
        applied.model = resolved ?? patch.model;
        failedField = undefined;
      }
      if (patch.permissionMode !== undefined) {
        failedField = "permissionMode";
        // Confirm the live runtime transition FIRST so a rejected mode
        // change is never persisted on disk as if it had succeeded.
        let resolvedMode: string | undefined;
        try {
          resolvedMode = await runtime.client.setPermissionMode(
            patch.permissionMode,
          );
        } catch (permErr) {
          // If `set_permission_mode` timed out (ambiguous outcome: the child
          // may already have switched modes while its response was lost), do
          // not leave a potentially more permissive idle child alive for reuse
          // UNLESS active background work would be killed by eviction.
          if (
            permErr instanceof ClaudeStreamError &&
            permErr.code === "timeout" &&
            this.runtimes.get(nativeId) === runtime
          ) {
            let tailOk = await this.triggerImmediateTailPoll(nativeId).catch(
              () => false,
            );
            if (!tailOk && this.runtimes.get(nativeId) === runtime) {
              tailOk = await this.triggerImmediateTailPoll(nativeId).catch(
                () => false,
              );
            }
            const preserveForBgWork =
              this.runtimes.get(nativeId) === runtime &&
              (runtime.status === "running" ||
                runtime.backgroundTasks.hasActiveWork() ||
                this.getPendingInteractions(nativeId).length > 0 ||
                (!tailOk &&
                  (await this.resolveFilePath(nativeId)) !== undefined));
            if (preserveForBgWork) {
              // Keep the runtime and its active background tasks alive, store
              // the requested `permissionMode` as pending so the next send
              // confirms it before dispatch, and surface the failure.
              failedField = undefined;
              preservedPermissionPending = true;
              throw new AgentControlError(
                "session_busy",
                "Claude permission mode change timed out while background tasks or subagents are active; kept the session alive and left the mode change pending.",
              );
            }
            ambiguousPermissionTimeout = true;
            delete applied.model;
            delete applied.effort;
            delete applied.permissionMode;
            this.clearIdleTimer(runtime);
            this.clearActivityEmitTimer(runtime);
            runtime.backgroundTasks.clear();
            runtime.liveTaskMeta.clear();
            runtime.lastEmittedActivity = undefined;
            this.runtimes.delete(nativeId);
            this.publishTaskSnapshot(nativeId);
            this.runtimeConfigSnapshots.delete(nativeId);
            this.unconfirmedFlushConfig.delete(nativeId);
            this.retainClosingClient(nativeId, runtime.client);
            runtime.client.close();
            throw Object.assign(permErr, { runtimeEvicted: true });
          }
          throw permErr;
        }
        if (resolvedMode && resolvedMode !== patch.permissionMode) {
          applied.permissionMode = resolvedMode;
          throw new Error(
            `Claude Code remained in "${resolvedMode}" instead of "${patch.permissionMode}"`,
          );
        }
        const confirmedMode = resolvedMode ?? patch.permissionMode;
        failedField = undefined;
        // Persist pre-turn fork mode BEFORE marking `permissionMode` applied so
        // a disk failure keeps `permissionMode` pending AND closes the diverged
        // idle child so retry cannot run without the durable fork marker
        // (unless active background work would be killed by eviction).
        let runtimeEvicted = false;
        try {
          await this.persistPreTurnForkModeIfNeeded(
            nativeId,
            options.filePath,
            confirmedMode,
          );
        } catch (persistErr) {
          let tailOk = await this.triggerImmediateTailPoll(nativeId).catch(
            () => false,
          );
          if (!tailOk && this.runtimes.get(nativeId) === runtime) {
            tailOk = await this.triggerImmediateTailPoll(nativeId).catch(
              () => false,
            );
          }
          const preserveForBgWork =
            this.runtimes.get(nativeId) === runtime &&
            (runtime.status === "running" ||
              runtime.backgroundTasks.hasActiveWork() ||
              this.getPendingInteractions(nativeId).length > 0 ||
              (!tailOk &&
                (await this.resolveFilePath(nativeId)) !== undefined));
          if (preserveForBgWork) {
            preservedPermissionPending = true;
            throw new AgentControlError(
              "session_busy",
              "Failed to persist Claude fork permission mode while background tasks or subagents are active; kept the session alive and left the mode change pending.",
            );
          }
          // The idle child is being discarded, so clear `applied` so any
          // already-applied model stays pending for the replacement runtime.
          delete applied.model;
          delete applied.effort;
          delete applied.permissionMode;
          if (this.runtimes.get(nativeId) === runtime) {
            this.clearIdleTimer(runtime);
            this.clearActivityEmitTimer(runtime);
            runtime.backgroundTasks.clear();
            runtime.liveTaskMeta.clear();
            runtime.lastEmittedActivity = undefined;
            this.runtimes.delete(nativeId);
            this.publishTaskSnapshot(nativeId);
            this.runtimeConfigSnapshots.delete(nativeId);
            this.unconfirmedFlushConfig.delete(nativeId);
            this.retainClosingClient(nativeId, runtime.client);
            runtime.client.close();
            runtimeEvicted = true;
          }
          throw Object.assign(
            persistErr instanceof Error
              ? persistErr
              : new Error(String(persistErr)),
            { runtimeEvicted },
          );
        }
        applied.permissionMode = confirmedMode;
      }
      if (patch.effort !== undefined) {
        failedField = "effort";
        await runtime.client.applyFlagSettings({ effortLevel: patch.effort });
        applied.effort = patch.effort;
        failedField = undefined;
      }
      recordApplied();
      return applied;
    } catch (error) {
      const runtimeClosed =
        this.runtimes.get(nativeId) !== runtime || !runtime.client.isOpen;
      if (runtimeClosed) {
        // The child exited mid-flush (e.g. after confirming `permissionMode: "plan"`
        // and before/during `applyFlagSettings`). Preserve acknowledged fields —
        // and on a transport close error also keep the interrupted field — in
        // `pendingConfigOverrides` so a retry spawns with the full requested config.
        delete applied.model;
        delete applied.effort;
        delete applied.permissionMode;
        if (error instanceof ClaudeStreamError && error.code === "closed") {
          failedField = undefined;
        }
      }
      // Persist any fields that succeeded before a later field failed so
      // Podium stays synchronized with the live Claude process.
      recordApplied();
      if (preservedPermissionPending && patch.permissionMode !== undefined) {
        const preserved = applySessionSelection(
          this.pendingConfigOverrides.get(nativeId),
          { permissionMode: patch.permissionMode },
        );
        if (preserved) {
          this.pendingConfigOverrides.set(nativeId, preserved);
        }
      }
      if (
        ambiguousPermissionTimeout &&
        preRequestPermissionMode === "plan" &&
        this.pendingConfigOverrides.get(nativeId)?.permissionMode === undefined
      ) {
        // Evicting a timed-out child drops its live `plan` snapshot (and
        // `idleConfigs` is cleared on prompt dispatch). Preserve `plan` as a
        // pending override so the replacement child restores Plan instead of
        // spawning with broader default permissions.
        const restored = applySessionSelection(
          this.pendingConfigOverrides.get(nativeId),
          { permissionMode: "plan" },
        );
        if (restored) {
          this.pendingConfigOverrides.set(nativeId, restored);
        }
      }
      if (
        runtimeClosed ||
        applied.model ||
        applied.effort ||
        applied.permissionMode ||
        preservedPermissionPending ||
        (options.clearFailedFields && failedField) ||
        Boolean(
          typeof error === "object" &&
          error !== null &&
          "runtimeEvicted" in error &&
          (error as { runtimeEvicted?: boolean }).runtimeEvicted,
        )
      ) {
        void this.emitSessionUpdateForThread(nativeId);
      }
      if (error instanceof AgentControlError) {
        throw error;
      }
      const isTransportClose =
        error instanceof ClaudeStreamError && error.code === "closed";
      throw new AgentControlError(
        isTransportClose ? "runtime_unavailable" : "unsupported",
        error instanceof Error
          ? error.message
          : "Failed to apply Claude configuration change",
      );
    } finally {
      if (
        options.rescheduleIdle &&
        this.runtimes.get(nativeId) === runtime &&
        runtime.status !== "running" &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        this.scheduleIdleRelease(runtime, Object.keys(applied).length > 0);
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
        "Claude driver has been disposed",
      );
    }
    if (await this.isCrossOsMountCanonical()) {
      throw new AgentControlError("unsupported", CROSS_OS_MOUNT_WARNING);
    }
    const available = await this.ensureCliAvailable();
    if (!available) {
      throw new AgentControlError("runtime_unavailable", CLI_MISSING_REASON);
    }
    await this.assertNotCaseMismatchedMutation(nativeId);
    this.assertSafeForMutation(nativeId, "change configuration", {
      allowRunningTurn: true,
    });
    const owners = await this.scanExternalSessionOwners();
    if (owners.has(nativeId)) {
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }

    const filePath = await this.resolveFilePath(nativeId);
    const createdEntry = this.createdSessions.get(nativeId);
    if (!filePath && !createdEntry) {
      throw new AgentControlError("session_not_found", "Session not found");
    }

    this.assertSafeForMutation(nativeId, "change configuration", {
      allowRunningTurn: true,
    });

    const runtime = this.runtimes.get(nativeId);
    const isRunningTurn = Boolean(
      runtime && runtime.client.isOpen && runtime.status === "running",
    );
    if (runtime && runtime.client.isOpen && !isRunningTurn) {
      // Merge any earlier mid-turn deferred overrides with this idle edit so
      // model/effort/permission stay coherent on the live child.
      const effectivePatch =
        applySessionSelection(
          this.pendingConfigOverrides.get(nativeId),
          patch,
        ) ?? patch;
      await this.applyLiveConfigPatch(nativeId, runtime, effectivePatch, {
        filePath,
        clearFailedFields: true,
        rescheduleIdle: true,
      });
    } else {
      // Cold offline path persists pre-turn fork mode BEFORE publishing in
      // memory so restrictive choices reach disk. While a turn is running on a
      // live child, defer disk persistence until `applyLiveConfigPatch` confirms
      // `setPermissionMode` before the next turn so an unconfirmed mode is
      // never written to disk.
      if (!isRunningTurn && patch.permissionMode !== undefined) {
        await this.persistPreTurnForkModeIfNeeded(
          nativeId,
          filePath,
          patch.permissionMode,
        );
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

    const active = this.activeTails.get(nativeId);
    const updated = active?.initialized
      ? this.decorateSession(
          active.session,
          active.lastTurnSignal,
          active.lastMtimeMs,
          undefined,
        )
      : filePath
        ? await (async () => {
            const indexed = await this.indexFileMetadata(filePath);
            return indexed
              ? this.decorateSession(
                  indexed.session,
                  indexed.lastTurnSignal,
                  indexed.mtimeMs,
                  undefined,
                )
              : undefined;
          })()
        : createdEntry
          ? this.decorateSession(
              createdEntry,
              undefined,
              Date.parse(createdEntry.updatedAt) || this.now(),
              undefined,
            )
          : undefined;
    if (!updated) {
      throw new AgentControlError("session_not_found", "Session not found");
    }
    this.recordEmittedState(nativeId, updated);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: updated.id,
      session: updated,
    });
    return updated;
  }

  private getPendingEntriesForSession(
    nativeId: string,
  ): PendingClaudeInteractionEntry[] {
    const out: PendingClaudeInteractionEntry[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId) {
        out.push(entry);
      }
    }
    return out;
  }

  private ensureSessionRuntime(nativeId: string): Promise<ClaudeRuntimeState> {
    if (this.disposed) {
      return Promise.reject(
        new AgentControlError(
          "runtime_unavailable",
          "Claude driver has been disposed",
        ),
      );
    }

    const existing = this.runtimes.get(nativeId);
    if (existing && existing.client.isOpen) {
      return Promise.resolve(existing);
    }
    if (existing) {
      this.runtimes.delete(nativeId);
    }

    const inflight = this.pendingRuntimes.get(nativeId);
    if (inflight) {
      return inflight;
    }

    const acquisition = this.acquireSessionRuntime(nativeId).finally(() => {
      if (this.pendingRuntimes.get(nativeId) === acquisition) {
        this.pendingRuntimes.delete(nativeId);
      }
    });
    this.pendingRuntimes.set(nativeId, acquisition);
    return acquisition;
  }

  private async acquireSessionRuntime(
    nativeId: string,
  ): Promise<ClaudeRuntimeState> {
    // Verify session exists and inspect its recorded cwd.
    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      throw new AgentControlError(
        "session_not_found",
        `Claude session "${nativeId}" not found`,
      );
    }
    const indexed = await this.indexFileMetadata(filePath);
    const rawCwd = indexed?.session.cwd;
    if (!rawCwd) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session working directory is unknown",
      );
    }
    let cwd = rawCwd;
    if (indexed?.forkSafeMode && !indexed.hasPostForkTurn) {
      if (!indexed.forkCwdIdentity) {
        throw new AgentControlError(
          "workspace_forbidden",
          "Claude fork metadata is missing a valid authorized workspace identity",
        );
      }
      const verified = await verifyAuthorizedDirectoryIdentity(
        rawCwd,
        indexed.forkCwdIdentity,
        {
          platform: this.platform,
          homedir: this.getHomedirFn,
        },
      );
      cwd = verified.canonicalPath;
    } else {
      try {
        const cwdStat = await fsPromises.stat(cwd);
        if (!cwdStat.isDirectory()) {
          throw new Error("not a directory");
        }
      } catch {
        throw new AgentControlError(
          "runtime_unavailable",
          `Session working directory no longer exists: ${cwd}`,
        );
      }
    }

    // Conflict guard: refuse to spawn if another live Claude process or an
    // active/in-flight external hook owns this session.
    const owners = await this.scanExternalSessionOwners();
    if (owners.has(nativeId)) {
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError("session_busy", BUSY_LOCK_REASON);
    }
    if (this.hasActiveOrInflightHook(nativeId)) {
      void this.emitSessionUpdateForThread(nativeId);
      throw new AgentControlError("session_busy", ATTACHED_LOCK_REASON);
    }

    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Claude driver has been disposed",
      );
    }

    const connSeq = this.nextConnSeq++;
    const spawnedAtMs = this.now();
    const profile = await this.resolveClaudeProfile();
    const claudeHome = profile.childConfigDir;
    const pendingOverride = this.pendingConfigOverrides.get(nativeId);
    const resumeConfig = applySessionSelection(
      this.idleConfigs.get(nativeId, indexed.lastMessageId),
      pendingOverride,
    );
    const persistedForkPermissionMode =
      indexed?.forkSafeMode && !indexed.hasPostForkTurn
        ? (indexed.forkExplicitMode ?? indexed.forkSafeMode)
        : undefined;
    const desiredPermissionMode =
      resumeConfig?.permissionMode ?? persistedForkPermissionMode;
    const wantsBypassMode = desiredPermissionMode === "bypassPermissions";

    const spawnAndConnect = async (
      allowBypassFlag: boolean,
    ): Promise<{
      client: ClaudeStreamClient;
      initRaw: Record<string, unknown>;
    }> => {
      const c = this.createClientFn({
        sessionId: nativeId,
        cwd,
        claudeHome,
        claudeCommand: this.claudeCommand,
        allowDangerouslySkipPermissions: allowBypassFlag,
        ...(resumeConfig?.model ? { initialModel: resumeConfig.model } : {}),
        ...(resumeConfig?.effort ? { initialEffort: resumeConfig.effort } : {}),
        ...(desiredPermissionMode
          ? { initialPermissionMode: desiredPermissionMode }
          : {}),
        onControlRequest: (req) =>
          this.handleControlRequest(c, connSeq, nativeId, req),
        onControlCancel: (controlReqId) =>
          this.handleControlCancel(c, connSeq, nativeId, controlReqId),
        onResult: (res) => this.handleResult(c, nativeId, res),
        onStreamActivity: (type, message) =>
          this.handleStreamActivity(c, nativeId, type, message),
        onClose: (reason) => this.handleClientClosed(c, reason),
      });
      this.connectingClients.add(c);
      try {
        const initRes = await c.connect();
        return { client: c, initRaw: initRes.raw };
      } catch (error) {
        this.retainClosingClient(nativeId, c);
        c.close();
        throw error;
      } finally {
        this.connectingClients.delete(c);
      }
    };

    this.spawningRuntimes.add(nativeId);
    let client: ClaudeStreamClient | undefined;
    let initRaw: Record<string, unknown> = {};
    let effectivePermissionMode: string | undefined;
    try {
      const tryBypassFlag = !this.allowBypassFlagUnsupported || wantsBypassMode;
      try {
        const connected = await spawnAndConnect(tryBypassFlag);
        client = connected.client;
        initRaw = connected.initRaw;
      } catch (error) {
        if (
          tryBypassFlag &&
          !this.disposed &&
          isBypassPermissionFlagRejectedError(error)
        ) {
          if (wantsBypassMode) {
            this.allowBypassFlagUnsupported = true;
            if (
              pendingOverride &&
              this.pendingConfigOverrides.get(nativeId) === pendingOverride
            ) {
              const remaining: SessionConfig = { ...pendingOverride };
              delete remaining.permissionMode;
              if (Object.keys(remaining).length > 0) {
                this.pendingConfigOverrides.set(nativeId, remaining);
              } else {
                this.pendingConfigOverrides.delete(nativeId);
              }
            }
            void this.emitSessionUpdateForThread(nativeId);
            throw new AgentControlError(
              "unsupported",
              error instanceof Error
                ? `Claude Code rejected bypassPermissions mode: ${error.message}`
                : "Claude Code rejected bypassPermissions mode in this environment",
            );
          }
          // Retry without `--allow-dangerously-skip-permissions` when running an
          // ordinary session in an environment that forbids bypass (e.g. root
          // outside a recognized sandbox or an older CLI build). Only mark
          // `allowBypassFlagUnsupported` once the retry actually connects.
          logger.debug(
            "Claude CLI rejected --allow-dangerously-skip-permissions; retrying ordinary session without it:",
            error,
          );
          const retryConnected = await spawnAndConnect(false);
          this.allowBypassFlagUnsupported = true;
          client = retryConnected.client;
          initRaw = retryConnected.initRaw;
        } else {
          throw error;
        }
      }
      this.captureClaudeInitCatalog(initRaw, false);

      if (this.disposed || !client.isOpen) {
        this.retainClosingClient(nativeId, client);
        client.close();
        throw new AgentControlError(
          "runtime_unavailable",
          this.disposed
            ? "Claude driver has been disposed"
            : "Claude Code process closed before message could be sent",
        );
      }

      effectivePermissionMode = asString(initRaw.current_permission_mode);
      // Reconcile requested cold permissionMode against initialize.current_permission_mode:
      // if Claude started in a different mode (or omitted current_permission_mode), explicitly
      // apply `set_permission_mode` while keeping `client` tracked in `connectingClients` so
      // `dispose()` tears it down cleanly, and abort before sending any prompt if unconfirmed.
      if (
        desiredPermissionMode &&
        effectivePermissionMode !== desiredPermissionMode
      ) {
        this.connectingClients.add(client);
        try {
          const appliedMode = await client.setPermissionMode(
            desiredPermissionMode,
          );
          const resolvedMode = appliedMode ?? desiredPermissionMode;
          if (resolvedMode !== desiredPermissionMode) {
            throw new Error(
              `Claude Code remained in "${resolvedMode}" instead of "${desiredPermissionMode}"`,
            );
          }
          effectivePermissionMode = resolvedMode;
        } catch (error) {
          this.retainClosingClient(nativeId, client);
          client.close();
          if (this.disposed) {
            throw new AgentControlError(
              "runtime_unavailable",
              "Claude driver has been disposed",
            );
          }
          if (
            pendingOverride &&
            this.pendingConfigOverrides.get(nativeId) === pendingOverride
          ) {
            const remaining: SessionConfig = { ...pendingOverride };
            delete remaining.permissionMode;
            if (Object.keys(remaining).length > 0) {
              this.pendingConfigOverrides.set(nativeId, remaining);
            } else {
              this.pendingConfigOverrides.delete(nativeId);
            }
          }
          void this.emitSessionUpdateForThread(nativeId);
          throw new AgentControlError(
            "unsupported",
            error instanceof Error
              ? `Failed to establish requested permission mode "${desiredPermissionMode}": ${error.message}`
              : `Failed to establish requested permission mode "${desiredPermissionMode}"`,
          );
        } finally {
          this.connectingClients.delete(client);
        }
      }
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        error instanceof Error
          ? error.message
          : "Failed to start Claude Code process",
      );
    } finally {
      this.spawningRuntimes.delete(nativeId);
    }

    if (this.disposed || !client || !client.isOpen) {
      if (client) {
        this.retainClosingClient(nativeId, client);
        client.close();
      }
      throw new AgentControlError(
        "runtime_unavailable",
        this.disposed
          ? "Claude driver has been disposed"
          : "Claude Code process closed before message could be sent",
      );
    }

    if (
      pendingOverride?.permissionMode !== undefined &&
      effectivePermissionMode
    ) {
      this.connectingClients.add(client);
      try {
        await this.persistPreTurnForkModeIfNeeded(
          nativeId,
          filePath,
          effectivePermissionMode,
        );
      } catch (persistErr) {
        this.retainClosingClient(nativeId, client);
        client.close();
        throw persistErr;
      } finally {
        this.connectingClients.delete(client);
      }
    }

    if (this.disposed || !client.isOpen) {
      this.retainClosingClient(nativeId, client);
      client.close();
      throw new AgentControlError(
        "runtime_unavailable",
        this.disposed
          ? "Claude driver has been disposed"
          : "Claude Code process closed before message could be sent",
      );
    }

    const runtimeConfig = mergeConfigValues(
      resumeConfig,
      effectivePermissionMode
        ? { permissionMode: effectivePermissionMode }
        : undefined,
    );
    if (runtimeConfig) {
      this.runtimeConfigSnapshots.set(nativeId, runtimeConfig);
    }
    // A writer can take over between child initialization and dispatch. Keep
    // the new selection for a retry only while the transcript is unchanged.
    if (
      pendingOverride &&
      this.pendingConfigOverrides.get(nativeId) === pendingOverride
    ) {
      this.idleConfigs.remember(nativeId, indexed.lastMessageId, runtimeConfig);
      this.pendingConfigOverrides.delete(nativeId);
    }

    const initialTailOffset = Math.max(
      this.activeTails.get(nativeId)?.tailer.offset ?? 0,
      indexed.size ?? 0,
    );
    const runtime: ClaudeRuntimeState = {
      nativeId,
      client,
      connSeq,
      spawnedAtMs,
      cwd,
      status: "idle",
      interruptRequested: false,
      idleScheduleSeq: 0,
      backgroundTasks: this.createManagedBackgroundTracker(),
      liveTaskMeta: new Map(),
      supersededTaskCallIds: new Set(),
      completedTaskCallIds: new Set(),
      diskReadFloorOffset: initialTailOffset,
      turnEpoch: 0,
      diskTurnOpenersObserved: 0,
    };
    this.runtimes.set(nativeId, runtime);
    void this.emitSessionUpdateForThread(nativeId);
    return runtime;
  }

  private handleControlCancel(
    client: ClaudeStreamClient,
    connSeq: number,
    nativeId: string,
    controlRequestId: string,
  ): void {
    const requestId = `${nativeId}:${connSeq}:${controlRequestId}`;
    const entry = this.pendingInteractions.get(requestId);
    if (!entry || entry.source !== "managed" || entry.client !== client) {
      return;
    }
    this.pendingInteractions.delete(requestId);
    this.emitInteractionResolved(nativeId, requestId, "cancelled");
    if (entry.pending.origin) {
      this.publishTaskSnapshot(nativeId);
    }
    const runtime = this.runtimes.get(nativeId);
    if (
      runtime &&
      runtime.client === client &&
      runtime.status !== "running" &&
      this.getPendingInteractions(nativeId).length === 0
    ) {
      this.scheduleIdleRelease(runtime);
    }
    void this.emitSessionUpdateForThread(nativeId);
  }

  private handleControlRequest(
    client: ClaudeStreamClient,
    connSeq: number,
    nativeId: string,
    req: ClaudeControlRequestMessage,
  ): void {
    if (this.disposed) {
      return;
    }
    const runtime = this.runtimes.get(nativeId);
    if (!runtime || runtime.client !== client) {
      return;
    }
    if (req.subtype !== "can_use_tool") {
      logger.warn(
        `Unsupported Claude control_request "${req.subtype}" (id=${req.requestId}); replying with error`,
      );
      client.respondControlError(
        req.requestId,
        `Agent Maestro Podium does not support control request: ${req.subtype}`,
      );
      return;
    }

    this.clearIdleTimer(runtime);

    const toolName = asString(req.rawRequest.tool_name) ?? "tool";
    const originalInput = asRecord(req.rawRequest.input) ?? {};
    const description = asString(req.rawRequest.description);
    const requestId = `${nativeId}:${connSeq}:${req.requestId}`;
    const sessionId = makeSessionId("claude", nativeId);
    const ts = new Date(this.now()).toISOString();

    const rawAgentId = asString(req.rawRequest.agent_id)?.trim();
    let origin: PendingInteractionOrigin | undefined;
    if (rawAgentId && this.isSafeNativeId(rawAgentId)) {
      const originTaskId = claudeCanonicalTaskId("subagent", rawAgentId);
      const liveMeta = runtime.liveTaskMeta.get(originTaskId);
      const cachedMeta = this.subagentMetaCache.get(nativeId)?.get(rawAgentId);
      const diskTask = this.activeTails
        .get(nativeId)
        ?.normalizer.getProjectedDiskTasks()
        .find((t) => t.id === originTaskId);
      const originLabel =
        liveMeta?.label ??
        cachedMeta?.description ??
        cachedMeta?.agentType ??
        diskTask?.label;
      origin = {
        taskId: originTaskId,
        ...(originLabel ? { label: originLabel } : {}),
      };
    }

    if (toolName === "AskUserQuestion") {
      const { questions, questionTextById } = parseAskUserQuestions(
        originalInput.questions,
      );
      const pending: PendingInteraction = {
        requestId,
        sessionId,
        ts,
        kind: "user_input",
        title: questions[0]?.header || "Input requested",
        actions: origin ? [] : ["cancel"],
        questions,
        ...(origin ? { origin } : {}),
      };
      this.pendingInteractions.set(requestId, {
        source: "managed",
        pending,
        nativeId,
        client,
        controlRequestId: req.requestId,
        toolName,
        originalInput,
        sessionSuggestions: [],
        questionTextById,
      });
      this.onEventCb?.(nativeId, {
        kind: "interaction_request",
        interaction: pending,
      });
      if (origin) {
        this.publishTaskSnapshot(nativeId);
      }
      void this.emitSessionUpdateForThread(nativeId);
      return;
    }

    const sessionSuggestions = filterSessionScopedSuggestions(
      req.rawRequest.permission_suggestions,
    );
    const { summary: sessionScopeSummary, rules: sessionScopeRules } =
      summarizeSessionSuggestions(sessionSuggestions);
    const actions: ApprovalAction[] =
      sessionSuggestions.length > 0
        ? origin
          ? ["accept", "accept_session", "decline"]
          : ["accept", "accept_session", "decline", "cancel"]
        : origin
          ? ["accept", "decline"]
          : ["accept", "decline", "cancel"];

    const kind = classifyApprovalKind(toolName);
    const details = extractApprovalDetails(
      toolName,
      originalInput,
      description,
    );

    const pending: PendingInteraction = {
      requestId,
      sessionId,
      ts,
      kind,
      title: details.title,
      ...(details.command ? { command: details.command } : {}),
      ...(details.detail ? { detail: details.detail } : {}),
      ...(details.reason ? { reason: details.reason } : {}),
      ...(sessionScopeSummary ? { sessionScopeSummary } : {}),
      ...(sessionScopeRules ? { sessionScopeRules } : {}),
      ...(runtime?.cwd ? { cwd: runtime.cwd } : {}),
      ...(origin ? { origin } : {}),
      actions,
    };

    this.pendingInteractions.set(requestId, {
      source: "managed",
      pending,
      nativeId,
      client,
      controlRequestId: req.requestId,
      toolName,
      originalInput,
      sessionSuggestions,
    });

    this.onEventCb?.(nativeId, {
      kind: "interaction_request",
      interaction: pending,
    });
    if (origin) {
      this.publishTaskSnapshot(nativeId);
    }
    void this.emitSessionUpdateForThread(nativeId);
  }

  private handleResult(
    client: ClaudeStreamClient,
    nativeId: string,
    result: ClaudeResultMessage,
  ): void {
    const runtime = this.runtimes.get(nativeId);
    if (!runtime || runtime.client !== client) {
      return;
    }

    const activeUuid = runtime.activeUserMessageUuid;
    const isAutonomousTurn =
      !activeUuid && runtime.backgroundTasks.isAutonomousTurnActive;

    // Never process stray/late `result` frames on an already-idle runtime
    // (e.g. a late `origin.kind === "human"` result after `finishCancelledInQueue`
    // already cleared the active turn).
    if (runtime.status !== "running" && !activeUuid && !isAutonomousTurn) {
      return;
    }

    if (isAutonomousTurn) {
      // Standalone tracked autonomous wake-up turn (no active human turn):
      // accept task-notification (or untagged non-UUID) results and ignore
      // stray human results.
      if (
        result.originKind !== undefined &&
        result.originKind !== "task-notification" &&
        result.originKind !== "task_notification"
      ) {
        return;
      }
      if (
        result.originKind === undefined &&
        (result.userMessageUuids !== undefined ||
          result.userMessageUuid !== undefined)
      ) {
        return;
      }
    } else {
      // Ignore unrelated background-task / non-human `result` frames BEFORE
      // mutating any active human-turn state (`interruptRequested`,
      // `activeUserMessageUuid`, `status`, or `journal`). Reject explicit
      // non-human origins first so a task-notification result carrying the
      // active human UUID can never prematurely settle the human turn.
      if (result.originKind !== undefined && result.originKind !== "human") {
        return;
      }
      if (result.userMessageUuids !== undefined && activeUuid) {
        if (!result.userMessageUuids.includes(activeUuid)) {
          return;
        }
      } else if (result.userMessageUuid !== undefined && activeUuid) {
        if (result.userMessageUuid !== activeUuid) {
          return;
        }
      } else if (runtime.status !== "running") {
        return;
      }
    }

    const wasInterruptRequested = runtime.interruptRequested;
    const pendingStop =
      wasInterruptRequested &&
      !result.terminalReason &&
      !result.stopReason &&
      (!result.subtype || result.subtype === "error_during_execution");
    const stopped = [
      result.terminalReason,
      result.stopReason,
      pendingStop && result.isError
        ? result.result?.trim().toLowerCase()
        : undefined,
    ].some(
      (reason) =>
        reason === "aborted_tools" ||
        reason === "aborted_streaming" ||
        reason === "cancelled" ||
        reason === "canceled" ||
        reason === "interrupted",
    );
    // A bare error following Stop can precede the transcript's interruption
    // marker. Preserve an explicit failure even when Stop raced the result.
    const failed =
      result.isError && !stopped && !(pendingStop && !result.result?.trim());
    if (!isAutonomousTurn) {
      if (stopped) {
        runtime.journal?.finish("interrupted");
      } else if (failed) {
        runtime.journal?.finish(
          "failed",
          result.result?.trim() || "Claude Code turn failed",
        );
      } else if (
        !wasInterruptRequested &&
        result.terminalReason === "completed" &&
        result.stopReason === "end_turn"
      ) {
        runtime.journal?.finish("completed");
      }
    }

    // Separate conservative queue outcome (without altering TurnJournal rules):
    // only a clean `end_turn` without error/interrupt advances the Host queue.
    let queueOutcome: TurnFinishOutcome;
    let queueReason: string | undefined;
    if (wasInterruptRequested || stopped) {
      queueOutcome = "interrupted";
    } else if (
      result.isError ||
      (result.subtype && result.subtype !== "success")
    ) {
      queueOutcome = "failed";
      queueReason =
        result.result?.trim() ||
        (result.subtype
          ? `Claude Code turn ended with ${result.subtype}`
          : "Claude Code turn failed");
    } else if (
      result.stopReason === "end_turn" &&
      (!result.terminalReason || result.terminalReason === "completed")
    ) {
      queueOutcome = "completed";
    } else {
      queueOutcome = "failed";
      queueReason =
        result.result?.trim() ||
        (result.stopReason || result.terminalReason
          ? `Claude Code turn ended (${result.terminalReason ?? result.stopReason})`
          : "Claude Code turn did not finish cleanly");
    }

    runtime.interruptRequested = false;
    runtime.activeUserMessageUuid = undefined;
    runtime.hadPriorTurnOrTaskEvent = true;
    runtime.backgroundTasks.setAutonomousTurnActive(false);
    runtime.status = failed ? "error" : "idle";
    if (failed) {
      const failureReason = result.result?.trim() || "Claude Code turn failed";
      this.crashedSessions.set(nativeId, failureReason);
      if (
        this.createdSessions.has(nativeId) &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        void this.reconcileFilelessTurnFailure(nativeId, runtime).finally(
          () => {
            this.onTurnFinishedFn?.({
              nativeId,
              outcome: queueOutcome,
              ...(queueReason ? { reason: queueReason } : {}),
            });
          },
        );
        return;
      }
    }

    // Bind the settings to this turn's final message, not a later external reply,
    // and wait for both the immediate JSONL tail poll and session update to settle
    // before notifying the Host queue so the next queued turn never races ahead
    // of the finished turn's transcript tail.
    const tailPromise = this.triggerImmediateTailPoll(nativeId).then(() => {
      if (
        this.runtimes.get(nativeId) === runtime &&
        runtime.status !== "running" &&
        !runtime.idleTimer &&
        this.getPendingInteractions(nativeId).length === 0
      ) {
        this.scheduleIdleRelease(runtime);
      }
    });
    const emitPromise = this.emitSessionUpdateForThread(nativeId);
    void Promise.allSettled([tailPromise, emitPromise]).then(() => {
      this.onTurnFinishedFn?.({
        nativeId,
        outcome: queueOutcome,
        ...(queueReason ? { reason: queueReason } : {}),
      });
    });
  }

  private async hasNonEmptyDiskSession(nativeId: string): Promise<boolean> {
    this.projectDirCache.clear();
    const filePath = await this.resolveFilePath(nativeId);
    if (!filePath) {
      return false;
    }
    try {
      const st = await fsPromises.lstat(filePath);
      return st.isFile() && !st.isSymbolicLink() && st.size > 0;
    } catch {
      return false;
    }
  }

  private async reconcileFilelessTurnFailure(
    nativeId: string,
    runtime: ClaudeRuntimeState,
  ): Promise<void> {
    const hasDisk = await this.hasNonEmptyDiskSession(nativeId);
    if (this.disposed || this.runtimes.get(nativeId) !== runtime) {
      return;
    }
    if (runtime.status !== "error") {
      return;
    }
    if (
      !hasDisk &&
      this.createdSessions.has(nativeId) &&
      !this.hasActiveOrInflightHook(nativeId)
    ) {
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      runtime.backgroundTasks.clear();
      runtime.liveTaskMeta.clear();
      runtime.lastEmittedActivity = undefined;
      this.runtimes.delete(nativeId);
      this.publishTaskSnapshot(nativeId);
      this.runtimeConfigSnapshots.delete(nativeId);
      this.retainClosingClient(nativeId, runtime.client);
      runtime.client.close();
      await this.handlePostRuntimeClose(nativeId);
      return;
    }
    if (this.getPendingInteractions(nativeId).length === 0) {
      this.scheduleIdleRelease(runtime);
    }
    this.triggerImmediateTailPoll(nativeId);
    await this.emitSessionUpdateForThread(nativeId);
  }

  private handleClientClosed(
    client: ClaudeStreamClient,
    reason?: string,
  ): void {
    const affectedThreads = new Set<string>();
    const finishedEvents: TurnFinishedEvent[] = [];

    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      if (entry.source === "managed" && entry.client === client) {
        this.pendingInteractions.delete(reqId);
        this.emitInteractionResolved(entry.nativeId, reqId, "expired");
        this.retainClosingClient(entry.nativeId, client);
        affectedThreads.add(entry.nativeId);
      }
    }

    for (const [nativeId, runtime] of this.runtimes) {
      if (runtime.client === client) {
        this.clearIdleTimer(runtime);
        this.clearActivityEmitTimer(runtime);
        runtime.backgroundTasks.clear();
        runtime.liveTaskMeta.clear();
        runtime.lastEmittedActivity = undefined;
        this.runtimes.delete(nativeId);
        this.publishTaskSnapshot(nativeId);
        this.runtimeConfigSnapshots.delete(nativeId);
        const unconfirmed = this.unconfirmedFlushConfig.get(nativeId);
        this.unconfirmedFlushConfig.delete(nativeId);
        if (unconfirmed && Object.keys(unconfirmed).length > 0) {
          const restored = applySessionSelection(
            unconfirmed,
            this.pendingConfigOverrides.get(nativeId),
          );
          if (restored) {
            this.pendingConfigOverrides.set(nativeId, restored);
          }
        }
        this.retainClosingClient(nativeId, client);
        affectedThreads.add(nativeId);
        if (runtime.status === "running" && !runtime.interruptRequested) {
          const detail =
            this.crashedSessions.get(nativeId) ?? reason ?? "unexpected exit";
          logger.warn(
            `Claude Code process closed during active turn for session ${nativeId}: ${detail}`,
          );
          this.crashedSessions.set(nativeId, detail);
          runtime.journal?.finish("failed", detail);
          void this.triggerImmediateTailPoll(nativeId);
          finishedEvents.push({
            nativeId,
            outcome: "failed",
            reason: detail,
          });
        } else if (runtime.status === "running" && runtime.interruptRequested) {
          finishedEvents.push({
            nativeId,
            outcome: "interrupted",
          });
        } else {
          logger.debug(
            `Claude stream-json client closed for session ${nativeId} (${reason ?? "normal"})`,
          );
        }
      }
    }

    if (this.silentClosingClients.has(client)) {
      return;
    }

    for (const nativeId of affectedThreads) {
      void this.handlePostRuntimeClose(nativeId);
    }
    for (const ev of finishedEvents) {
      this.onTurnFinishedFn?.(ev);
    }
  }

  private async handlePostRuntimeClose(nativeId: string): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.createdSessions.has(nativeId)) {
      const hasDisk = await this.hasNonEmptyDiskSession(nativeId);
      if (this.disposed || this.runtimes.has(nativeId)) {
        return;
      }
      if (!hasDisk && !this.hasActiveOrInflightHook(nativeId)) {
        const reason = this.crashedSessions.get(nativeId);
        const wasCreated = this.createdSessions.delete(nativeId);
        this.crashedSessions.delete(nativeId);
        this.activeTails.delete(nativeId);
        this.pendingActiveTails.delete(nativeId);
        this.lastEmittedState.delete(nativeId);
        if (wasCreated) {
          this.onSessionCb?.({
            type: "session_removed",
            sessionId: makeSessionId("claude", nativeId),
            ...(reason ? { reason } : {}),
          });
        }
        return;
      }
    }
    await this.emitSessionUpdateForThread(nativeId);
    if (
      !this.watching &&
      !this.runtimes.has(nativeId) &&
      !this.hasActiveOrInflightHook(nativeId) &&
      !this.viewedNativeIds.has(nativeId)
    ) {
      this.activeTails.delete(nativeId);
      this.pendingActiveTails.delete(nativeId);
    }
  }

  private emitInteractionResolved(
    nativeId: string,
    requestId: string,
    outcome: InteractionOutcome,
  ): void {
    this.onEventCb?.(nativeId, {
      kind: "interaction_resolved",
      resolution: {
        requestId,
        sessionId: makeSessionId("claude", nativeId),
        outcome,
      },
    });
  }

  private clearIdleTimer(runtime: ClaudeRuntimeState): void {
    runtime.idleScheduleSeq += 1;
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
  }

  private scheduleIdleRelease(
    runtime: ClaudeRuntimeState,
    refreshRevision = true,
  ): void {
    this.clearIdleTimer(runtime);
    const scheduleSeq = runtime.idleScheduleSeq;
    if (refreshRevision) {
      runtime.idleMessageId = this.lastMessageId(runtime.nativeId);
    }
    const expectedConnSeq = runtime.connSeq;
    const isSupersededOrBlocked = (): boolean =>
      this.disposed ||
      this.runtimes.get(runtime.nativeId) !== runtime ||
      runtime.connSeq !== expectedConnSeq ||
      runtime.idleScheduleSeq !== scheduleSeq ||
      runtime.idleTimer !== undefined ||
      !runtime.client.isOpen ||
      runtime.status === "running" ||
      Boolean(runtime.dispatching) ||
      (this.sendAdmissions.get(runtime.nativeId) ?? 0) > 0 ||
      this.getPendingInteractions(runtime.nativeId).length > 0;

    const release = async () => {
      runtime.idleTimer = undefined;
      if (isSupersededOrBlocked()) {
        return;
      }
      if (runtime.idleReleaseInFlight) {
        // An older probe is still awaiting; rearm this current generation so
        // the superseded probe's abort cannot orphan the idle runtime.
        if (this.managedIdleTimeoutMs > 0) {
          this.scheduleIdleRelease(runtime, false);
        }
        return;
      }

      runtime.idleReleaseInFlight = true;
      let owners: Map<string, ExternalOwnerInfo> = new Map();
      let ceilingExceeded = false;
      let tailUnverified = false;
      try {
        // Watcher-independent active refresh BEFORE checking `hasActiveWork()`
        // so browser disconnects never hide newly written `turn_duration`
        // `pendingBackgroundAgentCount`, external owners, or transcript growth.
        let tailOk = await this.triggerImmediateTailPoll(
          runtime.nativeId,
        ).catch(() => false);
        if (!tailOk && this.runtimes.get(runtime.nativeId) === runtime) {
          // Retry once immediately in case `stopWatching()` invalidated an in-flight tail.
          tailOk = await this.triggerImmediateTailPoll(runtime.nativeId).catch(
            () => false,
          );
        }
        if (tailOk) {
          runtime.idleTailErrorCount = 0;
        } else if (
          this.runtimes.get(runtime.nativeId) === runtime &&
          (await this.resolveFilePath(runtime.nativeId)) !== undefined
        ) {
          tailUnverified = true;
        } else {
          // Genuinely fileless session — nothing on disk to verify.
          runtime.idleTailErrorCount = 0;
        }
        if (runtime.backgroundTasks.hasActiveWork() || tailUnverified) {
          owners = await this.scanExternalSessionOwners();
        }
        if (runtime.backgroundTasks.hasActiveWork()) {
          ceilingExceeded =
            await runtime.backgroundTasks.isInactivityCeilingExceeded();
        }
      } finally {
        runtime.idleReleaseInFlight = false;
      }

      if (isSupersededOrBlocked()) {
        return;
      }

      if (tailUnverified && !runtime.backgroundTasks.hasActiveWork()) {
        // External ownership always wins even when transcript refresh fails.
        if (!owners.has(runtime.nativeId)) {
          const nextErrors = (runtime.idleTailErrorCount ?? 0) + 1;
          runtime.idleTailErrorCount = nextErrors;
          if (
            nextErrors < CLAUDE_IDLE_TAIL_MAX_ERRORS &&
            this.managedIdleTimeoutMs > 0
          ) {
            this.scheduleIdleRelease(runtime, false);
            return;
          }
          runtime.idleTailErrorCount = 0;
          logger.warn(
            `Claude transcript refresh failed ${nextErrors} consecutive idle ticks for ${runtime.nativeId}; releasing idle managed runtime`,
          );
        } else {
          runtime.idleTailErrorCount = 0;
        }
      }

      if (runtime.backgroundTasks.hasActiveWork()) {
        // External ownership always wins: never keep a second writer alive on
        // the same JSONL transcript when `claude --resume <id>` takes over.
        if (owners.has(runtime.nativeId)) {
          logger.info(
            `External Claude Code owner detected for ${runtime.nativeId}; releasing idle managed runtime`,
          );
          this.clearIdleTimer(runtime);
          this.clearActivityEmitTimer(runtime);
          runtime.backgroundTasks.clear();
          runtime.liveTaskMeta.clear();
          runtime.lastEmittedActivity = undefined;
          this.idleConfigs.remember(
            runtime.nativeId,
            runtime.idleMessageId,
            this.runtimeConfigSnapshots.get(runtime.nativeId),
          );
          this.unconfirmedFlushConfig.delete(runtime.nativeId);
          this.runtimes.delete(runtime.nativeId);
          this.publishTaskSnapshot(runtime.nativeId);
          this.runtimeConfigSnapshots.delete(runtime.nativeId);
          this.retainClosingClient(runtime.nativeId, runtime.client);
          runtime.client.close();
          void this.handlePostRuntimeClose(runtime.nativeId);
          return;
        }

        if (!ceilingExceeded) {
          if (this.managedIdleTimeoutMs > 0) {
            this.scheduleIdleRelease(runtime, false);
          }
          return;
        }

        logger.warn(
          `Releasing idle managed Claude Code process for ${runtime.nativeId} after reaching background inactivity ceiling`,
        );
      }

      if (isSupersededOrBlocked()) {
        return;
      }

      logger.debug(
        `Releasing idle managed Claude Code process for session ${runtime.nativeId}`,
      );
      this.clearIdleTimer(runtime);
      this.clearActivityEmitTimer(runtime);
      runtime.backgroundTasks.clear();
      runtime.liveTaskMeta.clear();
      runtime.lastEmittedActivity = undefined;
      this.idleConfigs.remember(
        runtime.nativeId,
        runtime.idleMessageId,
        this.runtimeConfigSnapshots.get(runtime.nativeId),
      );
      this.unconfirmedFlushConfig.delete(runtime.nativeId);
      this.runtimes.delete(runtime.nativeId);
      this.publishTaskSnapshot(runtime.nativeId);
      this.runtimeConfigSnapshots.delete(runtime.nativeId);
      this.retainClosingClient(runtime.nativeId, runtime.client);
      runtime.client.close();
      void this.handlePostRuntimeClose(runtime.nativeId);
    };

    if (this.managedIdleTimeoutMs <= 0) {
      void release();
      return;
    }

    runtime.idleTimer = setTimeout(() => {
      void release();
    }, this.managedIdleTimeoutMs);
    runtime.idleTimer.unref();
  }

  private async triggerImmediateTailPoll(nativeId: string): Promise<boolean> {
    const active = this.activeTails.get(nativeId);
    if (active) {
      return this.pollActiveTail(active, true);
    }
    if (
      this.viewedNativeIds.has(nativeId) ||
      this.createdSessions.has(nativeId) ||
      this.runtimes.has(nativeId)
    ) {
      this.projectDirCache.clear();
      const attached = await this.ensureActiveTail(nativeId, {
        emitInitial: this.viewedNativeIds.has(nativeId),
      });
      if (attached && this.watching) {
        this.ensureDirWatched(path.dirname(attached.filePath));
      }
      return (
        !!attached &&
        attached.lastMtimeMs > 0 &&
        attached.tailer.offset === attached.lastSize &&
        this.activeTails.get(nativeId) === attached
      );
    }
    return false;
  }

  private async listProjectDirs(): Promise<
    Array<{ dirPath: string; mtimeMs: number }>
  > {
    const root = this.getProjectsRoot();
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: Array<{ dirPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dirPath = path.join(root, entry.name);
      try {
        const st = await fsPromises.stat(dirPath);
        dirs.push({ dirPath, mtimeMs: st.mtimeMs });
      } catch {
        // Skip unreadable project dir.
      }
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return dirs;
  }

  private async getProjectDirFiles(
    dirPath: string,
    dirMtimeMs: number,
  ): Promise<Array<{ filePath: string; nativeId: string; mtimeMs: number }>> {
    const cached = this.projectDirCache.get(dirPath);
    if (cached && cached.dirMtimeMs === dirMtimeMs) {
      return cached.files;
    }

    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
    } catch {
      this.projectDirCache.delete(dirPath);
      return [];
    }

    const files: Array<{
      filePath: string;
      nativeId: string;
      mtimeMs: number;
    }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !JSONL_FILE_PATTERN.test(entry.name)) {
        continue;
      }
      const filePath = path.join(dirPath, entry.name);
      try {
        const st = await fsPromises.lstat(filePath);
        if (!st.isFile() || st.isSymbolicLink() || st.size === 0) {
          continue;
        }
        const nativeId = nativeIdFromFilename(filePath);
        files.push({ filePath, nativeId, mtimeMs: st.mtimeMs });
        this.idToPath.set(nativeId, filePath);
      } catch {
        // Ignore vanished file.
      }
    }

    this.projectDirCache.set(dirPath, { dirMtimeMs, files });
    return files;
  }

  private async collectRecentSessionFiles(
    limit: number,
    options: { refreshAllMtimes?: boolean } = {},
  ): Promise<string[]> {
    const projectDirs = await this.listProjectDirs();
    const allFiles: Array<{ filePath: string; mtimeMs: number }> = [];
    const maxDirsToRefresh = options.refreshAllMtimes
      ? projectDirs.length
      : MAX_WATCHED_PROJECT_DIRS;

    for (let i = 0; i < projectDirs.length; i++) {
      const { dirPath, mtimeMs } = projectDirs[i];
      const files = await this.getProjectDirFiles(dirPath, mtimeMs);
      const shouldRefresh = i < maxDirsToRefresh;
      for (const f of files) {
        let latestMtime = f.mtimeMs;
        if (shouldRefresh) {
          try {
            const st = await fsPromises.stat(f.filePath);
            latestMtime = st.mtimeMs;
            f.mtimeMs = latestMtime;
          } catch {
            continue;
          }
        }
        allFiles.push({ filePath: f.filePath, mtimeMs: latestMtime });
      }
    }

    allFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return allFiles.slice(0, limit).map((f) => f.filePath);
  }

  /**
   * Counts valid indexable sessions (plus active transient sessions) up to `limit`,
   * scanning past unreadable/boilerplate candidates before concluding whether the
   * count exceeds `limit`.
   */
  private async countRecentSessions(
    limit: number,
  ): Promise<{ count: number; capped: boolean }> {
    const candidates = await this.collectRecentSessionFiles(
      Number.MAX_SAFE_INTEGER,
      { refreshAllMtimes: false },
    );
    const seenIds = new Set<string>();
    for (const filePath of candidates) {
      const indexed = await this.indexFileMetadata(filePath);
      if (!indexed || indexed.size === 0) {
        continue;
      }
      seenIds.add(indexed.nativeId);
      if (seenIds.size > limit) {
        return { count: limit, capped: true };
      }
    }
    for (const nativeId of this.transientSessions.keys()) {
      seenIds.add(nativeId);
      if (seenIds.size > limit) {
        return { count: limit, capped: true };
      }
    }
    return { count: seenIds.size, capped: false };
  }

  private async indexFileMetadata(
    filePath: string,
  ): Promise<IndexedFile | undefined> {
    const startDeleteEpoch = this.deleteEpoch;
    if (!(await this.isRegularFileWithinProjectsRoot(filePath))) {
      const existing = this.metaCache.get(filePath);
      if (existing) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(existing.nativeId) === filePath) {
          this.idToPath.delete(existing.nativeId);
        }
      }
      return undefined;
    }

    let stat: fs.Stats;
    try {
      stat = await fsPromises.stat(filePath);
    } catch {
      const existing = this.metaCache.get(filePath);
      if (existing) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(existing.nativeId) === filePath) {
          this.idToPath.delete(existing.nativeId);
        }
      }
      return undefined;
    }

    if (stat.size === 0) {
      const existing = this.metaCache.get(filePath);
      if (existing) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(existing.nativeId) === filePath) {
          this.idToPath.delete(existing.nativeId);
        }
      }
      return undefined;
    }

    const cached = this.metaCache.get(filePath);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached;
    }

    try {
      const meta = await scanClaudeSessionMetadata(filePath, stat);
      if ((this.lastDeletedEpoch.get(meta.nativeId) ?? 0) > startDeleteEpoch) {
        return undefined;
      }
      const session: UnifiedSession = {
        id: makeSessionId("claude", meta.nativeId),
        agentId: "claude",
        nativeId: meta.nativeId,
        title: meta.title || "Untitled Claude Session",
        ...(meta.observedRequestId
          ? { observedRequestId: meta.observedRequestId }
          : {}),
        cwd: meta.cwd,
        source: meta.source,
        controlMode: "discovered",
        status: "idle",
        capabilities: { ...READ_ONLY_CLAUDE_CAPABILITIES },
        ...(meta.config ? { config: meta.config } : {}),
        ...(meta.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}),
        createdAt: meta.createdAt,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      };
      const indexed: IndexedFile = {
        filePath,
        lastMessageId: meta.lastMessageId,
        nativeId: meta.nativeId,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastTurnSignal: meta.lastTurnSignal,
        hasExplicitSource: meta.hasExplicitSource,
        ...(meta.observedQuestionFingerprint
          ? { observedQuestionFingerprint: meta.observedQuestionFingerprint }
          : {}),
        ...(meta.resolvedQuestions?.size
          ? { resolvedQuestions: meta.resolvedQuestions }
          : {}),
        ...(meta.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}),
        ...(meta.forkSafeMode ? { forkSafeMode: meta.forkSafeMode } : {}),
        ...(meta.forkExplicitMode
          ? { forkExplicitMode: meta.forkExplicitMode }
          : {}),
        ...(meta.forkCwdIdentity
          ? { forkCwdIdentity: meta.forkCwdIdentity }
          : {}),
        hasPostForkTurn: meta.hasPostForkTurn,
        ...(meta.diskUnknownCount
          ? { diskUnknownCount: meta.diskUnknownCount }
          : {}),
        session,
      };
      this.metaCache.set(filePath, indexed);
      this.idToPath.set(meta.nativeId, filePath);
      this.transientSessions.delete(meta.nativeId);
      this.maybePruneCreatedSession(meta.nativeId, session);
      return indexed;
    } catch (error) {
      logger.debug(`Failed to index Claude session ${filePath}:`, error);
      return undefined;
    }
  }

  private isSafeNativeId(nativeId: string): boolean {
    return (
      SAFE_NATIVE_ID_PATTERN.test(nativeId) &&
      !nativeId.includes("..") &&
      !nativeId.includes("/") &&
      !nativeId.includes("\\")
    );
  }

  private async isRegularFileWithinProjectsRoot(
    candidatePath: string,
    requireNonEmpty = false,
  ): Promise<boolean> {
    try {
      const lstat = await fsPromises.lstat(candidatePath);
      if (!lstat.isFile() || lstat.isSymbolicLink()) {
        return false;
      }
      if (requireNonEmpty && lstat.size === 0) {
        return false;
      }
      const [realRoot, realCandidate] = await Promise.all([
        fsPromises.realpath(this.getProjectsRoot()),
        fsPromises.realpath(candidatePath),
      ]);
      const rel = path.relative(realRoot, realCandidate);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  private async resolveFilePath(nativeId: string): Promise<string | undefined> {
    if (!this.isSafeNativeId(nativeId)) {
      return undefined;
    }

    const known = this.idToPath.get(nativeId);
    if (known) {
      if (await this.isRegularFileWithinProjectsRoot(known, true)) {
        try {
          await fsPromises.access(known, fs.constants.R_OK);
          return known;
        } catch {
          this.idToPath.delete(nativeId);
        }
      } else {
        this.idToPath.delete(nativeId);
      }
    }

    // Deep-link lookup across all project subdirectories by exact-case `<sessionId>.jsonl` filename.
    const projectDirs = await this.listProjectDirs();
    const targetName = `${nativeId}.jsonl`;
    for (const { dirPath } of projectDirs) {
      const exactMatch = await checkExactCaseEntry(dirPath, targetName).catch(
        () => "missing" as const,
      );
      if (exactMatch !== "exact") {
        continue;
      }
      const candidate = path.resolve(dirPath, targetName);
      if (!(await this.isRegularFileWithinProjectsRoot(candidate, true))) {
        continue;
      }
      try {
        await fsPromises.access(candidate, fs.constants.R_OK);
        this.idToPath.set(nativeId, candidate);
        return candidate;
      } catch {
        // Keep checking other project directories.
      }
    }
    return undefined;
  }

  private async ensureActiveTail(
    nativeId: string,
    options: { emitInitial?: boolean } = {},
  ): Promise<ActiveTailState | undefined> {
    const existing = this.activeTails.get(nativeId);
    if (existing) {
      return existing;
    }

    const inflight = this.pendingActiveTails.get(nativeId);
    if (inflight) {
      if (options.emitInitial) {
        inflight.emitInitial = true;
      }
      return inflight.promise;
    }

    const holder = {
      promise: undefined as unknown as Promise<ActiveTailState | undefined>,
      emitInitial: Boolean(options.emitInitial),
    };

    const gen = this.deleteGeneration.get(nativeId) ?? 0;
    holder.promise = (async () => {
      const filePath = await this.resolveFilePath(nativeId);
      if (
        !filePath ||
        this.disposed ||
        (this.deleteGeneration.get(nativeId) ?? 0) !== gen
      ) {
        return undefined;
      }
      const already = this.activeTails.get(nativeId);
      if (already) {
        return already;
      }

      const nowIso = new Date(this.now()).toISOString();
      const normalizer = new ClaudeTranscriptNormalizer(nativeId, nowIso);
      const tailer = new JsonlTailer(filePath, this.tailerOptions);
      const state: ActiveTailState = {
        filePath,
        nativeId,
        tailer,
        normalizer,
        journal: this.attachJournal(nativeId),
        events: [],
        session: normalizer.buildSession(0, this.now()),
        lastMtimeMs: 0,
        lastSize: 0,
        initialized: false,
        reading: null,
        pendingRead: false,
        pendingEmit: false,
      };
      this.activeTails.set(nativeId, state);
      this.transientSessions.delete(nativeId);
      await this.pollActiveTail(state, holder.emitInitial);
      return this.activeTails.get(nativeId) === state ? state : undefined;
    })().finally(() => {
      if (this.pendingActiveTails.get(nativeId) === holder) {
        this.pendingActiveTails.delete(nativeId);
      }
    });

    this.pendingActiveTails.set(nativeId, holder);
    return holder.promise;
  }

  private checkHookResolvedElsewhere(
    state: ActiveTailState,
    newEvents: UnifiedEvent[],
    truncated: boolean,
  ): void {
    const hookEntries = this.getPendingEntriesForSession(state.nativeId).filter(
      (entry): entry is PendingHookInteractionEntry => entry.source === "hook",
    );
    if (hookEntries.length === 0) {
      return;
    }

    // If late transcript discovery reveals a programmatic (`sdk`/`sdk-cli`/`exec`)
    // or confirmed subagent session, pass all held hooks through immediately so
    // non-interactive callers are never stalled for the full hold timeout.
    if (isNotificationExcludedSession(state.session)) {
      this.releaseExcludedHookEntries(state.nativeId);
      return;
    }

    // On truncation, rebase every pending hook entry to the rebuilt snapshot so
    // historical `turn_duration` (`idle`) records from earlier turns re-read
    // from byte 0 can never dismiss a live prompt.
    if (truncated) {
      const rebuiltMaxSeq = state.events.at(-1)?.seq ?? 0;
      const rebuiltResultCallIds = new Set<string>();
      for (const ev of state.events) {
        if (ev.type === "tool_result") {
          rebuiltResultCallIds.add(ev.callId);
        }
      }
      for (const entry of hookEntries) {
        entry.baselineSeq = rebuiltMaxSeq;
        entry.preExistingResultCallIds = new Set(rebuiltResultCallIds);
        entry.settledSiblingCount = 0;
        entry.matchedCallId = undefined;
        entry.matchedTurnId = undefined;
      }
      return;
    }

    // Build lookup of all tool_calls and tool_results present in the tail.
    const allResultCallIds = new Set<string>();
    const toolCalls: Array<{
      seq: number;
      callId: string;
      name: string;
      turnId?: string;
      inputFingerprint: string;
    }> = [];
    for (const ev of state.events) {
      if (ev.type === "tool_result") {
        allResultCallIds.add(ev.callId);
      } else if (ev.type === "tool_call") {
        toolCalls.push({
          seq: ev.seq,
          callId: ev.callId,
          name: ev.name,
          turnId: ev.turnId,
          inputFingerprint: fingerprintToolInput(ev.input),
        });
      }
    }

    // Step A: Group ALL pending hook entries for this session (both previously
    // matched and unmatched) by `(toolName, inputFingerprint)` so staggered
    // identical calls invalidate any premature tentative single binding.
    const groups = new Map<string, PendingHookInteractionEntry[]>();
    for (const entry of hookEntries) {
      const key = `${entry.toolName}\0${entry.inputFingerprint}`;
      let list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(entry);
    }

    const toResolve = new Set<PendingHookInteractionEntry>();

    for (const group of groups.values()) {
      const sample = group[0];
      const matchingCalls = toolCalls.filter(
        (tc) =>
          tc.name === sample.toolName &&
          tc.inputFingerprint === sample.inputFingerprint,
      );

      if (group.length === 1 && group[0].settledSiblingCount === 0) {
        const entry = group[0];
        const candidateCalls = matchingCalls.filter(
          (tc) => !entry.preExistingResultCallIds.has(tc.callId),
        );
        if (candidateCalls.length === 1) {
          entry.matchedCallId = candidateCalls[0].callId;
          entry.matchedTurnId = candidateCalls[0].turnId;
        } else if (candidateCalls.length > 1) {
          // Ambiguous multiple candidate tool_calls: avoid binding the wrong one.
          entry.matchedCallId = undefined;
          entry.matchedTurnId = undefined;
          // Only resolve when ALL candidates have a `tool_result` AND at least
          // one candidate was appended after `entry.baselineSeq` — prevents
          // resolving before `entry`'s own `tool_use` has even flushed when
          // older identical calls finished.
          const unresolvedCount = candidateCalls.filter(
            (tc) => !allResultCallIds.has(tc.callId),
          ).length;
          const hasPostBaselineCandidate = candidateCalls.some(
            (tc) => tc.seq > entry.baselineSeq,
          );
          if (unresolvedCount === 0 && hasPostBaselineCandidate) {
            toResolve.add(entry);
          }
        }

        if (
          entry.matchedCallId &&
          allResultCallIds.has(entry.matchedCallId) &&
          !entry.preExistingResultCallIds.has(entry.matchedCallId)
        ) {
          toResolve.add(entry);
        }
      } else {
        // Indistinguishable duplicate calls (either multiple currently pending
        // siblings, or a remaining sibling after one or more identical siblings
        // were already settled via Podium): clear tentative individual bindings
        // and resolve only once EVERY entry's own post-arrival candidate set has
        // zero unresolved calls AND contains at least
        // `group.length + entry.settledSiblingCount` resolved candidates.
        for (const entry of group) {
          entry.matchedCallId = undefined;
          entry.matchedTurnId = undefined;
        }

        const allEntriesSatisfied = group.every((entry) => {
          const entryCandidates = matchingCalls.filter(
            (tc) => !entry.preExistingResultCallIds.has(tc.callId),
          );
          const resolvedCount = entryCandidates.filter((tc) =>
            allResultCallIds.has(tc.callId),
          ).length;
          const unresolvedCount = entryCandidates.length - resolvedCount;
          const requiredCount = group.length + entry.settledSiblingCount;
          return unresolvedCount === 0 && resolvedCount >= requiredCount;
        });

        if (allEntriesSatisfied) {
          for (const entry of group) {
            toResolve.add(entry);
          }
        }
      }
    }

    // Step B: Check newly appended post-baseline `turn_status: "idle"` events
    // (scoped to the entry's turn when known, ignoring queued `user_message`).
    for (const ev of newEvents) {
      if (ev.type !== "turn_status" || ev.status !== "idle") {
        continue;
      }
      for (const entry of hookEntries) {
        if (ev.seq <= entry.baselineSeq) {
          continue;
        }
        if (
          entry.matchedTurnId &&
          ev.turnId &&
          ev.turnId !== entry.matchedTurnId
        ) {
          continue;
        }
        toResolve.add(entry);
      }
    }

    for (const entry of toResolve) {
      entry.settle(null, "resolved_elsewhere");
    }
  }

  private async pollActiveTail(
    state: ActiveTailState,
    emitEvents: boolean,
  ): Promise<boolean> {
    if (state.reading) {
      state.pendingRead = true;
      state.pendingEmit = state.pendingEmit || emitEvents;
      return state.reading;
    }

    let shouldEmit = emitEvents;
    const run = async () => {
      let verified = false;
      do {
        state.pendingRead = false;
        shouldEmit = shouldEmit || state.pendingEmit;
        state.pendingEmit = false;

        if (!(await this.isRegularFileWithinProjectsRoot(state.filePath))) {
          state.pendingRead = false;
          state.pendingEmit = false;
          if (this.activeTails.get(state.nativeId) === state) {
            this.activeTails.delete(state.nativeId);
          }
          return false;
        }

        const prevOffset = state.tailer.offset;
        let result;
        try {
          result = await state.tailer.readNewLines();
          this.loggedTailErrors.delete(state.nativeId);
        } catch (error) {
          if (error instanceof JsonlTailLimitError) {
            if (!this.loggedTailErrors.has(state.nativeId)) {
              this.loggedTailErrors.add(state.nativeId);
              logger.warn(
                `ClaudeDriver skipped oversized transcript ${state.filePath}:`,
                error,
              );
            } else {
              logger.debug(
                `Failed to tail Claude session ${state.filePath}:`,
                error,
              );
            }
          } else {
            logger.debug(
              `Failed to tail Claude session ${state.filePath}:`,
              error,
            );
          }
          state.pendingRead = false;
          state.pendingEmit = false;
          return false;
        }

        if (this.activeTails.get(state.nativeId) !== state) {
          return false;
        }

        // If an emitting poll arrived while `readNewLines()` was in flight,
        // emit this batch too so lines already consumed by the non-emitting
        // read are never silently dropped before the queued iteration runs.
        const emitBatch = shouldEmit || state.pendingEmit;

        if (result.truncated) {
          const nowIso = new Date(this.now()).toISOString();
          state.normalizer = new ClaudeTranscriptNormalizer(
            state.nativeId,
            nowIso,
          );
          state.events = [];
          state.journal = this.attachJournal(state.nativeId);
          // Always broadcast `reset` when truncation occurs on an active tail so
          // SSE clients holding an older `afterSeq` cursor resync cleanly.
          if (emitBatch || this.viewedNativeIds.has(state.nativeId)) {
            this.onEventCb?.(state.nativeId, { kind: "reset" });
          }
        }

        const newEvents: UnifiedEvent[] = [];
        const liveRuntime = this.runtimes.get(state.nativeId);
        const floor = liveRuntime?.diskReadFloorOffset ?? 0;
        const grewPastFloor =
          Boolean(liveRuntime) &&
          !result.truncated &&
          state.tailer.offset > floor;
        // Track exact byte position across `result.lines` when a tail was
        // rebuilt from byte 0 (e.g. after `stopWatching()`) so only lines past
        // `liveRuntime.diskReadFloorOffset` contribute live `pendingBackgroundAgentCount`.
        let approxBytePos = result.truncated ? 0 : prevOffset;
        const diskEvidence: ClaudeRuntimeDiskEvidence = { shellLogPaths: [] };
        for (let i = 0; i < result.lines.length; i++) {
          const line = result.lines[i];
          const produced = state.normalizer.feedLine(line);
          const lineEndPos =
            result.lineEndOffsets?.[i] ??
            approxBytePos + Buffer.byteLength(line, "utf8") + 1;
          for (const ev of produced) {
            state.events.push(ev);
            newEvents.push(ev);
            if (
              liveRuntime &&
              grewPastFloor &&
              lineEndPos > floor &&
              isTurnOpener(ev)
            ) {
              liveRuntime.diskTurnOpenersObserved += 1;
            }
          }
          if (liveRuntime) {
            const lineEvidence: ClaudeRuntimeDiskEvidence = {
              shellLogPaths: [],
            };
            extractClaudeDiskLineEvidence(line, lineEvidence);
            for (const entry of lineEvidence.shellLogPaths) {
              diskEvidence.shellLogPaths.push(entry);
            }
            if (
              grewPastFloor &&
              lineEndPos > floor &&
              lineEvidence.pendingBackgroundAgentCount !== undefined
            ) {
              diskEvidence.pendingBackgroundAgentCount =
                lineEvidence.pendingBackgroundAgentCount;
              diskEvidence.pendingBackgroundAgentTimestampMs =
                lineEvidence.pendingBackgroundAgentTimestampMs;
              diskEvidence.pendingBackgroundAgentDiskOpenerCount =
                liveRuntime.diskTurnOpenersObserved;
            }
          }
          approxBytePos = lineEndPos;
        }
        if (liveRuntime) {
          if (result.truncated) {
            liveRuntime.diskReadFloorOffset = state.tailer.offset;
            liveRuntime.diskTurnOpenersObserved = 0;
            liveRuntime.diskTurnOpenersAtLastUnstampedBgSnapshot = undefined;
            liveRuntime.unstampedBgSnapshotTurnEpoch = undefined;
            liveRuntime.unstampedBgSnapshotDiskTimestampFloorMs = undefined;
            liveRuntime.lastObservedDiskTurnDurationMs = undefined;
          } else if (state.tailer.offset > liveRuntime.diskReadFloorOffset) {
            liveRuntime.diskReadFloorOffset = state.tailer.offset;
          }
          if (grewPastFloor && result.lines.length > 0) {
            liveRuntime.backgroundTasks.touchActivity();
          }
          // Always safe to enrich already-tracked live shell tasks with their
          // disk `backgroundOutputPath` without ever importing historical tasks.
          for (const { taskId, logPath } of diskEvidence.shellLogPaths) {
            liveRuntime.backgroundTasks.attachTaskLogPath(taskId, logPath);
          }
          const prevObservedDiskTurnDurationMs =
            liveRuntime.lastObservedDiskTurnDurationMs;
          if (diskEvidence.pendingBackgroundAgentTimestampMs !== undefined) {
            liveRuntime.lastObservedDiskTurnDurationMs = Math.max(
              prevObservedDiskTurnDurationMs ?? 0,
              diskEvidence.pendingBackgroundAgentTimestampMs,
            );
          }
          // Reconcile verified terminal disk `<task-notification>` records into
          // `liveRuntime.backgroundTasks` & `liveTaskMeta` BEFORE applying any
          // `turn_duration.pendingBackgroundAgentCount` from this poll so:
          // - timestamp-aware tracker membership (`completedSubagentIntervals` &
          //   `pendingCountSubagentIds`) preserves unrelated count-only subagents,
          // - reconciliation persists across `stopWatching()` after `activeTails`
          //   is dropped, and
          // - unconfirmed `deleteSession` stays fail-closed on `hasActiveWork()`.
          if (liveRuntime.liveTaskMeta.size > 0) {
            const diskById = new Map<string, ClaudeDiskTaskProjection>();
            for (const disk of state.normalizer.getProjectedDiskTasks()) {
              diskById.set(disk.id, disk);
            }
            let diskReconcileChanged = false;
            let diskReconcileBecameEmpty = false;
            for (const live of liveRuntime.liveTaskMeta.values()) {
              if (live.state !== "running") {
                continue;
              }
              const existing = diskById.get(live.id);
              if (!existing) {
                continue;
              }
              const match = this.evaluateLiveVsDiskTaskMatch(
                liveRuntime,
                live,
                existing,
              );
              if (!match.diskSupersedesLiveRunning) {
                continue;
              }
              const completedAtMs = match.verifiedCompletedAtMs;
              const existingStartedMs = existing.startedAt
                ? Date.parse(existing.startedAt)
                : Number.NaN;
              const liveStartedMs = live.startedAt
                ? Date.parse(live.startedAt)
                : Number.NaN;
              const startedAtMs = Number.isFinite(existingStartedMs)
                ? existingStartedMs
                : Number.isFinite(liveStartedMs)
                  ? liveStartedMs
                  : undefined;
              const trackerKind =
                live.kind === "subagent" ? "subagent" : "shell";
              // Only decrement a pending count-only subagent snapshot when the
              // disk record carries an original producer completion timestamp
              // (never a normalizer fallback timestamp), so
              // `ManagedBackgroundTaskTracker.completeTask` can verify
              // `!predatesPendingSnapshot` without clearing an unrelated
              // subagent B's later `pendingBackgroundAgentCount`.
              if (
                trackerKind === "subagent" &&
                liveRuntime.backgroundTasks.pendingAgentCount > 0 &&
                completedAtMs === undefined
              ) {
                continue;
              }
              const res = liveRuntime.backgroundTasks.completeTask(
                live.nativeTaskId,
                {
                  kind: trackerKind,
                  ...(completedAtMs !== undefined ? { completedAtMs } : {}),
                  ...(startedAtMs !== undefined ? { startedAtMs } : {}),
                },
              );
              if (res.removed) {
                diskReconcileChanged = true;
              }
              if (res.becameEmpty) {
                diskReconcileBecameEmpty = true;
              }
              if (live.originCallId) {
                liveRuntime.completedTaskCallIds.add(live.originCallId);
              } else if (existing.originCallId) {
                liveRuntime.completedTaskCallIds.add(existing.originCallId);
              }
              live.state = existing.state;
              if (existing.endedAt) {
                live.endedAt = existing.endedAt;
              }
              if (
                live.durationMs === undefined &&
                existing.durationMs !== undefined
              ) {
                live.durationMs = existing.durationMs;
              }
              if (
                live.exitCode === undefined &&
                existing.exitCode !== undefined
              ) {
                live.exitCode = existing.exitCode;
              }
              if (!live.resultSummary && existing.resultSummary) {
                live.resultSummary = existing.resultSummary;
              }
            }
            if (
              diskReconcileBecameEmpty &&
              liveRuntime.status !== "running" &&
              !liveRuntime.dispatching &&
              this.getPendingInteractions(state.nativeId).length === 0
            ) {
              this.scheduleIdleRelease(liveRuntime, false);
            }
            if (diskReconcileChanged) {
              this.scheduleActivitySessionEmit(liveRuntime);
            }
          }
          // Only apply disk `turn_duration.pendingBackgroundAgentCount` when:
          // 1. no authoritative live `system/background_tasks_changed` snapshot
          //    has already reconciled the current turn epoch, AND
          // 2. the `turn_duration` record is not older than the latest
          //    producer-timestamped live boundary (`written_at`/`timestamp` on
          //    `background_tasks_changed`/autonomous `init`/`assistant`, or
          //    `sendMessage` dispatch time). Because autonomous stdout frames
          //    never stamp receipt-time `this.now()`, buffered stdout arriving
          //    after a current-turn JSONL write cannot discard valid counts.
          // 3. When an authoritative `background_tasks_changed` occurred in an
          //    earlier epoch without a producer timestamp (minimal frame),
          //    require EITHER a subsequent disk turn opener (`user_message` or
          //    autonomous `agent_notice`) OR a strictly newer disk
          //    `turn_duration.timestamp` than any already-observed turn_duration
          //    at the snapshot boundary (when a prior turn_duration was seen).
          //    If no prior turn_duration was seen before the unstamped snapshot,
          //    require a subsequent disk turn opener so a delayed prior-turn
          //    `turn_duration` cannot restore cleared counts.
          const producerWatermarkMs = Math.max(
            liveRuntime.authoritativeBgSnapshotTimestampMs ?? 0,
            liveRuntime.liveBgEvidenceWatermarkMs ?? 0,
          );
          const isStaleByProducerWatermark =
            producerWatermarkMs > 0 &&
            diskEvidence.pendingBackgroundAgentTimestampMs !== undefined &&
            diskEvidence.pendingBackgroundAgentTimestampMs <
              producerWatermarkMs;
          const sawNewerDiskOpenerSinceUnstamped =
            diskEvidence.pendingBackgroundAgentDiskOpenerCount !== undefined &&
            liveRuntime.diskTurnOpenersAtLastUnstampedBgSnapshot !==
              undefined &&
            diskEvidence.pendingBackgroundAgentDiskOpenerCount >
              liveRuntime.diskTurnOpenersAtLastUnstampedBgSnapshot;
          const sawStrictlyNewerTurnDurationSinceUnstamped =
            liveRuntime.unstampedBgSnapshotDiskTimestampFloorMs !== undefined &&
            diskEvidence.pendingBackgroundAgentTimestampMs !== undefined &&
            diskEvidence.pendingBackgroundAgentTimestampMs >
              liveRuntime.unstampedBgSnapshotDiskTimestampFloorMs;
          const isStaleByUnstampedSnapshotBoundary =
            liveRuntime.unstampedBgSnapshotTurnEpoch !== undefined &&
            liveRuntime.unstampedBgSnapshotTurnEpoch < liveRuntime.turnEpoch &&
            !sawNewerDiskOpenerSinceUnstamped &&
            !sawStrictlyNewerTurnDurationSinceUnstamped;
          const isStalePriorTurnRecord =
            isStaleByProducerWatermark || isStaleByUnstampedSnapshotBoundary;
          if (
            grewPastFloor &&
            !isStalePriorTurnRecord &&
            liveRuntime.authoritativeBgSnapshotTurnEpoch !==
              liveRuntime.turnEpoch &&
            diskEvidence.pendingBackgroundAgentCount !== undefined
          ) {
            const countRes =
              liveRuntime.backgroundTasks.setPendingBackgroundAgentCount(
                diskEvidence.pendingBackgroundAgentCount,
                diskEvidence.pendingBackgroundAgentTimestampMs !== undefined
                  ? {
                      snapshotTimestampMs:
                        diskEvidence.pendingBackgroundAgentTimestampMs,
                    }
                  : undefined,
              );
            if (
              countRes.becameEmpty &&
              liveRuntime.status !== "running" &&
              !liveRuntime.dispatching &&
              this.getPendingInteractions(state.nativeId).length === 0
            ) {
              this.scheduleIdleRelease(liveRuntime, false);
            }
            if (countRes.changed) {
              this.scheduleActivitySessionEmit(liveRuntime);
            }
          }
        }

        const prevSession = state.session;
        const mtimeMs = result.mtimeMs || state.lastMtimeMs;
        const nextSession = state.normalizer.buildSession(mtimeMs, this.now());
        state.lastMtimeMs = mtimeMs;
        state.lastSize = result.size;
        state.initialized = true;
        verified = result.mtimeMs > 0 && state.tailer.offset === result.size;
        state.lastTurnSignal = state.normalizer.turnSignal;
        state.session = nextSession;

        const forkMeta = state.normalizer.forkMetadata;
        const questionTracking = state.normalizer.questionTracking;
        this.metaCache.set(state.filePath, {
          filePath: state.filePath,
          lastMessageId: state.normalizer.lastMessageId,
          nativeId: nextSession.nativeId,
          mtimeMs: state.lastMtimeMs,
          size: state.lastSize,
          lastTurnSignal: state.lastTurnSignal,
          hasExplicitSource: state.normalizer.hasExplicitSource,
          ...(questionTracking.observedQuestionFingerprint
            ? {
                observedQuestionFingerprint:
                  questionTracking.observedQuestionFingerprint,
              }
            : {}),
          ...(questionTracking.resolvedQuestions.size
            ? { resolvedQuestions: questionTracking.resolvedQuestions }
            : {}),
          ...(forkMeta.forkedFrom ? { forkedFrom: forkMeta.forkedFrom } : {}),
          ...(forkMeta.forkSafeMode
            ? { forkSafeMode: forkMeta.forkSafeMode }
            : {}),
          ...(forkMeta.forkExplicitMode
            ? { forkExplicitMode: forkMeta.forkExplicitMode }
            : {}),
          ...(forkMeta.forkCwdIdentity
            ? { forkCwdIdentity: forkMeta.forkCwdIdentity }
            : {}),
          hasPostForkTurn: forkMeta.hasPostForkTurn,
          ...(() => {
            const diskUnknownCount = state.normalizer
              .getProjectedDiskTasks()
              .filter((t) => t.state === "unknown").length;
            return diskUnknownCount > 0 ? { diskUnknownCount } : {};
          })(),
          session: nextSession,
        });
        this.idToPath.set(nextSession.nativeId, state.filePath);
        this.transientSessions.delete(nextSession.nativeId);

        // Always evaluate hook local-resolution progression (outside `if (emitBatch)`)
        // so non-viewed hook-only tails still auto-clear locally answered prompts.
        this.checkHookResolvedElsewhere(state, newEvents, result.truncated);

        if (emitBatch) {
          for (const ev of newEvents) {
            this.onEventCb?.(state.nativeId, { kind: "event", event: ev });
          }
          this.publishTaskSnapshot(state.nativeId, {
            emit: true,
            rotateGeneration: result.truncated,
          });
        } else {
          this.publishTaskSnapshot(state.nativeId, {
            emit: false,
            rotateGeneration: result.truncated,
          });
        }
        state.journal.reconcile(
          this.id,
          state.events,
          state.tailer.hasPartialLine,
        );
        if (
          newEvents.length > 0 ||
          result.truncated ||
          prevSession.updatedAt !== nextSession.updatedAt ||
          prevSession.title !== nextSession.title ||
          prevSession.config?.model !== nextSession.config?.model ||
          prevSession.config?.effort !== nextSession.config?.effort ||
          prevSession.config?.permissionMode !==
            nextSession.config?.permissionMode
        ) {
          const gen = this.deleteGeneration.get(state.nativeId) ?? 0;
          const owners = await this.scanExternalSessionOwners();
          if ((this.deleteGeneration.get(state.nativeId) ?? 0) !== gen) {
            return false;
          }
          const decorated = this.decorateSession(
            nextSession,
            state.lastTurnSignal,
            state.lastMtimeMs,
            owners.get(state.nativeId),
          );
          if (
            this.onSessionCb &&
            (emitBatch ||
              prevSession.observedRequestId !== nextSession.observedRequestId ||
              this.hasEmittedStateChanged(state.nativeId, decorated) ||
              prevSession.title !== nextSession.title)
          ) {
            this.recordEmittedState(state.nativeId, decorated);
            this.onSessionCb({
              type: "session_upsert",
              sessionId: decorated.id,
              session: decorated,
            });
          }
        }
        shouldEmit = false;
      } while (state.pendingRead);
      return verified && this.activeTails.get(state.nativeId) === state;
    };

    state.reading = run().finally(() => {
      state.reading = null;
    });
    return state.reading;
  }

  private async refreshProjectDirWatchers(): Promise<void> {
    if (!this.watching) {
      return;
    }
    const claudeHome = this.getClaudeHome();
    const projectsRoot = this.getProjectsRoot();
    // Watch claudeHome as well so fresh installs where `projects/` is created
    // lazily on the first session attach `projects/` watchers automatically.
    this.ensureDirWatched(claudeHome, true);
    this.ensureDirWatched(projectsRoot, true);

    const projectDirs = await this.listProjectDirs();
    if (!this.watching) {
      return;
    }
    const desired = new Set<string>([claudeHome, projectsRoot]);

    for (const { dirPath } of projectDirs.slice(0, MAX_WATCHED_PROJECT_DIRS)) {
      desired.add(dirPath);
      this.ensureDirWatched(dirPath);
    }

    for (const nativeId of this.viewedNativeIds) {
      const filePath = this.idToPath.get(nativeId);
      if (filePath) {
        const dir = path.dirname(filePath);
        desired.add(dir);
        this.ensureDirWatched(dir);
      }
    }

    for (const nativeId of this.getHookPendingNativeIds()) {
      const filePath = this.idToPath.get(nativeId);
      if (filePath) {
        const dir = path.dirname(filePath);
        desired.add(dir);
        this.ensureDirWatched(dir);
      }
    }

    for (const [watchedDir, watcher] of Array.from(
      this.dirWatchers.entries(),
    )) {
      if (!desired.has(watchedDir)) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors.
        }
        this.dirWatchers.delete(watchedDir);
      }
    }
  }

  private ensureDirWatched(dirPath: string, isRoot = false): void {
    if (this.dirWatchers.has(dirPath)) {
      return;
    }
    if (!fs.existsSync(dirPath)) {
      return;
    }
    try {
      const watcher = fs.watch(dirPath, (_eventType, filename) => {
        if (!this.watching) {
          return;
        }
        if (isRoot) {
          void this.refreshProjectDirWatchers();
          return;
        }
        if (typeof filename === "string" && JSONL_FILE_PATTERN.test(filename)) {
          this.scheduleFileChange(path.join(dirPath, filename));
        }
      });
      watcher.on("error", (err) => {
        logger.debug(`Claude watcher error on ${dirPath}:`, err);
        this.dirWatchers.delete(dirPath);
      });
      this.dirWatchers.set(dirPath, watcher);
    } catch (error) {
      logger.debug(`Unable to watch Claude directory ${dirPath}:`, error);
    }
  }

  private scheduleFileChange(filePath: string): void {
    const existing = this.debounceTimers.get(filePath);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.debounceTimers.delete(filePath);
      void this.handleFileChanged(filePath);
    }, this.watchDebounceMs);
    timer.unref();
    this.debounceTimers.set(filePath, timer);
  }

  private async handleFileChanged(filePath: string): Promise<void> {
    if (!this.watching) {
      return;
    }
    // Invalidate parent project dir cache so new files are picked up.
    this.projectDirCache.delete(path.dirname(filePath));

    const prev = this.metaCache.get(filePath);
    const preDeleteEpoch = this.deleteEpoch;
    const indexed = await this.indexFileMetadata(filePath);
    if (!indexed) {
      if (
        prev &&
        (this.lastDeletedEpoch.get(prev.nativeId) ?? 0) <= preDeleteEpoch
      ) {
        this.activeTails.delete(prev.nativeId);
        this.onSessionCb?.({
          type: "session_removed",
          sessionId: prev.session.id,
        });
      }
      return;
    }

    if ((this.lastDeletedEpoch.get(indexed.nativeId) ?? 0) > preDeleteEpoch) {
      if (this.metaCache.get(filePath) === indexed) {
        this.metaCache.delete(filePath);
        if (this.idToPath.get(indexed.nativeId) === filePath) {
          this.idToPath.delete(indexed.nativeId);
        }
      }
      return;
    }
    const genAfterIndex = this.deleteGeneration.get(indexed.nativeId) ?? 0;

    const active = this.activeTails.get(indexed.nativeId);
    if (active) {
      await this.pollActiveTail(active, true);
      return;
    }

    if (
      this.viewedNativeIds.has(indexed.nativeId) ||
      this.hasPendingHookInteraction(indexed.nativeId)
    ) {
      await this.ensureActiveTail(indexed.nativeId, {
        emitInitial: this.viewedNativeIds.has(indexed.nativeId),
      });
      return;
    }

    const owners = await this.scanExternalSessionOwners();
    if ((this.deleteGeneration.get(indexed.nativeId) ?? 0) !== genAfterIndex) {
      return;
    }
    const decorated = this.decorateSession(
      indexed.session,
      indexed.lastTurnSignal,
      indexed.mtimeMs,
      owners.get(indexed.nativeId),
    );
    this.recordEmittedState(indexed.nativeId, decorated);
    this.onSessionCb?.({
      type: "session_upsert",
      sessionId: decorated.id,
      session: decorated,
    });
  }

  private async runFallbackPoll(): Promise<void> {
    if (!this.watching || this.fallbackPolling) {
      return;
    }
    this.fallbackPolling = true;
    try {
      // 1. Poll actively viewed sessions, newly created sessions, active runtimes,
      // and sessions with pending hook interactions directly.
      const pinnedIds = new Set<string>([
        ...this.viewedNativeIds,
        ...this.createdSessions.keys(),
        ...this.runtimes.keys(),
        ...this.getHookPendingNativeIds(),
      ]);
      if (!this.dirWatchers.has(this.getProjectsRoot())) {
        await this.refreshProjectDirWatchers();
      }
      for (const nativeId of pinnedIds) {
        const active = this.activeTails.get(nativeId);
        if (active) {
          try {
            const st = await fsPromises.stat(active.filePath);
            if (
              st.mtimeMs !== active.lastMtimeMs ||
              st.size !== active.lastSize
            ) {
              await this.pollActiveTail(
                active,
                this.viewedNativeIds.has(nativeId),
              );
            }
          } catch {
            // Ignore vanished file; next scan cleans it up.
          }
        } else {
          // Late-JSONL attachment for transient sessions whose file just appeared.
          this.projectDirCache.clear();
          const attached = await this.ensureActiveTail(nativeId, {
            emitInitial: this.viewedNativeIds.has(nativeId),
          });
          if (attached && this.watching) {
            this.ensureDirWatched(path.dirname(attached.filePath));
          }
        }
      }

      // 2. Refresh recent project files & external owner status transitions.
      const owners = await this.scanExternalSessionOwners();
      for (const nativeId of this.getHookPendingNativeIds()) {
        if (this.isExcludedByOwnerRegistry(nativeId, owners.get(nativeId))) {
          this.releaseExcludedHookEntries(nativeId);
        }
      }
      const recentFiles = await this.collectRecentSessionFiles(12);
      for (const filePath of recentFiles) {
        const prev = this.metaCache.get(filePath);
        const preDeleteEpoch = this.deleteEpoch;
        const indexed = await this.indexFileMetadata(filePath);
        if (!indexed) {
          continue;
        }
        if (
          (this.lastDeletedEpoch.get(indexed.nativeId) ?? 0) > preDeleteEpoch
        ) {
          if (this.metaCache.get(filePath) === indexed) {
            this.metaCache.delete(filePath);
            if (this.idToPath.get(indexed.nativeId) === filePath) {
              this.idToPath.delete(indexed.nativeId);
            }
          }
          continue;
        }

        const active = this.activeTails.get(indexed.nativeId);
        if (
          active &&
          (indexed.mtimeMs !== active.lastMtimeMs ||
            indexed.size !== active.lastSize)
        ) {
          await this.pollActiveTail(
            active,
            this.viewedNativeIds.has(indexed.nativeId),
          );
          continue;
        }

        const decorated = this.decorateSession(
          indexed.session,
          indexed.lastTurnSignal,
          indexed.mtimeMs,
          owners.get(indexed.nativeId),
        );
        if (
          !prev ||
          prev.mtimeMs !== indexed.mtimeMs ||
          prev.size !== indexed.size ||
          this.hasEmittedStateChanged(indexed.nativeId, decorated)
        ) {
          this.recordEmittedState(indexed.nativeId, decorated);
          this.onSessionCb?.({
            type: "session_upsert",
            sessionId: decorated.id,
            session: decorated,
          });
        }
      }
    } finally {
      this.fallbackPolling = false;
    }
  }
}
